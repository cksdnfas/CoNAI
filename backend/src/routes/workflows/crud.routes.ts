import { Router, Request, Response } from 'express';
import { routeParam } from '../routeParam';
import { WorkflowModel, normalizePublicQueueMaxCount, normalizePublicQueueRoleLimits, parseWorkflowRoleQueueLimits } from '../../models/Workflow';
import { WorkflowResponse, WorkflowCreateData, WorkflowUpdateData, normalizeWorkflowKind, type WorkflowKind } from '../../types/workflow';
import { asyncHandler } from '../../middleware/asyncHandler';
import { getWorkflowNumericFieldDefinitionError } from '../../services/workflowNumericFieldPolicy';
import { requireRead, requireEdit, requireDelete } from '../../middleware/authMiddleware';
import { requesterHasRight } from '../../middleware/featureAccess';
import { getRequester } from '../requester-session-helpers';
import { visibleWorkflowFields } from '../../services/workflowHiddenFieldPolicy';
import { hasMiniMaxH3RefModExportNode, normalizeLegacyWorkflowFieldRoles, validateWorkflowFieldRoles } from '@conai/shared';
import { nativeEditRevision, requireNativeEditRevision } from '../../services/nativeEditRevision';
import { isPublicSlugTaken, normalizePublicSlug } from '../../services/publicWorkflows';
import { getUserSettingsDb } from '../../database/userSettingsDb';
import {
  ComfyUiWorkflowConversionError,
  convertComfyUiWorkflowWithServers,
  describeComfyUiWorkflowConversionFailure,
  isComfyUiWorkflowFormat,
  resolveApiWorkflowJson,
} from '../../services/comfyui/uiWorkflowConversion';
import { checkComfyWorkflowOnServers } from '../../services/comfyui/workflowServerCheck';
import { normalizeOptionalString as normalizeArtifactRootPath } from '../../utils/valueNormalization';

const router = Router();

/** What someone who may only run a workflow gets: its name, its inputs and its results view. How it is built stays with editors. */
function workflowForViewer<T extends { marked_fields: unknown }>(req: Request, workflow: T) {
  if (requesterHasRight(getRequester(req), 'edit')) return workflow;
  return {
    ...workflow,
    ...('workflow_json' in workflow ? { workflow_json: '' } : {}),
    marked_fields: visibleWorkflowFields(workflow.marked_fields as any[]),
    api_endpoint: '',
    artifact_root_path: null,
    public_queue_role_limits: {},
  };
}

/** UI ("Save") workflows are converted to the API format; API workflows pass through unchanged. Null = response sent. */
async function readApiWorkflowJson(res: Response, workflowJson: string): Promise<string | null> {
  try {
    return (await resolveApiWorkflowJson(workflowJson)).workflowJson;
  } catch (error) {
    if (!(error instanceof ComfyUiWorkflowConversionError)) throw error;
    res.status(400).json({ success: false, error: describeComfyUiWorkflowConversionFailure(error), issues: error.issues });
    return null;
  }
}

function normalizeResultViewMode(value: unknown) {
  return value === 'artifact_explorer' ? 'artifact_explorer' : 'history';
}

/** `?kind=image|audio` narrows a list; anything else (or nothing) lists every kind. */
function parseWorkflowKindFilter(value: unknown): WorkflowKind | undefined {
  return value === 'image' || value === 'audio' ? value : undefined;
}

/** Undefined keeps the stored kind; anything else must be exactly 'image' or 'audio'. */
function readWorkflowKindInput(value: unknown): WorkflowKind | undefined | 'invalid' {
  if (value === undefined || value === null) return undefined;
  return value === 'image' || value === 'audio' ? value : 'invalid';
}

function normalizeArtifactDirectoryMode(value: unknown) {
  return value === 'per_run' ? 'per_run' : 'shared';
}

/**
 * 모든 워크플로우 조회
 * GET /api/workflows
 */
router.get('/', asyncHandler(async (req: Request, res: Response) => {
  try {
    const activeOnly = req.query.active === 'true';
    // WF-3: 목록에서 `workflow_json` 을 제외한다. 전체 정의가 필요한 화면은 `GET /api/workflows/:id` 를 쓴다.
    // `kind` narrows the list: the image generation page asks for `image`, the audio workspace for `audio`.
    const workflows = WorkflowModel.findAllSummaries(activeOnly, parseWorkflowKindFilter(req.query.kind));

    // marked_fields를 JSON 객체로 파싱
    const parsedWorkflows = workflows.map(workflow => workflowForViewer(req, {
      ...workflow,
      marked_fields: workflow.marked_fields ? JSON.parse(workflow.marked_fields) : [],
      public_queue_role_limits: parseWorkflowRoleQueueLimits(workflow.public_queue_role_limits)
    }));

    const response: WorkflowResponse = {
      success: true,
      data: parsedWorkflows
    };

    return res.json(response);
  } catch (error) {
    console.error('Error getting workflows:', error);
    const response: WorkflowResponse = {
      success: false,
      error: 'Failed to get workflows'
    };
    return res.status(500).json(response);
  }
}));

router.get('/deleted', requireRead, asyncHandler(async (_req: Request, res: Response) => {
  const workflows = WorkflowModel.findDeleted().map((workflow) => ({
    id: workflow.id,
    name: workflow.name,
    deleted_at: workflow.deleted_at,
    availability: 'deleted_unavailable',
    message: '삭제된 워크플로우(사용 불가)',
  }));
  res.json({ success: true, data: workflows });
}));

router.get('/:id/export', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const id = Number(routeParam(req.params.id));
  const workflow = Number.isInteger(id) ? WorkflowModel.findByIdIncludingDeleted(id) : null;
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Workflow not found' });
    return;
  }
  res.setHeader('Content-Disposition', `attachment; filename="workflow-${workflow.id}.json"`);
  res.json({
    format: 'conai-workflow',
    version: 1,
    exported_at: new Date().toISOString(),
    workflow: { ...workflow, deleted_at: null },
  });
}));

/**
 * 특정 워크플로우 조회
 * GET /api/workflows/:id
 */
router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const id = parseInt(routeParam(req.params.id));

  if (isNaN(id)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid workflow ID'
    } as WorkflowResponse);
  }

  try {
    const workflow = await WorkflowModel.findById(id);

    if (!workflow) {
      return res.status(404).json({
        success: false,
        error: 'Workflow not found'
      } as WorkflowResponse);
    }

    // marked_fields를 JSON 객체로 파싱
    const workflowData = workflowForViewer(req, {
      ...workflow,
      refmod_export: hasMiniMaxH3RefModExportNode(workflow.workflow_json),
      assistant_revision: nativeEditRevision(workflow),
      marked_fields: workflow.marked_fields ? JSON.parse(workflow.marked_fields) : [],
      public_queue_role_limits: parseWorkflowRoleQueueLimits(workflow.public_queue_role_limits)
    });

    const response: WorkflowResponse = {
      success: true,
      data: workflowData
    };

    return res.json(response);
  } catch (error) {
    console.error('Error getting workflow:', error);
    const response: WorkflowResponse = {
      success: false,
      error: 'Failed to get workflow'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 새 워크플로우 생성
 * POST /api/workflows
 */
router.post('/import', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const definition = req.body?.workflow ?? req.body;
  if (!definition || typeof definition !== 'object' || typeof definition.name !== 'string' || typeof definition.workflow_json !== 'string') {
    res.status(400).json({ success: false, error: 'Invalid workflow definition' });
    return;
  }
  try {
    JSON.parse(definition.workflow_json);
  } catch {
    res.status(400).json({ success: false, error: 'Invalid workflow_json: must be valid JSON' });
    return;
  }
  let importedMarkedFields: unknown;
  try {
    importedMarkedFields = normalizeLegacyWorkflowFieldRoles(Array.isArray(definition.marked_fields)
      ? definition.marked_fields
      : typeof definition.marked_fields === 'string' ? JSON.parse(definition.marked_fields) : []);
  } catch {
    res.status(400).json({ success: false, error: 'Invalid marked_fields: must be valid JSON' });
    return;
  }
  const importedFieldError = validateWorkflowFieldRoles(importedMarkedFields);
  if (importedFieldError) {
    res.status(400).json({ success: false, error: importedFieldError });
    return;
  }
  const importedWorkflowJson = await readApiWorkflowJson(res, definition.workflow_json);
  if (importedWorkflowJson === null) return;
  if (WorkflowModel.existsByName(definition.name)) {
    res.status(409).json({ success: false, error: 'Workflow name already exists' });
    return;
  }
  const id = WorkflowModel.create({
    name: definition.name,
    description: definition.description,
    workflow_json: importedWorkflowJson,
    marked_fields: importedMarkedFields as WorkflowCreateData['marked_fields'],
    api_endpoint: definition.api_endpoint,
    is_active: definition.is_active !== false,
    color: definition.color,
    result_view_mode: definition.result_view_mode,
    artifact_root_path: definition.artifact_root_path,
    artifact_directory_mode: definition.artifact_directory_mode,
    kind: normalizeWorkflowKind(definition.kind),
  });
  res.status(201).json({ success: true, data: { id } });
}));

/**
 * ComfyUI 일반(Save) 워크플로를 API 형식으로 변환
 * POST /api/workflows/convert-ui
 */
router.post('/convert-ui', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const raw = req.body?.workflow_json;
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    res.status(400).json({ success: false, error: 'Invalid workflow_json: must be valid JSON' });
    return;
  }
  if (!isComfyUiWorkflowFormat(parsed)) {
    res.status(400).json({ success: false, error: 'ComfyUI 일반 워크플로 형식이 아니야.' });
    return;
  }
  const serverId = Number(req.body?.server_id);
  try {
    const result = await convertComfyUiWorkflowWithServers(parsed, { serverId: Number.isInteger(serverId) && serverId > 0 ? serverId : null });
    res.json({ success: true, data: { workflow_json: JSON.stringify(result.workflow, null, 2), warnings: result.warnings, server: result.server } });
  } catch (error) {
    if (!(error instanceof ComfyUiWorkflowConversionError)) throw error;
    res.status(422).json({ success: false, error: describeComfyUiWorkflowConversionFailure(error), issues: error.issues });
  }
}));

/**
 * API 워크플로를 실행 가능한 ComfyUI 서버들과 대조 (없는 노드·모델, 범위 밖 숫자, 출력에 닿지 않는 노드)
 * POST /api/workflows/check
 */
router.post('/check', requireRead, asyncHandler(async (req: Request, res: Response) => {
  const workflowJson = req.body?.workflow_json;
  const workflowId = Number(req.body?.workflow_id);
  if (typeof workflowJson !== 'string') {
    res.status(400).json({ success: false, error: 'workflow_json is required' });
    return;
  }
  try {
    const data = await checkComfyWorkflowOnServers(workflowJson, { workflowId: Number.isInteger(workflowId) && workflowId > 0 ? workflowId : null });
    res.json({ success: true, data });
  } catch (error) {
    res.status(400).json({ success: false, error: error instanceof Error ? error.message : 'Invalid workflow_json' });
  }
}));

router.post('/:id/restore', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const id = Number(routeParam(req.params.id));
  if (!Number.isInteger(id) || !WorkflowModel.restore(id)) {
    res.status(404).json({ success: false, error: 'Deleted workflow not found' });
    return;
  }
  res.json({ success: true, data: { id, message: 'Workflow restored successfully' } });
}));

router.post('/', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const { name, description, workflow_json, marked_fields: rawMarkedFields, api_endpoint, is_active, is_public_page, public_slug, public_queue_max_count, public_queue_role_limits, result_view_mode, artifact_root_path, artifact_directory_mode, color } = req.body;
  // Fields saved by an older editor still carry audio_role: moved to the shared role before the checks.
  const marked_fields = normalizeLegacyWorkflowFieldRoles(rawMarkedFields);
  const kind = readWorkflowKindInput(req.body?.kind);
  if (kind === 'invalid') {
    return res.status(400).json({ success: false, error: "kind must be 'image' or 'audio'" } as WorkflowResponse);
  }

  if (!name || !workflow_json) {
    return res.status(400).json({
      success: false,
      error: 'Name and workflow_json are required'
    } as WorkflowResponse);
  }

  const markedFieldError = getWorkflowNumericFieldDefinitionError(marked_fields) ?? validateWorkflowFieldRoles(marked_fields);
  if (markedFieldError) {
    return res.status(400).json({ success: false, error: markedFieldError } as WorkflowResponse);
  }

  try {
    // workflow_json 유효성 검사
    JSON.parse(workflow_json);
  } catch (error) {
    return res.status(400).json({
      success: false,
      error: 'Invalid workflow_json: must be valid JSON'
    } as WorkflowResponse);
  }
  const apiWorkflowJson = await readApiWorkflowJson(res, workflow_json);
  if (apiWorkflowJson === null) return;

  try {
    // 이름 중복 확인
    const exists = await WorkflowModel.existsByName(name);
    if (exists) {
      return res.status(409).json({
        success: false,
        error: 'Workflow name already exists'
      } as WorkflowResponse);
    }

    const isPublicPage = is_public_page === true;
    const normalizedPublicSlug = normalizePublicSlug(public_slug);

    if (isPublicPage && !normalizedPublicSlug) {
      return res.status(400).json({
        success: false,
        error: 'public_slug is required when is_public_page is enabled'
      } as WorkflowResponse);
    }

    if (normalizedPublicSlug && isPublicSlugTaken(normalizedPublicSlug)) {
      return res.status(409).json({
        success: false,
        error: 'Workflow public slug already exists'
      } as WorkflowResponse);
    }

    const workflowData: WorkflowCreateData = {
      name,
      description,
      workflow_json: apiWorkflowJson,
      marked_fields,
      api_endpoint,
      is_active,
      is_public_page: isPublicPage,
      public_slug: isPublicPage ? normalizedPublicSlug : null,
      public_queue_max_count: isPublicPage ? normalizePublicQueueMaxCount(public_queue_max_count) : null,
      public_queue_role_limits: isPublicPage ? normalizePublicQueueRoleLimits(public_queue_role_limits) : null,
      result_view_mode: normalizeResultViewMode(result_view_mode),
      artifact_root_path: normalizeArtifactRootPath(artifact_root_path),
      artifact_directory_mode: normalizeArtifactDirectoryMode(artifact_directory_mode),
      kind: kind ?? 'image',
      color
    };

    const workflowId = await WorkflowModel.create(workflowData);

    const response: WorkflowResponse = {
      success: true,
      data: {
        id: workflowId,
        message: 'Workflow created successfully'
      }
    };

    return res.status(201).json(response);
  } catch (error) {
    console.error('Error creating workflow:', error);
    const response: WorkflowResponse = {
      success: false,
      error: 'Failed to create workflow'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 워크플로우 업데이트
 * PUT /api/workflows/:id
 */
router.put('/:id', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const id = parseInt(routeParam(req.params.id));
  const { name, description, workflow_json, marked_fields: rawMarkedFields, api_endpoint, is_active, is_public_page, public_slug, public_queue_max_count, public_queue_role_limits, result_view_mode, artifact_root_path, artifact_directory_mode, color } = req.body;
  // Fields saved by an older editor still carry audio_role: moved to the shared role before the checks.
  const marked_fields = normalizeLegacyWorkflowFieldRoles(rawMarkedFields);
  const kind = readWorkflowKindInput(req.body?.kind);

  if (kind === 'invalid') {
    return res.status(400).json({ success: false, error: "kind must be 'image' or 'audio'" } as WorkflowResponse);
  }

  if (isNaN(id)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid workflow ID'
    } as WorkflowResponse);
  }

  const markedFieldError = getWorkflowNumericFieldDefinitionError(marked_fields) ?? validateWorkflowFieldRoles(marked_fields);
  if (markedFieldError) {
    return res.status(400).json({ success: false, error: markedFieldError } as WorkflowResponse);
  }

  // workflow_json 유효성 검사 (제공된 경우)
  if (workflow_json) {
    try {
      JSON.parse(workflow_json);
    } catch (error) {
      return res.status(400).json({
        success: false,
        error: 'Invalid workflow_json: must be valid JSON'
      } as WorkflowResponse);
    }
  }
  const apiWorkflowJson = workflow_json ? await readApiWorkflowJson(res, workflow_json) : workflow_json;
  if (workflow_json && apiWorkflowJson === null) return;

  try {
    // 이름 중복 확인 (변경하는 경우)
    if (name) {
      const exists = await WorkflowModel.existsByName(name, id);
      if (exists) {
        return res.status(409).json({
          success: false,
          error: 'Workflow name already exists'
        } as WorkflowResponse);
      }
    }

    const normalizedPublicSlug = public_slug !== undefined ? normalizePublicSlug(public_slug) : undefined;
    const isPublicPage = is_public_page === undefined ? undefined : is_public_page === true;

    if (isPublicPage === true && !normalizedPublicSlug) {
      return res.status(400).json({
        success: false,
        error: 'public_slug is required when is_public_page is enabled'
      } as WorkflowResponse);
    }

    if (normalizedPublicSlug && isPublicSlugTaken(normalizedPublicSlug, { workflowId: id })) {
      return res.status(409).json({
        success: false,
        error: 'Workflow public slug already exists'
      } as WorkflowResponse);
    }

    const workflowData: WorkflowUpdateData = {
      name,
      description,
      workflow_json: apiWorkflowJson ?? undefined,
      marked_fields,
      api_endpoint,
      is_active,
      is_public_page: isPublicPage,
      public_slug: isPublicPage === undefined ? normalizedPublicSlug : (isPublicPage ? normalizedPublicSlug : null),
      public_queue_max_count: isPublicPage === false
        ? null
        : public_queue_max_count === undefined
          ? undefined
          : normalizePublicQueueMaxCount(public_queue_max_count),
      public_queue_role_limits: isPublicPage === false
        ? null
        : public_queue_role_limits === undefined
          ? undefined
          : normalizePublicQueueRoleLimits(public_queue_role_limits),
      result_view_mode: result_view_mode === undefined ? undefined : normalizeResultViewMode(result_view_mode),
      artifact_root_path: artifact_root_path === undefined ? undefined : normalizeArtifactRootPath(artifact_root_path),
      artifact_directory_mode: artifact_directory_mode === undefined ? undefined : normalizeArtifactDirectoryMode(artifact_directory_mode),
      kind,
      color
    };

    const updated = getUserSettingsDb().transaction(() => {
      if (!requireNativeEditRevision(req, res, WorkflowModel.findById(id))) return null;
      return WorkflowModel.update(id, workflowData);
    }).immediate();
    if (updated === null) return;

    if (!updated) {
      return res.status(404).json({
        success: false,
        error: 'Workflow not found'
      } as WorkflowResponse);
    }

    const response: WorkflowResponse = {
      success: true,
      data: {
        message: 'Workflow updated successfully'
      }
    };

    return res.json(response);
  } catch (error) {
    console.error('Error updating workflow:', error);
    const response: WorkflowResponse = {
      success: false,
      error: 'Failed to update workflow'
    };
    return res.status(500).json(response);
  }
}));

/**
 * 워크플로우 삭제
 * DELETE /api/workflows/:id
 */
router.delete('/:id', requireDelete, asyncHandler(async (req: Request, res: Response) => {
  const id = parseInt(routeParam(req.params.id));

  if (isNaN(id)) {
    return res.status(400).json({
      success: false,
      error: 'Invalid workflow ID'
    } as WorkflowResponse);
  }

  try {
    const deleted = await WorkflowModel.delete(id);

    if (!deleted) {
      return res.status(404).json({
        success: false,
        error: 'Workflow not found'
      } as WorkflowResponse);
    }

    const response: WorkflowResponse = {
      success: true,
      data: {
        message: 'Workflow deleted successfully'
      }
    };

    return res.json(response);
  } catch (error) {
    console.error('Error deleting workflow:', error);
    const response: WorkflowResponse = {
      success: false,
      error: 'Failed to delete workflow'
    };
    return res.status(500).json(response);
  }
}));

export default router;

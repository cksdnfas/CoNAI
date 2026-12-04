import { requireRead } from '../middleware/authMiddleware';
import { Router, type Request, type Response } from 'express';
import { ZipArchive } from 'archiver';
import fs from 'fs';
import path from 'path';
import { asyncHandler } from '../middleware/asyncHandler';
import { userSettingsDb } from '../database/userSettingsDb';
import { GraphWorkflowModel } from '../models/GraphWorkflow';
import { WorkflowModel } from '../models/Workflow';
import { WorkflowServerModel } from '../models/ComfyUIServer';
import { CustomDropdownListModel, type CustomDropdownListWithParsedItems } from '../models/CustomDropdownList';
import { HistoryCommandService } from '../services/historyCommandService';
import { GenerationHistoryService } from '../services/generationHistoryService';
import { GenerationQueueModel } from '../models/GenerationQueue';
import { enqueueGenerationJobs } from '../services/generation-queue/queueEnqueue';
import { hasRefModEntryRunKey } from '../services/generation-queue/queueRefModEntryLink';
import { externalizeQueueInputDataUrls } from '../services/generation-queue/queueInputStore';
import { ComfyInputValidationError, validateComfyPromptData } from '../services/prepareComfyPromptData';
import { WorkflowInputAssetError } from '../services/workflowInputAssetStore';
import { MCP_QUEUE_IMAGE_GRANT_KEY } from '../services/generation-queue/queueMcpImageGrant';
import { resolveWorkflowRoleQueueLimitState } from '../services/generation-queue/queueRoleLimitPolicy';
import { listWorkflowArtifacts, resolveWorkflowArtifactPath } from '../services/workflowArtifactService';
import { parseDirectoryPageRequest } from '../services/directoryListingSnapshot';
import { AUTO_COLLECT_SOURCE_PATH } from '../services/comfyDropdownAutoCollectionService';
import {
  normalizeWorkflowNumericPromptValues,
  WorkflowNumericFieldValidationError,
} from '../services/workflowNumericFieldPolicy';
import { visibleWorkflowFields } from '../services/workflowHiddenFieldPolicy';
import { parseGraphWorkflowForRun } from '../services/graphWorkflowViewService';
import { assertGraphPublishable, graphRoleLimitInput, PublicWorkflowSettingsError } from '../services/publicWorkflows';
import { withInputImageGrant } from '../services/workflowInputImages';
import type { GraphWorkflowDocument, GraphWorkflowRecord } from '../types/moduleGraph';
import type { MarkedField, WorkflowRecord } from '../types/workflow';
import { respondWithGraphRun } from './graph-workflows/run-handler';
import { applyHistoryAccessScope } from './generation-history/historyRouteHelpers';
import { removeDisplayFailedHistory } from './generation-history/cleanupRouteHandlers';
import { getRequester, getRequesterAccountId, getRequesterAccountType } from './requester-session-helpers';
import { cleanRequestedFileName } from '@conai/shared';
import { GenerationTargetGroupService } from '../services/generationTargetGroupService';
import { buildQueueImageSaveOptions } from '../services/graph-workflow-executor/queue-image-save-options';
import { sendQueueRoleLimitError } from './generation-queue/queue-route-helpers';

const router = Router();

const DROPDOWN_RANDOM_OPTION_VALUE = '__random__';
const PUBLIC_QUEUE_MAX_COUNT_DEFAULT = 32;
const COMFY_MODEL_PREVIEW_FOLDERS = new Set(['checkpoints', 'loras', 'diffusion_models', 'unet_gguf']);
const CLEARABLE_HISTORY_STATUSES = ['completed', 'failed'] as const;

function getPublicWorkflowOrNull(slug: string) {
  return WorkflowModel.findPublicBySlug(slug.trim().toLowerCase());
}

function getPublicGraphWorkflowOrNull(slug: string) {
  return GraphWorkflowModel.findPublicBySlug(slug.trim().toLowerCase());
}

/** Resolve the exact owner scope used by public-workflow history mutations. */
function getPublicHistoryRequesterScope(req: Request) {
  const requestedByAccountId = getRequesterAccountId(req);
  const requestedByAccountType = getRequesterAccountType(req);
  if (requestedByAccountId === null || requestedByAccountType === null) {
    return null;
  }

  return {
    requested_by_account_id: requestedByAccountId,
    requested_by_account_type: requestedByAccountType,
  } as const;
}

function parseMarkedFields(markedFieldsJson?: string | null): MarkedField[] {
  if (!markedFieldsJson) {
    return [];
  }

  try {
    return JSON.parse(markedFieldsJson) as MarkedField[];
  } catch (error) {
    console.error('Failed to parse public workflow marked fields:', error);
    return [];
  }
}

/**
 * WF-6: 드롭다운 목록 맵 캐시.
 *
 * 공용 워크플로 응답마다 390개 목록(≈190KB 의 items JSON)을 전부 다시 읽고 파싱하고 있었다.
 * 여기서는 행 수·최대 id·최신 `updated_date` 로 만든 리비전이 같으면 파싱 결과를 재사용한다.
 * `updated_date` 는 초 단위라 같은 초 안의 연속 편집을 놓칠 수 있으므로 최대 수명도 함께 둔다.
 */
const DROPDOWN_LIST_CACHE_MAX_AGE_MS = 30_000;

let cachedDropdownListMap: {
  revision: string;
  builtAt: number;
  map: Map<string, CustomDropdownListWithParsedItems>;
} | null = null;

function readCustomDropdownListRevision() {
  const row = userSettingsDb.prepare(`
    SELECT COUNT(*) AS total, COALESCE(MAX(id), 0) AS max_id, COALESCE(MAX(updated_date), '') AS latest
    FROM custom_dropdown_lists
  `).get() as { total: number; max_id: number; latest: string };

  return `${row.total}|${row.max_id}|${row.latest}`;
}

/** Reset the shared dropdown list cache (tests and contract verification). */
export function resetPublicWorkflowDropdownListCache() {
  cachedDropdownListMap = null;
}

function buildCustomDropdownListMap() {
  const revision = readCustomDropdownListRevision();
  const now = Date.now();
  if (
    cachedDropdownListMap
    && cachedDropdownListMap.revision === revision
    && now - cachedDropdownListMap.builtAt < DROPDOWN_LIST_CACHE_MAX_AGE_MS
  ) {
    return cachedDropdownListMap.map;
  }

  const map = new Map(
    CustomDropdownListModel.findAll().map((list) => [list.name, list]),
  );
  cachedDropdownListMap = { revision, builtAt: now, map };
  return map;
}

function resolveComfyModelPreviewFolder(dropdownList: CustomDropdownListWithParsedItems) {
  if (!dropdownList.is_auto_collected || dropdownList.source_path !== AUTO_COLLECT_SOURCE_PATH) {
    return undefined;
  }

  const rootFolder = dropdownList.name.replace(/\s*\(통합\)$/, '').split('/')[0]?.trim();
  return rootFolder && COMFY_MODEL_PREVIEW_FOLDERS.has(rootFolder) ? rootFolder : undefined;
}

function buildDropdownSelectOptions(items: string[]) {
  return [
    DROPDOWN_RANDOM_OPTION_VALUE,
    ...items.filter((item) => item.trim().length > 0 && item !== DROPDOWN_RANDOM_OPTION_VALUE),
  ];
}

function resolveCustomDropdownMarkedFields(
  markedFields: MarkedField[],
  dropdownListMap: Map<string, CustomDropdownListWithParsedItems>,
): MarkedField[] {
  return markedFields.map((field) => {
    if (field.type !== 'select' || !field.dropdown_list_name) {
      return field;
    }

    const dropdownList = dropdownListMap.get(field.dropdown_list_name);
    if (!dropdownList) {
      return field;
    }

    return {
      ...field,
      options: buildDropdownSelectOptions(dropdownList.items),
      model_preview_folder: resolveComfyModelPreviewFolder(dropdownList),
    };
  });
}

function resolvePublicQueueMaxCount(workflow: Pick<WorkflowRecord, 'public_queue_max_count'> | GraphWorkflowRecord) {
  return typeof workflow.public_queue_max_count === 'number' && Number.isFinite(workflow.public_queue_max_count)
    ? Math.min(PUBLIC_QUEUE_MAX_COUNT_DEFAULT, Math.max(1, Math.trunc(workflow.public_queue_max_count)))
    : PUBLIC_QUEUE_MAX_COUNT_DEFAULT;
}

function serializePublicWorkflow(workflow: WorkflowRecord, dropdownListMap: Map<string, CustomDropdownListWithParsedItems>) {
  return {
    engine: 'comfyui' as const,
    id: workflow.id,
    name: workflow.name,
    description: workflow.description ?? null,
    color: workflow.color,
    is_active: workflow.is_active,
    is_public_page: workflow.is_public_page,
    public_slug: workflow.public_slug ?? null,
    public_queue_max_count: resolvePublicQueueMaxCount(workflow),
    result_view_mode: workflow.result_view_mode,
    artifact_directory_mode: workflow.artifact_directory_mode,
    // Hidden fields are fixed values: guests never receive them (the queue route still runs them with their defaults).
    marked_fields: resolveCustomDropdownMarkedFields(visibleWorkflowFields(parseMarkedFields(workflow.marked_fields)), dropdownListMap),
  };
}

/** A node workflow's card: what the list shows. */
function serializePublicGraphWorkflow(workflow: GraphWorkflowRecord) {
  return {
    engine: 'graph' as const,
    id: workflow.id,
    name: workflow.name,
    description: workflow.description ?? null,
    public_slug: workflow.public_slug,
    public_queue_max_count: resolvePublicQueueMaxCount(workflow),
  };
}

/** The viewer's own limit and use, so the page can tell them before they run. */
function viewerQueueRole(state: ReturnType<typeof resolveWorkflowRoleQueueLimitState>) {
  return {
    viewer_queue_role_limit: state?.limit ?? null,
    viewer_queue_role_active: state?.active ?? null,
    viewer_queue_role_label: state?.groupLabel ?? null,
  };
}

function loadPublicArtifactWorkflow(req: Request, res: Response) {
  const workflow = getPublicWorkflowOrNull(String(req.params.slug || ''));
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Public workflow not found' });
    return null;
  }

  if (workflow.result_view_mode !== 'artifact_explorer') {
    res.status(400).json({ success: false, error: 'Public workflow is not configured for artifact explorer results' });
    return null;
  }

  return workflow;
}

function contentDispositionValue(disposition: 'inline' | 'attachment', fileName: string) {
  return `${disposition}; filename="${fileName.replace(/"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function parsePublicQueueEnqueueCount(value: unknown, workflow: WorkflowRecord) {
  const publicQueueMaxCount = resolvePublicQueueMaxCount(workflow);
  const numericValue = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim().length > 0
      ? Number(value)
      : 1;

  if (!Number.isFinite(numericValue) || !Number.isInteger(numericValue) || numericValue < 1) {
    return { count: null, max: publicQueueMaxCount, error: 'enqueue_count must be a positive integer' } as const;
  }

  if (numericValue > publicQueueMaxCount) {
    return { count: null, max: publicQueueMaxCount, error: `enqueue_count exceeds this public workflow limit (${publicQueueMaxCount})` } as const;
  }

  return { count: numericValue, max: publicQueueMaxCount, error: null } as const;
}

/** GET /api/public-workflows */
router.get('/', asyncHandler(async (_req: Request, res: Response) => {
  const dropdownListMap = buildCustomDropdownListMap();
  const workflows = [
    ...WorkflowModel.findAllPublic().map((workflow) => serializePublicWorkflow(workflow, dropdownListMap)),
    ...GraphWorkflowModel.findAllPublic().map(serializePublicGraphWorkflow),
  ];

  res.json({
    success: true,
    data: workflows,
  });
}));

/** GET /api/public-workflows/:slug */
router.get('/:slug', asyncHandler(async (req: Request, res: Response) => {
  const workflow = getPublicWorkflowOrNull(String(req.params.slug || ''));
  const graphWorkflow = workflow ? null : getPublicGraphWorkflowOrNull(String(req.params.slug || ''));
  if (graphWorkflow) {
    const requester = getRequester(req);
    res.json({
      success: true,
      data: {
        ...serializePublicGraphWorkflow(graphWorkflow),
        workflow: parseGraphWorkflowForRun(graphWorkflow, (ref) => withInputImageGrant(ref, requester.accountId)),
        ...viewerQueueRole(resolveWorkflowRoleQueueLimitState(graphRoleLimitInput(graphWorkflow, requester.accountId, requester.accountType))),
      },
    });
    return;
  }
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Public workflow not found' });
    return;
  }

  const dropdownListMap = buildCustomDropdownListMap();
  // 등급별 동시 대기열 제한이 걸린 뷰어에게는 자신의 한도·사용량을 함께 내려 UI가 미리 안내할 수 있게 한다.
  const viewerRoleQueueState = resolveWorkflowRoleQueueLimitState({
    workflow,
    accountId: getRequesterAccountId(req),
    accountType: getRequesterAccountType(req),
  });

  res.json({
    success: true,
    data: {
      ...serializePublicWorkflow(workflow, dropdownListMap),
      ...viewerQueueRole(viewerRoleQueueState),
    },
  });
}));

/** GET /api/public-workflows/:slug/artifacts */
router.get('/:slug/artifacts', asyncHandler(async (req: Request, res: Response) => {
  const workflow = loadPublicArtifactWorkflow(req, res);
  if (!workflow) {
    return;
  }

  let options: ReturnType<typeof parseDirectoryPageRequest>;
  try {
    options = parseDirectoryPageRequest(req.query);
  } catch (error) {
    return res.status(400).json({ success: false, error: error instanceof Error ? error.message : 'Invalid listing parameters' });
  }

  try {
    const publicSlug = workflow.public_slug ?? String(req.params.slug || '');
    const listing = await listWorkflowArtifacts(
      workflow,
      typeof req.query.path === 'string' ? req.query.path : '',
      { kind: 'public', publicSlug },
      options,
    );
    return res.json({
      success: true,
      data: {
        workflowId: workflow.id,
        resultViewMode: workflow.result_view_mode,
        artifactDirectoryMode: workflow.artifact_directory_mode,
        relativePath: listing.relativePath,
        entries: listing.entries,
        ...(listing.total !== undefined ? { total: listing.total, nextCursor: listing.nextCursor, snapshot: listing.snapshot } : {}),
      },
    });
  } catch (error) {
    console.error('Error listing public workflow artifacts:', error);
    return res.status(400).json({ success: false, error: 'Failed to list workflow artifacts' });
  }
}));

/** GET /api/public-workflows/:slug/artifacts/archive */
router.get('/:slug/artifacts/archive', asyncHandler(async (req: Request, res: Response) => {
  const workflow = loadPublicArtifactWorkflow(req, res);
  if (!workflow) {
    return;
  }

  if (typeof req.query.path !== 'string' || req.query.path.trim().length === 0) {
    return res.status(400).json({ success: false, error: 'Artifact directory path is required' });
  }

  try {
    const resolved = resolveWorkflowArtifactPath(workflow, req.query.path);
    const stat = await fs.promises.stat(resolved.target);
    if (!stat.isDirectory()) {
      return res.status(404).json({ success: false, error: 'Artifact directory not found' });
    }

    const rootName = path.basename(resolved.target) || 'artifacts';
    const archiveName = `${rootName}.zip`;

    // WF-6: 종전에는 아카이브 전체를 메모리 버퍼로 만든 뒤 한 번에 보냈다(대용량 산출물 디렉터리에서
    // 이벤트 루프 정지 + 힙 스파이크). 이제 응답 스트림으로 곧바로 흘려보낸다.
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', contentDispositionValue('attachment', archiveName));

    await new Promise<void>((resolve, reject) => {
      const archive = new ZipArchive({ zlib: { level: 6 } });
      const fail = (streamError: Error) => reject(streamError);

      archive.once('error', fail);
      res.once('error', fail);
      res.once('close', () => {
        if (!res.writableFinished) {
          archive.abort();
          resolve();
        }
      });
      res.once('finish', resolve);
      archive.pipe(res);
      archive.directory(resolved.target, rootName);
      void archive.finalize();
    });

    return;
  } catch (error) {
    console.error('Error archiving public workflow artifacts:', error);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    return res.status(404).json({ success: false, error: 'Artifact directory not found' });
  }
}));

/** GET /api/public-workflows/:slug/artifacts/file */
router.get('/:slug/artifacts/file', asyncHandler(async (req: Request, res: Response) => {
  const workflow = loadPublicArtifactWorkflow(req, res);
  if (!workflow) {
    return;
  }

  if (typeof req.query.path !== 'string' || req.query.path.trim().length === 0) {
    return res.status(400).json({ success: false, error: 'Artifact file path is required' });
  }

  try {
    const resolved = resolveWorkflowArtifactPath(workflow, req.query.path);
    const stat = await fs.promises.stat(resolved.target);
    if (!stat.isFile()) {
      return res.status(404).json({ success: false, error: 'Artifact file not found' });
    }

    const fileName = path.basename(resolved.target);
    if (req.query.download === '1') {
      res.setHeader('Content-Disposition', contentDispositionValue('attachment', fileName));
      return res.sendFile(resolved.target);
    }

    res.setHeader('Content-Disposition', contentDispositionValue('inline', fileName));
    return res.sendFile(resolved.target);
  } catch (error) {
    console.error('Error serving public workflow artifact:', error);
    return res.status(404).json({ success: false, error: 'Artifact file not found' });
  }
}));

/** GET /api/public-workflows/:slug/history */
// Publishing grants viewing the page's results; content.read would also open the library. The list stays
// requester-scoped (applyHistoryAccessScope), and artifacts are the folder the publisher chose to show.
router.get('/:slug/history', asyncHandler(async (req: Request, res: Response) => {
  const workflow = getPublicWorkflowOrNull(String(req.params.slug || ''));
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Public workflow not found' });
    return;
  }

  const limit = Number(req.query.limit ?? 40);
  const offset = Number(req.query.offset ?? 0);

  if (!Number.isInteger(limit) || limit <= 0 || limit > 100 || !Number.isInteger(offset) || offset < 0) {
    res.status(400).json({ success: false, error: 'limit and offset must be valid integers' });
    return;
  }

  const historyFilters: {
    requested_by_account_id?: number;
    requested_by_account_type?: 'admin' | 'guest';
  } = {};
  const accessScope = applyHistoryAccessScope(req, historyFilters, false);
  if (accessScope.forceEmpty) {
    res.json({
      success: true,
      records: [],
      total: 0,
    });
    return;
  }

  const result = await GenerationHistoryService.getHistoryByWorkflow(workflow.id, {
    ...historyFilters,
    limit,
    offset,
  });

  res.json({
    success: true,
    records: result.records,
    total: result.total,
  });
}));

/** DELETE /api/public-workflows/:slug/history - clear only the requester's history rows. */
router.delete('/:slug/history', asyncHandler(async (req: Request, res: Response) => {
  const workflow = getPublicWorkflowOrNull(String(req.params.slug || ''));
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Public workflow not found' });
    return;
  }

  const requesterScope = getPublicHistoryRequesterScope(req);
  if (!requesterScope) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return;
  }

  const deleted = HistoryCommandService.deleteByFilters({
    workflow_id: workflow.id,
    ...requesterScope,
  }, {
    generationStatuses: [...CLEARABLE_HISTORY_STATUSES],
  });
  res.json({
    success: true,
    deleted,
    message: deleted > 0
      ? `Removed ${deleted} requester-owned public workflow history records without deleting media`
      : 'No completed or failed requester-owned history records to remove',
  });
}));

/**
 * POST /api/public-workflows/:slug/queue
 * Publishing the workflow is the grant: any signed-in account may queue it, bounded by the per-role queue limit
 * (0 forbids). Generating needs only sign-in, so no permission is required here.
 */
router.post('/:slug/queue', asyncHandler(async (req: Request, res: Response) => {
  const workflow = getPublicWorkflowOrNull(String(req.params.slug || ''));
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Public workflow not found' });
    return;
  }

  const { request_payload, request_summary, requested_group_path, enqueue_count } = req.body ?? {};
  if (!request_payload || typeof request_payload !== 'object' || Array.isArray(request_payload)) {
    res.status(400).json({ success: false, error: 'request_payload must be an object' });
    return;
  }

  if (Object.prototype.hasOwnProperty.call(request_payload, MCP_QUEUE_IMAGE_GRANT_KEY)) {
    res.status(400).json({ success: false, error: 'MCP queue image authorization is server-issued' });
    return;
  }

  if (hasRefModEntryRunKey(request_payload)) {
    res.status(400).json({ success: false, error: 'RefMod entry link is server-issued' });
    return;
  }

  const promptData = (request_payload as Record<string, unknown>).prompt_data;
  if (!promptData || typeof promptData !== 'object' || Array.isArray(promptData)) {
    res.status(400).json({ success: false, error: 'request_payload.prompt_data must be an object' });
    return;
  }

  const workflowHasServerLinks = WorkflowServerModel.findServersByWorkflow(workflow.id, false).length > 0;
  const activeLinkedServers = WorkflowServerModel.findServersByWorkflow(workflow.id, true);
  if (workflowHasServerLinks && activeLinkedServers.length === 0) {
    res.status(400).json({ success: false, error: 'This public workflow has no active linked ComfyUI servers' });
    return;
  }

  const parsedEnqueueCount = parsePublicQueueEnqueueCount(enqueue_count ?? 1, workflow);
  if (parsedEnqueueCount.error || parsedEnqueueCount.count === null) {
    res.status(400).json({ success: false, error: parsedEnqueueCount.error, max: parsedEnqueueCount.max });
    return;
  }

  const requesterAccountId = getRequesterAccountId(req);

  let normalizedRequestPayload: Record<string, unknown>;
  try {
    const markedFields = parseMarkedFields(workflow.marked_fields);
    const normalizedPromptData = normalizeWorkflowNumericPromptValues(markedFields, promptData as Record<string, unknown>);
    if (validateComfyPromptData(markedFields, normalizedPromptData)) {
      let allowed = false;
      requireRead(req, res, () => { allowed = true; });
      if (!allowed) return;
    }
    // PAYLOAD-3: store base64 image inputs once and keep only references in the payload.
    // This route already expands one request into up to 32 jobs, so the shared-input win is direct.
    // The whole payload is walked, not just prompt_data: a client may send base64 beside it as well.
    normalizedRequestPayload = externalizeQueueInputDataUrls({
      ...request_payload,
      prompt_data: normalizedPromptData,
    }).value;
  } catch (error) {
    if (error instanceof WorkflowNumericFieldValidationError || error instanceof ComfyInputValidationError) {
      res.status(400).json({ success: false, error: error.message });
      return;
    }
    throw error;
  }

  // Save options come from the publisher's settings: callers here hold no generation grant of their own. They only name
  // the result; the cleaned name never replaces a stored file.
  const callerSaveOptions = (request_payload as { imageSaveOptions?: { fileName?: unknown } | null }).imageSaveOptions;
  delete normalizedRequestPayload.imageSaveOptions;
  const imageSaveOptions = buildQueueImageSaveOptions({ fileName: cleanRequestedFileName(callerSaveOptions?.fileName) || undefined });
  if (imageSaveOptions) normalizedRequestPayload.imageSaveOptions = imageSaveOptions;

  // Last, because a path creates the groups it names.
  const targetGroup = GenerationTargetGroupService.resolveForAccount(requesterAccountId, { groupPath: requested_group_path });
  if (!targetGroup.ok) {
    res.status(targetGroup.status).json({ success: false, error: targetGroup.error });
    return;
  }

  // 등급별 회원 1인당 동시 대기열 제한은 잡을 만드는 같은 트랜잭션 안에서 확인한다.
  let jobIds: number[];
  try {
    jobIds = enqueueGenerationJobs({
      service_type: 'comfyui',
      workflow_id: workflow.id,
      workflow_name: workflow.name,
      requested_group_id: targetGroup.groupId,
      request_payload: normalizedRequestPayload,
      request_summary: typeof request_summary === 'string' && request_summary.trim().length > 0
        ? request_summary.trim()
        : `${workflow.name} public queue job`,
      requested_by_account_id: requesterAccountId,
      requested_by_account_type: getRequesterAccountType(req),
    }, { count: parsedEnqueueCount.count, roleLimitWorkflow: workflow }).jobIds;
  } catch (error) {
    if (sendQueueRoleLimitError(res, error)) return;
    if (error instanceof WorkflowInputAssetError) {
      res.status(400).json({ success: false, error: error.message });
      return;
    }
    throw error;
  }
  const records = jobIds.map((jobId) => GenerationQueueModel.findListRecordById(jobId));

  res.status(201).json({
    success: true,
    record: records[0] ?? null,
    records,
    enqueued_count: records.length,
    message: 'Public workflow queue job created',
  });
}));

/** POST /api/public-workflows/:slug/run - queue runs of a published node workflow, on the same terms as a queue request. */
router.post('/:slug/run', asyncHandler(async (req: Request, res: Response) => {
  const workflow = getPublicGraphWorkflowOrNull(String(req.params.slug || ''));
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Public workflow not found' });
    return;
  }
  try {
    assertGraphPublishable(JSON.parse(workflow.graph_json) as GraphWorkflowDocument);
  } catch (error) {
    if (!(error instanceof PublicWorkflowSettingsError)) throw error;
    res.status(error.status).json({ success: false, error: error.message });
    return;
  }
  respondWithGraphRun(req, res, workflow, resolvePublicQueueMaxCount(workflow));
}));

/** POST /api/public-workflows/:slug/cleanup-failed - remove the requester's failed rows (UI "failed" rule). */
router.post('/:slug/cleanup-failed', asyncHandler(async (req: Request, res: Response) => {
  const dryRun = req.query.dry_run === 'true';
  const workflow = getPublicWorkflowOrNull(String(req.params.slug || ''));
  if (!workflow) {
    res.status(404).json({ success: false, error: 'Public workflow not found' });
    return;
  }

  const requesterScope = getPublicHistoryRequesterScope(req);
  if (!requesterScope) {
    res.status(401).json({ success: false, error: 'Authentication required' });
    return;
  }

  const deleted = removeDisplayFailedHistory({
    workflow_id: workflow.id,
    ...requesterScope,
  }, dryRun);

  res.json({
    success: true,
    dry_run: dryRun,
    deleted,
    message: dryRun
      ? `Found ${deleted} failed public workflow history records (preview only, no changes made)`
      : deleted > 0
        ? `Removed ${deleted} failed public workflow history records`
        : 'No failed public workflow history records to remove',
  });
}));

export default router;

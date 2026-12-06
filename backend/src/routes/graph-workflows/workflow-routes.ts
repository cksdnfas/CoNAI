import { requireEdit, requireDelete } from '../../middleware/authMiddleware';
import { Router, type Request, type Response } from 'express'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { GraphExecutionModel } from '../../models/GraphExecution'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphWorkflowScheduleModel } from '../../models/GraphWorkflowSchedule'
import { ModuleDefinitionModel } from '../../models/ModuleDefinition'
import { GraphWorkflowScheduleService } from '../../services/graphWorkflowScheduleService'
import {
  buildGraphWorkflowBrowseContent,
  buildGraphWorkflowReservationContent,
  parseGraphWorkflowForRun,
  parseStoredGraphWorkflow,
} from '../../services/graphWorkflowViewService'
import { GraphWorkflowExecutionQueue } from '../../services/graphWorkflowExecutionQueue'
import { asyncHandler } from '../../middleware/asyncHandler'
import { sendRouteBadRequest } from '../routeValidation'
import type {
  GraphWorkflowCreateData,
  GraphWorkflowDocument,
  GraphWorkflowRuntimeHealthRecord,
  GraphWorkflowUpdateData,
  ModuleGraphResponse,
  ModuleDefinitionRecord,
  ModulePortDefinition,
  ModuleUiFieldDefinition,
} from '../../types/moduleGraph'
import {
  findGraphWorkflowFolderOrRespond,
  graphViewScope,
  parseGraphRouteInteger,
  parseOptionalGraphFolderId,
} from './route-helpers'
import { parseJsonOr } from '../../utils/json'
import { assertSaverMayUseProfiles, GraphRunInputError, validateGraphExposedInputIds } from '../../services/graph-workflow-executor/graphRunRules'
import { requesterHasRight } from '../../middleware/featureAccess'
import { withInputImageGrant } from '../../services/workflowInputImages'
import { assertGraphPublishable, PublicWorkflowSettingsError, readGraphPublicPage } from '../../services/publicWorkflows'
import { getRequester, getRequesterAccountId } from '../requester-session-helpers'

type ExportedModuleDefinition = Omit<ModuleDefinitionRecord, 'id' | 'created_date' | 'updated_date'> & {
  original_id: number
}

type GraphWorkflowExportPayload = {
  schema: 'conai.graph-workflow.export'
  schema_version: 1
  exported_at: string
  workflow: {
    name: string
    description?: string | null
    graph: GraphWorkflowDocument
    version: number
    is_active: boolean
  }
  module_definitions: ExportedModuleDefinition[]
}


function parseWorkflowGraph(value: string): GraphWorkflowDocument {
  return parseJsonOr<GraphWorkflowDocument>(value, { nodes: [], edges: [], metadata: {} })
}

function buildExportedModuleDefinition(moduleDefinition: ModuleDefinitionRecord): ExportedModuleDefinition {
  const {
    id,
    created_date: _createdDate,
    updated_date: _updatedDate,
    ...rest
  } = moduleDefinition

  return {
    original_id: id,
    ...rest,
  }
}

function buildWorkflowExportPayload(workflowId: number): GraphWorkflowExportPayload | null {
  const workflow = GraphWorkflowModel.findById(workflowId)
  if (!workflow) {
    return null
  }

  const graph = parseWorkflowGraph(workflow.graph_json)
  const moduleIds = [...new Set(graph.nodes.map((node) => node.module_id))]
  const moduleDefinitions = ModuleDefinitionModel.findByIds(moduleIds).map(buildExportedModuleDefinition)

  return {
    schema: 'conai.graph-workflow.export',
    schema_version: 1,
    exported_at: new Date().toISOString(),
    workflow: {
      name: workflow.name,
      description: workflow.description ?? null,
      graph,
      version: workflow.version,
      is_active: Boolean(workflow.is_active),
    },
    module_definitions: moduleDefinitions,
  }
}

function resolveUniqueModuleName(name: string) {
  const baseName = name.trim() || 'Imported empty module'
  let nextName = baseName
  let suffix = 2
  while (ModuleDefinitionModel.existsByName(nextName)) {
    nextName = `${baseName} ${suffix}`
    suffix += 1
  }
  return nextName
}

function resolveExistingModule(exportedModule: ExportedModuleDefinition): ModuleDefinitionRecord | null {
  const externalKey = typeof exportedModule.external_key === 'string' ? exportedModule.external_key.trim() : ''
  if (externalKey) {
    const byExternalKey = ModuleDefinitionModel.findByExternalKey(externalKey)
    if (byExternalKey) {
      return byExternalKey
    }
  }

  // Names are unique, so this also finds a module exported from another instance, where ids differ.
  const byName = getUserSettingsDb().prepare('SELECT * FROM module_definitions WHERE name = ?').get(exportedModule.name) as ModuleDefinitionRecord | undefined
  return byName?.engine_type === exportedModule.engine_type ? byName : null
}

function createPlaceholderModule(exportedModule?: ExportedModuleDefinition, originalModuleId?: number) {
  const baseName = exportedModule?.name ? `Missing: ${exportedModule.name}` : `Missing module ${originalModuleId ?? 'unknown'}`
  const description = exportedModule?.name
    ? `Imported placeholder for missing module "${exportedModule.name}". Replace it with a real module before execution.`
    : 'Imported placeholder for a missing module. Replace it with a real module before execution.'

  return ModuleDefinitionModel.create({
    name: resolveUniqueModuleName(baseName),
    description,
    engine_type: 'system',
    authoring_source: 'manual',
    category: 'Imported placeholders',
    template_defaults: {},
    exposed_inputs: parseJsonOr<ModulePortDefinition[]>(exportedModule?.exposed_inputs, []),
    output_ports: parseJsonOr<ModulePortDefinition[]>(exportedModule?.output_ports, []),
    internal_fixed_values: {},
    ui_schema: parseJsonOr<ModuleUiFieldDefinition[]>(exportedModule?.ui_schema, []),
    version: exportedModule?.version ?? 1,
    is_active: true,
    color: '#64748b',
  })
}

type ImportTarget = { name?: string; folderId?: number | null; savedByAccountId: number | null }

function importWorkflowPayload(payload: unknown, options: ImportTarget) {
  const exportPayload = payload as Partial<GraphWorkflowExportPayload>
  if (
    exportPayload?.schema !== 'conai.graph-workflow.export'
    || exportPayload.schema_version !== 1
    || !exportPayload.workflow
    || !exportPayload.workflow.graph
  ) {
    throw new Error('Invalid graph workflow export payload')
  }

  return getUserSettingsDb().transaction(writeWorkflowImport).immediate(exportPayload.workflow, exportPayload.module_definitions ?? [], options)
}

function writeWorkflowImport(workflow: GraphWorkflowExportPayload['workflow'], modules: ExportedModuleDefinition[], options: ImportTarget) {
  const exportedModules = Array.isArray(modules) ? modules : []
  const exportedModuleById = new Map(exportedModules.map((moduleDefinition) => [moduleDefinition.original_id, moduleDefinition]))
  const moduleIdMap = new Map<number, number>()
  const placeholderModuleIds: number[] = []

  for (const node of workflow.graph.nodes ?? []) {
    if (moduleIdMap.has(node.module_id)) {
      continue
    }

    const exportedModule = exportedModuleById.get(node.module_id)
    const existingModule = exportedModule ? resolveExistingModule(exportedModule) : ModuleDefinitionModel.findById(node.module_id)
    if (existingModule) {
      moduleIdMap.set(node.module_id, existingModule.id)
      continue
    }

    const placeholderId = createPlaceholderModule(exportedModule, node.module_id)
    moduleIdMap.set(node.module_id, placeholderId)
    placeholderModuleIds.push(placeholderId)
  }

  const graph: GraphWorkflowDocument = {
    ...workflow.graph,
    nodes: (workflow.graph.nodes ?? []).map((node) => ({
      ...node,
      module_id: moduleIdMap.get(node.module_id) ?? node.module_id,
    })),
    metadata: workflow.graph.metadata
      ? {
        ...workflow.graph.metadata,
        exposed_inputs: workflow.graph.metadata.exposed_inputs?.map((input) => ({
          ...input,
          module_id: typeof input.module_id === 'number' ? (moduleIdMap.get(input.module_id) ?? input.module_id) : input.module_id,
        })),
      }
      : undefined,
  }

  validateGraphExposedInputIds(graph.metadata?.exposed_inputs ?? [])
  assertSaverMayUseProfiles(graph, null, options.savedByAccountId)
  const workflowId = GraphWorkflowModel.create({
    name: options.name?.trim() || workflow.name || 'Imported workflow',
    description: workflow.description || undefined,
    graph,
    folder_id: options.folderId ?? null,
    version: 1,
    is_active: workflow.is_active === undefined || Boolean(workflow.is_active),
    saved_by_account_id: options.savedByAccountId,
  })

  return {
    id: workflowId,
    placeholder_module_ids: placeholderModuleIds,
    placeholder_module_count: placeholderModuleIds.length,
    message: placeholderModuleIds.length > 0
      ? `Graph workflow imported with ${placeholderModuleIds.length} placeholder module(s)`
      : 'Graph workflow imported successfully',
  }
}

export function createGraphWorkflowCrudRoutes() {
  const router = Router()

  // WF-1: 목록은 요약 프로젝션만 내려준다. 전체 그래프 문서는 `GET /api/graph-workflows/:id` 전용이다.
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    try {
      const activeOnly = req.query.active === 'true'
      const workflows = GraphWorkflowModel.findAllSummaries(activeOnly)
      return res.json({ success: true, data: workflows } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflows:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflows' } as ModuleGraphResponse)
    }
  }))

  // WF-1: 헤더 위젯처럼 라벨만 필요한 화면을 위한 이름 전용 소스.
  router.get('/names', asyncHandler(async (req: Request, res: Response) => {
    try {
      const activeOnly = req.query.active === 'true'
      return res.json({ success: true, data: GraphWorkflowModel.findNameEntries(activeOnly) } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow names:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow names' } as ModuleGraphResponse)
    }
  }))

  // WF-2: 예약 탭 전용 경량 스냅샷. 워크플로우는 이름 라벨만, 실행은 명시 컬럼만 담는다.
  router.get('/reservations', asyncHandler(async (req: Request, res: Response) => {
    try {
      return res.json({ success: true, data: buildGraphWorkflowReservationContent(graphViewScope(req)) } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow reservations:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow reservations' } as ModuleGraphResponse)
    }
  }))

  // Each workflow's newest library image result (workflow id → thumbnail address), for the faces in pickers and autorun lists.
  router.get('/covers', asyncHandler(async (req: Request, res: Response) => {
    try {
      // A cover is a run's result: someone who may read the library sees everyone's newest, others only their own.
      const scope = graphViewScope(req).covers
      const covers = GraphExecutionModel.findLatestImageCovers(scope).map((cover) => [
        cover.workflow_id,
        scope === undefined ? `/api/images/${cover.composite_hash}/thumbnail` : `/api/graph-workflows/executions/${cover.execution_id}/media/${cover.composite_hash}`,
      ])
      return res.json({ success: true, data: Object.fromEntries(covers) } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow covers:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow covers' } as ModuleGraphResponse)
    }
  }))

  router.get('/browse-content', asyncHandler(async (req: Request, res: Response) => {
    const folderIdResult = parseOptionalGraphFolderId(req.query.folder_id)
    if (!folderIdResult.ok) {
      return sendRouteBadRequest(res, 'Invalid graph workflow folder ID')
    }

    const folderId = folderIdResult.value

    if (folderId !== null && !findGraphWorkflowFolderOrRespond(res, folderId)) {
      return
    }

    try {
      return res.json({ success: true, data: buildGraphWorkflowBrowseContent(folderId, graphViewScope(req)) } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow browse content:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow browse content' } as ModuleGraphResponse)
    }
  }))

  router.get('/:id/runtime-health', requireEdit, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    try {
      const workflow = GraphWorkflowModel.findById(id)
      if (!workflow) {
        return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      }

      const executionSummary = GraphExecutionModel.summarizeWorkflowRuntime(id)
      const queueState = GraphWorkflowExecutionQueue.getWorkflowRuntimeQueueState(id)
      const retryPolicy = GraphWorkflowScheduleModel.summarizeRuntimePolicyByWorkflowId(id)
      const health: GraphWorkflowRuntimeHealthRecord = {
        workflow_id: id,
        queue: {
          queued_count: executionSummary.queued_count,
          running_count: executionSummary.running_count,
          manual_queued_count: executionSummary.manual_queued_count,
          manual_running_count: executionSummary.manual_running_count,
          schedule_queued_count: executionSummary.schedule_queued_count,
          schedule_running_count: executionSummary.schedule_running_count,
          in_process_running_count: queueState.in_process_running_count,
          oldest_queued_at: executionSummary.oldest_queued_at,
          retry_timer_pending: queueState.retry_timer_pending,
          queue_recheck_interval_ms: queueState.queue_recheck_interval_ms,
          schedule_concurrency_limit: queueState.schedule_concurrency_limit,
          cancellation_requested_count: queueState.cancellation_requested_count,
        },
        retry_policy: retryPolicy,
        recovery: {
          last_startup_recovery_at: queueState.last_startup_recovery?.recoveredAt ?? null,
          startup_queued_backlog: queueState.last_startup_recovery?.queuedBacklog ?? 0,
          startup_failed_running: queueState.last_startup_recovery?.failedRunning ?? 0,
          running_not_in_process_count: Math.max(0, executionSummary.running_count - queueState.in_process_running_count),
        },
        telemetry: {
          completed_count: executionSummary.completed_count,
          failed_count: executionSummary.failed_count,
          cancelled_count: executionSummary.cancelled_count,
          latest_completed_at: executionSummary.latest_completed_at,
          latest_failed_at: executionSummary.latest_failed_at,
          latest_error_message: executionSummary.latest_error_message,
        },
      }

      return res.json({ success: true, data: health } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow runtime health:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow runtime health' } as ModuleGraphResponse)
    }
  }))

  router.get('/:id/versions', requireEdit, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    try {
      const workflow = GraphWorkflowModel.findById(id)
      if (!workflow) {
        return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      }

      const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 12
      const versions = GraphWorkflowModel.findVersionSummaries(id, Number.isInteger(limit) ? limit : 12)
      return res.json({ success: true, data: versions } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow versions:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow versions' } as ModuleGraphResponse)
    }
  }))

  router.get('/:id/export', requireEdit, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    try {
      const payload = getUserSettingsDb().transaction(buildWorkflowExportPayload)(id)
      if (!payload) {
        return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      }

      return res.json({ success: true, data: payload } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error exporting graph workflow:', error)
      return res.status(500).json({ success: false, error: 'Failed to export graph workflow' } as ModuleGraphResponse)
    }
  }))

  router.post('/import', requireEdit, asyncHandler(async (req: Request, res: Response) => {
    const folderIdResult = parseOptionalGraphFolderId(req.body?.folder_id)
    if (!folderIdResult.ok) {
      return sendRouteBadRequest(res, 'Invalid graph workflow folder ID')
    }

    try {
      const result = importWorkflowPayload(req.body?.payload, {
        name: typeof req.body?.name === 'string' ? req.body.name : undefined,
        folderId: folderIdResult.value,
        savedByAccountId: getRequesterAccountId(req),
      })
      return res.status(201).json({ success: true, data: result } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof GraphRunInputError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      console.error('Error importing graph workflow:', error)
      return res.status(400).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to import graph workflow',
      } as ModuleGraphResponse)
    }
  }))

  router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    try {
      const workflow = GraphWorkflowModel.findById(id)
      if (!workflow) {
        return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      }

      const requester = getRequester(req)
      const data = requesterHasRight(requester, 'edit')
        ? parseStoredGraphWorkflow(workflow)
        : parseGraphWorkflowForRun(workflow, (ref) => withInputImageGrant(ref, requester.accountId))
      return res.json({ success: true, data } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow' } as ModuleGraphResponse)
    }
  }))

  router.post('/', requireEdit, asyncHandler(async (req: Request, res: Response) => {
    const { name, description, graph, folder_id, version, is_active } = req.body
    if (!name || !graph) {
      return sendRouteBadRequest(res, 'name and graph are required')
    }

    try {
      const createData: GraphWorkflowCreateData = {
        name,
        description,
        graph,
        folder_id: typeof folder_id === 'number' ? folder_id : null,
        version,
        is_active,
        saved_by_account_id: getRequesterAccountId(req),
        public_page: readGraphPublicPage(req.body),
      }

      if (createData.public_page?.is_public_page) assertGraphPublishable(graph)
      validateGraphExposedInputIds(graph.metadata?.exposed_inputs ?? [])
      assertSaverMayUseProfiles(graph, null, getRequesterAccountId(req))
      const id = GraphWorkflowModel.create(createData)
      return res.status(201).json({ success: true, data: { id, message: 'Graph workflow created successfully' } } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof GraphRunInputError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      if (error instanceof PublicWorkflowSettingsError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      console.error('Error creating graph workflow:', error)
      return res.status(500).json({ success: false, error: 'Failed to create graph workflow' } as ModuleGraphResponse)
    }
  }))

  router.put('/:id', requireEdit, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }
    const expectedRevision = req.body?.expected_revision
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      return sendRouteBadRequest(res, '잘못된 워크플로 리비전이야.')
    }

    try {
      const updateData: GraphWorkflowUpdateData = {
        name: req.body.name,
        description: req.body.description,
        graph: req.body.graph,
        folder_id: typeof req.body.folder_id === 'number' ? req.body.folder_id : req.body.folder_id === null ? null : undefined,
        version: req.body.version,
        is_active: req.body.is_active,
        saved_by_account_id: getRequesterAccountId(req),
        public_page: readGraphPublicPage(req.body, id),
      }
      const current = updateData.graph || updateData.public_page ? GraphWorkflowModel.findById(id) : null
      if (current && (updateData.public_page?.is_public_page ?? current.is_public_page)) {
        assertGraphPublishable(updateData.graph ?? parseWorkflowGraph(current.graph_json))
      }
      if (updateData.graph) {
        validateGraphExposedInputIds(updateData.graph.metadata?.exposed_inputs ?? [])
        assertSaverMayUseProfiles(updateData.graph, current ? parseWorkflowGraph(current.graph_json) : null, getRequesterAccountId(req))
      }

      const { updated, scheduleMaintenance, conflict, revision, missing } = GraphWorkflowScheduleService.updateWorkflow(id, updateData, expectedRevision)
      if (missing) return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      if (conflict) {
        return res.status(409).json({ success: false, error: '워크플로가 바뀌었어. 새로 불러와줘.' })
      }
      return res.json({
        success: true,
        data: {
          id,
          revision,
          message: updated ? 'Graph workflow updated successfully' : 'No changes applied',
          schedule_maintenance: scheduleMaintenance,
        },
      } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof GraphRunInputError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      if (error instanceof PublicWorkflowSettingsError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      console.error('Error updating graph workflow:', error)
      return res.status(500).json({ success: false, error: 'Failed to update graph workflow' } as ModuleGraphResponse)
    }
  }))

  router.delete('/:id', requireDelete, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    try {
      const scheduleMaintenance = GraphWorkflowScheduleService.deleteWorkflow(id)
      if (!scheduleMaintenance) {
        return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      }

      return res.json({
        success: true,
        data: {
          message: 'Graph workflow deleted successfully',
          schedule_maintenance: scheduleMaintenance,
        },
      } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error deleting graph workflow:', error)
      return res.status(500).json({ success: false, error: 'Failed to delete graph workflow' } as ModuleGraphResponse)
    }
  }))

  return router
}

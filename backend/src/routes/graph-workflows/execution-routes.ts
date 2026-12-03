import { requireAuth } from '../../middleware/authMiddleware';
import { Router, type Request, type Response } from 'express'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphExecutionModel } from '../../models/GraphExecution'
import { GraphWorkflowExecutionQueue } from '../../services/graphWorkflowExecutionQueue'
import { decorateGraphExecutionRecord, decorateGraphExecutionRecords } from '../../services/graphWorkflowViewService'
import { asyncHandler } from '../../middleware/asyncHandler'
import { routeParam } from '../routeParam'
import { sendRouteBadRequest } from '../routeValidation'
import type { ModuleGraphResponse } from '../../types/moduleGraph'
import { parseGraphExecutionInputValues, parseGraphRouteInteger } from './route-helpers'
import { GenerationTargetGroupService } from '../../services/generationTargetGroupService'
import { getRequesterAccountId } from '../requester-session-helpers'
import { ComfyInputValidationError, validateComfyPromptData } from '../../services/prepareComfyPromptData'
import type { GraphWorkflowDocument } from '../../types/moduleGraph'
import { GRAPH_IMAGE_AUTHORITY_INPUT } from '../../services/graph-workflow-executor/graphImageAuthority'
import { assertNoApiFilePaths } from '../../services/graph-workflow-executor/apiFileInput'
import { getGraphNodeRunStates } from '../../services/graph-workflow-executor/node-progress'

/**
 * 실행 단위 기본 결과 그룹(output_group_id | output_group_path)을 해석한다.
 * 실패하면 응답을 보내고 undefined 를 돌려준다.
 */
function resolveExecutionOutputGroup(req: Request, res: Response): { groupId: number | null } | undefined {
  const accountId = getRequesterAccountId(req)
  const resolved = GenerationTargetGroupService.resolveForAccount(accountId, {
    groupId: req.body?.output_group_id,
    groupPath: req.body?.output_group_path,
  })
  if (!resolved.ok) {
    res.status(resolved.status).json({ success: false, error: resolved.error } as ModuleGraphResponse)
    return undefined
  }
  return { groupId: resolved.groupId }
}

const MAX_EXECUTION_REPEAT_COUNT = 32

/** How many times to queue the run; a body without a usable count runs once. */
function parseExecutionRepeatCount(value: unknown) {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(MAX_EXECUTION_REPEAT_COUNT, Math.max(1, value)) : 1
}

/** The stored-file name typed on the run screen, cut to the length the generation queue accepts. */
function parseExecutionFileName(value: unknown) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 1000) : undefined
}

/** Apply the same upload-value boundary to supplied graph media and Director inputs before enqueue. */
function validateGraphMediaInputs(graph: GraphWorkflowDocument, inputValues?: Record<string, unknown>) {
  if (!inputValues) return
  if (Object.prototype.hasOwnProperty.call(inputValues, GRAPH_IMAGE_AUTHORITY_INPUT)) {
    throw new ComfyInputValidationError('그래프 이미지 권한은 서버에서만 설정할 수 있어.')
  }
  const exposed = new Map((graph.metadata?.exposed_inputs ?? []).map((input) => [input.id, input]))
  for (const [id, rawValue] of Object.entries(inputValues)) {
    const input = exposed.get(id)
    assertNoApiFilePaths(rawValue, input?.port_key)
    const mediaInput = !input || ['image', 'mask', 'video', 'audio', 'any'].includes(input.data_type)
    const values = Array.isArray(rawValue) ? rawValue : [rawValue]
    for (const value of values) {
      if (mediaInput) validateComfyPromptData([{ id, type: 'image' }], { [id]: value })
      validateComfyPromptData([{ id, type: 'node', node_editor: 'minimax_h3_director_dasiwa' }], { [id]: value })
    }
  }
}

const DEFAULT_EXECUTION_LIST_LIMIT = 20
const MAX_EXECUTION_LIST_LIMIT = 200

/** Parse one optional list query integer, clamped to [min, max]; invalid input falls back. */
function parseBoundedListInteger(value: unknown, fallback: number, min: number, max: number) {
  if (typeof value !== 'string' || value.trim() === '') {
    return fallback
  }

  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    return fallback
  }

  return Math.min(max, Math.max(min, parsed))
}

export function createGraphWorkflowExecutionRoutes() {
  const router = Router()

  router.get('/:id/executions', asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    const limit = parseBoundedListInteger(req.query.limit, DEFAULT_EXECUTION_LIST_LIMIT, 1, MAX_EXECUTION_LIST_LIMIT)
    const offset = parseBoundedListInteger(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER)

    try {
      const executions = decorateGraphExecutionRecords(GraphExecutionModel.findByWorkflow(id, limit, offset))
      const counts = GraphExecutionModel.countByWorkflow(id)
      // `data` stays the plain array for existing clients; paging/counts ride along in `meta`.
      return res.json({
        success: true,
        data: executions,
        meta: {
          ...counts,
          limit,
          offset,
          has_more: offset + executions.length < counts.total,
        },
      })
    } catch (error) {
      console.error('Error getting graph executions:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph executions' } as ModuleGraphResponse)
    }
  }))

  router.get('/executions/:executionId/status', asyncHandler(async (req: Request, res: Response) => {
    const executionId = parseGraphRouteInteger(req.params.executionId)
    if (isNaN(executionId)) {
      return sendRouteBadRequest(res, 'Invalid execution ID')
    }

    try {
      const execution = GraphExecutionModel.findById(executionId)
      if (!execution) {
        return res.status(404).json({ success: false, error: 'Execution not found' } as ModuleGraphResponse)
      }

      const runtimeState = GraphWorkflowExecutionQueue.getExecutionRuntimeState(executionId)
      return res.json({
        success: true,
        data: {
          id: execution.id,
          status: execution.status,
          updated_date: execution.updated_date,
          completed_at: execution.completed_at,
          error_message: execution.error_message,
          failed_node_id: execution.failed_node_id,
          queue_position: runtimeState.queue_position,
          cancel_requested: runtimeState.cancel_requested,
        },
      } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph execution status:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph execution status' } as ModuleGraphResponse)
    }
  }))

  router.get('/executions/:executionId/progress', asyncHandler(async (req: Request, res: Response) => {
    const executionId = parseGraphRouteInteger(req.params.executionId)
    if (isNaN(executionId)) return sendRouteBadRequest(res, 'Invalid execution ID')
    const execution = GraphExecutionModel.findById(executionId)
    if (!execution) return res.status(404).json({ success: false, error: 'Execution not found' })
    let plan: { orderedNodeIds?: string[]; reusedNodeIds?: string[] } | null = null
    try { plan = execution.execution_plan ? JSON.parse(execution.execution_plan) : null } catch { /* Match the detail view's empty-plan fallback. */ }
    return res.json({ success: true, data: {
      execution: { execution_plan: plan ? JSON.stringify({ orderedNodeIds: plan.orderedNodeIds, reusedNodeIds: plan.reusedNodeIds }) : null },
      nodes: getGraphNodeRunStates(executionId),
    } })
  }))

  router.get('/executions/:executionId', asyncHandler(async (req: Request, res: Response) => {
    const executionId = parseGraphRouteInteger(req.params.executionId)
    if (isNaN(executionId)) {
      return sendRouteBadRequest(res, 'Invalid execution ID')
    }

    try {
      const execution = GraphExecutionModel.findById(executionId)
      if (!execution) {
        return res.status(404).json({ success: false, error: 'Execution not found' } as ModuleGraphResponse)
      }

      return res.json({ success: true, data: { execution: decorateGraphExecutionRecord(execution) } } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph execution:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph execution' } as ModuleGraphResponse)
    }
  }))

  router.post('/:id/execute', requireAuth, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    try {
      const inputValues = parseGraphExecutionInputValues(req.body?.input_values)
      const workflow = GraphWorkflowModel.findById(id)
      if (!workflow) {
        return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      }
      validateGraphMediaInputs(JSON.parse(workflow.graph_json) as GraphWorkflowDocument, inputValues)
      const outputGroup = resolveExecutionOutputGroup(req, res)
      if (!outputGroup) {
        return
      }
      const runs = GraphWorkflowExecutionQueue.enqueueMany(id, parseExecutionRepeatCount(req.body?.count), inputValues, undefined, false, {
        outputGroupId: outputGroup.groupId,
        fileName: parseExecutionFileName(req.body?.file_name),
        requestedByAccountId: getRequesterAccountId(req),
      })
      return res.status(201).json({ success: true, data: { ...runs[0], executionIds: runs.map((run) => run.executionId) } } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof ComfyInputValidationError) return sendRouteBadRequest(res, error.message)
      console.error('Error executing graph workflow:', error)
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to execute graph workflow',
      } as ModuleGraphResponse)
    }
  }))

  router.post('/:id/nodes/:nodeId/execute', requireAuth, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    const nodeId = routeParam(req.params.nodeId)
    if (isNaN(id) || !nodeId) {
      return sendRouteBadRequest(res, 'Invalid graph workflow or node ID')
    }

    try {
      const workflow = GraphWorkflowModel.findById(id)
      if (!workflow) {
        return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
      }

      const graph = workflow.graph_json ? JSON.parse(workflow.graph_json) : { nodes: [], edges: [] }
      const nodeExists = Array.isArray(graph.nodes) && graph.nodes.some((node: { id?: string }) => node.id === nodeId)
      if (!nodeExists) {
        return res.status(404).json({ success: false, error: 'Graph node not found' } as ModuleGraphResponse)
      }

      const inputValues = parseGraphExecutionInputValues(req.body?.input_values)
      validateGraphMediaInputs(graph as GraphWorkflowDocument, inputValues)
      const forceRerun = req.body?.force_rerun === true
      const outputGroup = resolveExecutionOutputGroup(req, res)
      if (!outputGroup) {
        return
      }
      const result = GraphWorkflowExecutionQueue.enqueue(id, inputValues, nodeId, forceRerun, { outputGroupId: outputGroup.groupId, requestedByAccountId: getRequesterAccountId(req) })
      return res.status(201).json({ success: true, data: result } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof ComfyInputValidationError) return sendRouteBadRequest(res, error.message)
      console.error('Error executing graph node:', error)
      return res.status(500).json({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to execute graph node',
      } as ModuleGraphResponse)
    }
  }))

  router.post('/executions/:executionId/cancel', requireAuth, asyncHandler(async (req: Request, res: Response) => {
    const executionId = parseGraphRouteInteger(req.params.executionId)
    if (isNaN(executionId)) {
      return sendRouteBadRequest(res, 'Invalid execution ID')
    }

    try {
      const result = GraphWorkflowExecutionQueue.cancel(executionId)
      if (!result.success && result.status === 'not_found') {
        return res.status(404).json({ success: false, error: result.message } as ModuleGraphResponse)
      }

      return res.json({ success: result.success, data: result, error: result.success ? undefined : result.message } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error cancelling graph execution:', error)
      return res.status(500).json({ success: false, error: 'Failed to cancel graph execution' } as ModuleGraphResponse)
    }
  }))

  return router
}

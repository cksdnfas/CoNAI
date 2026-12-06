import { requireAuth, requireEdit, requireRunAccess } from '../../middleware/authMiddleware';
import { Router, type NextFunction, type Request, type Response } from 'express'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphExecutionModel, parseGraphExecutionOutputs } from '../../models/GraphExecution'
import { GraphWorkflowExecutionQueue } from '../../services/graphWorkflowExecutionQueue'
import { decorateGraphExecutionRecord, decorateGraphExecutionRecords } from '../../services/graphWorkflowViewService'
import { asyncHandler } from '../../middleware/asyncHandler'
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel'
import { getActiveFileOrBlock, getExistingActiveFilePathOrBlock, serveThumbnailOrOriginal } from '../images/query-file-helpers'
import { streamCacheableFile, streamRangeFile } from '../images/query-file-response-helpers'
import { sendAudioCandidateFile } from '../audioCandidateFileResponse'
import { audioResultsByCandidate } from '../../services/audio/audioJobCandidates'
import { audioCandidateFile } from '../../services/audio/audioService'
import { routeParam } from '../routeParam'
import { sendRouteBadRequest } from '../routeValidation'
import type { ModuleGraphResponse } from '../../types/moduleGraph'
import { executionAccountScope, findOwnExecution, parseGraphExecutionInputValues, parseGraphRouteInteger } from './route-helpers'
import { resolveExecutionOutputGroup, respondWithGraphRun, validateGraphMediaInputs } from './run-handler'
import { getRequester, getRequesterAccountId } from '../requester-session-helpers'
import { ComfyInputValidationError } from '../../services/prepareComfyPromptData'
import type { GraphWorkflowDocument } from '../../types/moduleGraph'
import { assertRunnerInputsAllowed, GraphRunInputError, normalizeGraphRunInputValues } from '../../services/graph-workflow-executor/graphRunRules'
import { getGraphNodeRunStates } from '../../services/graph-workflow-executor/node-progress'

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
      const scope = executionAccountScope(req)
      const executions = decorateGraphExecutionRecords(GraphExecutionModel.findByWorkflow(id, limit, offset, scope))
      const counts = GraphExecutionModel.countByWorkflow(id, scope)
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
      const execution = findOwnExecution(req, executionId)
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
    const execution = findOwnExecution(req, executionId)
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
      const execution = findOwnExecution(req, executionId)
      if (!execution) {
        return res.status(404).json({ success: false, error: 'Execution not found' } as ModuleGraphResponse)
      }

      return res.json({ success: true, data: { execution: decorateGraphExecutionRecord(execution) } } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph execution:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph execution' } as ModuleGraphResponse)
    }
  }))

  // A result that is a library image or video without its own history row: its runner sees it without reading the
  // library. The bare address answers with the picture or poster frame, `/file` with the file a video plays from.
  const serveRunMedia = (asFile: boolean) => asyncHandler(async (req: Request, res: Response) => {
    const execution = findOwnExecution(req, parseGraphRouteInteger(routeParam(req.params.executionId)))
    const output = parseGraphExecutionOutputs(execution?.outputs).find((entry) => entry.composite_hash === req.params.compositeHash)
    const metadata = output?.composite_hash ? MediaMetadataModel.findByHash(output.composite_hash) : null
    if (!output?.composite_hash || !metadata) {
      return res.status(404).json({ success: false, error: 'Execution result not found' } as ModuleGraphResponse)
    }
    const file = await getActiveFileOrBlock(res, output.composite_hash, 'Execution result not found')
    if (!file) return undefined
    if (!asFile) return serveThumbnailOrOriginal(req, res, output.composite_hash, metadata, file)
    const filePath = await getExistingActiveFilePathOrBlock(res, file, { missingError: 'Execution result not found' })
    if (!filePath) return undefined
    return file.mime_type.startsWith('video/') ? streamRangeFile(req, res, filePath, file.mime_type) : streamCacheableFile(req, res, filePath, file.mime_type)
  })
  router.get('/executions/:executionId/media/:compositeHash', serveRunMedia(false))
  router.get('/executions/:executionId/media/:compositeHash/file', serveRunMedia(true))

  // A sound result streams through its run, so its runner plays it without the audio workspace.
  router.get('/executions/:executionId/audio/:candidateId', (req: Request, res: Response, next: NextFunction) => {
    const execution = findOwnExecution(req, parseGraphRouteInteger(routeParam(req.params.executionId)))
    const candidateId = routeParam(req.params.candidateId)
    const listed = parseGraphExecutionOutputs(execution?.outputs).some((entry) => entry.audio_candidate_id === candidateId)
    if (!listed || !audioResultsByCandidate([candidateId]).has(candidateId)) {
      return res.status(404).json({ success: false, error: 'Execution result not found' } as ModuleGraphResponse)
    }
    const { candidate, file } = audioCandidateFile(candidateId)
    return sendAudioCandidateFile(req, res, next, candidate, file)
  })

  router.post('/:id/execute', requireRunAccess, asyncHandler(async (req: Request, res: Response) => {
    const id = parseGraphRouteInteger(req.params.id)
    if (isNaN(id)) {
      return sendRouteBadRequest(res, 'Invalid graph workflow ID')
    }

    const workflow = GraphWorkflowModel.findById(id)
    if (!workflow) {
      return res.status(404).json({ success: false, error: 'Graph workflow not found' } as ModuleGraphResponse)
    }
    return respondWithGraphRun(req, res, workflow)
  }))

  // Running one node is an editing tool; a runner runs the whole workflow.
  router.post('/:id/nodes/:nodeId/execute', requireEdit, asyncHandler(async (req: Request, res: Response) => {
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

      const inputValues = normalizeGraphRunInputValues((graph as GraphWorkflowDocument).metadata?.exposed_inputs ?? [], parseGraphExecutionInputValues(req.body?.input_values))
      validateGraphMediaInputs(graph as GraphWorkflowDocument, inputValues)
      assertRunnerInputsAllowed(graph as GraphWorkflowDocument, inputValues, { requester: getRequester(req) })
      const forceRerun = req.body?.force_rerun === true
      const outputGroup = resolveExecutionOutputGroup(req, res)
      if (!outputGroup) {
        return
      }
      const result = GraphWorkflowExecutionQueue.enqueue(id, inputValues, nodeId, forceRerun, { outputGroupId: outputGroup.groupId, requestedByAccountId: getRequesterAccountId(req) })
      return res.status(201).json({ success: true, data: result } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof ComfyInputValidationError) return sendRouteBadRequest(res, error.message)
      if (error instanceof GraphRunInputError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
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
      if (!findOwnExecution(req, executionId)) {
        return res.status(404).json({ success: false, error: 'Execution not found' } as ModuleGraphResponse)
      }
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

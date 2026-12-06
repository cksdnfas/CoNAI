import type { Request, Response } from 'express'
import { assertNoApiFilePaths } from '../../services/graph-workflow-executor/apiFileInput'
import { assertRunnerInputsAllowed, GraphRunInputError, normalizeGraphRunInputValues } from '../../services/graph-workflow-executor/graphRunRules'
import { GenerationTargetGroupService } from '../../services/generationTargetGroupService'
import { QueueRoleLimitError } from '../../services/generation-queue/queueEnqueue'
import { checkWorkflowRoleQueueLimit } from '../../services/generation-queue/queueRoleLimitPolicy'
import { GraphWorkflowExecutionQueue } from '../../services/graphWorkflowExecutionQueue'
import { ComfyInputValidationError, validateComfyPromptData } from '../../services/prepareComfyPromptData'
import { graphRoleLimitInput } from '../../services/publicWorkflows'
import type { GraphWorkflowDocument, GraphWorkflowRecord, ModuleGraphResponse } from '../../types/moduleGraph'
import { sendQueueRoleLimitError } from '../generation-queue/queue-route-helpers'
import { getRequester, getRequesterAccountId, getRequesterAccountType } from '../requester-session-helpers'
import { sendRouteBadRequest } from '../routeValidation'
import { parseGraphExecutionInputValues } from './route-helpers'

/**
 * 실행 단위 기본 결과 그룹(output_group_id | output_group_path)을 해석한다.
 * 실패하면 응답을 보내고 undefined 를 돌려준다.
 */
export function resolveExecutionOutputGroup(req: Request, res: Response): { groupId: number | null } | undefined {
  const resolved = GenerationTargetGroupService.resolveForAccount(getRequesterAccountId(req), {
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
export function validateGraphMediaInputs(graph: GraphWorkflowDocument, inputValues?: Record<string, unknown>) {
  if (!inputValues) return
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

/** Queue runs of a whole workflow for the requester and answer the request, from the run screen and the public page alike. */
export function respondWithGraphRun(req: Request, res: Response, workflow: GraphWorkflowRecord, maxCount = MAX_EXECUTION_REPEAT_COUNT) {
  try {
    const count = parseExecutionRepeatCount(req.body?.count)
    if (count > maxCount) return sendRouteBadRequest(res, `한 번에 ${maxCount}개까지만 넣을 수 있어.`)
    const graph = JSON.parse(workflow.graph_json) as GraphWorkflowDocument
    const inputValues = normalizeGraphRunInputValues(graph.metadata?.exposed_inputs ?? [], parseGraphExecutionInputValues(req.body?.input_values))
    validateGraphMediaInputs(graph, inputValues)
    assertRunnerInputsAllowed(graph, inputValues, { requester: getRequester(req) })
    const accountId = getRequesterAccountId(req)
    const overLimit = checkWorkflowRoleQueueLimit({ ...graphRoleLimitInput(workflow, accountId, getRequesterAccountType(req)), requestedCount: count })
    if (overLimit) throw new QueueRoleLimitError(overLimit)
    // Last, because a path creates the groups it names.
    const outputGroup = resolveExecutionOutputGroup(req, res)
    if (!outputGroup) return undefined
    const runs = GraphWorkflowExecutionQueue.enqueueMany(workflow.id, count, inputValues, undefined, false, {
      outputGroupId: outputGroup.groupId,
      fileName: parseExecutionFileName(req.body?.file_name),
      requestedByAccountId: accountId,
    })
    return res.status(201).json({ success: true, data: { ...runs[0], executionIds: runs.map((run) => run.executionId) } } as ModuleGraphResponse)
  } catch (error) {
    if (sendQueueRoleLimitError(res, error)) return undefined
    if (error instanceof ComfyInputValidationError) return sendRouteBadRequest(res, error.message)
    if (error instanceof GraphRunInputError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
    console.error('Error executing graph workflow:', error)
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to execute graph workflow',
    } as ModuleGraphResponse)
  }
}

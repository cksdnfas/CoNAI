import type { GraphNodeRunState } from '@conai/shared'
import { publishGraphExecutionProgressEvent } from '../runtime-events/runtimeEventPublishers'

/** Node states live in memory only: a finished run keeps them until this many newer runs started, a restart drops them. */
const KEPT_EXECUTIONS = 20
/** Node changes of one execution coalesce into one hint per window so long or looping runs do not flood the replay buffer. */
const PROGRESS_EVENT_WINDOW_MS = 500

const statesByExecution = new Map<number, Map<string, GraphNodeRunState>>()
const pendingProgressExecutionIds = new Set<number>()
let progressFlushTimer: NodeJS.Timeout | null = null

function queueProgressEvent(executionId: number) {
  pendingProgressExecutionIds.add(executionId)
  if (progressFlushTimer) return
  progressFlushTimer = setTimeout(() => {
    progressFlushTimer = null
    const executionIds = [...pendingProgressExecutionIds]
    pendingProgressExecutionIds.clear()
    for (const execution_id of executionIds) publishGraphExecutionProgressEvent({ execution_id })
  }, PROGRESS_EVENT_WINDOW_MS)
  progressFlushTimer.unref()
}

/** Record where one node of a run stands and tell open progress views to refetch. */
export function setGraphNodeRunState(executionId: number, nodeId: string, state: GraphNodeRunState) {
  let states = statesByExecution.get(executionId)
  if (!states) {
    states = new Map()
    statesByExecution.set(executionId, states)
    if (statesByExecution.size > KEPT_EXECUTIONS) {
      statesByExecution.delete(statesByExecution.keys().next().value as number)
    }
  }
  states.set(nodeId, state)
  queueProgressEvent(executionId)
}

/** Node states of a run; empty for a run that has not started a node, is older than the kept window, or ran before a restart. */
export function getGraphNodeRunStates(executionId: number): Record<string, GraphNodeRunState> {
  return Object.fromEntries(statesByExecution.get(executionId) ?? [])
}

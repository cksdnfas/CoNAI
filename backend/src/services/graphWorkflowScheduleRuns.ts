import { getUserSettingsDb } from '../database/userSettingsDb'
import { GraphExecutionModel } from '../models/GraphExecution'
import { GraphWorkflowExecutionQueue } from './graphWorkflowExecutionQueue'
import { encodeQueuedExecutionMetadata } from './graphWorkflowExecutionQueueMetadata'
import { publishGraphExecutionEvent } from './runtime-events/runtimeEventPublishers'

/** Shared by timed reservations, run now and the wallpaper quick-run button. */
export function parseStoredScheduleInputValues(value?: string | null) {
  if (!value) {
    return undefined
  }

  return JSON.parse(value) as Record<string, unknown>
}

export function enqueueScheduleRuns(params: {
  scheduleId: number
  workflowId: number
  inputValues?: Record<string, unknown>
  requestedCount: number
  maxRunCount?: number | null
  /** The poller's just-read count of queued, running and completed executions. */
  reservedRunCount?: number
  requestedByAccountId: number | null
  /** The timed claim owns the transaction and has already read the workflow version under its write lock. */
  deferDispatch?: { workflowVersion: number }
}) {
  let allowedCount = Math.max(0, params.requestedCount)
  if (allowedCount > 0 && params.maxRunCount != null) {
    const reserved = params.reservedRunCount ?? GraphExecutionModel.countReservedByScheduleId(params.scheduleId)
    allowedCount = Math.min(allowedCount, Math.max(0, params.maxRunCount - reserved))
  }
  const { workflowId, scheduleId, requestedByAccountId, inputValues, deferDispatch } = params
  let executionIds: number[]
  let dispatch: (() => void) | undefined
  if (deferDispatch) {
    // GraphExecutionModel.create publishes immediately, even if the schedule write later rolls back.
    const insert = getUserSettingsDb().prepare(`
      INSERT INTO graph_executions (graph_workflow_id, graph_version, status, trigger_type, schedule_id, execution_plan, requested_by_account_id)
      VALUES (?, ?, 'queued', 'schedule', ?, ?, ?)
    `)
    const plan = encodeQueuedExecutionMetadata({ inputValues, forceRerun: false })
    executionIds = []
    for (let i = 0; i < Math.floor(allowedCount); i++) {
      const row = insert.run(workflowId, deferDispatch.workflowVersion, scheduleId, plan, requestedByAccountId)
      if (!row.changes) throw new Error(`Schedule ${scheduleId} execution was not queued`)
      executionIds.push(Number(row.lastInsertRowid))
    }
    dispatch = () => {
      for (const id of executionIds) {
        publishGraphExecutionEvent({
          execution_id: id, graph_workflow_id: workflowId, status: 'queued', trigger_type: 'schedule', schedule_id: scheduleId,
        }, requestedByAccountId)
      }
      if (executionIds.length) GraphWorkflowExecutionQueue.processQueue()
    }
  } else {
    executionIds = GraphWorkflowExecutionQueue.enqueueMany(workflowId, allowedCount, inputValues, undefined, false, {
      triggerType: 'schedule', scheduleId, requestedByAccountId,
    }).map(result => result.executionId)
  }

  return {
    requested_count: params.requestedCount,
    enqueued_count: executionIds.length,
    execution_ids: executionIds,
    ...(dispatch && { dispatch }),
  }
}

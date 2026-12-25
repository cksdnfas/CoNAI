import { getUserSettingsDb } from '../database/userSettingsDb'
import { GraphExecutionModel } from '../models/GraphExecution'
import { GraphWorkflowScheduleModel, type DueGraphWorkflowSchedule } from '../models/GraphWorkflowSchedule'
import { GraphWorkflowModel } from '../models/GraphWorkflow'
import type {
  GraphWorkflowScheduleRecord,
  GraphWorkflowScheduleStatus,
  GraphWorkflowScheduleUpdateData,
  GraphWorkflowUpdateData,
} from '../types/moduleGraph'
import { GraphWorkflowExecutionQueue, RUNNING_EXECUTION_RESTART_MESSAGE } from './graphWorkflowExecutionQueue'
import { enqueueScheduleRuns, parseStoredScheduleInputValues } from './graphWorkflowScheduleRuns'
import { buildRuntimeInputSignature } from './graph-workflow-executor/shared'
import { resolveAutomationRunAs } from './automationRunAs'
import { AutomationSwitch } from './automationSwitch'
import { followingRunAt, initialRunAt } from './scheduleTiming'

const DEFAULT_POLL_INTERVAL_MS = 15_000

function timingOf(schedule: GraphWorkflowScheduleRecord) {
  return {
    scheduleType: schedule.schedule_type,
    runAt: schedule.run_at,
    intervalMinutes: schedule.interval_minutes,
    dailyTime: schedule.daily_time,
    timezone: schedule.timezone,
  }
}

function normalizeRunEnqueueCount(value?: number | null) {
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    return 1
  }

  return Math.min(Math.max(parsed, 1), 100)
}

/** Manage persisted workflow autorun schedules and feed due work into the existing execution queue. */
export class GraphWorkflowScheduleService {
  private static pollTimer: NodeJS.Timeout | null = null
  private static isPolling = false
  private static activePoll: Promise<void> | null = null

  /** Build one stable signature for stored schedule input values. */
  static buildInputSignature(inputValues?: Record<string, unknown> | null) {
    return buildRuntimeInputSignature(inputValues ?? {})
  }

  /** Calculate the first due timestamp for one new or resumed schedule (daily times read in its time zone). */
  static buildInitialNextRunAt(params: {
    scheduleType: GraphWorkflowScheduleRecord['schedule_type']
    runAt?: string | null
    intervalMinutes?: number | null
    dailyTime?: string | null
    timezone?: string | null
    now?: Date
  }) {
    return initialRunAt(params, params.now ?? new Date())
  }

  /**
   * The last-execution link a schedule keeps when it is switched back on. Switching it on acknowledges a failed last
   * run, so the link is cleared (null) and the next due time runs instead of stopping on that failure again; a run
   * still in progress stays linked (undefined keeps it), so a failure after the resume still stops the schedule.
   */
  static lastExecutionIdOnResume(schedule: GraphWorkflowScheduleRecord) {
    if (!schedule.last_execution_id) {
      return undefined
    }

    return GraphExecutionModel.findById(schedule.last_execution_id)?.status === 'failed' ? null : undefined
  }

  /** Start the schedule polling loop once per process. */
  static start() {
    if (this.pollTimer) {
      return false
    }

    this.requestPoll()
    this.pollTimer = setInterval(() => {
      this.requestPoll()
    }, DEFAULT_POLL_INTERVAL_MS)

    console.log(`⏰ Graph workflow schedule service ready (${DEFAULT_POLL_INTERVAL_MS}ms)`)
    return true
  }

  /** Stop the schedule polling loop. */
  static stop() {
    if (!this.pollTimer) {
      return false
    }

    clearInterval(this.pollTimer)
    this.pollTimer = null
    return true
  }

  /** Stop future polling and wait for the current reservation pass to finish. */
  static async stopAndDrain() {
    const stopped = this.stop()
    await this.activePoll
    return stopped
  }

  private static requestPoll() {
    if (this.activePoll) {
      return
    }

    const poll = this.pollDueSchedules().finally(() => {
      if (this.activePoll === poll) {
        this.activePoll = null
      }
    })
    this.activePoll = poll
  }

  /** Do not announce a pause or abort a live run until the graph, its version and the queue have committed. */
  static updateWorkflow(workflowId: number, data: GraphWorkflowUpdateData, expectedRevision?: number) {
    const { saved, maintenance } = getUserSettingsDb().transaction(() => {
      const saved = GraphWorkflowModel.update(workflowId, data, expectedRevision)
      if (!saved.versionChanged) return { saved, maintenance: null }
      const ids = GraphWorkflowScheduleModel.stagePauseForWorkflowChange(workflowId)
      return { saved, maintenance: { ids, queue: GraphExecutionModel.stageQueuedScheduleCancellation(ids) } }
    }).immediate()
    if (!maintenance) return { ...saved, scheduleMaintenance: null }
    GraphWorkflowScheduleModel.publishChanges(maintenance.ids)
    return { ...saved, scheduleMaintenance: { pausedScheduleCount: maintenance.ids.length, ...this.finishQueueCancellation(maintenance) } }
  }

  private static finishQueueCancellation({ ids, queue }: { ids: number[]; queue: ReturnType<typeof GraphExecutionModel.stageQueuedScheduleCancellation> }) {
    queue.publish()
    return { cancelled: queue.cancelled, runningCancellationRequested: GraphWorkflowExecutionQueue.cancelRunningByScheduleIds(ids) }
  }

  static pauseSchedule(id: number, expectedRevision: number, expectedGraphVersion?: number) {
    const ids = [id]
    const queue = getUserSettingsDb().transaction(() => {
      const updated = GraphWorkflowScheduleModel.writeUpdate(id, { status: 'paused', next_run_at: null,
        stop_reason_code: 'manual_pause', stop_reason_message: '사용자가 예약작업을 일시정지했어.' }, expectedRevision, expectedGraphVersion)
      return updated ? GraphExecutionModel.stageQueuedScheduleCancellation(ids) : null
    }).immediate()
    if (!queue) return null
    GraphWorkflowScheduleModel.publishChanges(ids)
    return this.finishQueueCancellation({ ids, queue })
  }

  static deleteSchedule(id: number) {
    const ids = [id]
    const queue = getUserSettingsDb().transaction(() => {
      // Deletion sets graph_executions.schedule_id to NULL, so capture the queue transition first.
      const pending = GraphExecutionModel.stageQueuedScheduleCancellation(ids)
      return GraphWorkflowScheduleModel.delete(id) ? pending : null
    }).immediate()
    return queue ? this.finishQueueCancellation({ ids, queue }) : null
  }

  static deleteWorkflow(workflowId: number) {
    const db = getUserSettingsDb()
    const removed = db.transaction(() => {
      const ids = db.prepare('SELECT id FROM graph_workflow_schedules WHERE graph_workflow_id = ?').pluck().all(workflowId) as number[]
      const queue = GraphExecutionModel.stageQueuedScheduleCancellation(ids)
      // FK cascades remove the schedules and executions together; a rejected delete must keep them all.
      return GraphWorkflowModel.delete(workflowId) ? { deletedScheduleCount: ids.length, queue } : null
    }).immediate()
    if (!removed) return null
    removed.queue.publish()
    return { deletedScheduleCount: removed.deletedScheduleCount, cancelled: removed.queue.cancelled,
      runningCancellationRequested: GraphWorkflowExecutionQueue.abortDeletedWorkflowRuns([workflowId]) }
  }

  /** Poll due schedules and enqueue the work that is now safe to reserve. */
  private static async pollDueSchedules() {
    if (this.isPolling) {
      return
    }

    this.isPolling = true
    try {
      // The stop-everything switch: due schedules wait until it is off again.
      if (AutomationSwitch.isPaused()) return
      const now = new Date()
      const dueSchedules = GraphWorkflowScheduleModel.findDueSchedules(now.toISOString())
      for (const schedule of dueSchedules) {
        // One schedule that throws must not hold back the others due in this tick.
        try {
          await this.handleDueSchedule(schedule, now)
        } catch (error) {
          console.error(`Graph workflow schedule ${schedule.id} failed:`, error)
        }
      }
    } catch (error) {
      console.error('Graph workflow schedule polling failed:', error)
    } finally {
      this.isPolling = false
    }
  }

  /** Validate one due schedule and enqueue the configured number of next executions when allowed. */
  private static async handleDueSchedule(due: DueGraphWorkflowSchedule, now: Date) {
    const change = getUserSettingsDb().transaction(() => this.claimDueSchedule(due, now)).immediate()
    if (!change) return
    GraphWorkflowScheduleModel.publishChanges([due.id])
    change.afterCommit?.()
  }

  private static claimDueSchedule(due: DueGraphWorkflowSchedule, now: Date) {
    // Advancing a recurring schedule's next_run_at alone does not change its editor revision.
    const schedule = GraphWorkflowScheduleModel.findCurrentDue(due)
    if (!schedule) return
    const update = (data: GraphWorkflowScheduleUpdateData, afterCommit?: () => void) => {
      if (!GraphWorkflowScheduleModel.writeUpdate(schedule.id, data, schedule.revision)) {
        throw new Error(`Schedule ${schedule.id} changed during reservation`)
      }
      return { afterCommit }
    }

    if (schedule.workflow_version == null) {
      return update({
        status: 'paused',
        stop_reason_code: 'workflow_missing',
        stop_reason_message: '연결된 워크플로우가 더 이상 없어.',
        next_run_at: null,
      })
    }

    if (schedule.confirmed_graph_version != null && schedule.workflow_version !== schedule.confirmed_graph_version) {
      return update({
        status: 'paused',
        stop_reason_code: 'workflow_changed',
        stop_reason_message: '워크플로우가 바뀌어서 다시 시작 전에 검토가 필요해.',
      }, () => GraphWorkflowExecutionQueue.cancelQueuedByScheduleIds([schedule.id]))
    }

    const executionSummary = GraphExecutionModel.countStatusesByScheduleIds([schedule.id]).get(schedule.id) ?? {
      completed: 0,
      queued: 0,
      running: 0,
      failed: 0,
      cancelled: 0,
    }
    const activeOverlapCount = executionSummary.queued + executionSummary.running
    const reservedRunCount = executionSummary.completed + executionSummary.queued + executionSummary.running
    // A run cut off by a server restart is not the workflow failing; the schedule goes on.
    const lastRunFailed = schedule.last_status === 'failed' && schedule.last_error !== RUNNING_EXECUTION_RESTART_MESSAGE
    if (lastRunFailed && (schedule.failure_policy ?? 'stop') !== 'continue') {
      return update({
        status: 'error_stopped',
        stop_reason_code: 'execution_failed',
        stop_reason_message: schedule.last_error || '예약 실행에 실패했어.',
        next_run_at: null,
      })
    }

    if (schedule.max_run_count !== null && schedule.max_run_count !== undefined && reservedRunCount >= schedule.max_run_count) {
      return update({
        status: 'completed',
        stop_reason_code: 'max_run_count_reached',
        stop_reason_message: '최대 예약 횟수에 도달했어.',
        next_run_at: null,
      })
    }

    // Saved before accounts were recorded: keeps running without one, as it always did.
    const runAs = schedule.run_as_account_id === null || schedule.run_as_account_id === undefined
      ? null
      // Saving a schedule only needs sign-in, so running it only needs the account to still be active.
      : resolveAutomationRunAs(schedule.run_as_account_id, [])
    if (runAs && !runAs.ok) {
      return update({
        status: 'paused',
        stop_reason_code: runAs.code,
        stop_reason_message: runAs.message,
        next_run_at: null,
      })
    }

    if (schedule.schedule_type !== 'once' && activeOverlapCount > 0) {
      const deferredNextRunAt = GraphWorkflowScheduleService.buildInitialNextRunAt({ ...timingOf(schedule), now })

      return update({
        status: 'active',
        next_run_at: deferredNextRunAt,
        stop_reason_code: null,
        stop_reason_message: null,
      })
    }

    const nextRunAt = followingRunAt(timingOf(schedule), schedule.next_run_at, now)
    const { execution_ids: executionIds, dispatch } = enqueueScheduleRuns({
      scheduleId: schedule.id, workflowId: schedule.graph_workflow_id, inputValues: parseStoredScheduleInputValues(schedule.input_values),
      requestedCount: normalizeRunEnqueueCount(schedule.run_enqueue_count), maxRunCount: schedule.max_run_count,
      reservedRunCount, requestedByAccountId: runAs?.ok ? runAs.requester.accountId : null,
      deferDispatch: { workflowVersion: schedule.workflow_version },
    })

    const nextStatus: GraphWorkflowScheduleStatus = schedule.schedule_type === 'once'
      ? 'completed'
      : schedule.max_run_count !== null && schedule.max_run_count !== undefined && reservedRunCount + executionIds.length >= schedule.max_run_count
        ? 'completed'
        : 'active'
    const completionReasonCode = schedule.schedule_type === 'once'
      ? 'one_time_consumed'
      : nextStatus === 'completed'
        ? 'max_run_count_reached'
        : null
    const completionReasonMessage = schedule.schedule_type === 'once'
      ? '1회 실행 예약이 이미 사용됐어.'
      : nextStatus === 'completed'
        ? '최대 예약 횟수에 도달했어.'
        : null

    return update({
      status: nextStatus,
      last_execution_id: executionIds.at(-1) ?? schedule.last_execution_id ?? null,
      last_enqueued_at: executionIds.length > 0 ? now.toISOString() : schedule.last_enqueued_at ?? null,
      next_run_at: nextStatus === 'completed' ? null : nextRunAt,
      stop_reason_code: completionReasonCode,
      stop_reason_message: completionReasonMessage,
    }, dispatch)
  }
}

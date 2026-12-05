import { getUserSettingsDb } from '../database/userSettingsDb'
import { GraphExecutionOutput, GraphExecutionRecord, GraphExecutionStatus, GraphExecutionTriggerType } from '../types/moduleGraph'
import { buildUpdateQuery, filterDefined, sqlLiteral } from '../utils/dynamicUpdate'
import { chunkSqliteValues, compareNewestFirst, sqliteInPlaceholders } from '../utils/sqliteBatch'
import { publishGraphExecutionEvent } from '../services/runtime-events/runtimeEventPublishers'

export type GraphExecutionStatusCounts = {
  completed: number
  queued: number
  running: number
  failed: number
  cancelled: number
}

export type GraphWorkflowRuntimeExecutionSummary = {
  queued_count: number
  running_count: number
  manual_queued_count: number
  manual_running_count: number
  schedule_queued_count: number
  schedule_running_count: number
  completed_count: number
  failed_count: number
  cancelled_count: number
  oldest_queued_at?: string | null
  latest_completed_at?: string | null
  latest_failed_at?: string | null
  latest_error_message?: string | null
}

export type GraphExecutionRecentActivity = {
  workflow_count: number
  queued: number
  running: number
  completed: number
  failed: number
  /** Final results written inside the window. */
  recent_results: number
  oldest_queued_at: string | null
  oldest_running_at: string | null
  latest_updated_at: string | null
}

/** Read a stored `outputs` column; an empty or unreadable value is no outputs. */
export function parseGraphExecutionOutputs(value: string | null | undefined): GraphExecutionOutput[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed as GraphExecutionOutput[] : []
  } catch {
    return []
  }
}

function createEmptyStatusCounts(): GraphExecutionStatusCounts {
  return {
    completed: 0,
    queued: 0,
    running: 0,
    failed: 0,
    cancelled: 0,
  }
}

/**
 * Publish one execution status event for the stored row.
 *
 * 상태 쓰기가 큐/실행기/복구 경로 여러 곳으로 갈라져 있어 모델 레이어에서 발행한다.
 * 예약 패널과 그래프 페이지가 같은 이벤트를 소비한다.
 */
function publishExecutionStatusById(id: number) {
  try {
    const db = getUserSettingsDb()
    const row = db.prepare(`
      SELECT id, graph_workflow_id, status, trigger_type, schedule_id, requested_by_account_id
      FROM graph_executions
      WHERE id = ?
    `).get(id) as {
      id: number
      graph_workflow_id: number
      status: GraphExecutionStatus
      trigger_type: GraphExecutionTriggerType
      schedule_id: number | null
      requested_by_account_id: number | null
    } | undefined

    if (!row) {
      return
    }

    publishGraphExecutionEvent({
      execution_id: row.id,
      graph_workflow_id: row.graph_workflow_id,
      status: row.status,
      trigger_type: row.trigger_type,
      schedule_id: row.schedule_id ?? null,
    }, row.requested_by_account_id ?? null)
  } catch (error) {
    console.warn(`⚠️ Failed to publish graph execution event for execution ${id}:`, error instanceof Error ? error.message : error)
  }
}

export class GraphExecutionModel {
  /** Delete a specific execution id set. */
  static deleteByIds(executionIds: number[]) {
    if (executionIds.length === 0) {
      return 0
    }

    const db = getUserSettingsDb()
    let deletedCount = 0
    for (const batch of chunkSqliteValues(executionIds)) {
      const placeholders = sqliteInPlaceholders(batch)
      const result = db.prepare(`DELETE FROM graph_executions WHERE id IN (${placeholders})`).run(...batch)
      deletedCount += result.changes
    }
    return deletedCount
  }

  /** Find executions for a specific id set. */
  static findByIds(executionIds: number[]): GraphExecutionRecord[] {
    if (executionIds.length === 0) {
      return []
    }

    const db = getUserSettingsDb()
    const records = chunkSqliteValues(executionIds).flatMap((batch) => {
      const placeholders = sqliteInPlaceholders(batch)
      return db.prepare(`
        SELECT * FROM graph_executions
        WHERE id IN (${placeholders})
      `).all(...batch) as GraphExecutionRecord[]
    })
    return records.sort(compareNewestFirst)
  }

  /** Count executions by status for schedule id sets without hydrating execution rows. */
  static countStatusesByScheduleIds(scheduleIds: number[]) {
    const countsByScheduleId = new Map<number, GraphExecutionStatusCounts>()
    for (const scheduleId of scheduleIds) {
      countsByScheduleId.set(scheduleId, createEmptyStatusCounts())
    }

    if (scheduleIds.length === 0) {
      return countsByScheduleId
    }

    const db = getUserSettingsDb()
    const placeholders = scheduleIds.map(() => '?').join(', ')
    const rows = db.prepare(`
      SELECT schedule_id, status, COUNT(*) as total
      FROM graph_executions
      WHERE schedule_id IN (${placeholders})
      GROUP BY schedule_id, status
    `).all(...scheduleIds) as Array<{ schedule_id: number; status: GraphExecutionStatus; total: number }>

    for (const row of rows) {
      const counts = countsByScheduleId.get(row.schedule_id) ?? createEmptyStatusCounts()
      if (row.status in counts) {
        counts[row.status as keyof GraphExecutionStatusCounts] = row.total
      }
      countsByScheduleId.set(row.schedule_id, counts)
    }

    return countsByScheduleId
  }

  /** Count reserved schedule runs without loading execution rows. */
  static countReservedByScheduleId(scheduleId: number) {
    const db = getUserSettingsDb()
    const row = db.prepare(`
      SELECT COUNT(*) as total
      FROM graph_executions
      WHERE schedule_id = ?
        AND status IN ('completed', 'queued', 'running')
    `).get(scheduleId) as { total: number } | undefined

    return row?.total ?? 0
  }

  /** The run an MCP request queued under one scoped retry key. */
  static findByIdempotencyKey(scope: string, key: string): GraphExecutionRecord | null {
    const db = getUserSettingsDb()
    return (db.prepare('SELECT * FROM graph_executions WHERE idempotency_scope = ? AND idempotency_key = ?').get(scope, key) as GraphExecutionRecord | undefined) ?? null
  }

  /** Create one execution row for manual or schedule-triggered workflow execution. */
  static create(data: {
    graph_workflow_id: number
    graph_version: number
    status?: GraphExecutionStatus
    trigger_type?: GraphExecutionTriggerType
    schedule_id?: number | null
    execution_plan?: string | null
    started_at?: string | null
    requested_by_account_id?: number | null
    idempotency_scope?: string | null
    idempotency_key?: string | null
    idempotency_request_hash?: string | null
  }): number {
    const db = getUserSettingsDb()
    const status = data.status ?? 'running'
    const triggerType = data.trigger_type ?? 'manual'
    const startedAt = data.started_at !== undefined
      ? data.started_at
      : status === 'running'
        ? new Date().toISOString()
        : null

    const info = db.prepare(`
      INSERT INTO graph_executions (
        graph_workflow_id, graph_version, status, trigger_type, schedule_id, execution_plan, started_at, requested_by_account_id,
        idempotency_scope, idempotency_key, idempotency_request_hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.graph_workflow_id,
      data.graph_version,
      status,
      triggerType,
      data.schedule_id ?? null,
      data.execution_plan ?? null,
      startedAt,
      data.requested_by_account_id ?? null,
      data.idempotency_scope ?? null,
      data.idempotency_key ?? null,
      data.idempotency_request_hash ?? null,
    )

    const executionId = info.lastInsertRowid as number
    // E17: enqueue(queued) / 즉시 실행(running) 모두 여기서 시작한다.
    publishExecutionStatusById(executionId)
    return executionId
  }

  /** Record what one final-result node produced, replacing that node's earlier entry. False when the run row is gone. */
  static setOutput(executionId: number, output: GraphExecutionOutput) {
    const db = getUserSettingsDb()
    const row = db.prepare('SELECT outputs FROM graph_executions WHERE id = ?').get(executionId) as { outputs: string | null } | undefined
    if (!row) return false
    const outputs = [...parseGraphExecutionOutputs(row.outputs).filter((entry) => entry.node_id !== output.node_id), output]
    db.prepare('UPDATE graph_executions SET outputs = ? WHERE id = ?').run(JSON.stringify(outputs), executionId)
    return true
  }

  /**
   * Each workflow's newest image result that is in the library, keyed by workflow id: the face the workflow pickers
   * and autorun lists show.
   */
  static findLatestImageCovers(accountId?: number | null): Array<{ workflow_id: number; execution_id: number; composite_hash: string }> {
    return getUserSettingsDb().prepare(`
      SELECT workflow_id, execution_id, composite_hash FROM (
        SELECT e.graph_workflow_id AS workflow_id, e.id AS execution_id, json_extract(o.value, '$.composite_hash') AS composite_hash,
          ROW_NUMBER() OVER (PARTITION BY e.graph_workflow_id ORDER BY e.id DESC, o.key DESC) AS rank
        FROM graph_executions e, json_each(e.outputs) o
        WHERE e.outputs IS NOT NULL${accountId === undefined ? '' : ' AND e.requested_by_account_id = ?'}
          AND json_extract(o.value, '$.type') = 'image'
          AND json_extract(o.value, '$.composite_hash') IS NOT NULL
      )
      WHERE rank = 1
    `).all(...(accountId === undefined ? [] : [accountId])) as Array<{ workflow_id: number; execution_id: number; composite_hash: string }>
  }

  /**
   * Drop a workflow's finished runs beyond its newest `keep`. Runs of a schedule with a run limit stay: the limit
   * is counted from these rows.
   */
  static pruneFinished(workflowId: number, keep = 200) {
    return getUserSettingsDb().prepare(`
      DELETE FROM graph_executions
      WHERE id IN (
        SELECT e.id
        FROM graph_executions e
        LEFT JOIN graph_workflow_schedules s ON s.id = e.schedule_id
        WHERE e.graph_workflow_id = ?
          AND e.status IN ('completed', 'failed', 'cancelled')
          AND (e.schedule_id IS NULL OR s.id IS NULL OR s.max_run_count IS NULL)
        ORDER BY e.id DESC
        LIMIT -1 OFFSET ?
      )
    `).run(workflowId, keep).changes
  }

  static findById(id: number): GraphExecutionRecord | null {
    const db = getUserSettingsDb()
    const row = db.prepare('SELECT * FROM graph_executions WHERE id = ?').get(id) as GraphExecutionRecord | undefined
    return row || null
  }

  /** `accountId`: only that account's runs; undefined lists every run. */
  static findByWorkflow(workflowId: number, limit = 20, offset = 0, accountId?: number | null): GraphExecutionRecord[] {
    const db = getUserSettingsDb()
    return db.prepare(`
      SELECT * FROM graph_executions
      WHERE graph_workflow_id = ?${accountId === undefined ? '' : ' AND requested_by_account_id = ?'}
      ORDER BY created_date DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(workflowId, ...(accountId === undefined ? [] : [accountId]), limit, offset) as GraphExecutionRecord[]
  }

  /** Count every run of one workflow plus its active (queued/running) runs, independent of list paging. */
  static countByWorkflow(workflowId: number, accountId?: number | null): { total: number; queued_count: number; running_count: number } {
    const db = getUserSettingsDb()
    const row = db.prepare(`
      SELECT
        COUNT(*) as total,
        COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) as queued_count,
        COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) as running_count
      FROM graph_executions
      WHERE graph_workflow_id = ?${accountId === undefined ? '' : ' AND requested_by_account_id = ?'}
    `).get(workflowId, ...(accountId === undefined ? [] : [accountId])) as { total?: number; queued_count?: number; running_count?: number } | undefined

    return {
      total: Number(row?.total ?? 0),
      queued_count: Number(row?.queued_count ?? 0),
      running_count: Number(row?.running_count ?? 0),
    }
  }

  /** Summarize workflow runtime status without loading execution rows or artifact payloads. */
  static summarizeWorkflowRuntime(workflowId: number): GraphWorkflowRuntimeExecutionSummary {
    const db = getUserSettingsDb()
    const row = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END), 0) as queued_count,
        COALESCE(SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END), 0) as running_count,
        COALESCE(SUM(CASE WHEN status = 'queued' AND trigger_type = 'manual' THEN 1 ELSE 0 END), 0) as manual_queued_count,
        COALESCE(SUM(CASE WHEN status = 'running' AND trigger_type = 'manual' THEN 1 ELSE 0 END), 0) as manual_running_count,
        COALESCE(SUM(CASE WHEN status = 'queued' AND trigger_type = 'schedule' THEN 1 ELSE 0 END), 0) as schedule_queued_count,
        COALESCE(SUM(CASE WHEN status = 'running' AND trigger_type = 'schedule' THEN 1 ELSE 0 END), 0) as schedule_running_count,
        COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) as completed_count,
        COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) as failed_count,
        COALESCE(SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END), 0) as cancelled_count,
        MIN(CASE WHEN status = 'queued' THEN created_date ELSE NULL END) as oldest_queued_at,
        MAX(CASE WHEN status = 'completed' THEN completed_at ELSE NULL END) as latest_completed_at,
        MAX(CASE WHEN status = 'failed' THEN completed_at ELSE NULL END) as latest_failed_at
      FROM graph_executions
      WHERE graph_workflow_id = ?
    `).get(workflowId) as Omit<GraphWorkflowRuntimeExecutionSummary, 'latest_error_message'> | undefined
    const latestFailure = db.prepare(`
      SELECT error_message
      FROM graph_executions
      WHERE graph_workflow_id = ?
        AND status = 'failed'
        AND error_message IS NOT NULL
        AND TRIM(error_message) <> ''
      ORDER BY COALESCE(completed_at, updated_date, created_date) DESC, id DESC
      LIMIT 1
    `).get(workflowId) as { error_message?: string | null } | undefined

    return {
      queued_count: Number(row?.queued_count ?? 0),
      running_count: Number(row?.running_count ?? 0),
      manual_queued_count: Number(row?.manual_queued_count ?? 0),
      manual_running_count: Number(row?.manual_running_count ?? 0),
      schedule_queued_count: Number(row?.schedule_queued_count ?? 0),
      schedule_running_count: Number(row?.schedule_running_count ?? 0),
      completed_count: Number(row?.completed_count ?? 0),
      failed_count: Number(row?.failed_count ?? 0),
      cancelled_count: Number(row?.cancelled_count ?? 0),
      oldest_queued_at: row?.oldest_queued_at ?? null,
      latest_completed_at: row?.latest_completed_at ?? null,
      latest_failed_at: row?.latest_failed_at ?? null,
      latest_error_message: latestFailure?.error_message ?? null,
    }
  }

  /**
   * Status counts across active workflows for wallpaper widgets, without loading execution rows.
   * Queued/running are current state and always count; finished runs only inside the window, so an old failure
   * does not keep a widget in "needs attention" forever.
   */
  static summarizeRecentActivity(windowHours = 24): GraphExecutionRecentActivity {
    const db = getUserSettingsDb()
    const since = `-${Math.max(1, Math.round(windowHours))} hours`
    const row = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN e.status = 'queued' THEN 1 ELSE 0 END), 0) as queued,
        COALESCE(SUM(CASE WHEN e.status = 'running' THEN 1 ELSE 0 END), 0) as running,
        COALESCE(SUM(CASE WHEN e.status = 'completed' THEN 1 ELSE 0 END), 0) as completed,
        COALESCE(SUM(CASE WHEN e.status = 'failed' THEN 1 ELSE 0 END), 0) as failed,
        strftime('%Y-%m-%dT%H:%M:%SZ', MIN(CASE WHEN e.status = 'queued' THEN e.created_date END)) as oldest_queued_at,
        strftime('%Y-%m-%dT%H:%M:%SZ', MIN(CASE WHEN e.status = 'running' THEN e.started_at END)) as oldest_running_at,
        strftime('%Y-%m-%dT%H:%M:%SZ', MAX(e.updated_date)) as latest_updated_at
      FROM graph_executions e
      JOIN graph_workflows w ON w.id = e.graph_workflow_id AND w.is_active = 1
      WHERE e.status IN ('queued', 'running')
        OR (e.status IN ('completed', 'failed') AND COALESCE(e.completed_at, e.updated_date, e.created_date) >= datetime('now', ?))
    `).get(since) as Partial<GraphExecutionRecentActivity> | undefined
    const results = db.prepare(`
      SELECT COALESCE(SUM(json_array_length(e.outputs)), 0) as count
      FROM graph_executions e
      JOIN graph_workflows w ON w.id = e.graph_workflow_id AND w.is_active = 1
      WHERE e.outputs IS NOT NULL
        AND COALESCE(e.completed_at, e.updated_date, e.created_date) >= datetime('now', ?)
    `).get(since) as { count?: number } | undefined
    const workflows = db.prepare('SELECT COUNT(*) as count FROM graph_workflows WHERE is_active = 1').get() as { count?: number } | undefined

    return {
      workflow_count: Number(workflows?.count ?? 0),
      queued: Number(row?.queued ?? 0),
      running: Number(row?.running ?? 0),
      completed: Number(row?.completed ?? 0),
      failed: Number(row?.failed ?? 0),
      recent_results: Number(results?.count ?? 0),
      oldest_queued_at: row?.oldest_queued_at ?? null,
      oldest_running_at: row?.oldest_running_at ?? null,
      latest_updated_at: row?.latest_updated_at ?? null,
    }
  }

  /** Check whether queued graph execution work exists. */
  static hasQueued(triggerType?: GraphExecutionTriggerType) {
    const db = getUserSettingsDb()
    const row = triggerType
      ? db.prepare(`
        SELECT 1 FROM graph_executions
        WHERE status = 'queued'
          AND trigger_type = ?
        LIMIT 1
      `).get(triggerType) as { 1: number } | undefined
      : db.prepare(`
        SELECT 1 FROM graph_executions
        WHERE status = 'queued'
        LIMIT 1
      `).get() as { 1: number } | undefined

    return Boolean(row)
  }

  /** Atomically claim the next queued graph execution for a trigger class. */
  static claimNextQueued(triggerType: GraphExecutionTriggerType) {
    const nextQueued = this.findQueuedByTriggerType(triggerType, 1)[0]
    return nextQueued ? this.claimQueuedById(nextQueued.id) : null
  }

  /** Read a bounded ordered slice of queued executions for dispatch planning. */
  static findQueuedByTriggerType(triggerType: GraphExecutionTriggerType, limit = 24) {
    const db = getUserSettingsDb()
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 200))
    return db.prepare(`
      SELECT *
      FROM graph_executions
      WHERE status = 'queued'
        AND trigger_type = ?
      ORDER BY created_date ASC, id ASC
      LIMIT ?
    `).all(triggerType, safeLimit) as GraphExecutionRecord[]
  }

  /** Atomically claim one queued graph execution by id. */
  static claimQueuedById(executionId: number) {
    const db = getUserSettingsDb()
    const claimTransaction = db.transaction(() => {
      const row = db.prepare(`
        SELECT id
        FROM graph_executions
        WHERE status = 'queued'
          AND id = ?
        ORDER BY created_date ASC, id ASC
        LIMIT 1
      `).get(executionId) as { id: number } | undefined

      if (!row) {
        return null
      }

      const update = db.prepare(`
        UPDATE graph_executions
        SET status = 'running',
            updated_date = CURRENT_TIMESTAMP,
            started_at = COALESCE(started_at, CURRENT_TIMESTAMP)
        WHERE id = ?
          AND status = 'queued'
      `).run(row.id)

      return update.changes > 0 ? GraphExecutionModel.findById(row.id) : null
    })

    const claimed = claimTransaction()
    if (claimed) {
      // E16: claim 은 updateStatus 를 우회하는 raw UPDATE 라 여기서 직접 발행한다.
      publishExecutionStatusById(claimed.id)
    }

    return claimed
  }

  /** Capture the transition, not a pre-update SELECT. A workflow deletion may remove the rows at commit. */
  static stageQueuedScheduleCancellation(scheduleIds: number[]) {
    const events = scheduleIds.length ? getUserSettingsDb().prepare(`
      UPDATE graph_executions SET status = 'cancelled', updated_date = CURRENT_TIMESTAMP,
        completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)
      WHERE status = 'queued' AND schedule_id IN (SELECT value FROM json_each(?))
      RETURNING id AS execution_id, graph_workflow_id, status, trigger_type, schedule_id, requested_by_account_id
    `).all(JSON.stringify(scheduleIds)) as Array<Parameters<typeof publishGraphExecutionEvent>[0] & { requested_by_account_id: number | null }> : []
    return {
      cancelled: events.length,
      publish: () => events.forEach(({ requested_by_account_id, ...event }) => publishGraphExecutionEvent(event, requested_by_account_id)),
    }
  }

  static cancelQueuedByScheduleIds(scheduleIds: number[]) {
    const change = this.stageQueuedScheduleCancellation(scheduleIds)
    change.publish()
    return change.cancelled
  }

  /** Resolve queued positions for a visible execution set without hydrating the full queue. */
  static findQueuedPositions(executionIds: number[]) {
    const positions = new Map<number, number>()
    if (executionIds.length === 0) {
      return positions
    }

    const db = getUserSettingsDb()
    for (const executionId of executionIds) {
      const row = db.prepare(`
        SELECT created_date, id
        FROM graph_executions
        WHERE id = ?
          AND status = 'queued'
      `).get(executionId) as { created_date: string; id: number } | undefined

      if (!row) {
        continue
      }

      const position = db.prepare(`
        SELECT COUNT(*) as total
        FROM graph_executions
        WHERE status = 'queued'
          AND (
            created_date < ?
            OR (created_date = ? AND id <= ?)
          )
      `).get(row.created_date, row.created_date, row.id) as { total: number } | undefined
      positions.set(executionId, position?.total ?? 1)
    }

    return positions
  }

  static update(id: number, data: Partial<GraphExecutionRecord>) {
    const db = getUserSettingsDb()
    const updates = filterDefined({
      ...data,
      updated_date: sqlLiteral('CURRENT_TIMESTAMP'),
    })

    if (Object.keys(updates).length === 0) {
      return false
    }

    const { sql, values } = buildUpdateQuery('graph_executions', updates, { id })
    const info = db.prepare(sql).run(...values)
    return info.changes > 0
  }

  static updateStatus(id: number, status: GraphExecutionStatus, errorMessage?: string | null, failedNodeId?: string | null) {
    const db = getUserSettingsDb()
    const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled'
    const info = db.prepare(`
      UPDATE graph_executions
      SET status = ?,
          error_message = ?,
          failed_node_id = ?,
          updated_date = CURRENT_TIMESTAMP,
          started_at = CASE WHEN ? = 'running' AND started_at IS NULL THEN CURRENT_TIMESTAMP ELSE started_at END,
          completed_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE completed_at END
      WHERE id = ?
    `).run(status, errorMessage ?? null, failedNodeId ?? null, status, isTerminal ? 1 : 0, id)

    if (info.changes > 0) {
      // E16: 의도적 덮어쓰기 경로(재시작 복구, queued 취소, running 승격)
      publishExecutionStatusById(id)
    }

    return info.changes > 0
  }

  /**
   * 이미 terminal 인 실행은 절대 덮어쓰지 않는 상태 전이.
   * 협조적 취소로 abort 된 고아 노드나 다른 프로세스의 늦은 쓰기가 확정된 결과를 되돌리지 못하게 막는다.
   * 의도적 덮어쓰기(재시작 복구, queued 취소)는 기존 updateStatus 를 그대로 쓴다.
   */
  static updateStatusIfActive(id: number, status: GraphExecutionStatus, errorMessage?: string | null, failedNodeId?: string | null) {
    const db = getUserSettingsDb()
    const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled'
    const info = db.prepare(`
      UPDATE graph_executions
      SET status = ?,
          error_message = ?,
          failed_node_id = ?,
          updated_date = CURRENT_TIMESTAMP,
          started_at = CASE WHEN ? = 'running' AND started_at IS NULL THEN CURRENT_TIMESTAMP ELSE started_at END,
          completed_at = CASE WHEN ? = 1 THEN CURRENT_TIMESTAMP ELSE completed_at END
      WHERE id = ?
        AND status NOT IN ('completed', 'failed', 'cancelled')
    `).run(status, errorMessage ?? null, failedNodeId ?? null, status, isTerminal ? 1 : 0, id)

    if (info.changes > 0) {
      // E16: finalizeExecutionStatus / updateStatusIfActive 가 지나는 확정 funnel
      publishExecutionStatusById(id)
    }

    return info.changes > 0
  }
}

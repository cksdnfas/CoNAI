import { getUserSettingsDb } from '../database/userSettingsDb'
import { GraphExecutionModel, parseGraphExecutionOutputs } from '../models/GraphExecution'
import { GraphWorkflowFolderModel } from '../models/GraphWorkflowFolder'
import { GraphWorkflowModel, getGraphWorkflowRevision } from '../models/GraphWorkflow'
import { GraphWorkflowScheduleModel, getGraphWorkflowScheduleWriteRevision } from '../models/GraphWorkflowSchedule'
import type {
  GraphExecutionRecord,
  GraphWorkflowMetadata,
  GraphWorkflowNameRecord,
  GraphWorkflowNode,
  GraphWorkflowScheduleRecord,
} from '../types/moduleGraph'
import { GraphWorkflowExecutionQueue } from './graphWorkflowExecutionQueue'
import { audioResultsByCandidate } from './audio/audioJobCandidates'
import { AuthAccount } from '../models/AuthAccount'
import { parseWorkflowRoleQueueLimits } from '../models/Workflow'
import { isLibraryImageRef, type LibraryImageRef } from './workflowInputImages'
import { parseJsonishInput } from '../utils/jsonishInput'

/**
 * Execution columns used by browse/reservation surfaces.
 *
 * WF-2: `execution_plan` 은 노드 실행 계획 JSON 이라 목록 응답에 들어갈 이유가 없다.
 * 단일 실행 상세(`GET /executions/:id`)와 워크플로우별 실행 목록(`GET /:id/executions`)은
 * 종전대로 전체 컬럼을 유지하므로 실행 계획 UI 는 그대로 동작한다.
 */
const GRAPH_EXECUTION_LIST_COLUMNS = `
      id,
      graph_workflow_id,
      graph_version,
      status,
      trigger_type,
      schedule_id,
      started_at,
      completed_at,
      failed_node_id,
      error_message,
      outputs,
      requested_by_account_id,
      created_date,
      updated_date`

/**
 * 예약 스냅샷 최대 수명.
 *
 * 1차 게이트는 리비전이지만 SQLite `CURRENT_TIMESTAMP` 는 초 단위라 같은 초 안의 재전이를
 * 놓칠 수 있다. 예약 탭 폴링(2초)보다 짧은 상한을 둬서 N명이 동시에 폴링해도 계산은
 * 이 창당 1회로 수렴하면서 체감 지연은 종전과 같게 유지한다.
 */
const RESERVATION_SNAPSHOT_MAX_AGE_MS = 1_500

type ParsedGraphDocument = {
  nodes: unknown[]
  edges: unknown[]
  [key: string]: unknown
}

function parseGraphDocument(value: string | null | undefined): ParsedGraphDocument {
  if (!value) {
    return { nodes: [], edges: [] }
  }

  try {
    const parsed = JSON.parse(value) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { nodes: [], edges: [] }
    }

    const document = parsed as Record<string, unknown>
    return {
      ...document,
      nodes: Array.isArray(document.nodes) ? document.nodes : [],
      edges: Array.isArray(document.edges) ? document.edges : [],
    }
  } catch {
    return { nodes: [], edges: [] }
  }
}

/**
 * Parse one stored workflow row into a response-safe graph document shape.
 *
 * WF-1: 예전에는 `graph_json` 원문 문자열과 파싱된 `graph` 객체를 **둘 다** 응답에 실어
 * 그래프 하나당 페이로드가 2배였다. 이제 원문은 응답에서 제거하고 파싱본만 남긴다.
 * 이 함수는 전체 그래프를 내려주는 유일한 경로(`GET /api/graph-workflows/:id`) 전용이다.
 */
export function parseStoredGraphWorkflow(record: any) {
  const { graph_json: graphJson, ...rest } = record ?? {}
  const graph = parseGraphDocument(graphJson)
  const finalResultNodeCount = typeof rest.id === 'number'
    ? GraphWorkflowModel.countFinalResultNodesByWorkflowIds([rest.id]).get(rest.id) ?? 0
    : 0

  return {
    ...rest,
    is_public_page: Boolean(rest.is_public_page),
    public_queue_role_limits: parseWorkflowRoleQueueLimits(rest.public_queue_role_limits),
    node_count: graph.nodes.length,
    edge_count: graph.edges.length,
    final_result_node_count: finalResultNodeCount,
    graph,
  }
}

/**
 * What someone who may only run a workflow gets: its name and its run inputs with the values the maker left in them.
 * How it is built stays with editors. `imageGrant`: lets the form show and reuse the maker's own input images.
 */
export function parseGraphWorkflowForRun(record: any, imageGrant: (ref: LibraryImageRef) => LibraryImageRef) {
  const { graph, public_queue_role_limits: _limits, saved_by_account_id: _maker, ...rest } = parseStoredGraphWorkflow(record)
  const nodes = new Map((graph.nodes as GraphWorkflowNode[]).map((node) => [node.id, node]))
  // Refs sit anywhere in a value, e.g. a references list (often JSON text) of { data_url: { composite_hash } }.
  const withGrant = (value: unknown): unknown => {
    if (isLibraryImageRef(value)) return imageGrant({ composite_hash: value.composite_hash })
    if (Array.isArray(value)) return value.map(withGrant)
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withGrant(entry)]))
    if (typeof value !== 'string' || !/^\s*[[{]/.test(value)) return value
    const parsed = parseJsonishInput(value, undefined)
    if (!parsed || typeof parsed !== 'object') return value
    const granted = JSON.stringify(withGrant(parsed))
    return granted === JSON.stringify(parsed) ? value : granted
  }
  const exposed_inputs = ((graph.metadata as GraphWorkflowMetadata | undefined)?.exposed_inputs ?? [])
    .filter((input) => nodes.has(input.node_id))
    .map((input) => ({ ...input, default_value: withGrant(nodes.get(input.node_id)?.input_values?.[input.port_key] ?? input.default_value) }))
  return { ...rest, run_only: true, graph: { nodes: [], edges: [], metadata: { exposed_inputs } } }
}

/** Decorate execution rows with runtime queue state in one queue pass, and hand out `outputs` parsed, sounds named. */
export function decorateGraphExecutionRecords(records: any[]) {
  const runtimeStateById = GraphWorkflowExecutionQueue.getExecutionRuntimeStateMap(records.map((record) => record.id))
  const outputLists = records.map((record) => parseGraphExecutionOutputs(record.outputs))
  const sounds = audioResultsByCandidate(outputLists.flat().flatMap((output) => output.audio_candidate_id ? [output.audio_candidate_id] : []))
  return records.map((record, index) => ({
    ...record,
    outputs: outputLists[index].map((output) => output.audio_candidate_id ? { ...output, audio: sounds.get(output.audio_candidate_id) ?? null } : output),
    ...(runtimeStateById.get(record.id) ?? { queue_position: null, cancel_requested: false }),
  }))
}

/** Decorate one execution row with runtime queue state. */
export function decorateGraphExecutionRecord(record: any) {
  return decorateGraphExecutionRecords([record])[0]
}

/** Decorate schedule rows with execution progress counters for reservation UI. */
export function decorateGraphWorkflowScheduleRecords(schedules: GraphWorkflowScheduleRecord[]) {
  const scheduleIds = schedules.map((schedule) => schedule.id)
  const workflowIds = [...new Set(schedules.map((schedule) => schedule.graph_workflow_id))]
  const versions = workflowIds.length > 0
    ? getUserSettingsDb().prepare(`SELECT id, version FROM graph_workflows WHERE id IN (${workflowIds.map(() => '?').join(', ')})`).all(...workflowIds) as Array<{ id: number; version: number }>
    : []
  const versionById = new Map(versions.map((workflow) => [workflow.id, workflow.version]))
  const countsByScheduleId = GraphExecutionModel.countStatusesByScheduleIds(scheduleIds)
  const accountNames = new Map<number, string | null>()
  const accountName = (id: number | null | undefined) => {
    if (id === null || id === undefined) return null
    if (!accountNames.has(id)) accountNames.set(id, AuthAccount.findById(id)?.username ?? null)
    return accountNames.get(id) ?? null
  }

  return schedules.map((schedule) => {
    const summary = countsByScheduleId.get(schedule.id) ?? {
      completed: 0,
      queued: 0,
      running: 0,
      failed: 0,
      cancelled: 0,
    }
    const reservedRunCount = summary.completed + summary.queued + summary.running
    const remainingRunCount = schedule.max_run_count === null || schedule.max_run_count === undefined
      ? null
      : Math.max(schedule.max_run_count - reservedRunCount, 0)

    return {
      ...schedule,
      workflow_version: versionById.get(schedule.graph_workflow_id) ?? null,
      completed_run_count: summary.completed,
      queued_run_count: summary.queued,
      running_run_count: summary.running,
      failed_run_count: summary.failed,
      reserved_run_count: reservedRunCount,
      remaining_run_count: remainingRunCount,
      run_as_account_name: accountName(schedule.run_as_account_id),
    }
  })
}

/** What a viewer may see: undefined is everything; an account id is only its own runs (schedules it saved). */
export type GraphWorkflowViewScope = { executions: number | undefined; schedules: number | undefined; covers: number | undefined }

/** Read browse/reservation execution rows with an explicit column list (no `execution_plan`). */
function findGraphExecutionListRows(workflowIds: number[], limit: number, accountId?: number): GraphExecutionRecord[] {
  if (workflowIds.length === 0) {
    return []
  }

  const db = getUserSettingsDb()
  const placeholders = workflowIds.map(() => '?').join(', ')
  return db.prepare(`
    SELECT ${GRAPH_EXECUTION_LIST_COLUMNS}
    FROM graph_executions
    WHERE graph_workflow_id IN (${placeholders})${accountId === undefined ? '' : ' AND requested_by_account_id = ?'}
    ORDER BY created_date DESC, id DESC
    LIMIT ?
  `).all(...workflowIds, ...(accountId === undefined ? [] : [accountId]), limit) as GraphExecutionRecord[]
}

export function visibleSchedules<T extends { run_as_account_id?: number | null }>(schedules: T[], scope: GraphWorkflowViewScope): T[] {
  return scope.schedules === undefined ? schedules : schedules.filter((schedule) => schedule.run_as_account_id === scope.schedules)
}

/** Build folder- or root-scoped browse content: the workflows, their schedules and their recent runs. */
export function buildGraphWorkflowBrowseContent(folderId: number | null, scope: GraphWorkflowViewScope) {
  const folderScopeIds = folderId !== null ? GraphWorkflowFolderModel.getSubtreeFolderIds(folderId) : []
  // WF-1: 브라우즈 응답도 그래프 문서를 싣지 않는다. 전체 그래프가 필요한 화면은 by-id 로 받는다.
  const workflows = folderId !== null
    ? GraphWorkflowModel.findSummariesByFolderIds(folderScopeIds, true)
    : GraphWorkflowModel.findAllSummaries(true)
  const workflowIds = workflows.map((workflow) => workflow.id)
  const schedules = decorateGraphWorkflowScheduleRecords(visibleSchedules(GraphWorkflowScheduleModel.findByWorkflowIds(workflowIds), scope))
  const executions = decorateGraphExecutionRecords(findGraphExecutionListRows(workflowIds, 300, scope.executions))

  return {
    scope: {
      folder_id: folderId,
      folder_ids: folderId !== null ? folderScopeIds : null,
      workflow_count: workflows.length,
      execution_count: executions.length,
      schedule_count: schedules.length,
    },
    workflows,
    schedules,
    executions,
  }
}

type GraphWorkflowReservationSnapshot = {
  revision: string
  builtAt: number
  workflows: GraphWorkflowNameRecord[]
  schedules: ReturnType<typeof decorateGraphWorkflowScheduleRecords>
  executionRows: GraphExecutionRecord[]
}

let reservationSnapshot: GraphWorkflowReservationSnapshot | null = null

/**
 * Cheap change probe for reservation data.
 *
 * 모델 쓰기 카운터와 행 리비전, 다른 DB 연결의 data_version을 함께 검사한다.
 * 실행 테이블은 행 수·최대 id·최신 updated_date 를 읽어 변화를 감지한다.
 * 실행 행은 워크플로우마다 최근 것만 남기므로(`GraphExecutionModel.pruneFinished`)
 * 이 프로브는 사실상 상수 비용이다. 프로브가 변화를 놓치더라도
 * `RESERVATION_SNAPSHOT_MAX_AGE_MS` 상한이 정합을 보장한다.
 */
function readReservationDataRevision() {
  const db = getUserSettingsDb()
  const executions = db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(MAX(id), 0) AS max_id, COALESCE(MAX(updated_date), '') AS latest
    FROM graph_executions
  `).get() as { total: number; max_id: number; latest: string }
  const schedules = db.prepare(`
    SELECT COUNT(*) AS total, COALESCE(MAX(id), 0) AS max_id, COALESCE(MAX(updated_date), '') AS latest, COALESCE(SUM(revision), 0) AS revisions
    FROM graph_workflow_schedules
  `).get() as { total: number; max_id: number; latest: string; revisions: number }
  const workflows = db.prepare('SELECT COUNT(*) AS total, COALESCE(MAX(id), 0) AS max_id, COALESCE(SUM(revision), 0) AS revisions FROM graph_workflows')
    .get() as { total: number; max_id: number; revisions: number }

  return [
    getGraphWorkflowRevision(),
    getGraphWorkflowScheduleWriteRevision(),
    db.pragma('data_version', { simple: true }),
    workflows.total, workflows.max_id, workflows.revisions,
    executions.total, executions.max_id, executions.latest,
    schedules.total, schedules.max_id, schedules.latest, schedules.revisions,
  ].join('|')
}

function buildReservationSnapshot(revision: string): GraphWorkflowReservationSnapshot {
  const workflows = GraphWorkflowModel.findNameEntries(true)
  const workflowIds = workflows.map((workflow) => workflow.id)
  const schedules = decorateGraphWorkflowScheduleRecords(GraphWorkflowScheduleModel.findByWorkflowIds(workflowIds))
  const executionRows = findGraphExecutionListRows(workflowIds, 300)

  return { revision, builtAt: Date.now(), workflows, schedules, executionRows }
}

/** Reset the shared reservation snapshot (tests and contract verification). */
export function resetGraphWorkflowReservationSnapshot() {
  reservationSnapshot = null
}

/**
 * Build the reservation-tab payload (WF-2).
 *
 * 종전 예약 탭은 `browse-content` 전체 덤프를 2초마다 받아서 워크플로우 그래프 전체(~0.9MB)를
 * 매번 되풀이 전송했다. 여기서는 워크플로우를 `{ id, name }` 라벨 맵으로 줄이고, 일정과 실행만
 * 명시 컬럼으로 담는다. DB 파생 부분은 리비전이 같으면 재계산하지 않고 공유 스냅샷을 돌려주며,
 * 큐 순번·취소요청 같은 인메모리 런타임 상태는 스냅샷 밖에서 매 요청 새로 얹는다.
 */
export function buildGraphWorkflowReservationContent(scope: GraphWorkflowViewScope) {
  const revision = readReservationDataRevision()
  const now = Date.now()
  const isReusable = reservationSnapshot !== null
    && reservationSnapshot.revision === revision
    && now - reservationSnapshot.builtAt < RESERVATION_SNAPSHOT_MAX_AGE_MS

  if (!isReusable) {
    reservationSnapshot = buildReservationSnapshot(revision)
  }

  const snapshot = reservationSnapshot as GraphWorkflowReservationSnapshot
  const executions = decorateGraphExecutionRecords(scope.executions === undefined
    ? snapshot.executionRows
    : snapshot.executionRows.filter((row) => row.requested_by_account_id === scope.executions))
  const schedules = visibleSchedules(snapshot.schedules, scope)

  return {
    scope: {
      revision: snapshot.revision,
      workflow_count: snapshot.workflows.length,
      schedule_count: schedules.length,
      execution_count: executions.length,
    },
    workflows: snapshot.workflows,
    schedules,
    executions,
  }
}

import { findGraphNodeMeta, type GraphNodeLane } from '@conai/shared'
import { getUserSettingsDb } from '../database/userSettingsDb'
import { ComfyUIServerModel } from '../models/ComfyUIServer'
import { GenerationQueueModel } from '../models/GenerationQueue'
import { GraphExecutionModel } from '../models/GraphExecution'
import { GraphWorkflowModel, getGraphWorkflowRevision } from '../models/GraphWorkflow'
import { ModuleDefinitionModel, getModuleDefinitionRevision } from '../models/ModuleDefinition'
import { GraphWorkflowExecutor, recordFailedGraphRun, RUNNING_EXECUTION_RESTART_MESSAGE } from './graphWorkflowExecutor'
import { isTerminalQueueStatus } from './generation-queue/queueTerminalWaiters'
import { subscribeToRuntimeEvents } from './runtime-events/runtimeEventBus'
import type { QueueJobEventPayload } from '../types/runtimeEvents'
import { settingsService } from './settingsService'
import { getGenerationQueueServerCapacity } from './generationQueueRouting'
import { parseGraphWorkflowRecord, parseModuleDefinition } from './graph-workflow-executor/shared'
import { ChatGenerationPresetStore, presetGenerationService } from './codex-chat/chatGenerationPresets'
import { parsePositiveIntegerish } from '../utils/valueNormalization'
import type { GraphExecutionRecord, GraphExecutionStatus, GraphWorkflowDocument, GraphWorkflowNode } from '../types/moduleGraph'
import { clearGraphExecutionTempFiles } from './graph-workflow-executor/reuse-cache'
import { requestGraphExecutionAbort } from './graph-workflow-executor/execution-abort'
import { encodeQueuedExecutionMetadata, parseQueuedExecutionMetadata } from './graphWorkflowExecutionQueueMetadata'

type QueuedExecutionJob = {
  executionId: number
  workflowId: number
  graphVersion?: number
  inputValues?: Record<string, unknown>
  targetNodeId?: string
  forceRerun?: boolean
  triggerType: 'manual' | 'schedule'
  scheduleId?: number | null
  outputGroupId?: number | null
  fileName?: string
  requestedByAccountId?: number | null
}

type EnqueueExecutionMetadata = {
  triggerType?: 'manual' | 'schedule'
  scheduleId?: number | null
  /** 최종 결과를 넣을 기본 이미지 그룹 */
  outputGroupId?: number | null
  /** The stored-file name typed on the run screen. */
  fileName?: string
  /** The account that started the run; nodes that touch an account's chat data check it. */
  requestedByAccountId?: number | null
  /** A retry key (MCP): the same scope and key return the earlier run instead of queuing another. */
  idempotencyScope?: string
  idempotencyKey?: string
  idempotencyRequestHash?: string
}

type CancelExecutionResult = {
  success: boolean
  status?: 'draft' | 'queued' | 'running' | 'cancelled' | 'completed' | 'failed' | 'not_found'
  message: string
}

type InterruptedExecutionRecoverySummary = {
  queuedBacklog: number
  failedRunning: number
}

type StartupRecoverySnapshot = InterruptedExecutionRecoverySummary & {
  recoveredAt: string
}

type ReservationLane = GraphNodeLane | 'other'

export { RUNNING_EXECUTION_RESTART_MESSAGE }
const STRANDED_RUNNING_EXECUTION_MESSAGE = 'Execution process is no longer active. Re-run is required.'
const OTHER_PROCESS_RUNNING_EXECUTION_MESSAGE = 'Execution is running in another process. Cancel it from the worker process.'
const QUEUE_RECHECK_INTERVAL_MS = 5000
const SCHEDULE_DISPATCH_SCAN_LIMIT = 200
const RESERVATION_LANE_CACHE_MAX_ENTRIES = 300
/**
 * Manual and MCP runs started side by side per generation lane (FIFO within a lane; a run passes an older one only
 * when they share no lane). Their generation nodes still wait on per-service queue limits.
 */
export const MANUAL_GRAPH_MAX_CONCURRENT_JOBS = 3

function formatExecutionError(error: unknown) {
  return error instanceof Error ? error.message : 'Unknown execution error'
}

function buildQueuedJobFromExecution(execution: NonNullable<ReturnType<typeof GraphExecutionModel.findById>>): QueuedExecutionJob {
  const metadata = parseQueuedExecutionMetadata(execution.execution_plan)
  return {
    executionId: execution.id,
    workflowId: execution.graph_workflow_id,
    graphVersion: execution.graph_version,
    inputValues: metadata.inputValues,
    targetNodeId: metadata.targetNodeId,
    forceRerun: metadata.forceRerun,
    outputGroupId: metadata.outputGroupId ?? null,
    fileName: metadata.fileName,
    triggerType: execution.trigger_type === 'schedule' ? 'schedule' : 'manual',
    scheduleId: execution.schedule_id ?? null,
    requestedByAccountId: execution.requested_by_account_id ?? null,
  }
}

/** A chat preset node's lanes: its preset's, or every one when an edge or run input picks the preset. */
function resolvePresetNodeLanes(node: GraphWorkflowNode, graph: GraphWorkflowDocument): GraphNodeLane[] {
  const pickedAtRun = graph.edges.some((edge) => edge.target_node_id === node.id && edge.target_port_key === 'preset_id')
    || (graph.metadata?.exposed_inputs ?? []).some((input) => input.node_id === node.id && input.port_key === 'preset_id')
  const presetId = parsePositiveIntegerish(node.input_values?.preset_id)
  const preset = pickedAtRun || presetId === null ? null : ChatGenerationPresetStore.find(presetId)
  if (!preset) return ['novelai', 'codex', 'image_api', 'comfyui']
  // The node cannot run a node-workflow preset, so it holds no lane.
  return preset.kind === 'graph' ? [] : [presetGenerationService(preset)]
}

function collectExecutionNodeIds(graph: ReturnType<typeof parseGraphWorkflowRecord>['graph'], targetNodeId?: string) {
  const enabledNodeIds = new Set(graph.nodes.filter((node) => node.disabled !== true).map((node) => node.id))
  if (!targetNodeId || !enabledNodeIds.has(targetNodeId)) {
    return enabledNodeIds
  }

  const incomingByNodeId = new Map<string, string[]>()
  for (const edge of graph.edges) {
    if (!enabledNodeIds.has(edge.source_node_id) || !enabledNodeIds.has(edge.target_node_id)) {
      continue
    }
    const incoming = incomingByNodeId.get(edge.target_node_id) ?? []
    incoming.push(edge.source_node_id)
    incomingByNodeId.set(edge.target_node_id, incoming)
  }

  const orderedNodeIds = new Set<string>()
  const pendingNodeIds = [targetNodeId]
  while (pendingNodeIds.length > 0) {
    const nodeId = pendingNodeIds.pop() as string
    if (orderedNodeIds.has(nodeId)) {
      continue
    }
    orderedNodeIds.add(nodeId)
    pendingNodeIds.push(...(incomingByNodeId.get(nodeId) ?? []))
  }
  return orderedNodeIds
}

/** Manage graph workflow executions through a DB-backed cold backlog and a small in-process running set. */
export class GraphWorkflowExecutionQueue {
  private static initialized = false
  private static runningJobs = new Map<number, QueuedExecutionJob>()
  private static runningJobPromises = new Map<number, Promise<void>>()
  private static cancelRequestedExecutionIds = new Set<number>()
  private static processRetryTimer: NodeJS.Timeout | null = null
  private static unsubscribeFromQueue: (() => void) | null = null
  private static lastStartupRecovery: StartupRecoverySnapshot | null = null
  private static reservationLaneCache = new Map<string, Set<ReservationLane>>()

  /** Apply one conservative startup recovery pass before new executions are queued. */
  static start() {
    if (this.initialized) {
      return false
    }

    const recovery = this.recoverInterruptedExecutions()
    clearGraphExecutionTempFiles()
    this.lastStartupRecovery = {
      ...recovery,
      recoveredAt: new Date().toISOString(),
    }
    this.initialized = true
    this.unsubscribeFromQueue = subscribeToRuntimeEvents(event => {
      if (event.name !== 'queue.job.status') return
      const job = event.payload as QueueJobEventPayload
      if (isTerminalQueueStatus(job?.status) && GraphExecutionModel.hasQueued('schedule')) this.processQueue()
    })
    console.log(`🧩 Graph workflow execution queue ready (queued_backlog=${recovery.queuedBacklog}, failed_running=${recovery.failedRunning})`)
    this.processQueue()
    return true
  }

  /** Stop claiming work, abort in-process executions, and drain them before DB shutdown. */
  static async stop() {
    const wasInitialized = this.initialized
    this.initialized = false
    this.unsubscribeFromQueue?.()
    this.unsubscribeFromQueue = null
    this.clearProcessRetry()

    for (const executionId of this.runningJobs.keys()) {
      this.cancelRequestedExecutionIds.add(executionId)
      requestGraphExecutionAbort(executionId, { kind: 'shutdown', message: RUNNING_EXECUTION_RESTART_MESSAGE })
    }

    await Promise.allSettled([...this.runningJobPromises.values()])
    this.cancelRequestedExecutionIds.clear()
    this.reservationLaneCache.clear()
    return wasInitialized
  }

  /** Keep queued backlog durable while failing only work that was actively running during restart. */
  static recoverInterruptedExecutions(): InterruptedExecutionRecoverySummary {
    const db = getUserSettingsDb()

    const recoverTransaction = db.transaction(() => {
      const queuedBacklog = db.prepare(`
        SELECT COUNT(*) as total
        FROM graph_executions
        WHERE status = 'queued'
      `).get() as { total: number } | undefined

      const failedRunning = db.prepare(`
        UPDATE graph_executions
        SET status = 'failed',
            error_message = COALESCE(error_message, ?),
            updated_date = CURRENT_TIMESTAMP,
            completed_at = COALESCE(completed_at, CURRENT_TIMESTAMP)
        WHERE status = 'running'
      `).run(RUNNING_EXECUTION_RESTART_MESSAGE).changes

      return {
        queuedBacklog: queuedBacklog?.total ?? 0,
        failedRunning,
      }
    })

    return recoverTransaction()
  }

  /** Create one queued workflow execution row and in-memory queue job. */
  private static createQueuedJob(
    workflow: ReturnType<typeof GraphWorkflowModel.findById> extends infer Workflow ? NonNullable<Workflow> : never,
    inputValues?: Record<string, unknown>,
    targetNodeId?: string,
    forceRerun = false,
    executionMeta?: EnqueueExecutionMetadata,
  ) {
    const triggerType = executionMeta?.triggerType ?? 'manual'
    const job = { executionId: 0, workflowId: workflow.id, graphVersion: workflow.version, inputValues, targetNodeId, forceRerun, triggerType, scheduleId: executionMeta?.scheduleId ?? null, outputGroupId: executionMeta?.outputGroupId ?? null, fileName: executionMeta?.fileName, requestedByAccountId: executionMeta?.requestedByAccountId ?? null }
    const executionId = GraphExecutionModel.create({
      graph_workflow_id: workflow.id,
      graph_version: workflow.version,
      status: 'queued',
      trigger_type: triggerType,
      schedule_id: executionMeta?.scheduleId ?? null,
      execution_plan: encodeQueuedExecutionMetadata(job),
      started_at: null,
      requested_by_account_id: executionMeta?.requestedByAccountId ?? null,
      idempotency_scope: executionMeta?.idempotencyScope ?? null,
      idempotency_key: executionMeta?.idempotencyKey ?? null,
      idempotency_request_hash: executionMeta?.idempotencyRequestHash ?? null,
    })
    job.executionId = executionId

    return job
  }

  /** Enqueue a workflow execution and start workers when capacity allows. */
  static enqueue(
    workflowId: number,
    inputValues?: Record<string, unknown>,
    targetNodeId?: string,
    forceRerun = false,
    executionMeta?: EnqueueExecutionMetadata,
  ) {
    const workflow = GraphWorkflowModel.findById(workflowId)
    if (!workflow) {
      throw new Error('Graph workflow not found')
    }

    const scope = executionMeta?.idempotencyScope
    const key = executionMeta?.idempotencyKey
    const existing = scope && key ? GraphExecutionModel.findByIdempotencyKey(scope, key) : null
    if (existing) return this.reuseIdempotentExecution(existing, executionMeta!)

    let job: QueuedExecutionJob
    try {
      job = this.createQueuedJob(workflow, inputValues, targetNodeId, forceRerun, executionMeta)
    } catch (error) {
      // Another process claimed the same key between the read and the insert (unique index).
      const raced = scope && key ? GraphExecutionModel.findByIdempotencyKey(scope, key) : null
      if (!raced) throw error
      return this.reuseIdempotentExecution(raced, executionMeta!)
    }
    this.processQueue()

    return {
      executionId: job.executionId,
      status: 'queued' as GraphExecutionStatus,
    }
  }

  /** The run an earlier request with the same retry key queued: only for the same owner and the same request. */
  private static reuseIdempotentExecution(existing: GraphExecutionRecord, executionMeta: EnqueueExecutionMetadata) {
    if ((existing.requested_by_account_id ?? null) !== (executionMeta.requestedByAccountId ?? null)) {
      throw new Error('Idempotent graph execution ownership mismatch')
    }
    if ((existing.idempotency_request_hash ?? null) !== (executionMeta.idempotencyRequestHash ?? null)) {
      throw new Error(`idempotency_key "${executionMeta.idempotencyKey}" was already used with a different request`)
    }
    return { executionId: existing.id, status: existing.status, deduplicated: true as const }
  }

  /** Enqueue multiple identical workflow executions and process the queue once. */
  static enqueueMany(
    workflowId: number,
    count: number,
    inputValues?: Record<string, unknown>,
    targetNodeId?: string,
    forceRerun = false,
    executionMeta?: EnqueueExecutionMetadata,
  ) {
    const workflow = GraphWorkflowModel.findById(workflowId)
    if (!workflow) {
      throw new Error('Graph workflow not found')
    }

    const executionIds: number[] = []
    const safeCount = Math.max(0, Math.floor(count))
    for (let index = 0; index < safeCount; index += 1) {
      const job = this.createQueuedJob(workflow, inputValues, targetNodeId, forceRerun, executionMeta)
      executionIds.push(job.executionId)
    }

    if (executionIds.length > 0) {
      this.processQueue()
    }

    return executionIds.map((executionId) => ({ executionId, status: 'queued' as const }))
  }

  /** Request cancellation for a queued or running execution. */
  static cancel(executionId: number): CancelExecutionResult {
    const execution = GraphExecutionModel.findById(executionId)
    if (!execution) {
      return {
        success: false,
        status: 'not_found',
        message: 'Execution not found',
      }
    }

    if (execution.status === 'completed' || execution.status === 'failed' || execution.status === 'cancelled') {
      return {
        success: false,
        status: execution.status,
        message: `Execution is already ${execution.status}`,
      }
    }

    if (execution.status === 'queued') {
      GraphExecutionModel.updateStatus(executionId, 'cancelled')
      return {
        success: true,
        status: 'cancelled',
        message: 'Queued execution cancelled',
      }
    }

    if (this.runningJobs.has(executionId)) {
      this.cancelRequestedExecutionIds.add(executionId)
      // 플래그만 세우면 스케줄러가 다음에 깨어날 때까지 기다린다.
      // 실행 중인 노드의 signal 을 바로 끊어야 긴 노드(LLM/ComfyUI) 도중에도 취소가 즉시 반영된다.
      requestGraphExecutionAbort(executionId, { kind: 'user_cancel' })
      return {
        success: true,
        status: 'running',
        message: 'Cancellation requested',
      }
    }

    if (execution.status === 'running') {
      if (!this.initialized) {
        // 큐를 시작하지 않은 프로세스(CONAI_RUNTIME_ROLE=api)에서는 워커가 정상 실행 중일 수 있다.
        // 남의 프로세스에서 도는 실행을 failed 로 오염시키지 않는다.
        return {
          success: false,
          status: 'running',
          message: OTHER_PROCESS_RUNNING_EXECUTION_MESSAGE,
        }
      }

      // terminal 로 이미 확정된 행은 건드리지 않는다(read-then-write TOCTOU 제거).
      if (!GraphExecutionModel.updateStatusIfActive(executionId, 'failed', STRANDED_RUNNING_EXECUTION_MESSAGE)) {
        const latest = GraphExecutionModel.findById(executionId)
        return {
          success: false,
          status: latest?.status ?? 'not_found',
          message: latest ? `Execution is already ${latest.status}` : 'Execution not found',
        }
      }
      return {
        success: true,
        status: 'failed',
        message: STRANDED_RUNNING_EXECUTION_MESSAGE,
      }
    }

    return {
      success: false,
      status: execution.status,
      message: `Execution is already ${execution.status}`,
    }
  }

  /** Cancel queued executions that belong to one schedule id set. */
  static cancelQueuedByScheduleIds(scheduleIds: number[]) {
    const cancelled = GraphExecutionModel.cancelQueuedByScheduleIds(scheduleIds)
    return { cancelled, runningCancellationRequested: this.cancelRunningByScheduleIds(scheduleIds) }
  }

  static cancelRunningByScheduleIds(scheduleIds: number[]) {
    if (!scheduleIds.length) return 0
    const scheduleIdSet = new Set(scheduleIds)

    let runningCancellationRequested = 0
    for (const runningJob of this.runningJobs.values()) {
      if (runningJob.scheduleId !== null && runningJob.scheduleId !== undefined && scheduleIdSet.has(runningJob.scheduleId)) {
        const result = this.cancel(runningJob.executionId)
        if (result.success) {
          runningCancellationRequested += 1
        }
      }
    }

    return runningCancellationRequested
  }

  /** The execution rows (including manual runs) are already gone. Abort their owners without writing to those rows. */
  static abortDeletedWorkflowRuns(workflowIds: number[]) {
    if (!workflowIds.length) return 0
    const removed = new Set(workflowIds)
    let count = 0
    for (const job of this.runningJobs.values()) {
      if (!removed.has(job.workflowId)) continue
      this.cancelRequestedExecutionIds.add(job.executionId)
      requestGraphExecutionAbort(job.executionId, { kind: 'user_cancel' })
      count++
    }
    return count
  }

  /** Read runtime queue metadata for an execution row. */
  static getExecutionRuntimeState(executionId: number) {
    return this.getExecutionRuntimeStateMap([executionId]).get(executionId) ?? {
      queue_position: null,
      cancel_requested: this.cancelRequestedExecutionIds.has(executionId),
    }
  }

  /** Read runtime queue metadata for an execution set in one queue pass. */
  static getExecutionRuntimeStateMap(executionIds: number[]) {
    const targetIds = new Set(executionIds)
    const runtimeStateById = new Map<number, { queue_position: number | null; cancel_requested: boolean }>()

    for (const executionId of targetIds) {
      runtimeStateById.set(executionId, {
        queue_position: null,
        cancel_requested: this.cancelRequestedExecutionIds.has(executionId),
      })
    }

    if (targetIds.size === 0) {
      return runtimeStateById
    }

    const queuedPositions = GraphExecutionModel.findQueuedPositions(Array.from(targetIds))
    for (const [executionId, queuePosition] of queuedPositions) {
      runtimeStateById.set(executionId, {
        queue_position: queuePosition,
        cancel_requested: this.cancelRequestedExecutionIds.has(executionId),
      })
    }

    return runtimeStateById
  }

  /** Return in-process queue state that complements DB-backed execution counts. */
  static getWorkflowRuntimeQueueState(workflowId: number) {
    let inProcessRunningCount = 0
    let cancellationRequestedCount = 0

    for (const runningJob of this.runningJobs.values()) {
      if (runningJob.workflowId !== workflowId) {
        continue
      }

      inProcessRunningCount += 1
      if (this.cancelRequestedExecutionIds.has(runningJob.executionId)) {
        cancellationRequestedCount += 1
      }
    }

    return {
      in_process_running_count: inProcessRunningCount,
      retry_timer_pending: Boolean(this.processRetryTimer),
      queue_recheck_interval_ms: QUEUE_RECHECK_INTERVAL_MS,
      schedule_concurrency_limit: this.resolveScheduleConcurrencyLimit(),
      cancellation_requested_count: cancellationRequestedCount,
      last_startup_recovery: this.lastStartupRecovery,
    }
  }

  /** Check whether an execution has a pending cancellation request. */
  static isCancellationRequested(executionId: number) {
    return this.cancelRequestedExecutionIds.has(executionId)
  }

  /** Start queued executions while manual and reservation policies allow it. */
  static processQueue() {
    if (!this.initialized) {
      // start() 하지 않은 프로세스는 잡을 claim 하지 않는다. 실행은 큐를 소유한 프로세스에서만 일어난다.
      return
    }

    this.clearProcessRetry()

    let startedAny = false
    while (this.tryStartNextJob()) {
      startedAny = true
    }

    if (!startedAny && GraphExecutionModel.hasQueued()) {
      this.scheduleProcessRetry()
    }
  }

  /** Start one dispatchable job, prioritizing manual work over reservation work. */
  private static tryStartNextJob() {
    const manualExecution = this.claimNextDispatchableManualExecution()
    if (manualExecution) {
      this.startJob(buildQueuedJobFromExecution(manualExecution))
      return true
    }

    const scheduleLimit = this.resolveScheduleConcurrencyLimit()
    if (this.countRunningJobs('schedule') >= scheduleLimit) {
      return false
    }

    const scheduleExecution = this.claimNextDispatchableScheduleExecution(scheduleLimit)
    if (!scheduleExecution) {
      return false
    }

    this.startJob(buildQueuedJobFromExecution(scheduleExecution))
    return true
  }

  /** Resolve the current reservation concurrency cap without stopping already-running work. */
  private static resolveScheduleConcurrencyLimit() {
    const reservationSettings = settingsService.loadSettings().generationThrottle.reservations
    const configuredLimit = Math.max(1, Math.min(12, Number(reservationSettings.maxConcurrentJobs) || 1))
    const userWorkPresent = this.hasManualGraphWorkPendingOrRunning() || GenerationQueueModel.hasActiveUserSubmittedJobs()

    if (!userWorkPresent) {
      return configuredLimit
    }

    if (reservationSettings.userQueuePolicy === 'hold_until_empty') {
      return 0
    }

    return 1
  }

  /**
   * Claim the oldest manual run whose lanes all have room, so long ComfyUI runs never hold back a NovelAI one.
   * A skipped run reserves its lanes: a later run sharing any of them waits behind it (no starvation within a lane).
   */
  private static claimNextDispatchableManualExecution() {
    const queuedExecutions = GraphExecutionModel.findQueuedByTriggerType('manual', SCHEDULE_DISPATCH_SCAN_LIMIT)
    if (queuedExecutions.length === 0) {
      return null
    }

    const runningLaneCounts = this.countRunningLanes('manual')
    const heldLanes = new Set<ReservationLane>()
    for (const execution of queuedExecutions) {
      const lanes = this.resolveReservationLanesForJob(buildQueuedJobFromExecution(execution))
      const runnable = [...lanes].every((lane) => !heldLanes.has(lane) && (runningLaneCounts.get(lane) ?? 0) < MANUAL_GRAPH_MAX_CONCURRENT_JOBS)
      if (!runnable) {
        lanes.forEach((lane) => heldLanes.add(lane))
        continue
      }

      // A failed claim means the row left `queued` (cancelled or claimed elsewhere); it holds no lane.
      const claimed = GraphExecutionModel.claimQueuedById(execution.id)
      if (claimed) {
        return claimed
      }
    }

    return null
  }

  /** Claim the oldest queued reservation whose generation lane still has capacity. */
  private static claimNextDispatchableScheduleExecution(scheduleLimit: number) {
    if (scheduleLimit <= 0 || this.countRunningJobs('schedule') >= scheduleLimit) {
      return null
    }

    const queuedExecutions = GraphExecutionModel.findQueuedByTriggerType('schedule', SCHEDULE_DISPATCH_SCAN_LIMIT)
    if (queuedExecutions.length === 0) {
      return null
    }

    // Settings, lane limits, and running-lane occupancy stay constant across one dispatch scan.
    const generationThrottle = settingsService.loadSettings().generationThrottle
    const laneLimits = new Map<ReservationLane, number | null>()
    const resolveLaneLimit = (lane: ReservationLane) => {
      if (!laneLimits.has(lane)) {
        laneLimits.set(lane, this.resolveReservationLaneLimit(lane, generationThrottle))
      }
      return laneLimits.get(lane) ?? null
    }
    const runningLaneCounts = this.countRunningLanes('schedule')

    for (const execution of queuedExecutions) {
      const job = buildQueuedJobFromExecution(execution)
      if (!this.canDispatchScheduleJob(job, resolveLaneLimit, runningLaneCounts)) {
        continue
      }

      const claimed = GraphExecutionModel.claimQueuedById(execution.id)
      if (claimed) {
        return claimed
      }
    }

    return null
  }

  /** Check lane occupancy before a reservation run starts waiting on the generation queue. */
  private static canDispatchScheduleJob(
    job: QueuedExecutionJob,
    resolveLaneLimit: (lane: ReservationLane) => number | null,
    runningLaneCounts: ReadonlyMap<ReservationLane, number>,
  ) {
    for (const lane of this.resolveReservationLanesForJob(job)) {
      const laneLimit = resolveLaneLimit(lane)
      if (laneLimit !== null && (runningLaneCounts.get(lane) ?? 0) >= laneLimit) {
        return false
      }
    }

    return true
  }

  private static resolveReservationLaneLimit(
    lane: ReservationLane,
    generationThrottle: ReturnType<typeof settingsService.loadSettings>['generationThrottle'],
  ) {
    if (lane === 'novelai') {
      return Math.max(1, generationThrottle.novelai.maxConcurrentJobs)
    }
    if (lane === 'codex') {
      return Math.max(1, generationThrottle.codex.maxConcurrentJobs)
    }
    if (lane === 'image_api') {
      return Math.max(1, generationThrottle.imageApi.maxConcurrentJobs)
    }
    if (lane === 'comfyui') {
      const activeServers = ComfyUIServerModel.findActiveServers()
      if (activeServers.length === 0) {
        return 1
      }
      return activeServers.reduce((sum, server) => sum + getGenerationQueueServerCapacity(server), 0)
    }
    return null
  }

  private static countRunningLanes(triggerType: QueuedExecutionJob['triggerType']) {
    const counts = new Map<ReservationLane, number>()
    for (const runningJob of this.runningJobs.values()) {
      if (runningJob.triggerType !== triggerType) {
        continue
      }
      for (const lane of this.resolveReservationLanesForJob(runningJob)) {
        counts.set(lane, (counts.get(lane) ?? 0) + 1)
      }
    }
    return counts
  }

  private static resolveReservationLanesForJob(job: QueuedExecutionJob) {
    // Lane sets are derived from the stored graph AND its module rows, so both revisions join the key:
    // editing a module (engine_type, operation_key) never touches the graph version, and a graph edit
    // never touches the queued row's graph version either. Without them a stale lane set would stick
    // for the process lifetime and bypass the reservation concurrency caps.
    const cacheKey = [
      job.workflowId,
      job.graphVersion ?? '',
      job.targetNodeId ?? '',
      getGraphWorkflowRevision(),
      getModuleDefinitionRevision(),
    ].join(':')
    const cachedLanes = this.reservationLaneCache.get(cacheKey)
    if (cachedLanes) {
      return cachedLanes
    }

    const lanes = new Set<ReservationLane>()
    const workflowRecord = GraphWorkflowModel.findById(job.workflowId)
    if (!workflowRecord) {
      lanes.add('other')
      return lanes
    }

    let cacheable = true
    try {
      const workflow = parseGraphWorkflowRecord(workflowRecord)
      const executableNodeIds = collectExecutionNodeIds(workflow.graph, job.targetNodeId)
      const nodes = workflow.graph.nodes.filter(node => executableNodeIds.has(node.id))
      const modulesById = new Map(ModuleDefinitionModel.findByIds([...new Set(nodes.map(node => node.module_id))]).map(record => [record.id, parseModuleDefinition(record)]))
      for (const node of nodes) {
        const moduleDefinition = modulesById.get(node.module_id)
        const lane = moduleDefinition ? findGraphNodeMeta(moduleDefinition)?.lane : undefined
        if (lane === 'preset') {
          // A preset changes kind without a graph or module edit, so this set is read again each time.
          cacheable = false
          resolvePresetNodeLanes(node, workflow.graph).forEach(each => lanes.add(each))
        } else if (lane) {
          lanes.add(lane)
        }
      }
    } catch (error) {
      cacheable = false
      console.warn(`Could not resolve reservation generation lanes for workflow ${job.workflowId}:`, formatExecutionError(error))
    }

    if (lanes.size === 0) {
      lanes.add('other')
    }

    if (cacheable) {
      if (this.reservationLaneCache.size >= RESERVATION_LANE_CACHE_MAX_ENTRIES) {
        const oldestKey = this.reservationLaneCache.keys().next().value
        if (oldestKey !== undefined) {
          this.reservationLaneCache.delete(oldestKey)
        }
      }
      this.reservationLaneCache.set(cacheKey, lanes)
    }

    return lanes
  }

  /** Treat manual graph executions and user-submitted generation queue jobs as foreground work. */
  private static hasManualGraphWorkPendingOrRunning() {
    if (GraphExecutionModel.hasQueued('manual')) {
      return true
    }

    for (const runningJob of this.runningJobs.values()) {
      if (runningJob.triggerType === 'manual') {
        return true
      }
    }

    return false
  }

  /** Count currently running graph executions by trigger type. */
  private static countRunningJobs(triggerType: QueuedExecutionJob['triggerType']) {
    let count = 0
    for (const runningJob of this.runningJobs.values()) {
      if (runningJob.triggerType === triggerType) {
        count += 1
      }
    }
    return count
  }

  /** Run one claimed execution in the background. */
  private static startJob(job: QueuedExecutionJob) {
    this.runningJobs.set(job.executionId, job)

    const runningPromise = this.runJob(job)
      .catch((error) => {
        console.error('Background graph execution failed:', error)
      })
      .finally(() => {
        this.cancelRequestedExecutionIds.delete(job.executionId)
        this.runningJobs.delete(job.executionId)
        this.runningJobPromises.delete(job.executionId)
        this.processQueue()
      })
    this.runningJobPromises.set(job.executionId, runningPromise)
  }

  /** Execute one claimed job after moving it to running. */
  private static async runJob(job: QueuedExecutionJob) {
    GraphExecutionModel.updateStatus(job.executionId, 'running')
    try {
      await GraphWorkflowExecutor.execute(job.workflowId, {
        executionId: job.executionId,
        runtimeInputValues: job.inputValues,
        targetNodeId: job.targetNodeId,
        forceRerun: job.forceRerun,
        outputGroupId: job.outputGroupId ?? null,
        fileName: job.fileName,
        requestedByAccountId: job.requestedByAccountId ?? null,
        shouldCancel: () => this.cancelRequestedExecutionIds.has(job.executionId),
      })
    } catch (error) {
      // 실행기가 이미 terminal 을 확정했으면 이 백스톱은 아무것도 덮어쓰지 않는다(원자 가드).
      const errorMessage = formatExecutionError(error)
      const workflow = GraphWorkflowModel.findById(job.workflowId)
      if (GraphExecutionModel.updateStatusIfActive(job.executionId, 'failed', errorMessage) && workflow) {
        recordFailedGraphRun({
          executionId: job.executionId,
          workflowId: workflow.id,
          workflowName: workflow.name,
          errorMessage,
          requestedByAccountId: job.requestedByAccountId,
        })
      }
      throw error
    }
  }

  /** Retry held queued work so reservations resume after foreground queue pressure clears. */
  private static scheduleProcessRetry() {
    if (this.processRetryTimer || !GraphExecutionModel.hasQueued()) {
      return
    }

    this.processRetryTimer = setTimeout(() => {
      this.processRetryTimer = null
      this.processQueue()
    }, QUEUE_RECHECK_INTERVAL_MS)
  }

  /** Clear the retry timer before an immediate processing pass. */
  private static clearProcessRetry() {
    if (!this.processRetryTimer) {
      return
    }

    clearTimeout(this.processRetryTimer)
    this.processRetryTimer = null
  }
}

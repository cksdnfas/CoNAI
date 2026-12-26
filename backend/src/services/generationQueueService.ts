import { getUserSettingsDb } from '../database/userSettingsDb'
import { GenerationQueueModel } from '../models/GenerationQueue'
import { ComfyUIServerModel } from '../models/ComfyUIServer'
import { getComfyUIServerRuntimeStatuses } from './comfyui/runtimeStatusService'
import { createGenerationQueueRoutingContext, getGenerationQueueEligibleServerIds, getGenerationQueueServerCapacity } from './generationQueueRouting'
import { attemptQueueUpstreamCancellation, type QueueUpstreamCancellationOptions } from './generation-queue/queueUpstreamCancellation'
import { queueCancellationRegistry } from './generation-queue/queueCancellationRegistry'
import { sweepOrphanQueueInputFiles } from './generation-queue/queueInputStore'
import { IMAGE_API_SUBMIT_AMBIGUOUS_FAILURE_CODE, NAI_SUBMIT_AMBIGUOUS_FAILURE_CODE, reconcileOrphanedProviderJobs } from './generation-queue/queueOrphanReconciler'
import { updateQueueRequestDebugMeta } from './generation-queue/queueDebugMeta'
import {
  executeGenerationQueueJob,
  isGenerationQueueCancellationError,
  resolveQueueFailureCode,
  resolveQueueFailureMessage,
  resolveQueueFailureStage,
  resolveSubmitFailureStage,
} from './generation-queue/queueJobExecutors'
import { parseStoredRequestPayload, resolveFailureMessage } from './generation-queue/queuePayloads'
import { requireMcpQueueImageGrant, MCP_QUEUE_IMAGE_GRANT_KEY } from './generation-queue/queueMcpImageGrant'
import { QueueServiceThrottle, type ThrottledServiceType } from './generation-queue/queueServiceThrottle'
import { QueueTerminalJobWaiters } from './generation-queue/queueTerminalWaiters'
import { publishQueueJobEvent } from './runtime-events/runtimeEventPublishers'
import { enqueueGenerationJobs, type EnqueueGenerationJobsOptions } from './generation-queue/queueEnqueue'
import { readRefModEntryRunLink, REFMOD_ENTRY_RUN_KEY } from './generation-queue/queueRefModEntryLink'
import { ALLOWED_QUEUE_TRANSITIONS, buildQueueTransitionUpdates } from './generation-queue/queueTransitions'
import type { ServiceType } from '../types/generationHistory'
import { HistoryCommandService } from './historyCommandService'
import { WorkflowModel } from '../models/Workflow'
import type { ComfyUIServerRecord } from '../types/comfyuiServer'
import type {
  GenerationQueueCancelOrigin,
  GenerationQueueDispatchCandidateRecord,
  GenerationQueueJobRecord,
  GenerationQueueJobStatus,
} from '../types/generationQueue'

const DISPATCH_INTERVAL_MS = 3000
const IDLE_DISPATCH_INTERVAL_MS = 30_000
const COMFY_DISPATCH_CANDIDATE_OVERFETCH_PER_SLOT = 24
const COMFY_DISPATCH_CANDIDATE_BATCH_LIMIT = 240
const NAI_WORKER_KEY = 'novelai'
const CODEX_WORKER_KEY = 'codex'
// 소유 워커가 사라진 취소 요청을 확정하기까지의 유예. CR-2(라우트가 확정하지 않음)의 안전망이다.
const ABANDONED_CANCELLATION_GRACE_SECONDS = 30
const ORPHAN_RECONCILE_INTERVAL_MS = 5 * 60 * 1000
// 이 시간이 지나도록 상류 핸들을 확인하지 못한 제출은 회수 가망이 없다고 본다.
const ORPHAN_RECOVERY_DEADLINE_HOURS = 24
const TERMINAL_QUEUE_STATUSES: GenerationQueueJobStatus[] = ['completed', 'failed', 'cancelled']
// An unreachable ComfyUI server is not probed again until this passes, so one dead endpoint does not cost a
// connection timeout on every dispatch tick.
const COMFY_UNREACHABLE_BACKOFF_MS = 30_000
// A finished ComfyUI job gives its server slot back before saving outputs only while fewer than this many jobs
// are still saving; past it the slot stays held until the save ends (no separate save queue).
const COMFY_EARLY_RELEASE_POSTPROCESS_LIMIT = 2

export class GenerationQueueService {
  private static lifecycle: AbortController | null = null
  private static dispatcherHandle: ReturnType<typeof setTimeout> | null = null
  private static dispatchTickScheduled = false
  private static activeWorkerKeys = new Set<string>()
  /** ComfyUI jobs that released their server slot early and are still saving outputs. */
  private static postProcessingJobIds = new Set<number>()
  private static throttleWakeTimers = new Map<ThrottledServiceType, { handle: ReturnType<typeof setTimeout>; at: number }>()
  private static terminalJobWaiters = new QueueTerminalJobWaiters()
  private static serviceThrottle = new QueueServiceThrottle()
  private static comfyDispatchSkipStateByServerId = new Map<number, 'unreachable' | 'busy'>()
  private static comfyUnreachableUntilByServerId = new Map<number, number>()
  private static comfyDispatch: Promise<void> | null = null
  private static comfyDispatchPending = false
  private static orphanReconcileHandle: ReturnType<typeof setInterval> | null = null
  private static orphanReconcile: Promise<unknown> | null = null
  private static orphanInputSweep: Promise<void> | null = null

  /** Start queue recovery hooks and dispatcher once per process. */
  static start() {
    if (this.lifecycle) {
      return false
    }

    const recovery = this.recoverInterruptedJobs()
    this.lifecycle = new AbortController()
    // Phase 2: 상류 orphan 정리. 이게 돌아야 orphan 프롬프트가 is_idle 판정을 막아 큐를 세우는 일이 풀린다.
    this.orphanReconcileHandle = setInterval(() => {
      this.runOrphanReconcile()
      this.sweepOrphanQueueInputs()
    }, ORPHAN_RECONCILE_INTERVAL_MS)
    this.orphanReconcileHandle.unref?.()
    this.runOrphanReconcile()
    this.sweepOrphanQueueInputs()
    this.requestDispatch()

    console.log(
      `📬 Generation queue service ready (cancelled=${recovery.cancelledBeforeDispatch}, failed_dispatching=${recovery.failedDispatching}, failed_running=${recovery.failedRunning}, orphan_suspected=${recovery.orphanSuspected})`,
    )
    return true
  }

  /** Stop queue service lifecycle hooks. */
  static stop() {
    if (!this.lifecycle) {
      return false
    }

    this.lifecycle.abort()
    this.lifecycle = null
    this.dispatchTickScheduled = false
    if (this.dispatcherHandle) {
      clearTimeout(this.dispatcherHandle)
      this.dispatcherHandle = null
    }
    if (this.orphanReconcileHandle) {
      clearInterval(this.orphanReconcileHandle)
      this.orphanReconcileHandle = null
    }
    for (const { handle } of this.throttleWakeTimers.values()) {
      clearTimeout(handle)
    }
    this.throttleWakeTimers.clear()
    queueCancellationRegistry.abortAll('queue_service_stopped')
    this.terminalJobWaiters.resolve(null)
    this.serviceThrottle.reset()
    this.comfyDispatchSkipStateByServerId.clear()
    this.comfyUnreachableUntilByServerId.clear()
    this.comfyDispatchPending = false
    return true
  }

  /** Stop accepting work, cancel owned workers, and keep the DB open until they settle. */
  static async stopAndDrain() {
    const stopped = this.stop()
    await Promise.all([this.comfyDispatch, this.orphanReconcile, this.orphanInputSweep])
    // Early-released ComfyUI jobs left activeWorkerKeys but still write to the DB while saving outputs.
    while (this.activeWorkerKeys.size > 0 || this.postProcessingJobIds.size > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25))
    }
    return stopped
  }

  /**
   * PAYLOAD-3: remove stored image inputs that no job claims.
   *
   * Refcounting covers every normal path; this covers the one it cannot — a crash between
   * writing the blob and inserting its refcount row. The store's mtime grace keeps it from
   * touching a blob whose enqueue is still in flight.
   */
  private static sweepOrphanQueueInputs() {
    if (this.orphanInputSweep) return
    const sweep = sweepOrphanQueueInputFiles().then((swept) => {
      if (swept.removed > 0) {
        console.log(`🧹 Removed ${swept.removed} unreferenced queue input file(s) (${Math.round(swept.removedBytes / 1024)}KB)`)
      }
    }).catch((error) => {
      console.warn('⚠️ Failed to sweep unreferenced queue input files:', error)
    }).finally(() => {
      if (this.orphanInputSweep === sweep) this.orphanInputSweep = null
    })
    this.orphanInputSweep = sweep
  }

  private static runOrphanReconcile() {
    const signal = this.lifecycle?.signal
    if (!signal || this.orphanReconcile) return
    this.orphanReconcile = reconcileOrphanedProviderJobs(undefined, signal).catch((error) => {
      console.error('❌ Generation queue orphan reconcile failed:', error)
    }).finally(() => {
      this.orphanReconcile = null
      // A restart during cancellation must not send a second request for the same prompt.
      if (signal.aborted && this.lifecycle) this.runOrphanReconcile()
    })
  }

  /** Schedule one dispatcher pass without waiting for the next poll interval. */
  static requestDispatch() {
    const signal = this.lifecycle?.signal
    if (!signal || this.dispatchTickScheduled) return false

    this.dispatchTickScheduled = true
    queueMicrotask(() => {
      if (signal.aborted) return
      this.dispatchTickScheduled = false
      let delay = DISPATCH_INTERVAL_MS
      try {
        if (this.activeWorkerKeys.size || this.postProcessingJobIds.size || GenerationQueueModel.hasActiveJobs()) {
          this.dispatchTick()
        } else {
          delay = IDLE_DISPATCH_INTERVAL_MS
        }
      } catch (error) {
        console.error('❌ Generation queue dispatch tick failed:', error)
      }
      if (signal.aborted) return
      if (this.dispatcherHandle) clearTimeout(this.dispatcherHandle)
      this.dispatcherHandle = setTimeout(() => this.requestDispatch(), delay)
    })

    return true
  }

  static attemptUpstreamCancellation(jobId: number, options?: QueueUpstreamCancellationOptions) {
    // The prompt already finished upstream and its slot may now run the next job: only the local save is stopped.
    if (this.postProcessingJobIds.has(jobId)) {
      return Promise.resolve(null)
    }
    return attemptQueueUpstreamCancellation(jobId, options)
  }

  /**
   * Request cancellation for one queue job.
   *
   * 반환값은 **"취소 완료"가 아니라 "취소 요청 접수"** 다. `queued` 만 여기서 즉시 확정되고,
   * `dispatching`/`running` 은 플래그만 세운 뒤 소유 워커(없으면 스테일 스위퍼)가 확정한다.
   * 확정을 기다려야 하는 호출부는 `waitForTerminalJob` 을 써야 한다.
   */
  static async requestCancellation(jobId: number, options?: { origin?: GenerationQueueCancelOrigin }) {
    // PAYLOAD-1: 취소 경로는 상태/식별자만 본다. 멀티 MB 페이로드를 끌어올 이유가 없다.
    const latest = GenerationQueueModel.findListRecordById(jobId)
    if (!latest) {
      throw new Error(`Queue job ${jobId} not found`)
    }

    if (TERMINAL_QUEUE_STATUSES.includes(latest.status)) {
      return latest
    }

    // CR-1: 이 원자 UPDATE 가 취소의 유일한 진입점이고, 업스트림 호출·전이·abort 보다 먼저 실행된다.
    // 이후 어떤 경로로도 이 잡이 새로 claim 되지 않음이 claim 가드로 보장된다.
    // changes === 0 은 에러가 아니라 "이미 terminal" 이라는 뜻이므로 멱등 성공으로 다룬다.
    GenerationQueueModel.markCancelRequested(jobId, options?.origin ?? 'user')

    // 인메모리 시그널은 지연 최적화다. 소유 워커가 다른 프로세스면 false 를 받고 폴링/스위퍼에 위임한다.
    queueCancellationRegistry.abort(jobId, 'cancel_requested')

    const flagged = GenerationQueueModel.findListRecordById(jobId) ?? latest
    // E4: "취소 요청 접수" 이벤트다. 확정(terminal)은 워커/스위퍼가 별도 E1 이벤트로 알린다.
    publishQueueJobEvent('queue.job.cancel-requested', flagged, { previousStatus: latest.status })
    this.requestDispatch()

    if (TERMINAL_QUEUE_STATUSES.includes(flagged.status)) {
      return flagged
    }

    // CR-2: `queued` 는 claim 가드가 재클레임을 막아 주므로 라우트가 바로 확정해도 안전하다.
    if (flagged.status === 'queued') {
      try {
        return this.transitionJob(jobId, 'cancelled', {
          expectedCurrentStatuses: ['queued'],
        })
      } catch (transitionError) {
        // 플래그 세팅과 확정 사이에 다른 프로세스가 claim 했다면 워커 확정 경로로 넘어간다.
        console.warn(`⚠️ Queue job ${jobId} left the queued state before cancellation could be finalized:`, transitionError)
      }
    }

    // `dispatching`/`running` 은 여기서 확정하지 않는다. 업스트림 취소만 시도하고
    // 실제 terminal 확정은 소유 워커(또는 finalizeAbandonedCancellations)가 맡는다.
    try {
      await this.attemptUpstreamCancellation(jobId)
    } catch (error) {
      GenerationQueueModel.markProviderCancelState(jobId, 'error')
      updateQueueRequestDebugMeta(flagged, {
        cancellation_requested_at: new Date().toISOString(),
        cancellation_prompt_id: flagged.provider_job_id ?? null,
        cancellation_state: 'error',
        cancellation_error: resolveFailureMessage(error),
      })
      console.warn(`⚠️ Failed to request upstream ComfyUI cancellation for queue job ${jobId}:`, error)
    }

    this.requestDispatch()
    return GenerationQueueModel.findListRecordById(jobId)
  }

  /**
   * Finalize cancel-requested jobs whose owning worker is gone.
   * CR-2 로 라우트가 `dispatching`/`running` 을 확정하지 않게 된 이상 이 스위퍼가 필수 안전망이다.
   */
  static finalizeAbandonedCancellations(options?: { staleSeconds?: number }) {
    const staleSeconds = Math.max(0, Math.floor(options?.staleSeconds ?? ABANDONED_CANCELLATION_GRACE_SECONDS))
    const candidates = GenerationQueueModel.findAbandonedCancellations(staleSeconds)
    if (candidates.length === 0) {
      return 0
    }

    const ownedJobIds = new Set(queueCancellationRegistry.ownedJobIds())
    const finalizedJobIds: number[] = []

    for (const candidate of candidates) {
      if (ownedJobIds.has(candidate.id)) {
        // 이 프로세스 워커가 아직 정리 중이다. 워커 확정을 우선한다.
        continue
      }

      // 상류가 접수한 작업은 남아 있을 수 있으므로 reconcile 대상으로 승격시킨 뒤 terminal 로 보낸다.
      // `in_flight` 는 cancelled 전이가 승격하고, 이미 후보이거나 판정이 끝난 상태
      // (cancel_confirmed / cancel_unsupported / orphan_unresolved)는 덮어쓰지 않는다.
      // SELECT 이후 다른 프로세스가 제출 상태를 확정했을 수 있으므로 상태와 제출 상태를 함께 조건으로 건다.
      if (candidate.provider_submit_state === 'accepted') {
        getUserSettingsDb().prepare(`
          UPDATE generation_queue_jobs
          SET provider_submit_state = 'orphan_suspected', updated_date = CURRENT_TIMESTAMP
          WHERE id = ? AND status = ? AND provider_submit_state = 'accepted'
        `).run(candidate.id, candidate.status)
      }

      try {
        this.transitionJob(candidate.id, 'cancelled', {
          expectedCurrentStatuses: [candidate.status],
        })
        finalizedJobIds.push(candidate.id)
      } catch (transitionError) {
        console.warn(`⚠️ Failed to finalize abandoned cancellation for queue job ${candidate.id}:`, transitionError)
      }
    }

    if (finalizedJobIds.length > 0) {
      // 소유 워커가 없으니 연결된 history 행을 닫아 줄 주체도 이 스위퍼뿐이다.
      HistoryCommandService.recordErrorByQueueJobIds(
        finalizedJobIds,
        'Cancelled. The worker running this job had stopped, so the cancellation was finalized without it.',
      )
      console.log(`🧹 Finalized ${finalizedJobIds.length} abandoned queue cancellation(s) with no owning worker`)
    }

    return finalizedJobIds.length
  }

  /** Wait for a queue job to reach a terminal state without per-consumer DB polling. */
  static waitForTerminalJob(id: number, options?: { timeoutMs?: number; signal?: AbortSignal }) {
    return this.terminalJobWaiters.waitFor(id, options)
  }

  /** Validate and apply one queue job state transition. */
  static transitionJob(
    id: number,
    nextStatus: GenerationQueueJobStatus,
    options?: {
      assignedServerId?: number | null
      failureCode?: string | null
      failureMessage?: string | null
      failureStage?: string | null
      nowIso?: string
      allowRecovery?: boolean
      expectedCurrentStatuses?: GenerationQueueJobStatus[]
      providerJobId?: string | null
    },
  ) {
    // PAYLOAD-1: 전이는 상태 컬럼만 읽고 쓴다. 이 두 조회가 잡당 페이로드 하이드레이션의
    // 가장 큰 몫이었다(전이 1회당 SELECT * 2회).
    const current = GenerationQueueModel.findListRecordById(id)
    if (!current) {
      throw new Error(`Queue job ${id} not found`)
    }

    if (current.status === nextStatus) {
      return current
    }

    const allowRecovery = options?.allowRecovery === true
    if (!allowRecovery && !ALLOWED_QUEUE_TRANSITIONS[current.status].includes(nextStatus)) {
      throw new Error(`Invalid queue transition: ${current.status} -> ${nextStatus}`)
    }

    const nowIso = options?.nowIso ?? new Date().toISOString()
    const updates = buildQueueTransitionUpdates(current, nextStatus, nowIso, options)

    const expectedCurrentStatuses = options?.expectedCurrentStatuses ?? [current.status]
    const updated = GenerationQueueModel.updateIfCurrentStatus(id, expectedCurrentStatuses, updates)
    if (!updated) {
      throw new Error(`Queue job ${id} changed state before transition could be applied`)
    }

    const latest = GenerationQueueModel.findListRecordById(id)
    this.terminalJobWaiters.resolve(latest)
    // E1: 모든 정상 전이가 이 funnel 을 지나므로 큐 상태 푸시의 주 발행 지점이다.
    publishQueueJobEvent('queue.job.status', latest, { previousStatus: current.status })
    return latest
  }

  /** Claim the next queued job and move it to dispatching atomically. */
  static claimNextDispatchableJob(params?: {
    serviceType?: ServiceType
    assignedServerId?: number | null
  }) {
    const db = getUserSettingsDb()
    const claimTransaction = db.transaction((serviceType?: ServiceType, assignedServerId?: number | null) => {
      const whereClauses = ["status = 'queued'", 'cancel_requested = 0']
      const values: Array<string | number> = []

      if (serviceType) {
        whereClauses.push('service_type = ?')
        values.push(serviceType)
      }

      if (serviceType === 'comfyui') {
        if (assignedServerId !== undefined && assignedServerId !== null) {
          whereClauses.push('(requested_server_id IS NULL OR requested_server_id = ?)')
          values.push(assignedServerId)
        } else {
          whereClauses.push('requested_server_id IS NULL')
          whereClauses.push('requested_server_tag IS NULL')
        }
      }

      // PAYLOAD-1: 후보 선택은 라우팅 컬럼만 있으면 된다. 전체 페이로드는 아래 claim 성공
      // 직후 단 한 번만 하이드레이트한다(디스패치 실행이 실제로 그걸 쓰는 유일한 지점).
      const record = db.prepare(`
        SELECT id, requested_server_id FROM generation_queue_jobs
        WHERE ${whereClauses.join(' AND ')}
        ORDER BY priority ASC, queued_at ASC, id ASC
        LIMIT 1
      `).get(...values) as Pick<GenerationQueueJobRecord, 'id' | 'requested_server_id'> | undefined

      if (!record) {
        return null
      }

      const resolvedAssignedServerId = serviceType === 'comfyui'
        ? assignedServerId ?? record.requested_server_id ?? null
        : null

      const info = db.prepare(`
        UPDATE generation_queue_jobs
        SET status = 'dispatching',
            assigned_server_id = ?,
            updated_date = CURRENT_TIMESTAMP
        WHERE id = ?
          AND status = 'queued'
          AND cancel_requested = 0
      `).run(resolvedAssignedServerId, record.id)

      if (info.changes === 0) {
        return null
      }

      return db.prepare('SELECT * FROM generation_queue_jobs WHERE id = ?').get(record.id) as GenerationQueueJobRecord | undefined ?? null
    })

    const claimed = claimTransaction(params?.serviceType, params?.assignedServerId ?? null)
    // E2: claim 은 transitionJob 을 우회하는 raw UPDATE 라 여기서 직접 발행한다.
    publishQueueJobEvent('queue.job.status', claimed, { previousStatus: 'queued' })
    return claimed
  }

  /** Claim one specific queued job for dispatch if it is still available. */
  static claimQueuedJobForDispatch(id: number, assignedServerId: number | null) {
    const db = getUserSettingsDb()
    const info = db.prepare(`
      UPDATE generation_queue_jobs
      SET status = 'dispatching',
          assigned_server_id = ?,
          updated_date = CURRENT_TIMESTAMP
      WHERE id = ?
        AND status = 'queued'
        AND cancel_requested = 0
    `).run(assignedServerId, id)

    if (info.changes === 0) {
      return null
    }

    // 디스패치 실행이 페이로드를 쓰므로 claim 성공 시점의 이 조회가 잡 1건의 유일한 하이드레이션이다.
    const claimed = GenerationQueueModel.findById(id)
    // E3: 두 번째 claim 경로도 같은 raw UPDATE 라 같은 이벤트를 발행한다.
    publishQueueJobEvent('queue.job.status', claimed, { previousStatus: 'queued' })
    return claimed
  }

  /** Create a new queued retry job from one finished failed/cancelled job. */
  static retryJob(id: number, options?: { force?: boolean; roleLimitWorkflow?: EnqueueGenerationJobsOptions['roleLimitWorkflow']; preserveGraphOrigin?: boolean }) {
    // 재시도는 원본 페이로드를 그대로 복제해야 하므로 여기서는 전체 하이드레이션이 필수다.
    const existing = GenerationQueueModel.findById(id)
    if (!existing) {
      throw new Error(`Queue job ${id} not found`)
    }

    if (existing.status !== 'failed' && existing.status !== 'cancelled') {
      throw new Error('Only failed or cancelled queue jobs can be retried safely')
    }

    if (existing.service_type === 'comfyui' && existing.workflow_id) {
      const workflow = WorkflowModel.findByIdIncludingDeleted(existing.workflow_id)
      if (!workflow || workflow.deleted_at) {
        throw new Error(`삭제된 워크플로우(사용 불가): ${existing.workflow_name ?? `ID ${existing.workflow_id}`}`)
      }
    }

    const requestPayload = parseStoredRequestPayload(existing)
    if (requestPayload.pruned === true) {
      throw new Error(`Queue job ${id} request payload was pruned by retention cleanup, so it can no longer be retried`)
    }
    if (existing.service_type === 'comfyui' && existing.workflow_id && requestPayload[MCP_QUEUE_IMAGE_GRANT_KEY] !== undefined) {
      const promptData = requestPayload.prompt_data
      if (!promptData || typeof promptData !== 'object' || Array.isArray(promptData)) {
        throw new Error('Invalid MCP queue image authorization')
      }
      requireMcpQueueImageGrant(requestPayload[MCP_QUEUE_IMAGE_GRANT_KEY], existing.workflow_id, promptData as Record<string, unknown>, existing.requested_by_account_id ?? null)
    }

    // CC-3: NovelAI 는 접수 시점에 Anlas 가 빠지므로 모호한 실패의 자동 재시도는 이중 과금이 된다.
    // `orphan_suspected` 로 끝난 NovelAI 취소는 reconciler 가 곧 `orphan_unresolved` 로 판정하므로 같이 막는다.
    const isAmbiguousPaidSubmit = existing.failure_code === NAI_SUBMIT_AMBIGUOUS_FAILURE_CODE
      || existing.failure_code === IMAGE_API_SUBMIT_AMBIGUOUS_FAILURE_CODE
      || ((existing.service_type === 'novelai' || existing.service_type === 'image_api')
        && (existing.provider_submit_state === 'orphan_unresolved' || existing.provider_submit_state === 'orphan_suspected'))
    if (isAmbiguousPaidSubmit && options?.force !== true) {
      throw new Error(`Queue job ${id} may already have been billed (${existing.service_type === 'novelai' ? 'NovelAI Anlas' : 'image API'}), so it cannot be retried without an explicit force flag`)
    }

    const retrySummary = existing.request_summary
      ? `${existing.request_summary} (retry)`
      : `Retry of queue job ${existing.id}`
    const graphOrigin = options?.preserveGraphOrigin === true && GenerationQueueModel.isGraphOrigin(existing.id)
    // A RefMod entry build stays linked on retry: the stored link is handed back through the server-only option.
    const { [REFMOD_ENTRY_RUN_KEY]: _storedRefModLink, ...retryPayload } = requestPayload
    const refmodEntryLink = existing.service_type === 'comfyui' ? readRefModEntryRunLink(requestPayload) : undefined

    const [retryJobId] = enqueueGenerationJobs({
      service_type: existing.service_type,
      priority: existing.priority,
      requested_by_account_id: existing.requested_by_account_id ?? null,
      requested_by_account_type: existing.requested_by_account_type ?? null,
      workflow_id: existing.workflow_id ?? null,
      workflow_name: existing.workflow_name ?? null,
      requested_group_id: existing.requested_group_id ?? null,
      requested_server_id: existing.requested_server_id ?? null,
      requested_server_tag: existing.requested_server_tag ?? null,
      request_payload: retryPayload,
      request_summary: retrySummary,
      attempt_number: (existing.attempt_number ?? 1) + 1,
    }, {
      roleLimitWorkflow: graphOrigin ? null : options?.roleLimitWorkflow,
      refmodEntryLink,
      withinTransaction: ({ jobIds }) => {
        const copyChatLink = getUserSettingsDb().prepare(`INSERT INTO chat_generation_links (job_id, thread_id, reply_id, message_id, reaction_target)
          SELECT ?, thread_id, reply_id, message_id, reaction_target FROM chat_generation_links WHERE job_id = ?`)
        for (const jobId of jobIds) {
          if (graphOrigin) GenerationQueueModel.markGraphOrigin(jobId)
          copyChatLink.run(jobId, existing.id)
        }
      },
    }).jobIds

    // E5: 재시도는 신규 잡 생성이다 (enqueueGenerationJobs 가 created 이벤트를 낸다).
    return GenerationQueueModel.findListRecordById(retryJobId)
  }

  /**
   * Recover interrupted jobs after backend restart without silently re-running them.
   *
   * Phase 1(동기 분류, DB만 만짐): 상류에 아무 것도 없음이 증명된 잡만 확정한다.
   * 상류 작업이 남아 있을 수 있는 잡(`provider_submit_state != 'none'`)은 **확정하지 않고**
   * `orphan_suspected` 로만 마킹해 Phase 2 reconciler 가 이어받게 한다.
   *
   * 여기서는 런타임 이벤트를 발행하지 않는다. 이 일괄 전이는 프로세스 기동 시점에만 일어나고,
   * 그 시점의 클라이언트는 끊긴 스트림을 재연결하며 `hello` 후 전체 무효화를 수행하기 때문이다.
   * 수백 건을 개별 프레임으로 흘리는 것보다 재연결 무효화 한 번이 싸고 정확하다.
   */
  static recoverInterruptedJobs() {
    const db = getUserSettingsDb()
    const nowIso = new Date().toISOString()
    const orphanDeadlineHours = `-${ORPHAN_RECOVERY_DEADLINE_HOURS} hours`

    const recoveryTransaction = db.transaction(() => {
      const cancelledBeforeDispatchJobIds = db.prepare(`
        SELECT id
        FROM generation_queue_jobs
        WHERE status = 'queued'
          AND cancel_requested = 1
      `).all().map((row) => (row as { id: number }).id)
      // 상류 흔적이 없는(=제출 전에 죽은) 잡만 실패 확정 대상이다.
      const interruptedDispatchingJobIds = db.prepare(`
        SELECT id
        FROM generation_queue_jobs
        WHERE status = 'dispatching'
          AND provider_submit_state = 'none'
      `).all().map((row) => (row as { id: number }).id)
      const interruptedRunningJobIds = db.prepare(`
        SELECT id
        FROM generation_queue_jobs
        WHERE status = 'running'
          AND provider_submit_state = 'none'
      `).all().map((row) => (row as { id: number }).id)
      // 24시간이 지나도록 회수되지 않은 제출은 가망이 없다고 보고 함께 실패 확정한다.
      // 시각 컬럼은 ISO('T'·'Z') 문자열인데 datetime('now') 는 'YYYY-MM-DD HH:MM:SS' 라 그대로 비교하면
      // 같은 날짜에서 'T' > ' ' 로 늦게 판정된다. datetime() 으로 정규화해 어느 저장 형식이든 맞게 비교한다.
      const expiredOrphanJobIds = db.prepare(`
        SELECT id
        FROM generation_queue_jobs
        WHERE status IN ('dispatching', 'running')
          AND provider_submit_state != 'none'
          AND datetime(COALESCE(provider_submit_started_at, started_at, queued_at)) < datetime('now', ?)
      `).all(orphanDeadlineHours).map((row) => (row as { id: number }).id)

      const cancelledBeforeDispatch = db.prepare(`
        UPDATE generation_queue_jobs
        SET status = 'cancelled',
            completed_at = COALESCE(completed_at, ?),
            updated_date = CURRENT_TIMESTAMP
        WHERE status = 'queued'
          AND cancel_requested = 1
      `).run(nowIso).changes

      const failedDispatching = db.prepare(`
        UPDATE generation_queue_jobs
        SET status = 'failed',
            failure_code = COALESCE(failure_code, 'process_restarted'),
            failure_message = COALESCE(failure_message, 'Backend restarted while this queue job was dispatching. Retry is required.'),
            completed_at = COALESCE(completed_at, ?),
            updated_date = CURRENT_TIMESTAMP
        WHERE status = 'dispatching'
          AND provider_submit_state = 'none'
      `).run(nowIso).changes

      const failedRunning = db.prepare(`
        UPDATE generation_queue_jobs
        SET status = 'failed',
            failure_code = COALESCE(failure_code, 'process_restarted'),
            failure_message = COALESCE(failure_message, 'Backend restarted while this queue job was running. Retry is required.'),
            completed_at = COALESCE(completed_at, ?),
            updated_date = CURRENT_TIMESTAMP
        WHERE status = 'running'
          AND provider_submit_state = 'none'
      `).run(nowIso).changes

      const failedExpiredOrphans = db.prepare(`
        UPDATE generation_queue_jobs
        SET status = 'failed',
            failure_code = COALESCE(failure_code, 'process_restarted_orphan'),
            failure_message = COALESCE(failure_message, 'Backend restarted while upstream work may have been running, and it could not be recovered in time.'),
            provider_submit_state = 'orphan_unresolved',
            completed_at = COALESCE(completed_at, ?),
            updated_date = CURRENT_TIMESTAMP
        WHERE status IN ('dispatching', 'running')
          AND provider_submit_state != 'none'
          AND datetime(COALESCE(provider_submit_started_at, started_at, queued_at)) < datetime('now', ?)
      `).run(nowIso, orphanDeadlineHours).changes

      // 아직 회수 가능성이 있는 잡은 status 를 유지한 채 취소 요청 + orphan 후보로만 마킹한다.
      const orphanSuspected = db.prepare(`
        UPDATE generation_queue_jobs
        SET cancel_requested = 1,
            cancel_requested_at = COALESCE(cancel_requested_at, ?),
            cancel_origin = COALESCE(cancel_origin, 'reconcile'),
            provider_submit_state = 'orphan_suspected',
            updated_date = CURRENT_TIMESTAMP
        WHERE status IN ('dispatching', 'running')
          AND provider_submit_state IN ('in_flight', 'accepted', 'orphan_suspected', 'cancel_sent')
      `).run(nowIso).changes

      // 아직 확정하지 않은 잡의 history 를 미리 error 로 만들지 않는다.
      const cancelledHistoryRecords = HistoryCommandService.recordErrorByQueueJobIds(
        cancelledBeforeDispatchJobIds,
        'Cancelled before dispatch.',
      )
      const failedDispatchingHistoryRecords = HistoryCommandService.recordErrorByQueueJobIds(
        interruptedDispatchingJobIds,
        'Backend restarted while this queue job was dispatching. Retry is required.',
      )
      const failedRunningHistoryRecords = HistoryCommandService.recordErrorByQueueJobIds(
        interruptedRunningJobIds,
        'Backend restarted while this queue job was running. Retry is required.',
      )
      const expiredOrphanHistoryRecords = HistoryCommandService.recordErrorByQueueJobIds(
        expiredOrphanJobIds,
        'Backend restarted while upstream work may have been running, and it could not be recovered in time.',
      )

      return {
        cancelledBeforeDispatch,
        failedDispatching,
        failedRunning,
        failedExpiredOrphans,
        orphanSuspected,
        failedHistoryRecords: cancelledHistoryRecords
          + failedDispatchingHistoryRecords
          + failedRunningHistoryRecords
          + expiredOrphanHistoryRecords,
      }
    })

    return recoveryTransaction()
  }

  private static dispatchTick() {
    try {
      this.finalizeAbandonedCancellations()
    } catch (error) {
      console.error('❌ Failed to finalize abandoned queue cancellations:', error)
    }

    this.tryStartNovelAiWorker()
    this.tryStartCodexWorker()
    this.tryStartThrottledServiceWorkers('image_api', 'image_api', 'Image API')
    // ComfyUI dispatch probes servers over HTTP; it runs in its own lane so a slow probe never holds back
    // NovelAI/Codex starts on the next tick.
    this.requestComfyDispatch()
  }

  private static requestComfyDispatch() {
    const signal = this.lifecycle?.signal
    if (!signal) return
    if (this.comfyDispatch) {
      this.comfyDispatchPending = true
      return
    }

    this.comfyDispatch = this.tryStartComfyWorkers(signal)
      .catch((error) => {
        console.error('❌ ComfyUI queue dispatch failed:', error)
      })
      .finally(() => {
        this.comfyDispatch = null
        if (this.comfyDispatchPending) {
          this.comfyDispatchPending = false
          this.requestComfyDispatch()
        }
      })
  }

  /** Forecast the next service-level throttle start slots without mutating dispatcher state. */
  static getThrottledServiceStartDelaySeconds(serviceType: ThrottledServiceType, count: number, now = Date.now()) {
    return this.serviceThrottle.getStartDelaySeconds(serviceType, count, now)
  }

  private static getActiveWorkerCountForPrefix(workerKeyPrefix: string) {
    let count = 0
    for (const workerKey of this.activeWorkerKeys) {
      if (workerKey.startsWith(`${workerKeyPrefix}:`)) {
        count += 1
      }
    }
    return count
  }

  private static tryStartThrottledServiceWorkers(serviceType: ThrottledServiceType, workerKeyPrefix: string, label: string) {
    const maxConcurrentJobs = this.serviceThrottle.getMaxConcurrentJobs(serviceType)
    const activeWorkers = this.getActiveWorkerCountForPrefix(workerKeyPrefix)
    const availableSlots = Math.max(0, maxConcurrentJobs - activeWorkers)

    for (let slotIndex = 0; slotIndex < availableSlots; slotIndex += 1) {
      if (!this.serviceThrottle.isStartDue(serviceType)) {
        this.scheduleThrottleWake(serviceType, this.serviceThrottle.getNextStartAt(serviceType))
        return
      }

      const job = this.claimNextDispatchableJob({ serviceType })
      if (!job) {
        return
      }

      this.serviceThrottle.noteStart(serviceType)
      const workerKey = `${workerKeyPrefix}:${job.id}`
      this.activeWorkerKeys.add(workerKey)
      void this.runClaimedJob(job)
        .catch((error) => {
          console.error(`❌ ${label} queue worker failed for job ${job.id}:`, error)
        })
        .finally(() => {
          this.activeWorkerKeys.delete(workerKey)
          this.requestDispatch()
        })
    }
  }

  /** One timer per service wakes the dispatcher exactly when the next throttled start is due. */
  private static scheduleThrottleWake(serviceType: ThrottledServiceType, at: number) {
    const existing = this.throttleWakeTimers.get(serviceType)
    if (existing?.at === at) {
      return
    }
    if (existing) {
      clearTimeout(existing.handle)
    }
    const handle = setTimeout(() => {
      this.throttleWakeTimers.delete(serviceType)
      this.requestDispatch()
    }, Math.max(0, at - Date.now()))
    handle.unref?.()
    this.throttleWakeTimers.set(serviceType, { handle, at })
  }

  private static tryStartNovelAiWorker() {
    this.tryStartThrottledServiceWorkers('novelai', NAI_WORKER_KEY, 'NovelAI')
  }

  private static tryStartCodexWorker() {
    this.tryStartThrottledServiceWorkers('codex', CODEX_WORKER_KEY, 'Codex')
  }

  private static getActiveComfyWorkerCount(serverId: number) {
    return this.getActiveWorkerCountForPrefix(`comfyui:${serverId}`)
  }

  private static async tryStartComfyWorkers(signal: AbortSignal): Promise<void> {
    // No queued ComfyUI work: nothing to probe servers for.
    if (!GenerationQueueModel.hasQueuedComfyJob()) {
      return
    }

    const activeServers = ComfyUIServerModel.findActiveServers()

    if (activeServers.length === 0) {
      return
    }

    const serversWithLocalCapacity = activeServers.filter((server) => this.getActiveComfyWorkerCount(server.id) < getGenerationQueueServerCapacity(server))
    if (serversWithLocalCapacity.length === 0) {
      return
    }

    const routingContext = createGenerationQueueRoutingContext(activeServers)
    const now = Date.now()
    const probeableServers = serversWithLocalCapacity.filter((server) => server.backend_type !== 'modal'
      && (this.comfyUnreachableUntilByServerId.get(server.id) ?? 0) <= now)
    const runtimeStatuses = await getComfyUIServerRuntimeStatuses(probeableServers, signal)
    if (signal.aborted) return
    const statusByServerId = new Map(runtimeStatuses.map((status) => [status.server_id, status]))
    const dispatchableServers: Array<{ server: ComfyUIServerRecord; availableSlots: number }> = []

    for (const server of serversWithLocalCapacity) {
      const runtimeStatus = server.backend_type === 'modal'
        ? { is_connected: true, running_count: 0, pending_count: 0 }
        : statusByServerId.get(server.id)
      if (!runtimeStatus?.is_connected) {
        // A server skipped for backoff has no status this tick; only a failed probe restarts the backoff.
        if (runtimeStatus) this.comfyUnreachableUntilByServerId.set(server.id, now + COMFY_UNREACHABLE_BACKOFF_MS)
        if (this.comfyDispatchSkipStateByServerId.get(server.id) !== 'unreachable') {
          this.comfyDispatchSkipStateByServerId.set(server.id, 'unreachable')
          console.log(`⏭️ Skipping ComfyUI server ${server.name} (${server.id}), unreachable`)
        }
        continue
      }

      const capacity = getGenerationQueueServerCapacity(server)
      const localRunning = this.getActiveComfyWorkerCount(server.id)
      const upstreamOccupied = server.backend_type === 'modal'
        ? 0
        : Math.max(0, runtimeStatus.running_count ?? 0) + Math.max(0, runtimeStatus.pending_count ?? 0)
      const occupiedSlots = Math.max(localRunning, upstreamOccupied)
      const availableSlots = Math.max(0, capacity - occupiedSlots)
      if (availableSlots === 0) {
        if (this.comfyDispatchSkipStateByServerId.get(server.id) !== 'busy') {
          this.comfyDispatchSkipStateByServerId.set(server.id, 'busy')
          console.log(
            `⏭️ Skipping ComfyUI server ${server.name} (${server.id}), capacity full (local=${localRunning}, running=${runtimeStatus.running_count ?? 0}, pending=${runtimeStatus.pending_count ?? 0}, capacity=${capacity})`,
          )
        }
        continue
      }

      this.comfyDispatchSkipStateByServerId.delete(server.id)
      this.comfyUnreachableUntilByServerId.delete(server.id)
      dispatchableServers.push({ server, availableSlots })
    }

    if (dispatchableServers.length === 0) {
      return
    }

    // Validate the oldest global window so jobs whose target disappeared still fail
    // promptly, while server-scoped reads keep one blocked lane from hiding another.
    const validationJobs = GenerationQueueModel.findQueuedComfyDispatchCandidates(COMFY_DISPATCH_CANDIDATE_BATCH_LIMIT)
    const failedJobIds = new Set<number>()
    for (const job of validationJobs) {
      if (getGenerationQueueEligibleServerIds(job, routingContext).length > 0) {
        continue
      }

      await this.failJobIfActive(job.id, new Error(`No active linked ComfyUI server matches this job target for workflow ${job.workflow_id ?? 'unknown'}`))
      if (signal.aborted) return
      failedJobIds.add(job.id)
    }

    const queuedJobsById = new Map<number, GenerationQueueDispatchCandidateRecord>()
    for (const { server, availableSlots } of dispatchableServers) {
      const candidateLimit = Math.min(
        COMFY_DISPATCH_CANDIDATE_BATCH_LIMIT,
        Math.max(COMFY_DISPATCH_CANDIDATE_OVERFETCH_PER_SLOT, availableSlots * COMFY_DISPATCH_CANDIDATE_OVERFETCH_PER_SLOT),
      )
      const serverCandidates = GenerationQueueModel.findQueuedComfyDispatchCandidatesForServer({
        serverId: server.id,
        routingTags: server.routing_tags ?? [],
        includeAuto: server.backend_type !== 'modal',
        limit: candidateLimit,
      })
      for (const job of serverCandidates) {
        if (!failedJobIds.has(job.id)) {
          queuedJobsById.set(job.id, job)
        }
      }
    }

    const queuedJobs = [...queuedJobsById.values()].sort((left, right) => {
      if (left.priority !== right.priority) {
        return left.priority - right.priority
      }
      const queuedAtOrder = left.queued_at.localeCompare(right.queued_at)
      return queuedAtOrder !== 0 ? queuedAtOrder : left.id - right.id
    })
    if (queuedJobs.length === 0) {
      return
    }

    const compatibleServerIdsByJobId = new Map<number, Set<number>>()
    for (const job of queuedJobs) {
      compatibleServerIdsByJobId.set(job.id, new Set(getGenerationQueueEligibleServerIds(job, routingContext)))
    }

    for (const job of queuedJobs) {
      const compatibleServerIds = compatibleServerIdsByJobId.get(job.id)
      if (compatibleServerIds && compatibleServerIds.size > 0) {
        continue
      }

      await this.failJobIfActive(job.id, new Error(`No active linked ComfyUI server matches this job target for workflow ${job.workflow_id ?? 'unknown'}`))
      if (signal.aborted) return
      failedJobIds.add(job.id)
    }

    const runnableQueuedJobs = queuedJobs.filter((job) => !failedJobIds.has(job.id))
    if (runnableQueuedJobs.length === 0) {
      return
    }

    const runnableJobsByServerId = new Map<number, GenerationQueueDispatchCandidateRecord[]>()
    for (const job of runnableQueuedJobs) {
      for (const serverId of compatibleServerIdsByJobId.get(job.id) ?? []) {
        const jobsForServer = runnableJobsByServerId.get(serverId)
        if (jobsForServer) {
          jobsForServer.push(job)
        } else {
          runnableJobsByServerId.set(serverId, [job])
        }
      }
    }

    const reservedJobIds = new Set<number>()
    const nextRunnableJobIndexByServerId = new Map<number, number>()
    const takeNextRunnableJobForServer = (serverId: number) => {
      const jobsForServer = runnableJobsByServerId.get(serverId)
      if (!jobsForServer) {
        return null
      }

      let index = nextRunnableJobIndexByServerId.get(serverId) ?? 0
      while (index < jobsForServer.length) {
        const job = jobsForServer[index]
        index += 1
        if (!reservedJobIds.has(job.id)) {
          nextRunnableJobIndexByServerId.set(serverId, index)
          return job
        }
      }

      nextRunnableJobIndexByServerId.set(serverId, index)
      return null
    }

    for (const { server, availableSlots } of dispatchableServers) {
      for (let slotIndex = 0; slotIndex < availableSlots; slotIndex += 1) {
        const candidateJob = takeNextRunnableJobForServer(server.id)
        if (!candidateJob) {
          break
        }

        const job = this.claimQueuedJobForDispatch(candidateJob.id, server.id)
        if (!job) {
          reservedJobIds.add(candidateJob.id)
          continue
        }

        reservedJobIds.add(job.id)
        const workerKey = `comfyui:${server.id}:${job.id}`
        this.activeWorkerKeys.add(workerKey)
        // Modal servers report no upstream occupancy, so their slot is the only cap: never released early.
        const releaseServerSlotEarly = server.backend_type === 'modal' ? undefined : () => {
          if (this.postProcessingJobIds.size >= COMFY_EARLY_RELEASE_POSTPROCESS_LIMIT || !this.activeWorkerKeys.has(workerKey)) {
            return
          }
          this.postProcessingJobIds.add(job.id)
          this.activeWorkerKeys.delete(workerKey)
          this.requestDispatch()
        }
        void this.runClaimedJob(job, server, releaseServerSlotEarly)
          .catch((error) => {
            console.error(`❌ ComfyUI queue worker failed for job ${job.id} on server ${server.id}:`, error)
          })
          .finally(() => {
            // Idempotent with the early release: both sets only drop this job's own entries.
            this.postProcessingJobIds.delete(job.id)
            this.activeWorkerKeys.delete(workerKey)
            this.requestDispatch()
          })
      }
    }
  }

  private static async runClaimedJob(job: GenerationQueueJobRecord, assignedServer?: ComfyUIServerRecord | null, releaseServerSlotEarly?: () => void) {
    // 이 워커가 잡의 취소 시그널 소유자다. 스테일 스위퍼도 이 소유권으로 확정 주체를 가른다.
    // 서버 슬롯을 일찍 돌려줘도 등록은 잡 전체를 감싸므로, 후처리 중인 잡이 버려진 취소로 오판되지 않는다.
    const controller = queueCancellationRegistry.register(job.id)

    try {
      await executeGenerationQueueJob(job, assignedServer ?? null, {
        transitionJob: (id, nextStatus, options) => this.transitionJob(id, nextStatus, options),
        attemptUpstreamCancellation: (jobId, options) => this.attemptUpstreamCancellation(jobId, options),
        signal: controller.signal,
        // A cancel already in flight keeps the slot: its upstream cancel must not land on the next job.
        onUpstreamComplete: releaseServerSlotEarly && (() => {
          if (!controller.signal.aborted) releaseServerSlotEarly()
        }),
      })
    } catch (error) {
      if (isGenerationQueueCancellationError(error) || GenerationQueueModel.readCancelState(job.id)?.cancelRequested === true) {
        await this.cancelJobIfActive(job.id)
        return
      }

      await this.failJobIfActive(job.id, error)
      throw error
    } finally {
      queueCancellationRegistry.release(job.id)
    }
  }

  private static async cancelJobIfActive(jobId: number) {
    const latest = GenerationQueueModel.findListRecordById(jobId)
    if (!latest) {
      return
    }

    if (latest.status === 'failed' || latest.status === 'completed' || latest.status === 'cancelled') {
      return
    }

    try {
      this.transitionJob(jobId, 'cancelled', {
        expectedCurrentStatuses: [latest.status],
      })
    } catch (transitionError) {
      console.warn(`⚠️ Failed to mark queue job ${jobId} as cancelled:`, transitionError)
    }
  }

  private static async failJobIfActive(jobId: number, error: unknown) {
    const latest = GenerationQueueModel.findListRecordById(jobId)
    if (!latest) {
      return
    }

    if (latest.status === 'failed' || latest.status === 'completed' || latest.status === 'cancelled') {
      return
    }

    try {
      this.transitionJob(jobId, 'failed', {
        expectedCurrentStatuses: [latest.status],
        // 실행기가 특정한 실패 코드(예: nai_submit_ambiguous)를 붙였으면 그대로 보존한다.
        failureCode: resolveQueueFailureCode(error) ?? 'execution_failed',
        failureMessage: resolveQueueFailureMessage(error) ?? resolveFailureMessage(error),
        failureStage: resolveQueueFailureStage(error) ?? resolveSubmitFailureStage(latest.provider_submit_state, latest.service_type),
      })
    } catch (transitionError) {
      console.warn(`⚠️ Failed to mark queue job ${jobId} as failed:`, transitionError)
      return
    }

    // Audio-tab orders keep their record on the order, never in the image history.
    if (latest.service_type === 'comfyui' && latest.workflow_id && WorkflowModel.findByIdIncludingDeleted(latest.workflow_id)?.kind === 'audio'
      && (await import('./audio/audioOrders')).findAudioOrderJobByQueueJob(jobId)) {
      return
    }
    try {
      HistoryCommandService.recordFailedQueueJobWithoutHistory(latest, resolveQueueFailureMessage(error) ?? resolveFailureMessage(error))
    } catch (historyError) {
      console.warn(`⚠️ Failed to record history for failed queue job ${jobId}:`, historyError)
    }
  }
}

import { subscribeToRuntimeEvents } from '../runtime-events/runtimeEventBus'
import { publishRuntimeJobHintEvent } from '../runtime-events/runtimeEventPublishers'
import { SystemMaintenanceLockService } from '../systemMaintenanceLockService'
import type { RuntimeJobHintPayload } from '../../types/runtimeEvents'
import {
  isRuntimeJobTerminalStatus,
  RUNTIME_JOB_FAILURE_CODES,
  type RuntimeJobKind,
  type RuntimeJobProgressPatch,
  type RuntimeJobRecord,
} from '../../types/runtimeJob'
import { RuntimeJobConflictError, RuntimeJobStore } from './runtimeJobStore'

/**
 * 잡 실행 계층.
 *
 * 라우트는 `start()` 한 번으로 202 + jobId 를 즉시 돌려주고, 실행은 이 러너가 소유한다.
 * 진행률/취소/복구는 전부 `runtime_jobs` 테이블을 정본으로 삼는다.
 */

/** 진행률 쓰기 스로틀. WAL 부담을 초당 최대 2회로 묶는다. */
const PROGRESS_THROTTLE_MS = 500
/** 취소 플래그 교차 프로세스 조회 캐시 TTL. */
const CANCEL_CHECK_TTL_MS = 500
/** 핸들러가 오래 조용해도 스위퍼가 오탐하지 않도록 찍는 별도 하트비트 주기. */
const HEARTBEAT_INTERVAL_MS = 30_000
/** 스테일 스위프 / 만료 정리 주기. */
const MAINTENANCE_INTERVAL_MS = 60_000
const CANCEL_MESSAGE = '사용자 요청으로 작업이 중단되었습니다.'

/** 핸들러가 취소 체크포인트에서 빠져나올 때 던지는 오류. */
export class RuntimeJobCancelledError extends Error {
  constructor(jobId: string) {
    super(`Runtime job ${jobId} was cancelled`)
    this.name = 'RuntimeJobCancelledError'
  }
}

export interface RuntimeJobContext<TParams = Record<string, unknown>> {
  readonly jobId: string
  readonly params: TParams
  /** 표준 AbortSignal. 그래프 실행/큐 취소 레지스트리와 그대로 합성된다. */
  readonly signal: AbortSignal
  readonly abortReason: 'user_cancel' | 'shutdown' | null
  /** 진행률 보고. 쓰기 스로틀 내장. */
  report(patch: RuntimeJobProgressPatch): void
  /** 진행률을 스로틀 무시하고 즉시 기록한다. 단계 전환처럼 놓치면 안 되는 지점에서 쓴다. */
  flush(patch?: RuntimeJobProgressPatch): void
  recordError(target: string, error: unknown): void
  recordWarning(warning: string): void
  /** 취소 요청 시 RuntimeJobCancelledError 를 던진다. 항목 루프 선두/배치 경계에서 호출한다. */
  throwIfCancelled(): void
  isCancelRequested(): boolean
  /** 이벤트 루프 양보. 동기 루프가 HTTP 응답을 굶기지 않게 한다. */
  yield(): Promise<void>
}

export interface RuntimeJobHandlerOptions<TParams, TResult> {
  kind: RuntimeJobKind
  /** 같은 키의 live 잡이 있으면 충돌. 기본값은 kind, 동시 실행 수를 지정하면 null. */
  singletonKey?: (params: TParams) => string | null
  /** 같은 레인의 대기 작업은 등록 순으로 실행한다. 기본 레인은 kind. */
  lane?: string | ((params: TParams) => string)
  maxConcurrent?: number
  bypassesMaintenanceLock?: boolean
  handler: (ctx: RuntimeJobContext<TParams>) => Promise<TResult>
}

type RegisteredHandler = RuntimeJobHandlerOptions<any, unknown>

interface QueuedJob {
  job: RuntimeJobRecord
  registered: RegisteredHandler
  params: unknown
  resolve: (execution?: Promise<void>) => void
}

interface JobLane {
  name: string
  running: number
  queue: Map<string, QueuedJob>
}

interface RunningJob {
  controller: AbortController
  abortReason: RuntimeJobContext['abortReason']
}

const lanes = new Map<string, JobLane>()
const localJobs = new Map<string, JobLane | RunningJob>()
const activeJobs = new Set<Promise<void>>()
const registry = new Map<RuntimeJobKind, RegisteredHandler>()

let waitingForUnlock = false
let maintenanceHandle: ReturnType<typeof setInterval> | null = null
let isBootstrapped = false
/** Set by shutdown(): the database may already be closed, and the next start's recovery closes what is left open. */
let isShutDown = false

export class RuntimeJobRunnerStoppedError extends Error {
  readonly statusCode = 503
  constructor() { super('작업 서비스가 종료 중이야. 다시 시작된 뒤 시도해줘.') }
}

/** 잡 상태 전이를 SSE 채널에 얹는 경량 힌트. 진행률 수치는 절대 싣지 않는다. */
function emitJobHint(job: RuntimeJobRecord | null): void {
  if (!job) {
    return
  }

  publishRuntimeJobHintEvent({
    job_id: job.jobId,
    kind: job.kind,
    status: job.status,
    updated_at: job.updatedAt,
  })
}

/** Build the per-job execution context handed to one handler. */
function createJobContext<TParams>(jobId: string, params: TParams, running: RunningJob): RuntimeJobContext<TParams> {
  const { controller } = running
  let lastProgressWriteAt = 0
  let pendingPatch: RuntimeJobProgressPatch | null = null
  let lastCancelCheckAt = 0
  let cachedCancelRequested = false

  const writePending = () => {
    if (!pendingPatch) {
      return
    }

    const patch = pendingPatch
    pendingPatch = null
    lastProgressWriteAt = Date.now()
    RuntimeJobStore.patchProgress(jobId, patch)
  }

  const isCancelRequested = () => {
    if (controller.signal.aborted) {
      return true
    }

    const now = Date.now()
    if (now - lastCancelCheckAt < CANCEL_CHECK_TTL_MS) {
      return cachedCancelRequested
    }

    lastCancelCheckAt = now
    cachedCancelRequested = RuntimeJobStore.isCancelRequested(jobId)
    return cachedCancelRequested
  }

  return {
    jobId,
    params,
    signal: controller.signal,
    get abortReason() { return running.abortReason },
    report(patch) {
      pendingPatch = { ...(pendingPatch ?? {}), ...patch }
      if (Date.now() - lastProgressWriteAt >= PROGRESS_THROTTLE_MS) {
        writePending()
      }
    },
    flush(patch) {
      if (patch) {
        pendingPatch = { ...(pendingPatch ?? {}), ...patch }
      }
      writePending()
    },
    recordError(target, error) {
      RuntimeJobStore.appendError(jobId, target, error instanceof Error ? error.message : String(error))
    },
    recordWarning(warning) {
      RuntimeJobStore.appendWarning(jobId, warning)
    },
    throwIfCancelled() {
      if (isCancelRequested()) {
        throw new RuntimeJobCancelledError(jobId)
      }
    },
    isCancelRequested,
    async yield() {
      await new Promise<void>((resolve) => setImmediate(resolve))
    },
  }
}

function laneName(registered: RegisteredHandler, params: unknown): string {
  return typeof registered.lane === 'function' ? registered.lane(params) : registered.lane ?? registered.kind
}

function enqueueJob(job: RuntimeJobRecord, registered: RegisteredHandler, params: unknown, name: string, created: boolean): Promise<void> {
  const lane = lanes.get(name) ?? { name, running: 0, queue: new Map<string, QueuedJob>() }
  lanes.set(name, lane)

  return new Promise<void>((resolve) => {
    lane.queue.set(job.jobId, { job, registered, params, resolve })
    localJobs.set(job.jobId, lane)
    if (created) emitJobHint(job)
    pumpLane(lane, created ? job.jobId : undefined)
  })
}

function pumpLane(lane: JobLane, justCreatedId?: string): void {
  if (lanes.get(lane.name) !== lane) return
  for (const [jobId, entry] of lane.queue) {
    if (lane.running >= (entry.registered.maxConcurrent ?? Infinity)) break
    if (!entry.registered.bypassesMaintenanceLock && SystemMaintenanceLockService.isExclusiveActive()) {
      // 락을 기다리는 작업은 아직 실행 중이 아니므로 종료 시 드레인을 막지 않는다.
      if (!waitingForUnlock) {
        waitingForUnlock = true
        void SystemMaintenanceLockService.waitUntilUnlocked().then(() => {
          waitingForUnlock = false
          for (const pending of lanes.values()) pumpLane(pending)
        })
      }
      break
    }

    lane.queue.delete(jobId)
    localJobs.delete(jobId)
    lane.running++
    const execution = runJob(entry, jobId !== justCreatedId)
    activeJobs.add(execution)
    const cleanup = () => {
      activeJobs.delete(execution)
      lane.running--
      pumpLane(lane)
    }
    void execution.then(cleanup, cleanup)
    entry.resolve(execution)
  }
  if (!lane.running && !lane.queue.size) lanes.delete(lane.name)
}

async function runJob({ job, registered, params }: QueuedJob, checkCancellation: boolean): Promise<void> {
  if (checkCancellation && RuntimeJobStore.isCancelRequested(job.jobId)) {
    RuntimeJobStore.markCancelled(job.jobId, CANCEL_MESSAGE)
    emitJobHint(RuntimeJobStore.get(job.jobId))
    return
  }
  if (!RuntimeJobStore.markRunning(job.jobId, 'all')) return

  const running: RunningJob = { controller: new AbortController(), abortReason: null }
  localJobs.set(job.jobId, running)

  emitJobHint(RuntimeJobStore.get(job.jobId))

  // 항목 하나가 120초를 넘겨도 스위퍼가 잡을 죽이지 않도록 별도 타이머로 하트비트를 찍는다.
  const heartbeatHandle = setInterval(() => {
    RuntimeJobStore.heartbeat(job.jobId)
  }, HEARTBEAT_INTERVAL_MS)
  heartbeatHandle.unref?.()

  const ctx = createJobContext(job.jobId, params, running)

  try {
    const result = await registered.handler(ctx)
    if (ctx.abortReason === 'shutdown') return
    ctx.flush()
    RuntimeJobStore.markCompleted(job.jobId, result ?? null)
  } catch (error) {
    if (ctx.abortReason === 'shutdown') return
    ctx.flush()
    if (error instanceof RuntimeJobCancelledError || ctx.isCancelRequested()) {
      // 부분 완료는 롤백하지 않는다. 어디까지 처리했는지는 progress 에 남는다.
      RuntimeJobStore.markCancelled(job.jobId, CANCEL_MESSAGE)
    } else {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`❌ Runtime job ${job.kind} (${job.jobId}) failed:`, error)
      RuntimeJobStore.markFailed(job.jobId, RUNTIME_JOB_FAILURE_CODES.handlerError, message)
    }
  } finally {
    clearInterval(heartbeatHandle)
    localJobs.delete(job.jobId)
    if (ctx.abortReason !== 'shutdown') emitJobHint(RuntimeJobStore.get(job.jobId))
  }
}

export class RuntimeJobRunner {
  /** Register one job kind. 중복 등록은 마지막 정의가 이긴다(핫 리로드 안전). */
  static register<TParams, TResult>(options: RuntimeJobHandlerOptions<TParams, TResult>): void {
    if (options.maxConcurrent !== undefined && (!Number.isInteger(options.maxConcurrent) || options.maxConcurrent < 1)) {
      throw new RangeError('maxConcurrent must be a positive integer')
    }
    registry.set(options.kind, options as RegisteredHandler)
  }

  static isRegistered(kind: RuntimeJobKind): boolean {
    return registry.has(kind)
  }

  /**
   * Create one job row and hand execution to the background.
   * 라우트는 이 반환값을 그대로 202 로 실어 보낸다. 충돌 시 `RuntimeJobConflictError`.
   */
  static start<TParams>(
    kind: RuntimeJobKind,
    params: TParams,
    meta?: { requestedByAccountId?: number | null; total?: number },
  ): RuntimeJobRecord {
    if (isShutDown) throw new RuntimeJobRunnerStoppedError()
    const registered = registry.get(kind)
    if (!registered) {
      throw new Error(`No runtime job handler registered for kind: ${kind}`)
    }

    const name = laneName(registered, params)
    const defaultKey = registered.maxConcurrent ? null : kind
    const singletonKey = registered.singletonKey ? registered.singletonKey(params) : defaultKey
    const job = RuntimeJobStore.create({
      kind,
      params: (params ?? {}) as Record<string, unknown>,
      total: meta?.total,
      singletonKey,
      requestedByAccountId: meta?.requestedByAccountId ?? null,
    })

    void enqueueJob(job, registered, params, name, true).catch((error) => {
      console.error(`❌ Runtime job runner crashed for ${kind}:`, error)
    })

    return job
  }

  /** Execute one already-created job row in this process and wait for it. */
  static async runExisting(jobId: string): Promise<void> {
    if (isShutDown) throw new RuntimeJobRunnerStoppedError()
    const job = RuntimeJobStore.get(jobId)
    if (!job) {
      throw new Error(`Runtime job not found: ${jobId}`)
    }

    const registered = registry.get(job.kind)
    if (!registered) {
      RuntimeJobStore.markFailed(
        jobId,
        RUNTIME_JOB_FAILURE_CODES.handlerError,
        `No runtime job handler registered for kind: ${job.kind}`,
      )
      throw new Error(`No runtime job handler registered for kind: ${job.kind}`)
    }

    if (job.status !== 'queued' || localJobs.has(jobId)) return
    const params = this.readParams(jobId)
    await enqueueJob(job, registered, params, laneName(registered, params), false)
  }

  /** Read the stored params blob for one job. 깨진 JSON 은 빈 인자로 되돌린다. */
  private static readParams(jobId: string): unknown {
    const raw = RuntimeJobStore.getParamsJson(jobId)
    if (!raw) {
      return {}
    }

    try {
      return JSON.parse(raw)
    } catch {
      return {}
    }
  }

  /**
   * Request cancellation.
   * DB 플래그를 먼저 쓰고(정확성), 이 프로세스에 컨트롤러가 있으면 즉시 abort 한다(지연 최적화).
   */
  static cancel(jobId: string): RuntimeJobRecord | null {
    let updated = RuntimeJobStore.requestCancel(jobId)
    const owner = localJobs.get(jobId)
    if (owner && 'queue' in owner) {
      RuntimeJobStore.markCancelled(jobId, CANCEL_MESSAGE)
      owner.queue.get(jobId)?.resolve()
      owner.queue.delete(jobId)
      localJobs.delete(jobId)
      updated = RuntimeJobStore.get(jobId)
      pumpLane(owner)
    } else if (owner && !owner.abortReason) {
      owner.abortReason = 'user_cancel'
      owner.controller.abort(new Error('runtime_job_cancelled'))
    }

    emitJobHint(updated)
    return updated
  }

  /** Report whether this process owns the worker for one job. */
  static ownsJob(jobId: string): boolean {
    return localJobs.has(jobId)
  }

  /** 힌트는 재조회 신호로만 쓴다. 시간 초과나 대기 취소 시에도 최신 상태를 돌려준다. */
  static async waitForTerminal(jobId: string, timeoutMs: number, signal?: AbortSignal): Promise<RuntimeJobRecord | null> {
    const job = RuntimeJobStore.get(jobId)
    if (!job || isRuntimeJobTerminalStatus(job.status) || timeoutMs <= 0 || signal?.aborted) return job

    return new Promise<RuntimeJobRecord | null>((resolve, reject) => {
      const check = (finish = false) => {
        try {
          const current = RuntimeJobStore.get(jobId)
          if (!finish && current && !isRuntimeJobTerminalStatus(current.status)) return
          resolve(current)
        } catch (error) {
          reject(error)
        }
        unsubscribe()
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
      }
      const stop = () => check(true)
      const unsubscribe = subscribeToRuntimeEvents((event) => {
        if (event.name === 'job.status' && (event.payload as RuntimeJobHintPayload | null)?.job_id === jobId) check()
      })
      const timer = setTimeout(stop, timeoutMs)
      signal?.addEventListener('abort', stop, { once: true })
      check()
    })
  }

  /**
   * Recover interrupted jobs and start the maintenance timers. 기동 시 1회.
   * 역할과 무관하게 실행해도 안전하다 — 복구가 단일 트랜잭션이기 때문이다.
   */
  static bootstrap(): { cancelled: number; failedQueued: number; failedRunning: number } {
    const recovery = RuntimeJobStore.recoverInterruptedJobs()
    isShutDown = false

    if (!isBootstrapped) {
      isBootstrapped = true
      maintenanceHandle = setInterval(() => {
        try {
          const swept = RuntimeJobStore.sweepStaleJobs()
          if (swept.length > 0) {
            console.warn(`⚠️  Runtime jobs closed after losing their worker: ${swept.length}`)
          }
          for (const jobId of swept) emitJobHint(RuntimeJobStore.get(jobId))
          RuntimeJobStore.pruneExpired()
        } catch (error) {
          console.warn('⚠️  Runtime job maintenance pass failed:', error instanceof Error ? error.message : error)
        }
      }, MAINTENANCE_INTERVAL_MS)
      maintenanceHandle.unref?.()
    }

    RuntimeJobStore.pruneExpired()
    console.log(
      `🧾 Runtime job runner ready (recovered_cancelled=${recovery.cancelled}, recovered_queued=${recovery.failedQueued}, recovered_running=${recovery.failedRunning})`,
    )
    return recovery
  }

  /**
   * Stop timers, abort in-process handlers, and record every still-running job as interrupted.
   *
   * **DB 를 닫기 전에** 호출되어야 한다. 그렇지 않으면 다음 기동의 복구 루틴이 돌 때까지
   * 잡이 running 으로 남아 클라이언트가 계속 폴링한다.
   */
  static shutdown(): number {
    if (maintenanceHandle) {
      clearInterval(maintenanceHandle)
      maintenanceHandle = null
    }
    isBootstrapped = false
    isShutDown = true

    const ownedJobIds = [...localJobs.keys()]
    for (const lane of lanes.values()) {
      for (const [jobId, entry] of lane.queue) {
        localJobs.delete(jobId)
        entry.resolve()
      }
      lane.queue.clear()
    }
    lanes.clear()
    for (const owner of localJobs.values()) {
      if ('queue' in owner || owner.abortReason) continue
      owner.abortReason = 'shutdown'
      owner.controller.abort(new Error('runtime_job_runner_shutdown'))
    }
    localJobs.clear()

    const interrupted = RuntimeJobStore.markOwnedJobsInterrupted(ownedJobIds)
    for (const jobId of ownedJobIds) emitJobHint(RuntimeJobStore.get(jobId))
    return interrupted
  }

  /** Keep the database open through cancellation cleanup and final progress writes. */
  static async shutdownAndDrain(): Promise<number> {
    const interrupted = this.shutdown()
    await Promise.allSettled(activeJobs)
    return interrupted
  }
}

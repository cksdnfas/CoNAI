import { GenerationQueueModel } from '../../models/GenerationQueue'
import type { GenerationQueueJobListRecord, GenerationQueueJobStatus } from '../../types/generationQueue'
import { GenerationQueueService } from '../generationQueueService'
import { isTerminalQueueStatus } from '../generation-queue/queueTerminalWaiters'
import { GraphAbortError } from './execution-abort'
import { type ExecutionContext } from './shared'

// 취소 문구의 원본은 leaf 인 execution-abort.ts 다. 계약 스크립트와 기존 호출부가 쓰는 import 경로는 그대로 둔다.
export { GRAPH_EXECUTION_CANCELLED_MESSAGE } from './execution-abort'

const QUEUE_TERMINAL_WAIT_TIMEOUT_MS = 15000

export function isGraphQueueTerminalStatus(status: GenerationQueueJobStatus) {
  return isTerminalQueueStatus(status)
}

export function shouldRequestGraphQueueCancellation(record: Pick<GenerationQueueJobListRecord,'status'> | null | undefined) {
  return Boolean(record && !isGraphQueueTerminalStatus(record.status))
}

export function resolveGraphQueueTerminalJob(
  job: Pick<GenerationQueueJobListRecord,'status' | 'failure_message'> | null | undefined,
  jobId: number,
) {
  if (!job) {
    return null
  }

  if (job.status === 'completed') {
    return job
  }

  if (job.status === 'failed') {
    throw new Error(job.failure_message || `Queue job ${jobId} failed`)
  }

  // A cancel is an abort, so the waiting node ends aborted instead of failed; the message stays the cancel marker.
  if (job.status === 'cancelled') {
    throw new GraphAbortError({ kind: 'user_cancel' })
  }

  return null
}

export async function requestGraphQueueCancellation(jobId: number) {
  const latest = GenerationQueueModel.findListRecordById(jobId)
  if (!shouldRequestGraphQueueCancellation(latest)) {
    return false
  }

  await GenerationQueueService.requestCancellation(jobId)
  return true
}

export async function waitForGraphQueueCompletion(params: {
  context: ExecutionContext
  nodeId: string
  jobId: number
  cancellationMessage: string
}) {
  const { context, jobId } = params
  const { signal } = context
  while (!signal?.aborted && !context.shouldCancel?.()) {
    const job = await GenerationQueueService.waitForTerminalJob(jobId, { timeoutMs: QUEUE_TERMINAL_WAIT_TIMEOUT_MS, signal })
    if (signal?.aborted) break
    // A missing row resolves immediately, so retry only while the job still exists.
    if (job === null && !GenerationQueueModel.findListRecordById(jobId)) {
      throw new Error(`Queue job ${jobId} no longer exists, so its result can never arrive`)
    }
    if (job && resolveGraphQueueTerminalJob(job, jobId)) return job
  }

  await requestGraphQueueCancellation(jobId)
  throw new GraphAbortError({ ...(context.getAbortReason() ?? { kind: 'user_cancel' }), nodeId: params.nodeId })
}

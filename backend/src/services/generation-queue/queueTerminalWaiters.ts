import { GenerationQueueModel } from '../../models/GenerationQueue'
import type { GenerationQueueJobListRecord, GenerationQueueJobStatus } from '../../types/generationQueue'

const TERMINAL_QUEUE_STATUSES = new Set<GenerationQueueJobStatus>(['completed', 'failed', 'cancelled'])

type TerminalJobWaiter = {
  resolve: (record: GenerationQueueJobListRecord | null) => void
  timeoutHandle: ReturnType<typeof setTimeout> | null
}

export function isTerminalQueueStatus(status: GenerationQueueJobStatus) {
  return TERMINAL_QUEUE_STATUSES.has(status)
}

export class QueueTerminalJobWaiters {
  private waiters = new Map<number, Set<TerminalJobWaiter>>()

  /** Wait for a queue job to reach a terminal state without per-consumer DB polling. */
  waitFor(id: number, options?: { timeoutMs?: number; signal?: AbortSignal }) {
    const { signal, timeoutMs } = options ?? {}
    if (signal?.aborted) return Promise.resolve(null)
    const current = GenerationQueueModel.findListRecordById(id)
    if (signal?.aborted) return Promise.resolve(null)
    if (!current || isTerminalQueueStatus(current.status)) {
      return Promise.resolve(current)
    }

    return new Promise<GenerationQueueJobListRecord | null>((resolve, reject) => {
      const waiters = this.waiters.get(id) ?? new Set<TerminalJobWaiter>()
      const waiter: TerminalJobWaiter = {
        resolve: record => {
          cleanup()
          resolve(record)
        },
        timeoutHandle: null,
      }
      const onAbort = () => waiter.resolve(null)
      const cleanup = () => {
        if (waiter.timeoutHandle) clearTimeout(waiter.timeoutHandle)
        signal?.removeEventListener('abort', onAbort)
        waiters.delete(waiter)
        if (!waiters.size) this.waiters.delete(id)
      }
      waiters.add(waiter)
      this.waiters.set(id, waiters)
      signal?.addEventListener('abort', onAbort, { once: true })

      if (timeoutMs && timeoutMs > 0) {
        waiter.timeoutHandle = setTimeout(() => {
          cleanup()
          try {
            const latest = GenerationQueueModel.findListRecordById(id)
            resolve(latest && isTerminalQueueStatus(latest.status) ? latest : null)
          } catch (error) {
            reject(error)
          }
        }, timeoutMs)
        waiter.timeoutHandle.unref?.()
      }
    })
  }

  resolve(record: GenerationQueueJobListRecord | null) {
    if (record === null) {
      for (const waiters of this.waiters.values()) {
        this.resolveWaiters(waiters, null)
      }
      return
    }

    if (!isTerminalQueueStatus(record.status)) {
      return
    }

    const waiters = this.waiters.get(record.id)
    if (!waiters) {
      return
    }

    this.resolveWaiters(waiters, record)
  }

  private resolveWaiters(waiters: Set<TerminalJobWaiter>, record: GenerationQueueJobListRecord | null) {
    for (const waiter of waiters) {
      waiter.resolve(record)
    }
  }
}

import { setTimeout as delay } from 'node:timers/promises'
import { acquireLlmRequestSlot, llmRequestSlotBusy } from '../llmRequestScheduler'

export class ChatWakeBusyError extends Error {
  readonly status = 409
  constructor() {
    super('채팅방이 아직 답하는 중이라 이번엔 건너뛰었어.')
  }
}

const roomKey = (threadId: number) => `\0chat-room:${threadId}`
export const isChatRoomReserved = (threadId: number) => llmRequestSlotBusy(roomKey(threadId))

/** A single deadline covers both earlier reservations and the live engine, never the turn itself. */
export async function withChatRoomTurn<T>(
  threadId: number, { waitBusyMs = 0, signal }: { waitBusyMs?: number; signal?: AbortSignal }, fn: () => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted()
  // The workflow executor loads the wake module during chat service initialization.
  const { CodexChatService } = require('./codexChatService') as typeof import('./codexChatService')
  const canWait = Number.isFinite(waitBusyMs) && waitBusyMs > 0
  if (!canWait && (isChatRoomReserved(threadId) || CodexChatService.isRunning(threadId))) throw new ChatWakeBusyError()

  const timeout = new AbortController()
  const timer = canWait ? setTimeout(() => timeout.abort(new ChatWakeBusyError()), waitBusyMs) : undefined
  const waiting = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal
  let release: (() => void) | undefined
  try {
    release = await acquireLlmRequestSlot(roomKey(threadId), 1, waiting, { fifo: true })
    waiting.throwIfAborted()
    while (CodexChatService.isRunning(threadId)) {
      if (!canWait) throw new ChatWakeBusyError()
      await CodexChatService.waitUntilIdle(threadId, waiting)
      // Deletion holds the room without a completion promise. Avoid spinning until it releases.
      if (CodexChatService.isRunning(threadId)) {
        await delay(50, undefined, { signal: waiting }).catch(error => { throw waiting.reason ?? error })
      }
      waiting.throwIfAborted()
    }
    clearTimeout(timer)
    return await fn()
  } finally {
    clearTimeout(timer)
    release?.()
  }
}

/** Wait in the same FIFO without keeping the reservation after the wait. */
export function waitForChatRoomTurnSlot(threadId: number, waitBusyMs = 0, signal?: AbortSignal) {
  return withChatRoomTurn(threadId, { waitBusyMs, signal }, async () => {})
}

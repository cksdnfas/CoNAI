import { hashKey, type QueryClient } from '@tanstack/react-query'
import type { RuntimeStreamStatus } from './runtime-event-fallback'
import { codexChatHistoryQueryKey, codexChatMediaQueryKey, codexChatThreadQueryKey } from '../codex-chat/codex-chat-context'

/** Live events drive updates; retain a slow watchdog and the original 3s disconnected fallback. */
export function chatGenerationPollInterval(status: RuntimeStreamStatus) {
  return status === 'live' ? 15_000 : 3_000
}

/** Refetch only this chat's active surfaces immediately; inactive caches remain stale until opened. */
export type ChatGenerationRefresh = {
  threadId?: number
  jobId?: number | null
  historyId?: number | null
  compositeHash?: string | null
}

export function refreshChatGenerationQueries(queryClient: QueryClient, result: ChatGenerationRefresh | ChatGenerationRefresh[]) {
  const results = Array.isArray(result) ? result : [result]
  return refreshRuntimeQueryKeys(queryClient, results.flatMap((entry) => [
    ...(entry.threadId == null ? [] : [codexChatThreadQueryKey(entry.threadId), codexChatMediaQueryKey(entry.threadId)]),
    ...(entry.jobId == null ? [] : [['image-generation-history', 'codex-chat-job', entry.jobId]]),
    ...(entry.historyId == null ? [] : [codexChatHistoryQueryKey(entry.historyId)]),
    ...(entry.compositeHash ? [['image-detail', entry.compositeHash]] : []),
  ]))
}

/** Initial requests also need cancellation: they may have read before the event. */
export async function refreshRuntimeQueryKeys(queryClient: QueryClient, keys: readonly (readonly unknown[])[]) {
  const unique = new Map(keys.map(key => [hashKey(key), key]))
  // React Query normally reuses an initial in-flight request with no cached data. That request may have read
  // the old status before this event: cancel it explicitly so the first render cannot miss the completion.
  const initialReads = new Set([...unique].filter(([, key]) => {
    const state = queryClient.getQueryState(key)
    return state?.fetchStatus === 'fetching' && state.data === undefined
  }).map(([hash]) => hash))
  if (initialReads.size) {
    await queryClient.cancelQueries({ predicate: ({ queryHash }) => initialReads.has(queryHash) })
  }
  // Look up each cached key's prefixes in one pass instead of scanning the whole cache once per refreshed key.
  const roots = new Set(keys.map(key => key[0]))
  const lengths = [...new Set(keys.map(key => key.length))]
  await queryClient.invalidateQueries({
    predicate: ({ queryKey }) => roots.has(queryKey[0])
      && lengths.some(length => queryKey.length >= length && unique.has(hashKey(queryKey.slice(0, length)))),
    refetchType: 'active',
  })
}

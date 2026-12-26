import { useEffect, useRef } from 'react'
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { requestApiData } from '@/lib/api-request'
import type { ChatAttentionItem, ChatRoutine, ChatRoutineCursor, ChatRoutineInput, ChatRoutinePage, ChatRoutineView } from '@conai/shared'
export type { ChatRoutine, ChatRoutineInput, ChatRoutineScheduleType, ChatRoutineTarget, ChatRoutineView } from '@conai/shared'

export type ChatRoutineDetail = ChatRoutineView & { revision: string }

export const CHAT_ROUTINES_QUERY_KEY = ['chat-routines'] as const
export const AUTOMATION_SWITCH_QUERY_KEY = ['automation-switch'] as const
export const CHAT_TASK_ATTENTION_KEY = ['chat-task-attention'] as const
export const ROUTINE_FAILURES_KEY = [...CHAT_ROUTINES_QUERY_KEY, 'failures'] as const

export function listChatAttention(source: 'tasks' | 'routines', before: number | undefined, signal: AbortSignal) {
  const url = source === 'tasks' ? '/api/codex-chat/tasks/attention' : '/api/chat-routines/failures'
  return requestApiData<{ items: ChatAttentionItem[]; nextBefore: number | null }>(
    before === undefined ? url : `${url}?before=${before}`, { cache: 'no-store', signal },
  )
}

const JSON_HEADERS = { 'Content-Type': 'application/json' }
const path = (id?: number, action?: string) => `/api/chat-routines${id === undefined ? '' : `/${id}`}${action ? `/${action}` : ''}`

export function listChatRoutinePage(cursor: ChatRoutineCursor | undefined, preview: boolean, signal: AbortSignal) {
  const query = new URLSearchParams()
  if (cursor) {
    if ('before' in cursor) query.set('before', String(cursor.before))
    else query.set('after', String(cursor.after))
  }
  if (preview) query.set('preview', '1')
  return requestApiData<ChatRoutinePage>(path(undefined, 'page') + (query.size ? `?${query}` : ''), { cache: 'no-store', signal })
}

export function getChatRoutine(id: number, signal?: AbortSignal) {
  return requestApiData<ChatRoutineDetail>(path(id), { cache: 'no-store', signal })
}

export function createChatRoutine(input: ChatRoutineInput) {
  return requestApiData<ChatRoutineView>(path(), { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(input) })
}

export function updateChatRoutine(id: number, input: ChatRoutineInput, revision: string) {
  return requestApiData<ChatRoutineView>(path(id), { method: 'PUT', headers: { ...JSON_HEADERS, 'If-Match': revision }, body: JSON.stringify(input) })
}

const revisionHeaders = (revision?: string) => revision === undefined ? undefined : { 'If-Match': revision }

export function setChatRoutineActive(id: number, active: boolean, revision?: string) {
  return requestApiData<ChatRoutine>(path(id, active ? 'resume' : 'pause'), { method: 'POST', headers: revisionHeaders(revision) })
}

/** Wake the routine's room once now; the outcome lands on the routine when the room has answered. */
export function runChatRoutine(id: number, revision?: string) {
  return requestApiData<{ id: number; started: boolean }>(path(id, 'run'), { method: 'POST', headers: revisionHeaders(revision) })
}

export function deleteChatRoutine(id: number, revision?: string) {
  return requestApiData<unknown>(path(id), { method: 'DELETE', headers: revisionHeaders(revision) })
}

/**
 * Read the switch again, dropping any read already in flight. A flip's answer and its event can arrive in either
 * order, so neither is written to the cache: the read started last is the newest state.
 */
export async function refreshAutomationSwitch(queryClient: QueryClient) {
  await queryClient.cancelQueries({ queryKey: AUTOMATION_SWITCH_QUERY_KEY })
  await queryClient.invalidateQueries({ queryKey: AUTOMATION_SWITCH_QUERY_KEY })
}

/** The switch as a screen shows it; `isLive` is whether the runtime event stream is connected. */
export function useAutomationSwitch(isLive: boolean) {
  const queryClient = useQueryClient()
  const wasLive = useRef(isLive)
  useEffect(() => {
    // Reconnects resync every query, the first connection does not: a flip between the first read and it would be missed.
    if (!isLive || wasLive.current) return
    wasLive.current = true
    void refreshAutomationSwitch(queryClient)
  }, [isLive, queryClient])
  return useQuery({ queryKey: AUTOMATION_SWITCH_QUERY_KEY, queryFn: getAutomationSwitch, staleTime: 10_000 })
}

/** The stop-everything switch for chat routines and workflow schedules. */
export function getAutomationSwitch() {
  return requestApiData<{ paused: boolean }>(path(undefined, 'switch'), { cache: 'no-store' })
}

export function setAutomationSwitch(paused: boolean) {
  return requestApiData<{ paused: boolean }>(path(undefined, 'switch'), { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ paused }) })
}

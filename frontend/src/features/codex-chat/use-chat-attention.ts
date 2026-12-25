import { useQuery } from '@tanstack/react-query'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useStreamFallbackInterval } from '@/features/runtime-events/use-runtime-event-stream'
import { CHAT_TASK_ATTENTION_KEY, listChatAttention, ROUTINE_FAILURES_KEY } from '@/lib/api-chat-routines'

export function useChatAttention(source: 'tasks' | 'routines', enabled: boolean, before?: number) {
  const auth = useAuthStatusQuery().data
  const key = source === 'tasks' ? CHAT_TASK_ATTENTION_KEY : ROUTINE_FAILURES_KEY
  const active = enabled && !!auth && (source === 'tasks' || auth.isAdmin)
  return useQuery({
    queryKey: [...key, auth?.accountId, before],
    queryFn: ({ signal }) => listChatAttention(source, before, signal),
    enabled: active,
    subscribed: active,
    gcTime: 0,
    refetchInterval: useStreamFallbackInterval(10_000),
  })
}

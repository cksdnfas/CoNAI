import { useQuery } from '@tanstack/react-query'
import { MessageSquare } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { LoadingState } from '@/components/ui/loading-state'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { CHAT_STATUS_QUERY_KEY, getCodexChatStatus } from '@/lib/api-codex-chat'

export function ChatUnavailable({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n()
  const admin = useAuthStatusQuery().data?.isAdmin
  const status = useQuery({ queryKey: CHAT_STATUS_QUERY_KEY, queryFn: getCodexChatStatus, staleTime: 60_000, retry: false })
  if (status.isPending) return <LoadingState variant="inline" />
  if (status.isError) return <ErrorState title={t({ ko: '채팅 상태를 불러오지 못했어.', en: 'Could not load chat status.' })} onRetry={() => void status.refetch()} isRetrying={status.isFetching} />
  return (
    <EmptyState
      icon={MessageSquare}
      size={compact ? 'compact' : 'default'}
      title={status.data.enabled ? t({ ko: '채팅을 사용할 권한이 없어.', en: 'You don’t have access to chat.' }) : t({ ko: '채팅이 꺼져 있어.', en: 'Chat is turned off.' })}
      action={admin && !status.data.enabled && (
        <Button asChild size="sm" className="max-md:min-h-11"><Link to="/settings?section=chat&group=basic">{t({ ko: '채팅 설정 열기', en: 'Open chat settings' })}</Link></Button>
      )}
    />
  )
}

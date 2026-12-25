import { useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import type { ChatAttentionItem } from '@conai/shared'
import { ListPager } from '@/components/common/list-pager'
import { Chip } from '@/components/ui/chip'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { ListRow } from '@/components/ui/list-row'
import { LoadingState } from '@/components/ui/loading-state'
import { CODEX_CHAT_ROUTE, useCodexChat } from '@/features/codex-chat/codex-chat-context'
import { useChatAttention } from '@/features/codex-chat/use-chat-attention'
import { useOpenPage } from '@/features/item-tools/use-open-page'
import { useI18n } from '@/i18n'

function AttentionList({ source, onOpen }: { source: 'tasks' | 'routines'; onOpen: (item: ChatAttentionItem) => void }) {
  const { t } = useI18n()
  const [cursors, setCursors] = useState<number[]>([])
  const heading = useRef<HTMLHeadingElement>(null)
  const changePage = (values: number[]) => {
    heading.current?.focus()
    heading.current?.scrollIntoView({ block: 'start' })
    setCursors(values)
  }
  const query = useChatAttention(source, true, cursors.at(-1))
  const next = query.isSuccess ? query.data.nextBefore : null
  const tasks = source === 'tasks'
  return (
    <section>
      <h3 ref={heading} tabIndex={-1} className="mb-1 text-sm font-semibold">{tasks ? t({ ko: '내 채팅 작업', en: 'My chat tasks' }) : t({ ko: '루틴', en: 'Routines' })}</h3>
      {query.isPending && <LoadingState variant="inline" />}
      {query.isError && <ErrorState size="compact" title={t({ ko: '목록을 불러오지 못했어.', en: 'Could not load the list.' })} onRetry={() => void query.refetch()} isRetrying={query.isFetching} />}
      {query.isSuccess && !query.data.items.length && (
        <EmptyState size="compact" title={tasks ? t({ ko: '승인 대기·실패 작업이 없어.', en: 'No pending approvals or failed tasks.' }) : t({ ko: '실패한 루틴이 없어.', en: 'No failed routines.' })} />
      )}
      {query.isSuccess && query.data.items.map(item => (
        <ListRow key={item.id} asChild interactive trailing={<ChevronRight className="size-4" aria-hidden />}>
          <button type="button" onClick={() => onOpen(item)}>
            <Chip size="sm" tone={item.kind === 'approval' ? 'warning' : 'destructive'}>
              {item.kind === 'approval' ? t({ ko: '승인 대기', en: 'Approval' }) : t({ ko: '실패', en: 'Failed' })}
            </Chip>
            <span className="min-w-0 flex-1 break-words">
              <span className="line-clamp-2">{item.title}</span>
              {item.detail && <span className="line-clamp-2 text-xs text-muted-foreground">{item.detail}</span>}
            </span>
          </button>
        </ListRow>
      ))}
      <ListPager className="max-sm:[&_button]:min-h-11" hasPrevious={cursors.length > 0} hasNext={next != null}
        onPrevious={() => changePage(cursors.slice(0, -1))} onNext={() => { if (next != null) changePage([...cursors, next]) }} />
    </section>
  )
}

export function GenerationQueueAttentionTab({ isAdmin, onClose, listClassName }: { isAdmin: boolean; onClose: () => void; listClassName: string }) {
  const chat = useCodexChat()
  const { pathname } = useLocation()
  const openPage = useOpenPage(onClose)
  const open = (item: ChatAttentionItem) => {
    if (item.kind === 'routine_failure') {
      openPage(`/chat/routines?routine=${item.id}`)
    } else if (chat?.canUse) {
      onClose()
      chat.selectThread(item.threadId)
      if (pathname !== CODEX_CHAT_ROUTE) chat.openPanel()
    }
  }
  return (
    <div className={listClassName}>
      {chat?.canUse && <AttentionList source="tasks" onOpen={open} />}
      {isAdmin && <AttentionList source="routines" onOpen={open} />}
    </div>
  )
}

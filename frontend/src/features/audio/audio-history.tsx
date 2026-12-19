import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Ban, CircleAlert, CircleCheck, List, Timer } from 'lucide-react'
import { CompactPager } from '@/components/common/list-pager'
import { SearchField } from '@/components/common/search-field'
import { TextTabs } from '@/components/common/text-tabs'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { LoadingState } from '@/components/ui/loading-state'
import { useStreamFallbackInterval } from '@/features/runtime-events/use-runtime-event-stream'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY } from '@/lib/api-audio'
import { listAudioHistory, type AudioHistoryItem, type AudioHistoryStatus } from '@/lib/api-audio-workspace'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { cn } from '@/lib/utils'
import { activeJobCount, formatSeconds, shortTime } from './audio-candidate-list'
import { AudioMark } from './audio-work-list'

const limit = 30
const statuses = {
  all: { label: { ko: '전체', en: 'All' }, icon: List },
  active: { label: { ko: '생성 중', en: 'Active' }, icon: Timer },
  completed: { label: { ko: '완료', en: 'Completed' }, icon: CircleCheck },
  failed: { label: { ko: '실패', en: 'Failed' }, icon: CircleAlert },
  cancelled: { label: { ko: '취소', en: 'Cancelled' }, icon: Ban },
}

export function useAudioHistory(projectId: string | null, active: boolean) {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<AudioHistoryStatus>('all')
  const [page, setPage] = useState(0)
  const queryText = useDebouncedValue(search, 250)
  const fallback = useStreamFallbackInterval(5000)
  const options = { search: queryText, status, limit, offset: page * limit }
  const query = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'groups', projectId, 'history', options],
    queryFn: ({ signal }) => listAudioHistory(projectId!, options, signal),
    enabled: active && Boolean(projectId),
    refetchInterval: (q) => q.state.data?.counts.active ? fallback : false,
  })
  const pages = Math.ceil((query.data?.total ?? 0) / limit)
  useEffect(() => {
    if (query.isSuccess && page && page >= pages) setPage(Math.max(0, pages - 1))
  }, [query.isSuccess, page, pages])
  return {
    search, status, page, pages, setPage, query,
    filter: (text: string, next: AudioHistoryStatus) => { setSearch(text); setStatus(next); setPage(0) },
  }
}

export function AudioHistory({ history, canEdit, accountId, busy, onControl, onOpen, onReuse }: {
  history: ReturnType<typeof useAudioHistory>
  canEdit: boolean
  accountId: number | null
  busy: boolean
  onControl: (item: AudioHistoryItem, operation: 'retry' | 'cancel') => void
  onOpen: (item: AudioHistoryItem) => void
  onReuse: (item: AudioHistoryItem) => void
}) {
  const { t } = useI18n()
  const { query, search, status, filter } = history
  const result = query.data
  return (
    <section className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap-reverse items-center justify-between gap-2">
        <TextTabs<AudioHistoryStatus> ariaLabel={t({ ko: '생성 상태', en: 'Order status' })} className="min-w-0 flex-1 basis-96"
          items={(Object.keys(statuses) as AudioHistoryStatus[]).map((value) => ({ value, label: t(statuses[value].label), icon: statuses[value].icon, count: result?.counts[value] }))}
          value={status} onChange={(value) => filter(search, value)} />
        <SearchField value={search} maxLength={200} className="min-w-0 flex-1 basis-64 md:max-w-80" placeholder={t({ ko: '작업명, 프롬프트, 워크플로 검색', en: 'Search tasks, prompts, workflows' })} onChange={(value) => filter(value, status)} />
      </div>
      <div className="min-h-0 flex-1 overflow-auto" key={history.page}>
        {query.isPending ? <LoadingState /> : query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : !result?.items.length ? (
          <EmptyState title={t({ ko: '생성 기록이 없어', en: 'No orders' })} action={search || status !== 'all' ? <Button size="sm" variant="secondary" onClick={() => filter('', 'all')}>{t({ ko: '전체 기록 보기', en: 'Show all orders' })}</Button> : null} />
        ) : result.items.map((order) => {
          const remaining = activeJobCount(order)
          const failed = order.jobs.filter((job) => job.status === 'failed')
          const state = remaining ? 'active' : failed.length ? 'failed' : order.status === 'completed' ? 'completed' : 'cancelled'
          const Icon = statuses[state].icon
          const controllable = canEdit || order.created_by_account_id === accountId
          return (
            <article key={order.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 border-b border-line py-4 lg:grid-cols-[minmax(9rem,1fr)_minmax(10rem,2fr)_auto_6rem_auto]">
              <Button variant="ghost" className="min-w-0 justify-start" onClick={() => onOpen(order)}>
                <AudioMark id={order.group_id} />
                <span className="truncate">{order.group_name}</span>
              </Button>
              <div className="col-span-2 row-start-2 min-w-0 lg:col-span-1 lg:row-auto">
                <p className="line-clamp-2 text-sm break-words" title={order.text}>{order.text || order.workflow_name}</p>
                <p className="mt-1 truncate text-xs text-muted-foreground">
                  {[order.workflow_name ?? `#${order.workflow_id}`, order.seconds !== null ? formatSeconds(order.seconds) : null, `×${order.count}`, order.has_seed ? `Seed ${order.base_seed}` : null].filter(Boolean).join(' · ')}
                </p>
                {failed[0]?.failure_message ? <p className="mt-1 line-clamp-2 text-xs text-destructive" title={failed[0].failure_message}>{failed[0].failure_message}</p> : null}
              </div>
              <span className={cn('flex items-center justify-end gap-1 text-xs lg:justify-start', state === 'completed' && 'text-success', state === 'failed' && 'text-destructive')}>
                <Icon className="size-4" aria-hidden />{t(statuses[state].label)}
                {remaining ? ` ${order.count - remaining}/${order.count}` : failed.length ? ` ${failed.length}` : ''}
              </span>
              <time className="text-xs text-muted-foreground tabular-nums">{shortTime(order.created_at)}</time>
              <div className="flex flex-wrap justify-end gap-1 lg:flex-col">
                {order.audio_candidate_ids.length ? <Button variant="secondary" size="compact" onClick={() => onOpen(order)}>{t({ ko: '결과 보기', en: 'Results' })}</Button> : null}
                {controllable && (remaining || failed.length) ? (
                  <Button variant="secondary" size="compact" disabled={busy} onClick={() => onControl(order, remaining ? 'cancel' : 'retry')}>
                    {remaining ? t({ ko: '생성 취소', en: 'Cancel' }) : t({ ko: '실패분 재시도', en: 'Retry failed' })}
                  </Button>
                ) : null}
                {canEdit ? <Button variant="ghost" size="compact" onClick={() => onReuse(order)}>{t({ ko: '설정 불러오기', en: 'Load settings' })}</Button> : null}
              </div>
            </article>
          )
        })}
      </div>
      <CompactPager page={history.page} pages={history.pages} onPageChange={history.setPage} className="py-2" />
    </section>
  )
}

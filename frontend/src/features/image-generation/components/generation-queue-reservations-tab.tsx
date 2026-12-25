import { useQuery } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { ListPager } from '@/components/common/list-pager'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useStreamFallbackInterval } from '@/features/runtime-events/use-runtime-event-stream'
import { useI18n } from '@/i18n'
import { getGraphWorkflowSchedulePreview } from '@/lib/api-module-graph'
import { useWorkflowCovers } from '@/features/module-graph/components/workflow-picker'
import { WorkflowScheduleRow } from '@/features/module-graph/components/workflow-schedule-row'
import { getErrorMessage } from '../image-generation-shared'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingState } from '@/components/ui/loading-state'
import { ErrorState } from '@/components/ui/error-state'

/** The tab owns just the current page and releases it when the popup closes. */
export function GenerationQueueReservationsTab({ listClassName }: { listClassName: string }) {
  const { t, formatNumber } = useI18n()
  const covers = useWorkflowCovers()
  const accountId = useAuthStatusQuery().data?.accountId
  const [page, setPage] = useState(1)
  const listRef = useRef<HTMLDivElement>(null)
  const changePage = (next: number) => {
    listRef.current?.focus({ preventScroll: true })
    listRef.current?.scrollTo({ top: 0 })
    setPage(next)
  }
  const query = useQuery({
    queryKey: ['graph-workflow-schedules', 'preview', accountId, page],
    queryFn: ({ signal }) => getGraphWorkflowSchedulePreview(page, signal),
    gcTime: 0,
    refetchInterval: useStreamFallbackInterval(4000),
  })

  return (
    <>
      <div ref={listRef} role="region" tabIndex={0} aria-busy={query.isPending} className={listClassName}
        aria-label={t({ ko: '예약작업 {page}쪽', en: 'Reservations, page {page}' }, { page: formatNumber(page) })}>
        {query.isError && (
          <ErrorState size="compact" title={getErrorMessage(query.error, t('image-generation.components.generation.queue.header.widget.could.not.load.reservations'))} onRetry={() => void query.refetch()} isRetrying={query.isFetching} />
        )}
        {query.isPending && <LoadingState variant="inline" label={t('image-generation.components.generation.queue.header.widget.loading.reservations')} />}
        {query.isSuccess && !query.data.items.length && (
          <EmptyState size="compact" title={page === 1 ? t({ ko: '아직 예약 작업이 없어', en: 'No reservations have been registered yet' }) : t({ ko: '이 페이지에 예약 작업이 없어', en: 'No reservations on this page' })} />
        )}
        {query.data && <div>
          {query.data.items.map(schedule => (
            <WorkflowScheduleRow key={schedule.id} compact schedule={schedule}
              cover={covers[schedule.graph_workflow_id]}
              workflowName={schedule.workflow_name ?? t('image-generation.components.generation.queue.header.widget.workflow.value', { id: schedule.graph_workflow_id })}
            />
          ))}
        </div>}
      </div>
      <ListPager
        className="px-3 pb-2 max-sm:[&_button]:min-h-11"
        rangeLabel={t({ ko: '{page}쪽', en: 'Page {page}' }, { page: formatNumber(page) })}
        hasPrevious={page > 1}
        hasNext={query.data?.hasMore === true}
        onPrevious={() => changePage(page - 1)}
        onNext={() => changePage(page + 1)}
      />
    </>
  )
}

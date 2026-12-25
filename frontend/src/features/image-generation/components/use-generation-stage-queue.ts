import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { resolveStreamFallbackInterval } from '@/features/runtime-events/runtime-event-fallback'
import { useRuntimeEventStream } from '@/features/runtime-events/use-runtime-event-stream'
import { getGenerationQueue } from '@/lib/api-image-generation-queue'
import type { GenerationQueueJobRecord, GenerationServiceType } from '@/lib/api-image-generation-types'

export const ACTIVE_QUEUE_STATUSES: Array<GenerationQueueJobRecord['status']> = ['queued', 'dispatching', 'running']

/** Full rows live only while a popup, generation stage or RefMod build needs them. */
export function useActiveGenerationQueue(enabled: boolean, popupFilter?: { serviceType?: GenerationServiceType; workflowId?: number }) {
  const { status } = useRuntimeEventStream()
  return useQuery({
    queryKey: popupFilter?.serviceType
      ? ['image-generation-queue', 'header-widget', 'filtered-active', popupFilter.serviceType, popupFilter.workflowId ?? null]
      : ['image-generation-queue', 'header-widget', 'global-active'],
    queryFn: ({ signal }) => getGenerationQueue({ status: ACTIVE_QUEUE_STATUSES, ...popupFilter }, signal),
    enabled,
    subscribed: enabled,
    gcTime: 0,
    staleTime: 0,
    refetchInterval: query => resolveStreamFallbackInterval(status, popupFilter || query.state.data?.total ? 3000 : 30_000),
  })
}

/** The current requester's active queue jobs for one provider (and ComfyUI workflow). */
export function useGenerationStageQueue({ serviceType, workflowId }: { serviceType: GenerationServiceType; workflowId?: number | null }) {
  const authStatusQuery = useAuthStatusQuery()
  const canViewQueue = authStatusQuery.data !== undefined
    && (authStatusQuery.data.hasCredentials !== true || authStatusQuery.data.authenticated === true)
  const accountId = authStatusQuery.data?.accountId ?? null
  const queueQuery = useActiveGenerationQueue(canViewQueue)

  const jobs = useMemo(() => {
    const records = queueQuery.data?.records ?? []
    return records
      .filter((record) => record.service_type === serviceType
        && (workflowId == null || record.workflow_id === workflowId)
        && (accountId == null || record.requested_by_account_id === accountId))
      // 실행 중인 작업을 먼저, 그다음 먼저 들어온 순서.
      .sort((left, right) => (left.status === 'running' ? 0 : 1) - (right.status === 'running' ? 0 : 1) || left.id - right.id)
  }, [accountId, queueQuery.data?.records, serviceType, workflowId])

  const activeJob = jobs[0] ?? null
  return { activeJob, activeJobCount: jobs.length }
}

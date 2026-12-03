import { useQuery } from '@tanstack/react-query'
import { useStreamFallbackInterval } from '@/features/runtime-events/use-runtime-event-stream'
import { getGraphExecutionProgress, type GraphExecutionRecord } from '@/lib/api-module-graph'

/**
 * Node states of one run. They live in server memory, so the answer is empty for old runs; `graph.execution.progress`
 * and `graph.execution.status` refetch it, and a running run is also polled while the event stream is down.
 */
export function useGraphExecutionProgress(execution: GraphExecutionRecord | null | undefined, enabled = true) {
  const interval = useStreamFallbackInterval(execution?.status === 'running' ? 3_000 : false)
  return useQuery({
    // A status change reads the finished states again even if its event was missed.
    queryKey: ['module-graph-execution-progress', execution?.id ?? null, execution?.status ?? null],
    queryFn: ({ signal }) => getGraphExecutionProgress((execution as GraphExecutionRecord).id, signal),
    enabled: enabled && execution != null,
    refetchInterval: interval,
    // Keep the shown states while the same run's next status loads; another run starts empty.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[1] === execution?.id ? previous : undefined),
  })
}

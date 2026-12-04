import { useQuery } from '@tanstack/react-query'
import { getGraphWorkflowExecutions, type GraphExecutionListMeta, type GraphExecutionRecord } from '@/lib/api-module-graph'
import { resolveStreamFallbackInterval } from '@/features/runtime-events/runtime-event-fallback'
import { useRuntimeEventStream } from '@/features/runtime-events/use-runtime-event-stream'

function hasActiveGraphExecution(meta: GraphExecutionListMeta | undefined) {
  return (meta?.queued_count ?? 0) + (meta?.running_count ?? 0) > 0
}

/** The newest runs: more than one click can queue (32), so the run in progress is always among them. */
const EXECUTION_LIST_PAGE_SIZE = 50
const NO_EXECUTIONS: GraphExecutionRecord[] = []

/** One workflow's runs the viewer may see, newest first. */
export function useGraphExecutionList(graphId: number | null) {
  // SSE 가 살아 있으면 실행 폴링을 끄고, 끊기면 아래 5초 폴링이 그대로 되살아난다(WF-4).
  const { status: runtimeStreamStatus } = useRuntimeEventStream()
  const executionsQuery = useQuery({
    queryKey: ['module-graph-executions', graphId],
    queryFn: ({ signal }) => getGraphWorkflowExecutions(graphId as number, { limit: EXECUTION_LIST_PAGE_SIZE, signal }),
    enabled: graphId !== null,
    refetchInterval: (query) => resolveStreamFallbackInterval(
      runtimeStreamStatus,
      query.state.data && hasActiveGraphExecution(query.state.data.meta) ? 5_000 : false,
    ),
  })
  return { executionsQuery, executions: executionsQuery.data?.executions ?? NO_EXECUTIONS, meta: executionsQuery.data?.meta ?? null }
}

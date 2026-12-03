import { useCallback } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getGraphWorkflow,
  getGraphWorkflowExecutions,
  getGraphWorkflowFolders,
  getGraphWorkflows,
  getModuleDefinitions,
  type GraphExecutionListMeta,
  type GraphExecutionRecord,
} from '@/lib/api-module-graph'
import { getRuntimeWorkflowSettings } from '@/lib/api-settings'
import { DEFAULT_APPEARANCE_SETTINGS } from '@/lib/appearance'
import { resolveStreamFallbackInterval } from '@/features/runtime-events/runtime-event-fallback'
import { useRuntimeEventStream } from '@/features/runtime-events/use-runtime-event-stream'
import { useGlobalAppearanceSettingsQuery } from '@/lib/use-global-appearance-settings'

/** Own the data queries and lightweight derived query state used by the module-graph page. */
function hasActiveGraphExecution(meta: GraphExecutionListMeta | undefined) {
  return (meta?.queued_count ?? 0) + (meta?.running_count ?? 0) > 0
}

/** The newest runs: more than one click can queue (32), so the run in progress is always among them. */
const EXECUTION_LIST_PAGE_SIZE = 50
const NO_EXECUTIONS: GraphExecutionRecord[] = []

export function useModuleGraphPageQueries({ selectedGraphId }: { selectedGraphId: number | null }) {
  const queryClient = useQueryClient()
  // SSE 가 살아 있으면 실행 폴링을 끄고, 끊기면 아래 5초 폴링이 그대로 되살아난다(WF-4).
  const { status: runtimeStreamStatus } = useRuntimeEventStream()

  const modulesQuery = useQuery({
    queryKey: ['module-graph-modules'],
    queryFn: () => getModuleDefinitions(true),
  })

  const settingsQuery = useQuery({
    queryKey: ['runtime-workflow-settings'],
    queryFn: getRuntimeWorkflowSettings,
  })
  const appearanceQuery = useGlobalAppearanceSettingsQuery()

  // WF-1: 목록은 요약만 받는다(그래프 문서 없음).
  const graphWorkflowsQuery = useQuery({
    queryKey: ['module-graph-workflows'],
    queryFn: () => getGraphWorkflows(true),
  })

  // WF-1: 선택된 워크플로우 하나만 전체 그래프를 by-id 로 받는다.
  const selectedGraphWorkflowQuery = useQuery({
    queryKey: ['module-graph-workflow-detail', selectedGraphId],
    queryFn: () => getGraphWorkflow(selectedGraphId as number),
    enabled: selectedGraphId !== null,
    // 저장/복제/폴더 이동 뒤에는 `refreshGraphWorkflows` 가 명시적으로 무효화하므로,
    // 그 외의 포커스 복귀마다 그래프 문서를 다시 받을 이유가 없다.
    staleTime: 30_000,
  })

  const graphWorkflowFoldersQuery = useQuery({
    queryKey: ['module-graph-workflow-folders'],
    queryFn: () => getGraphWorkflowFolders(),
  })

  const graphExecutionsQuery = useQuery({
    queryKey: ['module-graph-executions', selectedGraphId],
    queryFn: ({ signal }) => getGraphWorkflowExecutions(selectedGraphId as number, { limit: EXECUTION_LIST_PAGE_SIZE, signal }),
    enabled: selectedGraphId !== null,
    refetchInterval: (query) => resolveStreamFallbackInterval(
      runtimeStreamStatus,
      query.state.data && hasActiveGraphExecution(query.state.data.meta) ? 5_000 : false,
    ),
  })
  const executionList = graphExecutionsQuery.data?.executions ?? NO_EXECUTIONS

  /**
   * Refresh both the workflow list and the by-id graph documents.
   * WF-1: 저장/복제/폴더 이동 후에는 목록 요약뿐 아니라 by-id 그래프 캐시도 함께 낡는다.
   */
  const refreshGraphWorkflows = useCallback(async () => {
    await Promise.all([
      graphWorkflowsQuery.refetch(),
      queryClient.invalidateQueries({ queryKey: ['module-graph-workflow-detail'] }),
    ])
  }, [graphWorkflowsQuery, queryClient])

  return {
    modulesQuery,
    settingsQuery,
    graphWorkflowsQuery,
    selectedGraphWorkflowQuery,
    graphWorkflowFoldersQuery,
    graphExecutionsQuery,
    appearanceQuery,
    refreshGraphWorkflows,
    modules: modulesQuery.data ?? [],
    executionList,
    executionListMeta: graphExecutionsQuery.data?.meta ?? null,
    selectedGraphWorkflow: selectedGraphWorkflowQuery.data ?? null,
    reactFlowColorMode: appearanceQuery.data?.themeMode ?? DEFAULT_APPEARANCE_SETTINGS.themeMode,
  }
}

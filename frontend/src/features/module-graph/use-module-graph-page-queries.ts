import { useCallback } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  getGraphWorkflow,
  getGraphWorkflowFolders,
  getGraphWorkflows,
  getModuleDefinitions,
} from '@/lib/api-module-graph'
import { getRuntimeWorkflowSettings } from '@/lib/api-settings'
import { DEFAULT_APPEARANCE_SETTINGS } from '@/lib/appearance'
import { useGlobalAppearanceSettingsQuery } from '@/lib/use-global-appearance-settings'
import { useGraphExecutionList } from './use-graph-execution-list'

/** Own the data queries and lightweight derived query state used by the module-graph page. */
export function useModuleGraphPageQueries({ selectedGraphId, canEdit }: { selectedGraphId: number | null; canEdit: boolean }) {
  const queryClient = useQueryClient()

  const modulesQuery = useQuery({
    queryKey: ['module-graph-modules'],
    queryFn: () => getModuleDefinitions(true),
    // Nodes and their checks are the editor's; a workflow is run from its inputs alone.
    enabled: canEdit,
  })

  const settingsQuery = useQuery({
    queryKey: ['runtime-workflow-settings'],
    queryFn: getRuntimeWorkflowSettings,
    enabled: canEdit,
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

  const { executionsQuery: graphExecutionsQuery, executions: executionList, meta: executionListMeta } = useGraphExecutionList(selectedGraphId)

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
    executionListMeta,
    selectedGraphWorkflow: selectedGraphWorkflowQuery.data ?? null,
    reactFlowColorMode: appearanceQuery.data?.themeMode ?? DEFAULT_APPEARANCE_SETTINGS.themeMode,
  }
}

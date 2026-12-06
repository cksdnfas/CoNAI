import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { buildGraphWorkflowTargetGroupKey, readGenerationTargetGroupPath } from '@/features/groups/generation-target-group-store'
import type { GenerationNarrowView } from '@/features/image-generation/components/generation-narrow-split'
import { PublicQueueLimitNotice } from '@/features/image-generation/components/public-queue-limit-notice'
import { PUBLIC_STICKY_ACTION_BAR_SLOT_ID, PublicWorkflowFrame } from '@/features/image-generation/components/public-workflow-frame'
import { useGenerationFileName } from '@/features/image-generation/generation-file-name-store'
import { getErrorMessage, type SelectedImageDraft } from '@/features/image-generation/image-generation-shared'
import { useI18n } from '@/i18n'
import type { PublicGraphWorkflow } from '@/lib/api-image-generation-types'
import { cancelGraphExecution, type GraphExecutionRecord, type GraphWorkflowExposedInput } from '@/lib/api-module-graph'
import { runPublicGraphWorkflow } from '@/lib/api-public-workflows'
import { countStateFromQuery, formatCountDisplay } from '@/lib/count-display'
import { useDesktopPageLayout } from '@/lib/use-desktop-page-layout'
import { WorkflowRunnerPanel } from './components/workflow-runner-panel'
import { toWorkflowImageValue } from './module-graph-image-values'
import { buildWorkflowRunInputDefaults } from './module-graph-workflow-inputs'
import { useGraphExecutionList } from './use-graph-execution-list'
import { useGraphRunResults } from './use-graph-run-results'
import { loadPersistedWorkflowRunnerDraft, persistWorkflowRunnerDraft } from './workflow-runner-draft-storage'

const NO_INPUTS: GraphWorkflowExposedInput[] = []
const NO_NODE_LABELS: Record<string, string> = {}

/** A node workflow shared by link: the generation tab's run screen over the public run route, without the list and the editor. */
export function PublicGraphWorkflowPage({ slug, workflow, refetch }: { slug: string; workflow: PublicGraphWorkflow; refetch: () => Promise<unknown> }) {
  const graph = workflow.workflow
  const inputs = graph.graph.metadata?.exposed_inputs ?? NO_INPUTS
  const navigate = useNavigate()
  const isWideLayout = useDesktopPageLayout()
  const { showSnackbar } = useSnackbar()
  const { t, formatNumber } = useI18n()
  const draftStorageOwner = resolveAccountDraftOwner(useAuthStatusQuery().data)
  const { requestFileName } = useGenerationFileName()
  const [narrowView, setNarrowView] = useState<GenerationNarrowView>('edit')
  const [isRunning, setIsRunning] = useState(false)
  const [cancellingExecutionId, setCancellingExecutionId] = useState<number | null>(null)
  const [values, setValues] = useState<Record<string, unknown>>(() => ({
    ...buildWorkflowRunInputDefaults(inputs),
    ...loadPersistedWorkflowRunnerDraft(draftStorageOwner, graph.id, inputs),
  }))
  useEffect(() => {
    const timeout = window.setTimeout(() => persistWorkflowRunnerDraft(draftStorageOwner, graph.id, inputs, values), 250)
    return () => window.clearTimeout(timeout)
  }, [draftStorageOwner, graph.id, inputs, values])

  const { executionsQuery, executions } = useGraphExecutionList(graph.id)
  const cancelRun = async (execution: GraphExecutionRecord) => {
    try {
      setCancellingExecutionId(execution.id)
      const result = await cancelGraphExecution(execution.id)
      await executionsQuery.refetch()
      showSnackbar({ message: result.message, tone: result.success ? 'info' : 'error' })
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실행 취소에 실패했어.', en: 'Failed to cancel the run.' })), tone: 'error' })
    } finally {
      setCancellingExecutionId(null)
    }
  }
  const { feed, activeExecution, renderResult } = useGraphRunResults({
    graphId: graph.id,
    graph,
    executions,
    nodeLabels: NO_NODE_LABELS,
    cancellingExecutionId,
    onCancel: (execution) => void cancelRun(execution),
    isWideLayout,
    publicView: true,
  })

  const setValue = (inputId: string, value: unknown) => setValues((current) => ({ ...current, [inputId]: value }))
  const clearValue = (inputId: string) => setValues((current) => {
    const next = { ...current }
    delete next[inputId]
    return next
  })
  const setImage = async (inputId: string, image?: SelectedImageDraft) => {
    if (!image) {
      clearValue(inputId)
      return
    }
    try {
      setValue(inputId, await toWorkflowImageValue(image))
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '이미지를 라이브러리에 넣지 못했어.', en: 'Could not add the image to the library.' })), tone: 'error' })
    }
  }

  const run = async (count: number) => {
    if (isRunning) return false
    try {
      setIsRunning(true)
      const outputGroupPath = readGenerationTargetGroupPath(buildGraphWorkflowTargetGroupKey(graph.id))
      await runPublicGraphWorkflow(slug, {
        input_values: values,
        ...(outputGroupPath ? { output_group_path: outputGroupPath } : {}),
        ...(requestFileName ? { file_name: requestFileName } : {}),
        ...(count > 1 ? { count } : {}),
      })
      await executionsQuery.refetch()
      showSnackbar({ message: t({ ko: '{name} 큐에 {count}건 등록했어.', en: 'Queued {count} job(s) for {name}.' }, { name: workflow.name, count: formatNumber(count) }), tone: 'info' })
      if (!isWideLayout) setNarrowView('result')
      return true
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '워크플로 실행에 실패했어.', en: 'Failed to run the workflow.' })), tone: 'error' })
      return false
    } finally {
      setIsRunning(false)
      // The viewer's limit notice counts their active runs.
      if (typeof workflow.viewer_queue_role_limit === 'number') void refetch()
    }
  }

  const result = renderResult()
  const historyTotal = feed.historyQuery.data?.pages[0]?.total
  return (
    <PublicWorkflowFrame
      view={narrowView}
      onViewChange={setNarrowView}
      resultLabel={historyTotal !== undefined
        ? `${t({ ko: '결과', en: 'Result' })} (${formatCountDisplay(countStateFromQuery({ total: historyTotal, isError: feed.historyQuery.isError }), { t, formatNumber }).text})`
        : undefined}
      result={result}
      form={(
        <WorkflowRunnerPanel
          selectedGraph={graph}
          inputDefinitions={inputs}
          inputValues={values}
          isExecuting={isRunning}
          canExecute
          validationIssues={[]}
          recentRuns={executions}
          activeRun={activeExecution}
          maxRepeat={workflow.public_queue_max_count ?? undefined}
          notice={<PublicQueueLimitNotice workflow={workflow} />}
          blockLayout={isWideLayout ? { result } : undefined}
          compactActionBarContentTargetId={isWideLayout ? undefined : PUBLIC_STICKY_ACTION_BAR_SLOT_ID}
          onInputValueChange={setValue}
          onInputValueClear={clearValue}
          onInputImageChange={setImage}
          onResetInputs={() => setValues(buildWorkflowRunInputDefaults(inputs))}
          onRefreshRuns={executionsQuery.refetch}
          onExecute={run}
          onCancelRun={(execution) => void cancelRun(execution)}
          onBack={() => navigate('/access')}
        />
      )}
    />
  )
}

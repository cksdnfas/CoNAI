import { useEffect, useMemo, useRef } from 'react'
import { GenerationResultArea } from '@/features/image-generation/components/generation-result-area'
import type { GenerationLogRun } from '@/features/image-generation/components/generation-log-panel'
import { useGenerationHistoryFeed } from '@/features/image-generation/components/use-generation-history-feed'
import { useGenerationLayout } from '@/features/image-generation/layout/generation-layout-context'
import { resolveRecentStripPlacement } from '@/features/image-generation/layout/generation-layout-ops'
import { graphRunMediaUrl, type GraphExecutionRecord, type GraphWorkflowRecord } from '@/lib/api-module-graph'
import { listRunsOutsideHistory } from './components/graph-execution-panel-helpers'
import { RunOutputList } from './components/module-graph-node-card-layouts/node-result-preview'
import { WorkflowActiveRunCard, isActiveGraphExecution } from './components/workflow-active-run-card'
import { useGraphRunStageProgress } from './use-graph-run-progress'

/** One workflow's runs as the ComfyUI form's result area (viewer and log), with the run in progress. */
export function useGraphRunResults({ graphId, graph, executions, nodeLabels, cancellingExecutionId, onCancel, isWideLayout, publicView = false }: {
  graphId: number | null
  /** Null while it loads. */
  graph: GraphWorkflowRecord | null
  /** Newest first. */
  executions: GraphExecutionRecord[]
  nodeLabels: Record<string, string>
  cancellingExecutionId: number | null
  onCancel: (execution: GraphExecutionRecord) => void
  isWideLayout: boolean
  /** Shared link page: the results take the public viewer's limits (no reuse, group or delete actions). */
  publicView?: boolean
}) {
  const { presetOf } = useGenerationLayout()
  const activeExecutions = useMemo(() => executions.filter((execution) => isActiveGraphExecution(execution.status)), [executions])
  // The running one, else the next in line (the list is newest first).
  const activeExecution = activeExecutions.find((execution) => execution.status === 'running') ?? activeExecutions.at(-1) ?? null
  const runProgress = useGraphRunStageProgress(activeExecution, graph, nodeLabels, activeExecutions.length)
  const feed = useGenerationHistoryFeed({ refreshNonce: 0, serviceType: 'comfyui', graphWorkflowId: graphId, publicView, enabled: graphId !== null })

  // The feed has a row per failed run and per new media file; every other finished run gets its row here.
  const title = graph?.name ?? null
  const finishedLogRuns = useMemo<GenerationLogRun[]>(() => listRunsOutsideHistory(executions).map(({ execution, outputs, summary }) => {
    const thumbnailHash = outputs.find((output) => !output.error && output.composite_hash)?.composite_hash
    return {
      id: execution.id,
      status: execution.status === 'cancelled' ? 'cancelled' : 'completed',
      title,
      createdAt: execution.created_date,
      startedAt: execution.started_at,
      completedAt: execution.completed_at,
      thumbnailUrl: thumbnailHash ? graphRunMediaUrl(execution.id, thumbnailHash) : null,
      summary,
      detail: outputs.length > 0 ? <RunOutputList executionId={execution.id} outputs={outputs} labels={nodeLabels} /> : null,
    }
  }), [executions, nodeLabels, title])

  // A finished run lands in the results list: refresh it when the active run goes away.
  const previousActiveExecutionIdRef = useRef<number | null>(null)
  const refreshResults = feed.refreshHistory
  useEffect(() => {
    const previous = previousActiveExecutionIdRef.current
    previousActiveExecutionIdRef.current = activeExecution?.id ?? null
    if (previous !== null && previous !== activeExecution?.id) void refreshResults()
  }, [activeExecution?.id, refreshResults])

  const renderActiveRunCard = (execution: GraphExecutionRecord) => (
    <WorkflowActiveRunCard
      execution={execution}
      selectedGraph={graph}
      nodeLabelOverrides={nodeLabels}
      isCancelling={cancellingExecutionId === execution.id}
      onCancel={onCancel}
    />
  )
  const renderResult = () => (
    <GenerationResultArea
      feed={feed}
      serviceType="comfyui"
      splitPaneScroll={isWideLayout}
      compact={!isWideLayout}
      recentStrip={resolveRecentStripPlacement(presetOf('comfy'))}
      hideQueueJob
      hideScopeActions
      runProgress={runProgress}
      logRuns={[
        ...activeExecutions.map((execution): GenerationLogRun => ({ id: execution.id, status: 'running', title, createdAt: execution.created_date, detail: renderActiveRunCard(execution) })),
        ...finishedLogRuns,
      ]}
    />
  )

  return { feed, activeExecution, finishedLogRuns, renderActiveRunCard, renderResult }
}

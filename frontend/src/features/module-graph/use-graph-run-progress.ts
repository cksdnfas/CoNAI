import { useMemo } from 'react'
import type { GenerationStageProgress } from '@/features/image-generation/components/generation-result-stage'
import { useI18n } from '@/i18n'
import type { GraphExecutionProgress, GraphExecutionRecord, GraphNodeRunState, GraphWorkflowRecord } from '@/lib/api-module-graph'
import { buildNodeDisplayLabelMap, getNodeDisplayLabelFromMap, parseExecutionPlan } from './components/graph-execution-panel-helpers'
import { getGraphExecutionStatusLabel } from './module-graph-shared'
import { useGraphExecutionProgress } from './use-graph-execution-progress'

type NodeProgress = { nodeId: string; label: string; state: 'done' | 'now' | 'failed' | 'skipped' | 'pending' }

const NODE_PROGRESS_STATE: Record<GraphNodeRunState, NodeProgress['state']> = {
  running: 'now',
  completed: 'done',
  reused: 'done',
  skipped: 'skipped',
  failed: 'failed',
  aborted: 'skipped',
}

/** Node-by-node progress from the run's plan order and the node states the server holds for it. */
function buildNodeProgress(detail: GraphExecutionProgress | undefined, graph: GraphWorkflowRecord | null, labelOverrides?: Record<string, string> | null): NodeProgress[] {
  if (!detail) return []
  const plan = parseExecutionPlan(detail.execution.execution_plan)
  const order = plan?.orderedNodeIds?.length ? plan.orderedNodeIds : graph?.graph.nodes.map((node) => node.id) ?? []
  const labelMap = buildNodeDisplayLabelMap(graph)
  return order.map((nodeId) => ({
    nodeId,
    label: getNodeDisplayLabelFromMap(labelMap, nodeId, labelOverrides),
    state: detail.nodes[nodeId] ? NODE_PROGRESS_STATE[detail.nodes[nodeId]] : 'pending',
  }))
}

/** Nodes of one run in plan order; empty until it runs. */
export function useGraphNodeProgress(execution: GraphExecutionRecord | null, graph: GraphWorkflowRecord | null, labelOverrides?: Record<string, string> | null) {
  const detailQuery = useGraphExecutionProgress(execution, execution?.status === 'running')
  const nodes = useMemo(() => buildNodeProgress(detailQuery.data, graph, labelOverrides), [detailQuery.data, graph, labelOverrides])
  const doneCount = nodes.filter((node) => node.state === 'done' || node.state === 'skipped').length
  return { nodes, doneCount }
}

/** The run in progress as the result viewer's progress: the running node, finished of all nodes. */
export function useGraphRunStageProgress(execution: GraphExecutionRecord | null, graph: GraphWorkflowRecord | null, labelOverrides: Record<string, string> | null, count: number): GenerationStageProgress | null {
  const { t, formatNumber } = useI18n()
  const { nodes, doneCount } = useGraphNodeProgress(execution, graph, labelOverrides)
  if (!execution) return null
  const isRunning = execution.status === 'running'
  const runningNode = nodes.find((node) => node.state === 'now')
  return {
    title: (isRunning && !graph?.run_only && runningNode?.label) || getGraphExecutionStatusLabel(execution.status, t),
    detail: isRunning
      ? nodes.length > 0 ? t({ ko: '노드 {done}/{total}', en: 'Nodes {done}/{total}' }, { done: formatNumber(doneCount), total: formatNumber(nodes.length) }) : null
      : execution.queue_position ? t({ ko: '순번 {position}', en: 'position {position}' }, { position: execution.queue_position }) : null,
    percent: isRunning && nodes.length > 0 ? (doneCount / nodes.length) * 100 : null,
    count,
  }
}

import type { GraphExecutionOutput, GraphExecutionRecord, GraphWorkflowRecord } from '@/lib/api-module-graph'

export type ParsedExecutionPlan = {
  orderedNodeIds?: string[]
}

/** A run's stored plan; the active-run card walks its node order. */
export function parseExecutionPlan(value?: string | null): ParsedExecutionPlan | null {
  if (!value) {
    return null
  }

  try {
    return JSON.parse(value) as ParsedExecutionPlan
  } catch {
    return null
  }
}

/** Node-label lookup for one graph. */
export function buildNodeDisplayLabelMap(selectedGraph: GraphWorkflowRecord | null | undefined) {
  return new Map((selectedGraph?.graph.nodes ?? []).map((node) => [node.id, node.label?.trim() ?? ''] as const))
}

/** A node's label: the editor's current one, else the saved one, else its id. */
export function getNodeDisplayLabelFromMap(
  nodeLabelMap: ReadonlyMap<string, string>,
  nodeId: string,
  nodeLabelOverrides?: Record<string, string> | null,
) {
  return nodeLabelOverrides?.[nodeId]?.trim() || nodeLabelMap.get(nodeId) || `노드 ${nodeId}`
}

/** One output as the text a value node shows: strings as they are, other values as JSON. */
export function outputText(value: unknown) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value, null, 2)
}

export type GraphRunOutsideHistory = {
  execution: GraphExecutionRecord
  /** Results with something to show that no history row carries. */
  outputs: GraphExecutionOutput[]
  /** First line of the first text result. */
  summary: string | null
}

/**
 * Finished runs the workflow's history feed has no row for. A failed run and every newly made media file have one,
 * so these are cancelled runs, runs without results, and runs whose results are values or images already in the library.
 */
export function listRunsOutsideHistory(executions: GraphExecutionRecord[]): GraphRunOutsideHistory[] {
  return executions.flatMap((execution) => {
    if (execution.status !== 'completed' && execution.status !== 'cancelled') return []
    const all = execution.outputs ?? []
    const unlisted = all.filter((output) => output.history_id == null)
    if (all.length > 0 && unlisted.length === 0) return []
    const outputs = unlisted.filter((output) => Boolean(output.error || output.composite_hash || outputText(output.value)))
    const text = outputs.map((output) => (output.error || output.composite_hash ? '' : outputText(output.value))).find(Boolean)
    return [{ execution, outputs, summary: text?.split('\n')[0].trim() || null }]
  })
}

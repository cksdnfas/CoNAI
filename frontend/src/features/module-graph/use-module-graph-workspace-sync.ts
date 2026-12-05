import type { Dispatch, SetStateAction } from 'react'
import { useEffect, useMemo, useRef } from 'react'
import { useI18n } from '@/i18n'
import type { GraphExecutionOutput, GraphExecutionRecord, GraphNodeRunState, GraphWorkflowExposedInput } from '@/lib/api-module-graph'
import {
  isFinalResultModule,
  parseHandleId,
  type ModuleGraphEdge,
  type ModuleGraphExecutionStatus,
  type ModuleGraphNode,
} from './module-graph-shared'
import { buildWorkflowRunInputDefaults, deriveWorkflowExposedInputsFromNodes } from './module-graph-workflow-inputs'
import { useGraphExecutionProgress } from './use-graph-execution-progress'

const NODE_STATUS: Record<GraphNodeRunState, ModuleGraphExecutionStatus> = {
  running: 'running',
  completed: 'completed',
  reused: 'completed',
  failed: 'failed',
  // Cut off by a stop node, a cancel or a failure elsewhere: neutral, not a failure of its own.
  aborted: 'skipped',
  skipped: 'skipped',
}

const sameKeys = (current: string[] | undefined, next: string[]) => (current ?? []).join('\u0000') === next.join('\u0000')

/** Keep module-graph workspace input defaults, run feedback, and the canvas's node states and result previews in sync. */
export function useModuleGraphWorkspaceSync({
  workflowView,
  nodes,
  runOnlyInputs,
  executionList,
  edges,
  setWorkflowRunInputValues,
  setWorkflowExposedInputs,
  setNodes,
  showSnackbar,
}: {
  workflowView: 'browse' | 'edit'
  nodes: ModuleGraphNode[]
  /** The run inputs of a workflow the viewer may only run (its nodes are not handed out). */
  runOnlyInputs: GraphWorkflowExposedInput[] | null
  executionList: GraphExecutionRecord[]
  edges: ModuleGraphEdge[]
  setWorkflowRunInputValues: Dispatch<SetStateAction<Record<string, unknown>>>
  setWorkflowExposedInputs: Dispatch<SetStateAction<GraphWorkflowExposedInput[]>>
  setNodes: Dispatch<SetStateAction<ModuleGraphNode[]>>
  showSnackbar: (input: { message: string; tone: 'info' | 'error' }) => void
}) {
  const { t } = useI18n()
  const previousExecutionStatusesRef = useRef<Record<number, GraphExecutionRecord['status']>>({})

  // The canvas shows the workflow's newest run (active, or else the latest finished) and the newest completed run's results.
  const latestRun = executionList[0] ?? null
  const latestRunStates = useGraphExecutionProgress(latestRun, workflowView === 'edit').data?.nodes
  const previewRun = useMemo(() => executionList.find((execution) => execution.status === 'completed') ?? null, [executionList])
  const outputsByNode = useMemo(() => {
    const byNode = new Map<string, GraphExecutionOutput[]>()
    for (const output of previewRun?.outputs ?? []) {
      const list = byNode.get(output.node_id)
      if (list) list.push(output)
      else byNode.set(output.node_id, [output])
    }
    return byNode
  }, [previewRun])

  useEffect(() => {
    const exposedInputs = runOnlyInputs ?? deriveWorkflowExposedInputsFromNodes(nodes, edges)
    const inputDefaults = buildWorkflowRunInputDefaults(exposedInputs)

    setWorkflowExposedInputs(exposedInputs)
    setWorkflowRunInputValues((currentValues) => {
      const nextValues = exposedInputs.reduce<Record<string, unknown>>((acc, inputDefinition) => {
        if (currentValues[inputDefinition.id] !== undefined) {
          acc[inputDefinition.id] = currentValues[inputDefinition.id]
          return acc
        }

        if (inputDefaults[inputDefinition.id] !== undefined) {
          acc[inputDefinition.id] = inputDefaults[inputDefinition.id]
        }
        return acc
      }, {})

      return nextValues
    })
  }, [edges, nodes, runOnlyInputs, setWorkflowExposedInputs, setWorkflowRunInputValues])

  useEffect(() => {
    const previousStatuses = previousExecutionStatusesRef.current

    for (const execution of executionList) {
      const previousStatus = previousStatuses[execution.id]
      if (!previousStatus) {
        continue
      }

      if ((previousStatus === 'queued' || previousStatus === 'running') && execution.status !== previousStatus) {
        if (execution.status === 'completed') {
          showSnackbar({ message: t({ ko: '실행 #{id} 완료.', en: 'Run #{id} completed.' }, { id: execution.id }), tone: 'info' })
        } else if (execution.status === 'failed') {
          showSnackbar({ message: t({ ko: '실행 #{id} 실패.', en: 'Run #{id} failed.' }, { id: execution.id }), tone: 'error' })
        } else if (execution.status === 'cancelled') {
          showSnackbar({ message: t({ ko: '실행 #{id} 취소됨.', en: 'Run #{id} cancelled.' }, { id: execution.id }), tone: 'info' })
        }
      }
    }

    previousExecutionStatusesRef.current = executionList.reduce<Record<number, GraphExecutionRecord['status']>>((acc, execution) => {
      acc[execution.id] = execution.status
      return acc
    }, {})
  }, [executionList, showSnackbar, t])

  // Written onto the nodes only where something differs, so an unchanged canvas keeps its node objects.
  useEffect(() => {
    const connectedInputMap = new Map<string, Set<string>>()
    const connectedOutputMap = new Map<string, Set<string>>()
    for (const edge of edges) {
      const sourcePortKey = parseHandleId(edge.sourceHandle)?.portKey
      const targetPortKey = parseHandleId(edge.targetHandle)?.portKey
      if (sourcePortKey) connectedOutputMap.set(edge.source, (connectedOutputMap.get(edge.source) ?? new Set<string>()).add(sourcePortKey))
      if (targetPortKey) connectedInputMap.set(edge.target, (connectedInputMap.get(edge.target) ?? new Set<string>()).add(targetPortKey))
    }
    // A failed run that kept no node states (server restarted) still says where it stopped.
    const hasStates = latestRunStates !== undefined && Object.keys(latestRunStates).length > 0
    const failedNodeId = !hasStates && latestRun?.status === 'failed' ? latestRun.failed_node_id ?? null : null

    setNodes((currentNodes) => {
      let changed = false
      const nextNodes = currentNodes.map((node) => {
        const state = latestRunStates?.[node.id]
        const executionStatus: ModuleGraphExecutionStatus = state ? NODE_STATUS[state] : failedNodeId === node.id ? 'failed' : 'idle'
        const executionReuseState = state === 'reused' ? ('reused' as const) : null
        const resultOutputs = isFinalResultModule(node.data.module) ? outputsByNode.get(node.id) : undefined
        const connectedInputKeys = Array.from(connectedInputMap.get(node.id) ?? [])
        const connectedOutputKeys = Array.from(connectedOutputMap.get(node.id) ?? [])
        const data = node.data
        if (
          data.executionStatus === executionStatus
          && (data.executionReuseState ?? null) === executionReuseState
          && data.resultOutputs === resultOutputs
          && sameKeys(data.connectedInputKeys, connectedInputKeys)
          && sameKeys(data.connectedOutputKeys, connectedOutputKeys)
        ) {
          return node
        }

        changed = true
        return { ...node, data: { ...data, executionStatus, executionReuseState, resultOutputs, connectedInputKeys, connectedOutputKeys } }
      })
      return changed ? nextNodes : currentNodes
    })
  }, [edges, latestRun?.failed_node_id, latestRun?.status, latestRunStates, nodes, outputsByNode, setNodes])
}

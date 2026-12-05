import type { Dispatch, SetStateAction } from 'react'
import { useCallback, useState } from 'react'
import type { Location } from 'react-router-dom'
import { useUnsavedSettingsGuard } from '@/features/settings/use-unsaved-settings-guard'
import { parseImageGenerationTab } from '@/features/image-generation/image-generation-tabs'
import type { WorkflowValidationIssue } from './module-graph-types'
import type { ModuleGraphEdge, ModuleGraphNode } from './module-graph-shared'

/** A node the canvas centers on; a canvas just coming up does it in place of its first fit. */
export type ModuleGraphFocusRequest = { nodeId: string }

/**
 * Only leaving the workflows tab (another route or tab) is guarded here. Moves inside the tab (graph/edit params, back
 * and forward) go through the workspace, which asks through its own discard confirmation.
 */
function leavesWorkflowsTab(current: Location, next: Location) {
  return current.pathname !== next.pathname || parseImageGenerationTab(new URLSearchParams(current.search).get('tab')) !== parseImageGenerationTab(new URLSearchParams(next.search).get('tab'))
}

/** Own editor navigation, selection, node focus, and unsaved-change blocking for the module-graph page. */
export function useModuleGraphEditorShell({
  nodes,
  workflowView,
  shouldBlockGraphExit,
  confirmMessage,
  selectedNodeId,
  setWorkflowView,
  setNodes,
  setEdges,
  setSelectedNodeId,
  setSelectedEdgeId,
}: {
  nodes: ModuleGraphNode[]
  workflowView: 'browse' | 'edit'
  shouldBlockGraphExit: boolean
  confirmMessage: string
  selectedNodeId: string | null
  setWorkflowView: (value: 'browse' | 'edit') => void
  setNodes: Dispatch<SetStateAction<ModuleGraphNode[]>>
  setEdges: Dispatch<SetStateAction<ModuleGraphEdge[]>>
  setSelectedNodeId: Dispatch<SetStateAction<string | null>>
  setSelectedEdgeId: Dispatch<SetStateAction<string | null>>
}) {
  // The port a check or a publish blocker pointed at stays marked while its node is the selected one.
  const [pointedPort, setPointedPort] = useState<{ nodeId: string; portKey: string } | null>(null)
  const [focusRequest, setFocusRequest] = useState<ModuleGraphFocusRequest | null>(null)
  const clearFocusRequest = useCallback(() => setFocusRequest(null), [])

  const enterWorkflowEditor = useCallback(() => {
    setWorkflowView('edit')
  }, [setWorkflowView])

  const selectNode = useCallback((nodeId: string) => {
    setSelectedNodeId(nodeId)
    setSelectedEdgeId(null)
    setPointedPort(null)
  }, [setSelectedEdgeId, setSelectedNodeId])

  const selectEdge = useCallback((edgeId: string) => {
    setSelectedEdgeId(edgeId)
    setSelectedNodeId(null)
    setPointedPort(null)
  }, [setSelectedEdgeId, setSelectedNodeId])

  const clearSelection = useCallback(() => {
    setSelectedNodeId(null)
    setSelectedEdgeId(null)
    setPointedPort(null)
  }, [setSelectedEdgeId, setSelectedNodeId])

  /** React Flow reports its selection on mount and after each change, at times a step behind; the last report wins. */
  const syncCanvasSelection = useCallback(({ nodes: selectedNodes, edges: selectedEdges }: { nodes: ModuleGraphNode[]; edges: ModuleGraphEdge[] }) => {
    setSelectedNodeId(selectedNodes.length === 1 && selectedEdges.length === 0 ? selectedNodes[0].id : null)
    setSelectedEdgeId(selectedNodes.length === 0 && selectedEdges.length === 1 ? selectedEdges[0].id : null)
  }, [setSelectedEdgeId, setSelectedNodeId])

  /** Select a node, point at one of its ports, and center it on the canvas. */
  const focusNode = useCallback((nodeId: string, portKey?: string) => {
    if (!nodes.some((node) => node.id === nodeId)) {
      return
    }

    // Selected in React Flow too: its next selection report would otherwise drop the node.
    setNodes((current) => current.map((node) => (Boolean(node.selected) === (node.id === nodeId) ? node : { ...node, selected: node.id === nodeId })))
    setEdges((current) => current.map((edge) => (edge.selected ? { ...edge, selected: false } : edge)))
    setSelectedNodeId(nodeId)
    setSelectedEdgeId(null)
    setPointedPort(portKey ? { nodeId, portKey } : null)
    setFocusRequest({ nodeId })
    if (workflowView !== 'edit') {
      setWorkflowView('edit')
    }
  }, [nodes, setEdges, setNodes, setSelectedEdgeId, setSelectedNodeId, setWorkflowView, workflowView])

  const focusValidationIssue = useCallback((issue: WorkflowValidationIssue) => {
    if (issue.nodeId) focusNode(issue.nodeId, issue.portKey)
  }, [focusNode])

  useUnsavedSettingsGuard(shouldBlockGraphExit, confirmMessage, leavesWorkflowsTab)

  return {
    enterWorkflowEditor,
    selectNode,
    selectEdge,
    clearSelection,
    syncCanvasSelection,
    focusNode,
    focusValidationIssue,
    focusRequest,
    clearFocusRequest,
    highlightedPortKey: pointedPort && pointedPort.nodeId === selectedNodeId ? pointedPort.portKey : null,
  }
}

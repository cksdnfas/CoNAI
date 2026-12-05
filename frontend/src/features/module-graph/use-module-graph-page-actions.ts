import type { Dispatch, RefObject, SetStateAction } from 'react'
import type { PublicPageDraft } from '@/features/image-generation/components/comfy-workflow-public-settings'
import { useCallback, useRef } from 'react'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { useI18n } from '@/i18n'
import type { GraphWorkflowExposedInput, GraphWorkflowFolderRecord, GraphWorkflowRecord, GraphWorkflowSummaryRecord, ModuleDefinitionRecord } from '@/lib/api-module-graph'
import type { WorkflowValidationIssue } from './module-graph-types'
import type { ModuleGraphEdge, ModuleGraphNode } from './module-graph-shared'
import { useModuleGraphBrowseActions, type GraphNavigationRevision } from './use-module-graph-browse-actions'
import { useModuleGraphEditorInteractions } from './use-module-graph-editor-interactions'
import { useModuleGraphExecutionActions } from './use-module-graph-execution-actions'
import { applyNodeImageReplacements } from './module-graph-image-values'
import { GRAPH_FIT_VIEW_OPTIONS } from './module-graph-viewport'

/** Own the browse/editor/execution action-hook wiring for the module-graph page. */
export function useModuleGraphPageActions({
  confirmMessage,
  reactFlow,
  isDirty,
  editorRevisionRef,
  graphLoadRequestRef,
  onDirectGraphNavigation,
  workflowView,
  nodes,
  edges,
  modules,
  graphWorkflows,
  graphWorkflowFolders,
  selectedFolderId,
  selectedFolderRecord,
  selectedGraphRecord,
  folderDeleteTarget,
  selectedNode,
  selectedNodeId,
  selectedEdgeId,
  workflowName,
  workflowDescription,
  draftWorkflowFolderId,
  publicPageDraft,
  selectedGraphId,
  editorValidationIssues,
  selectedWorkflowValidationIssues,
  workflowRunInputValues,
  setNodes,
  setEdges,
  setSelectedFolderId,
  setDraftWorkflowFolderId,
  setSelectedGraphId,
  setSelectedNodeId,
  setSelectedEdgeId,
  setWorkflowName,
  setWorkflowDescription,
  setWorkflowExposedInputs,
  setWorkflowRunInputValues,
  setLastSavedSnapshot,
  onEditorGraphReplaced,
  setWorkflowView,
  setIsBrowseManageModalOpen,
  setFolderDeleteTarget,
  refetchModules,
  refetchGraphWorkflowFolders,
  refetchGraphWorkflows,
  refetchGraphExecutions,
  enterWorkflowEditor,
  showSnackbar,
}: {
  confirmMessage: string
  reactFlow: {
    fitView: (options?: { padding?: number; duration?: number }) => Promise<unknown> | unknown
  }
  isDirty: boolean
  editorRevisionRef: RefObject<GraphNavigationRevision>
  graphLoadRequestRef: RefObject<number>
  onDirectGraphNavigation: () => void
  workflowView: 'browse' | 'edit'
  nodes: ModuleGraphNode[]
  edges: ModuleGraphEdge[]
  modules: ModuleDefinitionRecord[]
  graphWorkflows: GraphWorkflowSummaryRecord[]
  graphWorkflowFolders: GraphWorkflowFolderRecord[]
  selectedFolderId: number | null
  selectedFolderRecord: GraphWorkflowFolderRecord | null
  selectedGraphRecord: GraphWorkflowRecord | null
  folderDeleteTarget: GraphWorkflowFolderRecord | null
  selectedNode: ModuleGraphNode | null
  selectedNodeId: string | null
  selectedEdgeId: string | null
  workflowName: string
  workflowDescription: string
  draftWorkflowFolderId: number | null
  publicPageDraft: PublicPageDraft | null
  selectedGraphId: number | null
  editorValidationIssues: WorkflowValidationIssue[]
  selectedWorkflowValidationIssues: WorkflowValidationIssue[]
  workflowRunInputValues: Record<string, unknown>
  setNodes: Dispatch<SetStateAction<ModuleGraphNode[]>>
  setEdges: Dispatch<SetStateAction<ModuleGraphEdge[]>>
  setSelectedFolderId: Dispatch<SetStateAction<number | null>>
  setDraftWorkflowFolderId: Dispatch<SetStateAction<number | null>>
  setSelectedGraphId: Dispatch<SetStateAction<number | null>>
  setSelectedNodeId: Dispatch<SetStateAction<string | null>>
  setSelectedEdgeId: Dispatch<SetStateAction<string | null>>
  setWorkflowName: Dispatch<SetStateAction<string>>
  setWorkflowDescription: Dispatch<SetStateAction<string>>
  setWorkflowExposedInputs: Dispatch<SetStateAction<GraphWorkflowExposedInput[]>>
  setWorkflowRunInputValues: Dispatch<SetStateAction<Record<string, unknown>>>
  setLastSavedSnapshot: Dispatch<SetStateAction<string>>
  /** Another workflow or a fresh draft replaced the editor graph. */
  onEditorGraphReplaced: () => void
  setWorkflowView: Dispatch<SetStateAction<'browse' | 'edit'>>
  setIsBrowseManageModalOpen: Dispatch<SetStateAction<boolean>>
  setFolderDeleteTarget: Dispatch<SetStateAction<GraphWorkflowFolderRecord | null>>
  refetchModules: () => Promise<unknown>
  refetchGraphWorkflowFolders: () => Promise<unknown>
  refetchGraphWorkflows: () => Promise<unknown>
  refetchGraphExecutions: () => Promise<unknown>
  enterWorkflowEditor: () => void
  showSnackbar: (input: { message: string; tone: 'info' | 'error' }) => void
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const editorBaseRevisionRef = useRef<{ id: number; revision: number } | null>(null)
  const onGraphRevisionLoaded = useCallback((id: number, revision: number) => {
    editorBaseRevisionRef.current = { id, revision }
  }, [])

  const confirmDiscardUnsavedChanges = async () => {
    if (workflowView !== 'edit' || !isDirty) {
      return true
    }

    return confirm({
      title: t({ ko: '저장하지 않은 변경', en: 'Unsaved changes' }),
      description: confirmMessage,
      confirmLabel: t({ ko: '변경 버리기', en: 'Discard changes' }),
      tone: 'destructive',
    })
  }

  const {
    isValidConnection,
    handleConnect,
    handleAddModuleNode,
    handleDuplicateNodes,
    handleCopySelectedNodesToClipboard,
    handlePasteNodesFromClipboard,
    handleNodeLabelChange,
    handleNodeVariantChange,
    handleNodeValueChange,
    handleNodeValueClear,
    handleNodeImageChange,
    handleWorkflowRunInputChange,
    handleWorkflowRunInputClear,
    handleWorkflowRunInputImageChange,
    handleAutoLayout,
    handleDisconnectNodeInput,
    handleDisconnectAllNodeConnections,
    handleToggleNodeDisabled,
    handleRemoveNodeById,
    handleRemoveSelectedNode,
    handleRemoveSelectedEdge,
    handleResetCanvas,
    resetEmptyWorkflowDraft: resetWorkflowDraft,
  } = useModuleGraphEditorInteractions({
    nodes,
    edges,
    modules,
    selectedNodeId,
    selectedEdgeId,
    selectedFolderId,
    setNodes,
    setEdges,
    setSelectedGraphId,
    setDraftWorkflowFolderId,
    setSelectedNodeId,
    setSelectedEdgeId,
    setWorkflowName,
    setWorkflowDescription,
    setWorkflowExposedInputs,
    setWorkflowRunInputValues,
    setLastSavedSnapshot,
    onEditorGraphReplaced,
    confirmDiscardUnsavedChanges,
    fitViewAfterAutoLayout: () => {
      requestAnimationFrame(() => {
        void reactFlow.fitView({ ...GRAPH_FIT_VIEW_OPTIONS, duration: 200 })
      })
    },
    showSnackbar,
  })

  const {
    handleLoadGraph,
    handleCreateWorkflow,
    handleCreateWorkflowFolder,
    handleUpdateSelectedFolder,
    handleDeleteSelectedFolder,
    handleConfirmDeleteFolder,
    handleAssignSelectedWorkflowFolder,
    handleEditSelectedWorkflow,
    handleDuplicateSelectedWorkflow,
    handleExportSelectedWorkflow,
    handleImportWorkflowFile,
    handleDeleteSelectedWorkflow,
    handleLeaveWorkflowEditor,
    handleRefreshWorkspace: handleRefreshBrowseWorkspace,
  } = useModuleGraphBrowseActions({
    isDirty,
    editorRevisionRef,
    graphLoadRequestRef,
    onGraphRevisionLoaded,
    onDirectGraphNavigation,
    selectedFolderId,
    selectedFolderRecord,
    selectedGraphRecord,
    folderDeleteTarget,
    workflowView,
    modules,
    graphWorkflows,
    graphWorkflowFolders,
    setNodes,
    setEdges,
    setSelectedFolderId,
    setDraftWorkflowFolderId,
    setSelectedGraphId,
    setSelectedNodeId,
    setSelectedEdgeId,
    setWorkflowName,
    setWorkflowDescription,
    setWorkflowExposedInputs,
    setWorkflowRunInputValues,
    setLastSavedSnapshot,
    onEditorGraphReplaced,
    setWorkflowView,
    setIsBrowseManageModalOpen,
    setFolderDeleteTarget,
    refetchGraphWorkflowFolders,
    refetchGraphWorkflows,
    refetchModules,
    confirmDiscardUnsavedChanges,
    resetWorkflowDraft,
    enterWorkflowEditor,
    showSnackbar,
  })

  const {
    isSavingGraph,
    executingGraphId,
    cancellingExecutionId,
    handleSaveGraph,
    handleExecuteNodeById,
    handleExecuteSelectedNode,
    handleRunSelectedWorkflow,
    handleRerunSelectedGraph,
    handleTestRunCurrentGraph,
    handleCancelSelectedExecution,
  } = useModuleGraphExecutionActions({
    nodes,
    edges,
    workflowName,
    workflowDescription,
    draftWorkflowFolderId,
    publicPageDraft,
    selectedGraphId,
    selectedGraphRecord,
    editorBaseRevisionRef,
    selectedNode,
    editorValidationIssues,
    selectedWorkflowValidationIssues,
    workflowRunInputValues,
    workflowView,
    isDirty,
    onWorkflowNameResolved: setWorkflowName,
    onGraphSelected: setSelectedGraphId,
    onNodeSelected: setSelectedNodeId,
    onEdgeCleared: () => setSelectedEdgeId(null),
    onSnapshotSaved: setLastSavedSnapshot,
    onNodeImagesMoved: (replacements) => setNodes((currentNodes) => applyNodeImageReplacements(currentNodes, replacements)),
    refetchGraphWorkflows,
    refetchGraphExecutions,
    showSnackbar,
  })

  const handleRefreshWorkspace = () =>
    Promise.all([
      refetchModules(),
      handleRefreshBrowseWorkspace(selectedGraphId !== null ? refetchGraphExecutions : undefined),
    ])

  return {
    isValidConnection,
    handleConnect,
    handleAddModuleNode,
    handleDuplicateNodes,
    handleCopySelectedNodesToClipboard,
    handlePasteNodesFromClipboard,
    handleNodeLabelChange,
    handleNodeVariantChange,
    handleNodeValueChange,
    handleNodeValueClear,
    handleNodeImageChange,
    handleWorkflowRunInputChange,
    handleWorkflowRunInputClear,
    handleWorkflowRunInputImageChange,
    handleAutoLayout,
    handleDisconnectNodeInput,
    handleDisconnectAllNodeConnections,
    handleToggleNodeDisabled,
    handleRemoveNodeById,
    handleRemoveSelectedNode,
    handleRemoveSelectedEdge,
    handleResetCanvas,
    handleLoadGraph,
    handleCreateWorkflow,
    handleCreateWorkflowFolder,
    handleUpdateSelectedFolder,
    handleDeleteSelectedFolder,
    handleConfirmDeleteFolder,
    handleAssignSelectedWorkflowFolder,
    handleEditSelectedWorkflow,
    handleDuplicateSelectedWorkflow,
    handleExportSelectedWorkflow,
    handleImportWorkflowFile,
    handleDeleteSelectedWorkflow,
    handleLeaveWorkflowEditor,
    handleRefreshWorkspace,
    isSavingGraph,
    executingGraphId,
    cancellingExecutionId,
    handleSaveGraph,
    handleExecuteNodeById,
    handleExecuteSelectedNode,
    handleRunSelectedWorkflow,
    handleRerunSelectedGraph,
    handleTestRunCurrentGraph,
    handleCancelSelectedExecution,
  }
}

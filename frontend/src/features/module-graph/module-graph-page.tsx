import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { FeaturePermissionNotice } from '@/features/auth/feature-permission-notice'
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ReactFlowProvider, useReactFlow } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { LoadingState } from '@/components/ui/loading-state'
import { EmptyState } from '@/components/ui/empty-state'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { libraryThumbnailUrl } from '@/lib/api-sprite'
import { countStateFromQuery, formatCountDisplay } from '@/lib/count-display'
import { GenerationLogPanel, type GenerationLogRun } from '@/features/image-generation/components/generation-log-panel'
import { GenerationNarrowSplit, type GenerationNarrowView } from '@/features/image-generation/components/generation-narrow-split'
import { GenerationResultArea } from '@/features/image-generation/components/generation-result-area'
import { useGenerationHistoryFeed } from '@/features/image-generation/components/use-generation-history-feed'
import { useGenerationLayout } from '@/features/image-generation/layout/generation-layout-context'
import { resolveRecentStripPlacement } from '@/features/image-generation/layout/generation-layout-ops'
import { IMAGE_GENERATION_GRAPH_EDIT_PARAM, IMAGE_GENERATION_GRAPH_PARAM, parseImageGenerationWorkflowId } from '@/features/image-generation/image-generation-tabs'
import { useI18n } from '@/i18n'
import type { GraphExecutionRecord, GraphWorkflowSummaryRecord } from '@/lib/api-module-graph'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { pageAction, pageChoice, pageObject } from '@/features/codex-chat/page-action-helpers'
import { WorkflowListPanel } from './components/workflow-list-panel'
import { WorkflowRunnerPanel } from './components/workflow-runner-panel'
import { listRunsOutsideHistory } from './components/graph-execution-panel-helpers'
import { RunOutputList } from './components/module-graph-node-card-layouts/node-result-preview'
import { WorkflowActiveRunCard, isActiveGraphExecution } from './components/workflow-active-run-card'
import { ModuleWorkflowEditorView } from './components/module-workflow-editor-view'
import { NodeInspectorPanel } from './components/node-inspector-panel'
import { WorkflowSettingsPanel } from './components/workflow-settings-panel'
import { WorkflowInputFields } from './components/workflow-input-fields'
import { getModuleNodeDisplayLabel } from './module-graph-shared'
import { buildWorkflowRunInputDefaults, deriveWorkflowExposedInputsFromNodes } from './module-graph-workflow-inputs'
import { GRAPH_FIT_VIEW_OPTIONS } from './module-graph-viewport'
import { useModuleGraphPageState } from './use-module-graph-page-state'
import { useModuleGraphPageQueries } from './use-module-graph-page-queries'
import { useModuleGraphPageViewModel } from './use-module-graph-page-view-model'
import { useModuleGraphWorkspaceSync } from './use-module-graph-workspace-sync'
import { useModuleGraphEditorShell } from './use-module-graph-editor-shell'
import { useModuleGraphPageEditorPanels } from './use-module-graph-page-editor-panels'
import { useModuleGraphPageActions } from './use-module-graph-page-actions'
import type { GraphNavigationRevision } from './use-module-graph-browse-actions'
import { useWorkflowChatPage } from './use-workflow-chat-page'
import { useModuleGraphHistory } from './use-module-graph-history'
import { useGraphRunStageProgress } from './use-graph-run-progress'

const ModuleGraphWorkspaceModalsLazy = lazy(async () => {
  const module = await import('./components/module-graph-workspace-modals')
  return { default: module.ModuleGraphWorkspaceModals }
})

/** Fixed bottom slot the generate bar is portalled into on narrow screens (like the provider tabs' sticky bar). */
const WORKFLOW_STICKY_RUN_BAR_SLOT_ID = 'workflow-sticky-run-bar'

type ModuleWorkflowWorkspaceProps = {
  /** Wide layout: the host gives this workspace the remaining height; columns and the editor scroll inside it. */
  isWideLayout: boolean
}

function ModuleWorkflowWorkspaceInner({ isWideLayout }: ModuleWorkflowWorkspaceProps) {
  const { t, formatNumber } = useI18n()
  const { isAdmin, canEdit } = useFeaturePermissions()
  const { showSnackbar } = useSnackbar()
  const reactFlow = useReactFlow()
  const [searchParams, setSearchParams] = useSearchParams()
  const [narrowView, setNarrowView] = useState<GenerationNarrowView>('edit')
  const [quickCreateRequest, setQuickCreateRequest] = useState(0)
  // "Edit in the panel" from a node: the dock opens on the node tab and scrolls to that field.
  const [panelFocus, setPanelFocus] = useState<{ key: string | null; nonce: number } | null>(null)
  const unsavedChangesConfirmMessage = t('module-graph.module.graph.page.you.have.unsaved.changes.continuing.may.discard')
  const {
    editorSessionId,
    workflowName,
    setWorkflowName,
    workflowDescription,
    setWorkflowDescription,
    selectedFolderId,
    setSelectedFolderId,
    draftWorkflowFolderId,
    setDraftWorkflowFolderId,
    draftChildFolderName,
    setDraftChildFolderName,
    draftChildFolderDescription,
    setDraftChildFolderDescription,
    selectedGraphId,
    setSelectedGraphId,
    selectedNodeId,
    setSelectedNodeId,
    selectedEdgeId,
    setSelectedEdgeId,
    selectedValidationPortKey,
    setSelectedValidationPortKey,
    lastSavedSnapshot,
    setLastSavedSnapshot,
    historyEpoch,
    bumpHistoryEpoch,
    workflowView,
    setWorkflowView,
    isCustomNodeManagerOpen,
    setIsCustomNodeManagerOpen,
    isBrowseManageModalOpen,
    setIsBrowseManageModalOpen,
    folderDeleteTarget,
    setFolderDeleteTarget,
    isWorkflowSaveModalOpen,
    setIsWorkflowSaveModalOpen,
    workflowExposedInputs,
    setWorkflowExposedInputs,
    workflowRunInputValues,
    setWorkflowRunInputValues,
    nodes,
    setNodes,
    onNodesChange,
    edges,
    setEdges,
    onEdgesChange,
  } = useModuleGraphPageState()

  const {
    modulesQuery,
    settingsQuery,
    graphWorkflowsQuery,
    graphWorkflowFoldersQuery,
    graphExecutionsQuery,
    modules,
    executionList,
    executionListMeta,
    selectedGraphWorkflow,
    refreshGraphWorkflows,
    reactFlowColorMode,
  } = useModuleGraphPageQueries({ selectedGraphId })

  const {
    currentSnapshot,
    isDirty,
    shouldBlockGraphExit,
    selectedGraphRecord,
    selectedFolderRecord,
    selectedNode,
    selectedEdge,
    editorValidationIssues,
    selectedWorkflowValidationIssues,
    selectedWorkflowCanExecute,
  } = useModuleGraphPageViewModel({
    workflowName,
    workflowDescription,
    nodes,
    edges,
    workflowView,
    lastSavedSnapshot,
    selectedGraphId,
    selectedGraphWorkflow,
    graphWorkflowFolders: graphWorkflowFoldersQuery.data ?? [],
    selectedFolderId,
    modules,
    selectedNodeId,
    selectedEdgeId,
    settings: settingsQuery.data,
    workflowExposedInputs,
    workflowRunInputValues,
  })

  const graphLoadRequestRef = useRef(0)
  const editorRevision: GraphNavigationRevision = {
    snapshot: currentSnapshot, sessionId: editorSessionId, graphId: selectedGraphId, view: workflowView,
    draftFolderId: draftWorkflowFolderId, name: workflowName,
    description: workflowDescription, runInputs: workflowRunInputValues,
  }
  const editorRevisionRef = useRef(editorRevision)
  useLayoutEffect(() => {
    editorRevisionRef.current = editorRevision
  })
  const isHydratedRef = useRef(false)
  const lastWrittenUrlRef = useRef<{ graph: number | null; edit: boolean } | null>(null)
  const isApplyingUrlRef = useRef<number | null>(null)
  const writeUrl = useCallback((graph: number | null, edit: boolean, replace: boolean) => {
    lastWrittenUrlRef.current = { graph, edit }
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (graph === null) next.delete(IMAGE_GENERATION_GRAPH_PARAM)
      else next.set(IMAGE_GENERATION_GRAPH_PARAM, String(graph))
      if (edit) next.set(IMAGE_GENERATION_GRAPH_EDIT_PARAM, '1')
      else next.delete(IMAGE_GENERATION_GRAPH_EDIT_PARAM)
      return next
    }, { replace })
  }, [setSearchParams])
  const restoreCurrentUrl = useCallback(() => {
    const current = editorRevisionRef.current
    const edit = current.view === 'edit'
    const last = lastWrittenUrlRef.current
    if (!last || last.graph !== current.graphId || last.edit !== edit) writeUrl(current.graphId, edit, true)
  }, [writeUrl])
  const onDirectGraphNavigation = useCallback(() => {
    if (isApplyingUrlRef.current === null) return
    isApplyingUrlRef.current = null
    restoreCurrentUrl()
  }, [restoreCurrentUrl])

  useModuleGraphWorkspaceSync({
    workflowView,
    nodes,
    executionList,
    edges,
    setWorkflowRunInputValues,
    setWorkflowExposedInputs,
    setNodes,
    showSnackbar,
  })

  const {
    enterWorkflowEditor,
    focusValidationIssue,
  } = useModuleGraphEditorShell({
    nodes,
    workflowView,
    shouldBlockGraphExit,
    reactFlow,
    confirmMessage: unsavedChangesConfirmMessage,
    setWorkflowView,
    setSelectedNodeId,
    setSelectedEdgeId,
    setSelectedValidationPortKey,
  })

  const {
    isValidConnection,
    handleConnect,
    handleAddModuleNode,
    handleDuplicateNodeById,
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
    handleDisconnectAllNodeConnections,
    handleToggleNodeDisabled,
    handleRemoveNodeById,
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
    isSavingGraph,
    executingGraphId,
    cancellingExecutionId,
    handleSaveGraph,
    handleExecuteNodeById,
    handleRunSelectedWorkflow,
    handleTestRunCurrentGraph,
    handleCancelSelectedExecution,
  } = useModuleGraphPageActions({
    confirmMessage: unsavedChangesConfirmMessage,
    reactFlow,
    isDirty,
    editorRevisionRef,
    graphLoadRequestRef,
    onDirectGraphNavigation,
    workflowView,
    nodes,
    edges,
    modules,
    graphWorkflows: graphWorkflowsQuery.data ?? [],
    graphWorkflowFolders: graphWorkflowFoldersQuery.data ?? [],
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
    selectedGraphId,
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
    onEditorGraphReplaced: bumpHistoryEpoch,
    setWorkflowView,
    setIsBrowseManageModalOpen,
    setFolderDeleteTarget,
    refetchModules: modulesQuery.refetch,
    refetchGraphWorkflowFolders: graphWorkflowFoldersQuery.refetch,
    refetchGraphWorkflows: refreshGraphWorkflows,
    refetchGraphExecutions: graphExecutionsQuery.refetch,
    enterWorkflowEditor,
    showSnackbar,
  })

  const history = useModuleGraphHistory({ nodes, edges, setNodes, setEdges, resetKey: historyEpoch })

  const editNodeInPanel = useCallback((nodeId: string, key?: string) => {
    setSelectedNodeId(nodeId)
    setSelectedEdgeId(null)
    setSelectedValidationPortKey(null)
    setPanelFocus({ key: key ?? null, nonce: Date.now() })
  }, [setSelectedEdgeId, setSelectedNodeId, setSelectedValidationPortKey])

  useWorkflowChatPage({
    enabled: workflowView === 'edit' && !modulesQuery.isLoading && !isSavingGraph && executingGraphId === null && !isWorkflowSaveModalOpen && executionList[0]?.status !== 'running' && executionList[0]?.status !== 'queued',
    dirty: isDirty, currentSnapshot, editorSessionId, selectedGraphId, name: workflowName, description: workflowDescription,
    nodes, edges, modules, runInputs: workflowRunInputValues, setNodes, setEdges,
    setName: setWorkflowName, setDescription: setWorkflowDescription, setRunInputs: setWorkflowRunInputValues, setExposedInputs: setWorkflowExposedInputs, setSelectedNodeId, setSelectedEdgeId,
    canSave: canEdit, save: handleSaveGraph,
  })

  useChatPageRegistration(workflowView === 'browse' ? {
    kind: 'workflow_runner', title: t({ ko: '워크플로 목록', en: 'Workflow browser' }), resourceId: 'workflow-browser', fields: [],
    data: { workflows: (graphWorkflowsQuery.data ?? []).slice(0, 512).map((graph) => ({ id: graph.id, name: graph.name, description: graph.description ?? '' })) },
    actions: graphWorkflowsQuery.data?.length ? [pageAction('workflow.select', t({ ko: '워크플로 선택·편집', en: 'Select or edit workflow' }), t({ ko: '저장된 워크플로를 선택하거나 노드 편집기를 열어.', en: 'Select a saved workflow or open its node editor.' }), pageObject({ id: pageChoice(graphWorkflowsQuery.data.slice(0, 512).map((graph) => graph.id)), mode: pageChoice(['select', 'edit']) }, ['id', 'mode']))] : [],
    apply: () => {}, applyAction: async (_id, args, assertCurrent) => { assertCurrent(); const graph = graphWorkflowsQuery.data?.find((graph) => graph.id === args.id); if (!graph || !(await handleLoadGraph(graph, { openEditor: args.mode === 'edit' }))) throw new Error('워크플로를 불러오지 못했어.') },
  } : null)

  // ------------------------------------------------------------------ URL ⇄ state (?graph=<id>&edit=1)
  const urlGraphId = parseImageGenerationWorkflowId(searchParams.get(IMAGE_GENERATION_GRAPH_PARAM))
  const urlEdit = searchParams.get(IMAGE_GENERATION_GRAPH_EDIT_PARAM) === '1'
  // Apply a URL that this workspace did not write (first load, back/forward). Discard confirmations happen inside the
  // handlers; a cancelled one puts the current state back into the URL.
  const applyUrlState = useCallback(async (graph: number | null, edit: boolean) => {
    const requestId = ++graphLoadRequestRef.current
    isApplyingUrlRef.current = requestId
    const restoreUrlAfterFailure = () => {
      if (graphLoadRequestRef.current === requestId) restoreCurrentUrl()
    }
    try {
      const isEditing = workflowView === 'edit'
      if (graph === null) {
        if (isEditing && !edit) {
          if (!(await handleLeaveWorkflowEditor({ requestId }))) {
            restoreUrlAfterFailure()
            return
          }
          if (graphLoadRequestRef.current !== requestId) return
        } else if (edit && (!isEditing || selectedGraphId !== null)) {
          if (!(await handleCreateWorkflow({ requestId }))) restoreUrlAfterFailure()
          return
        }
        if (!edit) setSelectedGraphId(null)
        return
      }

      if (graph !== selectedGraphId) {
        const loaded = await handleLoadGraph({ id: graph } as GraphWorkflowSummaryRecord, { silent: true, openEditor: edit, requestId })
        if (graphLoadRequestRef.current !== requestId) return
        if (!loaded) {
          restoreUrlAfterFailure()
          return
        }
        if (!edit && isEditing) setWorkflowView('browse')
        return
      }

      if (edit && !isEditing) {
        enterWorkflowEditor()
      } else if (!edit && isEditing && !(await handleLeaveWorkflowEditor({ requestId }))) {
        restoreUrlAfterFailure()
      }
    } finally {
      if (isApplyingUrlRef.current === requestId) isApplyingUrlRef.current = null
    }
  }, [enterWorkflowEditor, handleCreateWorkflow, handleLeaveWorkflowEditor, handleLoadGraph, restoreCurrentUrl, selectedGraphId, setSelectedGraphId, setWorkflowView, workflowView])

  useEffect(() => {
    if (isHydratedRef.current || modulesQuery.isLoading) return
    isHydratedRef.current = true
    lastWrittenUrlRef.current = { graph: urlGraphId, edit: urlEdit }
    if (urlGraphId !== null || urlEdit) void applyUrlState(urlGraphId, urlEdit)
  }, [applyUrlState, modulesQuery.isLoading, urlEdit, urlGraphId])

  // Only a URL change (back/forward, a pasted link) reaches the state, never a re-render with the old URL: the URL this
  // workspace pushes lands a render later than the state that caused it.
  const applyUrlStateRef = useRef(applyUrlState)
  useLayoutEffect(() => {
    applyUrlStateRef.current = applyUrlState
  })
  useLayoutEffect(() => {
    if (!isHydratedRef.current) return
    const last = lastWrittenUrlRef.current
    if (last && last.graph === urlGraphId && last.edit === urlEdit) return
    lastWrittenUrlRef.current = { graph: urlGraphId, edit: urlEdit }
    void applyUrlStateRef.current(urlGraphId, urlEdit)
  }, [urlEdit, urlGraphId])

  const isEditing = workflowView === 'edit'
  useEffect(() => {
    if (!isHydratedRef.current || (isApplyingUrlRef.current !== null && isApplyingUrlRef.current === graphLoadRequestRef.current)) return
    const last = lastWrittenUrlRef.current
    if (last && last.graph === selectedGraphId && last.edit === isEditing) return
    // Opening a workflow or the editor is a step back can return from; saving a new draft only names it.
    writeUrl(selectedGraphId, isEditing, Boolean(last && last.edit && isEditing))
  }, [isEditing, selectedGraphId, writeUrl])

  // ------------------------------------------------------------------ derived bits
  const nodeLabelOverrides = useMemo(() => Object.fromEntries(nodes.map((node) => [node.id, getModuleNodeDisplayLabel(node)])), [nodes])
  const activeExecutions = useMemo(() => executionList.filter((execution) => isActiveGraphExecution(execution.status)), [executionList])
  // The running one, else the next in line (the list is newest first).
  const activeExecution = activeExecutions.find((execution) => execution.status === 'running') ?? activeExecutions.at(-1) ?? null
  const runProgress = useGraphRunStageProgress(activeExecution, selectedGraphRecord, nodeLabelOverrides, activeExecutions.length)
  const { presetOf } = useGenerationLayout()
  const editorExposedInputs = useMemo(() => deriveWorkflowExposedInputsFromNodes(nodes), [nodes])
  const graphs = graphWorkflowsQuery.data ?? []
  const folders = graphWorkflowFoldersQuery.data ?? []
  const runCount = executionListMeta?.total ?? executionList.length

  // One feed of the workflow's runs: the result area beside the inputs and the editor dock's log read the same rows.
  const resultsFeed = useGenerationHistoryFeed({
    refreshNonce: 0,
    serviceType: 'comfyui',
    graphWorkflowId: selectedGraphId,
    enabled: selectedGraphId !== null,
  })

  // The feed has a row per failed run and per new media file; every other finished run gets its row here.
  const workflowTitle = selectedGraphRecord?.name ?? null
  const finishedLogRuns = useMemo<GenerationLogRun[]>(() => listRunsOutsideHistory(executionList).map(({ execution, outputs, summary }) => {
    const thumbnailHash = outputs.find((output) => !output.error && output.composite_hash)?.composite_hash
    return {
      id: execution.id,
      status: execution.status === 'cancelled' ? 'cancelled' : 'completed',
      title: workflowTitle,
      createdAt: execution.created_date,
      startedAt: execution.started_at,
      completedAt: execution.completed_at,
      thumbnailUrl: thumbnailHash ? libraryThumbnailUrl(thumbnailHash) : null,
      summary,
      detail: outputs.length > 0 ? <RunOutputList outputs={outputs} labels={nodeLabelOverrides} /> : null,
    }
  }), [executionList, nodeLabelOverrides, workflowTitle])

  // A finished run lands in the results list: refresh it when the active run goes away.
  const previousActiveExecutionIdRef = useRef<number | null>(null)
  const refreshResults = resultsFeed.refreshHistory
  useEffect(() => {
    const previous = previousActiveExecutionIdRef.current
    previousActiveExecutionIdRef.current = activeExecution?.id ?? null
    if (previous !== null && previous !== activeExecution?.id) void refreshResults()
  }, [activeExecution?.id, refreshResults])

  const browseManageModalTitle = selectedGraphRecord
    ? t('module-graph.module.graph.page.workflow.settings')
    : selectedFolderRecord
      ? t('module-graph.module.graph.page.folder.settings')
      : t('module-graph.module.graph.page.create.folder')

  const { workflowSaveModal, graphCanvas } = useModuleGraphPageEditorPanels({
    workflowView,
    modules,
    graphWorkflowFolders: folders,
    draftWorkflowFolderId,
    draftChildFolderName,
    draftChildFolderDescription,
    selectedGraphRecord,
    executingGraphId,
    nodes,
    edges,
    workflowName,
    workflowDescription,
    isDirty,
    isSavingGraph,
    reactFlowColorMode,
    isWorkflowSaveModalOpen,
    fitViewKey: 1,
    quickCreateRequest,
    onOpenCustomNodeManager: isAdmin ? () => setIsCustomNodeManagerOpen(true) : undefined,
    onCloseWorkflowSaveModal: () => setIsWorkflowSaveModalOpen(false),
    onNodesChange,
    onEdgesChange,
    onDraftWorkflowFolderIdChange: setDraftWorkflowFolderId,
    onDraftChildFolderNameChange: setDraftChildFolderName,
    onDraftChildFolderDescriptionChange: setDraftChildFolderDescription,
    onCreateWorkflowFolder: handleCreateWorkflowFolder,
    onDuplicateNodeById: handleDuplicateNodeById,
    onDisconnectAllNodeConnections: handleDisconnectAllNodeConnections,
    onToggleNodeDisabled: handleToggleNodeDisabled,
    onRemoveNodeById: handleRemoveNodeById,
    onWorkflowNameChange: setWorkflowName,
    onWorkflowDescriptionChange: setWorkflowDescription,
    onSaveGraph: handleSaveGraph,
    onNodeLabelChange: handleNodeLabelChange,
    onNodeVariantChange: handleNodeVariantChange,
    onNodeValueChange: handleNodeValueChange,
    onNodeValueClear: handleNodeValueClear,
    onNodeImageChange: handleNodeImageChange,
    onExecuteNodeById: (nodeId, force) => void handleExecuteNodeById(nodeId, force),
    onEditNodeInPanel: editNodeInPanel,
    onNodeSelect: (nodeId) => {
      setSelectedNodeId(nodeId)
      setSelectedEdgeId(null)
      setSelectedValidationPortKey(null)
    },
    onSelectionChange: ({ nodes: selectedNodes, edges: selectedEdges }) => {
      if (selectedNodes.length === 1 && selectedEdges.length === 0) {
        setSelectedNodeId(selectedNodes[0].id)
        setSelectedEdgeId(null)
        setSelectedValidationPortKey(null)
        return
      }

      if (selectedNodes.length === 0 && selectedEdges.length === 1) {
        setSelectedEdgeId(selectedEdges[0].id)
        setSelectedNodeId(null)
        setSelectedValidationPortKey(null)
        return
      }

      setSelectedNodeId(null)
      setSelectedEdgeId(null)
      setSelectedValidationPortKey(null)
    },
    onEdgeSelect: (edgeId) => {
      setSelectedEdgeId(edgeId)
      setSelectedNodeId(null)
      setSelectedValidationPortKey(null)
    },
    onPaneSelect: () => {
      setSelectedNodeId(null)
      setSelectedEdgeId(null)
      setSelectedValidationPortKey(null)
    },
    onConnect: handleConnect,
    onAddModuleNode: handleAddModuleNode,
    onCopySelection: handleCopySelectedNodesToClipboard,
    onPasteSelection: handlePasteNodesFromClipboard,
    isValidConnection,
    onUndo: history.undo,
    onRedo: history.redo,
    onAutoLayout: handleAutoLayout,
  })

  const openGraph = (graph: GraphWorkflowSummaryRecord) => {
    setNarrowView('edit')
    void handleLoadGraph(graph, { silent: true })
  }

  const renderActiveRunCard = (execution: GraphExecutionRecord) => (
    <WorkflowActiveRunCard
      execution={execution}
      selectedGraph={selectedGraphRecord}
      nodeLabelOverrides={nodeLabelOverrides}
      isCancelling={cancellingExecutionId === execution.id}
      onCancel={(target) => void handleCancelSelectedExecution(target)}
    />
  )

  const modals = (
    <Suspense fallback={null}>
      <ModuleGraphWorkspaceModalsLazy
        workflowView={workflowView}
        isBrowseManageModalOpen={isBrowseManageModalOpen}
        browseManageModalTitle={browseManageModalTitle}
        graphWorkflowFolders={folders}
        selectedGraphRecord={selectedGraphRecord}
        selectedFolderRecord={selectedFolderRecord}
        folderDeleteTarget={folderDeleteTarget}
        isCustomNodeManagerOpen={isCustomNodeManagerOpen}
        onCloseBrowseManage={() => setIsBrowseManageModalOpen(false)}
        onAssignWorkflowFolder={handleAssignSelectedWorkflowFolder}
        onCreateFolder={handleCreateWorkflowFolder}
        onUpdateFolder={(folderId, input) => handleUpdateSelectedFolder(folderId, input)}
        onDeleteFolder={(folderId) => handleDeleteSelectedFolder(folderId)}
        onEditWorkflow={() => {
          setIsBrowseManageModalOpen(false)
          handleEditSelectedWorkflow()
        }}
        onDeleteWorkflow={async () => {
          await handleDeleteSelectedWorkflow()
          setIsBrowseManageModalOpen(false)
        }}
        onCloseFolderDelete={() => setFolderDeleteTarget(null)}
        onConfirmDeleteFolder={(mode) => {
          void handleConfirmDeleteFolder(mode)
        }}
        onCloseCustomNodeManager={() => setIsCustomNodeManagerOpen(false)}
        onRefreshModules={modulesQuery.refetch}
      />
    </Suspense>
  )

  // ------------------------------------------------------------------ editor
  if (workflowView === 'edit') {
    const selectionKey = selectedNodeId ?? selectedEdgeId
    return (
      <>
        <ModuleWorkflowEditorView
          isWideLayout={isWideLayout}
          workflowName={workflowName}
          onWorkflowNameChange={setWorkflowName}
          isDirty={isDirty}
          isNew={selectedGraphId === null}
          isSavingGraph={isSavingGraph}
          isExecuting={executingGraphId !== null}
          nodesCount={nodes.length}
          inputsCount={editorExposedInputs.length}
          runsCount={selectedGraphId !== null ? runCount : 0}
          selectionKey={selectionKey}
          panelFocusNonce={panelFocus?.nonce ?? null}
          graphCanvas={graphCanvas}
          nodePanel={selectedNode || selectedEdge ? (
            <NodeInspectorPanel
              nodes={nodes}
              selectedNode={selectedNode}
              selectedEdge={selectedEdge}
              onNodeLabelChange={handleNodeLabelChange}
              onNodeValueChange={handleNodeValueChange}
              onNodeValueClear={handleNodeValueClear}
              onNodeImageChange={handleNodeImageChange}
              highlightedPortKey={selectedValidationPortKey}
              focusFieldKey={panelFocus?.key ?? null}
              focusNonce={panelFocus?.nonce ?? null}
              showHeader={false}
            />
          ) : null}
          settingsPanel={(
            <WorkflowSettingsPanel
              showName={false}
              workflowName={workflowName}
              workflowDescription={workflowDescription}
              folders={folders}
              folderId={draftWorkflowFolderId}
              onWorkflowNameChange={setWorkflowName}
              onWorkflowDescriptionChange={setWorkflowDescription}
              onFolderChange={setDraftWorkflowFolderId}
            />
          )}
          inputsPanel={editorExposedInputs.length > 0 ? (
            <WorkflowInputFields
              inputDefinitions={editorExposedInputs}
              inputValues={workflowRunInputValues}
              onInputValueChange={handleWorkflowRunInputChange}
              onInputImageChange={handleWorkflowRunInputImageChange}
            />
          ) : (
            <EmptyState size="compact" title={t({ ko: '실행 입력이 없어', en: 'No run inputs' })} />
          )}
          runsPanel={selectedGraphId !== null ? (
            <div className="space-y-3">
              {activeExecution ? renderActiveRunCard(activeExecution) : null}
              <GenerationLogPanel feed={resultsFeed} serviceType="comfyui" headerLeading={<span />} hideScopeActions runs={finishedLogRuns} />
            </div>
          ) : (
            <EmptyState size="compact" title={t({ ko: '아직 실행 기록이 없어', en: 'No runs yet' })} />
          )}
          workflowSaveModal={workflowSaveModal}
          validationIssues={editorValidationIssues}
          onValidationIssueSelect={focusValidationIssue}
          onBack={() => void handleLeaveWorkflowEditor()}
          onAddNode={() => setQuickCreateRequest((value) => value + 1)}
          onAutoLayout={handleAutoLayout}
          canUndo={history.canUndo}
          canRedo={history.canRedo}
          onUndo={history.undo}
          onRedo={history.redo}
          onFitView={() => void reactFlow.fitView({ ...GRAPH_FIT_VIEW_OPTIONS, duration: 200 })}
          onTestRun={() => void handleTestRunCurrentGraph()}
          onRevert={selectedGraphId !== null ? () => {
            void handleLoadGraph({ id: selectedGraphId } as GraphWorkflowSummaryRecord, { openEditor: true })
          } : undefined}
          onSave={() => {
            if (selectedGraphId === null) {
              setIsWorkflowSaveModalOpen(true)
              return
            }
            void handleSaveGraph()
          }}
        />
        {modals}
      </>
    )
  }

  // ------------------------------------------------------------------ browse: the list, or the run form | results
  if (selectedGraphId === null) {
    return (
      <>
        <WorkflowListPanel
          graphs={graphs}
          folders={folders}
          selectedFolderId={selectedFolderId}
          onSelectFolder={setSelectedFolderId}
          onOpenGraph={openGraph}
          onEditGraph={(graph) => handleEditSelectedWorkflow(graph)}
          onDuplicateGraph={(graph) => void handleDuplicateSelectedWorkflow(graph)}
          onExportGraph={(graph) => void handleExportSelectedWorkflow(graph)}
          onMoveGraph={(graph) => {
            void handleLoadGraph(graph, { silent: true }).then((loaded) => {
              if (loaded) setIsBrowseManageModalOpen(true)
            })
          }}
          onDeleteGraph={(graph) => void handleDeleteSelectedWorkflow(graph)}
          onCreateWorkflow={() => void handleCreateWorkflow()}
          onCreateFolder={() => {
            setSelectedFolderId(null)
            setIsBrowseManageModalOpen(true)
          }}
          onImportWorkflow={(file) => void handleImportWorkflowFile(file)}
          onFolderSettings={(folder) => {
            setSelectedFolderId(folder.id)
            setIsBrowseManageModalOpen(true)
          }}
          onDeleteFolder={(folder) => void handleDeleteSelectedFolder(folder.id)}
        />
        {modals}
      </>
    )
  }

  const runningLogRuns: GenerationLogRun[] = activeExecutions.map((execution) => ({
    id: execution.id,
    status: 'running',
    title: workflowTitle,
    createdAt: execution.created_date,
    detail: renderActiveRunCard(execution),
  }))
  // The ComfyUI form's result area: viewer and log over the workflow's own runs.
  const result = (
    <GenerationResultArea
      feed={resultsFeed}
      serviceType="comfyui"
      splitPaneScroll={isWideLayout}
      compact={!isWideLayout}
      recentStrip={resolveRecentStripPlacement(presetOf('comfy'))}
      hideQueueJob
      hideScopeActions
      runProgress={runProgress}
      logRuns={[...runningLogRuns, ...finishedLogRuns]}
    />
  )
  const form = selectedGraphRecord ? (
    <WorkflowRunnerPanel
      key={selectedGraphRecord.id}
      selectedGraph={selectedGraphRecord}
      graphs={graphs}
      folders={folders}
      inputDefinitions={workflowExposedInputs}
      inputValues={workflowRunInputValues}
      isExecuting={executingGraphId !== null}
      canExecute={selectedWorkflowCanExecute}
      validationIssues={selectedWorkflowValidationIssues}
      recentRuns={executionList}
      activeRun={activeExecution}
      blockLayout={isWideLayout ? { result } : undefined}
      compactActionBarContentTargetId={isWideLayout ? undefined : WORKFLOW_STICKY_RUN_BAR_SLOT_ID}
      onInputValueChange={handleWorkflowRunInputChange}
      onInputValueClear={handleWorkflowRunInputClear}
      onInputImageChange={handleWorkflowRunInputImageChange}
      onResetInputs={() => setWorkflowRunInputValues(buildWorkflowRunInputDefaults(workflowExposedInputs))}
      onRefreshRuns={graphExecutionsQuery.refetch}
      onExecute={async (count) => {
        const started = await handleRunSelectedWorkflow(count)
        if (started && !isWideLayout) setNarrowView('result')
        return started
      }}
      onCancelRun={(execution) => void handleCancelSelectedExecution(execution)}
      onBack={() => setSelectedGraphId(null)}
      onSwitchGraph={openGraph}
      onEdit={() => handleEditSelectedWorkflow()}
      onValidationIssueSelect={focusValidationIssue}
    />
  ) : (
    <LoadingState variant="inline" label={t({ ko: '워크플로를 불러오는 중…', en: 'Loading the workflow…' })} />
  )

  if (isWideLayout) {
    return (
      <>
        <div className="flex min-h-0 flex-1 flex-col">{form}</div>
        {modals}
      </>
    )
  }

  const historyTotal = resultsFeed.historyQuery.data?.pages[0]?.total
  const resultCountLabel = historyTotal !== undefined
    ? formatCountDisplay(countStateFromQuery({ total: historyTotal, isError: resultsFeed.historyQuery.isError }), { t, formatNumber }).text
    : null
  return (
    <>
      <GenerationNarrowSplit
        view={narrowView}
        onViewChange={setNarrowView}
        resultLabel={resultCountLabel ? `${t({ ko: '결과', en: 'Result' })} (${resultCountLabel})` : undefined}
        controller={form}
        result={result}
        stickySlotId={WORKFLOW_STICKY_RUN_BAR_SLOT_ID}
        className={narrowView === 'edit' ? 'pb-28' : 'pb-6'}
      />
      {modals}
    </>
  )
}

export function ModuleWorkflowWorkspace({ isWideLayout }: ModuleWorkflowWorkspaceProps) {
  const { canRead } = useFeaturePermissions()
  if (!canRead) return <FeaturePermissionNotice />
  return (
    <ReactFlowProvider>
      <ModuleWorkflowWorkspaceInner isWideLayout={isWideLayout} />
    </ReactFlowProvider>
  )
}

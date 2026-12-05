import { Suspense, lazy, type Dispatch, type SetStateAction } from 'react'
import type { Connection, OnEdgesChange, OnNodesChange } from '@xyflow/react'
import type { GraphWorkflowFolderRecord, GraphWorkflowRecord, ModuleDefinitionRecord } from '@/lib/api-module-graph'
import type { SelectedImageDraft } from '@/features/image-generation/image-generation-shared'
import { ModuleGraphWorkflowSaveModal } from './components/module-graph-workflow-save-modal'
import { ModuleGraphWorkflowSetupFolderPanel } from './components/module-graph-workflow-setup-folder-panel'
import type { ModuleGraphEdge, ModuleGraphNode } from './module-graph-shared'
import type { FlowBounds } from './module-graph-flow'
import type { ModuleGraphFocusRequest } from './use-module-graph-editor-shell'

const ModuleGraphCanvasLazy = lazy(async () => {
  const module = await import('./components/module-graph-canvas')
  return { default: module.ModuleGraphCanvas }
})

function GraphCanvasFallback() {
  return <div className="h-full min-h-[20rem] animate-pulse bg-fill" />
}

/** Build the node editor's canvas and its first-save modal. */
export function useModuleGraphPageEditorPanels({
  workflowView,
  modules,
  graphWorkflowFolders,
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
  fitViewKey,
  quickCreateRequest,
  onOpenCustomNodeManager,
  onCloseWorkflowSaveModal,
  onNodesChange,
  onEdgesChange,
  onDraftWorkflowFolderIdChange,
  onDraftChildFolderNameChange,
  onDraftChildFolderDescriptionChange,
  onCreateWorkflowFolder,
  onDuplicateNodes,
  onDisconnectAllNodeConnections,
  onToggleNodeDisabled,
  onRemoveNodeById,
  onWorkflowNameChange,
  onWorkflowDescriptionChange,
  onSaveGraph,
  onNodeLabelChange,
  onNodeVariantChange,
  onNodeValueChange,
  onNodeValueClear,
  onNodeImageChange,
  onExecuteNodeById,
  onEditNodeInPanel,
  onNodeSelect,
  onEdgeSelect,
  onPaneSelect,
  onSelectionChange,
  focusRequest,
  onFocusRequestDone,
  onConnect,
  onAddModuleNode,
  onCopySelection,
  onPasteSelection,
  isValidConnection,
  onUndo,
  onRedo,
  onAutoLayout,
}: {
  workflowView: 'browse' | 'edit'
  modules: ModuleDefinitionRecord[]
  graphWorkflowFolders: GraphWorkflowFolderRecord[]
  draftWorkflowFolderId: number | null
  draftChildFolderName: string
  draftChildFolderDescription: string
  selectedGraphRecord: GraphWorkflowRecord | null
  executingGraphId: number | null
  nodes: ModuleGraphNode[]
  edges: ModuleGraphEdge[]
  workflowName: string
  workflowDescription: string
  isDirty: boolean
  isSavingGraph: boolean
  reactFlowColorMode: 'light' | 'dark' | 'system'
  isWorkflowSaveModalOpen: boolean
  fitViewKey: string | number | null
  quickCreateRequest: number
  onOpenCustomNodeManager?: () => void
  onCloseWorkflowSaveModal: () => void
  onNodesChange: OnNodesChange<ModuleGraphNode>
  onEdgesChange: OnEdgesChange<ModuleGraphEdge>
  onDraftWorkflowFolderIdChange: (folderId: number | null) => void
  onDraftChildFolderNameChange: Dispatch<SetStateAction<string>>
  onDraftChildFolderDescriptionChange: Dispatch<SetStateAction<string>>
  onCreateWorkflowFolder: (input: { name: string; description?: string; parent_id?: number | null }) => Promise<unknown>
  onDuplicateNodes: (nodeIds: string[]) => void
  onDisconnectAllNodeConnections: (nodeId: string) => void
  onToggleNodeDisabled: (nodeId: string) => void
  onRemoveNodeById: (nodeId: string) => void
  onWorkflowNameChange: (value: string) => void
  onWorkflowDescriptionChange: (value: string) => void
  onSaveGraph: () => Promise<boolean>
  onNodeLabelChange: (nodeId: string, label: string) => void
  onNodeVariantChange: (nodeId: string, variantId: string) => void
  onNodeValueChange: (nodeId: string, portKey: string, value: unknown) => void
  onNodeValueClear: (nodeId: string, portKey: string) => void
  onNodeImageChange: (nodeId: string, portKey: string, image?: SelectedImageDraft) => void
  onExecuteNodeById: (nodeId: string, force: boolean) => void
  /** Select one node and show its panel, focusing one field when given. */
  onEditNodeInPanel: (nodeId: string, key?: string) => void
  onNodeSelect: (nodeId: string) => void
  onEdgeSelect: (edgeId: string) => void
  onPaneSelect: () => void
  onSelectionChange: (selection: { nodes: ModuleGraphNode[]; edges: ModuleGraphEdge[] }) => void
  focusRequest: ModuleGraphFocusRequest | null
  onFocusRequestDone: () => void
  onConnect: (connection: Connection) => void
  onAddModuleNode: (module: ModuleDefinitionRecord, options?: { position?: { x: number; y: number }; bounds?: FlowBounds; connectionStart?: { nodeId: string; handleId: string; handleType: 'source' | 'target' }; inputValues?: Record<string, unknown> }) => void
  onCopySelection: () => Promise<boolean>
  onPasteSelection: (options?: { position?: { x: number; y: number } }) => Promise<boolean>
  isValidConnection: (connection: Connection | ModuleGraphEdge) => boolean
  onUndo: () => void
  onRedo: () => void
  onAutoLayout: () => void
}) {
  const workflowSaveModal = workflowView === 'edit' ? (
    <ModuleGraphWorkflowSaveModal
      open={isWorkflowSaveModalOpen}
      workflowName={workflowName}
      workflowDescription={workflowDescription}
      selectedGraphName={selectedGraphRecord?.name ?? null}
      selectedGraphVersion={selectedGraphRecord?.version ?? null}
      isDirty={isDirty}
      isSavingGraph={isSavingGraph}
      hasNodes={nodes.length > 0}
      folderPanel={(
        <ModuleGraphWorkflowSetupFolderPanel
          folders={graphWorkflowFolders}
          draftWorkflowFolderId={draftWorkflowFolderId}
          draftChildFolderName={draftChildFolderName}
          draftChildFolderDescription={draftChildFolderDescription}
          onSelectFolder={(folderId) => onDraftWorkflowFolderIdChange(folderId)}
          onSelectRoot={() => onDraftWorkflowFolderIdChange(null)}
          onDraftChildFolderNameChange={onDraftChildFolderNameChange}
          onDraftChildFolderDescriptionChange={onDraftChildFolderDescriptionChange}
          onCreateChildFolder={() => {
            void onCreateWorkflowFolder({
              name: draftChildFolderName,
              description: draftChildFolderDescription,
              parent_id: draftWorkflowFolderId,
            }).then(created => {
              if (!created) return
              onDraftChildFolderNameChange(value => value === draftChildFolderName ? '' : value)
              onDraftChildFolderDescriptionChange(value => value === draftChildFolderDescription ? '' : value)
            })
          }}
        />
      )}
      onClose={onCloseWorkflowSaveModal}
      onWorkflowNameChange={onWorkflowNameChange}
      onWorkflowDescriptionChange={onWorkflowDescriptionChange}
      onSave={onSaveGraph}
    />
  ) : null

  const graphCanvas = workflowView === 'edit' ? (
    <Suspense fallback={<GraphCanvasFallback />}>
      <ModuleGraphCanvasLazy
        nodes={nodes}
        edges={edges}
        modules={modules}
        reactFlowColorMode={reactFlowColorMode}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeSelect={onNodeSelect}
        onEdgeSelect={onEdgeSelect}
        onPaneSelect={onPaneSelect}
        onSelectionChange={onSelectionChange}
        focusRequest={focusRequest}
        onFocusRequestDone={onFocusRequestDone}
        onConnect={onConnect}
        onAddModuleNode={onAddModuleNode}
        onCopySelection={onCopySelection}
        onPasteSelection={onPasteSelection}
        onDuplicateNodes={onDuplicateNodes}
        onDisconnectAllNodeConnections={onDisconnectAllNodeConnections}
        onToggleNodeDisabled={onToggleNodeDisabled}
        onRemoveNodeById={onRemoveNodeById}
        isValidConnection={isValidConnection}
        fitViewKey={fitViewKey}
        quickCreateRequest={quickCreateRequest}
        onOpenCustomNodeManager={onOpenCustomNodeManager}
        nodeActions={{
          changeValue: onNodeValueChange,
          clearValue: onNodeValueClear,
          changeLabel: onNodeLabelChange,
          changeVariant: onNodeVariantChange,
          changeImage: onNodeImageChange,
          execute: onExecuteNodeById,
          editInPanel: onEditNodeInPanel,
        }}
        executionLocked={executingGraphId !== null}
        onUndo={onUndo}
        onRedo={onRedo}
        onAutoLayout={onAutoLayout}
      />
    </Suspense>
  ) : null

  return {
    workflowSaveModal,
    graphCanvas,
  }
}

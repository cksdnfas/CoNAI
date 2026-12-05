import { useMemo } from 'react'
import type { GraphWorkflowExposedInput, GraphWorkflowFolderRecord, GraphWorkflowRecord, ModuleDefinitionRecord } from '@/lib/api-module-graph'
import { publicPageDraftOf, publicPagePayload, type PublicPageDraft } from '@/features/image-generation/components/comfy-workflow-public-settings'
import { useI18n } from '@/i18n'
import type { RuntimeWorkflowSettings } from '@/lib/api-settings'
import { buildGraphEditorSnapshot, buildGraphPayload, type ModuleGraphEdge, type ModuleGraphNode } from './module-graph-shared'
import { deriveWorkflowExposedInputsFromNodes } from './module-graph-workflow-inputs'
import { buildWorkflowValidationIssues } from './module-graph-validation'

/** Build the derived view-model state used by the module graph page without changing page behavior. */
export function useModuleGraphPageViewModel({
  workflowName,
  workflowDescription,
  nodes,
  edges,
  workflowView,
  lastSavedSnapshot,
  draftWorkflowFolderId,
  publicPageDraft,
  selectedGraphId,
  selectedGraphWorkflow,
  graphWorkflowFolders,
  selectedFolderId,
  modules,
  selectedNodeId,
  selectedEdgeId,
  settings,
  workflowExposedInputs,
  workflowRunInputValues,
}: {
  workflowName: string
  workflowDescription: string
  nodes: ModuleGraphNode[]
  edges: ModuleGraphEdge[]
  workflowView: 'browse' | 'edit'
  lastSavedSnapshot: string
  draftWorkflowFolderId: number | null
  publicPageDraft: PublicPageDraft | null
  selectedGraphId: number | null
  selectedGraphWorkflow: GraphWorkflowRecord | null
  graphWorkflowFolders: GraphWorkflowFolderRecord[]
  selectedFolderId: number | null
  modules: ModuleDefinitionRecord[]
  selectedNodeId: string | null
  selectedEdgeId: string | null
  settings?: RuntimeWorkflowSettings | null
  workflowExposedInputs: GraphWorkflowExposedInput[]
  workflowRunInputValues: Record<string, unknown>
}) {
  const { t } = useI18n()

  const nodeDerivedWorkflowExposedInputs = useMemo(
    () => deriveWorkflowExposedInputsFromNodes(nodes, edges),
    [edges, nodes],
  )

  const currentSnapshot = useMemo(
    () =>
      buildGraphEditorSnapshot({
        name: workflowName,
        description: workflowDescription,
        nodes,
        edges,
        workflowMetadata: {
          exposed_inputs: nodeDerivedWorkflowExposedInputs,
        },
      }),
    [edges, nodeDerivedWorkflowExposedInputs, nodes, workflowDescription, workflowName],
  )

  // WF-1: 목록에는 그래프 문서가 없다. 선택된 워크플로우의 전체 그래프는 by-id 쿼리 결과에서만 온다.
  const selectedGraphRecord = useMemo(
    () => (selectedGraphId !== null && selectedGraphWorkflow?.id === selectedGraphId ? selectedGraphWorkflow : null),
    [selectedGraphId, selectedGraphWorkflow],
  )
  const savedPublicPage = useMemo(() => publicPageDraftOf(selectedGraphRecord), [selectedGraphRecord])
  const publicPage = publicPageDraft ?? savedPublicPage
  const isSettingsDirty = workflowView === 'edit' && (
    JSON.stringify(publicPagePayload(publicPage)) !== JSON.stringify(publicPagePayload(savedPublicPage))
    || (selectedGraphRecord !== null && draftWorkflowFolderId !== (selectedGraphRecord.folder_id ?? null))
  )
  const isDirty = currentSnapshot !== lastSavedSnapshot || isSettingsDirty
  const shouldBlockGraphExit = workflowView === 'edit' && isDirty
  const selectedFolderRecord = useMemo(() => graphWorkflowFolders.find((folder) => folder.id === selectedFolderId) ?? null, [graphWorkflowFolders, selectedFolderId])
  const moduleDefinitionById = useMemo(() => new Map(modules.map((module) => [module.id, module])), [modules])
  const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes])

  const selectedNode = useMemo(() => selectedNodeId ? nodeById.get(selectedNodeId) ?? null : null, [nodeById, selectedNodeId])
  const selectedEdge = useMemo(() => edges.find((edge) => edge.id === selectedEdgeId) ?? null, [edges, selectedEdgeId])

  const editorValidationIssues = useMemo(
    () =>
      buildWorkflowValidationIssues({
        // The graph a save sends, so the editor checks what the server will run.
        graph: buildGraphPayload(nodes, edges),
        // A missing module's stand-in stays out, so the node shows the error the server refuses a run with.
        modulesById: new Map(nodes.flatMap((node) => (node.data.missingModule ? [] : [[node.data.module.id, node.data.module] as const]))),
        exposedInputs: nodeDerivedWorkflowExposedInputs,
        settings,
        translate: t,
      }),
    [edges, nodeDerivedWorkflowExposedInputs, nodes, settings, t],
  )

  const selectedWorkflowValidationIssues = useMemo(() => {
    if (!selectedGraphRecord || selectedGraphRecord.run_only) {
      return []
    }

    return buildWorkflowValidationIssues({
      graph: selectedGraphRecord.graph,
      modulesById: moduleDefinitionById,
      exposedInputs: workflowExposedInputs,
      runtimeInputValues: workflowRunInputValues,
      settings,
      translate: t,
    })
  }, [moduleDefinitionById, selectedGraphRecord, settings, t, workflowExposedInputs, workflowRunInputValues])

  const selectedWorkflowCanExecute = selectedWorkflowValidationIssues.every((issue) => issue.severity !== 'error')

  return {
    currentSnapshot,
    isDirty,
    publicPage,
    shouldBlockGraphExit,
    selectedGraphRecord,
    selectedFolderRecord,
    selectedNode,
    selectedEdge,
    editorValidationIssues,
    selectedWorkflowValidationIssues,
    selectedWorkflowCanExecute,
  }
}

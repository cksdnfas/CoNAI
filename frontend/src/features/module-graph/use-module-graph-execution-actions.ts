import { useCallback, useRef, useState, type RefObject } from 'react'
import { useI18n } from '@/i18n'
import {
  cancelGraphExecution,
  createGraphWorkflow,
  executeGraphNode,
  executeGraphWorkflow,
  updateGraphWorkflow,
  type GraphExecutionRecord,
  type GraphWorkflowExposedInput,
  type GraphWorkflowRecord,
} from '@/lib/api-module-graph'
import { buildGraphEditorSnapshot, buildGraphPayload, getModuleNodeDisplayLabel, type ModuleGraphEdge, type ModuleGraphNode } from './module-graph-shared'
import { deriveWorkflowExposedInputsFromNodes } from './module-graph-workflow-inputs'
import { findWorkflowRunBlocker } from './module-graph-validation'
import { NEW_WORKFLOW_NAME } from './module-graph-status-labels'
import type { WorkflowValidationIssue } from './module-graph-types'
import { applyNodeImageReplacements, moveNodeImageDataUrlsToLibrary, type NodeImageReplacement } from './module-graph-image-values'
import { buildGraphWorkflowTargetGroupKey, readGenerationTargetGroupPath } from '@/features/groups/generation-target-group-store'
import { publicPagePayload, type PublicPageDraft } from '@/features/image-generation/components/comfy-workflow-public-settings'
import { useGenerationFileName } from '@/features/image-generation/generation-file-name-store'

/** Own graph save and execution actions for the module-graph page. */
export function useModuleGraphExecutionActions({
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
  onWorkflowNameResolved,
  onGraphSelected,
  onNodeSelected,
  onEdgeCleared,
  onSnapshotSaved,
  onNodeImagesMoved,
  refetchGraphWorkflows,
  refetchGraphExecutions,
  showSnackbar,
}: {
  nodes: ModuleGraphNode[]
  edges: ModuleGraphEdge[]
  workflowName: string
  workflowDescription: string
  draftWorkflowFolderId: number | null
  publicPageDraft: PublicPageDraft | null
  selectedGraphId: number | null
  selectedGraphRecord: GraphWorkflowRecord | null
  editorBaseRevisionRef: RefObject<{ id: number; revision: number } | null>
  selectedNode: ModuleGraphNode | null
  editorValidationIssues: WorkflowValidationIssue[]
  selectedWorkflowValidationIssues: WorkflowValidationIssue[]
  workflowRunInputValues: Record<string, unknown>
  workflowView: 'browse' | 'edit'
  isDirty: boolean
  onWorkflowNameResolved: (name: string) => void
  onGraphSelected: (graphId: number) => void
  onNodeSelected: (nodeId: string) => void
  onEdgeCleared: () => void
  onSnapshotSaved: (snapshot: string) => void
  /** Inline images were moved into the library while saving; swap the editor values for their refs. */
  onNodeImagesMoved: (replacements: NodeImageReplacement[]) => void
  refetchGraphWorkflows: () => Promise<unknown>
  refetchGraphExecutions: () => Promise<unknown>
  showSnackbar: (input: { message: string; tone: 'info' | 'error' }) => void
}) {
  const { t, formatNumber } = useI18n()
  const { requestFileName } = useGenerationFileName()
  const [isSavingGraph, setIsSavingGraph] = useState(false)
  const [executingGraphId, setExecutingGraphId] = useState<number | null>(null)
  const [cancellingExecutionId, setCancellingExecutionId] = useState<number | null>(null)
  const pendingSaveRef = useRef<{
    snapshot: string
    promise: Promise<{ graphId: number; created: boolean; name: string } | null>
  } | null>(null)

  /** Persist the current in-editor graph and return the saved workflow identity. */
  const saveCurrentGraph = useCallback(async (options?: { silent?: boolean }, createdGraphId?: number) => {
    const silent = options?.silent === true

    if (nodes.length === 0) {
      if (!silent) {
        showSnackbar({ message: t({ ko: '저장할 노드를 먼저 하나 이상 배치해줘.', en: 'Place at least one node before saving.' }), tone: 'error' })
      }
      return null
    }

    const resolvedName = resolveWorkflowDisplayName(workflowName, selectedGraphRecord?.name, t(NEW_WORKFLOW_NAME))
    // Inline images left from older saves move into the library; the graph keeps their refs.
    const imageReplacements = await moveNodeImageDataUrlsToLibrary(nodes)
    const savedNodes = applyNodeImageReplacements(nodes, imageReplacements)
    const nodeDerivedWorkflowExposedInputs = deriveWorkflowExposedInputsFromNodes(savedNodes, edges)
    const graph = buildGraphPayload(savedNodes, edges, {
      exposed_inputs: nodeDerivedWorkflowExposedInputs,
    })
    const description = workflowDescription.trim() || undefined
    const payload = {
      name: resolvedName,
      description,
      graph,
      folder_id: draftWorkflowFolderId,
      ...(publicPageDraft ? publicPagePayload(publicPageDraft) : {}),
    }

    let graphId: number
    let created: boolean
    let savedRevision: number

    const targetGraphId = selectedGraphId ?? createdGraphId ?? null
    if (targetGraphId !== null) {
      const base = editorBaseRevisionRef.current
      if (!base || base.id !== targetGraphId || !Number.isSafeInteger(base.revision)) {
        throw new Error(t({ ko: '워크플로를 새로 불러와줘.', en: 'Reload the workflow first.' }))
      }
      const updateResult = await updateGraphWorkflow(targetGraphId, { ...payload, description: description ?? null, expected_revision: base.revision })
      graphId = targetGraphId
      created = false
      savedRevision = updateResult.revision

      const pausedScheduleCount = updateResult.schedule_maintenance?.pausedScheduleCount ?? 0
      if (!silent && pausedScheduleCount > 0) {
        showSnackbar({
          message: t({ ko: '워크플로 변경으로 자동 실행 {count}개를 검토 대기 상태로 전환했어. 다시 확인 후 재개해줘.', en: 'The workflow changed, so {count} autoruns now wait for review. Check them and resume.' }, { count: formatNumber(pausedScheduleCount) }),
          tone: 'info',
        })
      }
    } else {
      const createdResult = await createGraphWorkflow(payload)
      graphId = createdResult.id
      created = true
      savedRevision = 1
    }

    editorBaseRevisionRef.current = { id: graphId, revision: savedRevision }
    if (imageReplacements.length > 0) {
      onNodeImagesMoved(imageReplacements)
    }

    const savedSnapshot = buildGraphEditorSnapshot({
      name: resolvedName,
      description: workflowDescription,
      nodes: savedNodes,
      edges,
      workflowMetadata: {
        exposed_inputs: nodeDerivedWorkflowExposedInputs,
      },
    })

    if (resolvedName !== workflowName) {
      onWorkflowNameResolved(resolvedName)
    }
    if (selectedGraphId !== graphId) {
      onGraphSelected(graphId)
    }
    onSnapshotSaved(savedSnapshot)
    await refetchGraphWorkflows()

    return {
      graphId,
      created,
      name: resolvedName,
    }
  }, [draftWorkflowFolderId, publicPageDraft, edges, editorBaseRevisionRef, formatNumber, nodes, onGraphSelected, onNodeImagesMoved, onSnapshotSaved, onWorkflowNameResolved, refetchGraphWorkflows, selectedGraphId, selectedGraphRecord?.name, showSnackbar, t, workflowDescription, workflowName])

  /** Share identical in-flight saves; serialize a newer draft behind the earlier save. */
  const persistCurrentGraph = useCallback(async (options?: { silent?: boolean }) => {
    const snapshot = JSON.stringify({
      graphId: selectedGraphId,
      folderId: draftWorkflowFolderId,
      publicPage: publicPageDraft,
      draft: buildGraphEditorSnapshot({
        name: workflowName,
        description: workflowDescription,
        nodes,
        edges,
        workflowMetadata: {
          exposed_inputs: deriveWorkflowExposedInputsFromNodes(nodes, edges),
        },
      }),
    })
    let createdGraphId: number | undefined
    while (pendingSaveRef.current) {
      const pending = pendingSaveRef.current
      const result = await pending.promise
      if (!result || pending.snapshot === snapshot) return result
      if (selectedGraphId === null) createdGraphId = result.graphId
    }
    const promise = saveCurrentGraph(options, createdGraphId)
    pendingSaveRef.current = { snapshot, promise }
    try {
      return await promise
    } finally {
      if (pendingSaveRef.current?.promise === promise) pendingSaveRef.current = null
    }
  }, [draftWorkflowFolderId, publicPageDraft, edges, nodes, saveCurrentGraph, selectedGraphId, workflowDescription, workflowName])

  /** Save the current graph workflow draft and show one user-facing result message. */
  const handleSaveGraph = useCallback(async () => {
    if (isSavingGraph) {
      return false
    }

    try {
      setIsSavingGraph(true)
      const saveResult = await persistCurrentGraph()
      if (!saveResult) {
        return false
      }

      showSnackbar({
        message: saveResult.created
          ? t({ ko: '새 그래프 워크플로를 저장했어. ({name})', en: 'Saved the new graph workflow. ({name})' }, { name: saveResult.name })
          : t({ ko: '현재 그래프를 업데이트 저장했어. ({name})', en: 'Saved changes to the current graph. ({name})' }, { name: saveResult.name }),
        tone: 'info',
      })
      return true
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '그래프 저장에 실패했어.', en: 'Failed to save the graph.' }), tone: 'error' })
      return false
    } finally {
      setIsSavingGraph(false)
    }
  }, [isSavingGraph, persistCurrentGraph, showSnackbar, t])

  /** Queue a full workflow execution for one saved graph. */
  const handleExecuteGraph = useCallback(async (graphId: number, inputValues?: Record<string, unknown>, { count = 1, fileName }: { count?: number; fileName?: string } = {}) => {
    if (executingGraphId !== null) {
      return false
    }

    try {
      setExecutingGraphId(graphId)
      onGraphSelected(graphId)
      const outputGroupPath = readGenerationTargetGroupPath(buildGraphWorkflowTargetGroupKey(graphId))
      const result = await executeGraphWorkflow(graphId, {
        ...(inputValues ? { input_values: inputValues } : {}),
        ...(outputGroupPath ? { output_group_path: outputGroupPath } : {}),
        ...(fileName ? { file_name: fileName } : {}),
        ...(count > 1 ? { count } : {}),
      })
      await refetchGraphExecutions()
      showSnackbar({
        message: count > 1 ? t({ ko: '워크플로 실행 {count}개를 등록했어. 백그라운드 큐에서 차례로 처리돼.', en: 'Queued {count} workflow runs. They are processed in the background queue.' }, { count: formatNumber(count) }) : t({ ko: '워크플로 실행 요청을 등록했어. 실행 #{id}가 백그라운드 큐에서 처리돼.', en: 'Workflow run requested. Run #{id} will be processed in the background queue.' }, { id: result.executionId }),
        tone: 'info',
      })
      return true
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '워크플로 실행에 실패했어.', en: 'Failed to run the workflow.' }), tone: 'error' })
      return false
    } finally {
      setExecutingGraphId(null)
    }
  }, [executingGraphId, formatNumber, onGraphSelected, refetchGraphExecutions, showSnackbar, t])

  /** Every editor run goes through here: refuse what the server would refuse, or a required run input left empty. */
  const confirmRunnable = useCallback((issues: WorkflowValidationIssue[], inputs: GraphWorkflowExposedInput[], targetNodeId?: string) => {
    const blocker = findWorkflowRunBlocker({ issues, inputs, runInputValues: workflowRunInputValues, edges, targetNodeId })
    if (blocker?.issue) {
      showSnackbar({ message: `${blocker.issue.nodeLabel}: ${blocker.issue.title}`, tone: 'error' })
    } else if (blocker?.input) {
      showSnackbar({ message: t({ ko: "필수 입력 '{label}' 값을 먼저 넣어줘.", en: "Fill in the required input '{label}' first." }, { label: blocker.input.label }), tone: 'error' })
    }
    return blocker === null
  }, [edges, showSnackbar, t, workflowRunInputValues])

  /** Queue execution up to one selected node, auto-saving the graph first when needed. */
  const handleExecuteNodeById = useCallback(async (nodeId: string, forceRerun = false) => {
    const node = nodes.find((candidate) => candidate.id === nodeId)
    if (!node) {
      showSnackbar({ message: t({ ko: '실행할 노드를 찾지 못했어.', en: 'Could not find the node to run.' }), tone: 'error' })
      return
    }

    if (executingGraphId !== null) {
      return
    }

    const editing = workflowView === 'edit'
    if (!confirmRunnable(
      editing ? editorValidationIssues : selectedWorkflowValidationIssues,
      editing ? deriveWorkflowExposedInputsFromNodes(nodes, edges) : selectedGraphRecord?.graph.metadata?.exposed_inputs ?? [],
      nodeId,
    )) {
      return
    }

    try {
      let graphId = selectedGraphId
      let autoSaved = false

      if (workflowView === 'edit' && (selectedGraphId === null || isDirty)) {
        const saveResult = await persistCurrentGraph({ silent: true })
        if (!saveResult) {
          showSnackbar({ message: t({ ko: '선택 노드를 실행하려면 현재 그래프를 먼저 저장할 수 있어야 해.', en: 'The current graph must be savable before running the selected node.' }), tone: 'error' })
          return
        }

        graphId = saveResult.graphId
        autoSaved = true
      }

      if (graphId === null) {
        showSnackbar({ message: t({ ko: '실행할 그래프를 준비하지 못했어.', en: 'Could not prepare the graph to run.' }), tone: 'error' })
        return
      }

      onNodeSelected(nodeId)
      onEdgeCleared()
      setExecutingGraphId(graphId)
      const outputGroupPath = readGenerationTargetGroupPath(buildGraphWorkflowTargetGroupKey(graphId))
      const payload = Object.keys(workflowRunInputValues).length > 0 || forceRerun || outputGroupPath
        ? {
            ...(Object.keys(workflowRunInputValues).length > 0 ? { input_values: workflowRunInputValues } : {}),
            ...(forceRerun ? { force_rerun: true } : {}),
            ...(outputGroupPath ? { output_group_path: outputGroupPath } : {}),
          }
        : undefined
      const result = await executeGraphNode(graphId, nodeId, payload)
      await refetchGraphExecutions()
      const nodeDisplayLabel = getModuleNodeDisplayLabel(node)
      showSnackbar({
        message: forceRerun
          ? (autoSaved
            ? t({ ko: '현재 그래프를 저장한 뒤 강제 재실행 요청을 등록했어. 실행 #{id}는 {node}까지 캐시 없이 다시 처리해.', en: 'Saved the graph and requested a forced rerun. Run #{id} reprocesses up to {node} without cache.' }, { id: result.executionId, node: nodeDisplayLabel })
            : t({ ko: '강제 재실행 요청을 등록했어. 실행 #{id}는 {node}까지 캐시 없이 다시 처리해.', en: 'Forced rerun requested. Run #{id} reprocesses up to {node} without cache.' }, { id: result.executionId, node: nodeDisplayLabel }))
          : (autoSaved
            ? t({ ko: '현재 그래프를 저장한 뒤 선택 노드 실행 요청을 등록했어. 실행 #{id}가 {node}까지 필요한 upstream만 처리해.', en: 'Saved the graph and requested a selected-node run. Run #{id} processes only the upstream needed for {node}.' }, { id: result.executionId, node: nodeDisplayLabel })
            : t({ ko: '선택 노드 실행 요청을 등록했어. 실행 #{id}가 {node}까지 필요한 upstream만 처리해.', en: 'Selected-node run requested. Run #{id} processes only the upstream needed for {node}.' }, { id: result.executionId, node: nodeDisplayLabel })),
        tone: 'info',
      })
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '선택 노드 실행에 실패했어.', en: 'Failed to run the selected node.' }), tone: 'error' })
    } finally {
      setExecutingGraphId(null)
    }
  }, [confirmRunnable, edges, editorValidationIssues, executingGraphId, isDirty, nodes, onEdgeCleared, onNodeSelected, persistCurrentGraph, refetchGraphExecutions, selectedGraphId, selectedGraphRecord, selectedWorkflowValidationIssues, showSnackbar, t, workflowRunInputValues, workflowView])

  /** Execute the currently selected node, optionally forcing a full rerun path. */
  const handleExecuteSelectedNode = useCallback(async (forceRerun = false) => {
    if (!selectedNode) {
      showSnackbar({ message: t({ ko: '먼저 실행할 노드를 하나 선택해줘.', en: 'Select a node to run first.' }), tone: 'error' })
      return
    }

    await handleExecuteNodeById(selectedNode.id, forceRerun)
  }, [handleExecuteNodeById, selectedNode, showSnackbar, t])

  /** Run the currently selected saved workflow after validation and required-input checks. */
  const handleRunSelectedWorkflow = useCallback(async (count = 1) => {
    if (selectedGraphRecord === null) {
      showSnackbar({ message: t({ ko: '먼저 워크플로를 하나 선택해줘.', en: 'Select a workflow first.' }), tone: 'error' })
      return false
    }

    if (!confirmRunnable(selectedWorkflowValidationIssues, selectedGraphRecord.graph.metadata?.exposed_inputs ?? [])) {
      return false
    }

    return await handleExecuteGraph(selectedGraphRecord.id, workflowRunInputValues, { count, fileName: requestFileName })
  }, [confirmRunnable, handleExecuteGraph, requestFileName, selectedGraphRecord, selectedWorkflowValidationIssues, showSnackbar, t, workflowRunInputValues])

  /** Editor "시험 실행": save the draft when needed, then run the whole graph with the inputs tab's values. */
  const handleTestRunCurrentGraph = useCallback(async () => {
    if (executingGraphId !== null || !confirmRunnable(editorValidationIssues, deriveWorkflowExposedInputsFromNodes(nodes, edges))) {
      return
    }

    let graphId = selectedGraphId
    if (selectedGraphId === null || isDirty) {
      try {
        const saveResult = await persistCurrentGraph({ silent: true })
        if (!saveResult) {
          showSnackbar({ message: t({ ko: '실행하려면 그래프를 먼저 저장할 수 있어야 해.', en: 'The graph must be savable before running it.' }), tone: 'error' })
          return
        }
        graphId = saveResult.graphId
      } catch (error) {
        showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '실행 전에 그래프 저장에 실패했어.', en: 'Failed to save the graph before running it.' }), tone: 'error' })
        return
      }
    }

    if (graphId === null) {
      return
    }

    await handleExecuteGraph(graphId, workflowRunInputValues)
  }, [confirmRunnable, edges, editorValidationIssues, executingGraphId, handleExecuteGraph, isDirty, nodes, persistCurrentGraph, selectedGraphId, showSnackbar, t, workflowRunInputValues])

  /** Rerun the active workflow, auto-saving the editor draft first when necessary. */
  const handleRerunSelectedGraph = useCallback(async () => {
    if (executingGraphId !== null) {
      return
    }

    let graphId = selectedGraphId

    if (workflowView === 'edit' && (selectedGraphId === null || isDirty)) {
      try {
        const saveResult = await persistCurrentGraph({ silent: true })
        if (!saveResult) {
          showSnackbar({ message: t({ ko: '재실행하려면 현재 그래프를 먼저 저장할 수 있어야 해.', en: 'The current graph must be savable before rerunning.' }), tone: 'error' })
          return
        }

        graphId = saveResult.graphId
      } catch (error) {
        showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '재실행 전에 그래프 저장에 실패했어.', en: 'Failed to save the graph before rerunning.' }), tone: 'error' })
        return
      }
    }

    if (graphId === null) {
      showSnackbar({ message: t({ ko: '먼저 그래프를 하나 불러와줘.', en: 'Load a graph first.' }), tone: 'error' })
      return
    }

    await handleExecuteGraph(graphId)
  }, [executingGraphId, handleExecuteGraph, isDirty, persistCurrentGraph, selectedGraphId, showSnackbar, t, workflowView])

  /** Cancel one run and refresh the run list. */
  const handleCancelSelectedExecution = useCallback(async (target: GraphExecutionRecord) => {
    const executionId = target.id
    try {
      setCancellingExecutionId(executionId)
      const result = await cancelGraphExecution(executionId)
      await refetchGraphExecutions()
      showSnackbar({ message: result.message, tone: result.success ? 'info' : 'error' })
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '실행 취소에 실패했어.', en: 'Failed to cancel the run.' }), tone: 'error' })
    } finally {
      setCancellingExecutionId(null)
    }
  }, [refetchGraphExecutions, showSnackbar, t])

  return {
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

function resolveWorkflowDisplayName(name: string, fallbackName: string | null | undefined, defaultName: string) {
  const trimmedName = name.trim()
  if (trimmedName.length > 0) {
    return trimmedName
  }

  const trimmedFallbackName = fallbackName?.trim()
  return trimmedFallbackName && trimmedFallbackName.length > 0 ? trimmedFallbackName : defaultName
}

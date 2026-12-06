import { GraphExecutionModel } from '../../models/GraphExecution'
import { type GraphExecutionOutput, type GraphWorkflowNode } from '../../types/moduleGraph'
import { assignGeneratedMediaToGroup } from '../generationTargetGroupService'
import { GroupPathService } from '../groupPathService'
import { HistoryCommandService } from '../historyCommandService'
import { ImageUploadService } from '../imageUploadService'
import { FileDiscoveryService } from '../folderScan/fileDiscoveryService'
import { throwIfExecutionAborted } from './execution-abort'
import { tryPromoteFinalResultArtifactToGenerationHistory } from './final-result-promotion'
import {
  graphRunOwner,
  type ExecutionContext,
  type ParsedModuleDefinition,
} from './shared'

/**
 * 최종 결과를 넣을 이미지 그룹을 정한다. 노드의 그룹 경로가 실행 기본 그룹보다 우선한다.
 * 경로는 없는 그룹을 만들어 가며 해석하고, 잘못된 경로는 노드 실패로 드러낸다.
 */
function resolveFinalResultGroup(context: ExecutionContext, resolvedInputs: Record<string, any>) {
  const rawPath = resolvedInputs.group_path
  if (typeof rawPath === 'string' && rawPath.trim().length > 0) {
    const resolved = GroupPathService.resolveOrCreate(rawPath)
    return { groupId: resolved.groupId, source: 'node' as const, path: resolved.path }
  }

  if (context.outputGroupId) {
    return { groupId: context.outputGroupId, source: 'execution' as const, path: GroupPathService.getPathLabel(context.outputGroupId) }
  }

  return { groupId: null, source: null, path: null }
}

/** Register one upstream artifact as an explicit workflow final result. */
export async function executeFinalResultNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const incomingEdges = context.workflow.graph.edges.filter((edge) => edge.target_node_id === node.id && edge.target_port_key === 'value')

  if (incomingEdges.length === 0) {
    throw new Error('최종 결과 노드는 값 포트에 연결된 업스트림 결과물 1개가 필요해')
  }

  // Only both branches of one IF may meet here (validateGraphTypes); the taken one carries the result.
  const sourceEdge = incomingEdges.find((edge) => context.artifactsByNode.get(edge.source_node_id)?.[edge.source_port_key]) ?? incomingEdges[0]
  const sourceArtifact = context.artifactsByNode.get(sourceEdge.source_node_id)?.[sourceEdge.source_port_key]
  if (!sourceArtifact) {
    context.artifactsByNode.set(node.id, {})
    return
  }

  throwIfExecutionAborted(context, node.id)
  const targetGroup = resolveFinalResultGroup(context, resolvedInputs)

  const promotionResult = await tryPromoteFinalResultArtifactToGenerationHistory({
    executionId: context.executionId,
    workflowId: context.workflow.id,
    workflowName: context.workflow.name,
    finalNodeId: node.id,
    sourceNodeId: sourceEdge.source_node_id,
    sourcePortKey: sourceEdge.source_port_key,
    sourceArtifact,
    fileName: context.fileName,
    owner: graphRunOwner(context),
  })

  // 승격을 기다리는 동안 취소됐다면 결과 기록도 그룹 배정도 남기지 않는다. 이 검사부터 쓰기까지는 await 가 없다.
  throwIfExecutionAborted(context, node.id)

  // 그룹 배정은 위 취소 검사를 통과한 뒤 여기서만 한다. 승격된 행도 큐가 올린 행도 그룹 없이 만들어지므로 그룹도 여기서 기록한다.
  const historyId = 'historyId' in promotionResult && typeof promotionResult.historyId === 'number' ? promotionResult.historyId : null
  if (targetGroup.groupId && historyId) {
    HistoryCommandService.update(historyId, { assigned_group_id: targetGroup.groupId })
  }
  if (targetGroup.groupId && promotionResult.compositeHash) {
    assignGeneratedMediaToGroup(targetGroup.groupId, [promotionResult.compositeHash])
  }

  const output: GraphExecutionOutput = {
    node_id: node.id,
    source_node_id: sourceEdge.source_node_id,
    source_port_key: sourceEdge.source_port_key,
    type: sourceArtifact.type,
  }
  const audioCandidateId = 'audioCandidateId' in promotionResult && typeof promotionResult.audioCandidateId === 'string' ? promotionResult.audioCandidateId : null
  if (promotionResult.compositeHash) {
    output.composite_hash = promotionResult.compositeHash
    output.history_id = 'historyId' in promotionResult && typeof promotionResult.historyId === 'number' ? promotionResult.historyId : null
    // The type of the file the library kept: a promotion or the queue may have re-encoded the source.
    const libraryPath = ImageUploadService.getActiveFilePath(promotionResult.compositeHash)
    output.mime_type = libraryPath ? FileDiscoveryService.getMimeType(libraryPath) : promotionResult.mimeType
    if (targetGroup.groupId) {
      output.group_id = targetGroup.groupId
      if (targetGroup.path) output.group_path = targetGroup.path
    }
  } else if (audioCandidateId) {
    output.audio_candidate_id = audioCandidateId
    output.mime_type = promotionResult.mimeType
  } else if (promotionResult.reason === 'promotion_failed') {
    output.error = ('errorMessage' in promotionResult ? promotionResult.errorMessage : null) || 'Could not save the result to the library'
  } else if (sourceArtifact.storagePath) {
    // Only images, videos and sounds have a library to go to; other files end with the run.
    output.error = 'This kind of file is not kept after the run'
  } else {
    output.value = sourceArtifact.value
  }
  GraphExecutionModel.setOutput(context.executionId, output)

  context.artifactsByNode.set(node.id, {})
}

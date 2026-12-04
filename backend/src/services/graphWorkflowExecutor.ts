import { AuthAccount } from '../models/AuthAccount'
import { GraphExecutionModel } from '../models/GraphExecution'
import { GraphWorkflowModel } from '../models/GraphWorkflow'
import { ModuleDefinitionModel } from '../models/ModuleDefinition'
import { getIncomingArtifacts, resolveNodeInputs } from './graph-workflow-executor/artifacts'
import { setGraphNodeRunState } from './graph-workflow-executor/node-progress'
import { beginGraphRun, endGraphRun, findReusableGraphNodeOutputs } from './graph-workflow-executor/reuse-cache'
import { HistoryCommandService } from './historyCommandService'
import { materializeLibraryImageInputs } from './workflowInputImages'
import { executeComfyModule } from './graph-workflow-executor/execute-comfy'
import { executeCustomJsModule } from './graph-workflow-executor/execute-custom-js'
import { executeNaiModule } from './graph-workflow-executor/execute-nai'
import { executeCodexImageGenerationNode } from './graph-workflow-executor/system-codex-operations'
import { executeSystemModule } from './graph-workflow-executor/execute-system'
import { normalizeMiniMaxDirectorLegacyGraphEdges } from './moduleDefinitions/minimaxDirectorPorts'
import {
  applyWorkflowRuntimeInputs,
  buildRuntimeInputSignature,
  parseGraphWorkflowRecord,
  parseModuleDefinition,
  GraphWorkflowStoppedError,
  getExecutionGraphIndex,
  resolveSystemOperationKey,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './graph-workflow-executor/shared'
import { buildExecutionOrder, validateGraphTypes, validateRequiredInputs } from './graph-workflow-executor/validate'
import {
  createExecutionAbortHandle,
  isGraphCancellationError,
  registerExecutionAbortHandle,
  unregisterExecutionAbortHandle,
  GraphAbortError,
} from './graph-workflow-executor/execution-abort'
import { runReadyGraphNodes, type GraphNodeThrottleLane } from './graph-workflow-executor/node-scheduler'

/** Execute a saved module graph workflow from validation through node engines. */
type GraphExecutionPlan = {
  orderedNodeIds: string[]
  targetNodeId?: string | null
  runtimeInputSignature?: string | null
  runtimeInputValues?: Record<string, unknown>
  forceRerun?: boolean
  reusedNodeIds?: string[]
  outputGroupId?: number | null
}

const VOLATILE_SYSTEM_OPERATION_KEYS = new Set([
  'system.random_text_choice',
  'system.apply_wildcards',
  'system.random_prompt_from_group',
  'system.random_image_from_library',
  'system.random_video_from_library',
])

function buildNodeOutputKey(nodeId: string, portKey: string) {
  return `${nodeId}:${portKey}`
}

function buildNodeDependencies(graph: { edges: Array<{ source_node_id: string; target_node_id: string }> }, orderedNodeIds: string[]) {
  const executableNodeIds = new Set(orderedNodeIds)
  const dependenciesByNode = new Map<string, Set<string>>()

  for (const nodeId of orderedNodeIds) {
    dependenciesByNode.set(nodeId, new Set<string>())
  }

  for (const edge of graph.edges) {
    if (!executableNodeIds.has(edge.source_node_id) || !executableNodeIds.has(edge.target_node_id)) {
      continue
    }

    dependenciesByNode.get(edge.target_node_id)?.add(edge.source_node_id)
  }

  return dependenciesByNode
}

function isVolatileSystemModule(moduleDefinition: { engine_type: string; internal_fixed_values?: Record<string, any>; template_defaults?: Record<string, any> }) {
  if (moduleDefinition.engine_type !== 'system') {
    return false
  }

  const operationKey = resolveSystemOperationKey(moduleDefinition)
  return Boolean(operationKey && VOLATILE_SYSTEM_OPERATION_KEYS.has(operationKey))
}

/** Collect volatile nodes and their downstream dependents so partial runs do not reuse stale random outputs. */
function collectVolatileAffectedNodeIds(params: {
  graph: { edges: Array<{ source_node_id: string; target_node_id: string }> }
  orderedNodeIds: string[]
  moduleByNodeId: ReadonlyMap<string, ParsedModuleDefinition>
}) {
  const orderedNodeIdSet = new Set(params.orderedNodeIds)
  const adjacency = new Map<string, string[]>()
  const affectedNodeIds = new Set<string>()

  for (const nodeId of params.orderedNodeIds) {
    adjacency.set(nodeId, [])
    const moduleDefinition = params.moduleByNodeId.get(nodeId)
    if (moduleDefinition && isVolatileSystemModule(moduleDefinition)) {
      affectedNodeIds.add(nodeId)
    }
  }

  for (const edge of params.graph.edges) {
    if (orderedNodeIdSet.has(edge.source_node_id) && orderedNodeIdSet.has(edge.target_node_id)) {
      adjacency.get(edge.source_node_id)?.push(edge.target_node_id)
    }
  }

  const pendingNodeIds = Array.from(affectedNodeIds)
  while (pendingNodeIds.length > 0) {
    const nodeId = pendingNodeIds.pop() as string
    for (const nextNodeId of adjacency.get(nodeId) ?? []) {
      if (!affectedNodeIds.has(nextNodeId)) {
        affectedNodeIds.add(nextNodeId)
        pendingNodeIds.push(nextNodeId)
      }
    }
  }

  return affectedNodeIds
}

function isExternalGenerationModule(moduleDefinition: { engine_type: string; internal_fixed_values?: Record<string, any>; template_defaults?: Record<string, any> }) {
  if (moduleDefinition.engine_type === 'comfyui' || moduleDefinition.engine_type === 'codex' || moduleDefinition.engine_type === 'nai') {
    return true
  }

  if (moduleDefinition.engine_type !== 'system') {
    return false
  }

  const operationKey = resolveSystemOperationKey(moduleDefinition)
  return operationKey === 'system.generate_image_nai' || operationKey === 'system.generate_image_codex' || operationKey === 'system.generate_image_api'
}

function getNodeThrottleLane(moduleDefinition: { engine_type: string; internal_fixed_values?: Record<string, any>; template_defaults?: Record<string, any> }): GraphNodeThrottleLane | null {
  return isExternalGenerationModule(moduleDefinition) ? 'external_generation' : null
}

function isIfBranchModule(moduleDefinition: { internal_fixed_values?: Record<string, any>; template_defaults?: Record<string, any> }) {
  return resolveSystemOperationKey(moduleDefinition) === 'system.logic_if_branch'
}

function findInactiveBranchInputReasons(context: ExecutionContext, nodeId: string) {
  const { nodeById, edgesByTarget } = getExecutionGraphIndex(context)
  return (edgesByTarget.get(nodeId) ?? [])
    .flatMap((edge) => {
      if (context.skippedNodeIds?.has(edge.source_node_id)) {
        return [{ ...edge, reason: 'source_node_skipped' }]
      }

      if (context.disabledOutputPorts?.has(buildNodeOutputKey(edge.source_node_id, edge.source_port_key))) {
        return [{ ...edge, reason: 'source_output_disabled' }]
      }

      const sourceNode = nodeById.get(edge.source_node_id)
      const sourceModule = sourceNode ? context.modulesById.get(sourceNode.module_id) : null
      const sourceArtifacts = context.artifactsByNode.get(edge.source_node_id)
      if (sourceModule && isIfBranchModule(sourceModule) && sourceArtifacts && !sourceArtifacts[edge.source_port_key]) {
        return [{ ...edge, reason: 'inactive_if_branch' }]
      }

      return []
    })
}

function markNodeOutputsSkipped(
  context: ExecutionContext,
  nodeId: string,
  moduleDefinition: { output_ports: Array<{ key: string }> },
) {
  context.skippedNodeIds?.add(nodeId)
  for (const port of moduleDefinition.output_ports) {
    context.disabledOutputPorts?.add(buildNodeOutputKey(nodeId, port.key))
  }
}

function accountTypeOf(accountId: number | null | undefined) {
  return accountId == null ? null : AuthAccount.findById(accountId)?.account_type ?? null
}

/** A failed run leaves one failed row in the generation history, so the workflow's log lists it beside its results. */
export function recordFailedGraphRun(run: {
  executionId: number
  workflowId: number
  workflowName: string
  errorMessage: string
  requestedByAccountId?: number | null
}) {
  try {
    HistoryCommandService.create({
      service_type: 'comfyui',
      generation_status: 'failed',
      graph_workflow_id: run.workflowId,
      graph_execution_id: run.executionId,
      workflow_name: run.workflowName,
      error_message: run.errorMessage,
      requested_by_account_id: run.requestedByAccountId ?? undefined,
      requested_by_account_type: accountTypeOf(run.requestedByAccountId) ?? undefined,
    })
  } catch (error) {
    console.warn(`⚠️ Failed to record failed graph execution ${run.executionId} in history:`, error instanceof Error ? error.message : error)
  }
}

export class GraphWorkflowExecutor {
  static async execute(workflowId: number, options?: {
    executionId?: number
    runtimeInputValues?: Record<string, unknown>
    targetNodeId?: string
    forceRerun?: boolean
    shouldCancel?: () => boolean
    /** 최종 결과를 넣을 기본 이미지 그룹 */
    outputGroupId?: number | null
    /** The stored-file name typed on the run screen. */
    fileName?: string
    /** The account that started the run (null: scheduled, or no accounts configured). */
    requestedByAccountId?: number | null
  }) {
    const workflowRecord = GraphWorkflowModel.findById(workflowId)
    if (!workflowRecord) {
      throw new Error('Graph workflow not found')
    }

    const workflow = parseGraphWorkflowRecord(workflowRecord)
    const exposedInputs = workflow.graph.metadata?.exposed_inputs ?? []
    const runtimeInputValues = options?.runtimeInputValues ?? {}
    workflow.graph = applyWorkflowRuntimeInputs(workflow.graph, exposedInputs, runtimeInputValues)

    const moduleIds = [...new Set(workflow.graph.nodes.map(node => node.module_id))]
    const modulesById = new Map(ModuleDefinitionModel.findByIds(moduleIds).map(row => [row.id, parseModuleDefinition(row)]))
    for (const id of moduleIds) {
      if (!modulesById.has(id)) throw new Error(`Module definition ${id} not found`)
    }
    workflow.graph = normalizeMiniMaxDirectorLegacyGraphEdges(workflow.graph, modulesById)
    validateGraphTypes(workflow.graph, modulesById)
    const moduleByNodeId = new Map(workflow.graph.nodes.map((node) => {
      const moduleDefinition = modulesById.get(node.module_id)
      if (!moduleDefinition) {
        throw new Error(`Module definition ${node.module_id} not found`)
      }
      return [node.id, moduleDefinition] as const
    }))
    const targetNodeId = options?.targetNodeId
    const forceRerun = options?.forceRerun === true
    const orderedNodeIds = buildExecutionOrder(workflow.graph, targetNodeId)
    const runtimeInputSignature = buildRuntimeInputSignature(runtimeInputValues)
    // Only a selected-node run reuses earlier outputs. Random nodes and everything downstream of them always run again.
    let reusedArtifactsByNode = new Map<string, Record<string, RuntimeArtifact>>()
    if (targetNodeId && !forceRerun) {
      const volatileAffectedNodeIds = collectVolatileAffectedNodeIds({ graph: workflow.graph, orderedNodeIds, moduleByNodeId })
      reusedArtifactsByNode = findReusableGraphNodeOutputs(
        workflow.id,
        workflow.version,
        runtimeInputSignature,
        orderedNodeIds.filter((nodeId) => nodeId !== targetNodeId && !volatileAffectedNodeIds.has(nodeId)),
      )
    }
    const executionPlan: GraphExecutionPlan = {
      orderedNodeIds,
      targetNodeId: targetNodeId ?? null,
      runtimeInputSignature,
      runtimeInputValues,
      forceRerun,
      reusedNodeIds: [...reusedArtifactsByNode.keys()],
      outputGroupId: options?.outputGroupId ?? null,
    }
    const runSummary = { orderedNodeIds, targetNodeId: targetNodeId ?? null }

    const executionPlanJson = JSON.stringify(executionPlan)
    let executionId: number
    if (options?.executionId !== undefined) {
      executionId = options.executionId
      if (!GraphExecutionModel.update(executionId, { execution_plan: executionPlanJson })) {
        // The workflow may have been deleted between the queue claiming this run and it starting.
        if (options.shouldCancel?.()) return { executionId, status: 'cancelled' as const, ...runSummary }
        throw new Error('Execution not found')
      }
    } else {
      executionId = GraphExecutionModel.create({
        graph_workflow_id: workflow.id,
        graph_version: workflow.version,
        status: 'running',
        execution_plan: executionPlanJson,
        requested_by_account_id: options?.requestedByAccountId ?? null,
      })
    }

    let failedNodeIdHint: string | null = null
    let terminalStatusWritten = false
    let completedOutputs: Map<string, Record<string, RuntimeArtifact>> | null = null
    const abortHandle = createExecutionAbortHandle(executionId)

    // 종료 상태는 실행당 한 번만 쓴다. 드레인을 넘긴 고아 노드나 큐 백스톱이 확정된 결과를 되돌리지 못하게 한다.
    const finalizeExecutionStatus = (
      status: 'completed' | 'cancelled' | 'failed',
      errorMessage?: string | null,
      failedNodeId?: string | null,
    ) => {
      if (terminalStatusWritten) {
        console.warn(`⚠️ Ignored duplicate terminal status write for graph execution ${executionId}: ${status}`)
        return false
      }

      terminalStatusWritten = true
      return GraphExecutionModel.updateStatusIfActive(executionId, status, errorMessage ?? null, failedNodeId ?? null)
    }

    // No await sits between the reuse lookup above and this, so the reused files cannot be removed in between.
    beginGraphRun(workflow.id)
    try {
      // 실행 컨텍스트는 지역 변수라 외부에서 도달할 수 없다. abort 핸들만 레지스트리에 올려 두고 finally 에서 해제한다.
      registerExecutionAbortHandle(abortHandle)

      const context: ExecutionContext = {
        executionId,
        workflow,
        modulesById,
        // A copy: this run must not change what is kept for reuse unless it completes.
        artifactsByNode: new Map(reusedArtifactsByNode),
        disabledOutputPorts: new Set<string>(),
        skippedNodeIds: new Set<string>(),
        signal: abortHandle.signal,
        abort: abortHandle.abort,
        getAbortReason: abortHandle.getReason,
        // 기존 폴링 소비처(queue-wait, codexMessageService)를 그대로 살리려고 signal 과 OR 로 합성한다.
        shouldCancel: () => abortHandle.signal.aborted || options?.shouldCancel?.() === true,
        outputGroupId: options?.outputGroupId ?? null,
        fileName: options?.fileName,
        requestedByAccountId: options?.requestedByAccountId ?? null,
        requestedByAccountType: accountTypeOf(options?.requestedByAccountId),
      }

      const { nodeById } = getExecutionGraphIndex(context)
      const dependenciesByNode = buildNodeDependencies(workflow.graph, orderedNodeIds)
      await runReadyGraphNodes({
        orderedNodeIds,
        dependenciesByNode,
        signal: abortHandle.signal,
        abort: abortHandle.abort,
        shouldCancel: options?.shouldCancel,
        getNodeThrottleLane: (nodeId) => {
          const moduleDefinition = moduleByNodeId.get(nodeId)
          return moduleDefinition ? getNodeThrottleLane(moduleDefinition) : null
        },
        executeNode: async (nodeId) => {
          try {
            const node = nodeById.get(nodeId)
            if (!node) {
              throw new Error(`Node ${nodeId} not found during execution`)
            }

            const moduleDefinition = moduleByNodeId.get(nodeId)
            if (!moduleDefinition) {
              throw new Error(`Module ${node.module_id} not found during execution`)
            }

            if (node.disabled === true || findInactiveBranchInputReasons(context, node.id).length > 0) {
              markNodeOutputsSkipped(context, node.id, moduleDefinition)
              setGraphNodeRunState(executionId, node.id, 'skipped')
              return
            }

            if (reusedArtifactsByNode.has(node.id)) {
              setGraphNodeRunState(executionId, node.id, 'reused')
              return
            }

            setGraphNodeRunState(executionId, node.id, 'running')

            const incomingArtifacts = await getIncomingArtifacts(context, node.id)
            const resolvedInputs = await materializeLibraryImageInputs(
              moduleDefinition.engine_type,
              moduleDefinition.exposed_inputs,
              resolveNodeInputs(node, moduleDefinition, incomingArtifacts),
            )

            validateRequiredInputs(node, moduleDefinition, resolvedInputs)

            if (moduleDefinition.engine_type === 'nai') {
              await executeNaiModule(context, node, moduleDefinition, resolvedInputs)
            } else if (moduleDefinition.engine_type === 'codex') {
              await executeCodexImageGenerationNode(context, node, moduleDefinition, resolvedInputs)
            } else if (moduleDefinition.engine_type === 'comfyui') {
              await executeComfyModule(context, node, moduleDefinition, resolvedInputs)
            } else if (moduleDefinition.engine_type === 'system') {
              await executeSystemModule(context, node, moduleDefinition, resolvedInputs)
            } else if (moduleDefinition.engine_type === 'custom_js') {
              await executeCustomJsModule(context, node, moduleDefinition, resolvedInputs)
            } else {
              throw new Error(`Unsupported module engine type: ${moduleDefinition.engine_type}`)
            }

            setGraphNodeRunState(executionId, node.id, 'completed')
          } catch (error) {
            // With parallel nodes, the first failure's message is what gets persisted; keep its hint.
            // Siblings killed by that first failure raise GraphAbortError, so they must not steal the hint.
            if (failedNodeIdHint === null && !(error instanceof GraphAbortError)) {
              failedNodeIdHint = nodeId
            }
            setGraphNodeRunState(executionId, nodeId, error instanceof GraphAbortError ? 'aborted' : 'failed')
            throw error
          }
        },
      })

      completedOutputs = context.artifactsByNode
      finalizeExecutionStatus('completed')
      return { executionId, status: 'completed' as const, ...runSummary }
    } catch (error) {
      if (isGraphCancellationError(error) || error instanceof GraphWorkflowStoppedError) {
        const stoppedReason = error instanceof GraphWorkflowStoppedError ? error.reason ?? null : null
        finalizeExecutionStatus('cancelled', stoppedReason, failedNodeIdHint)
        return { executionId, status: 'cancelled' as const, ...runSummary }
      }

      const errorMessage = error instanceof Error ? error.message : 'Unknown execution error'
      if (finalizeExecutionStatus('failed', errorMessage, failedNodeIdHint)) {
        recordFailedGraphRun({
          executionId,
          workflowId: workflow.id,
          workflowName: workflow.name,
          errorMessage,
          requestedByAccountId: options?.requestedByAccountId,
        })
      }
      throw error
    } finally {
      // The abort registry is module-level; release it here so no execution id leaks.
      unregisterExecutionAbortHandle(executionId)
      endGraphRun({
        workflowId: workflow.id,
        executionId,
        graphVersion: workflow.version,
        inputSignature: runtimeInputSignature,
        outputs: completedOutputs,
      })
      GraphExecutionModel.pruneFinished(workflow.id)
    }
  }
}

import { findGraphNodeMeta } from '@conai/shared'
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
import type { GraphWorkflowDocument, GraphWorkflowEdge } from '../types/moduleGraph'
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

export const RUNNING_EXECUTION_RESTART_MESSAGE = 'Backend restarted while this graph execution was running. Re-run is required.'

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

function buildNodeOutputKey(nodeId: string, portKey: string) {
  return `${nodeId}:${portKey}`
}

function buildNodeDependencies(graph: GraphWorkflowDocument, orderedNodeIds: string[]) {
  const executableNodeIds = new Set(orderedNodeIds)
  // A disabled node is only marked skipped, so it waits for nothing (links into it may even close a cycle).
  const disabledNodeIds = new Set(graph.nodes.filter((node) => node.disabled === true).map((node) => node.id))
  const dependenciesByNode = new Map<string, Set<string>>()

  for (const nodeId of orderedNodeIds) {
    dependenciesByNode.set(nodeId, new Set<string>())
  }

  for (const edge of graph.edges) {
    if (!executableNodeIds.has(edge.source_node_id) || !executableNodeIds.has(edge.target_node_id) || disabledNodeIds.has(edge.target_node_id)) {
      continue
    }

    dependenciesByNode.get(edge.target_node_id)?.add(edge.source_node_id)
  }

  return dependenciesByNode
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
    if (moduleDefinition && findGraphNodeMeta(moduleDefinition)?.volatile) {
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

function getNodeThrottleLane(moduleDefinition: ParsedModuleDefinition): GraphNodeThrottleLane | null {
  return findGraphNodeMeta(moduleDefinition)?.lane ? 'external_generation' : null
}

function isBranchModule(moduleDefinition: { internal_fixed_values?: Record<string, any>; template_defaults?: Record<string, any> }) {
  const operationKey = resolveSystemOperationKey(moduleDefinition)
  return operationKey === 'system.logic_if_branch' || operationKey === 'system.logic_switch'
}

/** An edge that will never deliver: its source was skipped, or it leaves an IF branch that was not taken. */
function isDeadEdge(context: ExecutionContext, edge: GraphWorkflowEdge) {
  if (context.skippedNodeIds?.has(edge.source_node_id) || context.disabledOutputPorts?.has(buildNodeOutputKey(edge.source_node_id, edge.source_port_key))) {
    return true
  }

  const sourceNode = getExecutionGraphIndex(context).nodeById.get(edge.source_node_id)
  const sourceModule = sourceNode ? context.modulesById.get(sourceNode.module_id) : null
  const sourceArtifacts = context.artifactsByNode.get(edge.source_node_id)
  // A reused IF or Switch node kept only the branch it took.
  return Boolean(sourceModule && isBranchModule(sourceModule) && sourceArtifacts && !sourceArtifacts[edge.source_port_key])
}

/** Skip a node that nothing live reaches, or whose required input gets only dead edges; other dead edges just leave their input empty. */
function shouldSkipForDeadInputs(context: ExecutionContext, nodeId: string, moduleDefinition: ParsedModuleDefinition) {
  const edges = getExecutionGraphIndex(context).edgesByTarget.get(nodeId) ?? []
  const deadEdges = edges.filter((edge) => isDeadEdge(context, edge))
  if (deadEdges.length === 0) return false
  if (deadEdges.length === edges.length) return true

  const livePortKeys = new Set(edges.filter((edge) => !deadEdges.includes(edge)).map((edge) => edge.target_port_key))
  return deadEdges.some((edge) => !livePortKeys.has(edge.target_port_key)
    && moduleDefinition.exposed_inputs.some((port) => port.key === edge.target_port_key && port.required))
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
    /** A workflow call node's run: the workflows above it, outermost first, and the signal of the run that called it. */
    caller?: { workflowIds: number[]; signal: AbortSignal }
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
    workflow.graph = normalizeMiniMaxDirectorLegacyGraphEdges(workflow.graph, modulesById)
    const targetNodeId = options?.targetNodeId
    // Also refuses an enabled node whose module is gone; a disabled one only gets skipped.
    validateGraphTypes(workflow.graph, modulesById, targetNodeId)
    const moduleByNodeId = new Map(workflow.graph.nodes.flatMap((node) => {
      const moduleDefinition = modulesById.get(node.module_id)
      return moduleDefinition ? [[node.id, moduleDefinition] as const] : []
    }))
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
    // A called run stops as soon as the run that called it does, even in the middle of a node.
    const stopWithCaller = () => {
      const error = options?.caller?.signal.reason
      abortHandle.abort(error instanceof GraphAbortError && error.reason.kind === 'shutdown' ? error.reason : { kind: 'user_cancel' })
    }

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
      options?.caller?.signal.addEventListener('abort', stopWithCaller, { once: true })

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
        shouldCancel: () => abortHandle.signal.aborted || options?.shouldCancel?.() === true,
        outputGroupId: options?.outputGroupId ?? null,
        fileName: options?.fileName,
        requestedByAccountId: options?.requestedByAccountId ?? null,
        requestedByAccountType: accountTypeOf(options?.requestedByAccountId),
        workflowCallChain: options?.caller?.workflowIds,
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
            if (node.disabled === true) {
              markNodeOutputsSkipped(context, node.id, moduleDefinition ?? { output_ports: [] })
              setGraphNodeRunState(executionId, node.id, 'skipped')
              return
            }

            if (!moduleDefinition) {
              throw new Error(`Module ${node.module_id} not found during execution`)
            }

            if (shouldSkipForDeadInputs(context, node.id, moduleDefinition)) {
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
              resolveSystemOperationKey(moduleDefinition),
            )

            // A stop node fires when a live edge reaches its trigger, whatever the value.
            if (!(resolveSystemOperationKey(moduleDefinition) === 'system.workflow_stop' && incomingArtifacts.condition)) {
              validateRequiredInputs(node, moduleDefinition, resolvedInputs)
            }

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
            // A stop node that fired did its job: the run ends cancelled with its reason, and nothing failed.
            if (error instanceof GraphWorkflowStoppedError) {
              setGraphNodeRunState(executionId, nodeId, 'completed')
              throw error
            }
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

      abortHandle.signal.throwIfAborted()
      completedOutputs = context.artifactsByNode
      finalizeExecutionStatus('completed')
      return { executionId, status: 'completed' as const, ...runSummary }
    } catch (error) {
      // The scheduler can throw the generic cancellation marker while the handle retains the first reason.
      const abortReason = abortHandle.getReason() ?? (error instanceof GraphAbortError ? error.reason : null)
      const shutdown = abortReason?.kind === 'shutdown'
      if (!shutdown && (isGraphCancellationError(error) || error instanceof GraphWorkflowStoppedError)) {
        const stoppedReason = error instanceof GraphWorkflowStoppedError ? error.reason ?? null : null
        finalizeExecutionStatus('cancelled', stoppedReason, failedNodeIdHint)
        return { executionId, status: 'cancelled' as const, ...runSummary }
      }

      const errorMessage = shutdown ? RUNNING_EXECUTION_RESTART_MESSAGE : error instanceof Error ? error.message : 'Unknown execution error'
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
      options?.caller?.signal.removeEventListener('abort', stopWithCaller)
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

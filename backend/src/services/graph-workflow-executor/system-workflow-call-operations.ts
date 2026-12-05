import { GraphExecutionModel, parseGraphExecutionOutputs } from '../../models/GraphExecution'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { ImageFileModel } from '../../models/Image/ImageFileModel'
import type { GraphExecutionOutput, GraphWorkflowNode, GraphWorkflowRecord } from '../../types/moduleGraph'
import { parseJsonishInput } from '../../utils/jsonishInput'
import { throwIfExecutionAborted } from './execution-abort'
import { resolveWorkflowCallInputs } from './graphRunRules'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import {
  GraphWorkflowStoppedError,
  parseGraphWorkflowRecord,
  parsePositiveIntegerish,
  type ExecutionContext,
  type ParsedGraphWorkflow,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'

const MAX_WORKFLOW_CALL_DEPTH = 3

type CalledWorkflow = {
  record: GraphWorkflowRecord
  workflow: ParsedGraphWorkflow
  /** This run's workflow and the ones whose call nodes led to it, outermost first. */
  callers: number[]
}

/** The saved workflow a node calls, refused when it is this run's workflow or one of its callers, or nested too deep. */
function loadCalledWorkflow(context: ExecutionContext, workflowValue: unknown): CalledWorkflow {
  const workflowId = parsePositiveIntegerish(workflowValue)
  if (workflowId === null) throw new Error('부를 워크플로를 골라 줘.')
  const record = GraphWorkflowModel.findById(workflowId)
  if (!record) throw new Error(`부를 워크플로가 없어: #${workflowId}`)
  const callers = [...(context.workflowCallChain ?? []), context.workflow.id]
  if (callers.includes(workflowId)) {
    const names = [...callers, workflowId].map((id) => GraphWorkflowModel.findById(id)?.name ?? `#${id}`)
    throw new Error(`워크플로가 자기를 다시 부르게 돼서 실행할 수 없어: ${names.join(' → ')}`)
  }
  if (callers.length > MAX_WORKFLOW_CALL_DEPTH) throw new Error(`워크플로 호출은 ${MAX_WORKFLOW_CALL_DEPTH}단계까지만 돼.`)
  return { record, workflow: parseGraphWorkflowRecord(record), callers }
}

/** The id of the called workflow's run input named by its id or, as the run screen shows it, its label. */
function runInputIdOf(called: CalledWorkflow, name: string) {
  const inputs = called.workflow.graph.metadata?.exposed_inputs ?? []
  return (inputs.find((input) => input.id === name) ?? inputs.find((input) => input.label === name))?.id ?? name
}

/** Run values keyed by the called workflow's run inputs. */
function readRunValues(called: CalledWorkflow, raw: unknown) {
  const parsed = parseJsonishInput(raw, {})
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('실행 입력은 {"입력 이름": 값} 모양의 JSON이어야 해.')
  return Object.fromEntries(Object.entries(parsed).map(([name, value]) => [runInputIdOf(called, name), value]))
}

/** The run input a node's single value goes to: the one named, or the called workflow's first. */
function valueRunInputId(called: CalledWorkflow, name: unknown) {
  const id = typeof name === 'string' && name.trim() ? runInputIdOf(called, name.trim()) : called.workflow.graph.metadata?.exposed_inputs?.[0]?.id
  if (!id) throw new Error(`'${called.record.name}'에는 값을 받을 실행 입력이 없어.`)
  return id
}

/**
 * Run the called workflow inside this run: its own execution row and history, the runner's results, stopped with
 * this run. Not through the execution queue: this run holds its slot there, so a queued child could wait forever.
 */
async function runCalledWorkflow(context: ExecutionContext, node: GraphWorkflowNode, called: CalledWorkflow, supplied: Record<string, unknown>) {
  const runtimeInputValues = resolveWorkflowCallInputs(context, node.id, called.record, called.workflow.graph, supplied)
  // Loaded here: the executor imports the node handlers, this one among them.
  const { GraphWorkflowExecutor } = await import('../graphWorkflowExecutor')
  throwIfExecutionAborted(context, node.id)
  let run: Awaited<ReturnType<typeof GraphWorkflowExecutor.execute>>
  try {
    run = await GraphWorkflowExecutor.execute(called.record.id, {
      runtimeInputValues,
      requestedByAccountId: context.requestedByAccountId ?? null,
      outputGroupId: context.outputGroupId ?? null,
      fileName: context.fileName,
      shouldCancel: () => context.signal.aborted || context.shouldCancel?.() === true,
      caller: { workflowIds: called.callers, signal: context.signal },
    })
  } catch (error) {
    throw new Error(`'${called.record.name}' 실행이 실패했어: ${error instanceof Error ? error.message : String(error)}`)
  }

  const record = GraphExecutionModel.findById(run.executionId)
  if (run.status === 'cancelled') {
    throwIfExecutionAborted(context, node.id)
    // A stop node in the called workflow stops this run too, with its reason.
    throw new GraphWorkflowStoppedError(record?.error_message ?? undefined)
  }

  const order = new Map(called.workflow.graph.nodes.map((graphNode, index) => [graphNode.id, index]))
  const outputs = parseGraphExecutionOutputs(record?.outputs)
    .sort((left, right) => (order.get(left.node_id) ?? 0) - (order.get(right.node_id) ?? 0))
  return { executionId: run.executionId, outputs }
}

/** One final result as a list entry: a library item by its hash and history row (never its bytes), anything else as its value. */
function outputReference(output: GraphExecutionOutput) {
  return output.composite_hash
    ? { composite_hash: output.composite_hash, history_id: output.history_id ?? null, mime_type: output.mime_type ?? null }
    : output.value ?? null
}

/** One final result as an artifact: a library item points at its library file and keeps its identity, so it is not copied. */
function outputArtifact(output: GraphExecutionOutput): RuntimeArtifact {
  if (!output.composite_hash) return { type: output.type, value: output.value ?? null }
  const file = ImageFileModel.findActiveByHash(output.composite_hash)[0]
  return {
    type: output.type,
    value: outputReference(output),
    storagePath: file?.original_file_path,
    metadata: { compositeHash: output.composite_hash, historyId: output.history_id ?? null, mimeType: output.mime_type ?? file?.mime_type ?? null },
  }
}

/** Run a saved workflow once; `value` feeds its first run input unless `inputs` sets that one. */
export async function executeWorkflowCallNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  _moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const called = loadCalledWorkflow(context, resolvedInputs.workflow)
  const supplied = readRunValues(called, resolvedInputs.inputs)
  if (resolvedInputs.value !== undefined) {
    const firstInputId = valueRunInputId(called, '')
    if (!(firstInputId in supplied)) supplied[firstInputId] = resolvedInputs.value
  }
  const run = await runCalledWorkflow(context, node, called, supplied)
  completeSystemNode(context, node, {
    ...(run.outputs[0] ? { result: outputArtifact(run.outputs[0]) } : {}),
    results: buildRuntimeArtifact('json', run.outputs.map(outputReference)),
    execution_id: buildRuntimeArtifact('number', run.executionId),
  })
}

/** Run a saved workflow once per list item, one after another, and collect each run's first final result in item order. */
export async function executeWorkflowLoopNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  _moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const called = loadCalledWorkflow(context, resolvedInputs.workflow)
  const items = parseJsonishInput(resolvedInputs.items, [])
  if (!Array.isArray(items)) throw new Error('반복할 항목은 JSON 목록이어야 해.')
  const fixed = readRunValues(called, resolvedInputs.inputs)
  const itemInputId = valueRunInputId(called, resolvedInputs.input_key)
  const results: unknown[] = []
  for (const item of items) {
    const run = await runCalledWorkflow(context, node, called, { ...fixed, [itemInputId]: item })
    results.push(run.outputs[0] ? outputReference(run.outputs[0]) : null)
  }
  completeSystemNode(context, node, {
    results: buildRuntimeArtifact('json', results),
    count: buildRuntimeArtifact('number', results.length),
  })
}

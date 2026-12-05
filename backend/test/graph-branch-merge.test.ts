import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, test } from 'node:test'
import sharp from 'sharp'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { ModuleDefinitionModel } from '../src/models/ModuleDefinition'
import { BackgroundQueueService } from '../src/services/backgroundQueue'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'
import { getIncomingArtifacts, resolveNodeInputs } from '../src/services/graph-workflow-executor/artifacts'
import { GraphAbortError } from '../src/services/graph-workflow-executor/execution-abort'
import { getGraphNodeRunStates } from '../src/services/graph-workflow-executor/node-progress'
import { resolveGraphQueueTerminalJob, waitForGraphQueueCompletion } from '../src/services/graph-workflow-executor/queue-wait'
import { parseModuleDefinition } from '../src/services/graph-workflow-executor/shared'
import { executeLogicConditionSelectNode, executeLogicIfBranchNode } from '../src/services/graph-workflow-executor/system-logic-operations'

/**
 * IF branches join again, a stop node reached by an empty value stops the run without failing, files keep their path
 * through branch nodes, and a single input takes one connection unless the connections are exclusive IF branches.
 */

type Edge = [source: string, sourcePort: string, target: string, targetPort: string]

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

function graphOf(nodes: Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>, edges: Edge[]) {
  return {
    nodes: Object.entries(nodes).map(([id, [operationKey, input_values]]) => ({ id, module_id: moduleIdOf(operationKey), position: { x: 0, y: 0 }, input_values: input_values ?? {} })),
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
  }
}

async function run(nodes: Parameters<typeof graphOf>[0], edges: Edge[]) {
  const workflowId = GraphWorkflowModel.create({ name: 'branch merge', graph: graphOf(nodes, edges) as never })
  const result = await GraphWorkflowExecutor.execute(workflowId)
  const row = getUserSettingsDb().prepare('SELECT status, failed_node_id, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as
    { status: string; failed_node_id: string | null; error_message: string | null; outputs: string | null }
  return { ...row, outputList: JSON.parse(row.outputs ?? '[]') as Array<Record<string, unknown>>, states: getGraphNodeRunStates(result.executionId) }
}

const branchToSelect: Edge[] = [
  ['if', 'true_value', 'select', 'true_value'],
  ['if', 'false_value', 'select', 'false_value'],
  ['if', 'result', 'select', 'condition'],
  ['select', 'value', 'final', 'value'],
]

before(async () => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeApiGenerationDb()
})

after(async () => {
  getAuthDb().close()
  closeApiGenerationDb()
  closeUserSettingsDb()
  closeDatabase()
  await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
})

test('both IF outputs joined by a condition select run the select and the result', async () => {
  const run1 = await run({
    text: ['system.constant_text', { text: 'hello' }],
    if: ['system.logic_if_branch'],
    select: ['system.logic_condition_select'],
    final: ['system.final_result'],
  }, [['text', 'text', 'if', 'value'], ...branchToSelect])
  assert.equal(run1.status, 'completed')
  assert.deepEqual(run1.outputList.map((output) => output.value), ['hello'])
  assert.equal(run1.states.select, 'completed')
})

test('IF(not_empty) false into a stop node stops the run on an empty value, and the stop node is not failed', async () => {
  const stopped = await run({
    if: ['system.logic_if_branch'],
    stop: ['system.workflow_stop', { reason: 'nothing to do' }],
  }, [['if', 'false_value', 'stop', 'condition']])
  assert.equal(stopped.status, 'cancelled')
  assert.equal(stopped.error_message, 'nothing to do')
  assert.equal(stopped.failed_node_id, null)
  assert.equal(stopped.states.stop, 'completed')

  const passed = await run({
    text: ['system.constant_text', { text: 'value' }],
    if: ['system.logic_if_branch'],
    stop: ['system.workflow_stop'],
    final: ['system.final_result'],
  }, [['text', 'text', 'if', 'value'], ['if', 'false_value', 'stop', 'condition'], ['if', 'true_value', 'final', 'value']])
  assert.equal(passed.status, 'completed')
  assert.equal(passed.states.stop, 'skipped')
  assert.deepEqual(passed.outputList.map((output) => output.value), ['value'])
})

test('an image through IF and condition select reaches the library, not the run record as base64', async (t) => {
  // Metadata extraction would outlive the databases this file closes.
  t.mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 40, b: 90 } } }).png().toBuffer()
  const image = `data:image/png;base64,${png.toString('base64')}`
  const result = await run({
    image: ['system.constant_image', { image }],
    if: ['system.logic_if_branch'],
    select: ['system.logic_condition_select'],
    final: ['system.final_result'],
  }, [['image', 'image', 'if', 'value'], ...branchToSelect])
  assert.equal(result.status, 'completed', result.error_message ?? '')
  const [output] = result.outputList
  assert.equal(typeof output.composite_hash, 'string')
  assert.equal(typeof output.history_id, 'number')
  assert.equal(output.value, undefined)
  assert.ok((result.outputs ?? '').length < 10_000, `outputs are ${result.outputs?.length} bytes`)
})

test('a file artifact goes through IF and condition select with its path and library identity', async () => {
  const ids = ['system.logic_if_branch', 'system.logic_condition_select'].map(moduleIdOf)
  const modulesById = new Map(ModuleDefinitionModel.findByIds(ids).map((row) => [row.id, parseModuleDefinition(row)]))
  const missingFile = path.join(scratchDir, 'never-read.mp4')
  const video = { type: 'video' as const, value: { storagePath: missingFile }, storagePath: missingFile, metadata: { compositeHash: 'c'.repeat(48), historyId: 4, queueJobId: 9 } }
  const graph = graphOf({ source: ['system.constant_text'], if: ['system.logic_if_branch'], select: ['system.logic_condition_select'] }, [
    ['source', 'video', 'if', 'value'],
    ['if', 'true_value', 'select', 'true_value'],
    ['if', 'false_value', 'select', 'false_value'],
    ['if', 'result', 'select', 'condition'],
  ])
  const context = {
    executionId: 1, workflow: { id: 1, name: 'branch', version: 1, graph }, modulesById,
    artifactsByNode: new Map([['source', { video }]]), disabledOutputPorts: new Set<string>(), skippedNodeIds: new Set<string>(),
    signal: new AbortController().signal, getAbortReason: () => null, abort: () => undefined,
  } as any
  for (const [nodeId, execute] of [['if', executeLogicIfBranchNode], ['select', executeLogicConditionSelectNode]] as const) {
    const node = graph.nodes.find((entry) => entry.id === nodeId) as any
    const moduleDefinition = modulesById.get(node.module_id) as any
    // The bytes are never read: the file does not exist.
    execute(context, node, moduleDefinition, resolveNodeInputs(node, moduleDefinition, await getIncomingArtifacts(context, nodeId)))
  }
  assert.deepEqual(context.artifactsByNode.get('select').value, video)
})

test('a single input takes one connection unless the connections are the two outputs of one IF', async () => {
  const doubled = run({
    a: ['system.constant_text', { text: 'a' }],
    b: ['system.constant_text', { text: 'b' }],
    final: ['system.final_result'],
  }, [['a', 'text', 'final', 'value'], ['b', 'text', 'final', 'value']])
  await assert.rejects(doubled, /one connection/)

  const joined = await run({
    text: ['system.constant_text', { text: 'joined' }],
    if: ['system.logic_if_branch'],
    final: ['system.final_result'],
  }, [['text', 'text', 'if', 'value'], ['if', 'true_value', 'final', 'value'], ['if', 'false_value', 'final', 'value']])
  assert.equal(joined.status, 'completed', joined.error_message ?? '')
  assert.deepEqual(joined.outputList.map((output) => output.value), ['joined'])
})

test('a cancel while a generation node waits on its queue job ends the node as aborted, not failed', async () => {
  const controller = new AbortController()
  controller.abort()
  const context = { executionId: 1, signal: controller.signal, getAbortReason: () => ({ kind: 'user_cancel' as const }), shouldCancel: () => true } as any
  await assert.rejects(waitForGraphQueueCompletion({ context, nodeId: 'nai', jobId: 987654, cancellationMessage: '' }), GraphAbortError)
  assert.throws(() => resolveGraphQueueTerminalJob({ status: 'cancelled', failure_message: null }, 1), GraphAbortError)
})

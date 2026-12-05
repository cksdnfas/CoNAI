import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { ModuleDefinitionModel } from '../src/models/ModuleDefinition'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'
import { getIncomingArtifacts, resolveNodeInputs } from '../src/services/graph-workflow-executor/artifacts'
import { getGraphNodeRunStates } from '../src/services/graph-workflow-executor/node-progress'
import { parseModuleDefinition } from '../src/services/graph-workflow-executor/shared'
import {
  executeCoalesceNode,
  executeJsonBuildNode,
  executeLogicSwitchNode,
  executeMathNode,
  executeTextTemplateNode,
} from '../src/services/graph-workflow-executor/system-data-operations'
import { executeLogicIfBranchNode } from '../src/services/graph-workflow-executor/system-logic-operations'

/** Data nodes: template, JSON build, math, switch and merge, each through its real handler and through the executor. */

type NodeOperation = (context: any, node: any, moduleDefinition: any, inputs: Record<string, any>) => unknown
type Edge = [source: string, sourcePort: string, target: string, targetPort: string]

/** Run one node operation alone; its outputs by port and the outputs it marked as branches not taken. */
function runNode(operation: NodeOperation, inputs: Record<string, unknown>) {
  const context = {
    executionId: 1, workflow: { id: 1, graph: { nodes: [], edges: [] } }, artifactsByNode: new Map(), disabledOutputPorts: new Set<string>(),
    signal: new AbortController().signal, getAbortReason: () => null,
  }
  operation(context, { id: 'n' }, { name: 'node' }, inputs)
  const artifacts = context.artifactsByNode.get('n') as Record<string, { value: unknown }>
  return {
    outputs: Object.fromEntries(Object.entries(artifacts).map(([port, artifact]) => [port, artifact.value])) as Record<string, any>,
    notTaken: [...context.disabledOutputPorts].map((key) => key.slice('n:'.length)).sort(),
  }
}

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

function graphOf(nodes: Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>, edges: Edge[]) {
  return {
    nodes: Object.entries(nodes).map(([id, [operationKey, input_values]]) => ({ id, module_id: moduleIdOf(operationKey), position: { x: 0, y: 0 }, input_values: input_values ?? {} })),
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
  }
}

async function execute(workflowId: number, options?: Parameters<typeof GraphWorkflowExecutor.execute>[1]) {
  const result = await GraphWorkflowExecutor.execute(workflowId, options)
  const row = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as
    { status: string; error_message: string | null; outputs: string | null }
  return { ...row, values: (JSON.parse(row.outputs ?? '[]') as Array<Record<string, unknown>>).map((output) => output.value), states: getGraphNodeRunStates(result.executionId) }
}

const saveWorkflow = (nodes: Parameters<typeof graphOf>[0], edges: Edge[]) => GraphWorkflowModel.create({ name: 'data nodes', graph: graphOf(nodes, edges) as never })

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

test('text template fills each {{name}} once, from typed rows and from links', () => {
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ template: 'Hi {{ name }}, {{missing}}!', values: [{ key: 'name', value: 'Mina' }] }, 'Hi Mina, !'],
    [{ template: '{{name}}', values: [{ key: 'name', value: 'typed' }], 'values.name': 'linked' }, 'linked'],
    [{ template: '{{a}}|{{b}}', values: [{ key: 'a', value: '{{b}}' }, { key: 'b', value: '$&' }] }, '{{b}}|$&'],
    [{ template: '{{n}} {{o}} {{nil}}', 'values.n': 3, 'values.o': { a: 1 }, 'values.nil': null }, '3 {"a":1} '],
    [{ values: [{ key: 'x', value: '1' }] }, ''],
  ]
  for (const [inputs, expected] of cases) {
    assert.equal(runNode(executeTextTemplateNode, inputs).outputs.text, expected, JSON.stringify(inputs))
  }
})

test('JSON build reads typed rows like the API node, keeps linked values as they are, and nests dotted names', () => {
  const cases: Array<[Record<string, unknown>, unknown]> = [
    [{ values: [{ key: 'n', value: '5' }, { key: 'flag', value: 'true' }, { key: 'id', value: '007' }] }, { n: 5, flag: true, id: '007' }],
    [{ values: [{ key: 'a.b', value: '1' }], 'values.a.c': 'linked' }, { a: { b: 1, c: 'linked' } }],
    [{ values: [{ key: 'x', value: '6' }], 'values.x': '5' }, { x: '5' }],
    [{ values: [{ key: 'a.', value: 'x' }] }, { 'a.': 'x' }],
    [{ values: [{ key: '__proto__.polluted', value: '1' }, { key: 'constructor.prototype.polluted', value: '1' }] }, { constructor: { prototype: { polluted: 1 } } }],
  ]
  for (const [inputs, expected] of cases) {
    assert.deepEqual(runNode(executeJsonBuildNode, inputs).outputs.json, expected, JSON.stringify(inputs))
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined)
})

test('math computes each operator and reads a blank input as no value, not 0', () => {
  const results: Array<[unknown, string, unknown, number]> = [
    ['3', '+', '4', 7], [7, '-', 10, -3], [6, '*', 7, 42], [1, '/', 4, 0.25], [7, '%', 3, 1],
    [2, 'min', 5, 2], [2, 'max', 5, 5], [2, 'pow', 10, 1024], [0, '+', 0, 0],
    [2.5, 'round', '', 3], [2.7, 'floor', null, 2], [2.1, 'ceil', undefined, 3], [-4, 'abs', 'x', 4],
  ]
  for (const [a, operator, b, expected] of results) {
    assert.equal(runNode(executeMathNode, { a, operator, b }).outputs.number, expected, `${a} ${operator} ${b}`)
  }
  const failures: Array<[unknown, string, unknown, RegExp]> = [
    [1, '/', 0, /0으로 나눌 수 없어/], [1, '%', '0', /0으로 나눌 수 없어/],
    [1, '+', '', /B가 숫자가 아니야/], [1, 'max', '  ', /B가 숫자가 아니야/],
    ['', 'abs', 1, /A가 숫자가 아니야/], ['abc', '+', 1, /A가 숫자가 아니야/],
    [1, 'constructor', 1, /없는 연산/], [10, 'pow', 1000, /결과가 숫자가 아니야/],
  ]
  for (const [a, operator, b, message] of failures) {
    assert.throws(() => runNode(executeMathNode, { a, operator, b }), message, `${a} ${operator} ${b}`)
  }
})

test('switch sends the value out of the first equal case, or default, and marks every other output not taken', () => {
  const others = (taken: string) => ['case_1', 'case_2', 'case_3', 'case_4', 'case_5', 'default'].filter((port) => port !== taken).sort()
  const cases: Array<[Record<string, unknown>, string, unknown]> = [
    [{ value: 'b', case_1: 'a', case_2: 'b', case_3: 'b' }, 'case_2', 'b'],
    [{ value: 2, case_1: '2.0' }, 'case_1', 2],
    [{ value: '', case_1: '' }, 'default', ''],
    [{ value: 'z', case_1: 'a' }, 'default', 'z'],
  ]
  for (const [inputs, port, value] of cases) {
    assert.deepEqual(runNode(executeLogicSwitchNode, inputs), { outputs: { [port]: value }, notTaken: others(port) }, JSON.stringify(inputs))
  }
})

test('merge passes on the first input that holds a value', () => {
  const cases: Array<[Record<string, unknown>, unknown]> = [
    [{ value_2: '', value_3: 0, value_4: 'x' }, 0],
    [{ value_4: false }, false],
    [{ value_1: null }, null],
  ]
  for (const [inputs, expected] of cases) {
    assert.equal(runNode(executeCoalesceNode, inputs).outputs.value, expected, JSON.stringify(inputs))
  }
})

test('a switch runs only the nodes after the case it took, also when a partial rerun reuses it', async () => {
  const workflowId = saveWorkflow({
    text: ['system.constant_text', { text: 'b' }],
    switch: ['system.logic_switch', { case_1: 'a', case_2: 'b' }],
    a: ['system.final_result'],
    b: ['system.final_result'],
    other: ['system.final_result'],
  }, [['text', 'text', 'switch', 'value'], ['switch', 'case_1', 'a', 'value'], ['switch', 'case_2', 'b', 'value'], ['switch', 'default', 'other', 'value']])

  const full = await execute(workflowId)
  assert.equal(full.status, 'completed', full.error_message ?? '')
  assert.deepEqual(full.values, ['b'])
  assert.deepEqual([full.states.a, full.states.b, full.states.other], ['skipped', 'completed', 'skipped'])

  const partial = await execute(workflowId, { targetNodeId: 'a' })
  assert.equal(partial.status, 'completed', partial.error_message ?? '')
  assert.deepEqual([partial.states.switch, partial.states.a], ['reused', 'skipped'])
})

test('a template takes a linked value through its named row', async () => {
  const result = await execute(saveWorkflow({
    name: ['system.constant_text', { text: 'Mina' }],
    template: ['system.text_template', { template: 'Hi {{name}}', values: [{ key: 'name', value: '' }] }],
    final: ['system.final_result'],
  }, [['name', 'text', 'template', 'values.name'], ['template', 'text', 'final', 'value']]))
  assert.equal(result.status, 'completed', result.error_message ?? '')
  assert.deepEqual(result.values, ['Hi Mina'])
})

test('a merge after both IF outputs runs and takes whichever branch was taken', async () => {
  for (const mode of ['not_empty', 'empty']) {
    const result = await execute(saveWorkflow({
      text: ['system.constant_text', { text: 'hello' }],
      if: ['system.logic_if_branch', { mode }],
      merge: ['system.coalesce'],
      final: ['system.final_result'],
    }, [['text', 'text', 'if', 'value'], ['if', 'true_value', 'merge', 'value_1'], ['if', 'false_value', 'merge', 'value_2'], ['merge', 'value', 'final', 'value']]))
    assert.equal(result.status, 'completed', `${mode}: ${result.error_message ?? ''}`)
    assert.equal(result.states.merge, 'completed', mode)
    assert.deepEqual(result.values, ['hello'], mode)
  }
})

test('a file artifact goes through a switch, an IF and a merge with its path and library identity', async () => {
  const ids = ['system.logic_switch', 'system.logic_if_branch', 'system.coalesce'].map(moduleIdOf)
  const modulesById = new Map(ModuleDefinitionModel.findByIds(ids).map((row) => [row.id, parseModuleDefinition(row)]))
  const missingFile = path.join(scratchDir, 'never-read.mp4')
  const video = { type: 'video' as const, value: { storagePath: missingFile }, storagePath: missingFile, metadata: { compositeHash: 'c'.repeat(48), historyId: 4, queueJobId: 9 } }
  const graph = graphOf({ source: ['system.constant_text'], switch: ['system.logic_switch'], if: ['system.logic_if_branch'], merge: ['system.coalesce'] }, [
    ['source', 'video', 'switch', 'value'],
    ['switch', 'default', 'if', 'value'],
    ['if', 'true_value', 'merge', 'value_1'],
    ['if', 'false_value', 'merge', 'value_2'],
  ])
  const context = {
    executionId: 1, workflow: { id: 1, name: 'branch', version: 1, graph }, modulesById,
    artifactsByNode: new Map([['source', { video }]]), disabledOutputPorts: new Set<string>(), skippedNodeIds: new Set<string>(),
    signal: new AbortController().signal, getAbortReason: () => null, abort: () => undefined,
  } as any
  for (const [nodeId, run] of [['switch', executeLogicSwitchNode], ['if', executeLogicIfBranchNode], ['merge', executeCoalesceNode]] as const) {
    const node = graph.nodes.find((entry) => entry.id === nodeId) as any
    const moduleDefinition = modulesById.get(node.module_id) as any
    // The bytes are never read: the file does not exist.
    run(context, node, moduleDefinition, resolveNodeInputs(node, moduleDefinition, await getIncomingArtifacts(context, nodeId)))
  }
  assert.deepEqual(context.artifactsByNode.get('merge').value, video)
})

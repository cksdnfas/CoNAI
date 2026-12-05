import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { ModuleDefinitionModel } from '../src/models/ModuleDefinition'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'
import { resolveNodeInputs } from '../src/services/graph-workflow-executor/artifacts'
import { validateGraphRunInputs } from '../src/services/graph-workflow-executor/graphRunRules'
import { getGraphNodeRunStates } from '../src/services/graph-workflow-executor/node-progress'
import { parseModuleDefinition } from '../src/services/graph-workflow-executor/shared'

/**
 * A run input the maker left optional may run empty: its value node gives no output, a runner's empty value clears the
 * saved one, and a required port downstream still names itself as missing. A node's empty value never replaces a fixed
 * value, nor a default where empty means nothing.
 */

type Edge = [source: string, sourcePort: string, target: string, targetPort: string]

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

const runInput = (required: boolean) => ({ __workflow_input_enabled: true, __workflow_input_required: required })

/** A workflow whose `source` node is a run input feeding a value-presence check (mode empty) into a final result. */
function presenceGraph(operationKey: string, portKey: string, sourceValues: Record<string, unknown>, extraEdges: Edge[] = [], extraNodes: Record<string, [string, Record<string, unknown>]> = {}) {
  const nodes: Record<string, [string, Record<string, unknown>]> = {
    source: [operationKey, sourceValues],
    presence: ['system.logic_value_presence', { mode: 'empty' }],
    final: ['system.final_result', {}],
    ...extraNodes,
  }
  const edges: Edge[] = extraEdges.length > 0 ? extraEdges : [['source', portKey, 'presence', 'value'], ['presence', 'result', 'final', 'value']]
  return {
    nodes: Object.entries(nodes).map(([id, [key, input_values]]) => ({ id, module_id: moduleIdOf(key), position: { x: 0, y: 0 }, input_values })),
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
    metadata: { exposed_inputs: [{ id: 'source:value', node_id: 'source', port_key: portKey, label: 'value', data_type: 'any', required: sourceValues.__workflow_input_required === true }] },
  }
}

async function run(graph: ReturnType<typeof presenceGraph>, runtimeInputValues?: Record<string, unknown>) {
  const workflowId = GraphWorkflowModel.create({ name: 'optional inputs', graph: graph as never })
  const result = await GraphWorkflowExecutor.execute(workflowId, { runtimeInputValues })
  const row = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as
    { status: string; error_message: string | null; outputs: string | null }
  return { ...row, values: (JSON.parse(row.outputs ?? '[]') as Array<{ value: unknown }>).map((output) => output.value), states: getGraphNodeRunStates(result.executionId) }
}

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

test('an optional number or text run input left empty completes, and the optional port it feeds gets nothing', async () => {
  for (const [operationKey, portKey, empty] of [['system.constant_number', 'number', ''], ['system.constant_text', 'text', '  ']] as const) {
    const result = await run(presenceGraph(operationKey, portKey, { ...runInput(false), [portKey]: empty }))
    assert.equal(result.status, 'completed', `${operationKey}: ${result.error_message}`)
    assert.equal(result.states.source, 'completed')
    assert.deepEqual(result.values, [true], `${operationKey}: the presence check saw an empty port`)
  }
})

test('a required port fed by an empty optional input fails with the missing-input message of its node', async () => {
  const graph = presenceGraph('system.constant_number', 'number', runInput(false), [
    ['source', 'number', 'compare', 'left'],
    ['compare', 'result', 'final', 'value'],
  ], { compare: ['system.logic_compare', { right: 1 }] })
  await assert.rejects(run(graph), /Node compare is missing required inputs: left/)
})

test("a runner's empty value clears an optional input's saved value; a required one keeps it", async () => {
  const optional = await run(presenceGraph('system.constant_text', 'text', { ...runInput(false), text: 'saved' }), { 'source:value': '' })
  assert.equal(optional.status, 'completed', optional.error_message ?? '')
  assert.deepEqual(optional.values, [true])

  const required = await run(presenceGraph('system.constant_text', 'text', { ...runInput(true), text: 'saved' }), { 'source:value': '' })
  assert.deepEqual(required.values, [false])

  const input = { id: 'amount', node_id: 'source', port_key: 'number', label: 'amount', data_type: 'number' as const }
  assert.deepEqual(validateGraphRunInputs([{ ...input, required: false }], { amount: '' }), { amount: '' })
  assert.throws(() => validateGraphRunInputs([{ ...input, required: true }], { amount: '' }), /Required graph workflow input is missing/)
})

test('an empty node value keeps fixed values and non-text defaults; in text it stays empty', () => {
  const resolve = (operationKey: string, input_values: Record<string, unknown>) => {
    const moduleDefinition = parseModuleDefinition(ModuleDefinitionModel.findById(moduleIdOf(operationKey))!)
    return resolveNodeInputs({ id: 'n', module_id: moduleDefinition.id, position: { x: 0, y: 0 }, input_values }, moduleDefinition, {})
  }
  assert.equal(resolve('system.constant_text', { operation_key: '', text: 'x' }).operation_key, 'system.constant_text')
  assert.equal(resolve('system.constant_text', { operation_key: 'system.final_result' }).operation_key, 'system.constant_text')
  assert.equal(resolve('system.logic_value_presence', { mode: '' }).mode, 'exists')
  assert.equal(resolve('system.merge_text', { separator_ab: '' }).separator_ab, '')
})

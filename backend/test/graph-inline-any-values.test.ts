import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'

/** A value typed into an unlinked "anything" input (compare side, condition select value) reaches the node as typed. */

type Edge = [source: string, sourcePort: string, target: string, targetPort: string]

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

async function run(nodes: Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>, edges: Edge[]) {
  const graph = {
    nodes: Object.entries(nodes).map(([id, [operationKey, input_values]]) => ({ id, module_id: moduleIdOf(operationKey), position: { x: 0, y: 0 }, input_values: input_values ?? {} })),
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
  }
  const workflowId = GraphWorkflowModel.create({ name: 'inline any values', graph: graph as never })
  const result = await GraphWorkflowExecutor.execute(workflowId)
  const row = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as
    { status: string; error_message: string | null; outputs: string | null }
  return { ...row, values: (JSON.parse(row.outputs ?? '[]') as Array<{ value: unknown }>).map((output) => output.value) }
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

test('compare: left linked true, right typed true gives true; typed false gives false', async () => {
  for (const [right, expected] of [[true, true], [false, false]] as const) {
    const result = await run({
      yes: ['system.constant_boolean', { boolean: true }],
      compare: ['system.logic_compare', { right }],
      final: ['system.final_result'],
    }, [['yes', 'boolean', 'compare', 'left'], ['compare', 'result', 'final', 'value']])
    assert.equal(result.status, 'completed', result.error_message ?? '')
    assert.deepEqual(result.values, [expected], `right ${right}`)
  }
})

test('condition select: typed true and false values are what it passes on', async () => {
  const result = await run({
    yes: ['system.constant_boolean', { boolean: true }],
    select: ['system.logic_condition_select', { true_value: 3, false_value: 'no' }],
    final: ['system.final_result'],
  }, [['yes', 'boolean', 'select', 'condition'], ['select', 'value', 'final', 'value']])
  assert.equal(result.status, 'completed', result.error_message ?? '')
  assert.deepEqual(result.values, [3])
})

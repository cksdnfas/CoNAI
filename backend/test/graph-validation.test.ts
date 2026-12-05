import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildExecutionOrder, validateGraphTypes } from '../src/services/graph-workflow-executor/validate'
import type { ParsedModuleDefinition } from '../src/services/graph-workflow-executor/shared'
import { CASE_MODULES, GRAPH_VALIDATION_CASES, PARTIAL_RUN_GRAPH, caseGraph } from './graph-validation-cases'

const modulesById = new Map(CASE_MODULES.map((module) => [module.id, module as unknown as ParsedModuleDefinition]))
const refusal = (code: string) => (error: Error & { code?: string }) => error.code === code

for (const entry of GRAPH_VALIDATION_CASES) {
  test(`server: ${entry.name}`, () => {
    if (entry.code) assert.throws(() => validateGraphTypes(entry.graph, modulesById), refusal(entry.code))
    else assert.doesNotThrow(() => validateGraphTypes(entry.graph, modulesById))
  })
}

test('server: a selected-node run checks node inputs only on its way to the target', () => {
  assert.doesNotThrow(() => validateGraphTypes(PARTIAL_RUN_GRAPH, modulesById, 'text'))
  assert.throws(() => validateGraphTypes(PARTIAL_RUN_GRAPH, modulesById, 'post'), refusal('input-rule'))
  assert.throws(() => validateGraphTypes(PARTIAL_RUN_GRAPH, modulesById), /올릴 내용이나 이미지를 넣어줘/)
})

test('server: links into a disabled node order nothing, so its cycle does not stop the run', () => {
  const graph = caseGraph(
    [['a', 'system.logic_if_branch'], ['off', 'system.logic_if_branch', {}, true], ['b', 'system.logic_if_branch']],
    ['a.true_value>off.value', 'off.true_value>a.value', 'off.false_value>b.value'],
  )
  const order = buildExecutionOrder(graph)
  assert.deepEqual([...order].sort(), ['a', 'b', 'off'])
  assert.ok(order.indexOf('off') < order.indexOf('b'), 'a disabled node is still marked skipped before what it feeds')
})

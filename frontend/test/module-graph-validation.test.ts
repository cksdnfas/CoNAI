import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CASE_MODULES, GRAPH_VALIDATION_CASES, PARTIAL_RUN_GRAPH } from '../../backend/test/graph-validation-cases'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { TranslationInput } from '../src/i18n'
import type { GraphWorkflowDocument, ModuleDefinitionRecord } from '../src/lib/api-module-graph'
import { buildWorkflowValidationIssues, findWorkflowRunBlocker } from '../src/features/module-graph/module-graph-validation'
import type { GraphWorkflowExposedInput } from '../src/lib/api-module-graph'

const modulesById = new Map(CASE_MODULES.map((module) => [module.id, module as unknown as ModuleDefinitionRecord]))
const translate = (input: TranslationInput) => (typeof input === 'string' ? input : input.en ?? '')
const issuesOf = (graph: GraphWorkflowDocument) => buildWorkflowValidationIssues({ graph, modulesById, exposedInputs: [], translate })
const editorEdges = (graph: GraphWorkflowDocument) => graph.edges.map((edge) => ({ source: edge.source_node_id, target: edge.target_node_id }))

// The issue id starts with the shared code, so the editor and the server (backend/test/graph-validation.test.ts) agree.
for (const entry of GRAPH_VALIDATION_CASES) {
  test(`editor: ${entry.name}`, () => {
    const errors = issuesOf(entry.graph).filter((issue) => issue.severity === 'error').map((issue) => issue.id.split(':')[0])
    assert.deepEqual(errors, entry.code ? [entry.code] : [])
  })
}

test('editor: a selected-node run is stopped only by node input errors on its way', () => {
  const issues = issuesOf(PARTIAL_RUN_GRAPH)
  const blocker = (targetNodeId?: string) => findWorkflowRunBlocker({ issues, inputs: [], runInputValues: {}, edges: editorEdges(PARTIAL_RUN_GRAPH), targetNodeId })
  assert.equal(blocker('text'), null)
  assert.equal(blocker('post')?.issue?.id, 'input-rule:post:text')
  assert.equal(blocker()?.issue?.id, 'input-rule:post:text')
})

test('editor: a graph error stops even a selected-node run, as the server checks the whole graph', () => {
  const [cycle] = GRAPH_VALIDATION_CASES.filter((entry) => entry.code === 'cycle')
  const blocker = findWorkflowRunBlocker({ issues: issuesOf(cycle.graph), inputs: [], runInputValues: {}, edges: editorEdges(cycle.graph), targetNodeId: 'a' })
  assert.equal(blocker?.issue?.id, 'cycle')
})

test('editor: an empty required run input stops the run that reaches it', () => {
  const inputs = [{ id: 'text:value', node_id: 'text', port_key: 'value', label: 'Name', data_type: 'text' as const, required: true }]
  const blocker = (targetNodeId?: string, value?: string) => findWorkflowRunBlocker({ issues: [], inputs, runInputValues: value ? { 'text:value': value } : {}, edges: editorEdges(PARTIAL_RUN_GRAPH), targetNodeId })
  assert.equal(blocker()?.input?.label, 'Name')
  assert.equal(blocker('post'), null)
  assert.equal(blocker(undefined, 'Mina'), null)
})

test('editor: an issue names the node the way its card does (family name, or the label it was given)', () => {
  const compare = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((definition) => definition.internalFixedValues.operation_key === 'system.logic_compare')!
  const module = {
    id: 1, name: compare.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: compare.exposedInputs, output_ports: compare.outputPorts, internal_fixed_values: compare.internalFixedValues,
    ui_schema: compare.uiSchema, version: 1, is_active: true, created_date: '', updated_date: '',
  } as unknown as ModuleDefinitionRecord
  const graph = { nodes: [{ id: 'plain', module_id: 1, position: { x: 0, y: 0 } }, { id: 'named', module_id: 1, label: '나이 확인', position: { x: 0, y: 0 } }], edges: [] } as GraphWorkflowDocument
  const korean = (input: TranslationInput) => (typeof input === 'string' ? input : input.ko ?? '')
  const issues = buildWorkflowValidationIssues({ graph, modulesById: new Map([[1, module]]), exposedInputs: [], translate: korean })
  const labelsOf = (nodeId: string) => [...new Set(issues.filter((issue) => issue.nodeId === nodeId).map((issue) => issue.nodeLabel))]
  assert.deepEqual(labelsOf('plain'), ['조건 검사'])
  assert.deepEqual(labelsOf('named'), ['나이 확인'])
})

test('editor: run input keys the server refuses to save are errors on their nodes', () => {
  const input = (nodeId: string, id: string): GraphWorkflowExposedInput => ({ id, node_id: nodeId, port_key: 'value', label: nodeId, data_type: 'text', required: false })
  const flagged = (exposedInputs: GraphWorkflowExposedInput[]) => buildWorkflowValidationIssues({ graph: { nodes: [], edges: [] } as unknown as GraphWorkflowDocument, modulesById, exposedInputs, translate })
    .filter((issue) => issue.id.startsWith('input-key:') && issue.severity === 'error')
    .map((issue) => issue.nodeId)
  assert.deepEqual(flagged([input('a', 'prompt'), input('b', 'b:value'), input('c', 'size.v2')]), [])
  assert.deepEqual(flagged([input('a', 'prompt'), input('b', 'prompt')]), ['a', 'b'], 'a key two inputs use')
  assert.deepEqual(flagged([input('a', 'b:value'), input('b', 'b:value')]), ['a', 'b'], "another input's node:port")
  assert.deepEqual(flagged([input('a', 'my key'), input('b', 'x:y'), input('c', '-lead')]), ['a', 'b', 'c'], 'malformed fixed keys')
})

test('editor: a run value given under a fixed key fills the required port it feeds', () => {
  const module = CASE_MODULES.find((candidate) => candidate.exposed_inputs.some((port) => port.required && port.default_value === undefined && port.data_type === 'text'))!
  const port = module.exposed_inputs.find((candidate) => candidate.required && candidate.default_value === undefined && candidate.data_type === 'text')!
  const graph = { nodes: [{ id: 'n', module_id: module.id, position: { x: 0, y: 0 } }], edges: [] } as unknown as GraphWorkflowDocument
  const exposedInputs: GraphWorkflowExposedInput[] = [{ id: 'subject', node_id: 'n', port_key: port.key, label: 'Subject', data_type: 'text', required: true }]
  const waiting = (runtimeInputValues: Record<string, unknown>) => buildWorkflowValidationIssues({ graph, modulesById, exposedInputs, runtimeInputValues, translate })
    .some((issue) => issue.id === `missing-input:n:${port.key}`)
  assert.equal(waiting({}), true)
  assert.equal(waiting({ subject: 'a fox' }), false)
})

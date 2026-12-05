import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CASE_MODULES, GRAPH_VALIDATION_CASES, PARTIAL_RUN_GRAPH } from '../../backend/test/graph-validation-cases'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { TranslationInput } from '../src/i18n'
import type { GraphWorkflowDocument, ModuleDefinitionRecord } from '../src/lib/api-module-graph'
import { buildWorkflowValidationIssues, findWorkflowRunBlocker } from '../src/features/module-graph/module-graph-validation'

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

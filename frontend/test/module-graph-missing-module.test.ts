import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { GraphWorkflowRecord, ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { WorkflowValidationIssue } from '../src/features/module-graph/module-graph-types'
import { buildFlowFromGraphRecord, buildGraphPayload } from '../src/features/module-graph/module-graph-flow'

function builtinModule(id: number, operationKey: string): ModuleDefinitionRecord {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === operationKey)
  assert.ok(definition, operationKey)
  return {
    id, name: definition.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModuleDefinitionRecord['exposed_inputs'],
    output_ports: definition.outputPorts as ModuleDefinitionRecord['output_ports'],
    internal_fixed_values: definition.internalFixedValues,
    ui_schema: definition.uiSchema as ModuleUiFieldDefinition[],
    version: 1, is_active: true, created_date: '', updated_date: '',
  }
}

const modules = [builtinModule(1, 'system.constant_text'), builtinModule(2, 'system.final_result')]
const graph = {
  nodes: [
    { id: 'text', module_id: 1, label: '텍스트', position: { x: 0, y: 0 }, input_values: { text: '비 오는 골목' } },
    { id: 'gone', module_id: 9999, label: '번역', position: { x: 300, y: 0 }, input_values: { target_language: 'English', __workflow_input_enabled: false } },
    { id: 'result', module_id: 2, label: '최종 결과', position: { x: 600, y: 0 }, input_values: {} },
  ],
  edges: [
    { id: 'in', source_node_id: 'text', source_port_key: 'text', target_node_id: 'gone', target_port_key: 'text' },
    { id: 'out', source_node_id: 'gone', source_port_key: 'text', target_node_id: 'result', target_port_key: 'value' },
  ],
}
const record = { id: 31, name: 'missing', description: '', folder_id: null, revision: 1, graph } as unknown as GraphWorkflowRecord

test('a node whose module is gone keeps its values and links through a load and a save', () => {
  const { nodes, edges } = buildFlowFromGraphRecord(record, modules)
  const gone = nodes.find((node) => node.id === 'gone')
  assert.equal(gone?.data.missingModule, true)
  assert.deepEqual(gone.data.module.exposed_inputs.map((port) => port.key), ['text', 'target_language'])
  assert.deepEqual(gone.data.module.output_ports.map((port) => port.key), ['text'])
  const saved = JSON.parse(JSON.stringify(buildGraphPayload(nodes, edges)))
  assert.deepEqual(saved.nodes, graph.nodes)
  assert.deepEqual(saved.edges, graph.edges)
})

test('the editor check shows the missing module as an error, as the server refuses that run', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const { act, createElement: h, useLayoutEffect } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { I18nProvider } = await import('../src/i18n')
  const { useModuleGraphPageViewModel } = await import('../src/features/module-graph/use-module-graph-page-view-model')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'en' } })
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const { nodes, edges } = buildFlowFromGraphRecord(record, modules)
  let issues: WorkflowValidationIssue[] = []
  function Editor() {
    const current = useModuleGraphPageViewModel({
      workflowName: 'missing', workflowDescription: '', nodes, edges, workflowView: 'edit', lastSavedSnapshot: '', draftWorkflowFolderId: null,
      publicPageDraft: null, selectedGraphId: null, selectedGraphWorkflow: null, graphWorkflowFolders: [], selectedFolderId: null, modules,
      selectedNodeId: null, selectedEdgeId: null, settings: null, workflowExposedInputs: [], workflowRunInputValues: {},
    }).editorValidationIssues
    useLayoutEffect(() => { issues = current })
    return null
  }
  await act(async () => root.render(h(QueryClientProvider, { client }, h(I18nProvider, null, h(Editor)))))
  assert.deepEqual(issues.filter((issue) => issue.severity === 'error').map((issue) => issue.id), ['missing-module:gone'])
  assert.equal(issues.find((issue) => issue.id === 'missing-module:gone')?.nodeLabel, 'Missing module', 'named as on its card')
})

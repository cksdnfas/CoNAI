import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphEdge, ModuleGraphNode } from '../src/features/module-graph/module-graph-types'
import { WORKFLOW_INPUT_ENABLED_KEY } from '../src/features/module-graph/module-graph-workflow-inputs'
import { buildHandleId } from '../src/features/module-graph/module-graph-ports'

function node(id: string, operationKey: string, label?: string, inputValues: Record<string, unknown> = {}): ModuleGraphNode {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === operationKey)
  assert.ok(definition, operationKey)
  const module: ModuleDefinitionRecord = {
    id: 1, name: definition.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModuleDefinitionRecord['exposed_inputs'],
    output_ports: definition.outputPorts as ModuleDefinitionRecord['output_ports'],
    internal_fixed_values: definition.internalFixedValues,
    ui_schema: definition.uiSchema as ModuleUiFieldDefinition[],
    version: 1, is_active: true, created_date: '', updated_date: '',
  }
  return { id, type: 'module', position: { x: 0, y: 0 }, data: { module, label, inputValues } }
}

const link = (source: string, sourcePort: string, target: string, targetPort: string): ModuleGraphEdge => (
  { id: `${source}-${target}`, source, target, sourceHandle: buildHandleId('out', sourcePort), targetHandle: buildHandleId('in', targetPort) }
)

test('with the public page on, every run input that blocks it gets its own row, and turning one off drops its row', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  const observer = class { observe() {} unobserve() {} disconnect() {} }
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
    Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, Event: dom.window.Event, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: observer, IntersectionObserver: observer, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const { act, createElement: h, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { WorkflowEditorSettings } = await import('../src/features/module-graph/components/workflow-editor-settings')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  client.setQueryData(['auth-permission-groups', 'all'], [])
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

  // Two run inputs, each reaching a port a guest may not pick: the address an API call goes to, and whose character loads.
  const edges = [link('address', 'text', 'api', 'url'), link('character', 'number', 'profile', 'profile_id')]
  const focused: Array<[string, string]> = []
  const Host = () => {
    const [nodes, setNodes] = useState<ModuleGraphNode[]>(() => [
      node('address', 'system.constant_text', '주소', { [WORKFLOW_INPUT_ENABLED_KEY]: true }),
      node('character', 'system.constant_number', '캐릭터', { [WORKFLOW_INPUT_ENABLED_KEY]: true }),
      node('api', 'system.api_request'),
      node('profile', 'system.load_chat_profile'),
    ])
    return h(WorkflowEditorSettings, {
      workflowName: 'blocked', workflowDescription: '', folders: [], folderId: null,
      publicPage: { isPublicPage: true, publicSlug: 'blocked', publicQueueMaxCount: '1', publicQueueRoleLimits: {} },
      nodes, edges,
      onWorkflowDescriptionChange: () => {}, onFolderChange: () => {}, onPublicPageChange: () => {},
      onFocusNode: (nodeId: string, portKey: string) => { focused.push([nodeId, portKey]) },
      onRunInputOff: (nodeId: string) => setNodes((current) => current.map((entry) => entry.id === nodeId
        ? { ...entry, data: { ...entry.data, inputValues: { ...entry.data.inputValues, [WORKFLOW_INPUT_ENABLED_KEY]: false } } }
        : entry)),
    })
  }
  await act(async () => root.render(h(QueryClientProvider, { client }, h(I18nProvider, null, h(TooltipProvider, null, h(Host))))))

  const blockerRows = () => [...document.querySelectorAll('[data-slot="setting-row"]')].filter((row) => row.textContent?.includes('→'))
  const button = (row: Element, label: string) => {
    const found = [...row.querySelectorAll('button')].find((candidate) => candidate.getAttribute('aria-label') === label)
    assert.ok(found, label)
    return found
  }
  assert.deepEqual(blockerRows().map((row) => row.textContent), ['주소 → API 요청 · URL', '캐릭터 → 캐릭터 불러오기 · 캐릭터'])

  await act(async () => { button(blockerRows()[1], '노드로 가기').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.deepEqual(focused, [['profile', 'profile_id']], 'goes to the node the input reaches, at that port')

  await act(async () => { button(blockerRows()[0], '실행 입력 끄기').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.deepEqual(blockerRows().map((row) => row.textContent), ['캐릭터 → 캐릭터 불러오기 · 캐릭터'])
})

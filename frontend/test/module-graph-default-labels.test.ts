import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphNode } from '../src/features/module-graph/module-graph-types'

/** A built-in node as the editor gets it from the API. */
function builtinModule(operationKey: string): ModuleDefinitionRecord {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === operationKey)
  assert.ok(definition, operationKey)
  return {
    id: 1, name: definition.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModuleDefinitionRecord['exposed_inputs'],
    output_ports: definition.outputPorts as ModuleDefinitionRecord['output_ports'],
    internal_fixed_values: definition.internalFixedValues,
    ui_schema: definition.uiSchema as ModuleUiFieldDefinition[],
    version: 1, is_active: true, created_date: '', updated_date: '',
  }
}

// Each select left empty names the value the node runs with by the word its list shows, not the stored value.
const DEFAULT_LABELS: Array<[operationKey: string, fieldKey: string, shown: string]> = [
  ['system.logic_compare', 'operator', '기본: 같음'],
  ['system.logic_value_presence', 'mode', '기본: 값 존재'],
  ['system.library_search', 'media_kind', '기본: 이미지'],
  ['system.library_search', 'sort', '기본: 최신순'],
  ['system.group_images', 'mode', '기본: 목록'],
  ['system.video_frame', 'position', '기본: 처음'],
  ['system.image_resize', 'fit', '기본: 안에 맞추기'],
  ['system.image_resize', 'format', '기본: PNG'],
]

test('an empty select shows its default by the option label on the card and in the panel', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  let coarsePointer = false
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (media: string) => ({ matches: coarsePointer, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
  })
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLInputElement: dom.window.HTMLInputElement, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })

  const { act, createElement: h } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { ReactFlowProvider } = await import('@xyflow/react')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { SnackbarProvider } = await import('../src/components/ui/snackbar-provider')
  const { ModuleGraphNodeActionsContext } = await import('../src/features/module-graph/components/module-graph-canvas-context')
  const { ModuleGraphNodeBody } = await import('../src/features/module-graph/components/module-graph-node-layout-renderer')
  const { NodeInspectorPanel } = await import('../src/features/module-graph/components/node-inspector-panel')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['auth-status'], { authenticated: true, hasCredentials: true, accountId: 1 })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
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

  const actions = new Proxy({}, { get: () => () => {} })
  let mount = 0
  // A fresh mount per render: the panel reads the pointer kind once when it mounts.
  const render = async (child: ReturnType<typeof h>) => {
    mount += 1
    await act(async () => root.render(
      h(QueryClientProvider, { client }, h(I18nProvider, null, h(TooltipProvider, null, h(SnackbarProvider, null, h(ReactFlowProvider, null,
        h(ModuleGraphNodeActionsContext.Provider, { key: mount, value: actions as never }, child)))))),
    ))
    return document.getElementById('root')!
  }
  const shownText = (select: HTMLSelectElement | null) => select?.selectedOptions[0]?.textContent ?? null
  const noop = () => {}

  let onCards = 0
  for (const [operationKey, fieldKey, shown] of DEFAULT_LABELS) {
    const module = builtinModule(operationKey)
    const node: ModuleGraphNode = { id: 'node-1', type: 'module', position: { x: 0, y: 0 }, data: { module, inputValues: {}, connectedInputKeys: [], connectedOutputKeys: [] } }
    const field = module.ui_schema?.find((candidate) => candidate.key === fieldKey)
    assert.ok(field, `${operationKey}.${fieldKey}`)

    coarsePointer = false
    const cardRoot = await render(h(ModuleGraphNodeBody, { id: node.id, data: node.data, connectedInputKeys: new Set<string>(), connectedOutputKeys: new Set<string>(), visibleOutputPorts: module.output_ports }))
    const onCard = cardRoot.querySelector<HTMLSelectElement>(`select[aria-label="${field.label}"]`)
    if (onCard) {
      onCards += 1
      assert.equal(shownText(onCard), shown, `${operationKey}.${fieldKey} on the card`)
    }

    // On a phone every setting is edited in the panel.
    coarsePointer = true
    const panelRoot = await render(h(NodeInspectorPanel, { nodes: [node], selectedNode: node, selectedEdge: null, onNodeLabelChange: noop, onNodeValueChange: noop, onNodeValueClear: noop, onNodeImageChange: noop }))
    assert.equal(shownText(panelRoot.querySelector<HTMLSelectElement>(`[data-field-key="${fieldKey}"] select`)), shown, `${operationKey}.${fieldKey} in the panel`)
  }
  assert.ok(onCards > 0, 'some of these selects sit on the card')
})

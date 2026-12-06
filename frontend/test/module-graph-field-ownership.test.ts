import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphNode } from '../src/features/module-graph/module-graph-types'
import { setExclusiveNodeInputValue } from '../src/features/module-graph/module-graph-exclusive-inputs'
import { getVisibleModuleOutputPorts } from '../src/features/module-graph/module-graph-output-ports'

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

function moduleNode(module: ModuleDefinitionRecord, inputValues: Record<string, unknown> = {}): ModuleGraphNode {
  return { id: 'node-1', type: 'module', position: { x: 0, y: 0 }, data: { module, inputValues, connectedInputKeys: [], connectedOutputKeys: [] } }
}

test('every node setting is edited on the desktop card or in the panel, never neither; phones edit all in the panel', async (t) => {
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
  const { ModuleGraphNodeActionsContext } = await import('../src/features/module-graph/components/module-graph-canvas-context')
  const { ModuleGraphNodeBody } = await import('../src/features/module-graph/components/module-graph-node-layout-renderer')
  const { NodeInspectorPanel } = await import('../src/features/module-graph/components/node-inspector-panel')
  const { getStandaloneNodeUiFields } = await import('../src/features/module-graph/components/node-inspector-panel-helpers')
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

  const changes: Array<[string, unknown]> = []
  const actions = new Proxy({}, { get: (_target, name) => name === 'changeValue' ? (_id: string, key: string, value: unknown) => changes.push([key, value]) : () => {} })
  let mount = 0
  // A fresh mount per render: the panel reads the pointer kind once when it mounts.
  const render = async (child: ReturnType<typeof h>) => {
    mount += 1
    await act(async () => root.render(
      h(QueryClientProvider, { client }, h(I18nProvider, null, h(TooltipProvider, null, h(ReactFlowProvider, null,
        h(ModuleGraphNodeActionsContext.Provider, { key: mount, value: actions as never }, child))))),
    ))
    return document.getElementById('root')!
  }
  const renderCard = (node: ModuleGraphNode) => render(h(ModuleGraphNodeBody, {
    id: node.id, data: node.data, connectedInputKeys: new Set<string>(), connectedOutputKeys: new Set<string>(), visibleOutputPorts: node.data.module.output_ports,
  }))
  const noop = () => {}
  const renderPanel = (node: ModuleGraphNode) => render(h(NodeInspectorPanel, {
    nodes: [node], selectedNode: node, selectedEdge: null,
    onNodeLabelChange: noop, onNodeValueChange: noop, onNodeValueClear: noop, onNodeImageChange: noop,
  }))

  const table: Array<{ operationKey: string; card: string[]; values?: Record<string, unknown> }> = [
    { operationKey: 'system.logic_compare', card: ['operator'] },
    { operationKey: 'system.logic_text_match', card: ['mode'] },
    { operationKey: 'system.logic_value_presence', card: ['mode'] },
    // A node with its own card layout keeps placing its settings itself (the type only matters for "type is").
    { operationKey: 'system.logic_if_branch', card: ['mode', 'expected_type'], values: { mode: 'type_is' } },
  ]
  for (const { operationKey, card, values } of table) {
    const node = moduleNode(builtinModule(operationKey), values)
    const fields = getStandaloneNodeUiFields(node)
    const cardRoot = await renderCard(node)
    const onCard = fields.filter((field) => cardRoot.querySelector(`[aria-label="${field.label}"]`)).map((field) => field.key)
    assert.deepEqual(onCard, card, `${operationKey}: settings the card edits`)
    for (const [device, coarse] of [['desktop', false], ['phone', true]] as const) {
      coarsePointer = coarse
      const panelRoot = await renderPanel(node)
      const inPanel = fields.filter((field) => panelRoot.querySelector(`[data-field-key="${field.key}"]`)).map((field) => field.key)
      for (const field of fields) {
        const owners = Number(onCard.includes(field.key)) + Number(inPanel.includes(field.key))
        if (device === 'desktop') assert.equal(owners, 1, `${operationKey}.${field.key} on desktop: card ${onCard.includes(field.key)}, panel ${inPanel.includes(field.key)}`)
        else assert.ok(inPanel.includes(field.key), `${operationKey}.${field.key} on a phone is edited in the panel`)
      }
    }
  }

  // A text input takes several lines in the panel: the judge's choices are one per line.
  coarsePointer = false
  const judge = moduleNode(builtinModule('system.judge_text'), { mode: 'choice' })
  const panelRoot = await renderPanel(judge)
  assert.ok(panelRoot.querySelector('[data-field-key="choices"] textarea'), 'choices are a multi-line box')

  // A 0..1 setting steps by its own step on the card, not by 1.
  const cardRoot = await renderCard(judge)
  const next = cardRoot.querySelector<HTMLButtonElement>('button[aria-label="기준 · 다음"]')
  assert.ok(next, 'threshold stepper')
  await act(async () => next.click())
  assert.deepEqual(changes[changes.length - 1], ['threshold', 0.55])
})

test('picking a chat profile or dropping the appearance setting drops the outfit name with it', () => {
  const node = moduleNode(builtinModule('system.generate_with_chat_preset'), { character_setting_id: 7, character_outfit: 'swimsuit' })
  assert.deepEqual(setExclusiveNodeInputValue(node, 'profile_id', 3), { profile_id: 3 })
  assert.deepEqual(setExclusiveNodeInputValue(node, 'character_setting_id', undefined), {})
  assert.deepEqual(setExclusiveNodeInputValue(node, 'character_setting_id', 9), { character_setting_id: 9, character_outfit: 'swimsuit' })
  assert.deepEqual(setExclusiveNodeInputValue(node, 'character_outfit', undefined), { character_setting_id: 7 })
})

test('an image API node drops its model when the provider it runs with changes, and keeps it otherwise', () => {
  const imageApi = builtinModule('system.generate_image_api')
  const unset = moduleNode(imageApi, { model: 'gpt-image-2.6-flare' })
  assert.deepEqual(setExclusiveNodeInputValue(unset, 'provider', 'openai'), { provider: 'openai', model: 'gpt-image-2.6-flare' }, 'unset already runs on openai')
  assert.deepEqual(setExclusiveNodeInputValue(unset, 'provider', 'gemini'), { provider: 'gemini' })
  const gemini = moduleNode(imageApi, { provider: 'gemini', model: 'gemini-3-pro-image' })
  assert.deepEqual(setExclusiveNodeInputValue(gemini, 'provider', 'gemini'), { provider: 'gemini', model: 'gemini-3-pro-image' })
  assert.deepEqual(setExclusiveNodeInputValue(gemini, 'provider', undefined), {}, 'a cleared provider runs on openai again')
})

test('the LLM node shows its JSON output with the advanced outputs even without a JSON form', () => {
  const keys = (includeAdvanced: boolean) => getVisibleModuleOutputPorts(builtinModule('system.call_llm'), {}, { includeAdvanced }).map((port) => port.key)
  assert.deepEqual(keys(false), ['text'])
  assert.deepEqual(keys(true), ['text', 'json', 'metadata'])
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { GraphWorkflowExposedInput, ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphNode } from '../src/features/module-graph/module-graph-types'

/** Node fields that follow another field, typed values on "anything" inputs, and the run form's on/off switch. */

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

function moduleNode(module: ModuleDefinitionRecord, inputValues: Record<string, unknown> = {}, linked: string[] = []): ModuleGraphNode {
  return { id: 'node-1', type: 'module', position: { x: 0, y: 0 }, data: { module, inputValues, connectedInputKeys: linked, connectedOutputKeys: [] } }
}

async function mount(t: { after: (fn: () => Promise<void>) => void }) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  const pointer = { coarse: false }
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (media: string) => ({ matches: pointer.coarse, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
  })
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLButtonElement: dom.window.HTMLButtonElement,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })

  const React = await import('react')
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
    await React.act(async () => root.unmount())
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const calls: Array<[action: string, key: string, value?: unknown]> = []
  const actions = new Proxy({}, {
    get: (_target, name) => (_id: string, key: string, value?: unknown) => { if (name === 'changeValue' || name === 'clearValue') calls.push([String(name), key, value]) },
  })
  const h = React.createElement
  let mountKey = 0
  // A fresh mount per render: the panel reads the pointer kind once when it mounts.
  const render = async (child: ReturnType<typeof h>) => {
    mountKey += 1
    await React.act(async () => root.render(
      h(QueryClientProvider, { client }, h(I18nProvider, null, h(SnackbarProvider, null, h(TooltipProvider, null, h(ReactFlowProvider, null,
        h(ModuleGraphNodeActionsContext.Provider, { key: mountKey, value: actions as never }, child)))))),
    ))
    return document.getElementById('root')!
  }
  const renderCard = (node: ModuleGraphNode) => render(h(ModuleGraphNodeBody, {
    id: node.id, data: node.data, connectedInputKeys: new Set(node.data.connectedInputKeys), connectedOutputKeys: new Set<string>(), visibleOutputPorts: node.data.module.output_ports,
  }))
  const noop = () => {}
  const renderPanel = (node: ModuleGraphNode, coarse: boolean, onNodeValueChange: (id: string, key: string, value: unknown) => void = noop) => {
    pointer.coarse = coarse
    return render(h(NodeInspectorPanel, {
      nodes: [node], selectedNode: node, selectedEdge: null,
      onNodeLabelChange: noop, onNodeValueChange, onNodeValueClear: noop, onNodeImageChange: noop,
    }))
  }
  const typeAndCommit = (input: HTMLInputElement, value: string) => React.act(async () => {
    input.focus()
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  const press = (element: Element) => React.act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) element.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }))
  })
  return { h, render, renderCard, renderPanel, typeAndCommit, press, calls }
}

const shown = (root: Element, labels: string[]) => labels.filter((label) => root.querySelector(`[aria-label="${label}"]`))

test('a node field shows only while the field it follows holds a listed value, unless a link feeds either', async (t) => {
  const { renderCard, renderPanel, calls } = await mount(t)
  const imageApi = builtinModule('system.generate_image_api')
  const providerFields = ['크기', '품질', '배경', '형식', '비율', '해상도']
  assert.deepEqual(shown(await renderCard(moduleNode(imageApi)), providerFields), ['크기', '품질', '배경', '형식'], 'openai by default')
  assert.deepEqual(shown(await renderCard(moduleNode(imageApi, { provider: 'gemini', size: '1024x1024' })), providerFields), ['비율', '해상도'])
  assert.deepEqual(calls, [], 'a hidden field keeps its saved value')
  const linkedSize = await renderCard(moduleNode(imageApi, { provider: 'gemini' }, ['size']))
  assert.match(linkedSize.textContent ?? '', /크기/, 'a linked field is never hidden')
  assert.deepEqual(shown(await renderCard(moduleNode(imageApi, {}, ['provider'])), providerFields), providerFields, 'a linked provider is known only at run time')

  const wake = builtinModule('system.wake_chat_room')
  assert.deepEqual(shown(await renderCard(moduleNode(wake)), ['캐릭터', '채팅방']), ['캐릭터'])
  assert.deepEqual(shown(await renderCard(moduleNode(wake, { target: 'room' })), ['캐릭터', '채팅방']), ['채팅방'])

  const ifBranch = builtinModule('system.logic_if_branch')
  assert.deepEqual(shown(await renderCard(moduleNode(ifBranch)), ['조건 방식', '기대 타입']), ['조건 방식'])
  const hasCompareRow = async (inputValues: Record<string, unknown>, linked: string[] = []) => /비교 값/.test((await renderCard(moduleNode(ifBranch, inputValues, linked))).textContent ?? '')
  assert.equal(await hasCompareRow({}), false, 'checking for a value (the default) compares with nothing')
  assert.equal(await hasCompareRow({ mode: 'exists' }), false)
  assert.equal(await hasCompareRow({ mode: 'type_is' }), false, 'a type check reads 기대 타입 instead')
  assert.equal(await hasCompareRow({ mode: 'greater_than' }), true)
  assert.equal(await hasCompareRow({ mode: 'regex' }), true)
  assert.equal(await hasCompareRow({ mode: 'exists' }, ['compare_value']), true, 'a linked compare value stays')
  const transform = builtinModule('system.regex_text_transform')
  assert.deepEqual(shown(await renderCard(moduleNode(transform)), ['치환 문자열', '추출 그룹 번호']), ['추출 그룹 번호'])
  assert.deepEqual(shown(await renderCard(moduleNode(transform, { mode: 'replace' })), ['치환 문자열', '추출 그룹 번호']), ['치환 문자열'])

  // The panel follows the same rule: the judge's choices only in choice mode, and every field on a phone.
  const judge = builtinModule('system.judge_text')
  const fieldKeys = async (node: ModuleGraphNode, keys: string[], coarse: boolean) => {
    const root = await renderPanel(node, coarse)
    return keys.filter((key) => root.querySelector(`[data-field-key="${key}"]`))
  }
  assert.deepEqual(await fieldKeys(moduleNode(judge), ['choices', 'threshold'], true), ['threshold'])
  assert.deepEqual(await fieldKeys(moduleNode(judge, { mode: 'choice' }), ['choices', 'threshold'], false), ['choices'])
  assert.deepEqual(await fieldKeys(moduleNode(wake, { target: 'room' }), ['profile_id', 'room_id'], true), ['room_id'])
  assert.deepEqual(await fieldKeys(moduleNode(imageApi, { provider: 'gemini' }), ['size', 'aspect_ratio', 'image_size'], true), ['aspect_ratio', 'image_size'])
  assert.deepEqual(await fieldKeys(moduleNode(ifBranch), ['expected_type', 'compare_value'], true), [])
  assert.deepEqual(await fieldKeys(moduleNode(ifBranch, { mode: 'contains' }), ['expected_type', 'compare_value'], true), ['compare_value'])
})

test('an unlinked value input of any type takes a typed value: true/false and plain numbers keep their type', async (t) => {
  const { renderCard, renderPanel, typeAndCommit, calls } = await mount(t)
  const compare = builtinModule('system.logic_compare')
  const root = await renderCard(moduleNode(compare, {}, ['left']))
  assert.ok(!root.querySelector('input[aria-label="왼쪽 값"]'), 'a linked side shows its source')
  const right = root.querySelector<HTMLInputElement>('input[aria-label="오른쪽 값"]')
  assert.ok(right, 'the unlinked side is a one-line field')
  for (const [typed, stored] of [['true', true], ['false', false], ['3', 3], [' 2.5 ', 2.5], ['007', '007'], ['1e3', '1e3'], ['Infinity', 'Infinity'], ['True', 'True'], ['1 a', '1 a']] as const) {
    calls.length = 0
    await typeAndCommit(right, typed)
    assert.deepEqual(calls, [['changeValue', 'right', stored]], JSON.stringify(typed))
  }
  const stored = (await renderCard(moduleNode(compare, { right: false }))).querySelector<HTMLInputElement>('input[aria-label="오른쪽 값"]')
  assert.equal(stored?.value, 'false', 'a stored boolean reads back as typed')
  calls.length = 0
  await typeAndCommit(stored!, '')
  assert.deepEqual(calls, [['clearValue', 'right', undefined]], 'an empty box clears the value')

  assert.deepEqual(shown(await renderCard(moduleNode(builtinModule('system.logic_condition_select'))), ['참 값', '거짓 값']), ['참 값', '거짓 값'])
  assert.deepEqual(shown(await renderCard(moduleNode(builtinModule('system.logic_if_branch'), { mode: 'equals' })), ['입력값', '비교 값']), ['비교 값'], 'the value IF passes on only takes a link')
  assert.ok(!(await renderCard(moduleNode(builtinModule('system.final_result')))).querySelector('input[aria-label="값"]'), 'a final result only takes a link')

  // Phones type it in the panel; on a desktop the card owns it.
  const panelChanges: unknown[][] = []
  const phone = await renderPanel(moduleNode(compare, {}, ['left']), true, (_id, key, value) => panelChanges.push([key, value]))
  assert.ok(!phone.querySelector('[data-field-key="left"]'), 'a linked side has no panel field')
  const phoneRight = phone.querySelector<HTMLInputElement>('[data-field-key="right"] input')
  assert.ok(phoneRight)
  await typeAndCommit(phoneRight, '42')
  assert.deepEqual(panelChanges, [['right', 42]])
  assert.ok(!(await renderPanel(moduleNode(compare), false)).querySelector('[data-field-key="right"]'), 'the desktop card owns the typed value')
})

test('an on/off run input is a switch on its label line with no required dot, off or its default while unset', async (t) => {
  const { h, render, renderPanel, press } = await mount(t)
  const { WorkflowInputFields } = await import('../src/features/module-graph/components/workflow-input-fields')
  const input = (id: string, defaultValue: unknown): GraphWorkflowExposedInput => ({
    id, node_id: id, port_key: 'boolean', label: id, data_type: 'boolean', ui_data_type: 'boolean', required: true, default_value: defaultValue,
  })
  const changes: unknown[][] = []
  const root = await render(h(WorkflowInputFields, {
    inputDefinitions: [input('고화질', undefined), input('밝게', true), input('예전 값', false)],
    inputValues: { '예전 값': 'true' },
    onInputValueChange: (id: string, value: unknown) => changes.push([id, value]),
    onInputImageChange: () => {},
  }))
  assert.ok(!root.querySelector('select'), 'no true/false list')
  assert.ok(!root.querySelector('[aria-label="필수"]'), 'no required dot')
  const switches = [...root.querySelectorAll('[role="switch"]')]
  assert.deepEqual(switches.map((element) => element.getAttribute('aria-checked')), ['false', 'true', 'true'])
  assert.ok(switches[0], 'a switch')
  await press(switches[0])
  assert.deepEqual(changes, [['고화질', true]])

  // The node panel's on/off value (phones) is the same switch, showing the default while unset.
  const panel = await renderPanel(moduleNode(builtinModule('system.wake_chat_room')), true)
  assert.equal(panel.querySelector('[data-field-key="wait"] [role="switch"]')?.getAttribute('aria-checked'), 'true')
})

test('a JSON field typed in the panel shows its plain placeholder, not its format notes', async (t) => {
  const { renderPanel } = await mount(t)
  const panel = await renderPanel(moduleNode(builtinModule('system.generate_image_api')), false)
  const references = panel.querySelector('[data-field-key="references"] textarea')
  assert.equal(references?.getAttribute('placeholder'), '참조 이미지 목록')
})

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
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLInputElement: dom.window.HTMLInputElement, HTMLButtonElement: dom.window.HTMLButtonElement,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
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
  return { h, dom, client, render, renderCard, renderPanel, typeAndCommit, press, calls }
}

const shown = (root: Element, labels: string[]) => labels.filter((label) => root.querySelector(`[aria-label="${label}"]`))

test('a node field shows only while the field it follows holds a listed value, unless a link feeds either', async (t) => {
  const { renderCard, renderPanel, calls } = await mount(t)
  const imageApi = builtinModule('system.generate_image_api')
  const providerFields = ['크기', '품질', '배경', '형식', '비율', '해상도']
  assert.deepEqual(shown(await renderCard(moduleNode(imageApi)), providerFields), ['크기', '품질', '배경', '형식'], 'openai by default')
  assert.deepEqual(shown(await renderCard(moduleNode(imageApi, { provider: 'gemini', size: '1024x1024' })), providerFields), ['배경', '형식', '비율', '해상도'])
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

test('final_result and add_to_group render the hybrid group_path input on cards and mobile panels without desktop duplication', async (t) => {
  const { client, renderCard, renderPanel } = await mount(t)
  client.setQueryData(['auth-status'], { authenticated: true, hasCredentials: true, accountId: 1, permissionKeys: ['content.read'] })

  for (const operationKey of ['system.final_result', 'system.add_to_group']) {
    const node = moduleNode(builtinModule(operationKey), { group_path: '프로젝트/이펙트' })

    const card = await renderCard(node)
    const cardInput = card.querySelector<HTMLInputElement>('input[aria-label="그룹 경로"]')
    const cardPicker = card.querySelector<HTMLButtonElement>('button[aria-label="기존 그룹에서 고르기"]')
    assert.ok(cardInput, `${operationKey}: card has group_path text input`)
    assert.equal(cardInput.value, '프로젝트/이펙트')
    assert.ok(cardPicker, `${operationKey}: card has existing group picker button`)
    assert.equal(cardPicker.disabled, false)

    const desktopPanel = await renderPanel(node, false)
    assert.equal(desktopPanel.querySelector('[data-field-key="group_path"]'), null, `${operationKey}: desktop panel avoids duplicating card control`)

    const mobilePanel = await renderPanel(node, true)
    const mobileInput = mobilePanel.querySelector<HTMLInputElement>('[data-field-key="group_path"] input[aria-label="그룹 경로"]')
    const mobilePicker = mobilePanel.querySelector<HTMLButtonElement>('[data-field-key="group_path"] button[aria-label="기존 그룹에서 고르기"]')
    assert.ok(mobileInput, `${operationKey}: mobile panel renders group_path text input`)
    assert.equal(mobileInput.value, '프로젝트/이펙트')
    assert.ok(mobilePicker, `${operationKey}: mobile panel renders existing group picker button`)
    assert.equal(mobilePicker.disabled, false)
  }
})

test('WorkflowInputFields renders the hybrid GroupPathInput and applies a picked nested group path', async (t) => {
  const { h, dom, client, render, press } = await mount(t)
  const { GROUPS_HIERARCHY_ALL_QUERY_KEY } = await import('../src/lib/api-groups')
  const { WorkflowInputFields } = await import('../src/features/module-graph/components/workflow-input-fields')
  client.setQueryData(['auth-status'], { authenticated: true, hasCredentials: true, accountId: 1, permissionKeys: ['content.read'] })
  client.setQueryData(GROUPS_HIERARCHY_ALL_QUERY_KEY, [
    { id: 1, name: '프로젝트', parent_id: null, auto_collect_enabled: false, image_count: 0, auto_collected_count: 0, manual_added_count: 0, child_count: 1, has_children: true },
    { id: 2, name: '이펙트', parent_id: 1, auto_collect_enabled: false, image_count: 0, auto_collected_count: 0, manual_added_count: 0, child_count: 0, has_children: false },
  ])

  const groupInput: GraphWorkflowExposedInput = {
    id: 'group-1.text',
    node_id: 'group-1',
    port_key: 'text',
    label: '대상 그룹',
    data_type: 'text',
    ui_data_type: 'text',
    ui_hint: 'group_path',
    placeholder: '프로젝트/이펙트 (비우면 실행 기본 그룹)',
    required: false,
  }
  const changes: Array<[string, unknown]> = []
  const root = await render(h(WorkflowInputFields, {
    inputDefinitions: [groupInput],
    inputValues: { 'group-1.text': '' },
    onInputValueChange: (id: string, value: unknown) => changes.push([id, value]),
    onInputImageChange: () => {},
  }))

  const textInput = root.querySelector<HTMLInputElement>('input[aria-label="대상 그룹"]')
  const pickerButton = root.querySelector<HTMLButtonElement>('button[aria-label="기존 그룹에서 고르기"]')
  assert.ok(textInput, 'renders hybrid text input')
  assert.equal(textInput.getAttribute('placeholder'), '프로젝트/이펙트 (비우면 실행 기본 그룹)')
  assert.ok(pickerButton, 'renders existing group picker button')
  assert.equal(pickerButton.disabled, false)

  await press(pickerButton)
  const dialog = dom.window.document.querySelector('[role="dialog"]')
  assert.ok(dialog, 'opens group picker modal')

  const findButtonByText = (text: string) => [...dialog.querySelectorAll('button')].find((button) => button.textContent?.trim() === text)
  const parentButton = findButtonByText('프로젝트')
  assert.ok(parentButton, 'lists root group')
  await press(parentButton)

  const childButton = findButtonByText('이펙트')
  assert.ok(childButton, 'expands and lists nested child group')
  await press(childButton)

  const applyButton = findButtonByText('적용')
  assert.ok(applyButton, 'renders apply button')
  await press(applyButton)

  assert.deepEqual(changes, [['group-1.text', '프로젝트/이펙트']])
  assert.equal(dom.window.document.querySelector('[role="dialog"]'), null, 'closes modal after apply')
})

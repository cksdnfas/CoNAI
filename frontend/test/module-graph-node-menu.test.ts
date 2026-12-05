import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'

/** The node add menu: family rows show their variants as chips, groups follow the menu's names, recent keeps siblings. */

const OPERATIONS = [
  'system.logic_and', 'system.logic_or', 'system.logic_not', 'system.constant_text', 'system.constant_image',
  'system.final_result', 'system.workflow_stop', 'system.post_to_chat_room', 'system.post_to_board', 'system.regex_text_transform',
]
const modules = OPERATIONS.map((operationKey, index): ModuleDefinitionRecord => {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === operationKey)
  assert.ok(definition, operationKey)
  return {
    id: index + 1, name: definition.name, engine_type: 'system', authoring_source: 'manual', category: definition.category, template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModuleDefinitionRecord['exposed_inputs'],
    output_ports: definition.outputPorts as ModuleDefinitionRecord['output_ports'],
    internal_fixed_values: definition.internalFixedValues, external_key: operationKey,
    ui_schema: definition.uiSchema as ModuleUiFieldDefinition[],
    version: 1, is_active: true, created_date: '', updated_date: '',
  }
})
const idOf = (operationKey: string) => OPERATIONS.indexOf(operationKey) + 1

async function openMenu(t: { after: (fn: () => Promise<void>) => void }, storedRecent?: unknown) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  if (storedRecent !== undefined) dom.window.localStorage.setItem('conai:module-graph-recent-modules', JSON.stringify(storedRecent))
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter,
    MutationObserver: dom.window.MutationObserver, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, KeyboardEvent: dom.window.KeyboardEvent, DOMRect: dom.window.DOMRect,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { ModuleGraphQuickCreateMenu } = await import('../src/features/module-graph/components/module-graph-quick-create-menu')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await React.act(async () => root.unmount())
    // Radix moves focus back on a timer after unmount; let it run while jsdom's globals are still in place.
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const picked: Array<{ operationKey: unknown; inputValues?: Record<string, unknown> }> = []
  const h = React.createElement
  await React.act(async () => root.render(h(QueryClientProvider, { client }, h(I18nProvider, null, h(TooltipProvider, null, h(ModuleGraphQuickCreateMenu, {
    mode: 'pane', anchor: { x: 10, y: 10 }, modules, recommendedModules: [],
    onSelectModule: (module, inputValues) => picked.push({ operationKey: module.internal_fixed_values?.operation_key, inputValues }),
    onClose: () => {},
  }))))))
  const group = (label: string) => document.querySelector(`[role="group"][aria-label="${label}"]`)
  const texts = (elements: Iterable<Element>) => Array.from(elements, (element) => element.textContent?.trim())
  /** A group's rows, each with the chips under it. */
  const rows = (label: string) => Array.from(group(label)?.querySelectorAll('[data-row-index]') ?? [], (row) => ({
    label: row.textContent?.trim(),
    chips: texts(row.nextElementSibling?.querySelectorAll('[role="option"]') ?? []),
  }))
  const chip = (label: string) => Array.from(document.querySelectorAll('[data-slot="toggle-chip"][role="option"]')).find((element) => element.textContent === label)!
  const press = (element: Element) => React.act(async () => { element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true })) })
  const key = (name: string) => React.act(async () => {
    document.querySelector('input')!.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))
  })
  const groupLabels = () => Array.from(document.querySelectorAll('[role="group"]'), (element) => element.getAttribute('aria-label'))
  return { picked, group, rows, chip, press, key, groupLabels, storedRecent: () => JSON.parse(dom.window.localStorage.getItem('conai:module-graph-recent-modules') ?? '[]') }
}

test('family rows list their variants as chips, and a chip adds that variant', async (t) => {
  const menu = await openMenu(t)
  assert.deepEqual(menu.rows('로직').find((row) => row.label === '논리 연산')?.chips, ['AND', 'OR', 'NOT'])
  assert.deepEqual(menu.rows('입력').find((row) => row.label === '값')?.chips, ['텍스트', '이미지'])
  assert.deepEqual(menu.rows('출력').find((row) => row.label === '메시지 게시')?.chips, ['채팅방', '게시판'])
  await menu.press(menu.chip('OR'))
  assert.deepEqual(menu.picked, [{ operationKey: 'system.logic_or', inputValues: {} }])
})

test('the result group is named 출력 and the stop node sits in 로직', async (t) => {
  const menu = await openMenu(t)
  assert.deepEqual(menu.groupLabels(), ['입력', '로직', '유틸리티', '출력'])
  assert.ok(menu.rows('로직').some((row) => row.label === '중단'))
  assert.deepEqual(menu.rows('출력').map((row) => row.label), ['메시지 게시', '최종 결과'])
})

test('←→ walk the highlighted row\'s chips, Enter adds the chip or else the row', async (t) => {
  const menu = await openMenu(t)
  assert.equal(menu.rows('입력')[0]?.label, '값')
  await menu.key('ArrowRight')
  await menu.key('ArrowRight')
  assert.equal(menu.chip('이미지').getAttribute('aria-selected'), 'true')
  assert.equal(document.activeElement, menu.chip('이미지'), 'the highlighted chip holds focus, so its focus ring marks it')
  await menu.key('Enter')
  await menu.key('ArrowLeft')
  await menu.key('ArrowLeft')
  await menu.key('Enter')
  assert.deepEqual(menu.picked.map((entry) => entry.operationKey), ['system.constant_image', 'system.constant_text'])
})

test('two variants of one module both stay in the stored recent list, next to an old entry', async (t) => {
  const menu = await openMenu(t, [idOf('system.logic_not')])
  await menu.press(menu.chip('정규식 추출'))
  await menu.press(menu.chip('치환'))
  assert.deepEqual(menu.picked.map((entry) => entry.inputValues), [{ mode: 'extract' }, { mode: 'replace' }])
  const regex = idOf('system.regex_text_transform')
  assert.deepEqual(menu.storedRecent(), [{ moduleId: regex, variantId: 'text.replace' }, { moduleId: regex, variantId: 'text.extract' }, { moduleId: idOf('system.logic_not') }])
})

test('recent shows sibling variants apart and still reads the old stored list', async (t) => {
  const menu = await openMenu(t, [
    { moduleId: idOf('system.regex_text_transform'), variantId: 'text.replace' },
    { moduleId: idOf('system.regex_text_transform'), variantId: 'text.extract' },
    { moduleId: idOf('system.constant_text'), variantId: 'value.text' },
    { moduleId: idOf('system.constant_image'), variantId: 'value.image' },
    idOf('system.logic_not'),
  ])
  assert.deepEqual(menu.rows('최근').map((row) => row.label), ['텍스트 처리 · 치환', '텍스트 처리 · 정규식 추출', '값 · 텍스트', '값 · 이미지', '논리 연산 · NOT'])
})

test('moving down to a family row brings its chips into view with it', async (t) => {
  const menu = await openMenu(t)
  const scrolled: Element[] = []
  window.HTMLElement.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
  const activeRow = () => document.querySelector('[data-row-index][aria-selected="true"]')
  for (let step = 0; step < 20 && activeRow()?.textContent?.trim() !== '메시지 게시'; step += 1) await menu.key('ArrowDown')
  assert.equal(activeRow()?.textContent?.trim(), '메시지 게시')
  const last = scrolled[scrolled.length - 1]
  assert.ok(last?.contains(activeRow()), 'the row is in view')
  assert.ok(last?.contains(menu.chip('게시판')), 'its chip row is in view too')
})

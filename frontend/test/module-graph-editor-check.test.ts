import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModuleDefinitionRecord } from '../src/lib/api-module-graph'
import type { ModuleGraphNode } from '../src/features/module-graph/module-graph-types'

/** The node editor's pieces the editor check found: where new nodes land, the run input pencil and the panel tabs. */

const constantText = {
  id: 1, name: '상수 텍스트', engine_type: 'system', authoring_source: 'manual', template_defaults: {},
  internal_fixed_values: { operation_key: 'system.constant_text' },
  exposed_inputs: [{ key: 'text', label: '텍스트', direction: 'input', data_type: 'text' }],
  output_ports: [{ key: 'text', label: '텍스트', direction: 'output', data_type: 'text' }],
  ui_schema: [], version: 1, is_active: true, created_date: '', updated_date: '',
} as ModuleDefinitionRecord

async function mount(t: { after: (fn: () => Promise<void>) => void }) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) })
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter,
    MutationObserver: dom.window.MutationObserver, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, KeyboardEvent: dom.window.KeyboardEvent,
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
  const { FeaturePermissionsContext, resolveFeaturePermissions } = await import('../src/features/auth/use-feature-permissions')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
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
  const h = React.createElement
  const render = (child: React.ReactNode) => React.act(async () => root.render(
    h(QueryClientProvider, { client }, h(I18nProvider, null, h(TooltipProvider, null, h(FeaturePermissionsContext.Provider, { value: resolveFeaturePermissions([], true) }, child)))),
  ))
  const press = (element: Element) => React.act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) element.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }))
  })
  return { React, h, render, press, dom }
}

test('nodes added at one spot step clear of each other, a free spot keeps its node', async (t) => {
  const { React, h, render } = await mount(t)
  const { useModuleGraphEditorInteractions } = await import('../src/features/module-graph/use-module-graph-editor-interactions')
  const noop = () => {}
  const latest: { current: { nodes: ModuleGraphNode[]; add: (module: ModuleDefinitionRecord, options?: { position?: { x: number; y: number } }) => void } | null } = { current: null }
  const Host = () => {
    const [nodes, setNodes] = React.useState<ModuleGraphNode[]>([])
    const [edges, setEdges] = React.useState<never[]>([])
    const interactions = useModuleGraphEditorInteractions({
      nodes, edges, modules: [constantText], selectedNodeId: null, selectedEdgeId: null, selectedFolderId: null, setNodes, setEdges: setEdges as never,
      setSelectedGraphId: noop, setDraftWorkflowFolderId: noop, setSelectedNodeId: noop, setSelectedEdgeId: noop, setWorkflowName: noop, setWorkflowDescription: noop,
      setWorkflowExposedInputs: noop, setWorkflowRunInputValues: noop, setLastSavedSnapshot: noop, onEditorGraphReplaced: noop,
      confirmDiscardUnsavedChanges: async () => true, fitViewAfterAutoLayout: noop, showSnackbar: noop,
    })
    React.useEffect(() => { latest.current = { nodes, add: interactions.handleAddModuleNode } })
    return null
  }
  await render(h(Host))
  for (const position of [{ x: 100, y: 100 }, { x: 100, y: 100 }, { x: 100, y: 100 }, { x: 600, y: 100 }]) {
    await React.act(async () => latest.current!.add(constantText, { position }))
  }
  assert.deepEqual(latest.current!.nodes.map((node) => node.position), [{ x: 100, y: 100 }, { x: 148, y: 148 }, { x: 196, y: 196 }, { x: 600, y: 100 }])
})

test('nodes added at the view center stay on screen: the cascade goes on a column over, then half a step over once full, never on a node', async (t) => {
  const { React, h, render } = await mount(t)
  const { useModuleGraphEditorInteractions } = await import('../src/features/module-graph/use-module-graph-editor-interactions')
  type AddOptions = { position?: { x: number; y: number }; bounds?: { left: number; top: number; right: number; bottom: number } }
  const noop = () => {}
  const latest: { current: { nodes: ModuleGraphNode[]; add: (module: ModuleDefinitionRecord, options?: AddOptions) => void } | null } = { current: null }
  const Host = () => {
    const [nodes, setNodes] = React.useState<ModuleGraphNode[]>([])
    const [edges, setEdges] = React.useState<never[]>([])
    const interactions = useModuleGraphEditorInteractions({
      nodes, edges, modules: [constantText], selectedNodeId: null, selectedEdgeId: null, selectedFolderId: null, setNodes, setEdges: setEdges as never,
      setSelectedGraphId: noop, setDraftWorkflowFolderId: noop, setSelectedNodeId: noop, setSelectedEdgeId: noop, setWorkflowName: noop, setWorkflowDescription: noop,
      setWorkflowExposedInputs: noop, setWorkflowRunInputValues: noop, setLastSavedSnapshot: noop, onEditorGraphReplaced: noop,
      confirmDiscardUnsavedChanges: async () => true, fitViewAfterAutoLayout: noop, showSnackbar: noop,
    })
    React.useEffect(() => { latest.current = { nodes, add: interactions.handleAddModuleNode } })
    return null
  }
  await render(h(Host))
  // A 1152×336 view: a node needs 288×144 of it to show, so slots run to x 864 and y 192.
  const bounds = { left: 0, top: 0, right: 1152, bottom: 336 }
  const center = { x: 336, y: 96 }
  for (let index = 0; index < 10; index += 1) {
    await React.act(async () => latest.current!.add(constantText, { position: center, bounds }))
  }
  await React.act(async () => latest.current!.add(constantText, { position: { x: 5000, y: 5000 }, bounds }))
  await React.act(async () => latest.current!.add(constantText, { position: center, bounds }))
  assert.deepEqual(latest.current!.nodes.map((node) => node.position), [
    { x: 336, y: 96 }, { x: 384, y: 144 }, { x: 432, y: 192 },
    { x: 624, y: 96 }, { x: 672, y: 144 }, { x: 720, y: 192 },
    { x: 48, y: 96 }, { x: 96, y: 144 }, { x: 144, y: 192 },
    { x: 360, y: 120 },
    { x: 864, y: 192 },
    { x: 408, y: 168 },
  ])
  const spots = latest.current!.nodes.map(({ position }) => `${position.x},${position.y}`)
  assert.equal(new Set(spots).size, spots.length, 'no node sits exactly on another')
  for (const { position } of latest.current!.nodes) {
    assert.ok(position.x >= bounds.left && position.x + 288 <= bounds.right && position.y >= bounds.top && position.y + 144 <= bounds.bottom, `${position.x},${position.y} is on screen`)
  }
})

test('the run input pencil opens its name, description and key, and they are saved on the node', async (t) => {
  const { h, render, press } = await mount(t)
  const { ReactFlowProvider } = await import('@xyflow/react')
  const { WorkflowInputSourceBody } = await import('../src/features/module-graph/components/module-graph-node-card-layouts/inline-workflow-input-editor')
  const { ModuleGraphNodeActionsContext } = await import('../src/features/module-graph/components/module-graph-canvas-context')
  const { WORKFLOW_INPUT_DESCRIPTION_KEY, WORKFLOW_INPUT_ENABLED_KEY, WORKFLOW_INPUT_KEY_KEY, WORKFLOW_INPUT_LABEL_KEY } = await import('../src/features/module-graph/module-graph-workflow-inputs')
  const changes: unknown[][] = []
  const noop = () => {}
  const actions = { changeValue: (...args: unknown[]) => changes.push(args), clearValue: noop, changeLabel: noop, changeVariant: noop, changeImage: noop, execute: noop, editInPanel: noop, duplicate: noop, toggleDisabled: noop, remove: noop, openMenu: noop }
  const data = { module: constantText, inputValues: { text: 'hi', [WORKFLOW_INPUT_ENABLED_KEY]: true } } as ModuleGraphNode['data']
  await render(h(ReactFlowProvider, null, h(ModuleGraphNodeActionsContext.Provider, { value: actions as never },
    h(WorkflowInputSourceBody, { id: 'n1', data, connectedInputKeys: new Set<string>(), connectedOutputKeys: new Set<string>(), visibleOutputPorts: constantText.output_ports, uiFieldByKey: new Map() }))))
  assert.equal(document.querySelector('input[aria-label="입력 이름"]'), null)
  await press(document.querySelector('button[aria-label="이름·설명·키"]')!)
  const name = document.querySelector<HTMLInputElement>('input[aria-label="입력 이름"]')
  const description = document.querySelector<HTMLInputElement>('input[aria-label="입력 설명"]')
  const key = document.querySelector<HTMLInputElement>('input[aria-label="입력 키"]')
  assert.ok(name && description && key, 'the pencil opens all three fields')
  const { act } = await import('react')
  const type = (input: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await type(name, '주제')
  await type(description, '그릴 것')
  await type(key, 'prompt')
  assert.deepEqual(changes, [['n1', WORKFLOW_INPUT_LABEL_KEY, '주제'], ['n1', WORKFLOW_INPUT_DESCRIPTION_KEY, '그릴 것'], ['n1', WORKFLOW_INPUT_KEY_KEY, 'prompt']])
})

test('with a node selected, the panel input tab shows the run inputs', async (t) => {
  const { h, render, press } = await mount(t)
  const { ModuleWorkflowEditorView } = await import('../src/features/module-graph/components/module-workflow-editor-view')
  const noop = () => {}
  await render(h(ModuleWorkflowEditorView, {
    isWideLayout: true, workflowName: 'w', onWorkflowNameChange: noop, isDirty: false, isNew: false, isSavingGraph: false, isExecuting: false,
    nodesCount: 1, inputsCount: 1, runsCount: 0, selectionKey: 'n1', panelFocusNonce: null, graphCanvas: null,
    nodePanel: h('p', null, 'node panel'), inputsPanel: h('p', null, 'run inputs'), runsPanel: h('p', null, 'runs'), settingsPanel: null,
    validationIssues: [], canUndo: false, canRedo: false, onValidationIssueSelect: noop, onBack: noop, onAddNode: noop, onAutoLayout: noop,
    onUndo: noop, onRedo: noop, onFitView: noop, onTestRun: noop, onSave: noop,
  }))
  assert.match(document.body.textContent ?? '', /node panel/)
  await press([...document.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent?.startsWith('입력'))!)
  assert.match(document.body.textContent ?? '', /run inputs/)
  assert.doesNotMatch(document.body.textContent ?? '', /node panel/)
})

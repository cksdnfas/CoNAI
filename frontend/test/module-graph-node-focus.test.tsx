import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { GraphWorkflowRecord, ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphNode } from '../src/features/module-graph/module-graph-types'
import type { WorkflowValidationIssue } from '../src/features/module-graph/module-graph-types'
import { buildFlowFromGraphRecord } from '../src/features/module-graph/module-graph-flow'

/** The real canvas in the editor: going to a node from a check or a publish blocker, and how links are named. */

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

const modules = [builtinModule(1, 'system.constant_text'), builtinModule(2, 'system.api_request'), builtinModule(3, 'system.final_result')]
// The fourth node's module (9999) is gone, and it has no name of its own.
const record = {
  id: 30, name: 'focus', description: '', folder_id: null, revision: 1,
  graph: {
    nodes: [
      { id: 'address', module_id: 1, label: '주소', position: { x: 0, y: 0 }, input_values: { text: 'https://example.com' } },
      { id: 'api', module_id: 2, position: { x: 600, y: 0 }, input_values: {} },
      { id: 'gone', module_id: 9999, position: { x: 0, y: 600 }, input_values: {} },
      { id: 'result', module_id: 3, position: { x: 600, y: 600 }, input_values: {} },
    ],
    edges: [
      { id: 'address-api', source_node_id: 'address', source_port_key: 'text', target_node_id: 'api', target_port_key: 'url' },
      { id: 'gone-result', source_node_id: 'gone', source_port_key: 'value', target_node_id: 'result', target_port_key: 'value' },
    ],
  },
} as unknown as GraphWorkflowRecord

const PANE = { width: 1000, height: 700 }
const CARD = { width: 240, height: 120 }

async function mount(t: { after: (fn: () => Promise<void>) => void }) {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window, 'matchMedia', { value: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) })
  // No layout in jsdom: cards and the pane get fixed sizes, and React Flow measures them as soon as it watches them.
  for (const [key, size] of [['offsetWidth', 'width'], ['offsetHeight', 'height']] as const) {
    Object.defineProperty(dom.window.HTMLElement.prototype, key, { configurable: true, get(this: HTMLElement) { return this.classList.contains('react-flow__node') ? CARD[size] : PANE[size] } })
  }
  Object.defineProperty(dom.window, 'DOMMatrixReadOnly', { value: class { m22 = 1 } })
  class MeasuringObserver {
    private readonly callback: (entries: Array<{ target: Element }>, observer: unknown) => void
    constructor(callback: (entries: Array<{ target: Element }>, observer: unknown) => void) { this.callback = callback }
    observe(target: Element) { this.callback([{ target }], this) }
    unobserve() {}
    disconnect() {}
  }
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
    SVGElement: dom.window.SVGElement, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, MutationObserver: dom.window.MutationObserver,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent,
    HTMLInputElement: dom.window.HTMLInputElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, HTMLButtonElement: dom.window.HTMLButtonElement,
    ResizeObserver: MeasuringObserver, IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })

  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { ReactFlowProvider, useEdgesState, useNodesState, useStore } = await import('@xyflow/react')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { SnackbarProvider } = await import('../src/components/ui/snackbar-provider')
  const { FeaturePermissionsContext, resolveFeaturePermissions } = await import('../src/features/auth/use-feature-permissions')
  const { ModuleWorkflowEditorView } = await import('../src/features/module-graph/components/module-workflow-editor-view')
  const { ModuleGraphCanvas } = await import('../src/features/module-graph/components/module-graph-canvas')
  const { useModuleGraphEditorShell } = await import('../src/features/module-graph/use-module-graph-editor-shell')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  client.setQueryData(['auth-status'], { authenticated: true, hasCredentials: true, accountId: 1 })
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await React.act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 0))
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const h = React.createElement
  const noop = () => {}
  const flow = buildFlowFromGraphRecord(record, modules)
  // The page's sync marks linked ports; here the two links are known.
  const linked: Record<string, Pick<ModuleGraphNode['data'], 'connectedInputKeys' | 'connectedOutputKeys'>> = {
    address: { connectedOutputKeys: ['text'] }, api: { connectedInputKeys: ['url'] }, gone: { connectedOutputKeys: ['value'] }, result: { connectedInputKeys: ['value'] },
  }
  const initialNodes = flow.nodes.map((node) => ({ ...node, data: { ...node.data, ...linked[node.id] } }))
  const view = { transform: [0, 0, 1] as [number, number, number] }
  const shellRef: { current: ReturnType<typeof useModuleGraphEditorShell> | null } = { current: null }

  /** The page's wiring of the editor, the shell and the canvas, with the run screen as one button. */
  function Workspace() {
    const [nodes, setNodes, onNodesChange] = useNodesState<ModuleGraphNode>(initialNodes)
    const [edges, setEdges, onEdgesChange] = useEdgesState(flow.edges)
    const [workflowView, setWorkflowView] = React.useState<'browse' | 'edit'>('browse')
    const [selectedNodeId, setSelectedNodeId] = React.useState<string | null>(null)
    const [selectedEdgeId, setSelectedEdgeId] = React.useState<string | null>(null)
    const [panelFocusNonce, setPanelFocusNonce] = React.useState<number | null>(null)
    const shell = useModuleGraphEditorShell({
      nodes, workflowView, shouldBlockGraphExit: false, confirmMessage: '', selectedNodeId,
      setWorkflowView, setNodes, setEdges, setSelectedNodeId, setSelectedEdgeId,
    })
    React.useLayoutEffect(() => { shellRef.current = shell })
    const issue: WorkflowValidationIssue = { id: 'url', nodeId: 'api', portKey: 'url', nodeLabel: 'API 요청', severity: 'error', title: 'URL', detail: '' }
    if (workflowView === 'browse') {
      return h('button', { type: 'button', 'data-testid': 'run-screen-issue', onClick: () => shell.focusValidationIssue(issue) })
    }
    return h(ModuleWorkflowEditorView, {
      isWideLayout: true, workflowName: 'focus', onWorkflowNameChange: noop, isDirty: false, isNew: false, isSavingGraph: false, isExecuting: false,
      nodesCount: nodes.length, inputsCount: 0, runsCount: 0, selectionKey: selectedNodeId ?? selectedEdgeId, panelFocusNonce,
      graphCanvas: h(ModuleGraphCanvas, {
        nodes, edges, modules, reactFlowColorMode: 'dark', onNodesChange, onEdgesChange,
        onNodeSelect: shell.selectNode, onEdgeSelect: shell.selectEdge, onPaneSelect: shell.clearSelection, onSelectionChange: shell.syncCanvasSelection,
        focusRequest: shell.focusRequest, onFocusRequestDone: shell.clearFocusRequest,
        onConnect: noop, onAddModuleNode: noop, onCopySelection: async () => false, onPasteSelection: async () => false, onDuplicateNodes: noop,
        onDisconnectAllNodeConnections: noop, onToggleNodeDisabled: noop, onRemoveNodeById: noop, isValidConnection: () => true, fitViewKey: 1,
        nodeActions: { changeValue: noop, clearValue: noop, changeLabel: noop, changeVariant: noop, changeImage: noop, execute: noop, editInPanel: noop },
        executionLocked: false, onUndo: noop, onRedo: noop, onAutoLayout: noop,
      }),
      nodePanel: selectedNodeId ? h('p', { 'data-testid': 'inspector' }, `${selectedNodeId}:${shell.highlightedPortKey ?? ''}`) : null,
      inputsPanel: h('p', null, 'run inputs'), runsPanel: h('p', null, 'runs'),
      // A publish blocker row: "go to node" edits the node in the panel and centers it, as the page does.
      settingsPanel: h('button', { type: 'button', 'data-testid': 'go-to-node', onClick: () => { shell.selectNode('address'); setPanelFocusNonce(Date.now()); shell.focusNode('address', 'text') } }),
      validationIssues: [], canUndo: false, canRedo: false, onValidationIssueSelect: shell.focusValidationIssue,
      onBack: noop, onAddNode: noop, onAutoLayout: noop, onUndo: noop, onRedo: noop, onFitView: noop, onTestRun: noop, onSave: noop,
    })
  }
  function ViewProbe() {
    const transform = useStore((state) => state.transform)
    React.useLayoutEffect(() => { view.transform = transform })
    return null
  }
  await React.act(async () => root.render(
    h(QueryClientProvider, { client }, h(I18nProvider, null, h(SnackbarProvider, null, h(TooltipProvider, null,
      h(FeaturePermissionsContext.Provider, { value: resolveFeaturePermissions([], true) }, h(ReactFlowProvider, null, h(Workspace), h(ViewProbe))))))),
  ))

  const press = (element: Element) => React.act(async () => {
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) element.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, view: dom.window as unknown as Window }))
  })
  // React Flow reports its init on a timer and eases the view over 220ms.
  const settle = () => React.act(async () => { await new Promise((resolve) => setTimeout(resolve, 600)) })
  const selectedCard = () => document.querySelector('.react-flow__node.selected')?.getAttribute('data-id') ?? null
  const inspector = () => document.querySelector('[data-testid="inspector"]')?.textContent ?? null
  /** Where a card's middle sits on the pane, at the view's zoom. */
  const onPane = (position: { x: number; y: number }) => {
    const [x, y, zoom] = view.transform
    return { x: Math.round(x + (position.x + CARD.width / 2) * zoom), y: Math.round(y + (position.y + CARD.height / 2) * zoom), zoom }
  }
  const tab = (label: string) => [...document.querySelectorAll('[role="tab"]')].find((element) => element.textContent?.startsWith(label))!
  return { press, settle, selectedCard, inspector, onPane, tab, shellRef }
}

const centered = { x: PANE.width / 2, y: PANE.height / 2, zoom: 1.1 }

test('going to a node selects it, marks the port in its panel and centers it, from the run screen, the settings and the graph', async (t) => {
  const { press, settle, selectedCard, inspector, onPane, tab, shellRef } = await mount(t)

  // A check on the run screen: the editor and its canvas come up on that node.
  await press(document.querySelector('[data-testid="run-screen-issue"]')!)
  await settle()
  assert.equal(selectedCard(), 'api')
  assert.equal(inspector(), 'api:url', 'the panel shows the node with the port marked')
  assert.deepEqual(onPane({ x: 600, y: 0 }), centered)

  // A publish blocker in the settings: the canvas comes back up on that node instead of fitting the graph.
  await press(tab('설정'))
  assert.equal(document.querySelector('.react-flow'), null, 'the settings replace the canvas')
  await press(document.querySelector('[data-testid="go-to-node"]')!)
  await settle()
  assert.equal(selectedCard(), 'address')
  assert.equal(inspector(), 'address:text')
  assert.equal(tab('노드').getAttribute('aria-selected'), 'true', 'the panel is on the node tab')
  assert.deepEqual(onPane({ x: 0, y: 0 }), centered)

  // With the canvas up, a check goes there right away.
  await press(document.querySelector('.react-flow__pane')!)
  assert.equal(inspector(), null, 'a click on the canvas clears the selection')
  const React = await import('react')
  await React.act(async () => shellRef.current!.focusNode('result', 'value'))
  await settle()
  assert.equal(selectedCard(), 'result')
  assert.equal(inspector(), 'result:value')
  assert.deepEqual(onPane({ x: 600, y: 600 }), centered)
})

test('a link is named by the cards it joins, and an input fed by a gone module names it', async (t) => {
  const { settle, press } = await mount(t)
  await press(document.querySelector('[data-testid="run-screen-issue"]')!)
  await settle()
  const labels = [...document.querySelectorAll('.react-flow__edge')].map((edge) => edge.getAttribute('aria-label'))
  assert.deepEqual(labels.sort(), ['없는 모듈 → 최종 결과', '주소 → API 요청'])
  assert.match(document.querySelector('.react-flow__node[data-id="result"]')?.textContent ?? '', /← 없는 모듈/)
})

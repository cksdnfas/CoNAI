import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { ModuleDefinitionRecord, ModulePortDataType, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphEdge, ModuleGraphNode } from '../src/features/module-graph/module-graph-types'

let nextModuleId = 1

/** A built-in node as the editor gets it from the API. */
function builtinModule(operationKey: string): ModuleDefinitionRecord {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === operationKey)
  assert.ok(definition, operationKey)
  return {
    id: nextModuleId++, name: definition.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModuleDefinitionRecord['exposed_inputs'],
    output_ports: definition.outputPorts as ModuleDefinitionRecord['output_ports'],
    internal_fixed_values: definition.internalFixedValues,
    ui_schema: definition.uiSchema as ModuleUiFieldDefinition[],
    version: 1, is_active: true, created_date: '', updated_date: '',
  }
}

/** A node with one output of the given type (a text node, an image loader…). */
function sourceModule(dataType: ModulePortDataType): ModuleDefinitionRecord {
  return {
    id: nextModuleId++, name: `${dataType} source`, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: [], output_ports: [{ key: 'out', label: dataType, direction: 'output', data_type: dataType }],
    internal_fixed_values: {}, ui_schema: [], version: 1, is_active: true, created_date: '', updated_date: '',
  }
}

function moduleNode(id: string, module: ModuleDefinitionRecord, inputValues: Record<string, unknown> = {}): ModuleGraphNode {
  return { id, type: 'module', position: { x: 0, y: 0 }, data: { module, inputValues } }
}

function link(source: string, target: string, targetPortKey: string): ModuleGraphEdge {
  return { id: `${source}>${target}.${targetPortKey}`, source, target, sourceHandle: 'out:out', targetHandle: `in:${targetPortKey}` }
}

type EditorApi = ReturnType<typeof import('../src/features/module-graph/use-module-graph-editor-interactions').useModuleGraphEditorInteractions>
type Editor = { nodes: ModuleGraphNode[]; edges: ModuleGraphEdge[]; notices: string[]; api: EditorApi }

let openEditor: (modules: ModuleDefinitionRecord[], nodes: ModuleGraphNode[], edges?: ModuleGraphEdge[]) => Promise<() => Editor>
let act: (callback: () => unknown) => Promise<void>
let clipboardText = ''
let teardown: () => Promise<void> = async () => {}

before(async () => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window.navigator, 'clipboard', { value: { readText: async () => clipboardText, writeText: async (text: string) => { clipboardText = text } } })
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })

  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { I18nProvider } = await import('../src/i18n')
  const { useModuleGraphEditorInteractions } = await import('../src/features/module-graph/use-module-graph-editor-interactions')
  const h = React.createElement
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['auth-status'], { authenticated: true, hasCredentials: true, accountId: 1 })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  const root = createRoot(document.getElementById('root')!)
  const noop = () => {}
  act = async (callback) => { await React.act(async () => { await callback() }) }

  openEditor = async (modules, initialNodes, initialEdges = []) => {
    // A new node's live option lists (Codex models…) come from the cache, never the network.
    for (const field of modules.flatMap((module) => module.ui_schema ?? [])) {
      if (field.options_source) client.setQueryData(['graph-node-options', field.options_source], [])
    }
    const latest: { current: Editor | null } = { current: null }
    const notices: string[] = []
    function Harness() {
      const [nodes, setNodes] = React.useState(initialNodes)
      const [edges, setEdges] = React.useState(initialEdges)
      const api = useModuleGraphEditorInteractions({
        nodes, edges, modules, selectedNodeId: null, selectedEdgeId: null, selectedFolderId: null, setNodes, setEdges,
        setSelectedGraphId: noop, setDraftWorkflowFolderId: noop, setSelectedNodeId: noop, setSelectedEdgeId: noop,
        setWorkflowName: noop, setWorkflowDescription: noop, setWorkflowExposedInputs: noop, setWorkflowRunInputValues: noop,
        setLastSavedSnapshot: noop, onEditorGraphReplaced: noop, confirmDiscardUnsavedChanges: async () => true,
        fitViewAfterAutoLayout: noop, showSnackbar: ({ message }) => { notices.push(message) },
      })
      React.useEffect(() => {
        latest.current = { nodes, edges, notices, api }
      })
      return null
    }
    await act(() => root.render(h(QueryClientProvider, { client }, h(I18nProvider, null, h(Harness, { key: Math.random() })))))
    return () => latest.current!
  }

  teardown = async () => {
    await act(() => root.unmount())
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

after(() => teardown())

test('a text or prompt link dropped on empty canvas plugs the new node into its main input, not a setting declared before it', async () => {
  // The text to judge is judge_text's main input; its question is a setting.
  const mainInputs: Array<[string, string]> = [
    ['system.generate_image_nai', 'prompt'],
    ['system.generate_image_codex', 'prompt'],
    ['system.generate_image_api', 'prompt'],
    ['system.generate_with_chat_preset', 'prompt'],
    ['system.call_llm', 'prompt'],
    ['system.call_codex_message', 'prompt'],
    ['system.translate_text', 'text'],
    ['system.judge_text', 'text'],
    ['system.chat_profile_reply', 'message'],
  ]
  const targets = mainInputs.map(([operationKey]) => builtinModule(operationKey))
  const sources = (['text', 'prompt'] as const).map((dataType) => moduleNode(`${dataType}-source`, sourceModule(dataType)))
  const editor = await openEditor([...targets, ...sources.map((node) => node.data.module)], sources)

  for (const source of sources) {
    for (const module of targets) {
      await act(() => editor().api.handleAddModuleNode(module, { connectionStart: { nodeId: source.id, handleId: 'out:out', handleType: 'source' } }))
    }
    const picked = targets.map((module) => {
      const node = editor().nodes.findLast((candidate) => candidate.data.module.id === module.id)
      const edge = editor().edges.find((candidate) => candidate.source === source.id && candidate.target === node?.id)
      return [module.internal_fixed_values?.operation_key, edge?.targetHandle?.slice('in:'.length)]
    })
    assert.deepEqual(picked, mainInputs, `${source.id} link`)
  }
})

test('a key-value row is an input port only while the row exists; renaming or removing it takes its link away', async () => {
  const request = moduleNode('request', builtinModule('system.api_request'), { values: [{ key: 'name', value: '' }, { key: 'age', value: '' }] })
  const choice = moduleNode('choice', builtinModule('system.random_text_choice'))
  const source = moduleNode('source', sourceModule('text'))
  const editor = await openEditor([request, choice, source].map((node) => node.data.module), [request, choice, source], [
    link('source', 'request', 'values.name'),
    link('source', 'request', 'values.age'),
    link('source', 'request', 'url'),
  ])
  const canConnect = (target: string, portKey: string) => editor().api.isValidConnection({ source: 'source', sourceHandle: 'out:out', target, targetHandle: `in:${portKey}` })
  const linkedPorts = () => editor().edges.map((edge) => edge.targetHandle).sort()

  assert.equal(canConnect('request', 'values.name'), true)
  assert.equal(canConnect('request', 'values.ghost'), false, 'a row that does not exist takes no link')
  assert.equal(canConnect('choice', 'options.text_1'), true, 'a new random choice starts with two rows')
  assert.equal(canConnect('choice', 'options.text_3'), false)

  await act(() => editor().api.handleNodeValueChange('request', 'url', 'https://example.test'))
  assert.deepEqual(linkedPorts(), ['in:url', 'in:values.age', 'in:values.name'])

  await act(() => editor().api.handleNodeValueChange('request', 'values', [{ key: 'nick', value: '' }, { key: 'age', value: '' }]))
  assert.deepEqual(linkedPorts(), ['in:url', 'in:values.age'], 'renamed row')

  await act(() => editor().api.handleNodeValueChange('request', 'values', [{ key: 'nick', value: '' }]))
  assert.deepEqual(linkedPorts(), ['in:url'], 'removed row')

  const { resolveEdgeEndpoint } = await import('../src/features/module-graph/components/node-inspector-panel-helpers')
  assert.equal(resolveEdgeEndpoint(editor().nodes, 'request', 'in:values.nick', 'in').port?.label, 'nick', 'the link panel names a row port')
})

test('pasting a copied selection keeps only the links whose ports still fit', async () => {
  const image = moduleNode('image', sourceModule('image'))
  const text = moduleNode('text', sourceModule('text'))
  const nai = moduleNode('nai', builtinModule('system.generate_image_nai'))
  const modules = [image, text, nai].map((node) => node.data.module)
  const editor = await openEditor(modules, [])
  clipboardText = JSON.stringify({
    kind: 'conai/module-graph-selection',
    version: 1,
    nodes: [image, text, nai].map((node) => ({ id: node.id, moduleId: node.data.module.id, position: node.position, inputValues: {} })),
    // Copied text is not checked by the editor that made it: an image never fits a prompt.
    edges: [link('image', 'nai', 'prompt'), link('text', 'nai', 'negative_prompt')].map(({ source, target, sourceHandle, targetHandle }) => ({ source, target, sourceHandle, targetHandle })),
  })

  await act(() => editor().api.handlePasteNodesFromClipboard())
  assert.equal(editor().nodes.length, 3)
  assert.deepEqual(editor().edges.map((edge) => edge.targetHandle), ['in:negative_prompt'])
})

test('duplicating several linked nodes keeps the link between the copies and says so once', async () => {
  const text = moduleNode('text', sourceModule('text'))
  const nai = moduleNode('nai', builtinModule('system.generate_image_nai'))
  const other = moduleNode('other', sourceModule('prompt'))
  const editor = await openEditor([text, nai, other].map((node) => node.data.module), [text, nai, other], [link('text', 'nai', 'prompt'), link('other', 'nai', 'negative_prompt')])

  await act(() => editor().api.handleDuplicateNodes(['text', 'nai']))
  const copies = editor().nodes.filter((node) => !['text', 'nai', 'other'].includes(node.id))
  assert.deepEqual(copies.map((node) => node.data.module.id), [text.data.module.id, nai.data.module.id])
  const copyIds = new Set(copies.map((node) => node.id))
  const copiedLinks = editor().edges.filter((edge) => copyIds.has(edge.target))
  assert.deepEqual(copiedLinks.map((edge) => [copyIds.has(edge.source), edge.targetHandle]), [[true, 'in:prompt']], 'only the link inside the selection comes along')
  assert.deepEqual(editor().notices, ['2개 노드를 복제했어.'])
})

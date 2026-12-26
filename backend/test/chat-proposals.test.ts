import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { ChatExecutionContext } from '@conai/shared'
import type { CodexChatMessageRecord } from '../src/services/codex-chat/codexChatStore'

test('chat proposals: configure scope, setup tools, storage, read-time attachment, saved route', { timeout: 60000 }, async (t) => {
  // Load runtime modules only after isolating every data path. Never open the user's databases.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-proposals-test-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  process.env.RUNTIME_SAVE_DIR = path.join(root, 'save')
  const dbModule = await import('../src/database/userSettingsDb')
  dbModule.initializeUserSettingsDb()
  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  t.after(async () => {
    authModule.getAuthDb().close()
    dbModule.closeUserSettingsDb()
    ;(await import('../src/database/init')).closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('conai-proposals-test-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const { ChatProposalStore } = await import('../src/services/codex-chat/chatProposals')
  const { attachProposals } = await import('../src/services/codex-chat/codexChatMedia')
  const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
  const { ChatSharedBlockStore } = await import('../src/services/codex-chat/chatDisplayBlocks')
  const { ModelSlotStore } = await import('../src/services/codex-chat/modelSlots')
  const { CodexChatStore } = await import('../src/services/codex-chat/codexChatStore')
  const { CHAT_SCOPES, updateChatSettings } = await import('../src/services/codex-chat/chatSettings')
  updateChatSettings({ enabled: true })
  const { intersectChatScopes } = await import('../src/services/codex-chat/codexChatAccess')
  const { MCP_HTTP_SCOPES } = await import('../src/services/mcpHttpSettingsService')
  const { ALL_MCP_HTTP_SCOPES, getMcpToolScope, CHAT_PAGE_TOOLS } = await import('../src/mcp/context')
  // A connected page also keeps library/catalog reads and setup proposals; these checks look at everything else.
  // Task tools and question cards are the chat's own bookkeeping in every 1:1 chat (see assistant-agent.test.ts,
  // chat-choices.test.ts), so they are left out here too.
  const pageOnly = (names: string[]) => names.filter((name) => CHAT_PAGE_TOOLS.has(name) || name === 'save_lore').sort()
  const SHARED_FILE_TOOLS = ['list_files', 'get_file_info', 'read_file_text']
  /** What a bridge offers: its listed tools and those behind its tool catalog (not the open_tools / run_tool pair itself). */
  const offered = (bridge: { tools: Array<{ function: { name: string } }>; catalogTools: Set<string> }) => [...bridge.tools.map((tool) => tool.function.name).filter((name) => name !== 'open_tools' && name !== 'run_tool'), ...bridge.catalogTools]
  const { openChatMcpBridge } = await import('../src/services/codex-chat/chatMcpBridge')
  const { registerChatReply } = await import('../src/services/codex-chat/chatReplyRegistry')
  const { setChatPageCommandTimeout, resolveChatPageCommand } = await import('../src/services/codex-chat/chatPageBridge')
  const { subscribeToRuntimeEvents } = await import('../src/services/runtime-events/runtimeEventBus')
  // No browser answers here unless a test plays one; a page read then falls back to the reported screen quickly.
  setChatPageCommandTimeout(100)
  const { ExternalApiProvider } = await import('../src/models/ExternalApiProvider')

  ExternalApiProvider.create({ provider_name: 'conn', display_name: 'Conn', provider_type: 'llm_openai_compatible', base_url: 'http://unused.invalid', is_enabled: true, additional_config: { default_model: 'm' } })
  const slot = ModelSlotStore.find(ModelSlotStore.ensure('conn', 'm1') as number)!
  const profile = ChatProfileStore.create({ name: 'Mina', engine: 'llm', providerName: 'conn', systemPrompt: 'old prompt', tagline: 'old tagline', mcpEnabled: true, mcpScopes: ['read', 'configure'] })
  const threadId = CodexChatStore.createThread(null, 'proposal chat', 'llm', profile.id)
  const controller = new AbortController()
  const replyContext = (replyId: string): ChatExecutionContext => ({ threadId, profileId: profile.id, kind: 'direct', replyId })
  const BLOCK = { key: 'Status', instruction: 'Update on scene change', example: '{"hp": 100}', template: '<b>{{hp}}</b>', fields: [{ name: 'hp', min: 0, max: 100, step: 10 }] }

  const { normalizeChatPageSnapshot, buildChatPageChanges, chatPagePatch, applyChatWorkflowOperations, normalizeChatWorkflowSnapshot, sanitizeChatWorkflowInputs, chatPageTarget } = await import('@conai/shared')
  const { chatWorkflowModules, requireChatWorkflowModules } = await import('../src/services/codex-chat/chatWorkflowContext')
  const { ModuleDefinitionModel } = await import('../src/models/ModuleDefinition')
  const workflowModules = chatWorkflowModules()
  const textModule = workflowModules.find((module) => module.operation === 'system.constant_text')!
  const finalModule = workflowModules.find((module) => module.operation === 'system.final_result')!
  const numberModule = workflowModules.find((module) => module.operation === 'system.constant_number')!
  assert.ok(textModule && finalModule && numberModule)
  const emptyWorkflow = normalizeChatWorkflowSnapshot({ revision: 'workflow-revision-test', name: 'Draft', description: '', nodes: [], edges: [] })
  const createGraph = [
    { type: 'add_node', nodeId: 'source', moduleId: textModule.id },
    { type: 'set_input', nodeId: 'source', key: 'text', value: 'hello' },
    { type: 'add_node', nodeId: 'result', moduleId: finalModule.id },
    { type: 'connect', edgeId: 'source-result', sourceNodeId: 'source', sourcePort: 'text', targetNodeId: 'result', targetPort: 'value' },
    { type: 'set_run_input', nodeId: 'source', enabled: true, label: 'Message' },
  ]
  const page = normalizeChatPageSnapshot({ instanceId: 'page-test-123', connectionId: 'connection-test-123', path: '/generation', title: 'Test workflow', kind: 'comfyui', resourceId: '1', fields: [
    { id: 'prompt', label: 'Prompt', type: 'text', value: ['old', 'second'] },
    { id: 'steps', label: 'Steps', type: 'number', value: '20', min: 1, max: 50, integer: true },
    { id: 'sampler', label: 'Sampler', type: 'select', value: 'euler', options: ['euler', 'euler_ancestral'] },
  ], apiKey: 'must-not-be-retained' })
  const pageProfile = ChatProfileStore.create({ name: 'Page assistant', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: ['read'], toolAllowlist: ['get_current_page', 'page_fill'], pageAssist: true })
  const pageThreadId = CodexChatStore.createThread(null, 'page chat', 'llm', pageProfile.id)
  // Its own connection: the bridge keeps the newest screen per connection, and other tests report other screens.
  const workflowPage = normalizeChatPageSnapshot({ ...page, connectionId: 'connection-workflow-1', kind: 'workflow', resourceId: 'workflow:draft:session-test', fields: [], workflow: emptyWorkflow })
  const workflowProfile = ChatProfileStore.create({ name: 'Workflow assistant', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: ['read'], toolAllowlist: ['get_current_page', 'get_workflow_editor', 'list_workflow_modules', 'workflow_edit'], pageAssist: true })
  const workflowThreadId = CodexChatStore.createThread(null, 'workflow chat', 'llm', workflowProfile.id)

  await t.test('workflow transactions: atomic creation, rewiring/removal, protected fields and cycles', () => {
    const created = applyChatWorkflowOperations(emptyWorkflow, workflowModules, createGraph)
    assert.equal(created.graph.nodes.length, 2)
    assert.equal(created.graph.edges.length, 1)
    assert.deepEqual(created.issues, [])
    assert.deepEqual(emptyWorkflow.nodes, [], 'transaction never mutates the source graph')
    const edited = applyChatWorkflowOperations(created.graph, workflowModules, [
      { type: 'disconnect', edgeId: 'source-result' },
      { type: 'add_node', nodeId: 'middle', moduleId: textModule.id },
      { type: 'connect', edgeId: 'source-result', sourceNodeId: 'source', sourcePort: 'text', targetNodeId: 'middle', targetPort: 'text' },
      { type: 'connect', edgeId: 'middle-result', sourceNodeId: 'middle', sourcePort: 'text', targetNodeId: 'result', targetPort: 'value' },
    ])
    assert.equal(edited.graph.edges.length, 2)
    assert.equal(edited.graph.edges[0].id, 'source-result', 'a disconnected edge ID can be reused when rewiring atomically')
    assert.throws(() => applyChatWorkflowOperations(edited.graph, workflowModules, [{ type: 'set_workflow', name: 'would change' }, { type: 'connect', edgeId: 'cycle', sourceNodeId: 'middle', sourcePort: 'text', targetNodeId: 'source', targetPort: 'text' }]), /순환/)
    assert.equal(edited.graph.name, 'Draft', 'failed batch leaves all earlier operations unapplied')
    assert.throws(() => applyChatWorkflowOperations(created.graph, workflowModules, [{ type: 'add_node', nodeId: 'another', moduleId: textModule.id }, { type: 'connect', edgeId: 'duplicate', sourceNodeId: 'another', sourcePort: 'text', targetNodeId: 'result', targetPort: 'value' }]), /단일 입력/)
    assert.throws(() => applyChatWorkflowOperations(created.graph, workflowModules, [{ type: 'add_node', nodeId: 'numeric', moduleId: numberModule.id }, { type: 'connect', edgeId: 'bad-type', sourceNodeId: 'numeric', sourcePort: 'number', targetNodeId: 'source', targetPort: 'text' }]), /타입/)
    assert.throws(() => applyChatWorkflowOperations(created.graph, workflowModules, [{ type: 'set_input', nodeId: 'source', key: 'api_key', value: 'secret' }]), /ID|보호|입력/)
    assert.deepEqual(sanitizeChatWorkflowInputs({ text: 'public', api_key: 'secret', code: 'private', unknown: 'hidden' }, textModule), { text: 'public' })
    const imageModule = workflowModules.find((module) => module.operation === 'system.constant_image')!
    const media = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'image', moduleId: imageModule.id },
      { type: 'add_node', nodeId: 'result', moduleId: finalModule.id },
      { type: 'connect', edgeId: 'image-result', sourceNodeId: 'image', sourcePort: 'image', targetNodeId: 'result', targetPort: 'value' },
    ])
    assert.equal(media.graph.edges.length, 1, 'media port wiring remains available')
    assert.throws(() => applyChatWorkflowOperations(media.graph, workflowModules, [{ type: 'set_input', nodeId: 'image', key: 'image', value: '/uploads/private.png' }]), /composite_hash/)
    assert.throws(() => applyChatWorkflowOperations(media.graph, workflowModules, [{ type: 'set_input', nodeId: 'image', key: 'image', value: 'data:image/png;base64,AAAA' }]), /composite_hash/)
    // A library image is set by its hash and kept as a ref; paths and inline data never reach the chat.
    const hash = 'a'.repeat(48)
    const picked = applyChatWorkflowOperations(media.graph, workflowModules, [{ type: 'set_input', nodeId: 'image', key: 'image', value: hash.toUpperCase() }])
    assert.deepEqual(picked.graph.nodes.find((node) => node.id === 'image')!.input_values.image, { composite_hash: hash })
    assert.deepEqual(applyChatWorkflowOperations(media.graph, workflowModules, [{ type: 'set_input', nodeId: 'image', key: 'image', value: JSON.stringify({ composite_hash: hash }) }]).operations[0], { type: 'set_input', nodeId: 'image', key: 'image', value: { composite_hash: hash } })
    assert.deepEqual(sanitizeChatWorkflowInputs({ image: '/uploads/private.png' }, imageModule), {})
    assert.deepEqual(sanitizeChatWorkflowInputs({ image: 'data:image/png;base64,AAAA' }, imageModule), {})
    assert.deepEqual(sanitizeChatWorkflowInputs({ image: { composite_hash: hash, path: '/uploads/x.png' } }, imageModule), { image: { composite_hash: hash } })
    const jsonModule = workflowModules.find((module) => module.operation === 'system.constant_json')!
    assert.throws(() => applyChatWorkflowOperations(emptyWorkflow, workflowModules, [{ type: 'add_node', nodeId: 'json', moduleId: jsonModule.id }, { type: 'set_input', nodeId: 'json', key: 'json', value: '{"api_key":"secret"}' }]), /안전한 JSON/)
    const removed = applyChatWorkflowOperations(edited.graph, workflowModules, [{ type: 'remove_node', nodeId: 'middle' }])
    assert.equal(removed.graph.edges.length, 0)
    assert.ok(removed.issues.length > 0, 'an incomplete draft is reviewed with warnings')
    assert.throws(() => normalizeChatPageSnapshot({ ...workflowPage, path: '/prompts' }), /대상 페이지/)
  })

  await t.test('workflow tools: edits run in the open editor right away, bound to its own revision', async () => {
    const admin = { accountId: null, accountType: 'admin' as const }
    const context: ChatExecutionContext = { threadId: workflowThreadId, profileId: workflowProfile.id, kind: 'direct', replyId: 'workflow-tools', page: workflowPage }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge(admin, ['read', 'generate', 'organize', 'configure'], null, { chatContext: context })
    try {
      assert.deepEqual(pageOnly(offered(bridge)), ['get_current_page', 'page_act', 'page_fill', 'propose_page_action', 'read_page_data', 'get_workflow_editor', 'list_workflow_modules', 'workflow_edit', 'save_lore'].sort(), 'page tools plus the chat own tools')
      assert.ok(offered(bridge).some((tool) => tool === 'propose_chat_profile'), 'setup proposals stay offered on a connected page')
      assert.ok(SHARED_FILE_TOOLS.every((tool) => offered(bridge).includes(tool)), 'ordinary pages retain authorized shared file reads')
      const read = await bridge.call('get_workflow_editor', {})
      assert.ok(!read.isError)
      const catalog = await bridge.call('list_workflow_modules', { moduleIds: [textModule.id] })
      assert.ok(!catalog.isError)
      assert.ok(!JSON.stringify(catalog).includes('template_defaults'))
      const familyCatalog = JSON.parse(((await bridge.call('list_workflow_modules', { query: '값' })).content?.[0] as { text: string }).text)
      assert.ok(familyCatalog.modules.some((module: { id: number; family?: { id: string } }) => module.id === textModule.id && module.family?.id === 'value'))
      const replaceCatalog = JSON.parse(((await bridge.call('list_workflow_modules', { query: 'text.replace' })).content?.[0] as { text: string }).text)
      assert.equal(replaceCatalog.modules.length, 1)
      assert.deepEqual(replaceCatalog.modules[0].variants.find((variant: { id: string }) => variant.id === 'text.replace').inputValues, { mode: 'replace' })
      assert.ok((await bridge.call('workflow_edit', { operations: [{ type: 'add_node', nodeId: 'unknown', moduleId: 9999999 }] })).isError, 'an invalid transaction never reaches the tab')

      // A test tab: it applies the transaction to its editor and answers with the new screen.
      const commands: import('@conai/shared').ChatPageCommandEvent[] = []
      let tabPage: unknown = workflowPage
      setChatPageCommandTimeout(2000)
      const stop = subscribeToRuntimeEvents((record) => {
        if (record.name !== 'chat.page.command') return
        const event = record.payload as import('@conai/shared').ChatPageCommandEvent
        commands.push(event)
        if (event.type === 'capture') { setImmediate(() => resolveChatPageCommand(admin, event.commandId, { ok: true, page: tabPage })); return }
        if (event.type !== 'workflow') return
        const graph = applyChatWorkflowOperations((tabPage as typeof workflowPage).workflow!, workflowModules, event.operations).graph
        tabPage = { ...workflowPage, workflow: { ...graph, revision: 'workflow-revision-after' } }
        setImmediate(() => resolveChatPageCommand(admin, event.commandId, { ok: true, page: tabPage }))
      })
      try {
        const result = await bridge.call('workflow_edit', { revision: 'untrusted-model-revision', operations: createGraph })
        assert.ok(!result.isError, JSON.stringify(result.content))
        const command = commands.find((event) => event.type === 'workflow')
        assert.ok(command?.type === 'workflow')
        assert.equal(command.revision, emptyWorkflow.revision, 'model arguments cannot override the editor revision')
        assert.deepEqual(command.modules.map((module) => module.id).sort(), [textModule.id, finalModule.id].sort(), 'only the modules the edit uses travel to the tab')
        const body = JSON.parse((result.content?.[0] as { text: string }).text)
        assert.equal(body.status, 'applied')
        assert.equal(body.nodeCount, 2)
        assert.equal(body.revision, 'workflow-revision-after')
        assert.deepEqual((result.structuredContent as { pageOperation: { tier: string } }).pageOperation.tier, 'draft', 'the edit is an undoable draft chip, not a card')
        assert.equal(ChatProposalStore.listForThread(workflowThreadId).length, 0, 'no review card is left behind')
        const after = JSON.parse(((await bridge.call('get_workflow_editor', {})).content?.[0] as { text: string }).text)
        assert.equal(after.nodeCount, 2, 'the next read sees the editor as the tab reported it')
        const variantEdit = await bridge.call('workflow_edit', { operations: [
          { type: 'add_node', nodeId: 'variant-number', moduleId: textModule.id, position: { x: 920, y: 80 } },
          { type: 'set_variant', nodeId: 'variant-number', variantId: 'value.number' },
          { type: 'set_input', nodeId: 'variant-number', key: 'number', value: 42 },
        ] })
        assert.ok(!variantEdit.isError, JSON.stringify(variantEdit.content))
        const afterVariant = JSON.parse(((await bridge.call('get_workflow_editor', {})).content?.[0] as { text: string }).text)
        assert.equal(afterVariant.nodeCount, 3)
        const variantNode = afterVariant.nodes.find((node: { id: string }) => node.id === 'variant-number')
        assert.equal(variantNode.module_id, numberModule.id)
        assert.deepEqual(variantNode.input_values, { number: 42 })
        assert.deepEqual(variantNode.position, { x: 920, y: 80 })
        requireChatWorkflowModules(command.modules)
        ModuleDefinitionModel.update(textModule.id, { version: textModule.version + 1 })
        assert.throws(() => requireChatWorkflowModules(command.modules), /모듈 정의/)
        ModuleDefinitionModel.update(textModule.id, { version: textModule.version })
      } finally { stop(); setChatPageCommandTimeout(100) }
      unregister()
      assert.ok((await bridge.call('workflow_edit', { operations: createGraph })).isError)
    } finally { unregister(); await bridge.close() }
  })

  await t.test('workflow variants: legacy graphs, atomic compatible switching and loss protection', async () => {
    const { BUILTIN_SYSTEM_MODULE_DEFINITIONS } = await import('../src/database/userSettingsBuiltinModuleDefinitionData')
    const and = workflowModules.find((module) => module.operation === 'system.logic_and')!
    const or = workflowModules.find((module) => module.operation === 'system.logic_or')!
    const regex = workflowModules.find((module) => module.operation === 'system.regex_text_transform')!
    const legacy = workflowModules.find((module) => module.operation === 'system.constant_prompt')!
    assert.equal(textModule.family?.id, 'value')
    assert.equal(legacy.family?.id, 'value')
    const visible = workflowModules.filter((module) => module.engine === 'system' && module.operation !== 'system.constant_prompt')
    assert.equal(visible.length, BUILTIN_SYSTEM_MODULE_DEFINITIONS.length - 1, 'every built-in node but the legacy prompt is offered')
    assert.equal(new Set(visible.map((module) => module.family?.id ?? module.operation)).size, 43)
    const created = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'logic', moduleId: and.id },
      { type: 'set_input', nodeId: 'logic', key: 'left', value: true },
      { type: 'set_input', nodeId: 'logic', key: 'right', value: false },
      { type: 'add_node', nodeId: 'out', moduleId: finalModule.id },
      { type: 'connect', edgeId: 'logic-out', sourceNodeId: 'logic', sourcePort: and.outputs[0].key, targetNodeId: 'out', targetPort: 'value' },
    ])
    const changed = applyChatWorkflowOperations(created.graph, workflowModules, [{ type: 'set_variant', nodeId: 'logic', variantId: 'logic.or' }])
    assert.equal(changed.graph.nodes[0].module_id, or.id)
    assert.equal(changed.graph.nodes[0].label, or.name)
    assert.deepEqual(changed.graph.nodes[0].input_values, { left: true, right: false })
    assert.deepEqual(changed.graph.edges, created.graph.edges)
    assert.equal(created.graph.nodes[0].module_id, and.id)
    const named = applyChatWorkflowOperations(created.graph, workflowModules, [
      { type: 'set_node', nodeId: 'logic', label: '내 조건' }, { type: 'set_variant', nodeId: 'logic', variantId: 'logic.or' },
    ])
    assert.equal(named.graph.nodes[0].label, '내 조건')
    const numbered = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'value', moduleId: textModule.id, label: '텍스트' }, { type: 'set_variant', nodeId: 'value', variantId: 'value.number' },
    ])
    assert.equal(numbered.graph.nodes[0].label, '숫자')
    assert.throws(() => applyChatWorkflowOperations(created.graph, workflowModules, [{ type: 'set_workflow', name: 'must rollback' }, { type: 'set_variant', nodeId: 'logic', variantId: 'logic.not' }]), /유지할 수 없는/)
    assert.equal(created.graph.name, 'Draft')
    assert.throws(() => applyChatWorkflowOperations(created.graph, workflowModules, [{ type: 'set_variant', nodeId: 'logic', variantId: 'value.number' }]), /같은 그룹/)
    const transformed = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'transform', moduleId: regex.id },
      { type: 'set_input', nodeId: 'transform', key: 'value', value: 'hello' },
      { type: 'set_variant', nodeId: 'transform', variantId: 'text.replace' },
    ])
    assert.deepEqual(transformed.graph.nodes[0].input_values, { value: 'hello', mode: 'replace' })
    const legacyGraph = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'old', moduleId: legacy.id },
      { type: 'set_input', nodeId: 'old', key: 'prompt', value: 'legacy prompt' },
      { type: 'set_node', nodeId: 'old', position: { x: 420, y: 80 } },
    ])
    assert.equal(legacyGraph.graph.nodes[0].module_id, legacy.id)
    assert.deepEqual(legacyGraph.graph.nodes[0].input_values, { prompt: 'legacy prompt' })
    const publicGraph = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'public', moduleId: textModule.id },
      { type: 'set_run_input', nodeId: 'public', enabled: true },
    ])
    assert.throws(() => applyChatWorkflowOperations(publicGraph.graph, workflowModules, [{ type: 'set_variant', nodeId: 'public', variantId: 'value.number' }]), /실행 입력/)
  })

  await t.test('workflow native replay: variant defaults, private values, ordered disconnects and rollback', async () => {
    const { replayWorkflowLocalInputs } = await import('@conai/shared')
    const { BUILTIN_SYSTEM_MODULE_DEFINITIONS } = await import('../src/database/userSettingsBuiltinModuleDefinitionData')
    const nativeModules = BUILTIN_SYSTEM_MODULE_DEFINITIONS.map((definition) => ({
      id: workflowModules.find((module) => module.operation === definition.internalFixedValues.operation_key)!.id,
      name: definition.name, engine_type: 'system', authoring_source: 'manual', external_key: definition.internalFixedValues.operation_key,
      internal_fixed_values: definition.internalFixedValues, template_defaults: {},
      exposed_inputs: definition.exposedInputs, output_ports: definition.outputPorts, ui_schema: definition.uiSchema,
    })) as Parameters<typeof replayWorkflowLocalInputs>[1]
    const llm = workflowModules.find((module) => module.operation === 'system.call_llm')!
    const regex = workflowModules.find((module) => module.operation === 'system.regex_text_transform')!
    const and = workflowModules.find((module) => module.operation === 'system.logic_and')!
    const graph = { nodes: [{ id: 'llm', module_id: llm.id, input_values: { prompt: 'old', api_key: 'local-only' } }], edges: [] }
    const publicGraph = normalizeChatWorkflowSnapshot({ ...emptyWorkflow, nodes: [{ id: 'llm', module_id: llm.id, label: 'LLM', disabled: false, position: { x: 0, y: 0 }, input_values: { prompt: 'old' } }] })
    const edit = applyChatWorkflowOperations(publicGraph, workflowModules, [{ type: 'set_input', nodeId: 'llm', key: 'prompt', value: 'new' }])
    const local = replayWorkflowLocalInputs(graph, nativeModules, edit.operations)
    assert.deepEqual(local.nodes[0].input_values, { prompt: 'new', api_key: 'local-only' })
    assert.deepEqual(graph.nodes[0].input_values, { prompt: 'old', api_key: 'local-only' })
    const variant = applyChatWorkflowOperations(publicGraph, workflowModules, [
      { type: 'clear_input', nodeId: 'llm', key: 'prompt' }, { type: 'set_variant', nodeId: 'llm', variantId: 'llm.translate' },
    ])
    assert.throws(() => replayWorkflowLocalInputs(graph, nativeModules, variant.operations), /유지할 수 없는/)
    assert.equal(graph.nodes[0].input_values.prompt, 'old', 'native rejection leaves the entire editor transaction untouched')

    const created = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'regex', moduleId: regex.id }, { type: 'set_variant', nodeId: 'regex', variantId: 'text.replace' },
      { type: 'set_input', nodeId: 'regex', key: 'value', value: 'hello cat' },
    ])
    assert.deepEqual(replayWorkflowLocalInputs({ nodes: [], edges: [] }, nativeModules, created.operations).nodes[0].input_values, created.graph.nodes[0].input_values)
    const linked = applyChatWorkflowOperations(emptyWorkflow, workflowModules, [
      { type: 'add_node', nodeId: 'logic', moduleId: and.id }, { type: 'add_node', nodeId: 'out', moduleId: finalModule.id },
      { type: 'connect', edgeId: 'edge', sourceNodeId: 'logic', sourcePort: 'result', targetNodeId: 'out', targetPort: 'value' },
    ])
    const switched = applyChatWorkflowOperations(linked.graph, workflowModules, [{ type: 'disconnect', edgeId: 'edge' }, { type: 'set_variant', nodeId: 'logic', variantId: 'logic.not' }])
    const replayed = replayWorkflowLocalInputs(linked.graph, nativeModules, switched.operations)
    assert.equal(replayed.nodes[0].module_id, switched.graph.nodes[0].module_id)
    assert.deepEqual(replayed.edges, [])
    assert.equal(linked.graph.edges.length, 1)
  })

  await t.test('page actions: exact native schemas, route binding, protected data and fresh revisions', async () => {
    const { copyChatPageData, validateChatPageArguments, requireChatPageActionState, chatPagePermission } = await import('@conai/shared')
    const schema = { type: 'object' as const, properties: { name: { type: 'string' as const, maxLength: 100 }, items: { type: 'array' as const, minItems: 1, maxItems: 8, items: { type: 'object' as const, properties: { description: { type: 'string' as const }, value: { type: 'string' as const } }, required: ['description', 'value'] } } }, required: ['name', 'items'] }
    const action = { id: 'preset.create', label: 'Create preset', description: 'Save reviewed preset', effect: 'save' as const, schema }
    const current = normalizeChatPageSnapshot({ ...page, path: '/prompts', kind: 'presets', resourceId: 'new-preset', fields: [], revision: 'action-revision-test', actions: [action], data: { selected: null } })
    const args = { name: 'Test', items: [{ description: 'Style', value: 'watercolor' }] }
    assert.deepEqual(validateChatPageArguments(schema, { ...args, items: JSON.stringify(args.items) }), args)
    assert.throws(() => validateChatPageArguments(schema, { ...args, url: 'https://external.invalid' }), /등록된/)
    assert.throws(() => validateChatPageArguments(schema, { name: 'Test', items: [] }), /개수/)
    assert.throws(() => copyChatPageData({ nested: { api_key: 'private' } }), /보호된/)
    assert.throws(() => copyChatPageData({ image: 'data:image/png;base64,secret' }), /페이지 데이터/)
    assert.deepEqual(copyChatPageData({ lore: { tab: 'lore', recent: undefined, next: undefined } }), { lore: { tab: 'lore' } }, 'undefined keys are dropped like JSON')
    assert.throws(() => copyChatPageData({ list: [undefined] }), /페이지 데이터/)
    assert.throws(() => normalizeChatPageSnapshot({ ...current, path: '/wildcards' }), /대상 페이지/)
    assert.throws(() => normalizeChatPageSnapshot({ ...current, actions: [{ ...action, id: 'shell.execute' }] }), /등록되지/)
    assert.throws(() => normalizeChatPageSnapshot({ ...current, actions: [{ ...action, effect: 'draft' }] }), /저장 범위/)
    const proposal = { kind: 'page_action' as const, page: chatPageTarget(current), revision: current.revision!, action: current.actions![0], arguments: args, before: null, expiresAt: Date.now() + 60000 }
    requireChatPageActionState(current, proposal)
    requireChatPageActionState({ ...current, actions: [action] }, proposal)
    const nodeSchema = { type: 'object' as const, properties: { postprocess: { type: 'object' as const, properties: { rtx: { type: 'object' as const, properties: { quality: { type: 'string' as const, enum: ['High', 'Ultra'] } } } } } } }
    assert.ok(normalizeChatPageSnapshot({ ...page, revision: 'nested-node-schema', data: { nodes: [{ fieldId: 'director', schema: nodeSchema }] } }).data?.nodes)
    assert.throws(() => requireChatPageActionState({ ...current, revision: 'different-revision' }, proposal), /입력이나 선택/)
    assert.throws(() => requireChatPageActionState(current, { ...proposal, expiresAt: 0 }), /만료/)
    assert.equal(chatPagePermission('/chat'), 'page.chat.view')
    assert.equal(chatPagePermission('/public/workflows/example'), '')
    assert.equal(normalizeChatPageSnapshot({ ...page, path: '/public/workflows/example' }).kind, 'comfyui')
    assert.equal(normalizeChatPageSnapshot({ ...page, path: '/public/workflows/example', revision: 'shared-create', actions: [{ id: 'comfy.open_create', label: 'Open', description: 'Open native editor', effect: 'draft', schema: { type: 'object', properties: {} } }] }).actions?.[0].id, 'comfy.open_create')
    assert.deepEqual(buildChatPageChanges(page, [{ fieldId: 'prompt', value: ['first', 'second edited'] }])[0].value, ['first', 'second edited'])
  })

  await t.test('unmigrated adapters reject consumed data changes even for previously action-scoped cards', async () => {
    const { chatPageActionBefore, requireChatPageActionState } = await import('@conai/shared')
    const current = normalizeChatPageSnapshot({ ...page, kind: 'files', path: '/files', resourceId: 'document:1', revision: 'document-before', fields: [], actions: [
      { id: 'files.doc_save', label: 'Save document', description: '', effect: 'save', schema: { type: 'object', properties: {} } },
    ], data: { document: 'a'.repeat(3000) } })
    const action = current.actions![0]
    const proposal = { kind: 'page_action' as const, page: chatPageTarget(current), revision: current.revision!, revisionScope: 'action' as const, action, arguments: {}, before: chatPageActionBefore(current, action, {}), expiresAt: Date.now() + 60_000 }
    assert.doesNotThrow(() => requireChatPageActionState(current, proposal))
    assert.throws(() => requireChatPageActionState({ ...current, revision: 'document-after', data: { document: 'b'.repeat(3000) } }, proposal), /입력이나 선택/)
  })

  await t.test('commit targets bind only the reviewed row while comment pagination preserves consumed inputs', async () => {
    const { chatPageActionBefore, requireChatPageActionState } = await import('@conai/shared')
    const current = normalizeChatPageSnapshot({ ...page, kind: 'workflow_runner', path: '/generation', resourceId: 'workflow-reservations', revision: 'schedule-before', fields: [], actions: [{
      id: 'workflow.schedule_pause', label: 'Pause', description: '', effect: 'save', revisionScope: 'action',
      schema: { type: 'object', properties: { scheduleId: { type: 'number', enum: [1, 2] } }, required: ['scheduleId'] },
      targets: [{ argument: 'scheduleId', collection: 'schedules', id: 'id', keys: ['revision', 'workflowVersion'] }],
    }], data: { schedules: [{ id: 1, revision: 4, workflowVersion: 7, runs: 10 }, { id: 2, revision: 1 }], runs: [{ id: 1, status: 'running' }] } })
    const action = current.actions![0]
    const args = { scheduleId: 1 }
    const proposal = { kind: 'page_action' as const, page: chatPageTarget(current), revision: current.revision!, revisionScope: 'action' as const, action, arguments: args, before: chatPageActionBefore(current, action, args), expiresAt: Date.now() + 60_000 }
    const refreshed = normalizeChatPageSnapshot({ ...current, revision: 'schedule-after', actions: [{ ...action, schema: { ...action.schema, properties: { scheduleId: { type: 'number', enum: [1, 2, 3] } } } }], data: { schedules: [{ id: 1, revision: 4, workflowVersion: 7, runs: 11 }, { id: 2, revision: 2 }, { id: 3, revision: 1 }], runs: [{ id: 1, status: 'completed' }] } })
    assert.doesNotThrow(() => requireChatPageActionState(refreshed, proposal))
    assert.throws(() => requireChatPageActionState({ ...refreshed, data: { schedules: [{ id: 1, revision: 5, workflowVersion: 7 }] } }, proposal), /입력이나 선택/)
    assert.throws(() => requireChatPageActionState({ ...refreshed, data: { schedules: [{ id: 1, revision: 4, workflowVersion: 8 }] } }, proposal), /입력이나 선택/)
    assert.throws(() => requireChatPageActionState(refreshed, { ...proposal, arguments: { scheduleId: 2 } }), /입력이나 선택/)
    const comments = normalizeChatPageSnapshot({ ...page, kind: 'posts', path: '/posts', resourceId: 'post:1', revision: 'comments-before', fields: [
      { id: 'comment', label: 'Comment', type: 'text', value: 'Reviewed comment' },
      { id: 'replyTo', label: 'Reply to', type: 'select', value: 'none', options: ['none', '1'] },
    ], actions: [{ id: 'posts.comment', label: 'Post comment', description: '', effect: 'save', revisionScope: 'action', inputFields: ['comment', 'replyTo'], schema: { type: 'object', properties: {} } }], data: { selected: { id: 1, revision: 2 }, comments: [{ id: 1 }] } })
    const commentAction = comments.actions![0]
    const commentProposal = { ...proposal, page: chatPageTarget(comments), revision: comments.revision!, action: commentAction, arguments: {}, before: chatPageActionBefore(comments, commentAction, {}) }
    assert.doesNotThrow(() => requireChatPageActionState(normalizeChatPageSnapshot({ ...comments, revision: 'comments-after', fields: [
      comments.fields[0], { ...comments.fields[1], options: ['none', '1', '2'] },
      { id: 'editComment', label: 'Edit comment', type: 'number', value: 0 },
    ], data: { ...comments.data, comments: [{ id: 1 }, { id: 2 }], commentPaging: { loaded: 2 } } }), commentProposal))
  })

  await t.test('chat deletion review names its thread and rejects changed or missing targets', async () => {
    const { chatPageActionBefore, requireChatPageActionState } = await import('@conai/shared')
    const current = normalizeChatPageSnapshot({ ...page, kind: 'page', path: '/chat', resourceId: null, fields: [], revision: 'chat-target-before', actions: [
      { id: 'chat.delete', label: 'Delete chat', description: '', effect: 'save', schema: { type: 'object', properties: { threadId: { type: 'number' } }, required: ['threadId'] }, targets: [{ argument: 'threadId', collection: 'threads', id: 'id', keys: ['title'] }] },
    ], data: { threads: [{ id: 41, title: 'Reviewed chat' }] } })
    const action = current.actions![0]
    const args = { threadId: 41 }
    const before = chatPageActionBefore(current, action, args)
    assert.deepEqual(before, { selected: null, fields: {}, targets: { threadId: { id: 41, title: 'Reviewed chat' } } })
    const proposal = { kind: 'page_action' as const, page: chatPageTarget(current), revision: current.revision!, action, arguments: args, before, expiresAt: Date.now() + 60_000 }
    assert.throws(() => requireChatPageActionState({ ...current, revision: 'chat-target-after', data: { threads: [{ id: 41, title: 'Renamed chat' }] } }, proposal), /입력이나 선택/)
    assert.throws(() => chatPageActionBefore(current, action, { threadId: 42 }), /대상/)
  })

  await t.test('profile token limits allow character drafts while saving remains a reviewed action', async () => {
    const { validateChatPageArguments, normalizeChatPageActions, chatPageActionTier } = await import('@conai/shared')
    const { chatPageView } = await import('../src/mcp/tools/chatPageView')
    const admin = { accountId: null, accountType: 'admin' as const }
    const { pageAction, pageNumber, pageObject, pageText } = await import('../../frontend/src/features/codex-chat/page-action-helpers')
    const schema = pageObject({
      systemPrompt: pageText(20000), appearance: pageText(20000),
      maxTokens: pageNumber(0, undefined, true), contextTokens: pageNumber(0, undefined, true),
    })
    const profile = { systemPrompt: 'Character traits', appearance: 'blue hair', maxTokens: 2048, contextTokens: null }
    const snapshot = normalizeChatPageSnapshot({
      ...page, path: '/settings', kind: 'settings', resourceId: 'profile:1', revision: 'profile-draft-revision', fields: [], data: { profile },
      actions: [
        pageAction('profile.draft', 'Fill profile draft', '', schema),
        pageAction('profile.save', 'Save profile', '', pageObject({}), 'save'),
      ],
    })
    assert.deepEqual(snapshot.data?.profile, profile, 'the whole editor remains readable with token limits present')
    assert.equal(chatPageView(admin, snapshot, null).actions?.length, 2)
    const draft = snapshot.actions![0]
    const patch = { systemPrompt: 'Revised character traits', appearance: 'black hair' }
    assert.deepEqual(validateChatPageArguments(draft.schema, patch), patch, 'character-only edits do not trip other schema fields')
    assert.deepEqual(validateChatPageArguments(draft.schema, { maxTokens: 1_500_000, contextTokens: 8_000_000 }), { maxTokens: 1_500_000, contextTokens: 8_000_000 })
    assert.deepEqual(validateChatPageArguments(draft.schema, { maxTokens: 0, contextTokens: 0 }), { maxTokens: 0, contextTokens: 0 })
    assert.throws(() => validateChatPageArguments(draft.schema, { maxTokens: 'credential' }), /허용 범위/)
    assert.throws(() => validateChatPageArguments(draft.schema, { contextTokens: Number.MAX_SAFE_INTEGER + 1 }), /허용 범위/)
    assert.equal(chatPageActionTier(draft.id), 'draft')
    assert.equal(chatPageActionTier(snapshot.actions![1].id), 'commit')
    assert.throws(() => normalizeChatPageActions('/settings', [{ ...snapshot.actions![1], effect: 'draft' }]), /저장 범위/)
  })

  await t.test('profile token-limit exceptions never admit credentials or protected nested keys', async () => {
    const { copyChatPageData, normalizeChatPageSchema, isPrivateChatPageKey } = await import('@conai/shared')
    for (const key of ['token', 'accessToken', 'refresh_token', 'apiKey', 'password', 'authorization', 'maxTokensSecret', 'contextTokens.accessToken', '__proto__']) {
      assert.ok(isPrivateChatPageKey(key), key)
      assert.throws(() => copyChatPageData({ profile: { [key]: 'private' } }), /보호된/, key)
      assert.throws(() => normalizeChatPageSchema({ type: 'object', properties: { [key]: { type: 'string' } } }), /보호된/, key)
    }
    assert.throws(() => copyChatPageData({ maxTokens: { apiKey: 'private' } }), /보호된/, 'allowed names do not bypass nested checks')
  })

  await t.test('native editor actions retain their routes and draft/save boundaries', async () => {
    const { chatPageActionTier, chatPageActionLeavesScreen, validateChatPageArguments, normalizeChatPageSchema } = await import('@conai/shared')
    const { pageAction, pageObject, pageArray, pageText, pageChoice } = await import('../../frontend/src/features/codex-chat/page-action-helpers')
    const block = normalizeChatPageSnapshot({ ...page, path: '/settings', kind: 'settings', resourceId: 'display-block:1', fields: [], revision: 'block-revision-1', actions: [
      pageAction('block.fields', 'Field rules', '', pageObject({ fields: pageArray(pageObject({ name: pageText(60) }, ['name']), 40) }, ['fields'])),
      pageAction('resource.save', 'Save block', '', undefined, 'save'),
    ] })
    assert.equal(chatPageActionTier(block.actions![0].id), 'draft')
    assert.equal(chatPageActionTier(block.actions![1].id), 'commit')
    assert.deepEqual(validateChatPageArguments(block.actions![0].schema, { fields: [{ name: 'hp' }] }), { fields: [{ name: 'hp' }] })
    assert.throws(() => normalizeChatPageSnapshot({ ...block, path: '/generation', kind: 'page' }), /페이지 작업/)
    const workspace = normalizeChatPageSnapshot({ ...page, path: '/files', kind: 'files', resourceId: 'workspace:1', fields: [], revision: 'workspace-revision-1', actions: [
      pageAction('workspace.mkdir', 'Open folder dialog', ''),
      pageAction('workspace.create', 'Create folder', '', undefined, 'save'),
    ] })
    assert.equal(chatPageActionTier(workspace.actions![0].id), 'view')
    assert.equal(chatPageActionLeavesScreen('workspace.mkdir'), false)
    assert.equal(chatPageActionTier(workspace.actions![1].id), 'commit')
    const categories = normalizeChatPageSchema(pageObject({ id: pageChoice(['all', '1']) }, ['id']))
    assert.deepEqual(validateChatPageArguments(categories, { id: '1' }), { id: '1' })
    // A wrong key names itself, the missing required keys and what the path accepts, at every level.
    const node = normalizeChatPageSchema(pageObject({ fieldId: pageText(40), patch: pageObject({ seed: pageText(20), steps: pageText(20) }, ['seed']) }, ['fieldId', 'patch']))
    assert.throws(() => validateChatPageArguments(node, { field: 'a' }), { message: 'arguments: 등록된 필드와 필수 입력을 확인해줘. 없는 필드: field. 빠진 필수 입력: fieldId, patch. 가능한 필드: fieldId, patch.' })
    assert.throws(() => validateChatPageArguments(node, { fieldId: 'a', patch: { sed: '1' } }), { message: 'arguments.patch: 등록된 필드와 필수 입력을 확인해줘. 없는 필드: sed. 빠진 필수 입력: seed. 가능한 필드: seed, steps.' })
    // A rejected format or range says what that path accepts, taken from its schema and never echoing the value.
    const accepts = normalizeChatPageSchema(pageObject({ wait: { type: 'number', integer: true, minimum: 0, maximum: 30 }, mode: pageChoice(['all', 'one']), note: pageText(40), list: pageArray(pageText(10), 4, 1), draft: pageObject({ a: pageText(5) }) }))
    assert.throws(() => validateChatPageArguments(accepts, { wait: 'secret' }), { message: 'arguments.wait: 입력 형식이나 허용 범위를 확인해줘. 가능한 입력: 0 이상 30 이하의 정수.' })
    assert.throws(() => validateChatPageArguments(accepts, { mode: 'secret' }), { message: 'arguments.mode: 입력 형식이나 허용 범위를 확인해줘. 가능한 값: all, one.' })
    assert.throws(() => validateChatPageArguments(accepts, { note: 'x'.repeat(41) }), { message: 'arguments.note: 입력 형식이나 허용 범위를 확인해줘. 가능한 입력: 40자 이하의 문자열.' })
    assert.throws(() => validateChatPageArguments(accepts, { list: [] }), { message: 'arguments.list: 항목 개수가 올바르지 않아. 가능한 입력: 항목 1개 이상 4개 이하의 배열 또는 그 JSON 문자열.' })
    assert.throws(() => validateChatPageArguments(accepts, { draft: 'not json' }), { message: 'arguments.draft: JSON 입력이 필요해. 가능한 입력: 객체 또는 그 JSON 문자열.' })
    assert.throws(() => normalizeChatPageSchema({ type: 'string', enum: ['all', 1] }), /선택 목록/, 'a schema must never advertise impossible choices')
  })

  await t.test('large nested page data stays out of repeated context and remains available by key', async () => {
    const { boundedPageView, PAGE_VIEW_BUDGET } = await import('../src/services/codex-chat/chatPageContext')
    const { chatPageView } = await import('../src/mcp/tools/chatPageView')
    const data = { profile: { name: 'Long profile', systemPrompt: 'character '.repeat(20000) }, section: 'character' }
    const snapshot = normalizeChatPageSnapshot({ ...page, path: '/settings', kind: 'settings', resourceId: 'profile:1', fields: [], data })
    const view = chatPageView({ accountId: null, accountType: 'admin' }, snapshot, null)
    const bounded = boundedPageView(view)
    assert.ok(JSON.stringify(view).length > PAGE_VIEW_BUDGET)
    assert.ok(bounded.length <= PAGE_VIEW_BUDGET)
    assert.deepEqual(JSON.parse(bounded).data.profile, { readWith: 'read_page_data' })
    assert.equal(JSON.parse(bounded).data.section, 'character')
    assert.deepEqual(snapshot.data, data, 'only the context view is shortened, never the stored screen or source text')
  })

  await t.test('page action tools: user review only, native record changes and expired replies', async () => {
    const { PromptPresetModel } = await import('../src/models/PromptPreset')
    const { nativeEditRevision } = await import('../src/services/nativeEditRevision')
    const { chatPageNativeActionRevision } = await import('../src/services/codex-chat/chatPageNativeActions')
    const preset = PromptPresetModel.create({ name: 'Action fixture', items: [{ description: 'Style', value: 'old' }] })
    const saved = PromptPresetModel.findByIdWithItems(preset.id)!
    const action = { id: 'preset.update', label: 'Edit preset', description: 'Save reviewed preset', effect: 'save' as const, revisionScope: 'action' as const, schema: { type: 'object' as const, properties: { id: { type: 'number' as const, enum: [preset.id] }, name: { type: 'string' as const }, items: { type: 'array' as const, minItems: 1, items: { type: 'object' as const, properties: { description: { type: 'string' as const }, value: { type: 'string' as const } }, required: ['description', 'value'] } } }, required: ['id', 'name', 'items'] } }
    const snapshot = normalizeChatPageSnapshot({ ...page, connectionId: 'native-action-connection', path: '/prompts', kind: 'presets', resourceId: String(preset.id), fields: [{ id: 'prompt', label: 'Prompt', type: 'text', value: 'reviewed input' }, { id: 'context', label: 'Context', type: 'text', value: 'read-only', editable: false }], revision: 'native-action-revision', actions: [action], data: { presets: [{ id: preset.id, name: preset.name }], selected: { id: preset.id, revision: nativeEditRevision(saved) } } })
    const actionProfile = ChatProfileStore.create({ name: 'Action assistant', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: ['read'], toolAllowlist: ['get_current_page', 'read_page_data', 'propose_page_action'], pageAssist: true })
    const actionThreadId = CodexChatStore.createThread(null, 'action chat', 'llm', actionProfile.id)
    const context: ChatExecutionContext = { threadId: actionThreadId, profileId: actionProfile.id, kind: 'direct', replyId: 'page-action-tools', page: snapshot }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read', 'generate', 'organize', 'configure'], null, { chatContext: context })
    try {
      assert.deepEqual(pageOnly(offered(bridge)), ['get_current_page', 'page_act', 'page_fill', 'propose_page_action', 'read_page_data', 'save_lore'].sort())
      assert.ok(!(await bridge.call('read_page_data', { key: 'presets', limit: 1 })).isError)
      const args = { id: preset.id, name: 'Edited fixture', items: [{ description: 'Style', value: 'new' }] }
      assert.match(JSON.stringify((await bridge.call('page_act', { action: 'preset.update', arguments: args })).content), /propose_page_action/, 'a save never runs from page_act')
      assert.ok((await bridge.call('propose_page_action', { actionId: 'preset.update', arguments: { ...args, id: preset.id + 1 } })).isError)
      const result = await bridge.call('propose_page_action', { actionId: 'preset.update', arguments: args })
      assert.ok(!result.isError, JSON.stringify(result))
      const proposal = (result.structuredContent as { proposal: import('@conai/shared').ChatProposal }).proposal
      assert.ok(proposal.kind === 'page_action')
      const { requireChatPageActionState } = await import('@conai/shared')
      const refreshed = { ...snapshot, revision: 'background-refresh', data: { ...snapshot.data, presets: [], progress: 50 } }
      assert.doesNotThrow(() => requireChatPageActionState(refreshed, proposal), 'unrelated list/progress updates preserve a pending review')
      assert.throws(() => requireChatPageActionState({ ...refreshed, fields: snapshot.fields.map(field => field.id === 'prompt' ? { ...field, value: 'manual edit' } : field) }, proposal), /입력이나 선택/)
      assert.throws(() => requireChatPageActionState({ ...refreshed, fields: snapshot.fields.map(field => field.id === 'context' ? { ...field, value: 'changed read-only input' } : field) }, proposal), /입력이나 선택/)
      assert.throws(() => requireChatPageActionState({ ...refreshed, data: { ...refreshed.data, selected: { id: preset.id + 1 } } }, proposal), /입력이나 선택/)
      assert.throws(() => requireChatPageActionState({ ...refreshed, inputRevision: 'changed-native-input' }, proposal), /입력이나 선택/)
      for (const changed of [{ instanceId: 'remounted-editor' }, { connectionId: 'other-connection' }, { resourceId: 'other-preset' }, { path: '/wildcards' }, { kind: 'wildcards' as const }]) {
        assert.throws(() => requireChatPageActionState({ ...refreshed, ...changed }, proposal), /페이지|화면/)
      }
      assert.throws(() => requireChatPageActionState({ ...refreshed, actions: [{ ...action, schema: { ...action.schema, required: ['id', 'name'] } }] }, proposal), /작업/)
      assert.equal(proposal.nativeRevision, nativeEditRevision(saved))
      assert.deepEqual(proposal.before, { selected: snapshot.data!.selected, fields: { prompt: 'reviewed input', context: 'read-only' } }, 'cards retain both editable and read-only consumed values')
      const { rememberChatPage } = await import('../src/services/codex-chat/chatPageState')
      const requester = { accountId: null, accountType: 'admin' as const }
      rememberChatPage(requester, { ...snapshot, actions: [{ ...action, revisionScope: undefined }] })
      try {
        const exactResult = await bridge.call('propose_page_action', { actionId: 'preset.update', arguments: args })
        const exact = (exactResult.structuredContent as { proposal: import('@conai/shared').ChatProposal }).proposal
        assert.ok(exact.kind === 'page_action')
        assert.equal(exact.revisionScope, undefined, 'the server does not opt an unmigrated adapter into projection checks')
        assert.throws(() => requireChatPageActionState(refreshed, exact), /입력이나 선택/)
      } finally { rememberChatPage(requester, snapshot) }
      assert.equal(PromptPresetModel.findById(preset.id)?.name, 'Action fixture', 'proposals never save native data')
      assert.equal(ChatProposalStore.find(proposal.id)?.kind, 'page_action')
      const restored = attachProposals([{ id: 199, thread_id: actionThreadId, role: 'assistant', content: '', tool_calls: [], routing: { replyId: context.replyId, replyTo: null, recipients: [] } } as unknown as CodexChatMessageRecord])
      assert.equal(restored[0].tool_calls[0].tool, 'propose_page_action')
      PromptPresetModel.update(preset.id, { items: [{ description: 'Style', value: 'concurrent change' }] })
      assert.throws(() => chatPageNativeActionRevision(snapshot, 'preset.update', args), /최신 내용/)
      assert.ok((await bridge.call('propose_page_action', { actionId: 'preset.update', arguments: args })).isError)
      unregister()
      assert.ok((await bridge.call('propose_page_action', { actionId: 'preset.update', arguments: args })).isError)
    } finally { unregister(); await bridge.close() }
  })

  await t.test('auto-approve: an opted-in send saves in the turn, deletions and other sends keep their cards', async () => {
    const { PromptPresetModel } = await import('../src/models/PromptPreset')
    const { nativeEditRevision } = await import('../src/services/nativeEditRevision')
    const { chatAutoApprovable } = await import('@conai/shared')
    const preset = PromptPresetModel.create({ name: 'Auto fixture', items: [{ description: 'Style', value: 'old' }] })
    const saved = PromptPresetModel.findByIdWithItems(preset.id)!
    const schema = { type: 'object' as const, properties: { id: { type: 'number' as const, enum: [preset.id] } }, required: ['id'] }
    const update = { id: 'preset.update', label: 'Edit preset', description: '', effect: 'save' as const, schema }
    const remove = { id: 'preset.delete', label: 'Delete preset', description: '', effect: 'save' as const, schema }
    const snapshot = normalizeChatPageSnapshot({ ...page, connectionId: 'auto-approve-connection', path: '/prompts', kind: 'presets', resourceId: String(preset.id), fields: [], revision: 'auto-approve-revision', actions: [update, remove], data: { selected: { id: preset.id, revision: nativeEditRevision(saved) } } })
    const autoProfile = ChatProfileStore.create({ name: 'Auto assistant', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: ['read'], toolAllowlist: ['get_current_page', 'propose_page_action'], pageAssist: true })
    const autoThreadId = CodexChatStore.createThread(null, 'auto chat', 'llm', autoProfile.id)
    const requester = { accountId: null, accountType: 'admin' as const }
    const commands: import('@conai/shared').ChatPageCommandEvent[] = []
    setChatPageCommandTimeout(2000)
    const stop = subscribeToRuntimeEvents((record) => {
      if (record.name !== 'chat.page.command') return
      const event = record.payload as import('@conai/shared').ChatPageCommandEvent
      commands.push(event)
      if (event.type === 'action') setImmediate(() => resolveChatPageCommand(requester, event.commandId, tabAutoOff ? { ok: false, error: '자동 승인이 꺼져 있어. propose_page_action으로 검토 카드를 만들어.' } : { ok: true, page: { ...snapshot, revision: 'after-auto-save' } }))
    })
    let tabAutoOff = false
    const open = async (autoApprove?: string) => {
      const context: ChatExecutionContext = { threadId: autoThreadId, profileId: autoProfile.id, kind: 'direct', replyId: `auto-approve-${autoApprove ?? 'off'}`, page: snapshot, ...(autoApprove ? { autoApprove } : {}) }
      const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
      const bridge = await openChatMcpBridge(requester, ['read', 'generate', 'organize', 'delete', 'configure'], null, { chatContext: context })
      return { bridge, close: async () => { unregister(); await bridge.close() } }
    }
    try {
      assert.equal(chatAutoApprovable('preset.update'), true)
      assert.equal(chatAutoApprovable('settings.flag', { operation: 'save' }), true)
      for (const operation of ['delete', 'remove', 'verify_files']) assert.equal(chatAutoApprovable('settings.flag', { operation }), false, operation)
      for (const id of ['settings.ai_runtime', 'settings.mcp_http', 'settings.mcp_server', 'wallpaper.issue_key']) assert.equal(chatAutoApprovable(id), false, id)
      const { readAutoApprove } = await import('../src/services/codex-chat/chatSendPreparation')
      assert.equal(readAutoApprove({ kind: 'direct' }, { autoApprove: 'tab-auto-approve-1' }), 'tab-auto-approve-1')
      assert.equal(readAutoApprove({ kind: 'group' }, { autoApprove: 'tab-auto-approve-1' }), undefined, 'rooms keep their cards')
      assert.equal(readAutoApprove({ kind: 'direct' }, { autoApprove: 'tab-auto-approve-1', routine: {} as never }), undefined, 'a routine never runs unasked')
      assert.equal(readAutoApprove({ kind: 'direct' }, { autoApprove: 'tab-auto-approve-1', task: {} as never }), 'tab-auto-approve-1', 'a task approved with it on keeps it')
      for (const bad of ['short', 'has space in it', 42, null]) assert.equal(readAutoApprove({ kind: 'direct' }, { autoApprove: bad }), undefined)
      for (const id of ['preset.delete', 'group.delete_images', 'plugin_author.install', 'plugin_source.install', 'plugin_bundled.sync', 'video-canvas.delete_node']) assert.equal(chatAutoApprovable(id), false, id)

      const off = await open()
      try {
        assert.match(JSON.stringify((await off.bridge.call('page_act', { action: 'preset.update', arguments: { id: preset.id } })).content), /propose_page_action/, 'without auto-approve a save stays a card')
        const card = await off.bridge.call('propose_page_action', { actionId: 'preset.update', arguments: { id: preset.id } })
        assert.equal(JSON.parse((card.content?.[0] as { text: string }).text).status, 'awaiting_user_apply')
        assert.equal((card.structuredContent as { proposal: { autoApprove?: string } }).proposal.autoApprove, undefined)
        assert.equal(commands.length, 0, 'nothing reached the tab')
      } finally { await off.close() }

      const on = await open('tab-auto-approve-1')
      try {
        const proposed = await on.bridge.call('propose_page_action', { actionId: 'preset.update', arguments: { id: preset.id } })
        assert.ok(!proposed.isError, JSON.stringify(proposed.content))
        assert.equal(JSON.parse((proposed.content?.[0] as { text: string }).text).status, 'saved', 'the model is told it saved')
        assert.deepEqual((proposed.structuredContent as { pageOperation: { tier: string } }).pageOperation.tier, 'commit')
        const command = commands.find((event) => event.type === 'action')
        assert.ok(command?.type === 'action')
        assert.equal(command.tier, 'commit')
        assert.equal(command.revision, 'auto-approve-revision', 'the save is bound to the screen it was checked on')
        assert.equal(command.nativeRevision, nativeEditRevision(saved), 'and to the stored record, as a reviewed card is')
        const viaAct = await on.bridge.call('page_act', { action: 'preset.update', arguments: { id: preset.id } })
        assert.ok(!viaAct.isError, JSON.stringify(viaAct.content))
        assert.equal(commands.filter((event) => event.type === 'action').length, 2)
        const before = commands.length
        assert.match(JSON.stringify((await on.bridge.call('page_act', { action: 'preset.delete', arguments: { id: preset.id } })).content), /propose_page_action/, 'a deletion never runs unasked')
        const deletion = await on.bridge.call('propose_page_action', { actionId: 'preset.delete', arguments: { id: preset.id } })
        assert.equal(JSON.parse((deletion.content?.[0] as { text: string }).text).status, 'awaiting_user_apply')
        assert.equal(commands.length, before)
        assert.equal(ChatProposalStore.find((deletion.structuredContent as { proposal: { id: number } }).proposal.id)?.autoApprove, 'tab-auto-approve-1', 'cards of an auto-approve send name the sending tab')
        assert.equal(command.before !== undefined, true, 'the save carries what a review card would check')
        tabAutoOff = true
        const fallback = await on.bridge.call('propose_page_action', { actionId: 'preset.update', arguments: { id: preset.id } })
        assert.ok(!fallback.isError, JSON.stringify(fallback.content))
        assert.equal(JSON.parse((fallback.content?.[0] as { text: string }).text).status, 'awaiting_user_apply', 'switched off mid-reply, the save becomes a card')
        tabAutoOff = false
      } finally { await on.close() }
    } finally { stop(); setChatPageCommandTimeout(100) }
  })

  await t.test('native reviewed writes: compare-and-swap protects prompts, presets, wildcards and Comfy workflows', async (sub) => {
    const express = (await import('express')).default
    const { nativeEditRevision } = await import('../src/services/nativeEditRevision')
    const { db, initializeDatabase } = await import('../src/database/init')
    await initializeDatabase()
    const { PromptGroupModel } = await import('../src/models/PromptGroup')
    const { PromptPresetModel } = await import('../src/models/PromptPreset')
    const { WildcardModel } = await import('../src/models/Wildcard')
    const { WorkflowModel } = await import('../src/models/Workflow')
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { (req as unknown as { session: object }).session = {}; next() })
    app.use('/prompts', (await import('../src/routes/promptCollection')).default)
    app.use('/presets', (await import('../src/routes/prompt-presets.routes')).promptPresetRoutes)
    app.use('/wildcards', (await import('../src/routes/wildcards')).default)
    app.use('/workflows', (await import('../src/routes/workflows/crud.routes')).default)
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    sub.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const request = async (url: string, method = 'GET', body?: unknown, revision?: string) => {
      const response = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...(revision ? { 'If-Match': revision } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      return { status: response.status, json: await response.json() as { data: Record<string, unknown> } }
    }
    const input = { type: 'positive', prompt: 'reviewed prompt fixture', synonyms: ['alias'], group_id: null }
    const created = await request('/prompts/item', 'POST', input)
    assert.equal(created.status, 201, JSON.stringify(created.json))
    const id = Number(created.json.data.id)
    db.prepare('UPDATE prompt_collection SET usage_count = 9 WHERE id = ?').run(id)
    const read = await request(`/prompts/item/${id}?type=positive`)
    const revision = String(read.json.data.assistant_revision)
    assert.equal((await request(`/prompts/item/${id}`, 'PUT', { ...input, prompt: 'reviewed edited prompt' }, revision)).status, 200)
    assert.equal((await request(`/prompts/item/${id}`, 'PUT', input, revision)).status, 409)
    assert.equal((await request(`/prompts/item/${id}?type=positive`)).json.data.usage_count, 9)
    assert.equal((await request('/prompts/item', 'POST', { ...input, prompt: 'reviewed edited prompt' })).status, 409)
    const locked = PromptGroupModel.create({ group_name: 'LoRA' })
    db.prepare('UPDATE prompt_collection SET group_id = ? WHERE id = ?').run(locked, id)
    assert.equal((await request(`/prompts/item/${id}`, 'PUT', input)).status, 403)
    assert.equal((await request('/prompts/item', 'POST', { ...input, group_id: locked })).status, 400)

    const preset = PromptPresetModel.create({ name: 'CAS preset', items: [{ description: 'Style', value: 'old' }] })
    const presetRevision = nativeEditRevision(PromptPresetModel.findByIdWithItems(preset.id))
    assert.equal((await request(`/presets/${preset.id}`, 'PUT', { name: 'CAS preset', items: [{ description: 'Style', value: 'new' }] }, presetRevision)).status, 200)
    assert.equal((await request(`/presets/${preset.id}`, 'PUT', { description: 'stale' }, presetRevision)).status, 409)
    assert.equal(PromptPresetModel.findByIdWithItems(preset.id)?.items?.[0].value, 'new')

    const wildcard = WildcardModel.create({ name: 'CAS wildcard', items: { general: [{ content: 'old', weight: 1 }], nai: [], comfyui: [] } })
    const wildcardRevision = nativeEditRevision(WildcardModel.findByIdWithItems(wildcard.id))
    assert.equal((await request(`/wildcards/${wildcard.id}`, 'PUT', { description: 'new' }, wildcardRevision)).status, 200)
    assert.equal((await request(`/wildcards/${wildcard.id}`, 'PUT', { description: 'stale' }, wildcardRevision)).status, 409)
    assert.equal(WildcardModel.findById(wildcard.id)?.description, 'new')

    const workflowId = WorkflowModel.create({ name: 'CAS Comfy', workflow_json: JSON.stringify({ 1: { class_type: 'Text', inputs: { text: 'draft' } } }), marked_fields: [] })
    const workflowRevision = nativeEditRevision(WorkflowModel.findById(workflowId))
    assert.equal((await request(`/workflows/${workflowId}`, 'PUT', { description: 'new' }, workflowRevision)).status, 200)
    assert.equal((await request(`/workflows/${workflowId}`, 'PUT', { description: 'stale' }, workflowRevision)).status, 409)
    assert.equal(WorkflowModel.findById(workflowId)?.description, 'new')

    await sub.test('public workflow queue limits and artifact paths keep their input and update semantics', async () => {
      const cases = [
        [undefined, null], [null, null], ['', null], [0, 1], [2.9, 2],
        [' 4.9 ', 4], [32, 32], [999, 32], ['bad', null], ['Infinity', null],
      ] as const
      let publicId = 0
      for (const [index, [value, expected]] of cases.entries()) {
        const createdPublic = await request('/workflows', 'POST', {
          name: `Public queue normalization ${index}`,
          workflow_json: JSON.stringify({ 1: { class_type: 'Text', inputs: { text: 'public draft' } } }),
          marked_fields: [],
          is_public_page: true,
          public_slug: `public-queue-normalization-${index}`,
          public_queue_max_count: value,
          artifact_root_path: index === 0 ? 42 : '  /render/output  ',
        })
        assert.equal(createdPublic.status, 201, JSON.stringify(createdPublic.json))
        publicId = Number(createdPublic.json.data.id)
        const record = WorkflowModel.findById(publicId)!
        assert.equal(record.public_queue_max_count, expected)
        assert.equal(record.artifact_root_path, index === 0 ? null : '/render/output')
      }
      const savePublic = async (body: unknown) => request(
        `/workflows/${publicId}`, 'PUT', body, nativeEditRevision(WorkflowModel.findById(publicId)),
      )
      assert.equal((await savePublic({ public_queue_max_count: ' 6.8 ', artifact_root_path: '   ' })).status, 200)
      assert.equal(WorkflowModel.findById(publicId)?.public_queue_max_count, 6)
      assert.equal(WorkflowModel.findById(publicId)?.artifact_root_path, null)
      assert.equal((await savePublic({ description: 'unrelated edit' })).status, 200)
      assert.equal(WorkflowModel.findById(publicId)?.public_queue_max_count, 6, 'omitting the limit keeps it')
      assert.equal((await savePublic({ is_public_page: false })).status, 200)
      assert.equal(WorkflowModel.findById(publicId)?.public_queue_max_count, null, 'disabling public access clears it')
    })
  })

  await t.test('headless prompt resources and automation: cards only, live action permission, revisions, one apply', async (sub) => {
    // Runs after the native reviewed writes test above, which opened the prompt database.
    const { applyPromptResourceProposal } = await import('../src/services/codex-chat/chatPromptResourceProposals')
    const { applyAutomationProposal } = await import('../src/services/codex-chat/chatAutomationProposals')
    const { ChatProposalApplyError } = await import('../src/services/codex-chat/chatProposals')
    const { PromptCollectionModel } = await import('../src/models/PromptCollection')
    const { PromptPresetModel } = await import('../src/models/PromptPreset')
    const { WildcardModel } = await import('../src/models/Wildcard')
    const { GraphWorkflowModel } = await import('../src/models/GraphWorkflow')
    const { GraphWorkflowScheduleModel } = await import('../src/models/GraphWorkflowSchedule')
    const { ChatRoutineStore } = await import('../src/services/codex-chat/chatRoutines')
    const { db } = await import('../src/database/init')
    const admin = { accountId: null, accountType: 'admin' as const }
    const guest = { accountId: 999999, accountType: 'guest' as const }
    const status = (code: number) => (error: unknown) => error instanceof ChatProposalApplyError && error.status === code
    const resourceProfile = ChatProfileStore.create({ name: 'Resource assistant', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: ['read', 'organize', 'delete', 'configure'] })
    const resourceThreadId = CodexChatStore.createThread(null, 'resource chat', 'llm', resourceProfile.id)
    const context: ChatExecutionContext = { threadId: resourceThreadId, profileId: resourceProfile.id, kind: 'direct', replyId: 'headless-resources' }
    const close = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge(admin, ['read', 'organize', 'delete', 'configure'], null, { chatContext: context })
    const read = (result: { content?: unknown[]; isError?: boolean }) => {
      const text = String((result.content?.[0] as { text?: string }).text)
      assert.ok(!result.isError, text)
      return JSON.parse(text)
    }
    const call = async (tool: string, args: Record<string, unknown>) => read(await bridge.call(tool, args))
    try {
      // Proposing writes nothing; applying runs the prompt screen's own save once.
      const created = await call('propose_prompt_resource', { target: 'prompt', operation: 'create', fields: { prompt: 'headless prompt fixture', synonyms: ['alias'] } })
      assert.equal(ChatProposalStore.find(created.proposalId)?.kind, 'prompt_resource')
      const exists = () => db.prepare('SELECT id FROM prompt_collection WHERE prompt = ?').get('headless prompt fixture') as { id: number } | undefined
      assert.equal(exists(), undefined)
      applyPromptResourceProposal(admin, created.proposalId)
      assert.ok(exists())
      assert.throws(() => applyPromptResourceProposal(admin, created.proposalId), status(409), 'a card applies once')
      const promptId = exists()!.id
      const edit = await call('propose_prompt_resource', { target: 'prompt', operation: 'update', id: promptId, fields: { synonyms: ['alias', 'second'] } })
      const editCard = ChatProposalStore.find(edit.proposalId)
      assert.equal(editCard?.kind === 'prompt_resource' && editCard.input?.prompt, 'headless prompt fixture', 'an edit keeps what it does not name')
      applyPromptResourceProposal(admin, edit.proposalId)
      assert.deepEqual(JSON.parse(PromptCollectionModel.findById(promptId, 'positive').synonyms), ['alias', 'second'])

      // A record changed after review refuses the card; a fresh card applies.
      const preset = PromptPresetModel.create({ name: 'Headless preset', items: [{ description: 'Style', value: 'old' }] })
      const stale = await call('propose_prompt_resource', { target: 'preset', operation: 'update', id: preset.id, fields: { items: [{ description: 'Style', value: 'new' }] } })
      PromptPresetModel.update(preset.id, { description: 'changed elsewhere' })
      assert.throws(() => applyPromptResourceProposal(admin, stale.proposalId), status(409))
      assert.equal(PromptPresetModel.findByIdWithItems(preset.id)?.items?.[0].value, 'old')
      applyPromptResourceProposal(admin, (await call('propose_prompt_resource', { target: 'preset', operation: 'update', id: preset.id, fields: { items: [{ description: 'Style', value: 'new' }] } })).proposalId)
      assert.equal(PromptPresetModel.findByIdWithItems(preset.id)?.items?.[0].value, 'new')

      // The applying account needs the screen action's right (preset.delete: content.delete), checked live.
      const removal = await call('propose_prompt_resource', { target: 'preset', operation: 'delete', id: preset.id })
      assert.throws(() => applyPromptResourceProposal(guest, removal.proposalId), status(403))
      assert.ok(PromptPresetModel.findById(preset.id))
      applyPromptResourceProposal(admin, removal.proposalId)
      assert.ok(!PromptPresetModel.findById(preset.id))
      const wildcardCard = await call('propose_prompt_resource', { target: 'wildcard', operation: 'create', fields: { name: 'headless_wildcard', items: { general: [{ content: 'a', weight: 1 }], nai: [], comfyui: [] } } })
      applyPromptResourceProposal(admin, wildcardCard.proposalId)
      assert.ok(WildcardModel.findByName('headless_wildcard'))

      // Workflow autoruns: the reservations tab's service, bound to the schedule revision and workflow version.
      const workflowId = GraphWorkflowModel.create({ name: 'headless schedule', graph: { nodes: [{ id: 'only', module_id: textModule.id, position: { x: 0, y: 0 }, input_values: { text: 'x' } }], edges: [] } } as never)
      const scheduleCard = await call('propose_automation', { target: 'workflow_schedule', operation: 'create', fields: { graph_workflow_id: workflowId, name: 'Hourly', schedule_type: 'interval', interval_minutes: 60, status: 'paused' } })
      assert.equal(GraphWorkflowScheduleModel.findByWorkflowId(workflowId).length, 0)
      applyAutomationProposal(admin, scheduleCard.proposalId)
      const [schedule] = GraphWorkflowScheduleModel.findByWorkflowId(workflowId)
      assert.equal(schedule.name, 'Hourly')
      const listed = await call('list_workflow_schedules', { workflow_id: workflowId })
      assert.equal(listed[0].revision, schedule.revision)
      const rename = await call('propose_automation', { target: 'workflow_schedule', operation: 'update', id: schedule.id, fields: { name: 'Renamed' }, expected_revision: schedule.revision })
      GraphWorkflowScheduleModel.update(schedule.id, { name: 'Edited on screen' })
      assert.throws(() => applyAutomationProposal(admin, rename.proposalId), status(409))
      assert.equal(GraphWorkflowScheduleModel.findById(schedule.id)?.name, 'Edited on screen')
      const scheduleRemoval = await call('propose_automation', { target: 'workflow_schedule', operation: 'delete', id: schedule.id })
      assert.throws(() => applyAutomationProposal(guest, scheduleRemoval.proposalId), status(403))
      applyAutomationProposal(admin, scheduleRemoval.proposalId)
      assert.ok(!GraphWorkflowScheduleModel.findById(schedule.id))

      // Chat routines: the routine editor's save and switch, bound to the routine's settings.
      const message = 'Say hi. '.repeat(100) + 'First ending'
      const routineCard = await call('propose_automation', { target: 'chat_routine', operation: 'create', fields: { name: 'Morning', message, target: 'dedicated', profileId: profile.id, scheduleType: 'daily', dailyTime: '09:00', active: false } })
      applyAutomationProposal(admin, routineCard.proposalId)
      const routine = ChatRoutineStore.list('all').find((row) => row.name === 'Morning')!
      assert.equal(routine.status, 'paused')
      const listedRoutine = (await call('list_chat_routines', {})).find((row: { id: number }) => row.id === routine.id)
      assert.ok(listedRoutine.message.length < message.length)
      const change = { target: 'chat_routine', operation: 'update', id: routine.id, fields: { maxRunCount: 3 } }
      const staleRoutine = await call('propose_automation', { ...change, expected_revision: listedRoutine.revision })
      const revised = message.replace('First ending', 'New ending')
      ChatRoutineStore.update(routine.id, { message: revised })
      assert.throws(() => applyAutomationProposal(admin, staleRoutine.proposalId), status(409), 'a change beyond the preview also invalidates review')
      const [detail] = await call('list_chat_routines', { id: routine.id })
      assert.equal(detail.message, revised)
      applyAutomationProposal(admin, (await call('propose_automation', { ...change, expected_revision: detail.revision })).proposalId)
      assert.equal(ChatRoutineStore.find(routine.id)?.message, revised)
      const [current] = await call('list_chat_routines', { id: routine.id })
      const toggle = await call('propose_automation', { target: 'chat_routine', operation: 'toggle', id: routine.id, active: true, expected_revision: current.revision })
      const retitle = await call('propose_automation', { target: 'chat_routine', operation: 'update', id: routine.id, fields: { name: 'Evening' } })
      applyAutomationProposal(admin, toggle.proposalId)
      assert.equal(ChatRoutineStore.find(routine.id)?.status, 'active')
      assert.throws(() => applyAutomationProposal(admin, retitle.proposalId), status(409), 'switched on after review')
      assert.equal(ChatRoutineStore.find(routine.id)?.name, 'Morning')
      const routineRemoval = await call('propose_automation', { target: 'chat_routine', operation: 'delete', id: routine.id })
      assert.throws(() => applyAutomationProposal(guest, routineRemoval.proposalId), status(403))
      applyAutomationProposal(admin, routineRemoval.proposalId)
      assert.ok(!ChatRoutineStore.find(routine.id))
    } finally { close(); await bridge.close() }

    await sub.test('the apply route answers with the service outcome and refuses a second apply', async () => {
      const express = (await import('express')).default
      const app = express()
      app.use(express.json())
      app.use((req, _res, next) => { (req as unknown as { session: object }).session = {}; next() })
      app.use('/api/chat-proposals', (await import('../src/routes/chat-proposals.routes')).default)
      const server = http.createServer(app)
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      sub.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }))
      const port = (server.address() as { port: number }).port
      const apply = async (id: number) => (await fetch(`http://127.0.0.1:${port}/api/chat-proposals/${id}/apply`, { method: 'POST' })).status
      const replyClose = registerChatReply(replyContext('headless-route'), controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
      try {
        const { proposePromptResource } = await import('../src/services/codex-chat/chatPromptResourceProposals')
        const card = proposePromptResource(replyContext('headless-route'), admin, { target: 'prompt', operation: 'create', fields: { prompt: 'headless route prompt' } })
        assert.equal(await apply(card.id), 200)
        assert.equal(await apply(card.id), 409)
        assert.equal((await fetch(`http://127.0.0.1:${port}/api/chat-proposals/${card.id}/saved`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 400, 'never marked saved without applying')
      } finally { replyClose() }
    })
  })

  await t.test('page inputs: atomic validation, stale targets, edited values, and safe undo', () => {
    assert.ok(!('apiKey' in page))
    const changes = buildChatPageChanges(page, [{ fieldId: 'prompt', value: 'new' }, { fieldId: 'steps', value: 30 }])
    const { fields: _fields, ...target } = page
    const proposal = { kind: 'page_fields' as const, page: target, changes, expiresAt: Date.now() + 60_000 }
    assert.deepEqual(chatPagePatch(page, proposal), { prompt: 'new', steps: '30' })
    assert.throws(() => buildChatPageChanges(page, [{ fieldId: 'prompt', value: 'new' }, { fieldId: 'steps', value: 51 }]), /범위/)
    assert.throws(() => buildChatPageChanges(page, [{ fieldId: 'sampler', value: 'unknown' }]), /선택 목록/)
    assert.throws(() => buildChatPageChanges(page, [{ fieldId: 'apiKey', value: 'secret' }]), /등록되지/)
    assert.throws(() => chatPagePatch({ ...page, instanceId: 'another-page' }, proposal), /페이지/)
    assert.throws(() => chatPagePatch({ ...page, connectionId: 'new-connection' }, proposal), /페이지/)
    assert.throws(() => chatPagePatch({ ...page, fields: page.fields.map((field) => field.id === 'steps' ? { ...field, value: '21' } : field) }, proposal), /입력값/)
    const applied = { ...page, fields: page.fields.map((field) => ({ ...field, value: changes.find((change) => change.fieldId === field.id)?.value ?? field.value })) }
    assert.deepEqual(chatPagePatch(applied, proposal, true), { prompt: ['old', 'second'], steps: '20' })
    assert.throws(() => chatPagePatch(page, { ...proposal, expiresAt: 0 }), /유효 시간/)
    assert.throws(() => normalizeChatPageSnapshot({ ...page, path: 'https://example.com' }), /페이지/)
  })

  await t.test('page extensions: registered routes, image identity, and read-only context', () => {
    const library = normalizeChatPageSnapshot({ ...page, path: '/', kind: 'library', resourceId: 'library:wide' })
    assert.equal(library.kind, 'library')
    assert.throws(() => normalizeChatPageSnapshot({ ...library, path: '/settings' }), /대상 페이지/)
    assert.throws(() => normalizeChatPageSnapshot({ ...page, path: '/prompts' }), /대상 페이지/)
    const prompts = normalizeChatPageSnapshot({ ...page, path: '/prompts', kind: 'prompt_search', resourceId: 'positive:all', fields: [
      { id: 'searchInput', label: 'Search draft', type: 'text', value: '' },
      { id: 'appliedSearch', label: 'Applied search', type: 'text', value: 'cat', editable: false },
    ] })
    assert.throws(() => buildChatPageChanges(prompts, [{ fieldId: 'appliedSearch', value: 'dog' }]), /읽기 전용/)
    const { fields: _fields, ...target } = prompts
    const forged = { kind: 'page_fields' as const, page: target, changes: [{ fieldId: 'appliedSearch', label: 'Applied search', before: 'cat', value: 'dog' }], expiresAt: Date.now() + 60_000 }
    assert.throws(() => chatPagePatch(prompts, forged), /읽기 전용/)
    const proposal = { ...forged, changes: buildChatPageChanges(prompts, [{ fieldId: 'searchInput', value: 'dog' }]) }
    assert.deepEqual(chatPagePatch(prompts, proposal), { searchInput: 'dog' })
    assert.throws(() => chatPagePatch({ ...prompts, resourceId: 'positive:3' }, proposal), /페이지/)
    const metadata = normalizeChatPageSnapshot({ ...page, path: '/images/image-a/metadata', kind: 'metadata', resourceId: 'image-a' })
    assert.equal(metadata.kind, 'metadata')
    assert.throws(() => normalizeChatPageSnapshot({ ...metadata, resourceId: 'image-b' }), /대상 페이지/)
    assert.throws(() => normalizeChatPageSnapshot({ ...metadata, path: '/images/image-a' }), /대상 페이지/)
  })

  await t.test('read-only page context never offers a modification tool', async () => {
    const context: ChatExecutionContext = { threadId: pageThreadId, profileId: pageProfile.id, kind: 'direct', replyId: 'page-read-only', page: { ...page, fields: page.fields.map((field) => ({ ...field, editable: false })) } }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read'], ['get_current_page', 'page_fill'], { chatContext: context })
    try {
      assert.deepEqual(pageOnly(offered(bridge)), ['get_current_page', 'page_act', 'page_fill', 'propose_page_action', 'read_page_data', 'save_lore'].sort())
      const read = await bridge.call('get_current_page', {})
      assert.ok(!read.isError)
      assert.match(JSON.stringify(read.content), /editable/)
      // Named operations answer with their schemas alone: no screen, and no new view noted for the reply.
      const schemas = await bridge.call('get_current_page', { actions: ['no.such.operation'] })
      assert.ok(!schemas.isError)
      assert.match(JSON.stringify(schemas.content), /missing/)
      assert.doesNotMatch(JSON.stringify(schemas.content), /editable|instanceId/)
      assert.equal((schemas.structuredContent as { pageView?: unknown } | undefined)?.pageView, undefined)
      assert.ok((await bridge.call('page_fill', { changes: [{ fieldId: 'steps', value: 30 }] })).isError)
    } finally { unregister(); await bridge.close() }
  })

  await t.test('public page tools cannot navigate to or operate on a private screen', async () => {
    const { WorkflowModel } = await import('../src/models/Workflow')
    const { rememberChatPage } = await import('../src/services/codex-chat/chatPageBridge')
    const admin = { accountId: null, accountType: 'admin' as const }
    const publicPath = '/public/workflows/page-tool-boundary'
    const workflowId = WorkflowModel.create({ name: 'Public page boundary', workflow_json: '{}', marked_fields: [], is_public_page: true, public_slug: 'page-tool-boundary' })
    const publicPage = normalizeChatPageSnapshot({ instanceId: 'public-page-tools', connectionId: 'public-page-tools-connection', revision: 'public-page-tools-revision', path: publicPath, kind: 'comfyui', title: 'Public', resourceId: String(workflowId),
      fields: [{ id: 'prompt', label: 'Prompt', type: 'text', value: 'public draft' }],
      actions: [{ id: 'page.navigate', label: 'Navigate', description: '', effect: 'draft', schema: { type: 'object', properties: { to: { type: 'string', enum: [publicPath, '/files'] } }, required: ['to'] } }] })
    const privatePage = normalizeChatPageSnapshot({ ...publicPage, instanceId: 'private-page-tools', revision: 'private-page-tools-revision', path: '/files', kind: 'files', title: 'Files', resourceId: 'root',
      fields: [{ id: 'content', label: 'Content', type: 'text', value: 'private document' }], data: { document: 'private document' },
      actions: ['files.open', 'files.doc_append', 'files.name_save', 'files.delete'].map(id => ({ id, label: id, description: '', effect: id === 'files.open' || id === 'files.doc_append' ? 'draft' : 'save', schema: { type: 'object', properties: {} } })) })
    const context: ChatExecutionContext = { threadId: pageThreadId, profileId: pageProfile.id, kind: 'direct', replyId: 'public-page-tools', page: publicPage }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge(admin, [], [], { chatContext: context })
    let browserPage = publicPage
    const commands: string[] = []
    const stop = subscribeToRuntimeEvents(record => {
      if (record.name !== 'chat.page.command') return
      const event = record.payload as import('@conai/shared').ChatPageCommandEvent
      if (event.connectionId !== publicPage.connectionId || event.type === 'cancel') return
      commands.push(event.type)
      if (event.type === 'action' && event.actionId === 'page.navigate' && event.arguments.to === '/files') browserPage = privatePage
      setImmediate(() => resolveChatPageCommand(admin, event.commandId, { ok: true, page: browserPage }))
    })
    try {
      assert.notEqual((await bridge.call('page_act', { action: 'page.navigate', arguments: { to: publicPath } })).isError, true)
      assert.notEqual((await bridge.call('page_fill', { changes: [{ fieldId: 'prompt', value: 'public change' }] })).isError, true)
      commands.length = 0
      const navigation = await bridge.call('page_act', { action: 'page.navigate', arguments: { to: '/files' } })
      assert.equal(navigation.isError, true, 'public navigation must be rejected before a browser command is sent')
      assert.match(JSON.stringify(navigation.content), /공개.*비공개/)
      assert.deepEqual(commands, [])

      // A person can navigate independently; the old public reply must not follow them into private data.
      browserPage = privatePage
      const captured = await bridge.call('get_current_page', {})
      assert.equal(captured.isError, true, 'a late capture of a private page must not be returned to the public reply')
      assert.match(JSON.stringify(captured.content), /공개.*비공개/)
      assert.doesNotMatch(JSON.stringify(captured), /private document/)
      commands.length = 0
      rememberChatPage(admin, privatePage)
      const before = ChatProposalStore.listForThread(pageThreadId).length
      const calls: Array<[string, Record<string, unknown>]> = [
        ['get_current_page', {}], ['read_page_data', { key: 'document' }],
        ['page_fill', { changes: [{ fieldId: 'content', value: 'injected change' }] }],
        ...['files.open', 'files.doc_append', 'files.name_save'].map(action => ['page_act', { action, arguments: {} }] as [string, Record<string, unknown>]),
        ['propose_page_action', { actionId: 'files.delete', arguments: {} }],
      ]
      for (const [name, args] of calls) {
        const result = await bridge.call(name, args)
        assert.equal(result.isError, true, name)
        assert.match(JSON.stringify(result.content), /공개.*비공개/, name)
        assert.doesNotMatch(JSON.stringify(result), /private document/)
      }
      assert.deepEqual(commands, [], 'no private capture, draft or direct action is dispatched')
      assert.equal(ChatProposalStore.listForThread(pageThreadId).length, before)
      const privateContext = { ...context, replyId: 'private-page-tools', page: privatePage }
      const unregisterPrivate = registerChatReply(privateContext, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
      const privateReply = await openChatMcpBridge(admin, ['read', 'organize'], [], { chatContext: privateContext })
      try {
        assert.notEqual((await privateReply.call('page_act', { action: 'files.name_save', arguments: {} })).isError, true)
        assert.notEqual((await privateReply.call('page_fill', { changes: [{ fieldId: 'content', value: 'requested change' }] })).isError, true)
        assert.match(JSON.stringify(await privateReply.call('read_page_data', { key: 'document' })), /private document/)
      } finally { await privateReply.close(); unregisterPrivate() }
    } finally { stop(); unregister(); await bridge.close() }
  })

  await t.test('direct page actions carry the current revision and never create a review card', async () => {
    const { chatPageActionTier } = await import('@conai/shared')
    for (const id of ['chat.rename', 'chat.pin', 'chat.archive']) assert.equal(chatPageActionTier(id), 'direct')
    assert.equal(chatPageActionTier('chat.delete'), 'commit')
    const admin = { accountId: null, accountType: 'admin' as const }
    const directPage = normalizeChatPageSnapshot({ instanceId: 'direct-files', connectionId: 'direct-files-connection', revision: 'direct-files-revision', path: '/files', kind: 'files', title: 'Files', resourceId: 'root', fields: [],
      actions: ['files.name_save', 'files.move_save', 'files.delete'].map((id) => ({ id, label: id, description: '', effect: 'save', schema: { type: 'object', properties: {} } })) })
    const context: ChatExecutionContext = { threadId: pageThreadId, profileId: pageProfile.id, kind: 'direct', replyId: 'direct-page-tools', page: directPage }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge(admin, ['read', 'organize'], [], { chatContext: context })
    const before = ChatProposalStore.listForThread(pageThreadId).length
    const commands: string[] = []
    let browser: { revision?: string; answer: Record<string, unknown> } = { revision: directPage.revision, answer: { ok: true, page: directPage } }
    const stop = subscribeToRuntimeEvents((record) => {
      if (record.name !== 'chat.page.command') return
      const event = record.payload as import('@conai/shared').ChatPageCommandEvent
      if (event.type !== 'action') return
      commands.push(event.actionId)
      assert.equal(event.tier, 'direct')
      assert.equal(event.revision, browser.revision, 'the browser checks this revision before applying a direct change')
      setImmediate(() => resolveChatPageCommand(admin, event.commandId, browser.answer))
    })
    try {
      for (const action of ['files.name_save', 'files.move_save']) {
        const result = await bridge.call('page_act', { action, arguments: {} })
        assert.equal(result.isError, undefined, JSON.stringify(result))
        const { readMcpToolResult } = await import('../src/services/codex-chat/chatToolReferences')
        assert.equal(readMcpToolResult(result).pageOperation?.tier, 'direct', 'history retains the operation result')
        assert.equal((await bridge.call('propose_page_action', { actionId: action, arguments: {} })).isError, true)
      }
      assert.equal((await bridge.call('page_act', { action: 'files.delete', arguments: {} })).isError, true, 'destructive page saves still require review')
      assert.deepEqual(commands, ['files.name_save', 'files.move_save'])
      assert.equal(ChatProposalStore.listForThread(pageThreadId).length, before)
      // A tab refusing a stale screen answers with the screen it has: unchanged, the message alone; changed, the error
      // also carries what changed, and the retry is checked against that screen's revision.
      const stale = '그사이 화면이나 선택이 바뀌었어. 바뀐 화면을 보고 다시 요청해줘.'
      browser.answer = { ok: false, error: stale, page: directPage }
      const same = await bridge.call('page_act', { action: 'files.name_save', arguments: {} })
      assert.equal(same.isError, true)
      assert.deepEqual(same.content?.map((part) => (part as { text: string }).text), [stale])
      const moved = normalizeChatPageSnapshot({ ...directPage, revision: 'direct-files-revision-2', title: 'Files moved' })
      browser.answer = { ok: false, error: stale, page: moved }
      const refused = await bridge.call('page_act', { action: 'files.name_save', arguments: {} })
      assert.equal(refused.isError, true)
      assert.equal((refused.content?.[0] as { text: string }).text, stale)
      const shown = JSON.parse((refused.content?.[1] as { text: string }).text).page
      assert.equal(shown.revision, moved.revision)
      assert.equal(shown.title, 'Files moved')
      assert.match(String(shown.actions), /unchanged/, 'only the changed parts come back')
      browser = { revision: moved.revision, answer: { ok: true, page: moved } }
      const retried = await bridge.call('page_act', { action: 'files.name_save', arguments: {} })
      assert.equal(retried.isError, undefined, JSON.stringify(retried))
    } finally { stop(); unregister(); await bridge.close() }
  })

  await t.test('page tools: explicit binding, filled fields only, and reply expiry', async () => {
    const context: ChatExecutionContext = { threadId: pageThreadId, profileId: pageProfile.id, kind: 'direct', replyId: 'page-tools', page }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read'], ['get_current_page', 'page_fill'], { chatContext: context })
    const unbound = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read'])
    const broad = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read', 'generate', 'organize', 'delete', 'configure'], null, { chatContext: context })
    try {
      assert.ok(!offered(unbound).some((tool) => tool === 'get_current_page'))
      assert.ok(['submit_generation_job', 'generate_nai', 'delete_files', 'move_files'].every((tool) => offered(broad).includes(tool)), 'ordinary pages retain general grants')
      assert.ok((await broad.call('move_files', { ids: [], parent_id: null })).isError, 'execution still rechecks the actual restrictive profile')
      assert.ok(SHARED_FILE_TOOLS.every((tool) => offered(broad).includes(tool)), 'ordinary pages retain authorized file tools')
      const shared = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read', 'generate', 'organize', 'configure'], null, { chatContext: { ...context, replyId: 'page-tools', page: normalizeChatPageSnapshot({ ...page, path: '/public/workflows/example' }) } })
      try { assert.ok(offered(shared).every((tool) => CHAT_PAGE_TOOLS.has(tool) || tool === 'save_lore' || tool === 'read_lore_file' || tool === 'chat_reply_to' || tool === 'get_proposal_status' || tool === 'offer_choices' || tool.startsWith('task_')), 'a public workflow page written by someone else keeps only its page tools') } finally { await shared.close() }
      assert.ok(!(await bridge.call('get_current_page', {})).isError)
      // Play the connected tab: it receives the validated change set and answers with its new screen.
      setChatPageCommandTimeout(2000)
      const seen: string[] = []
      const stop = subscribeToRuntimeEvents((record) => {
        if (record.name !== 'chat.page.command') return
        const event = record.payload as import('@conai/shared').ChatPageCommandEvent
        seen.push(event.type)
        if (event.type === 'fields') {
          assert.deepEqual(event.changes, [{ fieldId: 'steps', label: 'Steps', before: '20', value: '30' }], 'the tab receives the validated diff, not the raw request')
          const next = { ...page, fields: page.fields.map((field) => ({ ...field, value: event.changes.find((change) => change.fieldId === field.id)?.value ?? field.value })) }
          setImmediate(() => resolveChatPageCommand({ accountId: null, accountType: 'admin' }, event.commandId, { ok: true, page: next }))
        } else if (event.type === 'action') {
          setImmediate(() => resolveChatPageCommand({ accountId: null, accountType: 'admin' }, event.commandId, { ok: false, error: '테스트 탭이 거절했어.' }))
        }
      })
      try {
        const filled = await bridge.call('page_fill', { changes: [{ fieldId: 'steps', value: 30 }] })
        assert.ok(!filled.isError, JSON.stringify(filled.content))
        const body = JSON.parse((filled.content?.[0] as { text: string }).text)
        assert.deepEqual(body.fields, ['Steps'])
        assert.equal(body.page.fields.find((field: { id: string }) => field.id === 'steps').value, '30', 'the model gets the screen after the fill')
        assert.ok((await bridge.call('page_fill', { changes: [{ fieldId: 'steps', value: 51 }] })).isError, 'out-of-range values never reach the tab')
        assert.deepEqual(seen, ['fields'])
        assert.throws(() => resolveChatPageCommand({ accountId: null, accountType: 'admin' }, 'no-such-command', { ok: true, page }), /기다리는/)
      } finally { stop(); setChatPageCommandTimeout(100) }
      const silent = await bridge.call('page_fill', { changes: [{ fieldId: 'sampler', value: 'euler_ancestral' }] })
      assert.ok(silent.isError && /응답하지 않아/.test(JSON.stringify(silent.content)), 'a tab that never answers times out with a clear reason')
      unregister()
      assert.ok((await bridge.call('get_current_page', {})).isError)
    } finally { unregister(); await bridge.close(); await unbound.close(); await broad.close() }
  })

  await t.test('API LLM tools reject account permission revocation during a reply', async (sub) => {
    const { AuthAccount } = await import('../src/models/AuthAccount')
    const { AuthAccessControlService } = await import('../src/services/authAccessControlService')
    let permissions = ['chat.use', 'page.generation.view', 'workflows.view', 'images.view']
    sub.mock.method(AuthAccount, 'findById', () => ({ status: 'active', account_type: 'guest' }))
    sub.mock.method(AuthAccessControlService, 'resolveForAccountId', () => ({ permissionKeys: permissions }))
    const ownedThread = CodexChatStore.createThread(7, 'owned page', 'llm', pageProfile.id)
    const context: ChatExecutionContext = { threadId: ownedThread, profileId: pageProfile.id, kind: 'direct', replyId: 'page-revoke', page }
    const { isContextToolAllowed } = await import('../src/mcp/toolAccess')
    for (const tool of ['set_live_wallpaper', 'save_wallpaper_schedule']) {
      assert.equal(isContextToolAllowed({ requester: { accountId: 7, accountType: 'guest' }, source: 'llm-chat', scopes: ['read', 'organize'], chatContext: context }, tool), false, 'administrator-only writes must not be offered to an image viewer')
    }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: 7, accountType: 'guest' }, ['read'], ['get_current_page'], { chatContext: context })
    try {
      assert.ok(!(await bridge.call('get_current_page', {})).isError)
      permissions = ['chat.use']
      assert.ok((await bridge.call('get_current_page', {})).isError)
    } finally { unregister(); await bridge.close() }
  })

  await t.test('workflow feature permission protects graph tools independently of current page reading', async (sub) => {
    const { AuthAccount } = await import('../src/models/AuthAccount')
    const { AuthAccessControlService } = await import('../src/services/authAccessControlService')
    let permissions = ['page.chat.view', 'page.generation.view']
    sub.mock.method(AuthAccount, 'findById', () => ({ status: 'active', account_type: 'guest' }))
    sub.mock.method(AuthAccessControlService, 'resolveForAccountId', () => ({ permissionKeys: permissions }))
    const ownedThread = CodexChatStore.createThread(7, 'owned workflow', 'llm', workflowProfile.id)
    const context: ChatExecutionContext = { threadId: ownedThread, profileId: workflowProfile.id, kind: 'direct', replyId: 'workflow-feature-revoke', page: workflowPage }
    const unregister = registerChatReply(context, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: 7, accountType: 'guest' }, ['read'], null, { chatContext: context })
    try {
      assert.ok(!(await bridge.call('get_current_page', {})).isError, 'current page reading follows page access')
      assert.ok((await bridge.call('get_workflow_editor', {})).isError)
      assert.ok((await bridge.call('list_workflow_modules', {})).isError)
      assert.ok(!offered(bridge).some((tool) => tool === 'get_workflow_editor'), 'a tool the account cannot use is not offered')
      permissions.push('content.read')
      const granted = await openChatMcpBridge({ accountId: 7, accountType: 'guest' }, ['read'], null, { chatContext: context })
      try {
        assert.ok(!(await granted.call('get_workflow_editor', {})).isError, 'a grant shows up in the next reply')
        permissions = permissions.filter((permission) => permission !== 'content.read')
        assert.ok((await granted.call('workflow_edit', { operations: createGraph })).isError, 'revocation is checked during the same reply')
      } finally { await granted.close() }
    } finally { unregister(); await bridge.close() }
  })

  await t.test('generation retry keys cannot reuse another chat account job', async (sub) => {
    const { enqueueMcpGenerationJob } = await import('../src/mcp/tools/generationJobTools')
    const { GenerationQueueService } = await import('../src/services/generationQueueService')
    const { HistoryQueryRepository } = await import('../src/repositories/history/HistoryQueryRepository')
    sub.mock.method(GenerationQueueService, 'requestDispatch', () => {})
    sub.mock.method(HistoryQueryRepository, 'findAllWithMetadata', () => [])
    const input = { service_type: 'novelai' as const, request_payload: { prompt: 'isolated test', n_samples: 1 }, idempotency_key: 'same-retry-key' }
    const { AuthAccount } = await import('../src/models/AuthAccount')
    const { AuthAccessControlService } = await import('../src/services/authAccessControlService')
    sub.mock.method(AuthAccount, 'findById', () => ({ status: 'active', account_type: 'guest' }))
    sub.mock.method(AuthAccessControlService, 'resolveForAccountId', () => ({ permissionKeys: ['page.chat.view', 'page.generation.view', 'content.read'] }))
    const generator = ChatProfileStore.create({ name: 'Generator', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: ['generate'] })
    const callers = [7, 8].map((accountId) => {
      const chatContext: ChatExecutionContext = { threadId: CodexChatStore.createThread(accountId, 'generation', 'llm', generator.id), profileId: generator.id, kind: 'direct', replyId: `generation-${accountId}` }
      const close = registerChatReply(chatContext, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
      sub.after(close)
      return { requester: { accountId, accountType: 'guest' as const }, source: 'llm-chat' as const, scopes: ['generate' as const], chatContext }
    })
    const caller = (accountId: number) => callers.find((caller) => caller.requester.accountId === accountId)!

    const first = await enqueueMcpGenerationJob(caller(7), input)
    const second = await enqueueMcpGenerationJob(caller(8), input)
    const retry = await enqueueMcpGenerationJob(caller(7), input)
    assert.notEqual(first?.id, second?.id)
    assert.equal(retry?.id, first?.id)
    assert.ok(retry && 'idempotency_reused' in retry)
    assert.equal(retry.idempotency_reused, true)
  })

  await t.test('configure scope: permission, HTTP exclusion, tool gating', async () => {
    assert.ok((CHAT_SCOPES as readonly string[]).includes('configure'))
    const access = (scopes: Array<typeof CHAT_SCOPES[number]>) => ({ claude: true, codex: true, llm: true, scopes, diagnostics: 'none' as const, isAdmin: false, groupKeys: [], permissionKeys: [] })
    assert.deepEqual(intersectChatScopes(['read', 'configure'], access(['read'])), ['read'])
    assert.deepEqual(intersectChatScopes(['read', 'configure'], access(['read', 'configure'])), ['read', 'configure'])
    assert.ok(!(MCP_HTTP_SCOPES as readonly string[]).includes('configure'))
    assert.ok(!(ALL_MCP_HTTP_SCOPES as string[]).includes('configure'))
    for (const tool of ['get_chat_setup_guide', 'list_chat_profiles', 'get_chat_profile', 'manage_chat_profile_folders', 'list_display_blocks', 'get_display_block', 'propose_display_block', 'list_chat_skills', 'get_chat_skill', 'propose_skill', 'propose_chat_profile', 'propose_profile_update', 'propose_profile_assets', 'get_asset_batch', 'list_chat_routines', 'agent_pc_pull_file', 'agent_pc_push_file']) {
      assert.equal(getMcpToolScope(tool), 'configure', tool)
    }
    const without = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read'])
    const withScope = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['configure'])
    try {
      assert.ok(!offered(without).some((tool) => tool.startsWith('propose_')))
      assert.equal(offered(withScope).filter((tool) => tool.startsWith('propose_')).length, 5)
      assert.equal(offered(withScope).length, 17)
    } finally { await without.close(); await withScope.close() }
  })

  await t.test('chat setup proposals belong to administrators, not to a grantable key', async (sub) => {
    const { AuthAccount } = await import('../src/models/AuthAccount')
    const { resolveChatAccess } = await import('../src/services/codex-chat/codexChatAccess')
    let accountType = 'guest'
    sub.mock.method(AuthAccount, 'findById', () => ({ status: 'active', account_type: accountType }))
    assert.ok(!resolveChatAccess(7).scopes.includes('configure'))
    accountType = 'admin'
    assert.ok(resolveChatAccess(7).scopes.includes('configure'))
    assert.equal(authModule.getAuthDb().prepare("SELECT 1 FROM auth_permissions WHERE permission_key LIKE 'chat.tools.%'").get(), undefined)
  })

  await t.test('store: add keeps per-reply order, list merges, markSaved', () => {
    const first = ChatProposalStore.add(replyContext('r-store'), { kind: 'display_block', name: 'one', block: { key: 'one' }, linkProfileId: null })
    const second = ChatProposalStore.add(replyContext('r-store'), { kind: 'profile_update', profileId: profile.id, profileName: 'Mina', patch: { tagline: 'x' }, before: { tagline: 'y' } })
    const other = ChatProposalStore.add(replyContext('r-other'), { kind: 'profile', input: { name: 'N' } })
    const listed = ChatProposalStore.listForThread(threadId).filter((row) => row.replyId === 'r-store')
    assert.deepEqual(listed.map((row) => [row.id, row.seq]), [[first.id, 0], [second.id, 1]])
    assert.equal(ChatProposalStore.listForThread(threadId).find((row) => row.id === other.id)?.seq, 0)
    assert.equal(ChatProposalStore.find(first.id)?.kind, 'display_block')
    const saved = ChatProposalStore.markSaved(first.id, 42)
    assert.equal(saved?.kind === 'display_block' && saved.savedId, 42)
    const savedUpdate = ChatProposalStore.markSaved(second.id, null)
    assert.equal(savedUpdate?.kind === 'profile_update' && savedUpdate.saved, true)
    assert.equal(ChatProposalStore.markSaved(999999, 1), null)
    assert.equal(ChatProposalStore.deleteForThread(threadId) >= 3, true)
    assert.equal(ChatProposalStore.listForThread(threadId).length, 0)
  })

  await t.test('attachProposals matches propose_* calls by order and appends the rest as synthetic calls', () => {
    const a = ChatProposalStore.add(replyContext('r-attach'), { kind: 'display_block', name: 'a', block: { key: 'a' }, linkProfileId: null })
    const b = ChatProposalStore.add(replyContext('r-attach'), { kind: 'profile', input: { name: 'B' } })
    const c = ChatProposalStore.add(replyContext('r-attach'), { kind: 'profile_update', profileId: profile.id, profileName: 'Mina', patch: { name: 'C' }, before: { name: 'Mina' } })
    const call = (id: string, tool: string, status: 'completed' | 'failed' = 'completed') => ({ id, tool, status, arguments: null, summary: null, historyIds: [], compositeHashes: [] })
    const message = (id: number, replyId: string | undefined, tool_calls: ReturnType<typeof call>[], role: 'assistant' | 'user' = 'assistant') =>
      ({ id, thread_id: threadId, role, content: '', tool_calls, routing: replyId ? { replyId, replyTo: null, recipients: [] } : null }) as unknown as CodexChatMessageRecord
    const [withCalls, unrelated, user] = attachProposals([
      message(1, 'r-attach', [call('1', 'search_images'), call('2', 'propose_display_block'), call('3', 'propose_chat_profile', 'failed'), call('4', 'propose_chat_profile')]),
      message(2, 'r-none', [call('5', 'propose_display_block')]),
      message(3, 'r-attach', [], 'user'),
    ])
    // The i-th propose_* call gets the i-th proposal (the failed call stored nothing and is skipped).
    assert.equal(withCalls.tool_calls[0].proposal, undefined)
    assert.equal(withCalls.tool_calls[1].proposal?.id, a.id)
    assert.equal(withCalls.tool_calls[2].proposal, undefined)
    assert.equal(withCalls.tool_calls[3].proposal?.id, b.id)
    // The third proposal has no call left: appended as a synthetic completed call.
    assert.equal(withCalls.tool_calls.length, 5)
    assert.deepEqual({ id: withCalls.tool_calls[4].id, tool: withCalls.tool_calls[4].tool, status: withCalls.tool_calls[4].status, proposalId: withCalls.tool_calls[4].proposal?.id }, { id: `proposal-${c.id}`, tool: 'propose_profile_update', status: 'completed', proposalId: c.id })
    assert.equal(unrelated.tool_calls[0].proposal, undefined)
    assert.equal(user.tool_calls.length, 0)
    // A Codex reply that kept no named calls gets every proposal as synthetic calls.
    const [codex] = attachProposals([message(4, 'r-attach', [])])
    assert.deepEqual(codex.tool_calls.map((entry) => entry.tool), ['propose_display_block', 'propose_chat_profile', 'propose_profile_update'])
    assert.equal(attachProposals([message(5, undefined, [call('6', 'propose_display_block')])])[0].tool_calls[0].proposal, undefined)
  })

  await t.test('tools: guides and read views never leak grants', async () => {
    const shared = ChatSharedBlockStore.create({ name: 'Existing card', block: { key: 'status', example: '{}' } })
    ChatProfileStore.update(profile.id, { blockIds: [shared.id] })
    const close = registerChatReply(replyContext('r-read'), controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['configure'], null, { chatContext: replyContext('r-read') })
    const text = (result: { content?: unknown[] }) => String((result.content?.[0] as { text?: string }).text)
    try {
      const blockGuide = text(await bridge.call('get_chat_setup_guide', { topic: 'display_block' }))
      assert.match(blockGuide, /\{\{#each/)
      assert.match(blockGuide, /data-pick/)
      assert.ok(blockGuide.length < 7000)
      const profileGuide = text(await bridge.call('get_chat_setup_guide', { topic: 'profile' }))
      assert.match(profileGuide, /"Conn · m1"/)
      assert.match(profileGuide, /Existing card/)
      const list = JSON.parse(text(await bridge.call('list_chat_profiles', {})))
      assert.equal(list[0].name, 'Mina')
      assert.deepEqual(Object.keys(list[0]).sort(), ['blockIds', 'engine', 'folderId', 'folderPath', 'id', 'isEnabled', 'lorebookIds', 'model', 'modelSlotId', 'name', 'reactionEnabled', 'reactionSlotId', 'removedModelRoles', 'sortOrder', 'systemPromptLength', 'tagline'])
      const view = JSON.parse(text(await bridge.call('get_chat_profile', {})))
      assert.equal(view.systemPrompt, 'old prompt')
      assert.equal(typeof view.mcpEnabled, 'boolean')
      for (const forbidden of ['mcpScopes', 'toolAllowlist', 'allowedGroupKeys', 'providerName', 'model', 'engine', 'background', 'avatar', 'generationPresetIds']) assert.equal(forbidden in view, false, forbidden)
      const blocks = JSON.parse(text(await bridge.call('list_display_blocks', {})))
      assert.deepEqual(blocks.map((row: { key: string }) => row.key), ['status'])
      assert.deepEqual(blocks[0].profiles, [{ id: profile.id, name: 'Mina' }])
      const one = JSON.parse(text(await bridge.call('get_display_block', { block_id: shared.id })))
      assert.equal(one.name, 'Existing card')
      assert.equal(one.block.key, 'status')
      assert.equal((await bridge.call('get_display_block', { block_id: 9999 })).isError, true)
    } finally { close(); await bridge.close() }
  })

  await t.test('MCP folder mutations stay review cards until an administrator applies them', async () => {
    const folders = await import('../src/services/codex-chat/chatProfileFolders')
    const close = registerChatReply(replyContext('folder-review'), controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['configure'], null, { chatContext: replyContext('folder-review') })
    const read = (result: { content?: unknown[] }) => JSON.parse(String((result.content?.[0] as { text?: string }).text))
    try {
      const before = folders.listChatProfileFolders()
      const creation = read(await bridge.call('manage_chat_profile_folders', { action: 'create', name: 'Review folder' }))
      assert.deepEqual(folders.listChatProfileFolders(), before)
      assert.equal(ChatProposalStore.find(creation.proposalId)?.kind, 'profile_folder')
      const { applyProfileFolderProposal } = await import('../src/services/codex-chat/chatProfileFolderProposals')
      const requester = { accountId: null, accountType: 'admin' as const }
      assert.throws(() => applyProfileFolderProposal({ accountId: 999999, accountType: 'guest' }, creation.proposalId), /관리자/)
      assert.deepEqual(folders.listChatProfileFolders(), before)
      const created = applyProfileFolderProposal(requester, creation.proposalId)
      assert.equal(created.saved, true)
      const target = folders.listChatProfileFolders().find((folder) => folder.name === 'Review folder')!
      const parent = folders.createChatProfileFolder({ name: 'Review parent', parentId: null })
      for (const args of [
        { action: 'rename', folder_id: target.id, name: 'Reviewed name' },
        { action: 'move', folder_id: target.id, parent_id: parent.id },
        { action: 'delete', folder_id: target.id },
      ]) {
        const previous = folders.listChatProfileFolders()
        const result = read(await bridge.call('manage_chat_profile_folders', args))
        assert.deepEqual(folders.listChatProfileFolders(), previous)
        assert.equal(ChatProposalStore.find(result.proposalId)?.kind, 'profile_folder')
        applyProfileFolderProposal(requester, result.proposalId)
        assert.throws(() => applyProfileFolderProposal(requester, result.proposalId), /이미/)
      }
      assert.ok(!folders.listChatProfileFolders().some((folder) => folder.id === target.id))
    } finally { close(); await bridge.close() }
  })

  await t.test('propose tools: normalization, warnings, rejection, and a stale reply', async () => {
    const close = registerChatReply(replyContext('r-propose'), controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['configure'], null, { chatContext: replyContext('r-propose') })
    const read = (result: { content?: unknown[] }) => String((result.content?.[0] as { text?: string }).text)
    try {
      const bad = await bridge.call('propose_display_block', { block: { key: '9bad', template: 'x' } })
      assert.equal(bad.isError, true)
      assert.equal(read(bad), 'block.key must match /^[a-z][a-z0-9_-]{0,31}$/')

      const ok = await bridge.call('propose_display_block', { name: '  My card ', block: { ...BLOCK, example: '[1]', template: '' } })
      assert.equal(ok.isError, undefined)
      const payload = JSON.parse(read(ok))
      assert.equal(payload.block.key, 'status')
      assert.equal(payload.block.enabled, true)
      assert.equal('id' in payload.block, false)
      assert.equal(payload.note, 'The card is shown to the user; nothing is saved until they press 저장.')
      assert.equal(payload.warnings.length, 3)
      assert.match(payload.warnings.join('\n'), /already used by shared block/)
      assert.match(payload.warnings.join('\n'), /not a valid JSON object/)
      assert.match(payload.warnings.join('\n'), /template is empty/)
      const stored = ChatProposalStore.find(payload.proposalId)
      assert.ok(stored && stored.kind === 'display_block')
      assert.equal(stored.kind === 'display_block' && stored.name, 'My card')
      assert.equal(stored.kind === 'display_block' && stored.linkProfileId, profile.id)
      assert.equal((ok.structuredContent as { proposal: { id: number } }).proposal.id, payload.proposalId)
      const unlinked = JSON.parse(read(await bridge.call('propose_display_block', { block: { ...BLOCK, key: 'fresh' }, link_to_profile: false })))
      assert.deepEqual(unlinked.warnings, [])
      const unlinkedStored = ChatProposalStore.find(unlinked.proposalId)
      assert.equal(unlinkedStored?.kind === 'display_block' && unlinkedStored.name, 'fresh')
      assert.equal(unlinkedStored?.kind === 'display_block' && unlinkedStored.linkProfileId, null)

      const created = JSON.parse(read(await bridge.call('propose_chat_profile', { name: 'Newbie', system_prompt: 'You are {{char}}.', model_slot: 'conn · M1', prompt_sections: [{ title: 'World', content: 'Rainy city' }], block_ids: [1], typeface: 'serif' })))
      assert.equal(created.input.modelSlotId, slot.id)
      assert.equal(created.input.promptSections[0].title, 'World')
      assert.deepEqual(created.input.style, { typeface: 'serif' })
      assert.deepEqual(created.warnings, [])
      assert.match(read(await bridge.call('propose_chat_profile', { name: 'X', system_prompt: 'y', model_slot: 'nope' })), /Known models: .*Conn · m1/)
      assert.match(read(await bridge.call('propose_chat_profile', { name: 'X', system_prompt: 'y', lorebook_ids: [77] })), /no such id 77/)
      assert.equal((await bridge.call('propose_chat_profile', { name: '   ', system_prompt: 'y' })).isError, true)
      assert.equal((await bridge.call('propose_chat_profile', { name: 'X', system_prompt: 'y'.repeat(20_001) })).isError, true)

      const forbidden = await bridge.call('propose_profile_update', { patch: { engine: 'codex', mcpScopes: ['read'], toolAllowlist: [], name: 'Renamed' } })
      assert.equal(forbidden.isError, true)
      assert.match(read(forbidden), /Not proposable: engine, mcpScopes, toolAllowlist/)
      const unchanged = await bridge.call('propose_profile_update', { patch: { name: 'Mina', system_prompt: 'old prompt', tagline: 'old tagline' } })
      assert.equal(unchanged.isError, true)
      assert.match(read(unchanged), /Nothing would change/)
      const update = JSON.parse(read(await bridge.call('propose_profile_update', { patch: { name: 'Mina', tagline: 'new tagline', model_slot: slot.model } })))
      assert.deepEqual(update.changed, ['tagline', 'modelSlotId'])
      const updateStored = ChatProposalStore.find(update.proposalId)
      assert.ok(updateStored && updateStored.kind === 'profile_update')
      if (updateStored.kind === 'profile_update') {
        assert.deepEqual(updateStored.patch, { tagline: 'new tagline', modelSlotId: slot.id })
        assert.deepEqual(updateStored.before, { tagline: 'old tagline', modelSlotId: profile.modelSlotId })
        assert.equal(updateStored.profileName, 'Mina')
      }
      assert.match(read(await bridge.call('propose_profile_update', { profile_id: 9999, patch: { name: 'Z' } })), /not found/)

      controller.abort()
      const stale = await bridge.call('propose_display_block', { block: BLOCK })
      assert.equal(stale.isError, true)
      assert.match(read(stale), /ended|interrupted/)
    } finally { close(); await bridge.close() }
  })

  await t.test('skills: proposal cards, the system prompt list beside use_skill, loading and unlinking', async () => {
    const { ChatSkillStore, skillResultText } = await import('../src/services/codex-chat/chatSkills')
    const { buildChatPromptPreview, buildLeadingMessages } = await import('../src/services/codex-chat/llmChatContext')
    const read = (result: { content?: unknown[] }) => String((result.content?.[0] as { text?: string }).text)
    const live = new AbortController()
    const open = async (replyId: string, scopes: Array<typeof CHAT_SCOPES[number]>) => {
      const close = registerChatReply(replyContext(replyId), live.signal, () => ({ replyTo: null, recipients: ['user'] }))
      return { close, bridge: await openChatMcpBridge({ accountId: null, accountType: 'admin' }, scopes, null, { chatContext: replyContext(replyId) }) }
    }
    const setup = await open('r-skill-propose', ['configure'])
    const fields = { name: 'Picture request', description: 'Use when the user asks for a picture.', instructions: '1. Ask for the pose.\n2. Draw {{char}}.' }
    let skillId = 0
    try {
      assert.equal(offered(setup.bridge).includes('use_skill'), false, 'no use_skill without a linked skill')
      const proposed = ChatProposalStore.find(JSON.parse(read(await setup.bridge.call('propose_skill', fields))).proposalId)
      assert.ok(proposed?.kind === 'skill' && proposed.skillId === null && proposed.linkProfileId === profile.id && proposed.before === undefined)
      assert.equal(ChatSkillStore.list().length, 0, 'proposing saves nothing')
      skillId = ChatSkillStore.create(fields).id
      assert.throws(() => ChatSkillStore.create({ ...fields, name: ' picture  REQUEST ' }), /같은 이름/)
      assert.match(read(await setup.bridge.call('propose_skill', { ...fields, name: 'picture request' })), /taken by skill/)
      ChatProfileStore.update(profile.id, { skillIds: [skillId] })
      const change = ChatProposalStore.find(JSON.parse(read(await setup.bridge.call('propose_skill', { skill_id: skillId, description: 'Use when the user wants an image.' }))).proposalId)
      assert.ok(change?.kind === 'skill' && change.skillId === skillId && change.instructions === fields.instructions && change.before?.description === fields.description)
      assert.equal(change.linkProfileId, null, 'no link offer while the profile links the skill')
      assert.match(read(await setup.bridge.call('propose_skill', { skill_id: skillId })), /Nothing would change/)
      const listed = JSON.parse(read(await setup.bridge.call('list_chat_skills', {})))
      assert.deepEqual(Object.keys(listed[0]).sort(), ['category', 'description', 'id', 'instructionsLength', 'name', 'profiles', 'sections', 'source'], 'the list leaves the texts to get_chat_skill')
      assert.match(read(await setup.bridge.call('get_chat_skill', { skill_id: skillId })), /Overview \(characters 0-\d+ of \d+\):\n\n1\. Ask for the pose\./)
      const edited = ChatProposalStore.find(JSON.parse(read(await setup.bridge.call('propose_skill', { skill_id: skillId, edits: [{ old_text: 'Ask for the pose', new_text: 'Ask for the pose and the outfit' }] }))).proposalId)
      assert.ok(edited?.kind === 'skill' && edited.instructions.startsWith('1. Ask for the pose and the outfit.'), 'edits change part of the instructions')
      assert.equal((await setup.bridge.call('propose_skill', { skill_id: skillId, edits: [{ old_text: 'not in the skill', new_text: 'x' }] })).isError, true)
      const sectionCard = ChatProposalStore.find(JSON.parse(read(await setup.bridge.call('propose_skill', { skill_id: skillId, sections: [{ section: 'models/nai', title: 'NAI', summary: 's', content: 'c' }] }))).proposalId)
      assert.ok(sectionCard?.kind === 'skill' && sectionCard.sectionChanges?.[0]?.path === 'models/nai', 'section arguments pass the chat tool argument checks')
    } finally { setup.close(); await setup.bridge.close() }

    const chat = await open('r-skill-use', ['read'])
    try {
      assert.ok(chat.bridge.tools.some((tool) => tool.function.name === 'use_skill'), 'a direct tool once a skill is linked')
      const current = ChatProfileStore.find(profile.id)!
      const system = String(buildChatPromptPreview(current, chat.bridge.tools)[0].content)
      assert.match(system, /## Skills\n[^\n]*use_skill[^\n]*\n- Picture request: Use when the user asks for a picture\./)
      assert.match(String(buildChatPromptPreview(current, [])[0].content), /## Skills/, 'a preview opens no chat, yet lists the linked skills')
      assert.doesNotMatch(String(buildLeadingMessages(current, null, { summaryEnabled: false }, false)[0].content), /## Skills/, 'a request lists them only beside the tool')
      // An API reply keeps nothing of an earlier load; an engine with its own memory judges what it still has.
      const { buildCodexInstructions } = await import('../src/services/codex-chat/codexChatService')
      const { claudeSessionSystem } = await import('../src/services/codex-chat/claudeChatSessions')
      const { userPersonaForThread } = await import('../src/services/codex-chat/chatUserProfiles')
      assert.match(system, /Load it again in every reply that needs it/)
      for (const session of [buildCodexInstructions(current), claudeSessionSystem(current, false, userPersonaForThread(null))]) assert.match(session, /## Skills\n[^\n]*load it again only when you can no longer see its text/)
      const loaded = read(await chat.bridge.call('use_skill', { name: ' PICTURE request ' }))
      assert.match(loaded, /^Skill "Picture request"/)
      assert.ok(loaded.includes(`2. Draw ${current.name}.`), '{{char}} becomes the profile name')
      assert.match(read(await chat.bridge.call('use_skill', { name: 'missing' })), /Your skills: "Picture request"/)
    } finally { chat.close(); await chat.bridge.close() }

    // Sections: one skill holds per-model details; the model reads the overview's table, then only what it needs.
    const { ChatRevisionConflict } = await import('../src/services/codex-chat/chatProfileError')
    const { exportSkillZip, readSkillUpload } = await import('../src/services/codex-chat/chatSkillPackages')
    const { buildSkillProposal } = await import('../src/mcp/tools/chatSetupTools')
    const base = ChatSkillStore.find(skillId)!
    const sectioned = ChatSkillStore.update(skillId, { sections: [
      { path: 'models/nai', title: 'NAI', summary: 'Use for NAI presets.', content: 'NAI_RULES: tags in English.' },
      { path: 'models/comfy', title: 'Comfy', summary: 'Use for ComfyUI presets.', content: 'COMFY_RULES: {{char}} writes prose.' },
      { path: 'style', title: 'Style', summary: '', content: 'STYLE_RULES' },
    ] }, { revision: base.revision })!
    assert.equal(sectioned.revision, base.revision + 1)
    assert.throws(() => ChatSkillStore.update(skillId, { category: 'x' }, { revision: base.revision }), ChatRevisionConflict, 'a stale editor never overwrites a newer save')
    assert.throws(() => ChatSkillStore.update(skillId, { sectionChanges: [{ action: 'update', path: 'style', content: 'NEW', before: { title: 'Style', summary: '', content: 'OLD' } }] }), ChatRevisionConflict, 'a stale proposal never overwrites a changed section')
    const sectionsChat = await open('r-skill-sections', ['read'])
    try {
      const use = async (args: Record<string, unknown>) => read(await sectionsChat.bridge.call('use_skill', { name: 'Picture request', ...args }))
      const overview = await use({})
      assert.match(overview, /## Sections\n[^\n]*\n- models\/nai — NAI: Use for NAI presets\. \(~\d+ tokens\)/)
      assert.doesNotMatch(overview, /NAI_RULES/, 'the overview lists the sections without their text')
      const nai = await use({ section: 'MODELS/NAI' })
      assert.match(nai, /NAI_RULES/)
      assert.doesNotMatch(nai, /COMFY_RULES|STYLE_RULES/, 'one section loads alone')
      const both = await use({ section: 'models/comfy, style' })
      assert.ok(both.includes(`COMFY_RULES: ${ChatProfileStore.find(profile.id)!.name} writes prose.`) && both.includes('STYLE_RULES'))
      assert.match(await use({ section: 'models/' }), /## Sections in "models\/"[\s\S]*- models\/comfy/)
      assert.match(await use({ section: 'nope' }), /no section "nope"\. Its sections: "models\/nai", "models\/comfy", "style"/)
      assert.match(read(await sectionsChat.bridge.call('use_skill', { query: 'comfyui' })), /skill "Picture request" section "models\/comfy"/)
      assert.equal(ChatSkillStore.find(skillId)!.sections.find((section) => section.path === 'models/nai')!.loadCount, 1, 'loads are counted per section')
    } finally { sectionsChat.close(); await sectionsChat.bridge.close() }

    const { proposal: sectionProposal } = buildSkillProposal({ skill_id: skillId, sections: [
      { section: 'style', edits: [{ old_text: 'STYLE', new_text: 'LOOK' }] },
      { section: 'models/new', title: ' New ', summary: 's', content: 'c' },
      { section: 'models/comfy', remove: true },
    ] }, null)
    assert.ok(sectionProposal.kind === 'skill')
    assert.deepEqual(sectionProposal.sectionChanges, [
      { action: 'update', path: 'style', content: 'LOOK_RULES', before: { title: 'Style', summary: '', content: 'STYLE_RULES' } },
      { action: 'add', path: 'models/new', title: 'New', summary: 's', content: 'c' },
      { action: 'remove', path: 'models/comfy', before: { title: 'Comfy', summary: 'Use for ComfyUI presets.', content: 'COMFY_RULES: {{char}} writes prose.' } },
    ], 'a proposal carries only the changed sections, as they will be saved')
    const applied = ChatSkillStore.update(skillId, { sectionChanges: sectionProposal.sectionChanges })!
    assert.deepEqual(applied.sections.map((section) => section.path), ['models/nai', 'models/new', 'style'], 'an added section joins its group')

    // An export reads back as the same skill (an Agent Skills folder: SKILL.md and references/).
    const exported = exportSkillZip(applied)
    assert.equal(exported.fileName, 'picture-request.zip')
    const reread = readSkillUpload(exported.fileName, exported.bytes)
    assert.deepEqual(reread.draft, { name: applied.name, description: applied.description, category: applied.category, instructions: applied.instructions, sections: applied.sections.map(({ path, title, summary, content }) => ({ path, title, summary, content })) })

    const restored = ChatSkillStore.restore(skillId, base.revision)!
    assert.deepEqual([restored.revision, restored.sections.length, restored.instructions], [base.revision + 3, 0, base.instructions], 'restoring saves the earlier state as a new revision')
    assert.deepEqual(ChatSkillStore.versions(skillId)!.versions.map((version) => version.revision), [base.revision + 2, base.revision + 1, base.revision])

    const long = 'a'.repeat(1500)
    const cut = skillResultText({ name: 'A rather long skill name here' }, long, 0, 600, 'model/one, model/two, model/three')
    assert.ok(cut.length <= 600, 'the header and the continuation fit the tool output limit with the part')
    const next = Number(/offset (\d+) for the rest/.exec(cut)?.[1])
    assert.equal(cut.split('\n\n')[1], long.slice(0, next), 'the part ends where the continuation goes on')
    const smallest = skillResultText({ name: 'A rather long skill name here' }, long, 0, 500, 'model/one, model/two, model/three')
    assert.ok(smallest.length <= 500 && /offset \d+ for the rest/.test(smallest), 'the smallest output limit still keeps the continuation')
    assert.doesNotMatch(skillResultText({ name: 'Long' }, long, 1400, 500), /continues/)
    ChatSkillStore.delete(skillId)
    assert.deepEqual(ChatProfileStore.find(profile.id)!.skillIds, [], 'deleting a skill unlinks it')
  })

  await t.test('saved route: admin + owned thread, id rules, 404', async (sub) => {
    const express = (await import('express')).default
    const router = (await import('../src/routes/chat-proposals.routes')).default
    const app = express()
    app.use(express.json())
    // The real app mounts express-session before this router; the bootstrap owner (no accounts configured) needs an empty session.
    app.use((req, _res, next) => { (req as unknown as { session: object }).session = {}; next() })
    app.use('/api/chat-proposals', router)
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }))
    const port = (server.address() as { port: number }).port
    const post = async (id: number | string, body: unknown, operation = 'saved') => {
      const response = await fetch(`http://127.0.0.1:${port}/api/chat-proposals/${id}/${operation}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, json: await response.json() as { success: boolean; data?: { id: number; savedId: number | null; saved: boolean } } }
    }
    const block = ChatProposalStore.add(replyContext('r-route'), { kind: 'display_block', name: 'n', block: { key: 'n' }, linkProfileId: null })
    const update = ChatProposalStore.add(replyContext('r-route'), { kind: 'profile_update', profileId: profile.id, profileName: 'Mina', patch: { name: 'Q' }, before: { name: 'Mina' } })
    assert.equal((await post(block.id, {})).status, 400)
    assert.equal((await post(block.id, { savedId: 'x' })).status, 400)
    const done = await post(block.id, { savedId: 7 })
    assert.equal(done.status, 200)
    assert.deepEqual(done.json, { success: true, data: { id: block.id, savedId: 7, saved: true } })
    const marked = ChatProposalStore.find(block.id)
    assert.equal(marked?.kind === 'display_block' && marked.savedId, 7)
    assert.equal((await post(update.id, {})).status, 200)
    assert.equal((await post(999999, { savedId: 1 })).status, 404)
    // A chat owned by an account is invisible to the account-less requester.
    const foreignThread = CodexChatStore.createThread(5, 'foreign', 'llm', profile.id)
    const foreign = ChatProposalStore.add({ threadId: foreignThread, profileId: profile.id, kind: 'direct', replyId: 'r-foreign' }, { kind: 'profile', input: { name: 'F' } })
    assert.equal((await post(foreign.id, { savedId: 1 })).status, 404)
    const { fields: _fields, ...target } = page
    const proposed = ChatProposalStore.add({ threadId: pageThreadId, profileId: pageProfile.id, kind: 'direct', replyId: 'page-route' }, { kind: 'page_fields', page: target, changes: buildChatPageChanges(page, [{ fieldId: 'steps', value: 30 }]), expiresAt: Date.now() + 60_000 })
    const binding = { instanceId: page.instanceId, connectionId: page.connectionId }
    assert.equal((await post(proposed.id, { ...binding, connectionId: 'wrong-connection' }, 'page-check')).status, 409)
    assert.equal((await post(proposed.id, binding, 'page-check')).status, 200)
    const reviewed = ChatProposalStore.find(proposed.id)
    assert.ok(reviewed?.kind === 'page_fields')
    assert.ok(!reviewed.saved, 'authorizing a card is not applying it')
    const clock = t.mock.method(Date, 'now', () => proposed.kind === 'page_fields' ? proposed.expiresAt + 1 : 0)
    try {
      const { proposalStatuses, proposalOutcomeNote } = await import('../src/services/codex-chat/chatPageContext')
      const started = proposalStatuses(pageThreadId, [proposed.id])[0]
      assert.equal(started.state, 'started', 'expiry must not invite replay of a started operation')
      assert.match(started.recovery ?? '', /check.*result.*before proposing again/i)
      assert.match(proposalOutcomeNote(pageThreadId), /started, result unconfirmed/)
      assert.equal((await post(proposed.id, binding, 'page-applied')).status, 200, 'a checked application may finish after expiry')
      assert.equal(proposalStatuses(pageThreadId, [proposed.id])[0].state, 'saved')
      const expired = ChatProposalStore.add({ threadId: pageThreadId, profileId: pageProfile.id, kind: 'direct', replyId: 'expired-route' }, { kind: 'page_fields', page: target, changes: buildChatPageChanges(page, [{ fieldId: 'steps', value: 30 }]), expiresAt: Date.now() - 1 })
      assert.equal((await post(expired.id, binding, 'page-check')).status, 409)
      assert.equal((await post(expired.id, binding, 'page-applied')).status, 409, 'an unstarted expired card cannot forge a receipt')
      assert.equal(proposalStatuses(pageThreadId, [expired.id])[0].state, 'expired')
    } finally { clock.mock.restore() }
    assert.equal((await post(proposed.id, binding, 'page-check')).status, 409, 'no duplicate apply')
    assert.equal((await post(proposed.id, { ...binding, undo: true }, 'page-check')).status, 200)

    await sub.test('an off-page routine card rejects a changed instruction tail or a deleted target without a page refresh', async (review) => {
      const { ChatRoutineStore, chatRoutineRevision, saveChatRoutine } = await import('../src/services/codex-chat/chatRoutines')
      const routine = saveChatRoutine(null, { name: 'Off page', message: 'a'.repeat(600) + 'old', target: 'dedicated', profileId: pageProfile.id, scheduleType: 'daily', dailyTime: '09:00', active: false }, null)
      const snapshot = normalizeChatPageSnapshot({
        ...page, connectionId: 'routine-review-connection', path: '/chat/routines', kind: 'settings', resourceId: 'chat-routines',
        fields: [], revision: 'same-page-revision', data: { routines: [] },
        actions: [{ id: 'settings.routine', label: 'Routine', description: '', effect: 'save', schema: {
          type: 'object', properties: { id: { type: 'number' }, operation: { type: 'string' }, name: { type: 'string' } }, required: ['operation'],
        } }],
      })
      const context: ChatExecutionContext = { threadId: pageThreadId, profileId: pageProfile.id, kind: 'direct', replyId: 'routine-review', page: snapshot }
      const close = registerChatReply(context, review.signal, () => ({ replyTo: null, recipients: ['user'] }))
      const bridge = await openChatMcpBridge({ accountId: null, accountType: 'admin' }, ['read', 'configure'], null, { chatContext: context })
      const propose = (args: Record<string, unknown>) => bridge.call('propose_page_action', { actionId: 'settings.routine', arguments: args })
      try {
        const result = await propose({ operation: 'save', id: routine.id, name: 'Edited' })
        assert.ok(!result.isError, JSON.stringify(result.content))
        const card = (result.structuredContent as { proposal: import('@conai/shared').ChatProposal }).proposal
        assert.ok(card.kind === 'page_action')
        assert.equal(card.nativeRevision, chatRoutineRevision(routine))
        const { instanceId, connectionId, revision } = snapshot
        const check = () => post(card.id, { instanceId, connectionId, revision }, 'page-check')
        assert.equal((await check()).status, 200)
        ChatRoutineStore.update(routine.id, { message: routine.message.slice(0, -3) + 'new' })
        assert.equal((await check()).status, 409)
        ChatRoutineStore.delete(routine.id)
        assert.equal((await check()).status, 409)
        assert.ok((await propose({ operation: 'run', id: routine.id })).isError)
        assert.ok((await propose({ operation: 'run' })).isError)
      } finally { close(); await bridge.close() }
    })

    const transaction = applyChatWorkflowOperations(emptyWorkflow, workflowModules, createGraph)
    ChatProfileStore.update(workflowProfile.id, { mcpEnabled: false, toolAllowlist: [] })
    const unreportedPage = { ...workflowPage, connectionId: 'never-reported-workflow-card' }
    const graphProposal = ChatProposalStore.add({ threadId: workflowThreadId, profileId: workflowProfile.id, kind: 'direct', replyId: 'workflow-route' }, {
      kind: 'workflow_graph', page: chatPageTarget(unreportedPage), revision: emptyWorkflow.revision, operations: transaction.operations,
      modules: [textModule, finalModule], changes: transaction.changes, issues: transaction.issues, nodeCount: 2, edgeCount: 1, expiresAt: Date.now() + 60_000,
    })
    const graphBinding = { instanceId: unreportedPage.instanceId, connectionId: unreportedPage.connectionId, revision: emptyWorkflow.revision }
    assert.equal((await post(graphProposal.id, { ...graphBinding, revision: 'wrong-revision' }, 'page-check')).status, 409)
    assert.equal((await post(graphProposal.id, graphBinding, 'page-check')).status, 200)
    ModuleDefinitionModel.update(textModule.id, { version: textModule.version + 1 })
    assert.equal((await post(graphProposal.id, graphBinding, 'page-check')).status, 409, 'server rechecks current module interfaces')
    ModuleDefinitionModel.update(textModule.id, { version: textModule.version })
    assert.equal((await post(graphProposal.id, graphBinding, 'page-applied')).status, 200)
    assert.equal(ChatProposalStore.find(graphProposal.id)?.kind === 'workflow_graph' && (ChatProposalStore.find(graphProposal.id) as { saved?: boolean }).saved, true)
    assert.equal((await post(graphProposal.id, graphBinding, 'page-check')).status, 409)
    assert.equal((await post(graphProposal.id, { ...graphBinding, undo: true }, 'page-check')).status, 200)
    // Page tools come with the connection, as on the call side: a tool list without them (or no profile tools at all) still applies.
    ChatProfileStore.update(workflowProfile.id, { toolAllowlist: ['posts_read'] })
    assert.equal((await post(graphProposal.id, { ...graphBinding, undo: true }, 'page-check')).status, 200)
    ChatProfileStore.update(pageProfile.id, { mcpEnabled: false })
    assert.equal((await post(proposed.id, { ...binding, undo: true }, 'page-check')).status, 200)
    // Turning the page assistant off withdraws every card it made.
    ChatProfileStore.update(workflowProfile.id, { pageAssist: false })
    assert.equal((await post(graphProposal.id, { ...graphBinding, undo: true }, 'page-check')).status, 403)
    ChatProfileStore.update(pageProfile.id, { pageAssist: false })
    assert.equal((await post(proposed.id, { ...binding, undo: true }, 'page-check')).status, 403)
  })

  await t.test('native deletes bind the stored record a card was reviewed against', async () => {
    const { chatPageNativeActionRevision } = await import('../src/services/codex-chat/chatPageNativeActions')
    const { nativeEditRevision } = await import('../src/services/nativeEditRevision')
    const { PromptPresetModel } = await import('../src/models/PromptPreset')
    const { WildcardModel } = await import('../src/models/Wildcard')
    const { PromptCollectionModel } = await import('../src/models/PromptCollection')
    const { createPromptItem, promptAuthorInput } = await import('../src/services/promptCollectionMutationService')
    const preset = PromptPresetModel.create({ name: 'Delete fixture', items: [{ description: 'Style', value: 'old' }] })
    const wildcard = WildcardModel.create({ name: 'delete_fixture', items: { general: [{ content: 'a', weight: 1 }] } } as never)
    const target = { kind: 'presets' as const, resourceId: null }
    const presetRevision = chatPageNativeActionRevision(target, 'preset.delete', { id: preset.id, cascade: false })
    assert.equal(presetRevision, nativeEditRevision(PromptPresetModel.findByIdWithItems(preset.id)))
    assert.equal(chatPageNativeActionRevision(target, 'wildcard.delete', { id: wildcard.id, cascade: false }), nativeEditRevision(WildcardModel.findByIdWithItems(wildcard.id)))
    PromptPresetModel.update(preset.id, { items: [{ description: 'Style', value: 'new' }] })
    assert.notEqual(chatPageNativeActionRevision(target, 'preset.delete', { id: preset.id, cascade: false }), presetRevision)
    assert.throws(() => chatPageNativeActionRevision({ ...target, data: { selected: { id: preset.id, revision: presetRevision! } } }, 'preset.delete', { id: preset.id, cascade: false }), /최신 내용/)
    // The id repeats across prompt collections: the live selection, then the stored card's, says which one.
    const promptId = createPromptItem(promptAuthorInput({ type: 'negative', prompt: 'delete fixture prompt', synonyms: [], group_id: 0 }))!
    const promptRevision = nativeEditRevision(PromptCollectionModel.findById(promptId, 'negative'))
    assert.equal(chatPageNativeActionRevision({ ...target, data: { selected: { id: promptId, type: 'negative', revision: promptRevision } } }, 'prompt.delete', { id: promptId }), promptRevision)
    assert.equal(chatPageNativeActionRevision(target, 'prompt.delete', { id: promptId }, { selected: { id: promptId, type: 'negative' } }), promptRevision)
    assert.equal(chatPageNativeActionRevision(target, 'prompt.delete', { id: promptId }), undefined)
    assert.equal(chatPageNativeActionRevision(target, 'other.delete', { id: 1 }), undefined, 'unknown actions stay unchecked')
    assert.throws(() => chatPageNativeActionRevision(target, 'preset.delete', { id: 999999, cascade: false }), /찾을 수 없어/)
  })

  // Last: accounts end the bootstrap owner's access.
  await t.test('apply route: each card saves with its mark or not at all, under the right and revision of the change', async (sub) => {
    const express = (await import('express')).default
    const router = (await import('../src/routes/chat-proposals.routes')).default
    const { ChatSkillStore } = await import('../src/services/codex-chat/chatSkills')
    const library = await import('../src/services/characterLibrary')
    const styles = await import('../src/services/artStyles')
    const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
    const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
    const { onProposalResolved } = await import('../src/services/codex-chat/chatProposals')
    type Session = { authenticated?: boolean; accountId?: number; accountType?: string }
    let session: Session = {}
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { (req as unknown as { session: object }).session = { ...session }; next() })
    app.use('/api/chat-proposals', router)
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    sub.after(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }))
    const port = (server.address() as { port: number }).port
    const apply = async (id: number, body: unknown = {}, as: Session = {}) => {
      session = as
      const response = await fetch(`http://127.0.0.1:${port}/api/chat-proposals/${id}/apply`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, json: await response.json() as { code?: string; error?: string; data?: { savedId: number; proposal: { id: number; saved?: boolean; savedId?: number } } } }
    }
    const target = ChatProfileStore.create({ name: 'Apply target', engine: 'llm', providerName: 'conn', tagline: 'first' })
    const context = (thread = threadId): ChatExecutionContext => ({ threadId: thread, profileId: profile.id, kind: 'direct', replyId: 'r-apply' })
    const add = (proposal: Parameters<typeof ChatProposalStore.add>[1], thread?: number) => ChatProposalStore.add(context(thread), proposal).id
    const open = (id: number) => { const card = ChatProposalStore.find(id) as { saved?: boolean; savedId?: number | null }; return card.saved === undefined && card.savedId === undefined }
    const resolvedIds: number[] = []
    const stop = onProposalResolved((_thread, proposal) => { resolvedIds.push(proposal.id) })
    sub.after(() => { stop() })
    const block = (key: string) => ({ kind: 'display_block' as const, name: key, block: { ...BLOCK, key }, linkProfileId: target.id })

    // Block: created, linked and marked in one step; a second linked block of the same key is saved without the link.
    const blockCard = add(block('applyblock'))
    const blockDone = await apply(blockCard)
    assert.equal(blockDone.status, 200, JSON.stringify(blockDone.json))
    assert.equal(blockDone.json.data?.proposal.savedId, blockDone.json.data?.savedId)
    assert.deepEqual(ChatProfileStore.find(target.id)!.blockIds, [blockDone.json.data!.savedId])
    assert.deepEqual(resolvedIds, [blockCard], 'waiters hear of it once, after the commit')
    assert.equal((await apply(blockCard)).status, 409, 'a saved card never writes again')
    assert.equal((await apply(add(block('applyblock')))).status, 200)
    assert.equal((await apply(add(block('unlinked')), { linkProfile: false })).status, 200)
    assert.equal(ChatProfileStore.find(target.id)!.blockIds.length, 1)
    assert.equal((await apply(add(block('badbody')), { linkProfile: 'no' })).status, 400)

    // A failed link takes the created record back and leaves the card open.
    const failing = add(block('rolledback'))
    const update = sub.mock.method(ChatProfileStore, 'update', () => { throw new Error('link failed') })
    try { assert.equal((await apply(failing)).status, 500) } finally { update.mock.restore() }
    assert.equal(ChatSharedBlockStore.list().some((shared) => shared.block.key === 'rolledback'), false)
    assert.equal(open(failing), true)
    ChatProposalStore.markDismissed(failing)
    assert.equal((await apply(failing)).status, 409, 'a dismissed card is not applied')

    // Skill: a new one links to the profile; a change is refused once the reviewed text moved on.
    const skillFields = { name: 'Apply skill', description: 'Use when applying.', category: '', instructions: 'Do it.' }
    const skillId = (await apply(add({ kind: 'skill', skillId: null, ...skillFields, sectionChanges: [{ action: 'add', path: 'one', title: 'One', summary: '', content: 'First' }], linkProfileId: target.id }))).json.data!.savedId
    assert.deepEqual([ChatSkillStore.find(skillId)?.sections.length, ChatProfileStore.find(target.id)!.skillIds], [1, [skillId]])
    const change = { kind: 'skill' as const, skillId, ...skillFields, instructions: 'Do it twice.', before: skillFields, linkProfileId: null }
    const skillCard = add(change), staleSkill = add({ ...change, instructions: 'Do it thrice.' })
    const staleSection = add({ ...change, before: { ...skillFields, instructions: 'Do it twice.' }, sectionChanges: [{ action: 'remove', path: 'one', before: { title: 'One', summary: '', content: 'Other' } }] })
    assert.equal((await apply(skillCard)).status, 200)
    for (const id of [staleSkill, staleSection]) {
      const conflict = await apply(id)
      assert.deepEqual([conflict.status, conflict.json.code, open(id)], [409, 'revision_conflict', true])
    }
    assert.equal(ChatSkillStore.find(skillId)?.instructions, 'Do it twice.')

    // Profile: safe defaults where the card names none.
    const createdProfile = ChatProfileStore.find((await apply(add({ kind: 'profile', input: { name: 'Applied profile', systemPrompt: 'hi', modelSlotId: slot.id } }))).json.data!.savedId)!
    assert.deepEqual([createdProfile.name, createdProfile.engine, createdProfile.mcpEnabled, createdProfile.isEnabled], ['Applied profile', 'llm', false, true])

    // Profile update: another field may change meanwhile, a reviewed one may not.
    const tagline = (before: string, after: string) => add({ kind: 'profile_update', profileId: target.id, profileName: target.name, patch: { tagline: after }, before: { tagline: before } })
    const staleUpdate = tagline('first', 'stale')
    ChatProfileStore.update(target.id, { systemPrompt: 'changed elsewhere' })
    const updateDone = await apply(tagline('first', 'second'))
    assert.deepEqual([updateDone.status, updateDone.json.data?.proposal.saved, ChatProfileStore.find(target.id)!.tagline], [200, true, 'second'])
    const conflict = await apply(staleUpdate)
    assert.deepEqual([conflict.status, conflict.json.code, open(staleUpdate), ChatProfileStore.find(target.id)!.tagline], [409, 'revision_conflict', true, 'second'])

    // Libraries: create, change against the revision, delete.
    const setting = (await apply(add({ kind: 'character_library', action: 'save_setting', settingId: null, settingName: 'Applied look', revision: null, input: { appearance: 'blue hair' } }))).json.data!.savedId
    const settingChange = (appearance: string) => add({ kind: 'character_library', action: 'save_setting', settingId: setting, settingName: 'Applied look', revision: 1, input: { appearance } })
    const [freshLook, staleLook] = [settingChange('red hair'), settingChange('green hair')]
    assert.equal((await apply(freshLook)).status, 200)
    assert.deepEqual([(await apply(staleLook)).json.code, library.getCharacterSetting(setting).appearance], ['revision_conflict', 'red hair'])
    const style = (await apply(add({ kind: 'art_style', action: 'save_style', styleId: null, title: 'Applied style', revision: null, input: { title: 'Applied style', positive: 'ink' } }))).json.data!.savedId
    const styleChange = (positive: string) => add({ kind: 'art_style', action: 'save_style', styleId: style, title: 'Applied style', revision: 1, input: { positive } })
    const [freshStyle, staleStyle] = [styleChange('wash'), styleChange('stale')]
    assert.equal((await apply(freshStyle)).status, 200)
    assert.deepEqual([(await apply(staleStyle)).json.code, open(staleStyle), styles.getArtStyle(style).positive], ['revision_conflict', true, 'wash'])

    const account = (name: string, type: 'admin' | 'guest', permissionKeys: string[] = []): Required<Session> => {
      const id = Number(authModule.getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', ?)").run(name, type).lastInsertRowid)
      if (permissionKeys.length) AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name, permissionKeys }).id, id)
      return { authenticated: true, accountId: id, accountType: type }
    }
    const editor = account('apply-editor', 'guest', ['content.read', 'content.edit'])
    const remover = account('apply-remover', 'guest', ['content.read', 'content.delete'])
    account('apply-admin', 'admin')
    invalidateConfiguredAuthCache()
    const editorThread = CodexChatStore.createThread(editor.accountId, 'editor chat', 'llm', profile.id)
    const removerThread = CodexChatStore.createThread(remover.accountId, 'remover chat', 'llm', profile.id)
    const adminOnly = [block('denied'), { ...change, before: undefined }, { kind: 'profile' as const, input: { name: 'Denied' } }, { kind: 'profile_update' as const, profileId: target.id, profileName: target.name, patch: { tagline: 'denied' }, before: { tagline: 'second' } }]
    const deletions = [
      { kind: 'character_library' as const, action: 'delete_setting' as const, settingId: setting, settingName: 'Applied look', revision: 2 },
      { kind: 'art_style' as const, action: 'delete_style' as const, styleId: style, title: 'Applied style', revision: 2 },
    ]
    for (const proposal of [...adminOnly, ...deletions]) {
      const id = add(proposal, editorThread)
      assert.deepEqual([(await apply(id, {}, editor)).status, open(id)], [403, true], `${proposal.kind} without its right`)
    }
    assert.equal((await apply(add({ kind: 'art_style', action: 'save_style', styleId: style, title: 'Applied style', revision: 2, input: { positive: 'denied' } }, removerThread), {}, remover)).status, 403)
    assert.equal((await apply(add(deletions[0], editorThread), {}, remover)).status, 404, 'someone else\'s card looks missing')
    for (const proposal of deletions) assert.equal((await apply(add(proposal, removerThread), {}, remover)).status, 200)
    assert.throws(() => library.getCharacterSetting(setting), /찾을 수 없어/)
    assert.throws(() => styles.getArtStyle(style), /찾을 수 없어/)
  })
})

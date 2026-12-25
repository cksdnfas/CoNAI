import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/**
 * A chat sees the app tools as a table of contents: open_tools reads a category's schemas, run_tool calls one with the
 * same permission checks and validation as a direct call, and the LLM bridge routes a catalogued name called directly.
 */
test('chat tool catalog: contents, open, run, validation and routing', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-chat-tool-catalog-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  process.env.FRONTEND_DIST_PATH = path.join(root, 'no-frontend')
  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  t.after(async () => {
    authModule.getAuthDb().close()
    user.closeUserSettingsDb()
    main.closeDatabase()
    ;(await import('../src/database/audioDb')).closeAudioDb()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    assert.ok(path.basename(root).startsWith('conai-chat-tool-catalog-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const { createMcpServer } = await import('../src/mcp/server')
  const { CATALOG_OPEN_TOOL, CATALOG_RUN_TOOL, catalogToolNames, unwrapCatalogCall } = await import('../src/mcp/toolCatalog')
  const { CHAT_SCOPES, updateChatSettings } = await import('../src/services/codex-chat/chatSettings')
  updateChatSettings({ enabled: true })
  const { ExternalApiProvider } = await import('../src/models/ExternalApiProvider')
  const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
  const { CodexChatStore } = await import('../src/services/codex-chat/codexChatStore')
  const { registerChatReply } = await import('../src/services/codex-chat/chatReplyRegistry')
  const { openChatMcpBridge } = await import('../src/services/codex-chat/chatMcpBridge')
  const { Client } = await import('@modelcontextprotocol/client')
  const { InMemoryTransport } = await import('@modelcontextprotocol/client')

  ExternalApiProvider.create({ provider_name: 'conn', display_name: 'Conn', provider_type: 'llm_openai_compatible', base_url: 'http://unused.invalid', is_enabled: true, additional_config: { default_model: 'm' } })
  const profile = ChatProfileStore.create({ name: 'Catalog', engine: 'llm', providerName: 'conn', visionEnabled: true, mcpEnabled: true, mcpScopes: [...CHAT_SCOPES] })
  const threadId = CodexChatStore.createThread(null, 'catalog chat', 'llm', profile.id)
  const admin = { accountId: null, accountType: 'admin' as const }
  const chatContext = { threadId, profileId: profile.id, kind: 'direct' as const, replyId: 'catalog-reply' }
  const controller = new AbortController()
  const unregister = registerChatReply(chatContext, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
  t.after(() => unregister())

  const text = (result: unknown) => ((result as { content?: Array<{ text?: string }> }).content ?? []).map((part) => part.text ?? '').join('\n')

  await t.test('a connected page lends its own domain tools; page tools follow navigation without escaping public or preset restrictions', async () => {
    const { rememberChatPage } = await import('../src/services/codex-chat/chatPageBridge')
    const { isContextToolAllowed } = await import('../src/mcp/toolAccess')
    const { normalizeChatPageSnapshot } = await import('@conai/shared')
    const pageProfile = ChatProfileStore.create({ name: 'Page-only', engine: 'llm', providerName: 'conn', mcpEnabled: false, pageAssist: true })
    const pageThread = CodexChatStore.createThread(null, 'page-only', 'llm', pageProfile.id)
    const page = normalizeChatPageSnapshot({ instanceId: 'catalog-library', connectionId: 'catalog-navigation', kind: 'library', path: '/', title: 'Library', resourceId: null, fields: [] })
    const execution = { threadId: pageThread, profileId: pageProfile.id, kind: 'direct' as const, replyId: 'navigation', page }
    const release = registerChatReply(execution, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge(admin, [], [], { chatContext: execution })
    try {
      const offered = (name: string) => bridge.tools.some(tool => tool.function.name === name) || bridge.catalogTools.has(name)
      assert.ok(offered('search_images'), 'the library page lends its tools to a profile without them')
      assert.ok(!offered('list_files'), 'and no other screen\'s')
      assert.ok(bridge.catalogTools.has('get_chat_settings'), 'a page assistant keeps even a small tool set behind the catalog, settings discovery included')
      assert.equal((await bridge.call('list_files', {})).isError, true, 'calling it directly is refused too')
      const files = normalizeChatPageSnapshot({ ...page, instanceId: 'catalog-files', kind: 'files', path: '/files' })
      rememberChatPage(admin, files)
      assert.notEqual((await bridge.call('list_files', {})).isError, true, 'the files page opens the file tools')
      assert.equal((await bridge.call('search_images', {})).isError, true, 'leaving the library closes its tools')
      assert.equal((await bridge.call('search_danbooru', { query: 'cat' })).isError, true)
      rememberChatPage(admin, normalizeChatPageSnapshot({ ...page, instanceId: 'catalog-prompts', kind: 'prompt_search', path: '/prompts' }))
      assert.notEqual((await bridge.call('search_danbooru', { query: 'cat' })).isError, true)
      const editor = normalizeChatPageSnapshot({ ...page, instanceId: 'catalog-editor', kind: 'workflow', path: '/generation', resourceId: 'workflow:draft:catalog', workflow: { revision: 'catalog-graph', name: 'Draft', description: '', nodes: [], edges: [] } })
      rememberChatPage(admin, editor)
      assert.notEqual((await bridge.call('list_workflow_modules', {})).isError, true, 'an initially ordinary page can enter the node editor')
      assert.ok(bridge.tools.some(tool => tool.function.name === 'get_workflow_editor'))
      const codexProfile = ChatProfileStore.create({ name: 'Codex page-only', engine: 'codex', mcpEnabled: false, pageAssist: true })
      const codexThread = CodexChatStore.createThread(null, 'codex-page', 'codex', codexProfile.id)
      const codexContext = { ...execution, threadId: codexThread, profileId: codexProfile.id, replyId: 'codex-navigation' }
      const releaseCodex = registerChatReply(codexContext, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
      const server = createMcpServer({ source: 'codex-chat', requester: admin, scopes: [], toolAllowlist: [], chatContext: codexContext })
      const client = new Client({ name: 'codex-navigation', version: '1' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      try {
        assert.ok((await client.listTools()).tools.some(tool => tool.name === CATALOG_OPEN_TOOL))
        const opened = await client.callTool({ name: CATALOG_OPEN_TOOL, arguments: { tools: ['list_workflow_modules'] } })
        assert.notEqual(opened.isError, true, text(opened))
        assert.notEqual(JSON.parse(text(opened)).tools[0].direct, true, 'new schemas use the live catalog, not Codex cached direct names')
        const result = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'list_workflow_modules', arguments: {} } })
        assert.notEqual(result.isError, true, text(result))
      } finally { await client.close(); await server.close(); releaseCodex() }
      ChatProfileStore.update(pageProfile.id, { pageAssist: false })
      assert.equal((await bridge.call('list_workflow_modules', {})).isError, true, 'live pageAssist revocation removes the page tools')
      const context = { requester: admin, source: 'llm-chat' as const, scopes: [] as never[], chatContext: { ...execution, page: { ...page, kind: 'codex' as const, path: '/generation', connectionId: 'preset-guard' } }, generationPresetIds: [1] }
      assert.equal(isContextToolAllowed(context, 'submit_generation_job', false), false)
      context.chatContext.page.path = '/public/workflows/example'
      assert.equal(isContextToolAllowed(context, 'get_generation_job', false), false)
    } finally { await bridge.close(); release() }
  })

  await t.test('pi는 실행 중 편집기로 이동하면 새 도구를 카탈로그로 열고 실행한다', async () => {
    const { rememberChatPage } = await import('../src/services/codex-chat/chatPageBridge')
    const { recoverPiToolCalls } = await import('../src/services/codex-chat/piChatCompletion')
    const { normalizeChatPageSnapshot } = await import('@conai/shared')
    const pi = ChatProfileStore.create({ name: 'Pi', engine: 'llm', llmRuntime: 'pi', providerName: 'conn', mcpEnabled: false, pageAssist: true })
    const page = normalizeChatPageSnapshot({ instanceId: 'pi-library', connectionId: 'pi-navigation', kind: 'library', path: '/', title: 'Library', resourceId: null, fields: [] })
    const chat = { threadId: CodexChatStore.createThread(null, 'pi', 'llm', pi.id), profileId: pi.id, kind: 'direct' as const, replyId: 'pi-navigation', page }
    const release = registerChatReply(chat, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge(admin, [], [], { chatContext: chat })
    try {
      const tools = ['get_workflow_editor', 'list_workflow_modules', 'workflow_edit']
      bridge.freezeDirectTools()
      const available = { tools: [...bridge.tools], catalogued: bridge.catalogTools }
      assert.ok(bridge.tools.every(tool => !tools.includes(tool.function.name)))
      rememberChatPage(admin, normalizeChatPageSnapshot({ ...page, instanceId: 'pi-editor', kind: 'workflow', path: '/generation', resourceId: 'workflow:draft:pi', workflow: { revision: 'pi-graph', name: 'Draft', description: '', nodes: [], edges: [] } }))
      await bridge.refresh()
      const content = tools.map(name => ({ type: 'toolCall' as const, id: name, name, arguments: {} }))
      const recovered = recoverPiToolCalls({ role: 'assistant', stopReason: 'toolUse', content } as Parameters<typeof recoverPiToolCalls>[0], available, { text: '', marked: false })
      assert.deepEqual(recovered?.message.content, content.map(call => ({ ...call, name: CATALOG_RUN_TOOL, arguments: { tool: call.name, arguments: {} } })))
      const opened = JSON.parse(text(await bridge.call(CATALOG_OPEN_TOOL, { tools })))
      const result = await bridge.call(CATALOG_RUN_TOOL, { tool: 'list_workflow_modules' })
      assert.notEqual(result.isError, true, text(result))
      assert.deepEqual(opened.tools.map((tool: { name: string }) => tool.name).sort(), tools)
      assert.ok(opened.tools.every((tool: { direct?: boolean; input_schema?: unknown }) => !tool.direct && tool.input_schema))
      assert.deepEqual(bridge.tools, available.tools)
      rememberChatPage(admin, page)
      assert.equal((await bridge.call(CATALOG_RUN_TOOL, { tool: 'list_workflow_modules' })).isError, true)
    } finally { await bridge.close(); release() }
  })

  await t.test('navigation keeps the direct tool list, the open_tools contents and the prompt prefix; Codex keys a process by page kind only', async () => {
    const { rememberChatPage } = await import('../src/services/codex-chat/chatPageBridge')
    const { normalizeChatPageSnapshot } = await import('@conai/shared')
    const { chatPageSessionSignature } = await import('../src/mcp/context')
    const { promptPrefixHash } = await import('../src/services/llmUsage')
    const { claimCodexThread } = await import('../src/services/codex-chat/codexChatService')
    const base = { instanceId: 'stable-nav', connectionId: 'stable-nav', title: 'Page', fields: [] }
    const library = normalizeChatPageSnapshot({ ...base, kind: 'library', path: '/', resourceId: null })
    const files = normalizeChatPageSnapshot({ ...base, instanceId: 'stable-files', kind: 'files', path: '/files', resourceId: null })
    const audio = normalizeChatPageSnapshot({ ...base, instanceId: 'stable-audio', kind: 'audio', path: '/audio', resourceId: null })
    for (const grants of [{ mcpEnabled: false }, { mcpEnabled: true, mcpScopes: [...CHAT_SCOPES] }]) {
      const name = grants.mcpEnabled ? 'granted' : 'page only'
      for (const engine of ['llm', 'codex'] as const) {
        const stableProfile = ChatProfileStore.create({ name: `Stable ${name} ${engine}`, engine, providerName: engine === 'llm' ? 'conn' : undefined, pageAssist: true, ...grants })
        const stableThread = CodexChatStore.createThread(null, 'stable', engine, stableProfile.id)
        const shape = async (page?: typeof library) => {
          const server = createMcpServer({ source: engine === 'codex' ? 'codex-chat' : 'llm-chat', requester: admin, scopes: [...CHAT_SCOPES], toolAllowlist: grants.mcpEnabled ? null : [], chatContext: { threadId: stableThread, profileId: stableProfile.id, kind: 'direct', replyId: 'stable', page } })
          const client = new Client({ name: 'stable-nav', version: '1' })
          const [a, b] = InMemoryTransport.createLinkedPair()
          await Promise.all([server.connect(b), client.connect(a)])
          try {
            const tools = (await client.listTools()).tools
            return { direct: tools.map((tool) => tool.name).sort(), contents: tools.find((tool) => tool.name === CATALOG_OPEN_TOOL)?.description, catalogued: catalogToolNames(server) }
          } finally { await client.close(); await server.close() }
        }
        const [none, onLibrary, onFiles, onAudio] = [await shape(), await shape(library), await shape(files), await shape(audio)]
        assert.ok(onLibrary.catalogued.includes('search_images') && onFiles.catalogued.includes('list_files') && onAudio.catalogued.includes('order_audio'), `${name} ${engine}: domain tools behind the catalog`)
        assert.ok(onLibrary.direct.includes('get_current_page') && !onLibrary.direct.includes('search_images'), `${name} ${engine}: only the shared page tools are direct`)
        assert.deepEqual(onFiles.direct, onLibrary.direct)
        assert.deepEqual(onAudio.direct, onLibrary.direct)
        assert.ok(none.direct.includes(CATALOG_OPEN_TOOL), `${name} ${engine}: the page assistant keeps the catalog without a page`)
        for (const other of [onLibrary, onFiles, onAudio]) assert.equal(other.contents, none.contents, `${name} ${engine}: open_tools contents never follow the page`)
        if (grants.mcpEnabled) assert.match(none.contents!, /search_images/)
        else assert.doesNotMatch(onLibrary.contents!, /search_images/)
      }
    }

    const pageProfile = ChatProfileStore.create({ name: 'Stable bridge', engine: 'llm', providerName: 'conn', mcpEnabled: false, pageAssist: true })
    const pageThread = CodexChatStore.createThread(null, 'stable bridge', 'llm', pageProfile.id)
    const execution = { threadId: pageThread, profileId: pageProfile.id, kind: 'direct' as const, replyId: 'stable-bridge', page: library }
    const release = registerChatReply(execution, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
    const bridge = await openChatMcpBridge(admin, [], [], { chatContext: execution })
    try {
      const prefix = promptPrefixHash('system', bridge.tools)
      assert.ok(bridge.catalogTools.has('search_images'))
      for (const page of [files, audio]) {
        rememberChatPage(admin, page)
        await bridge.refresh()
        assert.equal(promptPrefixHash('system', bridge.tools), prefix, `moving to ${page.kind} keeps the prompt prefix`)
      }
      assert.ok(bridge.catalogTools.has('order_audio') && !bridge.catalogTools.has('search_images'), 'the catalog follows the page')
      assert.notEqual((await bridge.call('order_audio', { project_id: 'missing' })).content, undefined)
      assert.equal((await bridge.call('search_images', {})).isError, true, 'tools of a page left behind stay refused')
    } finally { await bridge.close(); release() }

    assert.equal(chatPageSessionSignature(library), chatPageSessionSignature(files))
    assert.equal(chatPageSessionSignature(audio), chatPageSessionSignature(files))
    const editor = normalizeChatPageSnapshot({ ...base, instanceId: 'stable-editor', kind: 'workflow', path: '/generation', resourceId: 'workflow:draft:stable', workflow: { revision: 'stable-graph', name: 'Draft', description: '', nodes: [], edges: [] } })
    const publicPage = normalizeChatPageSnapshot({ ...base, instanceId: 'stable-public', kind: 'comfyui', path: '/public/workflows/example', resourceId: '1' })
    assert.equal(new Set([undefined, library, files, audio, editor, publicPage].map(chatPageSessionSignature)).size, 4, 'none, private, workflow editor, public')

    const first = { loadedThreads: new Set(['codex-a', 'codex-b']) }
    const second = { loadedThreads: new Set<string>() }
    claimCodexThread([first, second], second, 'codex-a')
    assert.deepEqual([[...first.loadedThreads], [...second.loadedThreads]], [['codex-b'], ['codex-a']], 'the earlier process must resume before using the thread again')
  })

  await t.test('public reply boundaries survive navigation and tool rebinding', async () => {
    const { normalizeChatPageSnapshot } = await import('@conai/shared')
    const { rememberChatPage } = await import('../src/services/codex-chat/chatPageBridge')
    const { isContextToolAllowed, requireMcpToolAccess } = await import('../src/mcp/toolAccess')
    for (const engine of ['llm', 'codex'] as const) {
      const restrictedProfile = ChatProfileStore.create({ name: `Public ${engine}`, engine, providerName: engine === 'llm' ? 'conn' : undefined, pageAssist: true, mcpEnabled: true, mcpScopes: [...CHAT_SCOPES] })
      const threadId = CodexChatStore.createThread(null, 'public navigation', engine, restrictedProfile.id)
      const page = normalizeChatPageSnapshot({ instanceId: `public-${engine}`, connectionId: `public-nav-${engine}`, kind: 'comfyui', path: '/public/workflows/example', title: 'Public', resourceId: '1', fields: [] })
      const chat = { threadId, profileId: restrictedProfile.id, kind: 'direct' as const, replyId: `public-${engine}`, page }
      const context = { requester: admin, source: engine === 'codex' ? 'codex-chat' as const : 'llm-chat' as const, scopes: [...CHAT_SCOPES], chatContext: chat }
      const release = registerChatReply(chat, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
      const bridge = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext: chat })
      try {
        assert.equal(isContextToolAllowed(context, 'posts_search'), false)
        rememberChatPage(admin, normalizeChatPageSnapshot({ ...page, instanceId: `files-${engine}`, kind: 'files', path: '/files', resourceId: null }))
        await bridge.refresh()
        for (const name of ['posts_search', 'list_files', 'write_text_file', 'get_chat_settings']) {
          assert.equal(isContextToolAllowed(context, name), false, `public starting page still restricts ${name}`)
          assert.throws(() => requireMcpToolAccess(context, name), /not permitted/)
          assert.ok(!bridge.tools.some(tool => tool.function.name === name) && !bridge.catalogTools.has(name))
          assert.equal((await bridge.call(name, {})).isError, true)
        }
        const server = createMcpServer(context)
        const client = new Client({ name: 'public-navigation', version: '1' })
        const [a, b] = InMemoryTransport.createLinkedPair()
        await Promise.all([server.connect(b), client.connect(a)])
        try {
          assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'list_files'))
          assert.ok(!catalogToolNames(server).includes('posts_search'))
          if (engine === 'codex') assert.equal((await client.callTool({ name: CATALOG_OPEN_TOOL, arguments: { tools: ['posts_search', 'list_files', 'write_text_file'] } })).isError, true)
        } finally { await client.close(); await server.close() }
        const privatePage = normalizeChatPageSnapshot({ ...page, connectionId: `private-nav-${engine}`, kind: 'files', path: '/files', resourceId: null })
        const privateContext = { ...context, chatContext: { ...chat, page: privatePage } }
        assert.equal(isContextToolAllowed(privateContext, 'posts_search'), true)
        rememberChatPage(admin, { ...page, connectionId: privatePage.connectionId })
        assert.equal(isContextToolAllowed(privateContext, 'posts_search'), false, 'a live public page restricts a reply that started privately too')
      } finally { await bridge.close(); release() }
    }
  })

  await t.test('프로필과 프리셋의 기존 검색 권한만 한 번 이관하고 이후 해제를 보존한다', async () => {
    const { default: Database } = await import('better-sqlite3')
    const { createUserSettingsSchema } = await import('../src/database/userSettingsSchema')
    const db = new Database(':memory:')
    try {
      createUserSettingsSchema(db)
      const markers = ['migration:search_danbooru_allowlist', 'migration:get_danbooru_character_allowlist']
      const starter = JSON.parse(db.prepare("SELECT tool_allowlist FROM chat_tool_presets WHERE name = '검색만'").pluck().get() as string)
      assert.ok(starter.includes('search_danbooru') && starter.includes('get_danbooru_character'))
      for (const marker of markers) db.prepare('DELETE FROM user_preferences WHERE key = ?').run(marker)
      const tables = ['llm_chat_profiles', 'chat_tool_presets']
      const unchanged = [null, '[]', '["search_images"]', '["search_prompts","search_danbooru","get_danbooru_character"]', 'invalid', '{"tool":"search_prompts"}']
      const allowlist = (table: string, name: string) => db.prepare(`SELECT tool_allowlist FROM ${table} WHERE name = ?`).pluck().get(name)
      for (const table of tables) {
        const insert = db.prepare(`INSERT INTO ${table} (name, tool_allowlist) VALUES (?, ?)`)
        insert.run('legacy', '["search_prompts"]')
        insert.run('dictionary', '["search_danbooru"]')
        unchanged.forEach((value, index) => insert.run(`other-${index}`, value))
      }
      createUserSettingsSchema(db)
      for (const marker of markers) assert.equal(db.prepare('SELECT value FROM user_preferences WHERE key = ?').pluck().get(marker), '1')
      for (const table of tables) {
        assert.equal(allowlist(table, 'legacy'), '["search_prompts","search_danbooru","get_danbooru_character"]')
        assert.equal(allowlist(table, 'dictionary'), '["search_danbooru","get_danbooru_character"]')
        assert.deepEqual(db.prepare(`SELECT tool_allowlist FROM ${table} WHERE name LIKE 'other-%' ORDER BY id`).pluck().all(), unchanged)
        db.prepare(`UPDATE ${table} SET tool_allowlist = '["search_prompts"]' WHERE name = 'legacy'`).run()
        db.prepare(`UPDATE ${table} SET tool_allowlist = '["search_danbooru"]' WHERE name = 'dictionary'`).run()
      }
      createUserSettingsSchema(db)
      for (const table of tables) {
        assert.equal(allowlist(table, 'legacy'), '["search_prompts"]')
        assert.equal(allowlist(table, 'dictionary'), '["search_danbooru"]')
      }
      // A database that already ran the search_danbooru grant gets only the detail tool; the removed search tool stays off.
      db.prepare('DELETE FROM user_preferences WHERE key = ?').run(markers[1])
      createUserSettingsSchema(db)
      for (const table of tables) {
        assert.equal(allowlist(table, 'legacy'), '["search_prompts","get_danbooru_character"]')
        assert.equal(allowlist(table, 'dictionary'), '["search_danbooru","get_danbooru_character"]')
      }
    } finally { db.close() }
  })

  await t.test('텍스트 읽기는 출력 한도 안에서 닫는 태그와 실제 이어받기 위치를 보존한다', async () => {
    const { FileStoreService, fileOwnerKey, chatAttachmentOwner } = await import('../src/services/fileStoreService')
    const { LinkedFileStore } = await import('../src/services/codex-chat/chatLinkedFiles')
    const { OwnedLorebookStore } = await import('../src/services/codex-chat/chatLorebookFiles')
    const { createPluginDraft, changePluginDraft, readPluginDraft } = await import('../src/services/plugins/pluginAuthoring')
    const id = CodexChatStore.createThread(null, '읽기', 'llm', profile.id)
    const owner = fileOwnerKey(null)
    const body = '"\\\n'.repeat(12_000)
    const attachment = FileStoreService.writeText(chatAttachmentOwner(null), null, 'private.txt', '😀' + body)
    CodexChatStore.addMessage({ thread_id: id, role: 'user', content: '읽기', tool_calls: [], status: 'completed', error: null }, [attachment.id])
    const linked = FileStoreService.writeText(owner, null, 'l'.repeat(180) + '.txt', body)
    LinkedFileStore.setThreadLinks(id, [{ id: linked.id, write: false }])
    const book = OwnedLorebookStore.saveChatBook(id, [{ title: '자료', keys: ['자료'], content: '본문' }])!
    const folder = FileStoreService.findChild(owner, book.folderId, '자료')!
    FileStoreService.writeText(owner, folder.id, 'read.md', body)
    OwnedLorebookStore.saveChatBook(id, [{ ...book.entries[0], file: '자료/read.md' }])
    const draft = createPluginDraft(admin, { pluginId: 'read-test', requestId: 'draft-read-test' })
    const source = { draftId: draft.id, target: 'app.js' }
    changePluginDraft(admin, { draftId: draft.id, revision: draft.revision, requestId: 'write-read-test', operations: [{ kind: 'write', target: source.target, text: body }] })
    assert.equal((readPluginDraft(admin, source) as { text: string }).text, body.slice(0, 32_768))
    for (const cap of [profile.toolOutputLimit, 500]) {
      const chat = { ...chatContext, threadId: id, replyId: 'chunk-' + cap, knowledgeOutputLimit: cap }
      const release = registerChatReply(chat, controller.signal, () => ({ replyTo: null, recipients: ['user'] }))
      const bridge = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext: chat })
      try {
        const read = async (name: string, args: Record<string, unknown>) => {
          const result = await bridge.call(name, args)
          const output = text(result)
          assert.notEqual(result.isError, true, output)
          assert.ok(output.length <= cap, name)
          return output
        }
        const file = JSON.parse(await read('read_chat_attachment', { file_id: attachment.id }))
        assert.equal(file.nextOffset, Buffer.byteLength(file.text))
        assert.ok(file.text.startsWith('😀') && file.nextOffset <= 8000)
        const draftFile = JSON.parse(await read('read_plugin_draft', { ...source, offset: 2, ...(cap === 500 ? { limit: 32_768 } : {}) }))
        assert.equal(draftFile.nextOffset, 2 + draftFile.text.length)
        assert.equal(draftFile.text, body.slice(2, draftFile.nextOffset))
        const lore = { book: '이 채팅', title: '자료' }
        assert.match(await read('read_lore_file', lore), /\[\/자료\]\n.*offset=\d+/)
        assert.match(await read('read_lore_file', { ...lore, limit: 7 }), /\[\/자료\]\n.*offset=7\)/)
        assert.match(await read('linked_read', { target: '[' + linked.name + ']' }), /\[\/파일\]\n.*offset=\d+.*revision=/)
      } finally { await bridge.close(); release() }
    }
  })

  // HTTP clients keep the flat list; a chat gets the contents.
  const http = createMcpServer({ scopes: [...CHAT_SCOPES] as never, source: 'http' })
  assert.deepEqual(catalogToolNames(http), [])
  await http.close()

  const server = createMcpServer({ scopes: [...CHAT_SCOPES] as never, source: 'llm-chat', requester: admin, chatContext })
  const client = new Client({ name: 'catalog', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  try {
    const listed = (await client.listTools()).tools
    const names = listed.map((tool) => tool.name)
    assert.ok(names.includes(CATALOG_OPEN_TOOL) && names.includes(CATALOG_RUN_TOOL))
    assert.ok(names.includes('offer_choices'), 'the chat own tools stay direct')
    assert.ok(!names.includes('create_audio_folder') && !names.includes('search_images'), 'app tools sit behind the catalog')
    const catalogued = catalogToolNames(server)
    assert.ok(catalogued.includes('create_audio_folder') && catalogued.includes('move_audio_candidates') && catalogued.includes('search_images'))
    await t.test('direct dispatch matches the SDK tool list and nested validation errors', async () => {
      const { slimToolSchema } = await import('../src/mcp/toolSchemaSlim')
      const bridge = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext })
      try {
        assert.deepEqual(bridge.tools, listed.map(({ name, description, inputSchema }) => ({
          type: 'function', function: { name, description, parameters: slimToolSchema(inputSchema) },
        })))
        assert.deepEqual([...bridge.catalogTools], catalogued)
        const args = { question: '', options: [{ label: 42 }] }
        const invalid = await client.callTool({ name: 'offer_choices', arguments: args })
        assert.match(text(invalid), /Input validation error: .*options\.0\.label/)
        assert.deepEqual(await bridge.call('offer_choices', args), invalid)
      } finally { await bridge.close() }
    })
    const contents = listed.find((tool) => tool.name === CATALOG_OPEN_TOOL)!.description ?? ''
    assert.match(contents, /- audio: .*\n\s+.*order_audio.*\+\d+ more/)
    assert.match(contents, /- workflows: .*\n\s+.*list_graph_workflows.*get_graph_workflow_details.*execute_graph_workflow/)
    assert.match(contents, /- emoticons: .*\n\s+.*list_emoticon_groups.*list_emoticons.*view_images/)
    assert.match(contents, /- characters: .*\n\s+.*list_character_library.*get_character_setting/)
    assert.ok(!contents.includes('create_audio_folder'), 'the contents name only the main tools of a large category')
    assert.ok(listed.length < catalogued.length, 'the catalog is the smaller list')
    assert.match(contents, /Danbooru \(단부루\).*\n\s+search_danbooru, get_danbooru_character, search_prompts/)
    for (const query of ['단부루', 'danbooru db']) {
      const opened = await client.callTool({ name: CATALOG_OPEN_TOOL, arguments: { query } })
      assert.notEqual(opened.isError, true, text(opened))
      const found = JSON.parse(text(opened)).tools.map((tool: { name: string }) => tool.name)
      for (const tool of ['search_danbooru', 'get_danbooru_character', 'search_prompts']) assert.ok(found.includes(tool), `${query}: ${tool}`)
    }
    const { rawTokenEstimate } = await import('@conai/shared')
    t.diagnostic(`open_tools: ${contents.length} chars, ~${rawTokenEstimate(contents)} tokens`)

    await t.test('prompt previews preserve positive and negative group domains through the catalog', async () => {
      const { PromptGroupModel } = await import('../src/models/PromptGroup')
      const { PromptCollectionModel } = await import('../src/models/PromptCollection')
      const name = 'MCP-domain-preview'
      const positive = PromptGroupModel.create({ group_name: name }, 'positive')
      const negative = PromptGroupModel.create({ group_name: name }, 'negative')
      PromptCollectionModel.addOrIncrement('positive-only', positive)
      PromptCollectionModel.addOrIncrementNegative('negative-only', negative)
      for (const kind of ['positive', 'negative'] as const) {
        const response = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: {
          tool: 'preview_random_prompt', arguments: { text: `__my:${name}__`, tool: 'general', count: 2, prompt_kind: kind },
        } })
        assert.notEqual(response.isError, true, text(response))
        assert.deepEqual(JSON.parse(text(response)).samples, [`${kind}-only`, `${kind}-only`])
      }
    })

    await t.test('prompt search combines saved prompts and dictionary characters through the catalog', async () => {
      const { default: Database } = await import('better-sqlite3')
      const { danbooruBrowserService } = await import('../src/services/danbooruBrowserService')
      const originalPath = process.env.DANBOORU_SQLITE_PATH
      const dictionaryPath = path.join(root, 'dictionary.sqlite')
      process.env.DANBOORU_SQLITE_PATH = dictionaryPath
      const search = async (args: Record<string, unknown>, tool = 'search_prompts') => {
        const result = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool, arguments: args } })
        assert.notEqual(result.isError, true, text(result))
        return JSON.parse(text(result))
      }
      const dictionarySearch = (args: Record<string, unknown>) => search(args, 'search_danbooru')
      const detail = (args: Record<string, unknown>) => search(args, 'get_danbooru_character')
      try {
        main.db.prepare('INSERT INTO prompt_collection (prompt, usage_count) VALUES (?, ?)').run('blue eyes', 7)
        const missing = await search({ query: 'blue' })
        assert.equal(missing.prompts[0].prompt, 'blue eyes')
        assert.equal(missing.danbooru.status, 'not_installed')
        assert.match(missing.danbooru.install_hint, /prompts\?tab=danbooru/)
        assert.equal((await dictionarySearch({ query: 'blue' })).status, 'not_installed')
        assert.equal((await detail({ name: 'blue_hero' })).status, 'not_installed')
        const dictionary = new Database(dictionaryPath)
        try {
          dictionary.exec(`
            CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT, normalized_name TEXT, display_name TEXT,
              description_en TEXT, name_ko TEXT, description_ko TEXT,
              post_count INTEGER, category_code INTEGER, category_name TEXT, is_deprecated INTEGER);
            CREATE TABLE artists (tag_id INTEGER, name TEXT, normalized_name TEXT, post_count INTEGER);
            CREATE TABLE characters (tag_id INTEGER, name TEXT, normalized_name TEXT, post_count INTEGER);
            CREATE TABLE copyrights (tag_id INTEGER, name TEXT, post_count INTEGER);
            CREATE TABLE character_copyright_links (character_tag_id INTEGER, copyright_tag_id INTEGER, confidence REAL, is_primary INTEGER);
            CREATE TABLE character_related_tags (character_tag_id INTEGER, related_tag_id INTEGER, score REAL);
            INSERT INTO tags VALUES (1, 'blue_eyes', 'blue_eyes', 'blue eyes', 'Azure irises', '파란 눈', '푸른 눈동자', 100, 0, 'general', 0);
            INSERT INTO tags VALUES (2, 'blue_hero', 'blue_hero', 'blue hero', NULL, '파란 영웅', '푸른 용사', 50, 4, 'character', 0);
            INSERT INTO tags VALUES (3, 'blue_hair', 'blue_hair', 'blue hair', NULL, NULL, NULL, 80, 0, 'general', 0);
            INSERT INTO characters VALUES (2, 'blue_hero', 'blue_hero', 50);
            INSERT INTO artists VALUES (4, 'blue_artist', 'blue_artist', 40);
            INSERT INTO tags VALUES (5, 'hero_story', 'hero_story', 'hero story', NULL, NULL, NULL, 200, 3, 'copyright', 0);
            INSERT INTO tags VALUES (6, 'mint_idol', 'mint_idol', 'mint idol', NULL, '민트 아이돌 (NT)', NULL, 30, 4, 'character', 0);
            INSERT INTO characters VALUES (6, 'mint_idol', 'mint_idol', 30);
            INSERT INTO copyrights VALUES (5, 'hero_story', 200);
            INSERT INTO character_copyright_links VALUES (2, 5, 1, 1);
            INSERT INTO character_related_tags VALUES (2, 1, 0.9), (2, 5, 0.5), (2, 3, 0.13305569390135294);
            WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<30)
              INSERT INTO tags SELECT 100+n, 'hair_'||n, 'hair_'||n, 'hair '||n, NULL,
                CASE WHEN n%2=0 THEN '머리 '||n END, NULL, n, 0, 'general', 0 FROM seq;
            INSERT INTO tags SELECT id+100, 'sky_'||id, 'sky_'||id, 'sky '||id, NULL, '하늘', '하늘색', id, 0, 'general', 0
              FROM tags WHERE id BETWEEN 101 AND 120;
            INSERT INTO artists SELECT id+100, 'sky_artist_'||id, 'sky_artist_'||id, id FROM tags WHERE id BETWEEN 201 AND 220;
            INSERT INTO characters SELECT id+200, 'sky_hero_'||id, 'sky_hero_'||id, id FROM tags WHERE id BETWEEN 201 AND 220;
            INSERT INTO character_copyright_links SELECT tag_id, 5, 1, 1 FROM characters WHERE tag_id > 400;
            INSERT INTO character_related_tags SELECT c.tag_id, t.id, 0.8 FROM characters c CROSS JOIN tags t
              WHERE c.tag_id > 400 AND (t.id BETWEEN 101 AND 130 OR t.id BETWEEN 201 AND 220);
          `)
        } finally { dictionary.close() }
        assert.equal(danbooruBrowserService.suggestTags('blue eyes', 1)[0].match, 'exact')
        assert.equal((await danbooruBrowserService.suggestCharacters('파란 영웅', 1, 0))[0].match, 'exact')
        const combined = await search({ query: 'blue' })
        assert.equal(combined.total, 1, 'the saved prompt total keeps its original meaning')
        assert.equal(combined.prompts[0].usage_count, 7)
        assert.equal(combined.danbooru.status, 'ready')
        assert.equal(combined.limit, 20)
        assert.equal(combined.danbooru.tags.pagination.limit, 10)
        assert.equal(combined.danbooru.tags.pagination.total, 3)
        assert.equal(combined.danbooru.artists.items[0].name, 'blue_artist')
        const character = combined.danbooru.characters.items[0]
        assert.equal(character.name, 'blue_hero')
        assert.equal(character.copyrights[0].name, 'hero_story')
        assert.equal(character.relatedTags, undefined, 'lists leave related tags to get_danbooru_character')
        assert.equal(character.images, undefined)
        assert.equal(character.aliases, '푸른 용사')
        assert.equal(character.match, 'name')
        assert.equal(combined.danbooru.tags.items[0].description, '푸른 눈동자')
        assert.equal(combined.danbooru.tags.items[2].aliases, '푸른 용사')
        const english = await dictionarySearch({ query: 'AZURE' })
        assert.deepEqual(english.tags.items[0], {
          id: 1, name: 'blue_eyes', category: 'general', usageCount: 100, translatedName: '파란 눈', description: 'Azure irises', match: 'description',
        })
        assert.match(english.note, /description/)
        assert.equal((await search({ query: 'AZURE' })).danbooru.note, english.note)
        const alias = await dictionarySearch({ query: '푸른 용사', section: 'characters' })
        assert.equal(alias.characters.items[0].match, 'alias')
        assert.equal(alias.characters.items[0].aliases, '푸른 용사')
        assert.equal(alias.note, undefined)
        assert.equal(alias.tags, undefined)
        const big = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'search_danbooru', arguments: { query: 'sky' } } })
        const raw = text(big)
        const all = JSON.parse(raw)
        assert.deepEqual([all.query, all.section, all.page, all.limit, all.prompts], ['sky', 'all', 1, 10, undefined])
        for (const section of [all.tags, all.artists, all.characters]) {
          assert.equal(section.pagination.total, 20)
          assert.equal(section.items.length, 10)
        }
        assert.doesNotMatch(raw, /relatedTags/)
        assert.doesNotMatch(raw, /danbooruUrl|normalizedName|displayName|images|:null/)
        t.diagnostic(`search_danbooru: ${raw.length} chars`)
        assert.ok(raw.length <= 8000, `${raw.length} chars`)
        assert.deepEqual((await search({ query: 'sky' })).danbooru.characters, all.characters)
        const singleRaw = text(await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'search_danbooru', arguments: { query: 'sky', section: 'characters' } } }))
        const single = JSON.parse(singleRaw)
        assert.equal(single.limit, 20)
        assert.equal(single.characters.items.length, 20)
        assert.doesNotMatch(singleRaw, /relatedTags/)
        t.diagnostic(`search_danbooru characters: ${singleRaw.length} chars`)
        assert.ok(singleRaw.length <= 8000, `${singleRaw.length} chars`)
        for (const section of ['tags', 'artists'] as const) {
          assert.equal((await dictionarySearch({ query: 'sky', section }))[section].items.length, 20, section)
        }
        const explicit = await dictionarySearch({ query: 'sky', limit: 12 })
        assert.equal(explicit.characters.items.length, 12)
        const wide = await dictionarySearch({ query: 'sky', section: 'characters', limit: 100 })
        assert.equal(wide.characters.pagination.limit, 100)
        assert.equal(wide.characters.items[0].relatedTags, undefined)
        assert.equal((await dictionarySearch({ query: 'sky', page: 10 })).hint, undefined)
        const korean = await search({ query: '파란 영웅', source: 'danbooru', danbooru_section: 'characters' })
        assert.equal(korean.danbooru.characters.items[0].relatedTags, undefined)
        assert.equal(korean.danbooru.characters.pagination.limit, 20)
        assert.equal(korean.danbooru.tags, undefined)
        assert.deepEqual(korean.prompts, [])
        assert.equal((await search({ query: 'blue eyes', source: 'danbooru' })).danbooru.tags.items[0].name, 'blue_eyes')
        assert.equal((await search({ query: 'blue_eyes', source: 'danbooru' })).danbooru.tags.items[0].name, 'blue_eyes')
        const secondPage = await search({ query: 'blue', limit: 1, page: 2 })
        assert.equal(secondPage.danbooru.tags.items[0].name, 'blue_hair')
        assert.equal(secondPage.danbooru.tags.pagination.totalPages, 3)
        assert.equal((await search({ query: 'unmatched' })).danbooru.status, 'ready')
        const empty = await dictionarySearch({ query: 'unmatched' })
        assert.match(empty.hint, /No matches/)
        assert.equal((await search({ query: 'unmatched' })).danbooru.hint, empty.hint)

        const hero = await detail({ name: 'blue_hero' })
        assert.deepEqual(hero, { available: true, status: 'ready', character: {
          tagId: 2, name: 'blue_hero', translatedName: '파란 영웅', aliases: '푸른 용사', worksCount: 50,
          copyrights: [{ name: 'hero_story', isPrimary: true }],
          relatedTags: [
            { name: 'blue_eyes', translatedName: '파란 눈', categoryName: 'general', score: 0.9 },
            { name: 'hero_story', categoryName: 'copyright', score: 0.5 },
            { name: 'blue_hair', categoryName: 'general', score: 0.133 },
          ],
        } }, 'one character with three-decimal scores and no URL, images or nulls')
        assert.deepEqual(await detail({ name: '푸른 용사' }), hero, 'Korean localized alias')
        assert.deepEqual(await detail({ name: '파란 영웅' }), hero, 'Korean name')
        assert.equal((await detail({ name: '민트 아이돌 (nt)' })).character.name, 'mint_idol', 'Korean names match case-insensitively')
        assert.deepEqual((await detail({ name: 'blue_hero', categories: 'general' })).character.relatedTags.map((tag: { name: string }) => tag.name), ['blue_eyes', 'blue_hair'])
        assert.deepEqual((await detail({ name: 'blue_hero', related_tag_limit: 1 })).character.relatedTags.map((tag: { name: string }) => tag.name), ['blue_eyes'])
        const skyHero = await detail({ name: 'sky_hero_220' })
        assert.equal(skyHero.character.relatedTags.length, 30, 'default 30 of 50 related tags')
        assert.equal((await detail({ name: 'sky_hero_220', related_tag_limit: 100 })).character.relatedTags.length, 50)
        assert.deepEqual((await detail({ name: 'sky_hero_220', related_tag_limit: 0 })).character.relatedTags, [])
        assert.equal((await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'get_danbooru_character', arguments: { name: 'blue_hero', related_tag_limit: 101 } } })).isError, true)
        t.diagnostic(`get_danbooru_character: ${JSON.stringify(skyHero).length} chars`)
        const missingCharacter = await detail({ name: 'sky hero' })
        assert.equal(missingCharacter.status, 'not_found')
        assert.match(missingCharacter.hint, /search_danbooru/)
        assert.equal(missingCharacter.candidates.length, 5)
        assert.ok(missingCharacter.candidates.every((item: Record<string, unknown>) => /^sky_hero_/.test(item.name as string) && item.relatedTags === undefined && Array.isArray(item.copyrights)))
        assert.deepEqual((await detail({ name: 'nobody_here' })).candidates, [])
        danbooruBrowserService.close()
        const legacy = new Database(dictionaryPath)
        try { legacy.exec('ALTER TABLE tags DROP COLUMN name_ko') } finally { legacy.close() }
        const outdated = await dictionarySearch({ query: 'blue' })
        assert.equal(outdated.available, false)
        assert.equal(outdated.status, 'outdated_schema')
        assert.match(outdated.error, /prompts\?tab=danbooru/)
        assert.equal((await search({ query: 'blue' })).danbooru.status, 'outdated_schema')
        const outdatedDetail = await detail({ name: 'blue_hero' })
        assert.equal(outdatedDetail.status, 'outdated_schema')
        assert.match(outdatedDetail.error, /prompts\?tab=danbooru/)
        fs.writeFileSync(dictionaryPath, 'invalid database')
        const broken = await search({ query: 'blue' })
        assert.equal(broken.prompts[0].prompt, 'blue eyes')
        assert.equal(broken.danbooru.status, 'error')
        assert.ok(!JSON.stringify(broken).includes(root), 'dictionary failures do not expose server paths')
        const brokenDetail = await detail({ name: 'blue_hero' })
        assert.equal(brokenDetail.status, 'error')
        assert.ok(!JSON.stringify(brokenDetail).includes(root), 'detail failures do not expose server paths')
        assert.equal((await search({ query: 'blue', source: 'stored' })).danbooru, undefined)
      } finally {
        danbooruBrowserService.close()
        if (originalPath === undefined) delete process.env.DANBOORU_SQLITE_PATH
        else process.env.DANBOORU_SQLITE_PATH = originalPath
      }
    })

    await t.test('prompt summaries and bounded pages share one aggregate and optional exact counts', async (t) => {
      const { PromptGroupService } = await import('../src/services/promptGroupService')
      const prepare = main.db.prepare.bind(main.db)
      const queries: string[] = []
      const spy = t.mock.method(main.db, 'prepare', (sql: string) => {
        queries.push(sql)
        return prepare(sql)
      })
      try {
        const groups = await PromptGroupService.getAllGroups()
        assert.equal(queries.length, 1, 'summaries include unclassified in one aggregate')
        assert.ok(groups.some(group => group.id === 0))
        assert.ok(groups.every(group => !('prompts' in group)))
        queries.length = 0
        const counted = await PromptGroupService.getPromptsInGroup(0, 'positive', 1, 1)
        assert.equal(queries.length, 2, 'exact count plus bounded page')
        queries.length = 0
        const uncounted = await PromptGroupService.getPromptsInGroup(0, 'positive', 1, 1, '', 'usage_count', 'DESC', false)
        assert.equal(queries.length, 1, 'no exact COUNT query when not requested')
        assert.equal(uncounted.total, undefined)
        assert.deepEqual(uncounted.prompts, counted.prompts)
        assert.equal(uncounted.has_more, counted.has_more)
        assert.ok(uncounted.prompts.length <= 1)
        queries.length = 0
        await PromptGroupService.getGroupedPrompts()
        assert.equal(queries.length, 2, 'legacy compatibility does not issue one query per group')
      } finally {
        spy.mock.restore()
      }
    })

    await t.test('consolidated prompt moves preserve explicit targets and report missing IDs', async () => {
      const call = (tool: string, args: Record<string, unknown>) => client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool, arguments: args } })
      const created = await call('batch_create_groups', { groups: [{ group_name: 'Catalog move target' }] })
      assert.notEqual(created.isError, true, text(created))
      const target = JSON.parse(text(created)).results[0].group_id
      const promptId = Number(main.db.prepare('INSERT INTO prompt_collection (prompt, usage_count) VALUES (?, 0)').run('catalog_move_target').lastInsertRowid)
      const otherId = Number(main.db.prepare('INSERT INTO prompt_collection (prompt, usage_count) VALUES (?, 0)').run('catalog_do_not_move').lastInsertRowid)
      const groupOf = (id: number) => (main.db.prepare('SELECT group_id FROM prompt_collection WHERE id = ?').get(id) as { group_id: number | null }).group_id
      const empty = await call('move_prompts_between_groups', { prompt_ids: [], source_group_id: 0, target_group_id: target })
      assert.equal(empty.isError, true, 'an empty selection must never fall through to moving the whole group')
      assert.equal(groupOf(otherId), null)
      const moved = await call('move_prompts_between_groups', { prompt_ids: [promptId, 2147483647], target_group_id: target })
      assert.notEqual(moved.isError, true, text(moved))
      const result = JSON.parse(text(moved))
      assert.equal(result.moved_count, 1)
      assert.equal(result.fail_count, 1)
      assert.equal(result.total, 2)
      assert.equal(groupOf(promptId), target)
      assert.equal(groupOf(otherId), null)
      const unassigned = await call('move_prompts_between_groups', { prompt_ids: [promptId], target_group_id: 0 })
      assert.notEqual(unassigned.isError, true, text(unassigned))
      assert.equal(groupOf(promptId), null)
      // The assistant follows the prompt screen's guards: the LoRA group neither takes prompts nor gives them up.
      assert.equal((await call('batch_create_groups', { groups: [{ group_name: 'LoRA' }] })).isError, true, 'the protected name cannot be created')
      const mixed = await call('batch_create_groups', { groups: [{ group_name: 'LoRA' }, { group_name: 'Catalog move target' }] })
      assert.notEqual(mixed.isError, true, text(mixed))
      const mixedResult = JSON.parse(text(mixed))
      assert.match(mixedResult.results[0].error, /LoRA group is protected/)
      assert.equal(mixedResult.results[1].group_id, target)
      assert.deepEqual([mixedResult.created, mixedResult.existing, mixedResult.failed], [0, 1, 1], 'a refused name is reported on itself without hiding the groups around it')
      main.db.prepare("INSERT OR IGNORE INTO prompt_groups (group_name, display_order, is_visible) VALUES ('LoRA', 999, 1)").run()
      const loraId = (main.db.prepare("SELECT id FROM prompt_groups WHERE group_name = 'LoRA'").get() as { id: number }).id
      assert.equal((await call('move_prompts_between_groups', { prompt_ids: [promptId], target_group_id: loraId })).isError, true, 'nothing moves into it')
      assert.equal(groupOf(promptId), null)
      main.db.prepare('UPDATE prompt_collection SET group_id = ? WHERE id = ?').run(loraId, promptId)
      const byGroup = JSON.parse(text(await call('move_prompts_between_groups', { source_group_id: loraId, target_group_id: target })))
      assert.deepEqual([byGroup.moved_count, byGroup.fail_count], [0, 1], 'nor out of it, by group')
      assert.equal(groupOf(promptId), loraId)
      const kept =JSON.parse(text(await call('move_prompts_between_groups', { prompt_ids: [promptId, otherId], target_group_id: target })))
      assert.deepEqual([kept.moved_count, kept.fail_count], [1, 1], 'a protected prompt stays while the rest of the selection moves')
      assert.match(kept.first_error, /LoRA prompts are protected/)
      assert.deepEqual([groupOf(promptId), groupOf(otherId)], [loraId, target])
      const wholeGroup = JSON.parse(text(await call('move_prompts_between_groups', { source_group_id: target, target_group_id: 0 })))
      assert.deepEqual([wholeGroup.moved_count, wholeGroup.fail_count], [1, 0], 'a group moves whole when named as the source')
      assert.equal(groupOf(otherId), null)
      main.db.prepare('UPDATE prompt_collection SET group_id = NULL WHERE id IN (?, ?)').run(promptId, otherId)
      const unclassified = await call('get_prompts_in_group', { group_id: 0 })
      assert.notEqual(unclassified.isError, true, text(unclassified))
      assert.ok(JSON.parse(text(unclassified)).prompts.some((prompt: { id: number }) => prompt.id === promptId))
      const firstPage = JSON.parse(text(await call('get_prompts_in_group', {
        group_id: 0, query: 'catalog_', limit: 1, sort_by: 'prompt', sort_order: 'ASC',
      })))
      const secondPage = JSON.parse(text(await call('get_prompts_in_group', {
        group_id: 0, query: 'catalog_', limit: 1, sort_by: 'prompt', sort_order: 'ASC', page: firstPage.next_page, include_total: false,
      })))
      assert.equal(firstPage.prompts.length, 1)
      assert.ok(firstPage.total >= 2)
      assert.equal(firstPage.has_more, true)
      assert.equal(secondPage.total, undefined)
      assert.equal(secondPage.prompts.length, 1)
      assert.notEqual(firstPage.prompts[0].id, secondPage.prompts[0].id)
      assert.equal((await call('get_prompts_in_group', { group_id: 0, limit: 101 })).isError, true)
      const structure = JSON.parse(text(await call('get_prompt_group_structure', {})))
      assert.ok(structure.groups.some((group: { id: number; prompt_count: number }) => group.id === 0 && group.prompt_count >= 2))
      assert.ok(structure.groups.every((group: Record<string, unknown>) => !('prompts' in group)))
      const { normalizePresetAllowlist } = await import('../src/services/codex-chat/chatToolPresets')
      assert.deepEqual(normalizePresetAllowlist(['assign_prompts_to_group'], ['organize']), [], 'retired grants must not automatically grant the broader group move operation')
    })

    const open = async (args: Record<string, unknown>) => JSON.parse(text(await client.callTool({ name: CATALOG_OPEN_TOOL, arguments: args })))
    const audio = await open({ category: 'audio' })
    assert.equal(audio.next_offset, undefined)
    assert.match(audio.note, /Open exact tool names/)
    assert.ok(audio.tools.every((tool: { name: string; input_schema?: unknown }) => catalogued.includes(tool.name) && !tool.input_schema))
    assert.ok(audio.tools.some((tool: { name: string }) => tool.name === 'create_audio_folder'))
    const folder = await open({ tools: ['create_audio_folder'] })
    assert.ok(folder.tools[0].input_schema.properties.project_id)
    const plugins = await open({ category: 'plugins', detail: 'summary' })
    const files = await open({ category: 'files', detail: 'summary' })
    for (const name of ['list_plugin_pages', 'run_plugin_action', 'get_plugin_action', 'cancel_plugin_action']) {
      assert.ok(plugins.tools.some((tool: { name: string }) => tool.name === name))
      assert.ok(!files.tools.some((tool: { name: string }) => tool.name === name))
    }
    const unknownCategory = await client.callTool({ name: CATALOG_OPEN_TOOL, arguments: { category: 'nope' } })
    assert.equal(unknownCategory.isError, true)

    // Run tools: create a project, then a folder in it.
    const project = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'create_audio_project', arguments: { name: 'Loops' } } })
    assert.notEqual(project.isError, true, text(project))
    const projectId = (JSON.parse(text(project)) as { project?: { id: number }; id?: number }).project?.id ?? (JSON.parse(text(project)) as { id: number }).id
    assert.ok(projectId)
    const created = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'create_audio_folder', arguments: { project_id: projectId, name: '루프 마법진' } } })
    assert.notEqual(created.isError, true, text(created))
    const folders = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'list_audio_folders', arguments: { project_id: projectId } } })
    assert.match(text(folders), /루프 마법진/)

    // Bad arguments and unknown tools come back as errors, not crashes.
    const invalid = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'create_audio_folder', arguments: { project_id: 'x' } } })
    assert.equal(invalid.isError, true)
    assert.match(text(invalid), /open_tools/)
    const unknown = await client.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'wait_audio_order', arguments: {} } })
    assert.equal(unknown.isError, true, 'a tool withheld from chat is not in the catalog either')
  } finally {
    await client.close()
    await server.close()
  }

  // The reply's own checks still run inside the catalog: an expired reply is refused.
  const expired = createMcpServer({ scopes: [...CHAT_SCOPES] as never, source: 'llm-chat', requester: admin, chatContext: { ...chatContext, replyId: 'gone' } })
  const expiredClient = new Client({ name: 'catalog-expired', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([expired.connect(b), expiredClient.connect(a)])
  try {
    const refused = await expiredClient.callTool({ name: CATALOG_RUN_TOOL, arguments: { tool: 'list_audio_projects', arguments: {} } })
    assert.equal(refused.isError, true)
  } finally {
    await expiredClient.close()
    await expired.close()
  }

  // The LLM bridge routes a catalogued name called directly.
  await t.test('run-granted plugin tools have complete schemas up front; other tools remain lazy', async () => {
    const { setPluginServerTool, clearPluginServerTools, withPluginProfileTools } = await import('../src/services/plugins/pluginServerTools')
    const name = 'p_catalog_fixture_turn'
    const inputSchema = { type: 'object', properties: { action: { type: 'string', enum: ['advance'] } }, required: ['action'] }
    setPluginServerTool({ name, pluginId: 'catalog-fixture', localName: 'turn', description: 'Advance the fixture.', scope: 'read', inputSchema })
    try {
      await withPluginProfileTools({ threadId, profileId: profile.id, requestId: 'catalog-grant', pluginId: 'catalog-fixture', accountId: null, tools: ['turn'] }, async () => {
        const granted = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext })
        try {
          assert.deepEqual(granted.tools.find(tool => tool.function.name === name)?.function.parameters, inputSchema)
          assert.ok(!granted.catalogTools.has(name))
          assert.ok(granted.catalogTools.has('search_images'))
          assert.ok(!granted.tools.some(tool => tool.function.name === 'search_images'))
          for (const lookup of [{ query: 'catalog fixture turn', detail: 'schema' }, { tools: [name], detail: 'schema' }]) {
            const opened = await granted.call(CATALOG_OPEN_TOOL, lookup)
            assert.notEqual(opened.isError, true, text(opened))
            const result = JSON.parse(text(opened))
            assert.deepEqual(result.tools.find((tool: { name: string }) => tool.name === name).input_schema, inputSchema)
            assert.equal(result.tools.find((tool: { name: string }) => tool.name === name).direct, true)
            assert.match(result.call_with, /call them by name/)
          }
          const choices = await granted.call(CATALOG_OPEN_TOOL, { tools: ['offer_choices'] })
          assert.notEqual(choices.isError, true, text(choices))
          assert.deepEqual(JSON.parse(text(choices)).tools[0].input_schema, granted.tools.find(tool => tool.function.name === 'offer_choices')!.function.parameters)
          const mixed = await granted.call(CATALOG_OPEN_TOOL, { tools: [name, 'list_audio_projects'] })
          assert.notEqual(mixed.isError, true, text(mixed))
          const mixedTools = JSON.parse(text(mixed)).tools as Array<{ name: string; direct?: boolean }>
          assert.equal(mixedTools.find(tool => tool.name === name)?.direct, true)
          assert.ok(mixedTools.some(tool => tool.name === 'list_audio_projects' && !tool.direct))
          assert.ok(!granted.tools.some(tool => tool.function.name === 'room_call_member'))
          const unavailable = await granted.call(CATALOG_OPEN_TOOL, { tools: ['room_call_member'] })
          assert.equal(unavailable.isError, true, 'direct classification alone must not expose an unoffered room tool')
          const wrongRoute = await granted.call(CATALOG_RUN_TOOL, { tool: name, arguments: {} })
          assert.equal(wrongRoute.isError, true, 'opening a direct tool must not add it to run_tool')
          assert.match(text(wrongRoute), /direct.*call|call.*direct/i)
        } finally { await granted.close() }
      })
      const ordinary = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext })
      try {
        assert.ok(ordinary.catalogTools.has(name), 'the run grant does not change ordinary plugin-tool discovery')
        assert.ok(!ordinary.tools.some(tool => tool.function.name === name))
      } finally { await ordinary.close() }
    } finally { clearPluginServerTools('catalog-fixture') }
  })

  await t.test('a used one-per-reply asset proposal disappears from catalog discovery and cannot run again', async () => {
    const { ChatProposalStore } = await import('../src/services/codex-chat/chatProposals')
    const limited = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext })
    try {
      const before = await limited.call(CATALOG_OPEN_TOOL, { tools: ['propose_profile_assets'] })
      assert.notEqual(before.isError, true, text(before))
      ChatProposalStore.add(chatContext, { kind: 'profile_assets', action: 'create', profileId: profile.id, profileName: profile.name, input: { idempotencyKey: 'catalog-proposal', presetId: 1 } })
      const after = await limited.call(CATALOG_OPEN_TOOL, { tools: ['propose_profile_assets'] })
      assert.equal(after.isError, true)
      assert.ok(!text(after).includes('input_schema'))
      const repeated = await limited.call(CATALOG_RUN_TOOL, { tool: 'propose_profile_assets', arguments: {} })
      assert.equal(repeated.isError, true)
      assert.match(text(repeated), /already has a profile asset proposal \(one per reply\)/)
      const lore = await limited.call(CATALOG_OPEN_TOOL, { tools: ['save_lore'] })
      assert.notEqual(lore.isError, true, text(lore))
      ChatProposalStore.add(chatContext, { kind: 'lore', title: 'Favorite tea', keys: ['oolong'], content: 'The user prefers oolong tea.', constant: false })
      for (const lookup of [{ tools: ['save_lore'] }, { query: 'save_lore', detail: 'schema' }]) {
        const spent = await limited.call(CATALOG_OPEN_TOOL, lookup)
        assert.ok(spent.isError || JSON.parse(text(spent)).tools.every((tool: { name: string }) => tool.name !== 'save_lore'),
          'a consumed direct proposal tool is no longer available by name or query; other matching tools may remain')
      }
    } finally { await limited.close() }
  })

  const bridge = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext })
  try {
    assert.ok(bridge.catalogTools.has('list_audio_projects'))
    const projects = await bridge.call('list_audio_projects', {})
    assert.notEqual(projects.isError, true)
    assert.match(text(projects), /Loops/)
  } finally {
    await bridge.close()
  }

  await t.test('direct and catalogued tool calls have no implicit deadline and remain cancellable', async (s) => {
    const { setPluginServerTool, clearPluginServerTools, setPluginServerToolInvoker, withPluginProfileTools } = await import('../src/services/plugins/pluginServerTools')
    const name = 'p_catalog_wait'
    setPluginServerTool({ name, pluginId: 'catalog-wait', localName: 'wait', description: 'Wait for the caller.', scope: 'read', inputSchema: { type: 'object', properties: {} } })
    try {
      for (const direct of [false, true]) {
        const exercise = async () => {
          const bridge = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { chatContext })
          let entered!: () => void
          let release!: () => void
          let cancelled!: () => void
          let observedSignal: AbortSignal | undefined
          let started = new Promise<void>((resolve) => { entered = resolve })
          let cancellationSeen = new Promise<void>((resolve) => { cancelled = resolve })
          setPluginServerToolInvoker(async (_tool, _args, _requester, signal) => new Promise((resolve, reject) => {
            observedSignal = signal
            release = () => resolve({ content: [{ type: 'text', text: 'finished' }] })
            signal?.addEventListener('abort', () => { cancelled(); reject(signal.reason) }, { once: true })
            entered()
          }))
          s.mock.timers.enable({ apis: ['setTimeout'] })
          try {
            assert.equal(bridge.catalogTools.has(name), !direct)
            const controller = new AbortController()
            let settled = false
            const call = bridge.call(name, {}, controller.signal)
            void call.then(() => { settled = true }, () => { settled = true })
            await started
            s.mock.timers.tick(31 * 60_000)
            await Promise.resolve()
            assert.equal(settled, false, 'the SDK default and old catalog deadline have both elapsed')
            release()
            assert.match(text(await call), /finished/)

            started = new Promise<void>((resolve) => { entered = resolve })
            cancellationSeen = new Promise<void>((resolve) => { cancelled = resolve })
            const cancelling = bridge.call(name, {}, controller.signal)
            await started
            assert.ok(observedSignal)
            controller.abort()
            await assert.rejects(cancelling)
            await cancellationSeen
            assert.equal(observedSignal.aborted, true)
          } finally {
            s.mock.timers.reset()
            await bridge.close()
          }
        }
        if (direct) {
          await withPluginProfileTools({ threadId, profileId: profile.id, requestId: 'no-deadline', pluginId: 'catalog-wait', accountId: null, tools: ['wait'] }, exercise)
        } else await exercise()
      }
    } finally { clearPluginServerTools('catalog-wait') }
  })

  await t.test('an open bridge refreshes installed plugin schemas and removed tools', async () => {
    const { setPluginServerTool, clearPluginServerTools } = await import('../src/services/plugins/pluginServerTools')
    const tool = { name: 'p_catalog_refresh_read', pluginId: 'catalog-refresh', localName: 'read', description: 'Read the original item', scope: 'read' as const, inputSchema: { type: 'object', properties: {} } }
    setPluginServerTool(tool)
    const bridge = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { toolCatalog: false })
    try {
      assert.ok(bridge.tools.some(item => item.function.name === tool.name))
      setPluginServerTool(structuredClone(tool))
      assert.equal(await bridge.refresh(), false, 'an identical registration keeps the existing bridge')
      setPluginServerTool({ ...tool, description: 'Read a selected item', inputSchema: { type: 'object', properties: { item: { type: 'string' } }, required: ['item'] } })
      assert.equal(await bridge.refresh(), true)
      const updated = bridge.tools.find(item => item.function.name === tool.name)!
      assert.match(updated.function.description ?? '', /^Read a selected item\b/)
      assert.deepEqual((updated.function.parameters as { required?: string[] }).required, ['item'])
      clearPluginServerTools(tool.pluginId)
      assert.equal(await bridge.refresh(), true)
      assert.ok(!bridge.tools.some(item => item.function.name === tool.name))
    } finally { clearPluginServerTools(tool.pluginId); await bridge.close() }
  })

  await t.test('Claude turns share a loopback port, isolate tools and expire tokens independently', async s => {
    const { streamClaudeChatCompletion, closeClaudeChatMcpServer } = await import('../src/services/codex-chat/claudeChatCompletion')
    const childProcess = (await import('node:child_process')).default
    const { EventEmitter } = await import('node:events')
    const { PassThrough } = await import('node:stream')
    const { request } = await import('node:http')
    const previous = process.env.CLAUDE_CODE_OAUTH_TOKEN
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'test-not-a-credential'
    s.after(async () => {
      if (previous === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = previous
      await closeClaudeChatMcpServer()
    })
    const turns = new Map<string, { url: string; headers: { Authorization: string }; finish(): void }>()
    let ready!: () => void
    const started = new Promise<void>(resolve => { ready = resolve })
    s.mock.method(childProcess, 'spawn', (_command: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() })
      if (args.includes('auth')) {
        setImmediate(() => { child.stdout.end('{"loggedIn":true}'); child.emit('close', 0) })
      } else {
        const config = JSON.parse(fs.readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8')).mcpServers.conai
        turns.set(args[args.indexOf('--model') + 1], { ...config, finish() {
          child.stdout.end('{"type":"system","subtype":"init","tools":[]}\n{"type":"result","subtype":"success","result":"ok"}\n')
          child.emit('close', 0)
        } })
        if (turns.size === 2) ready()
      }
      return child
    })
    const start = (model: string) => {
      let required = false
      const tools = () => [{ type: 'function' as const, function: { name: model, parameters: { type: 'object', required: required ? ['id'] : [] } } }]
      return streamClaudeChatCompletion({
        target: { providerName: 'test', displayName: 'test', endpoint: '', apiKey: null, model, generation: {}, promptCacheMarks: false },
        messages: [{ role: 'user', content: 'test' }], signal: new AbortController().signal, tools: tools(),
        refreshTools: async () => tools(),
        callTool: async () => { required = true; return { content: [{ type: 'text', text: model }] } },
      })
    }
    const first = start('first_tool')
    const second = start('second_tool')
    await Promise.race([started, first, second])
    const a = turns.get('first_tool')!
    const b = turns.get('second_tool')!
    assert.equal(a.url, b.url)
    assert.notEqual(a.headers.Authorization, b.headers.Authorization)
    const post = (headers: typeof a.headers, name?: string) => fetch(a.url, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name ? 'tools/call' : 'tools/list', params: name ? { name, arguments: {} } : {} }),
    })
    const listed = await (await post(a.headers)).text()
    assert.match(listed, /first_tool/)
    assert.doesNotMatch(listed, /second_tool/)
    const called = await (await post(a.headers, 'first_tool')).text()
    assert.equal(called.match(/notifications\/tools\/list_changed/g)?.length, 1)
    assert.match(called, /first_tool/)
    assert.equal(await new Promise<number | undefined>((resolve, reject) => {
      request(a.url, { method: 'POST', headers: { ...a.headers, 'Content-Length': 16 * 1024 * 1024 + 1 } },
        res => { res.resume(); resolve(res.statusCode) }).on('error', reject).end()
    }), 413)
    a.finish()
    await first
    assert.equal((await post(a.headers)).status, 401)
    assert.match(await (await post(b.headers)).text(), /second_tool/)
    b.finish()
    await second
    assert.equal((await post(b.headers)).status, 401)
  })

  // The admin tool picker lists every tool by name, not the catalog's two entries.
  const picker = await openChatMcpBridge(admin, [...CHAT_SCOPES], null, { toolCatalog: false })
  const flat = createMcpServer({ requester: admin, source: 'llm-chat', scopes: [...CHAT_SCOPES], toolCatalog: false })
  const flatClient = new Client({ name: 'picker', version: '1' })
  try {
    const [a, b] = InMemoryTransport.createLinkedPair()
    await flat.connect(b)
    await flatClient.connect(a)
    const { slimToolSchema } = await import('../src/mcp/toolSchemaSlim')
    const expected = (await flatClient.listTools()).tools
    assert.equal(picker.tools.length, expected.length)
    for (const [i, tool] of expected.entries()) {
      assert.deepEqual(picker.tools[i].function.parameters, slimToolSchema(tool.inputSchema), tool.name)
    }
    const names = picker.tools.map((tool) => tool.function.name)
    assert.ok(names.includes('list_audio_projects'))
    assert.ok(names.includes('submit_generation_job'))
    assert.ok(!names.includes(CATALOG_OPEN_TOOL) && !names.includes(CATALOG_RUN_TOOL))
    assert.equal(picker.catalogTools.size, 0)
  } finally {
    await flatClient.close()
    await flat.close()
    await picker.close()
  }

  assert.deepEqual(unwrapCatalogCall(CATALOG_RUN_TOOL, { tool: 'order_audio', arguments: { count: 1 } }), { tool: 'order_audio', arguments: { count: 1 } })
  assert.deepEqual(unwrapCatalogCall('offer_choices', { a: 1 }), { tool: 'offer_choices', arguments: { a: 1 } })
})

test('the tool catalog pages complete schemas and retains a single oversized definition', async () => {
  const { McpServer } = await import('@modelcontextprotocol/server')
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
  const { z } = await import('zod')
  const { createToolCatalog } = await import('../src/mcp/toolCatalog')
  const server = new McpServer({ name: 'catalog-test', version: '1' })
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown
  const catalog = createToolCatalog(server, (args) => { register(...args) })
  const descriptions = Array.from({ length: 11 }, (_, index) => `${index}:` + 'schema'.repeat(index === 0 ? 3000 : 700))
  descriptions.forEach((description, index) => catalog.add(`tool_${index}`, 'files', [
    `tool_${index}`, { description: 'Read a test document.', inputSchema: z.object({ text: z.string().describe(description) }) },
    async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  ]))
  catalog.install()
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'catalog-test-client', version: '1' })
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const contents = (await client.listTools()).tools.find(tool => tool.name === 'open_tools')!.description
    assert.match(contents!, /tool_0, tool_1, tool_2, \+8 more/)
    const open = async (args: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'open_tools', arguments: args })
      return JSON.parse((result.content as Array<{ text: string }>)[0].text)
    }
    for (const selection of [{ category: 'files' }, { query: 'test document' }]) {
      const summary = await open(selection)
      assert.equal(summary.tools.length, descriptions.length)
      assert.equal(summary.next_offset, undefined)
      assert.ok(summary.tools.every((tool: { input_schema?: unknown }) => !tool.input_schema))
    }
    assert.equal((await open({ query: 'tool_0', max_tokens: 12000 })).tools[0].input_schema, undefined)
    assert.equal((await open({ query: 'tool_3' })).tools[0].input_schema.properties.text.description, descriptions[3])
    assert.equal((await open({ category: 'files', offset: 1 })).tools[0].input_schema.properties.text.description, descriptions[1])
    assert.equal((await open({ tools: ['tool_0'], max_tokens: 12000 })).tools[0].input_schema.properties.text.description, descriptions[0])
    let args: Record<string, unknown> = { category: 'files', detail: 'schema', max_tokens: 12000 }
    const names: string[] = []
    let pages = 0
    for (;;) {
      const page = await open(args)
      pages += 1
      assert.ok(page.tools.length > 0)
      for (const tool of page.tools) {
        names.push(tool.name)
        assert.equal(tool.input_schema.properties.text.description, descriptions[Number(tool.name.slice(5))])
      }
      if (page.next_offset === undefined) break
      assert.equal(page.next_offset, names.length)
      args = page.continue_with
      assert.ok(pages <= descriptions.length, 'paging must make progress')
    }
    assert.ok(pages > 1)
    assert.deepEqual(names, descriptions.map((_, index) => `tool_${index}`))
  } finally {
    await client.close()
    await server.close()
  }
})

test('the tool catalog opens only the named tools, sends schemas without filler, and returns the definition with a blind failed call', async () => {
  const { McpServer } = await import('@modelcontextprotocol/server')
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
  const { z } = await import('zod')
  const { createToolCatalog } = await import('../src/mcp/toolCatalog')
  const server = new McpServer({ name: 'catalog-slim-test', version: '1' })
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown
  const catalog = createToolCatalog(server, (args) => { register(...args) })
  for (let index = 0; index < 11; index++) catalog.add(`tool_${index}`, 'files', [
    `tool_${index}`, { description: `Read test document ${index}. Format: a list of rows.`, inputSchema: z.object({ id: z.number().int().positive(), job: z.string().uuid().optional(), extra: z.record(z.string(), z.unknown()).optional(), name: z.string().min(1).max(40).optional() }) },
    async () => (index === 2 ? { isError: true, content: [{ type: 'text', text: 'Rows must be a list.' }] } : { content: [{ type: 'text', text: 'ok' }] }),
  ])
  catalog.install()
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'catalog-slim-test-client', version: '1' })
  const text = (result: { content?: unknown }) => (result.content as Array<{ type: string; text: string }>).map((part) => part.text).join('\n')
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const listed = (await client.listTools()).tools.find((tool) => tool.name === 'open_tools')
    assert.ok(!JSON.stringify(listed?.inputSchema).includes('besides'))

    const opened = JSON.parse(text(await client.callTool({ name: 'open_tools', arguments: { category: 'files', tools: ['tool_1'] } })))
    assert.deepEqual(opened.tools.map((tool: { name: string }) => tool.name), ['tool_1'], 'a named tool narrows its category')
    const schema = opened.tools[0].input_schema
    assert.equal(schema.$schema, undefined)
    assert.deepEqual(schema.properties.id, { type: 'integer', exclusiveMinimum: 0 }, 'no safe-integer ceiling')
    assert.deepEqual(schema.properties.job, { type: 'string', format: 'uuid' }, 'no pattern beside the uuid format')
    assert.deepEqual(schema.properties.extra, { type: 'object' }, 'a free-form object is just an object')
    assert.deepEqual(schema.properties.name, { type: 'string', minLength: 1, maxLength: 40 }, 'real limits stay')
    assert.deepEqual(schema.required, ['id'])

    const nothing = await client.callTool({ name: 'open_tools', arguments: { tool: 'tool_1' } })
    assert.ok(nothing.isError && text(nothing).includes('"tools"'), 'a wrong key is answered with the right one')

    const summary = JSON.parse(text(await client.callTool({ name: 'open_tools', arguments: { category: 'files', max_tokens: 600 } })))
    assert.equal(summary.tools.length, 11)
    assert.ok(!summary.tools[2].input_schema)
    const blind = await client.callTool({ name: 'run_tool', arguments: { tool: 'tool_2', arguments: { id: 1 } } })
    assert.ok(blind.isError && text(blind).includes('Rows must be a list.'))
    assert.ok(text(blind).includes('Definition of tool_2') && text(blind).includes('Format: a list of rows.'), 'a tool this reply never opened fails with its definition')
    const again = await client.callTool({ name: 'run_tool', arguments: { tool: 'tool_2', arguments: { id: 1 } } })
    assert.ok(again.isError && !text(again).includes('Definition of tool_2'), 'the definition is returned once')
    const wrong = await client.callTool({ name: 'run_tool', arguments: { tool: 'tool_1', arguments: { id: 'x' } } })
    assert.ok(wrong.isError && text(wrong).includes('Input schema of tool_1') && !text(wrong).includes('Definition of'), 'an opened tool gets its schema alone')
    assert.ok(!text(wrong).includes('$schema'))
  } finally {
    await client.close()
    await server.close()
  }
})

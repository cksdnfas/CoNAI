import './support/testTemp'
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'
import { ExternalApiProvider } from '../src/models/ExternalApiProvider'
import { acquireLlmRequestSlot, inBackground } from '../src/services/llmRequestScheduler'
import { foldBlockState } from '../src/services/codex-chat/chatBlockState'
import { ChatProfileStore } from '../src/services/codex-chat/chatProfiles'
import { normalizeChatStyle } from '../src/services/codex-chat/chatStyle'
import { CodexChatStore, type CodexChatMessageRecord, type CodexChatThreadRecord } from '../src/services/codex-chat/codexChatStore'
import { streamChatCompletion, type ChatCompletionMessage, type ChatCompletionTarget, type ChatCompletionTool } from '../src/services/codex-chat/llmChatCompletion'
import { buildChatMessages, buildChatPromptPreview, completeSummary, cutToolOutput, estimateMessagesTokens, fitChatContext, fitThreadSummary, groupTranscript, insertAtDepth, rawMessagesEstimate, resolveContextConfig, splitTurns, summaryTranscriptText, toCompletionMessages, wrapUpRequest } from '../src/services/codex-chat/llmChatContext'
import { applyGenerationOutcomes, generationOutcomeNote } from '../src/services/codex-chat/codexChatMedia'
import { addressLabelFilter, restatement, roundSeparator } from '../src/services/codex-chat/chatReplyText'
import { buildOpenAiGenerationFields, readLlmConnectionConfig, summaryGenerationOptions, thinkingIsOff } from '../src/services/llmGenerationOptions'
import { buildGroupLlmMessages } from '../src/services/codex-chat/groupChatContext'
import { ChatSummaryStore, renderSummary, type ChatSummarySegment } from '../src/services/codex-chat/chatMemory'
import { OwnedLorebookStore } from '../src/services/codex-chat/chatLorebookFiles'
import { parseChatFeatureInventory, chatFeatureOverrides, chatRuntimeArgs, chatTurnRestrictions, verifyChatRuntime } from '../src/services/codex-chat/codexChatRuntime'
import { declineServerRequest } from '../src/services/codex-chat/codexAppServerClient'
import { isolatedChatPreview } from '../../frontend/src/features/codex-chat/chat-preview'
import { describeChatWorkflowModule } from '../../shared/src/utils/chatWorkflow'
import { requireChatWorkflowInputs } from '../src/services/comfyui/comfyWorkflowInputs'
import { claudeChatArgs, claudeChatInput, verifyClaudeTools } from '../src/services/codex-chat/claudeChatCompletion'
import { claudeLoginUrl, claudeModelOptions } from '../src/services/claudeCli'
import { mockModelRows } from './modelRowMocks'

test('manual Codex compaction cancels a waiting instruction hook and releases the chat', { timeout: 30000 }, async (t) => {
  const fs = (await import('node:fs')).default
  const os = await import('node:os')
  const path = await import('node:path')
  const childProcess = (await import('node:child_process')).default
  const { EventEmitter } = await import('node:events')
  const { PassThrough } = await import('node:stream')
  const AdmZip = (await import('adm-zip')).default
  const { CodexAppServerClient } = await import('../src/services/codex-chat/codexAppServerClient')
  const { CodexChatService } = await import('../src/services/codex-chat/codexChatService')
  const { AuthAccount } = await import('../src/models/AuthAccount')
  const { AuthAccessControlService } = await import('../src/services/authAccessControlService')
  const { updateChatSettings } = await import('../src/services/codex-chat/chatSettings')
  const db = await import('../src/database/userSettingsDb')
  const runtime = await import('../src/services/plugins/pluginServerRuntime')
  const registry = await import('../src/services/plugins/pluginRegistry')
  const { subscribeToRuntimeEvents } = await import('../src/services/runtime-events/runtimeEventBus')
  db.initializeUserSettingsDb()
  updateChatSettings({ enabled: true })
  t.mock.method(AuthAccount, 'findById', (id: number) => ({ id, status: 'active', account_type: 'admin' }) as never)
  t.mock.method(AuthAccessControlService, 'resolveForAccountId', () => ({ permissionKeys: ['chat.use', 'chat.agent.use'] }))
  const requester = { accountId: 1, accountType: 'admin' as const }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-compact-auth-'))
  fs.writeFileSync(path.join(home, 'auth.json'), '{}')
  const previousHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  let running: Promise<unknown> | undefined
  t.after(async () => {
    await runtime.requestPluginServer('compact-test', { op: 'release' }, requester, {}).catch(() => {})
    await running?.catch(() => {})
    await runtime.closePluginServers()
    await CodexChatService.stopAllSessions('compaction regression complete')
    db.closeUserSettingsDb()
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  const features = new Set(['shell_tool', 'unified_exec', 'hooks', 'plugins', 'apps', 'code_mode_host', 'code_mode', 'browser_use', 'computer_use', 'multi_agent', 'image_generation', 'view_image', 'skill_mcp_dependency_install', 'skill_search', 'skip_host_skill_discovery'])
  t.mock.method(childProcess, 'spawn', (_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    setImmediate(() => {
      child.stdout.end(args.includes('features') ? [...features].map(name => `${name} stable false`).join('\n') : '[]')
      child.emit('close', 0)
    })
    return child
  })
  const calls: string[] = []
  t.mock.method(CodexAppServerClient, 'start', async (options: Parameters<typeof CodexAppServerClient.start>[0]) => {
    const client = Object.assign(new EventEmitter(), { whenExited: Promise.resolve(), close: () => {}, isAlive: true,
      request: async (method: string) => {
        calls.push(method)
        if (method === 'config/read') return { config: { approval_policy: 'never', sandbox_mode: 'read-only', web_search: 'disabled', project_doc_max_bytes: 0,
          features: chatFeatureOverrides(features), mcp_servers: { conai: { url: `http://127.0.0.1:${process.env.PORT || 1666}/mcp` } }, projects: { [options.cwd]: { trust_level: 'untrusted' } } } }
        if (method === 'mcpServerStatus/list') return { data: [{ name: 'conai' }] }
        if (method === 'model/list') return { data: [{ id: 'compact-model', isDefault: true }] }
        if (method === 'thread/resume' || method === 'thread/delete') return {}
        assert.equal(method, 'thread/compact/start')
        setImmediate(() => client.emit('notification', { method: 'turn/completed', params: { threadId: 'compact-memory', turn: { id: 'compact-turn', status: 'completed' } } }))
        return {}
      },
    })
    return client as unknown as Awaited<ReturnType<typeof CodexAppServerClient.start>>
  })
  const zip = new AdmZip()
  zip.addFile('plugin.json', Buffer.from(JSON.stringify({ apiVersion: 1, id: 'compact-test', name: 'Compaction test', version: '1.0.0', description: '', server: { entry: 'server.mjs' }, pages: [{ id: 'main', title: 'Test', entry: 'index.html', accepts: [], actions: [] }] })))
  zip.addFile('index.html', Buffer.from('<!doctype html><title>Test</title>'))
  zip.addFile('server.mjs', Buffer.from(`export function activate(conai) {
    let entered = false, cancelled = false, notify, release;
    conai.onRequest(({ body }) => {
      if (body.op === 'entered') return entered || new Promise(resolve => { notify = resolve; });
      if (body.op === 'cancelled') return cancelled;
      if (body.op === 'release') { release?.('unchanged'); return true; }
    });
    conai.hooks.on('chat.instructions', (_, { signal }) => new Promise((resolve, reject) => {
      release = resolve; entered = true; notify?.(true);
      signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, { once: true });
    }));
  }`))
  await registry.installPlugin(zip.toBuffer())
  const ready = new Promise<void>(resolve => {
    const unsubscribe = subscribeToRuntimeEvents(event => {
      if (event.name === 'plugin.server.changed' && runtime.pluginServerStatus('compact-test').state === 'ready') { unsubscribe(); resolve() }
    })
    t.after(unsubscribe)
  })
  runtime.startPluginServers()
  await registry.setPluginEnabled('compact-test', true)
  await ready
  const profile = ChatProfileStore.create({ name: 'Compact', engine: 'codex', mcpEnabled: false })
  const thread = CodexChatService.createThread(requester, profile.id)
  CodexChatStore.setCodexThreadId(thread.id, 'compact-memory')
  running = CodexChatService.compact(requester, thread.id)
  void running.catch(() => {})
  assert.equal(await runtime.requestPluginServer('compact-test', { op: 'entered' }, requester, {}), true)
  assert.equal(CodexChatService.isRunning(thread.id), true)
  await CodexChatService.interrupt(requester, thread.id)
  assert.equal(await runtime.requestPluginServer('compact-test', { op: 'cancelled' }, requester, {}), true)
  await assert.rejects(running, { name: 'AbortError' })
  assert.equal(CodexChatService.isRunning(thread.id), false)
  assert.ok(!calls.includes('thread/compact/start'))
  await CodexChatService.deleteThread(requester, thread.id)
  assert.equal(CodexChatStore.findThreadById(thread.id), undefined)
})

test('a stopped Codex compaction keeps the chat until its turn completes, so that completion cannot end the next reply', { timeout: 30000 }, async (t) => {
  const fs = (await import('node:fs')).default
  const os = await import('node:os')
  const path = await import('node:path')
  const childProcess = (await import('node:child_process')).default
  const { EventEmitter } = await import('node:events')
  const { PassThrough } = await import('node:stream')
  const { CodexAppServerClient } = await import('../src/services/codex-chat/codexAppServerClient')
  const { CodexChatService } = await import('../src/services/codex-chat/codexChatService')
  const { AuthAccount } = await import('../src/models/AuthAccount')
  const { AuthAccessControlService } = await import('../src/services/authAccessControlService')
  const { updateChatSettings } = await import('../src/services/codex-chat/chatSettings')
  const db = await import('../src/database/userSettingsDb')
  db.initializeUserSettingsDb()
  updateChatSettings({ enabled: true })
  t.mock.method(AuthAccount, 'findById', (id: number) => ({ id, status: 'active', account_type: 'admin' }) as never)
  t.mock.method(AuthAccessControlService, 'resolveForAccountId', () => ({ permissionKeys: ['chat.use', 'chat.agent.use'] }))
  const requester = { accountId: 1, accountType: 'admin' as const }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-compact-stop-'))
  fs.writeFileSync(path.join(home, 'auth.json'), '{}')
  const previousHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  t.after(async () => {
    await CodexChatService.stopAllSessions('compaction stop regression complete')
    db.closeUserSettingsDb()
    if (previousHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  const features = new Set(['shell_tool', 'unified_exec', 'hooks', 'plugins', 'apps', 'code_mode_host', 'code_mode', 'browser_use', 'computer_use', 'multi_agent', 'image_generation', 'view_image', 'skill_mcp_dependency_install', 'skill_search', 'skip_host_skill_discovery'])
  t.mock.method(childProcess, 'spawn', (_command: string, args: string[]) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true })
    setImmediate(() => {
      child.stdout.end(args.includes('features') ? [...features].map(name => `${name} stable false`).join('\n') : '[]')
      child.emit('close', 0)
    })
    return child
  })
  const interrupts: unknown[] = []
  let compactRequested!: () => void
  const requested = new Promise<void>(resolve => { compactRequested = resolve })
  let answerCompact!: () => void
  const answered = new Promise<void>(resolve => { answerCompact = resolve })
  let notify: ((method: string, turn: Record<string, unknown>) => void) | undefined
  t.mock.method(CodexAppServerClient, 'start', async (options: Parameters<typeof CodexAppServerClient.start>[0]) => {
    const client = Object.assign(new EventEmitter(), { whenExited: Promise.resolve(), close: () => {}, isAlive: true,
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === 'config/read') return { config: { approval_policy: 'never', sandbox_mode: 'read-only', web_search: 'disabled', project_doc_max_bytes: 0,
          features: chatFeatureOverrides(features), mcp_servers: { conai: { url: `http://127.0.0.1:${process.env.PORT || 1666}/mcp` } }, projects: { [options.cwd]: { trust_level: 'untrusted' } } } }
        if (method === 'mcpServerStatus/list') return { data: [{ name: 'conai' }] }
        if (method === 'model/list') return { data: [{ id: 'compact-model', isDefault: true }] }
        if (method === 'thread/resume') return {}
        if (method === 'turn/interrupt') { interrupts.push(params); return {} }
        if (method === 'thread/compact/start') {
          notify = (name, turn) => client.emit('notification', { method: name, params: { threadId: 'compact-memory', turn } })
          compactRequested()
          await answered
          return {}
        }
        assert.equal(method, 'turn/start')
        setImmediate(() => {
          client.emit('notification', { method: 'item/completed', params: { threadId: 'compact-memory', item: { id: 'reply', type: 'agentMessage', text: '답장' } } })
          client.emit('notification', { method: 'turn/completed', params: { threadId: 'compact-memory', turn: { id: 'reply-turn', status: 'completed' } } })
        })
        return { turn: { id: 'reply-turn' } }
      },
    })
    return client as unknown as Awaited<ReturnType<typeof CodexAppServerClient.start>>
  })
  const profile = ChatProfileStore.create({ name: 'Compact stop', engine: 'codex', mcpEnabled: false })
  const thread = CodexChatService.createThread(requester, profile.id)
  CodexChatStore.setCodexThreadId(thread.id, 'compact-memory')
  const running = CodexChatService.compact(requester, thread.id)
  void running.catch(() => {})
  await requested
  // Stopped while the start request is out, before Codex has named the compaction turn.
  await CodexChatService.interrupt(requester, thread.id)
  assert.deepEqual(interrupts, [])
  notify!('turn/started', { id: 'compact-turn' })
  assert.deepEqual(interrupts, [{ threadId: 'compact-memory', turnId: 'compact-turn' }], 'the turn is interrupted as soon as Codex names it')
  answerCompact()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(CodexChatService.isRunning(thread.id), true, 'the chat stays held until the compaction turn completes')
  await assert.rejects(CodexChatService.sendMessage(requester, thread.id, '안녕', () => {}), { status: 409 })
  notify!('turn/completed', { id: 'compact-turn', status: 'interrupted' })
  await assert.rejects(running, { name: 'AbortError' })
  assert.equal(CodexChatService.isRunning(thread.id), false)
  const reply = await CodexChatService.sendMessage(requester, thread.id, '안녕', () => {})
  assert.equal(reply.status, 'completed')
  assert.equal(reply.content, '답장')
})

test('room history fits the profile budget and quotes match a full history without loading it', async t => {
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
  const { McpServer } = await import('@modelcontextprotocol/server')
  const { registerChatRoomTools } = await import('../src/mcp/tools/chatRoomTools')
  const { registerChatReply } = await import('../src/services/codex-chat/chatReplyRegistry')
  const { buildReplyContext } = await import('../src/services/codex-chat/chatReplyContext')
  const db = await import('../src/database/userSettingsDb')
  db.initializeUserSettingsDb()
  t.after(() => db.closeUserSettingsDb())
  const profile = ChatProfileStore.create({ name: 'History', engine: 'codex', toolOutputLimit: 2000 })
  const threadId = CodexChatStore.createThread(null, 'History', 'codex', profile.id)
  const add = (content: string, tool_calls: CodexChatMessageRecord['tool_calls'] = []) => CodexChatStore.addMessage({
    thread_id: threadId, role: tool_calls.length ? 'assistant' : 'user', content, tool_calls, status: 'completed', error: null,
  })
  const call = { id: 'one', tool: 'posts_read', status: 'completed' as const, arguments: { post_id: 1 }, summary: 'ok', historyIds: [], compositeHashes: [] }
  add('earlier')
  const long = add('"\\\n🎵'.repeat(800))
  const target = add('target', [call, { ...call, id: 'two', arguments: { text: 'a'.repeat(5000) }, summary: null, output: 'b'.repeat(5000) }])
  add('middle'.repeat(500))
  const latest = add('latest')
  const routing = { recipients: ['user' as const], replyTo: { messageId: target, role: 'assistant' as const, speakerProfileId: profile.id, speakerName: profile.name, alternative: 0, excerpt: 'target' } }
  const messages = CodexChatStore.listMessages(threadId)
  t.mock.method(CodexChatStore, 'listMessages', () => assert.fail('full history load'))
  for (const kind of ['direct', 'group'] as const) {
    const chatContext: import('@conai/shared').ChatExecutionContext = { threadId, profileId: profile.id, kind, replyId: 'history-budget' }
    const close = registerChatReply(chatContext, new AbortController().signal, () => routing)
    const server = new McpServer({ name: 'room', version: '1' })
    registerChatRoomTools(server, { scopes: [], source: 'llm-chat', chatContext })
    const client = new Client({ name: 'room-test', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      const invoke = async (name: string, args: Record<string, unknown>, limit?: number) => {
        const response = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
        const text = response.content[0].text
        assert.notEqual(response.isError, true, text)
        if (limit) assert.ok(text.length <= limit, String(text.length))
        return JSON.parse(text)
      }
      const quote = await invoke('chat_reply_to', { message_id: target })
      assert.equal(quote.context, buildReplyContext(messages, routing, { group: kind === 'group' }))
      if (kind === 'group') continue
      const [plain] = await invoke('room_history_read', { message_id: target, before: 0 }, profile.toolOutputLimit)
      assert.equal(plain.text, 'target')
      assert.ok(!('tools' in plain) && !('omitted_messages' in plain))
      const history = await invoke('room_history_read', { message_id: target, after: 2, tools: true }, profile.toolOutputLimit)
      assert.deepEqual(history.map((item: { id: number }) => item.id), [target, latest])
      assert.equal(history[0].omitted_messages, 3)
      const [small, large] = history[0].tools
      assert.deepEqual(small.arguments, call.arguments)
      assert.ok(large.arguments.truncated && JSON.stringify(large.arguments).length <= 600 && large.result.length <= 600)
      chatContext.knowledgeOutputLimit = 500
      const [excerpt] = await invoke('room_history_read', { message_id: long }, 500)
      assert.equal(excerpt.id, long)
      assert.ok(excerpt.text.endsWith('…') && excerpt.text.length > 1)
      const [compact] = await invoke('room_history_read', { message_id: target, before: 0, tools: true }, 500)
      assert.equal(compact.text, 'target')
      assert.ok(compact.omitted_tools > 0)
    } finally { close(); await client.close(); await server.close() }
  }
})

test('Claude chat rejects unexpected host tools, keeps vision data and restricts OAuth links', () => {
  const tools = [{ type: 'function' as const, function: { name: 'search_images', parameters: { type: 'object' } } }]
  assert.doesNotThrow(() => verifyClaudeTools(['mcp__conai__search_images', 'EndConversation'], tools))
  for (const inventory of [null, ['Bash'], ['Read'], ['Agent'], ['mcp__external__search'], ['mcp__conai__delete_images']]) assert.throws(() => verifyClaudeTools(inventory, tools), /격리/)
  const args = claudeChatArgs('sonnet', 'system.txt', 'mcp.json', 4)
  assert.equal(args[args.indexOf('--tools') + 1], '')
  assert.equal(args[args.indexOf('--setting-sources') + 1], '')
  assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config') && args.includes('--disable-slash-commands'))
  assert.ok(!args.includes('--bare') && !args.includes('--dangerously-skip-permissions'))
  const xhigh = claudeChatArgs('opus', 'system.txt', 'mcp.json', 4, 'xhigh')
  assert.equal(xhigh[xhigh.indexOf('--effort') + 1], 'xhigh')
  assert.ok(!claudeChatArgs('opus', 'system.txt', 'mcp.json', 4, 'none').includes('--effort'))
  const input = JSON.parse(claudeChatInput([{ role: 'system', content: 'private instructions' }, { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } }] }]))
  assert.equal(input.message.content[1].source.data, 'YQ==')
  assert.ok(!input.message.content[0].text.includes('private instructions'))
  assert.throws(() => claudeChatInput([{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://127.0.0.1/private' } }] }]), /인라인/)
  assert.equal(claudeLoginUrl('Open https://claude.ai/oauth/authorize?state=abc'), 'https://claude.ai/oauth/authorize?state=abc')
  assert.equal(claudeLoginUrl('Open https://claude.com/cai/oauth/authorize?state=abc'), 'https://claude.com/cai/oauth/authorize?state=abc')
  assert.equal(claudeLoginUrl('https://claude.ai.attacker.test/oauth/authorize'), null)
  assert.equal(claudeLoginUrl('https://attacker.test/oauth/authorize'), null)
  assert.deepEqual(claudeModelOptions([
    { value: 'default', displayName: 'Default (recommended)', resolvedModel: 'claude-opus-5-5' },
    { value: 'opus', displayName: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'max', 3] },
    { value: 'claude-haiku-4-5-20251001' },
    { value: '' }, null,
  ]), [
    { id: 'opus', label: 'Opus 5.5', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'max'] },
    { id: 'claude-haiku-4-5-20251001', label: 'claude-haiku-4-5-20251001', resolvedModel: 'claude-haiku-4-5-20251001', supportedEffortLevels: [] },
  ])
  assert.deepEqual(claudeModelOptions(undefined), [])
})

// These requests run without a settings database: their chats have no lorebooks of their own.
mock.method(OwnedLorebookStore, 'chatBookOf', () => null)
mock.method(OwnedLorebookStore, 'threadLinks', () => [])

test('chat runtime fails closed on unknown host capabilities, invalid inventories and inherited MCP', async () => {
  const features = parseChatFeatureInventory(['shell_tool', 'unified_exec', 'hooks', 'plugins', 'apps', 'code_mode_host', 'code_mode', 'browser_use', 'computer_use', 'multi_agent', 'image_generation', 'view_image', 'skill_mcp_dependency_install', 'skip_host_skill_discovery', 'future_host_tool', 'guarded', 'guarded.shadow_enabled'].map((name) => `${name} stable true`).concat('skill_search removed false').join('\n'))
  assert.throws(() => parseChatFeatureInventory(''), /cannot enforce/)
  assert.throws(() => parseChatFeatureInventory('shell_tool ??? true'), /could not be verified/)
  assert.equal(chatFeatureOverrides(features).future_host_tool, false)
  assert.equal(chatFeatureOverrides(features).skip_host_skill_discovery, true)
  // MCP tools are only reachable through code mode: turning it off silently removes every CoNAI tool.
  assert.equal(chatFeatureOverrides(features).code_mode_host, true)
  assert.equal(chatFeatureOverrides(features).code_mode, false)
  assert.equal(chatFeatureOverrides(features).shell_tool, false)
  // As flags: `-c features={…}` refuses names the CLI itself lists. A removed one is not passed at all.
  assert.match(chatRuntimeArgs(features, 'private-work', '1666').join(' '), /--disable future_host_tool .*--disable guarded\.shadow_enabled/)
  assert.match(chatRuntimeArgs(features, 'private-work', '1666').join(' '), /--enable code_mode_host/)
  // An optional MCP server that is slow to connect is left out of the turn, and the model answers that it has no tools.
  assert.match(chatRuntimeArgs(features, 'private-work', '1666').join(' '), /mcp_servers=\{conai=\{[^}]*required=true/)
  assert.doesNotMatch(chatRuntimeArgs(features, 'private-work', '1666').join(' '), /skill_search/)
  assert.throws(() => chatRuntimeArgs(features, 'private-work', '1666/injected'), /port/)
  assert.deepEqual(chatTurnRestrictions('private-work'), { cwd: 'private-work', approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } })
  assert.equal(declineServerRequest('item/commandExecution/requestApproval').result !== undefined, true)
  assert.equal(declineServerRequest('item/fileChange/requestApproval').result !== undefined, true)
  assert.equal(declineServerRequest('unknown/host/request').error?.code, -32601)
  const config = { approval_policy: 'never', sandbox_mode: 'read-only', web_search: 'disabled', project_doc_max_bytes: 0, features: chatFeatureOverrides(features), mcp_servers: { conai: { url: 'http://127.0.0.1:1666/mcp' } }, projects: { 'private-work': { trust_level: 'untrusted' } } }
  const client = (configuration: unknown, pages: unknown[]) => ({ request: async (method: string) => method === 'config/read' ? { config: configuration } : pages.shift() }) as never
  await assert.doesNotReject(verifyChatRuntime(client(config, [{ data: [{ name: 'conai' }], nextCursor: null }]), features, 'private-work', '1666'))
  // Codex reads a switch with its own settings back as a table; one left on there still fails closed.
  const { guarded: _on, 'guarded.shadow_enabled': _shadow, ...flat } = config.features
  const nested = (guarded: unknown) => client({ ...config, features: { ...flat, guarded } }, [{ data: [{ name: 'conai' }], nextCursor: null }])
  await assert.doesNotReject(verifyChatRuntime(nested({ enabled: false, shadow_enabled: false }), features, 'private-work', '1666'))
  await assert.rejects(verifyChatRuntime(nested({ enabled: false, shadow_enabled: true }), features, 'private-work', '1666'), /restriction/)
  await assert.rejects(verifyChatRuntime(nested({ shadow_enabled: false }), features, 'private-work', '1666'), /restriction/)
  // A turn re-reads the configuration only (the MCP inventory handshake is done once per session), still failing closed.
  let listed = 0
  const counting = { request: async (method: string) => { if (method === 'config/read') return { config }; listed += 1; return { data: [{ name: 'conai' }], nextCursor: null } } } as never
  await assert.doesNotReject(verifyChatRuntime(counting, features, 'private-work', '1666', false))
  assert.equal(listed, 0)
  await assert.rejects(verifyChatRuntime(client({ ...config, features: { ...config.features, shell_tool: true } }, []), features, 'private-work', '1666', false), /restriction/)
  await assert.rejects(verifyChatRuntime(client({ ...config, features: { ...config.features, shell_tool: true } }, []), features, 'private-work', '1666'), /restriction/)
  await assert.rejects(verifyChatRuntime(client({ ...config, mcp_servers: { conai: { ...config.mcp_servers.conai, command: 'host-tool' } } }, []), features, 'private-work', '1666'), /not isolated/)
  await assert.rejects(verifyChatRuntime(client(config, [{ data: [{ name: 'conai' }], nextCursor: 'second' }, { data: [{ name: 'external-host-tool' }], nextCursor: null }]), features, 'private-work', '1666'), /unexpected MCP/)
  await assert.rejects(verifyChatRuntime(client(config, [{ data: 'invalid' }]), features, 'private-work', '1666'), /unexpected MCP/)
})

test('generated HTML preview has a trusted network-denying CSP before all untrusted markup', () => {
  const untrusted = '<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body><script>fetch("http://localhost:1666/private")</script></body></html>'
  const document = isolatedChatPreview(untrusted)
  assert.ok(document.indexOf("connect-src 'none'") < document.indexOf(untrusted))
  for (const directive of ["frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "script-src 'none'"]) assert.ok(document.includes(directive))
  assert.ok(document.endsWith(untrusted))
})

test('chat cannot fill or wire exact code/path controls while ordinary prompt inputs remain available', () => {
  const module = describeChatWorkflowModule({ id: 1, name: 'Protected controls', engine_type: 'system', version: 1, template_defaults: {}, exposed_inputs: [
    { key: 'code', label: 'Program', data_type: 'text' }, { key: 'prompt', label: 'Prompt', data_type: 'text' },
  ], output_ports: [] })
  assert.equal(module.fields.find((field) => field.key === 'code')?.editable, false)
  assert.equal(module.inputs.find((field) => field.key === 'code')?.connectable, false)
  assert.equal(module.fields.find((field) => field.key === 'prompt')?.editable, true)
  const context = { source: 'llm-chat' as const, scopes: [] }
  const fields = [{ id: 'code', label: 'Program', type: 'text' as const, jsonPath: '1.inputs.value' }, { id: 'prompt', label: 'Prompt', type: 'text' as const, jsonPath: '2.inputs.text' }]
  assert.throws(() => requireChatWorkflowInputs(context, fields, { code: 'must not execute' }), /protected workflow input/)
  assert.doesNotThrow(() => requireChatWorkflowInputs(context, fields, { prompt: 'ordinary image request' }))
  const definition = { id: 2, name: 'User module', version: 1, template_defaults: {}, exposed_inputs: [], output_ports: [], internal_fixed_values: { operation_key: 'system.constant_text' } }
  for (const engine_type of ['comfyui', 'custom_js', 'minimax']) {
    assert.equal(describeChatWorkflowModule({ ...definition, engine_type }).family, undefined, 'user modules and Director cannot be folded into built-in families')
  }
  assert.equal(describeChatWorkflowModule({ ...definition, engine_type: 'system', authoring_source: 'manual', external_key: null }).family, undefined, 'a manual user clone is not a seeded builtin')
})

const target: ChatCompletionTarget = {
  providerName: 'test', displayName: 'Test', endpoint: 'http://unused.invalid/chat/completions',
  apiKey: null, model: 'test', generation: {}, promptCacheMarks: false,
}

test('JSON fallback delivers text and reasoning once and preserves tool calls and usage', async (t) => {
  let thought = 'reason'
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: 'answer', reasoning_content: thought, tool_calls: [{ id: 'call1', type: 'function', function: { name: 'read', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 42 },
  }))
  const content: string[] = []
  const reasoning: string[] = []
  const result = await streamChatCompletion({ target, messages: [], signal: new AbortController().signal, onContent: (text) => content.push(text), onReasoning: (text) => reasoning.push(text) })
  assert.deepEqual(content, ['answer'])
  assert.deepEqual(reasoning, ['reason'])
  assert.equal(result.content, 'answer')
  assert.equal(result.toolCalls[0].function.name, 'read')
  assert.equal(result.finishReason, 'tool_calls')
  assert.equal(result.promptTokens, 42)
  thought = 'Repeated reasoning. '.repeat(60)
  const guarded = await streamChatCompletion({ target, messages: [], signal: new AbortController().signal, stopLoops: true })
  assert.equal(guarded.finishReason, 'repetition')
  assert.equal(guarded.content, 'answer')
  assert.equal(guarded.reasoning, '')
  assert.deepEqual(guarded.toolCalls, [])
})

test('SSE text is delivered once without JSON fallback duplication', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }))
  const chunks: string[] = []
  const result = await streamChatCompletion({ target, messages: [], signal: new AbortController().signal, onContent: (text) => chunks.push(text) })
  assert.deepEqual(chunks, ['hello', ' world'])
  assert.equal(result.content, chunks.join(''))
})

test('an SSE provider error cancels its open body before releasing the connection slot', async (t) => {
  let cancelled = false
  let signal!: AbortSignal
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    signal = init.signal as AbortSignal
    const body = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"error":{"message":"broken","status":503}}\n\n')) },
      cancel() { cancelled = true },
    })
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
  })
  await assert.rejects(streamChatCompletion({ target, messages: [], signal: new AbortController().signal, retry: false }), /broken/)
  assert.equal(signal.aborted, true)
  assert.equal(cancelled, true)
  const release = await acquireLlmRequestSlot('test', 1, AbortSignal.timeout(1000))
  release()
})

test('a transient stream error after displayed output never resends the request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"message":"unavailable","status":503}}\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  const chunks: string[] = []
  await assert.rejects(streamChatCompletion({ target, messages: [], signal: new AbortController().signal, onContent: (text) => chunks.push(text) }), /unavailable/)
  assert.deepEqual(chunks, ['partial'])
  assert.equal(fetch.mock.callCount(), 1)
})

test('cache fallback keeps one deadline and releases the connection slot on timeout', async (t) => {
  const signals: AbortSignal[] = []
  t.mock.method(console, 'warn', () => {})
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const signal = init.signal as AbortSignal
    signals.push(signal)
    if (signals.length === 1) return new Response('unsupported cache marks', { status: 400 })
    return new Promise<Response>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  await assert.rejects(streamChatCompletion({ target: { ...target, timeoutMs: 25, promptCacheMarks: true }, messages: [], signal: new AbortController().signal }), { name: 'TimeoutError' })
  assert.equal(signals.length, 2)
  assert.equal(signals[0], signals[1])
  const release = await acquireLlmRequestSlot('test', 1, AbortSignal.timeout(1000))
  release()
})

test('connection slots span callers, remove cancelled waiters and release idempotently', async () => {
  const releaseFirst = await acquireLlmRequestSlot('slots', 1)
  let secondStarted = false
  const second = acquireLlmRequestSlot('slots', 1).then((release) => { secondStarted = true; return release })
  const controller = new AbortController()
  const cancelled = assert.rejects(acquireLlmRequestSlot('slots', 1, controller.signal), { name: 'AbortError' })
  controller.abort()
  await cancelled
  assert.equal(secondStarted, false)
  const otherRelease = await acquireLlmRequestSlot('other-connection', 1)
  otherRelease()
  releaseFirst()
  releaseFirst()
  const releaseSecond = await second
  releaseSecond()
  const finalRelease = await acquireLlmRequestSlot('slots', 1)
  finalRelease()
})

test('a waiting reply goes ahead of waiting background work on the same connection', async () => {
  const releaseFirst = await acquireLlmRequestSlot('priority', 1)
  const order: string[] = []
  const take = (name: string) => (release: () => void) => { order.push(name); release() }
  const chores = [inBackground(() => acquireLlmRequestSlot('priority', 1)).then(take('summary')), inBackground(() => acquireLlmRequestSlot('priority', 1)).then(take('status'))]
  const replies = [acquireLlmRequestSlot('priority', 1).then(take('reply')), acquireLlmRequestSlot('priority', 1).then(take('judge'))]
  releaseFirst()
  await Promise.all([...chores, ...replies])
  assert.deepEqual(order, ['reply', 'judge', 'summary', 'status'])
})

test('cancelled queued chat never starts an HTTP request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}))
  const release = await acquireLlmRequestSlot('test', 1)
  const controller = new AbortController()
  const rejected = assert.rejects(streamChatCompletion({ target, messages: [], signal: controller.signal }), { name: 'AbortError' })
  controller.abort()
  await rejected
  release()
  assert.equal(fetch.mock.callCount(), 0)
})

test('image budget does not tokenize base64 transport bytes as text', () => {
  const estimate = (length: number) => rawMessagesEstimate([{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${'A'.repeat(length)}` } }] }])
  assert.equal(estimate(1000), estimate(100000))
  assert.ok(estimate(1000) > 0)
})

test('multiple status fences share the reply-start value for turn limits', (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: 'Character' })
  // Resolved profiles carry linked shared blocks; draft() no longer accepts inline blocks.
  profile.style = normalizeChatStyle({ blocks: [{ key: 'status', enabled: true, template: '{{hp}}', example: '{"hp":20}', fields: [{ name: 'hp', step: 5, min: 0, max: 100 }] }] })
  const messages = [
    { id: 1, role: 'assistant' as const, content: '```status\n{"hp":100}\n```\n\n```status\n{"hp":100}\n```' },
    { id: 2, role: 'assistant' as const, content: '```status\n{"hp":0}\n```' },
  ]
  assert.equal(foldBlockState(profile, messages.slice(0, 1), [])?.state.status.hp, 25)
  assert.equal(foldBlockState(profile, messages, [])?.state.status.hp, 20)
  assert.equal(foldBlockState(profile, messages, [{ id: 'edit', key: 'status', afterMessageId: 1, data: { hp: 80 }, at: '' }])?.state.status.hp, 75)
})

test('summary includes tool schema cost before old turns leave the request', async (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: 'Character', contextTurns: 50, maxTokens: 100, summaryEnabled: true, summaryTriggerTurns: 1, mcpEnabled: true })
  const thread = { id: 123, account_id: null, user_profile_id: null, context_turns: null, max_tokens: null, summary_enabled: null, summary: null, summary_until_message_id: null, context_revision: 0, block_edits: null, author_note: null, author_note_depth: null } as CodexChatThreadRecord
  const messages = Array.from({ length: 21 }, (_, index) => ({ id: index + 1, role: index % 2 === 0 ? 'user' : 'assistant', content: `message-${index + 1}: ${'a'.repeat(400)}`, tool_calls: [] })) as unknown as CodexChatMessageRecord[] // intentionally partial records: only the fields the context builders read
  const tools: ChatCompletionTool[] = [{ type: 'function', function: { name: 'read', description: 'schema '.repeat(1800), parameters: {} } }]
  const full = buildChatMessages({ profile, thread, messages, config: resolveContextConfig(thread, profile), tools })
  profile.contextTokens = estimateMessagesTokens(profile.id, full, tools) + 100 - 500
  t.mock.method(CodexChatStore, 'findThreadById', () => thread)
  t.mock.method(CodexChatStore, 'setSummaryError', () => {})
  t.mock.method(CodexChatStore, 'outputTokenLimit', (_id: number, fallback: number | null) => thread.max_tokens ?? fallback)
  t.mock.method(CodexChatStore, 'countSummaryItems', (_source: unknown, after: number) => splitTurns(messages.filter(message => message.id > after)).length)
  t.mock.method(CodexChatStore, 'listSummaryPage', (_source: unknown, after: number, count: number) => splitTurns(messages.filter(message => message.id > after)).slice(0, count).flat())
  t.mock.method(CodexChatStore, 'readLoreTiming', () => ({ messages, messageCount: messages.length }))
  t.mock.method(CodexChatStore, 'listBlockMessages', () => messages)
  const segments: ChatSummarySegment[] = []
  t.mock.method(ChatSummaryStore, 'list', () => segments)
  t.mock.method(ChatSummaryStore, 'addSegment', (_id: number, segment: { from: number; until: number; content: string }, revision: number) => {
    assert.equal(revision, thread.context_revision)
    segments.push({ id: segments.length + 1, thread_id: thread.id, level: 0, from_message_id: segment.from, until_message_id: segment.until, content: segment.content, backed: 1, created_date: '', updated_date: '' })
    thread.summary = renderSummary(segments)
    thread.summary_until_message_id = segment.until
    thread.context_revision += 1
    return true
  })
  t.mock.method(ExternalApiProvider, 'findByName', () => ({ provider_name: 'test', display_name: 'Test', is_enabled: true, provider_type: 'llm_openai_compatible', base_url: 'http://unused.invalid', additional_config: {} }))
  t.mock.method(ExternalApiProvider, 'getDecryptedKey', () => null)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ choices: [{ message: { content: 'summary' }, finish_reason: 'stop' }] }))
  await fitThreadSummary(thread.id, profile, messages, new AbortController().signal, tools)
  assert.ok((thread.summary_until_message_id ?? 0) > 0)
  const sent = buildChatMessages({ profile, thread, messages, config: resolveContextConfig(thread, profile), tools })
  for (const message of messages.filter((entry) => entry.id > thread.summary_until_message_id!)) {
    assert.ok(JSON.stringify(sent).includes(`message-${message.id}:`), `unsummarized message ${message.id} was dropped`)
  }
  assert.ok(estimateMessagesTokens(profile.id, sent, tools) + 100 <= profile.contextTokens)
})

test('group history fits the member token budget while retaining the latest message', (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: 'Character', maxTokens: 100 }, 7)
  const thread = { id: 456, account_id: null, user_profile_id: null, profile_id: 7, title: 'Room', block_edits: null, author_note: null, author_note_depth: null } as CodexChatThreadRecord
  const messages = Array.from({ length: 15 }, (_, index) => ({ id: index + 1, role: 'user', content: `message-${index + 1}: ${'a'.repeat(400)}`, tool_calls: [] })) as unknown as CodexChatMessageRecord[] // intentionally partial records: only the fields the context builders read
  const params = { profile, thread, members: [profile], messages, windowLimit: 20, withTools: false as const, tools: [], maxTokens: 100 }
  const full = buildGroupLlmMessages(params)
  profile.contextTokens = estimateMessagesTokens(profile.id, full) + 100 - 600
  const fitted = buildGroupLlmMessages(params)
  assert.ok(estimateMessagesTokens(profile.id, fitted) + 100 <= profile.contextTokens)
  assert.ok(JSON.stringify(fitted).includes('message-15:'))
  assert.ok(!JSON.stringify(fitted).includes('message-1:'))
  const extraTokens = 600
  let estimatedTokens = 0
  const withPictures = buildGroupLlmMessages({ ...params, extraTokens, onMeta: (meta) => { estimatedTokens = meta.estimatedTokens } })
  assert.ok(estimateMessagesTokens(profile.id, withPictures) + 100 + extraTokens <= profile.contextTokens)
  assert.ok(JSON.stringify(withPictures).includes('message-15:'))
  assert.ok(withPictures.length <= fitted.length)
  assert.equal(estimatedTokens, estimateMessagesTokens(profile.id, withPictures) + extraTokens)
})

test('prompt preview uses the same author note and block state as a new direct request', (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: 'Character', authorNote: 'Keep the scene short.' })
  profile.style = normalizeChatStyle({ blocks: [{ key: 'status', enabled: true, template: '{{hp}}', example: '{"hp":20}' }] })
  const thread = { id: 789, account_id: null, user_profile_id: null, context_turns: null, max_tokens: null, summary_enabled: null, summary: null, summary_until_message_id: null, block_edits: null, author_note: null, author_note_depth: null } as CodexChatThreadRecord
  const preview = buildChatPromptPreview(profile, [])
  const actual = buildChatMessages({ profile, thread, messages: [], config: resolveContextConfig(thread, profile), tools: [] })
  assert.deepEqual(preview, actual)
  assert.ok(JSON.stringify(preview).includes('Keep the scene short.'))
  assert.ok(JSON.stringify(preview).includes('Current state'))
})

test('tool calls a server left in the reply text are recovered only for offered tools', async () => {
  const { parseTextToolCalls, recoverTextToolCalls, textToolCallFilter } = await import('../src/services/codex-chat/textToolCalls')
  const fn = (name: string, properties: Record<string, unknown> = {}) => ({ type: 'function' as const, function: { name, parameters: { type: 'object', properties } } })
  const available = { tools: [fn('search_images', { query: { type: 'string' }, limit: { type: 'number' } }), fn('run_tool')], catalogued: new Set(['submit_generation_job']) }
  const qwen = 'Submitting now.\n\n&lt;tool_call>\n&lt;function=submit_generation_job>\n&lt;parameter=service_type>\nnovelai\n&lt;/parameter>\n&lt;parameter=request_payload>\n{"prompt": "forest", "n_samples": 1}\n&lt;/parameter>\n&lt;/function>\n&lt;/tool_call>'
  const parsed = parseTextToolCalls(qwen, available)!
  assert.equal(parsed.text, 'Submitting now.')
  assert.equal(parsed.calls[0].function.name, 'run_tool', 'a catalogued tool goes through run_tool')
  assert.deepEqual(JSON.parse(parsed.calls[0].function.arguments), { tool: 'submit_generation_job', arguments: { service_type: 'novelai', request_payload: { prompt: 'forest', n_samples: 1 } } })
  const hermes = parseTextToolCalls('<tool_call>{"name": "search_images", "arguments": {"query": "42", "limit": 5}}</tool_call>', available)!
  assert.deepEqual(JSON.parse(hermes.calls[0].function.arguments), { query: '42', limit: 5 })
  const xml = parseTextToolCalls('<function=search_images><parameter=query>42</parameter><parameter=limit>5</parameter></function>', available)!
  assert.deepEqual(JSON.parse(xml.calls[0].function.arguments), { query: '42', limit: 5 }, 'string parameters stay strings, others are read as JSON')
  const spaced = '<tool_call> <function=chat_reply_to> <parameter=message_id> 89 </parameter> <parameter=to> ["user"] </parameter> </function> </tool_call>'
  for (const markup of [spaced, spaced.replace(/</g, '&lt;').replace(/>/g, '&gt;')]) {
    const reply = parseTextToolCalls(markup, { tools: [fn('chat_reply_to')], catalogued: new Set() })!
    assert.equal(reply.text, '')
    assert.deepEqual(JSON.parse(reply.calls[0].function.arguments), { message_id: 89, to: ['user'] })
  }
  assert.equal(parseTextToolCalls('<tool_call>{"name": "delete_files", "arguments": {}}</tool_call>', available), null, 'a tool this request does not offer never runs')
  const unavailable = '<tool_call> <function=chat_reply_to> <parameter=message_id> 89 </parameter> </function> </tool_call>'
  assert.deepEqual(recoverTextToolCalls(unavailable, { text: unavailable, marked: true }, available, true), { text: '', tail: '', calls: [] }, 'unavailable markup is stripped, never executed or stored as speech')
  assert.equal(parseTextToolCalls('Example:\n```xml\n<tool_call>{"name": "search_images", "arguments": {}}</tool_call>\n```', available), null, 'a call inside a code block is an example')

  const shown: string[] = []
  const filter = textToolCallFilter((text) => shown.push(text))
  for (const chunk of ['Submitting', ' now.\n\n&lt;tool', '_call>\n&lt;function=search_images>', '&lt;/function>&lt;/tool_call>']) filter.push(chunk)
  assert.equal(shown.join(''), 'Submitting now.\n\n', 'the markup never streams out')
  const text = 'Submitting now.\n\n&lt;tool_call>\n&lt;function=search_images>&lt;/function>&lt;/tool_call>'
  const recovered = recoverTextToolCalls(text, filter.end(), available)!
  assert.equal(recovered.text, 'Submitting now.\n\n')
  assert.equal(recovered.calls[0].function.name, 'search_images')
  const plain = textToolCallFilter((value) => shown.push(value))
  plain.push('a < b and <func')
  assert.deepEqual(plain.end(), { text: '<func', marked: false }, 'a tail that may still become a marker is held, then given back')
})

// ---- Live test findings (2026-10-06, llama.cpp + Qwen) -----------------------------------------------------------

const sse = (...chunks: unknown[]) => new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })

test('a streamed request asks for usage and reads the final usage chunk with empty choices', async (t) => {
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    if (init.method !== 'POST') return new Response('', { status: 404 })
    bodies.push(JSON.parse(String(init.body)))
    return sse({ choices: [{ delta: { content: 'hi' }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 77, completion_tokens: 1 } })
  })
  const result = await streamChatCompletion({ target, messages: [], signal: new AbortController().signal })
  assert.deepEqual(bodies[0].stream_options, { include_usage: true })
  assert.equal(result.content, 'hi')
  assert.equal(result.finishReason, 'stop')
  assert.equal(result.promptTokens, 77)
})

test('a server that refuses stream_options gets the request again without it', async (t) => {
  const bodies: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return bodies.length === 1 ? new Response('unknown field stream_options', { status: 400 }) : sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
  })
  const result = await streamChatCompletion({ target, messages: [], signal: new AbortController().signal })
  assert.equal(bodies.length, 2)
  assert.equal(bodies[1].stream_options, undefined)
  assert.equal(result.content, 'ok')
})

test("no reasoning goes out the way the connection's thinking switch says", () => {
  assert.equal(readLlmConnectionConfig({}).thinkingSwitch, 'reasoning_effort')
  assert.equal(readLlmConnectionConfig({ thinking_switch: 'enable_thinking' }).thinkingSwitch, 'enable_thinking')
  assert.equal(readLlmConnectionConfig({ thinking_switch: 'bogus' }).thinkingSwitch, 'reasoning_effort')
  const off = { reasoningEffort: 'none' as const, extraParams: { chat_template_kwargs: { foo: 1 } } }
  assert.deepEqual(buildOpenAiGenerationFields(off), { chat_template_kwargs: { foo: 1 }, reasoning_effort: 'none' })
  assert.deepEqual(buildOpenAiGenerationFields(off, 'enable_thinking'), { chat_template_kwargs: { foo: 1, enable_thinking: false } })
  assert.deepEqual(buildOpenAiGenerationFields(off, 'none'), { chat_template_kwargs: { foo: 1 } })
  // Other efforts are the profile's choice and go out as they are.
  assert.deepEqual(buildOpenAiGenerationFields({ reasoningEffort: 'high' }, 'enable_thinking'), { reasoning_effort: 'high' })
  // A summary turns thinking off on an enable_thinking connection even when the profile sets no effort.
  assert.equal(summaryGenerationOptions({}).reasoningEffort, null)
  assert.equal(summaryGenerationOptions({}, 'enable_thinking').reasoningEffort, 'none')
  assert.equal(summaryGenerationOptions({ reasoningEffort: 'low' }).reasoningEffort, 'none')
  assert.ok(thinkingIsOff({ reasoningEffort: 'none' }, 'enable_thinking'))
  assert.ok(!thinkingIsOff({ reasoningEffort: 'none' }, 'none'))
})

test('a summary on an enable_thinking connection keeps the profile output allowance', async (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: 'Character', maxTokens: 8192 })
  t.mock.method(ExternalApiProvider, 'findByName', () => ({ provider_name: 'test', display_name: 'Test', is_enabled: true, provider_type: 'llm_openai_compatible', base_url: 'http://unused.invalid/v1', additional_config: { thinking_switch: 'enable_thinking' } }))
  t.mock.method(ExternalApiProvider, 'getDecryptedKey', () => null)
  const bodies: Record<string, unknown>[] = []
  let finishReason = 'stop'
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return sse({ choices: [{ delta: { content: '요약' }, finish_reason: finishReason }] })
  })
  assert.equal(await completeSummary(profile, '요약해', '대화'), '요약')
  assert.deepEqual(bodies[0].chat_template_kwargs, { enable_thinking: false })
  assert.equal(bodies[0].reasoning_effort, undefined)
  assert.equal(bodies[0].max_tokens, 8192)
  assert.equal(await completeSummary({ ...profile, maxTokens: null }, '요약해', '대화'), '요약')
  assert.equal(bodies[1].max_tokens, undefined)
  finishReason = 'length'
  await assert.rejects(completeSummary(profile, '요약해', '대화'), /설정된 출력 또는 컨텍스트 한도/)
})

test('an echoed address label never reaches the stream, whatever the chunking', () => {
  const run = (chunks: string[]) => {
    const out: string[] = []
    const filter = addressLabelFilter((text) => out.push(text))
    for (const chunk of chunks) filter.push(chunk)
    filter.flush()
    return out.join('')
  }
  const label = '[message_id=65; to=["user"]; reply_to=63]'
  assert.equal(run([label, '\n등불 찻집']), '등불 찻집')
  assert.equal(run(['[mess', 'age_id=65; to=[', '"user"]] 안', '녕']), '안녕')
  assert.equal(run(['[카이; message_id=12; to=[3]]\n', '안녕']), '안녕')
  assert.equal(run([label]), '')
  // Plain text, and brackets that are not a label, pass as written.
  assert.equal(run(['안녕', ' 반가워']), '안녕 반가워')
  assert.equal(run(['[속삭이며', '] 안녕']), '[속삭이며] 안녕')
  assert.equal(run(['**굵게** 말해']), '**굵게** 말해')
  // Only the start is held: a later line passes at once.
  const out: string[] = []
  const filter = addressLabelFilter((text) => out.push(text))
  filter.push('첫 줄\n')
  filter.push('둘째')
  assert.deepEqual(out, ['첫 줄\n', '둘째'])
})

test('a round that restates the text before its tool call takes its place', () => {
  // Room message 65 of the live test: the pre-tool paragraph, then the same paragraph rewritten after the tool result.
  const before = '등불 찻집 열던 날이었어. 카운터上等 램프가 번아웃 돼서, 본인이 직접 싣고 내 수리점에 들었지. 그때부터 지금까지 고쳐줘 온 거야.'
  const after = '등불 찻집 열던 날이었어. 카운터 램프가 번아웃 돼서, 루나가 직접 싣고 내 수리점에 들었지. 그때부터 지금까지 고쳐주고 있다.'
  assert.equal(restatement(before, after), 'replaces')
  assert.equal(restatement('그림 그려볼게.', '그림 그려볼게. 다 됐어, 마음에 들어?'), 'replaces')
  assert.equal(restatement('잠깐, 기록을 찾아볼게. 금요일 밤 등불 찻집이었지.', '금요일 밤 등불 찻집이었지.'), 'repeats')
  assert.equal(restatement('잠깐 찾아볼게.', '금요일 밤, 등불 찻집이야. 늦지 마.'), null)
  assert.equal(roundSeparator(''), '')
  assert.equal(roundSeparator('앞 문단\n\n'), '')
  assert.equal(roundSeparator('앞 문단\n'), '\n')
  assert.equal(roundSeparator('앞 문단'), '\n\n')
})

test('a tool round that does not fit is retried with the tool result cut shorter, then fails', (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: 'Character', maxTokens: 100 })
  const messages: ChatCompletionMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_lore_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'x'.repeat(40000) },
  ]
  const cut = messages.map((message) => (message.role === 'tool' ? { ...message, content: `${'x'.repeat(4000)}\n…(cut: first 4000 characters shown)` } : message))
  profile.contextTokens = estimateMessagesTokens(profile.id, cut) + 100
  const fitted = fitChatContext(profile, messages, [], 100)
  assert.notEqual(fitted, messages)
  assert.equal((fitted[3] as { content: string }).content, (cut[3] as { content: string }).content)
  assert.equal(fitChatContext(profile, fitted, [], 100), fitted, 'what fits goes as it is')
  profile.contextTokens = estimateMessagesTokens(profile.id, messages.slice(0, 3)) + 100
  assert.throws(() => fitChatContext(profile, messages, [], 100), /컨텍스트 한도를 넘었어/)
  // The error gives the estimate of the shortest cut tried, not of the uncut request.
  const shortest = messages.map((message) => (message.role === 'tool' ? { ...message, content: cutToolOutput(message.content, 1000) } : message))
  const expected = estimateMessagesTokens(profile.id, shortest) + 100
  assert.throws(() => fitChatContext(profile, messages, [], 100), (error: Error) => error.message.includes(`예상 ${expected} /`))
  assert.ok(estimateMessagesTokens(profile.id, messages) + 100 > expected)
  const catalogMessages: ChatCompletionMessage[] = [
    ...messages.slice(0, 2),
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'open_tools', arguments: '{}' } }] },
    messages[3],
  ]
  profile.contextTokens = estimateMessagesTokens(profile.id, cut) + 100
  assert.throws(() => fitChatContext(profile, catalogMessages, [], 100), /컨텍스트 한도를 넘었어/, 'catalog schemas stay intact even when generic result cuts would fit')
})

test('a JSON tool result over the limit keeps its leading entries whole instead of shortening every string', () => {
  const fields = Array.from({ length: 40 }, (_, index) => ({ id: `field_${index}_identifier`, label: `입력 필드 ${index}`, type: 'select', options: ['1:1 (Square)', '16:9 (Widescreen)'] }))
  const content = JSON.stringify({ id: 5, name: 'MOSS QA', input_schema: fields })
  const cut = cutToolOutput(content, Math.floor(content.length / 2))
  assert.ok(cut.length <= Math.floor(content.length / 2))
  const shown = JSON.parse(cut) as { truncated: boolean; data: { name: string; input_schema: Array<typeof fields[number] | string> } }
  assert.equal(shown.truncated, true)
  assert.equal(shown.data.name, 'MOSS QA')
  const whole = shown.data.input_schema.filter((entry) => typeof entry === 'object')
  assert.ok(whole.length >= 10, 'about half of the entries fit')
  assert.deepEqual(whole.slice(0, -1), fields.slice(0, whole.length - 1), 'every entry before the cut reads exactly as it was returned')
  assert.match(String(shown.data.input_schema.at(-1)), /^\(\d+ more omitted\)$/)
})

test('잘린 JSON은 뒤쪽 제어 값과 누락 수를 남기고 중첩된 이어받기 위치도 제거한다', () => {
  const meta = { id: 2, total: 300, count: 30, page: 1, offset: 0, limit: 30, revision: 'r2', status: 'ready', error: null,
    export_job_id: 42, download_path: '/download/42', url: '/review', proposalId: 'p', note: 'source', hint: 'hint', truncated: false, available: true }
  const cursors = { nextOffset: 30, next_offset: 30, cursor: 'skip', next_cursor: 'skip', continue_with: { offset: 30 } }
  for (const body of ['"\\\n😀'.repeat(2000), Array.from({ length: 300 }, (_, id) => ({ id }))]) {
    const content = JSON.stringify({ ...cursors, rows: [{ ...cursors, body, revision: 'nested' }], tail: 'omitted', ...meta })
    assert.equal(cutToolOutput(content, content.length), content)
    const cut = cutToolOutput(content, 1000)
    assert.ok(cut.length <= 1000)
    const { data, note, truncated } = JSON.parse(cut)
    assert.equal(truncated, true)
    assert.match(note, /retry the same offset with a smaller limit/)
    for (const [key, value] of Object.entries(meta)) assert.equal(data[key], value)
    for (const key of Object.keys(cursors)) {
      assert.ok(!(key in data))
      assert.ok(!(key in data.rows[0]))
    }
    assert.equal(data.rows[0].revision, 'nested')
    assert.equal(data.rows[0].omittedKeys, 5)
    assert.equal(data.omittedKeys, 6)
    if (typeof body === 'string') assert.match(data.rows[0].body, /…\(truncated\)$/)
  }
})

test('a tool round over the limit sheds old turns before the work in progress, then wraps up instead of failing', (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: 'Character', maxTokens: 100 })
  const conversation = insertAtDepth([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old one' },
    { role: 'assistant', content: 'a'.repeat(2000) },
    { role: 'user', content: 'old two' },
    { role: 'assistant', content: 'b' },
    { role: 'user', content: 'do the work' },
  ], 2, 'LORE')
  const rounds: ChatCompletionMessage[] = [
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'search_images', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'r'.repeat(3000) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function', function: { name: 'search_images', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'latest' },
  ]
  const messages = [...conversation, ...rounds]
  const turnStart = conversation.length
  const withoutOldest: ChatCompletionMessage[] = [conversation[0], { role: 'user', content: 'LORE\n\nold two' }, ...conversation.slice(4), ...rounds]
  profile.contextTokens = estimateMessagesTokens(profile.id, withoutOldest) + 100
  const fitted = fitChatContext(profile, messages, [], 100, turnStart)
  assert.deepEqual(fitted.map((message) => message.content), withoutOldest.map((message) => message.content), 'the oldest turn goes first, its lore moving to the next user message')
  // With the conversation gone, the earlier round's result shrinks to a note; the latest round stays whole.
  const noted = [conversation[0], conversation[5], rounds[0], { ...rounds[1], content: cutToolOutput('r'.repeat(3000), 300) }, ...rounds.slice(2)] as ChatCompletionMessage[]
  profile.contextTokens = estimateMessagesTokens(profile.id, noted) + 200
  const shrunk = fitChatContext(profile, messages, [], 100, turnStart)
  assert.equal((shrunk.at(-3) as { content: string }).content, cutToolOutput('r'.repeat(3000), 300))
  assert.equal((shrunk.at(-1) as { content: string }).content, 'latest')
  assert.ok(!shrunk.some((message) => message.content === 'old two' || String(message.content).endsWith('old two')))
  // Not even that: fitting fails, and the wrap-up request (rounds noted, a closing directive) still goes out.
  profile.contextTokens = estimateMessagesTokens(profile.id, noted.slice(0, 3)) + 160
  assert.throws(() => fitChatContext(profile, messages, [], 100, turnStart), /컨텍스트 한도를 넘었어/)
  profile.contextTokens = 100000
  const last = wrapUpRequest(profile, messages, [], 100, turnStart)
  assert.equal(last.messages.at(-1)?.role, 'user')
  assert.match(String(last.messages.at(-1)?.content), /Do not call tools/)
  assert.ok(last.messages.every((message) => message.role !== 'tool' || message.content.length <= 340))
  assert.ok(!last.messages.some((message) => String(message.content).includes('old one')))
})

test('the summary transcript leaves out the chat\'s own tools, quoted lore files and address labels', (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: '카이' }, 1)
  const call = (tool: string, summary: string) => ({ id: tool, tool, status: 'completed' as const, arguments: {}, summary, historyIds: [], compositeHashes: [] })
  const lineOf = groupTranscript([profile], { name: '한별', persona: '' } as never)
  const reply = {
    id: 5, role: 'assistant', speaker_profile_id: 1,
    content: '[message_id=5; to=["user"]]\n금요일 밤이야.\n[자료 자료/일지.md]\n# 일지\n비밀 암호\n[/자료]\n또 봐 [message_id=4; from=user]',
    tool_calls: [call('save_lore', '제안으로 올렸어.'), call('read_lore_file', '[자료 자료/일지.md] …'), call('room_history_read', '(기록 ID 50)'), call('chat_reply_to', 'ok'), call('submit_generation_job', 'job 12 queued')],
  } as unknown as CodexChatMessageRecord
  const line = lineOf(reply)
  assert.equal(line, '카이: 금요일 밤이야.\n또 봐\n[tool submit_generation_job: job 12 queued]')
  assert.equal(summaryTranscriptText('[카이; message_id=3; to=[1]] 안녕'), '안녕')
  // A reply that only used the chat's own tools leaves no line at all.
  assert.equal(lineOf({ ...reply, content: '', tool_calls: [call('save_lore', '제안으로 올렸어.')] } as CodexChatMessageRecord), '')
})

test('a generation is summarized by the scene the model asked for, and replays with its outcome, not the queued job JSON', (t) => {
  mockModelRows(t, { 1: ['test', 'test'] }, 1)
  const profile = ChatProfileStore.draft({ name: '카이' }, 1)
  const lineOf = groupTranscript([profile], { name: '한별', persona: '' } as never)
  const queued = JSON.stringify({ id: 12, status: 'queued', request_summary: '채팅 프리셋 · 기본' })
  const call = (id: string, tool: string, args: unknown) => ({ id, tool, status: 'completed' as const, arguments: args, summary: queued, output: queued, jobIds: [12], historyIds: [], compositeHashes: [] })
  const reply = {
    id: 7, role: 'assistant', speaker_profile_id: 1, content: '자, 봐봐.',
    tool_calls: [call('g', 'generate_image_3', { prompt: '1girl, smiling, cafe, window light', size: 'portrait' })],
  } as unknown as CodexChatMessageRecord
  // The summary keeps the scene: the job JSON says nothing about the picture.
  assert.equal(lineOf(reply), '카이: 자, 봐봐.\n[image generation: 1girl, smiling, cafe, window light]')
  // submit_generation_job carries its prompt in the payload; a call without any prompt falls back to its summary.
  assert.match(lineOf({ ...reply, tool_calls: [call('s', 'submit_generation_job', { service_type: 'novelai', request_payload: { prompt: 'forest, night' } })] } as CodexChatMessageRecord), /\[image generation: forest, night\]$/)
  assert.match(lineOf({ ...reply, tool_calls: [call('s', 'submit_generation_job', {})] } as CodexChatMessageRecord), /\[tool submit_generation_job: \{"id":12/)

  // Without the outcome pass the model would read the submission's "queued" JSON forever.
  assert.equal(toCompletionMessages(reply)[1].content, queued)
  const finished = applyGenerationOutcomes([reply], new Map([[12, { status: 'completed', images: 1 }]]))
  assert.equal(toCompletionMessages(finished[0])[1].content, generationOutcomeNote(12, { status: 'completed', images: 1 }))
  assert.match(generationOutcomeNote(12, { status: 'completed', images: 1 }), /1 image attached to this reply/)
  assert.match(generationOutcomeNote(12, { status: 'failed', images: 0 }), /failed/)
  assert.match(generationOutcomeNote(12, { status: 'executing', images: 0 }), /still running/)
  assert.match(generationOutcomeNote(12, undefined), /no longer in the queue/)
  // The stored record is untouched, and a lookup call (not a creation) keeps its own output.
  assert.equal(reply.tool_calls[0].output, queued)
  const lookup = { ...reply, tool_calls: [call('w', 'wait_generation_job', {})] } as CodexChatMessageRecord
  assert.equal(applyGenerationOutcomes([lookup], new Map())[0], lookup)
})


test('portraits follow the last standalone sticker of the active variant and fold backwards through edits and branches', async () => {
  const { resolveChatPortrait, lastChatSticker } = await import('@conai/shared')
  const profile = { id: 1, expressionGroupId: 7, expressions: new Map([['기쁨', 'happy'], ['슬픔', 'sad']]), referenceHash: 'reference', avatarHash: 'avatar' }
  const first = { role: 'assistant', content: '&*기쁨*&' }
  const variant = { role: 'assistant', content: 'server-selected text', alternatives: [{ content: '&*기쁨*&\n&*슬픔*&' }, { content: '&*기쁨*&' }], active_alternative: 0 }
  assert.equal(resolveChatPortrait([first, variant], [profile], 1)?.compositeHash, 'sad')
  assert.equal(resolveChatPortrait([first, { ...variant, active_alternative: 1 }], [profile], 1)?.compositeHash, 'happy')
  assert.equal(resolveChatPortrait([first, { role: 'assistant', content: 'signal removed by edit' }], [profile], 1)?.compositeHash, 'happy')
  assert.equal(resolveChatPortrait([first], [profile], 1)?.compositeHash, 'happy')
  assert.equal(resolveChatPortrait([{ role: 'assistant', content: '&*기쁨*&\n&*일반*&' }], [profile], 1)?.source, 'reference')
  assert.equal(resolveChatPortrait([{ role: 'assistant', content: 'English', display_content: '&*슬픔*&' }], [profile], 1)?.compositeHash, 'sad')
  assert.equal(lastChatSticker('inline &*슬픔*&\n&*기쁨*&\n```text\n&*슬픔*&\n```'), '기쁨')
  assert.equal(lastChatSticker('~~~text\n&*슬픔*&\n~~~\ninline &*기쁨*&'), null)
})

test('portraits prefer retained stickers, then enum emotion, reference and avatar; rooms use the last member', async () => {
  const { resolveChatPortrait } = await import('@conai/shared')
  const first = { id: 1, expressionGroupId: 7, expressions: new Map([['기쁨', 'happy']]), emotion: '기쁨', referenceHash: 'reference', avatarHash: 'avatar' }
  const second = { id: 2, expressionGroupId: 8, expressions: new Map([['슬픔', 'sad']]), referenceHash: 'second-ref' }
  assert.equal(resolveChatPortrait([], [first], 1)?.source, 'expression')
  assert.equal(resolveChatPortrait([{ role: 'assistant', content: '&*기쁨*&' }, { role: 'assistant', content: 'no sticker' }], [{ ...first, emotion: '슬픔', expressions: new Map([['기쁨', 'happy'], ['슬픔', 'sad']]) }], 1)?.compositeHash, 'happy')
  assert.equal(resolveChatPortrait([], [{ ...first, emotion: 'unknown' }], 1)?.source, 'reference')
  assert.equal(resolveChatPortrait([], [{ ...first, emotion: null, referenceHash: null }], 1)?.compositeHash, 'avatar')
  assert.equal(resolveChatPortrait([], [{ ...first, expressionGroupId: null }], 1), null)
  const messages = [{ role: 'assistant', content: '&*슬픔*&', speaker_profile_id: 2 }, { role: 'assistant', content: '&*기쁨*&', speaker_profile_id: 1 }, { role: 'assistant', content: 'no sticker', speaker_profile_id: 2 }, { role: 'user', content: '&*기쁨*&' }]
  assert.deepEqual(resolveChatPortrait(messages, [first, second], 1), { profileId: 2, source: 'expression', compositeHash: 'sad', emotion: '슬픔' })
  assert.equal(resolveChatPortrait(messages.slice(1), [first, second], 1)?.compositeHash, 'second-ref')
})

test('portrait hiding removes only its group stickers without blank rows, leaving inline, ordinary, unknown and code tokens', async () => {
  const { injectChatEmoticons } = await import('@conai/shared')
  const emoticons = { profileId: 1, byKeyword: new Map([['기쁨', 'same-image'], ['일반', 'same-image']]), groupByKeyword: new Map([['기쁨', 7], ['일반', 9]]) }
  const source = '앞\n&*기쁨*&\n뒤\n&*일반*&\ninline &*기쁨*&\n```text\n&*기쁨*&\n```\n&*미등록*&'
  const hidden = injectChatEmoticons(source, emoticons, new Set([7]))
  assert.ok(hidden.startsWith('앞\n뒤\n![일반](emote-sticker:same-image)'))
  assert.ok(hidden.includes('inline ![기쁨](emote:same-image)'))
  assert.ok(hidden.includes('```text\n&*기쁨*&\n```'))
  assert.ok(hidden.includes('&\\*미등록\\*&'))
  assert.ok(injectChatEmoticons(source, emoticons).includes('![기쁨](emote-sticker:same-image)'))
  assert.equal(injectChatEmoticons('앞\n\n&*기쁨*&\n\n뒤', emoticons, new Set([7])), '앞\n\n뒤')
  assert.equal(injectChatEmoticons('&*기쁨*&\n\n```text\n\n\nbody\n```', emoticons, new Set([7])), '```text\n\n\nbody\n```')
})

test('emoticons missing one star still resolve for registered keywords; other ampersands stay as written', async () => {
  const { injectChatEmoticons, lastChatSticker } = await import('@conai/shared')
  const emoticons = { profileId: 1, byKeyword: new Map([['28 reading', 'book'], ['기쁨', 'happy']]) }
  assert.equal(injectChatEmoticons('&*28 reading&', emoticons), '![28 reading](emote-sticker:book)')
  assert.equal(injectChatEmoticons('좋아 &기쁨*& 그치', emoticons), '좋아 ![기쁨](emote:happy) 그치')
  assert.equal(injectChatEmoticons('rock & roll &*기쁨*&', emoticons), 'rock & roll ![기쁨](emote:happy)')
  assert.equal(injectChatEmoticons('&*미등록&', emoticons), '&*미등록&')
  assert.equal(lastChatSticker('본문\n&*28 reading&'), '28 reading')
})

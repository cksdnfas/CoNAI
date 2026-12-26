import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/** Automations: schedules run as the account that saved them, chat wakes, chat routines and the runtime-status node. */
test('automation routines: run-as schedules, timing, chat wakes, routines and nodes', { timeout: 120000 }, async (t) => {
  // Load runtime modules only after isolating every data path. Never open the user's databases.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-automation-test-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  process.env.RUNTIME_SAVE_DIR = path.join(root, 'save')
  process.env.RUNTIME_UPLOADS_DIR = path.join(root, 'uploads')
  process.env.RUNTIME_TEMP_DIR = path.join(root, 'temp')
  const settings = await import('../src/database/userSettingsDb')
  settings.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  const auth = await import('../src/database/authDb')
  auth.initializeAuthDb()
  const images = await import('../src/database/init')
  await images.initializeDatabase()
  t.after(async () => {
    await ChatRoutineRunner.stopAndDrain()
    settings.closeUserSettingsDb()
    auth.getAuthDb().close()
    images.closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
    assert.ok(path.basename(root).startsWith('conai-automation-test-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const timing = await import('../src/services/scheduleTiming')
  const { GraphWorkflowModel } = await import('../src/models/GraphWorkflow')
  const { GraphExecutionModel } = await import('../src/models/GraphExecution')
  const { GraphWorkflowScheduleModel } = await import('../src/models/GraphWorkflowSchedule')
  const { ModuleDefinitionModel } = await import('../src/models/ModuleDefinition')
  const { GraphWorkflowScheduleService } = await import('../src/services/graphWorkflowScheduleService')
  const { RUNNING_EXECUTION_RESTART_MESSAGE } = await import('../src/services/graphWorkflowExecutionQueue')
  const { createGraphWorkflowScheduleRoutes } = await import('../src/routes/graph-workflows/schedule-routes')
  const { parseModuleDefinition } = await import('../src/services/graph-workflow-executor/shared')
  const { CHAT_NODE_HANDLERS } = await import('../src/services/graph-workflow-executor/system-chat-node-handlers')
  const { getSupportedSystemOperationKeys } = await import('../src/services/graph-workflow-executor/execute-system')
  const { executeReadRuntimeStatusNode } = await import('../src/services/graph-workflow-executor/system-runtime-operations')
  const { updateChatSettings } = await import('../src/services/codex-chat/chatSettings')
  const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
  const { CodexChatStore } = await import('../src/services/codex-chat/codexChatStore')
  const { CodexChatService } = await import('../src/services/codex-chat/codexChatService')
  const { GroupChatService } = await import('../src/services/codex-chat/groupChatService')
  const { wakeChatRoom, ensureAutomationRoom, ChatWakeBusyError } = await import('../src/services/codex-chat/chatRoomWake')
  const { withChatRoomTurn, isChatRoomReserved, waitForChatRoomTurnSlot } = await import('../src/services/codex-chat/chatRoomQueue')
  const { ChatRoutineStore, ChatRoutineRunner, normalizeChatRoutineInput, saveChatRoutine, setChatRoutineActive } = await import('../src/services/codex-chat/chatRoutines')
  const { ExternalApiProvider } = await import('../src/models/ExternalApiProvider')
  const { ComfyUIServerModel } = await import('../src/models/ComfyUIServer')
  const { GenerationQueueModel } = await import('../src/models/GenerationQueue')
  const { AuthAccount } = await import('../src/models/AuthAccount')
  const { AuthAccessControlService } = await import('../src/services/authAccessControlService')
  const authHelpers = await import('../src/services/auth/sessionAccess')

  // Account 1 is an active administrator, 2 an active guest with no rights, 9 is switched off.
  updateChatSettings({ enabled: true })
  t.mock.method(AuthAccount, 'findById', (id: number) => (
    id === 1 ? { id: 1, status: 'active', account_type: 'admin' }
      : id === 2 ? { id: 2, status: 'active', account_type: 'guest' }
        : id === 9 ? { id: 9, status: 'disabled', account_type: 'guest' } : undefined
  ))
  t.mock.method(AuthAccessControlService, 'resolveForAccountId', (id: number) => ({
    groupKeys: [],
    permissionKeys: id === 1 ? ['content.read', 'content.edit', 'content.delete'] : [],
  }))
  t.mock.method(ExternalApiProvider, 'findByName', () => ({ provider_name: 'test', display_name: 'Test', is_enabled: true, provider_type: 'llm_openai_compatible', base_url: 'http://unused.invalid/v1', additional_config: JSON.stringify({ max_concurrent_requests: 3 }) }))
  t.mock.method(ExternalApiProvider, 'getDecryptedKey', () => null)
  const requests: string[] = []
  const response = (content: string) => Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] })
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = String(init?.body ?? '')
    requests.push(body)
    const request = JSON.parse(body)
    return response(`${request.model} did it.`)
  })
  const admin = { accountId: 1, accountType: 'admin' as const }
  const withAuthConfigured = async (body: () => Promise<void>) => {
    const admins = t.mock.method(AuthAccount, 'countActiveAdmins', () => 1)
    authHelpers.invalidateConfiguredAuthCache()
    try { await body() } finally {
      admins.mock.restore()
      authHelpers.invalidateConfiguredAuthCache()
    }
  }

  await t.test('daily times are read in the schedule time zone; intervals never fire a backlog', () => {
    const now = new Date('2026-10-09T00:30:00Z') // 09:30 in Seoul
    assert.equal(timing.nextDailyRunAt('09:00', now, 'Asia/Seoul'), '2026-10-10T00:00:00.000Z')
    assert.equal(timing.nextDailyRunAt('10:00', now, 'Asia/Seoul'), '2026-10-09T01:00:00.000Z')
    assert.equal(timing.nextDailyRunAt('09:00', now, 'UTC'), '2026-10-09T09:00:00.000Z')
    assert.equal(timing.nextDailyRunAt('10:00', now, 'Not/AZone'), '2026-10-09T01:00:00.000Z')
    assert.equal(timing.nextDailyRunAt('25:00', now, 'Asia/Seoul'), null)
    // A server that was down for two hours resumes on the interval's own rhythm, once.
    const next = timing.followingRunAt({ scheduleType: 'interval', intervalMinutes: 10 }, '2026-10-08T22:31:00Z', now)
    assert.equal(next, '2026-10-09T00:31:00.000Z')
    assert.equal(timing.followingRunAt({ scheduleType: 'once', runAt: now.toISOString() }, now.toISOString(), now), null)
  })

  // ---- Workflow schedules run as the account that saved them -------------------------------------------------------
  const moduleFor = (operationKey: string) => {
    const record = ModuleDefinitionModel.findAll().find((row) => {
      const fixed = typeof row.internal_fixed_values === 'string' ? JSON.parse(row.internal_fixed_values) : row.internal_fixed_values
      return fixed?.operation_key === operationKey
    })
    assert.ok(record, operationKey)
    return record
  }
  const graph = { nodes: [{ id: 'only', module_id: moduleFor('system.constant_text').id, position: { x: 0, y: 0 }, input_values: { text: 'x' } }], edges: [] }

  await t.test('a saved schedule records its account and its runs carry it', async () => {
    const workflowId = GraphWorkflowModel.create({ name: 'scheduled', graph } as any)
    const router = createGraphWorkflowScheduleRoutes() as any
    const route = router.stack.find((layer: any) => layer.route?.path === '/schedules' && layer.route.methods.post).route
    const handler = route.stack[route.stack.length - 1].handle
    const created = await new Promise<{ status: number; body: any }>((resolve, reject) => {
      let status = 200
      const res = { status(code: number) { status = code; return this }, json(data: unknown) { resolve({ status, body: data }); return this } }
      Promise.resolve(handler({ params: {}, query: {}, session: { accountId: 1 }, body: { graph_workflow_id: workflowId, name: 'every hour', schedule_type: 'interval', interval_minutes: 60, status: 'active' } }, res, reject)).catch(reject)
    })
    assert.equal(created.status, 201)
    const schedule = GraphWorkflowScheduleModel.findById(created.body.data.id)!
    assert.equal(schedule.run_as_account_id, 1)
    assert.equal(schedule.timezone, 'Asia/Seoul')

    const due = new Date(Date.now() - 1000).toISOString()
    const make = (name: string, runAs: number | null, extra: Record<string, unknown> = {}) => GraphWorkflowScheduleModel.create({
      graph_workflow_id: workflowId, name, schedule_type: 'interval', interval_minutes: 60, status: 'active', confirmed_graph_version: 1, next_run_at: due, run_as_account_id: runAs, ...extra,
    } as any)
    GraphWorkflowScheduleModel.update(schedule.id, { next_run_at: due })
    const revisionBeforeRun = GraphWorkflowScheduleModel.findById(schedule.id)!.revision
    const legacy = make('legacy', null)
    const disabled = make('disabled account', 9)
    const guest = make('guest account', 2)
    await (GraphWorkflowScheduleService as any).pollDueSchedules()

    assert.equal(GraphWorkflowScheduleModel.findById(schedule.id)!.revision, revisionBeforeRun, 'routine interval execution does not invalidate an open schedule editor')
    const ranAs = (id: number) => GraphExecutionModel.findById(GraphWorkflowScheduleModel.findById(id)!.last_execution_id!)?.requested_by_account_id
    assert.equal(ranAs(schedule.id), 1)
    assert.equal(ranAs(legacy), null)
    // Generating needs no right, so an active account without any keeps running; only an unusable account pauses.
    assert.equal(GraphWorkflowScheduleModel.findById(guest)!.status, 'active')
    assert.equal(ranAs(guest), 2)
    const stopped = GraphWorkflowScheduleModel.findById(disabled)!
    assert.equal(stopped.status, 'paused')
    assert.equal(stopped.stop_reason_code, 'run_as_unavailable')
    assert.equal(stopped.last_execution_id ?? null, null)
  })

  await t.test('a run cut off by a restart does not stop the schedule; a real failure does', async () => {
    const workflowId = GraphWorkflowModel.create({ name: 'restart', graph } as any)
    const failedRun = (message: string) => {
      const id = GraphExecutionModel.create({ graph_workflow_id: workflowId, graph_version: 1 } as any)
      settings.getUserSettingsDb().prepare("UPDATE graph_executions SET status = 'failed', error_message = ? WHERE id = ?").run(message, id)
      return id
    }
    const due = new Date(Date.now() - 1000).toISOString()
    const make = (executionId: number) => GraphWorkflowScheduleModel.create({
      graph_workflow_id: workflowId, name: 'x', schedule_type: 'interval', interval_minutes: 60, status: 'active', confirmed_graph_version: 1, next_run_at: due, last_execution_id: executionId, run_as_account_id: 1,
    } as any)
    const restarted = make(failedRun(RUNNING_EXECUTION_RESTART_MESSAGE))
    const broken = make(failedRun('node exploded'))
    const changedDueTime = make(failedRun(RUNNING_EXECUTION_RESTART_MESSAGE))
    const oldDueSnapshot = GraphWorkflowScheduleModel.findById(changedDueTime)!
    GraphWorkflowScheduleModel.update(changedDueTime, { next_run_at: '2099-01-01T00:00:00.000Z' })
    assert.equal(GraphWorkflowScheduleModel.findById(changedDueTime)!.revision, oldDueSnapshot.revision)
    await (GraphWorkflowScheduleService as any).handleDueSchedule(oldDueSnapshot, new Date())
    assert.equal(GraphWorkflowScheduleModel.findById(changedDueTime)!.next_run_at, '2099-01-01T00:00:00.000Z')

    const changedLastRun = make(failedRun(RUNNING_EXECUTION_RESTART_MESSAGE))
    const oldRunSnapshot = GraphWorkflowScheduleModel.findById(changedLastRun)!
    GraphWorkflowScheduleModel.update(changedLastRun, { last_execution_id: failedRun('new failure') })
    assert.equal(GraphWorkflowScheduleModel.findById(changedLastRun)!.revision, oldRunSnapshot.revision)
    await (GraphWorkflowScheduleService as any).handleDueSchedule(oldRunSnapshot, new Date())
    assert.equal(GraphWorkflowScheduleModel.findById(changedLastRun)!.status, 'error_stopped')
    await (GraphWorkflowScheduleService as any).pollDueSchedules()
    assert.equal(GraphWorkflowScheduleModel.findById(restarted)!.status, 'active')
    assert.notEqual(GraphWorkflowScheduleModel.findById(restarted)!.last_execution_id, null)
    assert.equal(GraphWorkflowScheduleModel.findById(broken)!.status, 'error_stopped')
  })

  await t.test('only the schedule account or an administrator can switch a schedule back on', async () => {
    const workflowId = GraphWorkflowModel.create({ name: 'theirs', graph } as any)
    const scheduleId = GraphWorkflowScheduleModel.create({
      graph_workflow_id: workflowId, name: 'theirs', schedule_type: 'interval', interval_minutes: 60, status: 'paused', confirmed_graph_version: 1, run_as_account_id: 1,
    } as any)
    const router = createGraphWorkflowScheduleRoutes() as any
    const route = router.stack.find((layer: any) => layer.route?.path === '/schedules/:scheduleId/resume').route
    const handler = route.stack[route.stack.length - 1].handle
    const resume = (accountId: number) => new Promise<number>((resolve, reject) => {
      let status = 200
      const res = { status(code: number) { status = code; return this }, json() { resolve(status); return this } }
      Promise.resolve(handler({ params: { scheduleId: String(scheduleId) }, query: {}, body: {}, session: { authenticated: true, accountId } }, res, reject)).catch(reject)
    })
    await withAuthConfigured(async () => {
      assert.equal(await resume(2), 403)
      assert.equal(GraphWorkflowScheduleModel.findById(scheduleId)!.status, 'paused')
      assert.equal(await resume(1), 200)
    })
    assert.equal(GraphWorkflowScheduleModel.findById(scheduleId)!.status, 'active')
  })

  // ---- Chat wakes ----------------------------------------------------------------------------------------------------
  const mina = ChatProfileStore.create({ name: 'Mina', engine: 'llm', providerName: 'test', model: 'mina', mcpEnabled: false, summaryEnabled: false })
  const rui = ChatProfileStore.create({ name: 'Rui', engine: 'llm', providerName: 'test', model: 'rui', mcpEnabled: false, summaryEnabled: false })

  await t.test('a wake reaches the character as the app’s request and is marked for a thin line', async () => {
    const threadId = CodexChatStore.createThread(1, 'mine', 'llm', mina.id)
    const result = await wakeChatRoom({ requester: admin, threadId, instruction: 'Check the queue.', routing: { source: 'routine', id: 5, name: 'Morning' } })
    assert.equal(result.replies.length, 1)
    assert.equal(result.replies[0].content, 'mina did it.')
    const sent = CodexChatStore.listMessages(threadId).find((message) => message.role === 'user')!
    assert.deepEqual(sent.routing?.routine, { source: 'routine', id: 5, name: 'Morning' })
    assert.match(sent.content, /Routine "Morning" — sent by the app/)
    assert.ok(requests.at(-1)!.includes('Check the queue.'))

    const theirs = CodexChatStore.createThread(2, 'theirs', 'llm', mina.id)
    await assert.rejects(wakeChatRoom({ requester: admin, threadId: theirs, instruction: 'x', routing: { source: 'routine', id: 5, name: 'Morning' } }), /채팅방이 아니거나/)
  })

  await t.test('a wake never cuts into a room that is still answering', async (s) => {
    const threadId = CodexChatStore.createThread(1, 'busy', 'llm', mina.id)
    s.mock.method(CodexChatService, 'isRunning', () => true)
    await assert.rejects(wakeChatRoom({ requester: admin, threadId, instruction: 'x', routing: { source: 'routine', id: 1, name: 'r' } }), ChatWakeBusyError)
    assert.equal(CodexChatStore.listMessages(threadId).filter((message) => message.role === 'user').length, 0)
  })

  await t.test('room turns are FIFO, reject immediate contenders and remove cancelled or expired waiters', async () => {
    const threadId = CodexChatStore.createThread(1, 'FIFO', 'llm', mina.id)
    const gate = Promise.withResolvers<void>()
    const order: number[] = []
    const first = withChatRoomTurn(threadId, {}, async () => { order.push(1); await gate.promise; order.push(2) })
    const wait = { waitBusyMs: 5_000 }
    const second = withChatRoomTurn(threadId, wait, async () => { order.push(3); await Promise.resolve(); order.push(4) })
    const controller = new AbortController()
    const cancelled = withChatRoomTurn(threadId, { ...wait, signal: controller.signal }, async () => order.push(-1))
    const last = withChatRoomTurn(threadId, wait, async () => order.push(5))
    try {
      assert.equal(isChatRoomReserved(threadId), true)
      controller.abort()
      await assert.rejects(cancelled, { name: 'AbortError' })
      await assert.rejects(withChatRoomTurn(threadId, { waitBusyMs: 0 }, async () => order.push(-1)), ChatWakeBusyError)
      await assert.rejects(waitForChatRoomTurnSlot(threadId, 10), ChatWakeBusyError)
      assert.deepEqual(order, [1])
    } finally {
      gate.resolve()
      await Promise.all([first, second, last])
    }
    assert.deepEqual(order, [1, 2, 3, 4, 5])
    assert.equal(isChatRoomReserved(threadId), false)
  })

  await t.test('agent publication reuses a paid translation when a caller turn starts before commit', async (s) => {
    const { ChatAgentRunner } = await import('../src/services/codex-chat/chatAgentCalls')
    await ChatAgentRunner.poll()
    const caller = ChatProfileStore.create({ name: 'Reader', engine: 'llm', modelSlotId: mina.modelSlotId,
      translationSlotId: mina.modelSlotId, translationModelLanguage: 'en', translationDisplayLanguage: 'ko' })
    const threadId = CodexChatStore.createThread(1, 'Caller', 'llm', caller.id)
    const source = CodexChatStore.createThread(1, 'Agent', 'llm', rui.id)
    CodexChatStore.addMessage({ thread_id: source, role: 'assistant', content: 'Finished work.', tool_calls: [], status: 'completed', error: null })
    settings.getUserSettingsDb().prepare(`INSERT INTO chat_agent_calls
      (account_key, caller_thread_id, caller_profile_id, agent_profile_id, agent_thread_id, agent_name, caller_name, instruction, on_done, status, created_at)
      VALUES ('1', ?, ?, ?, ?, 'Rui', 'Reader', 'work', 'notify', 'completed', ?)`)
      .run(threadId, caller.id, rui.id, source, new Date().toISOString())
    let busy = false
    s.mock.method(CodexChatService, 'isRunning', (id: number) => id === threadId && busy)
    const translation = s.mock.method(globalThis, 'fetch', async () => {
      busy = true
      return response('작업을 마쳤어요.')
    })
    await ChatAgentRunner.poll()
    assert.equal(CodexChatStore.messageCount(threadId), 0)
    CodexChatStore.addMessage({ thread_id: threadId, role: 'assistant', content: 'Caller reply', tool_calls: [], status: 'completed', error: null })
    busy = false
    await ChatAgentRunner.poll()
    assert.equal(translation.mock.calls.length, 1)
    assert.equal(CodexChatStore.latestMessage(threadId)?.display_content, '작업을 마쳤어요.')
  })

  await t.test('a group wake goes to the representative within its own chain limit', async () => {
    const room = GroupChatService.create(admin, { profileIds: [mina.id, rui.id], representativeId: rui.id, userProfileId: null })
    const result = await wakeChatRoom({ requester: admin, threadId: room.id, instruction: 'Talk among yourselves.', routing: { source: 'workflow', id: 3, name: 'Chatter' }, chainLimit: 0 })
    assert.deepEqual(result.replies.map((reply) => [reply.speaker_profile_id, reply.content]), [[rui.id, 'rui did it.']])
    const sent = CodexChatStore.listMessages(room.id).find((message) => message.role === 'user')!
    assert.equal(sent.routing?.routine?.source, 'workflow')
    // The reply's quote shows the instruction, not the frame the app adds for the model.
    assert.equal(result.replies[0].routing?.replyTo?.excerpt, 'Talk among yourselves.')
  })

  await t.test('an automation keeps one room per key and makes it again when it is gone', async () => {
    const [first, concurrent] = await Promise.all([
      ensureAutomationRoom(admin, mina.id, 'test:1', 'Mina routine'),
      ensureAutomationRoom(admin, mina.id, 'test:1', 'Mina routine'),
    ])
    assert.equal(concurrent.id, first.id)
    assert.equal(first.title, 'Mina routine')
    assert.equal((await ensureAutomationRoom(admin, mina.id, 'test:1', 'Mina routine')).id, first.id)
    await CodexChatService.deleteThread(admin, first.id)
    const again = await ensureAutomationRoom(admin, mina.id, 'test:1', 'Mina routine')
    assert.notEqual(again.id, first.id)
  })

  // ---- Chat routines -------------------------------------------------------------------------------------------------
  await t.test('admin pages and MCP seek by id, while the legacy list and editor keep complete instructions', async (sub) => {
    const router = (await import('../src/routes/chat-routines.routes')).default
    const { chatRoutineSummaries } = await import('../src/services/codex-chat/chatAutomationProposals')
    const threadId = CodexChatStore.createThread(1, 'Paged routines', 'llm', mina.id)
    const message = '긴 지시문 '.repeat(650) + '마지막 문장'
    const ids = Array.from({ length: 51 }, (_, index) => saveChatRoutine(null, {
      name: `Routine ${index}`, message, scheduleType: 'daily', dailyTime: '09:00', active: false,
      ...(index === 0 ? { target: 'room', threadId } : { target: 'dedicated', profileId: mina.id }),
    }, 1).id)
    sub.after(() => { for (const id of ids) ChatRoutineStore.delete(id) })
    const request = (url: string, query: Record<string, unknown> = {}, accountId = 1, edit?: { revision: string; body?: unknown; method?: 'POST' | 'DELETE' }) =>
      new Promise<{ status: number; body: any }>((resolve, reject) => {
        let status = 200
        const res = { status(code: number) { status = code; return this }, json(body: unknown) { resolve({ status, body }) } }
        router({ url, query, method: edit ? edit.method ?? 'PUT' : 'GET', session: { authenticated: true, accountId },
          headers: edit ? { 'if-match': edit.revision } : {}, body: edit?.body } as any, res as any, reject)
      })
    await withAuthConfigured(async () => {
      const all = await request('/')
      const first = await request('/page')
      assert.equal(all.status, 200)
      assert.equal(first.status, 200)
      const page = first.body.data
      const rowId = (item: { id: number }) => item.id
      assert.deepEqual(all.body.data.map(rowId), ids)
      assert.ok(all.body.data.every((item: { message: string }) => item.message === message))
      assert.deepEqual((await request('/', { threadId: String(threadId) })).body.data, [all.body.data[0]])
      assert.equal(page.total, ids.length)
      assert.equal(page.hasActive, false)
      assert.equal(page.previousBefore, null)
      assert.equal(page.nextAfter, ids[49])
      assert.equal(page.items.length, 50)
      assert.ok(page.items.every((item: Record<string, unknown>) => !('message' in item) && !('messagePreview' in item)))
      const preview = (await request('/page', { preview: '1', after: String(page.nextAfter) })).body.data.items[0]
      assert.equal(preview.messagePreview, message.slice(0, 121))
      assert.equal(preview.messageHash, settings.semanticTextHash(message))
      assert.ok(!('message' in preview))
      const fullBytes = Buffer.byteLength(JSON.stringify(all.body))
      const pageBytes = Buffer.byteLength(JSON.stringify(first.body))
      assert.ok(pageBytes < fullBytes)
      sub.diagnostic(`HTTP JSON UTF-8: full ${ids.length} x ${message.length} chars = ${fullBytes} B, first page ${page.items.length} = ${pageBytes} B`)
      const last = (await request('/page', { after: String(page.nextAfter) })).body.data
      assert.deepEqual([...page.items, ...last.items].map(rowId), ids)
      assert.equal(last.nextAfter, null)
      assert.equal((await request(`/${ids[0]}`)).body.data.threadId, threadId)
      assert.deepEqual((await request('/page', { before: String(last.previousBefore) })).body.data, page)
      const listed = chatRoutineSummaries()
      assert.equal(listed.length, 50)
      assert.deepEqual([...listed, ...chatRoutineSummaries({ after: listed[49].id })].map(rowId), ids)
      const path = `/${ids[50]}`
      const detail = (await request(path)).body.data
      assert.equal(detail.message, message)
      assert.equal(chatRoutineSummaries({ id: ids[50] })[0].revision, detail.revision)
      assert.equal((await request('/page', {}, 2)).status, 403)
      assert.equal((await request(path, {}, 2)).status, 403)
      assert.equal((await request('/1e2')).status, 400)
      for (const query of [{ after: ['1', '2'] }, { before: '0' }, { after: '9007199254740992' }, { after: '1', before: '3' }, { preview: 'true' }, { limit: '51' }]) {
        assert.equal((await request('/page', query)).status, 400)
      }
      const edit = { revision: detail.revision, body: { ...detail, name: 'Saved', active: false } }
      assert.equal((await request(path, {}, 1, edit)).status, 200)
      assert.equal(ChatRoutineStore.find(detail.id)?.message, message)
      assert.equal((await request(path, {}, 1, edit)).status, 409)
      // A different tab can change the instruction after page-check but before the final HTTP request.
      const reviewed = (await request(path)).body.data.revision
      const changed = ChatRoutineStore.update(detail.id, { message: message + '!' })
      for (const action of ['run', 'pause', 'resume']) {
        assert.equal((await request(`${path}/${action}`, {}, 1, { method: 'POST', revision: reviewed })).status, 409, action)
      }
      assert.equal((await request(path, {}, 1, { ...edit, revision: reviewed })).status, 409)
      assert.equal((await request(path, {}, 1, { method: 'DELETE', revision: reviewed })).status, 409)
      assert.deepEqual(ChatRoutineStore.find(detail.id), changed)
      const current = (await request(path)).body.data.revision
      assert.equal((await request(path, {}, 1, { method: 'DELETE', revision: current })).status, 200)
      assert.equal((await request(path)).status, 404)
      assert.equal((await request(path, {}, 1, edit)).status, 404)
      assert.equal((await request('/page')).body.data.nextAfter, null)
    })
  })

  await t.test('manual runs skip an active group, scheduled repeats wait for its completion', async (s) => {
    const room = GroupChatService.create(admin, { profileIds: [mina.id, rui.id], representativeId: rui.id, userProfileId: null })
    const routine = ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name: 'Group', target: 'room', threadId: room.id,
      message: 'Check in.', scheduleType: 'interval', intervalMinutes: 5, chainLimit: 0, maxRunCount: 1 }, 1), status: 'active' })
    const finished = Promise.withResolvers<void>()
    const waiting = Promise.withResolvers<void>()
    let busy = true
    s.mock.method(GroupChatService, 'isRunning', (id: number) => id === room.id && busy)
    s.mock.method(GroupChatService, 'runFinished', (id: number) => {
      if (id !== room.id || !busy) return undefined
      waiting.resolve()
      return finished.promise
    })
    assert.equal((await ChatRoutineRunner.fire(routine.id, { manual: true }))?.lastResult, 'skipped')
    const scheduled = ChatRoutineRunner.fire(routine.id)!
    await Promise.race([waiting.promise, scheduled])
    busy = false
    finished.resolve()
    assert.equal((await scheduled)?.lastResult, 'ok')
    assert.equal(ChatRoutineStore.find(routine.id)?.runCount, 1)
    assert.equal(ChatRoutineStore.find(routine.id)?.status, 'completed')
    assert.equal(ChatRoutineRunner.fire(routine.id), null)
    ChatRoutineStore.delete(routine.id)
  })

  await t.test('routine input is checked against the saving account', () => {
    const theirs = CodexChatStore.createThread(2, 'theirs', 'llm', mina.id)
    assert.throws(() => normalizeChatRoutineInput({ name: 'x', target: 'room', threadId: theirs, message: 'm', scheduleType: 'interval', intervalMinutes: 5 }, 1), /내 채팅방/)
    assert.throws(() => normalizeChatRoutineInput({ name: 'x', target: 'dedicated', profileId: mina.id, message: '', scheduleType: 'interval', intervalMinutes: 5 }, 1), /지시/)
    assert.throws(() => normalizeChatRoutineInput({ name: 'x', target: 'dedicated', profileId: mina.id, message: 'm', scheduleType: 'interval', intervalMinutes: 0 }, 1), /간격/)
    assert.throws(() => normalizeChatRoutineInput({ name: 'x', target: 'dedicated', profileId: mina.id, message: 'm', scheduleType: 'daily', dailyTime: '9:00' }, 1), /HH:mm/)
    const values = normalizeChatRoutineInput({ name: ' Morning ', target: 'dedicated', profileId: mina.id, message: 'Say hi.', scheduleType: 'daily', dailyTime: '09:00' }, 1)
    assert.equal(values.name, 'Morning')
    assert.equal(values.timezone, 'Asia/Seoul')
    assert.equal(values.account_id, 1)
  })

  await t.test('saving a routine without a time zone keeps its own and times the next run in it', async () => {
    const routine = ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name: 'UTC morning', target: 'dedicated', profileId: mina.id, message: 'm', scheduleType: 'daily', dailyTime: '09:00', timezone: 'UTC' }, 1), status: 'active' })
    const router = (await import('../src/routes/chat-routines.routes')).default as any
    const route = router.stack.find((layer: any) => layer.route?.path === '/:id' && layer.route.methods.put).route
    const handler = route.stack[route.stack.length - 1].handle
    const saved = await new Promise<number>((resolve, reject) => {
      let status = 200
      const res = { status(code: number) { status = code; return this }, json() { resolve(status); return this } }
      const body = { name: 'UTC morning', target: 'dedicated', profileId: mina.id, message: 'Changed.', scheduleType: 'daily', dailyTime: '09:00', active: true }
      Promise.resolve(handler({ params: { id: String(routine.id) }, query: {}, body, session: { accountId: 1 } }, res, reject)).catch(reject)
    })
    assert.equal(saved, 200)
    const after = ChatRoutineStore.find(routine.id)!
    assert.equal(after.message, 'Changed.')
    assert.equal(after.timezone, 'UTC')
    assert.match(after.nextRunAt ?? '', /T09:00:00\.000Z$/)
    ChatRoutineStore.delete(routine.id)
  })

  await t.test('a due routine wakes its own room, moves its next time first, and records the outcome', async () => {
    const values = normalizeChatRoutineInput({ name: 'Morning', target: 'dedicated', profileId: mina.id, message: 'Say hi.', scheduleType: 'interval', intervalMinutes: 30 }, 1)
    const routine = ChatRoutineStore.create({ ...values, status: 'active', next_run_at: new Date(Date.now() - 1000).toISOString() })
    await ChatRoutineRunner.poll()
    for (let attempt = 0; attempt < 200 && ChatRoutineRunner.isRunning(routine.id); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    const after = ChatRoutineStore.find(routine.id)!
    assert.equal(after.lastResult, 'ok')
    assert.equal(after.runCount, 1)
    assert.ok(after.nextRunAt && new Date(after.nextRunAt).getTime() > Date.now())
    assert.ok(after.threadId)
    const room = CodexChatStore.findThread(after.threadId!, 1)!
    assert.equal(room.title, 'Morning')
    assert.equal(CodexChatStore.listMessages(room.id).at(-1)?.content, 'mina did it.')
    // Run again by hand: the same room.
    await ChatRoutineRunner.fire(routine.id, { manual: true })
    assert.equal(ChatRoutineStore.find(routine.id)!.threadId, room.id)
    assert.equal(ChatRoutineStore.find(routine.id)!.runCount, 2)
  })

  await t.test('a routine pauses without its account, and stops after three failures in a row', async () => {
    const disabled = ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name: 'Gone', target: 'dedicated', profileId: mina.id, message: 'm', scheduleType: 'interval', intervalMinutes: 5 }, 1), account_id: 9, status: 'active' })
    await ChatRoutineRunner.fire(disabled.id)
    assert.equal(ChatRoutineStore.find(disabled.id)!.status, 'paused')
    assert.match(ChatRoutineStore.find(disabled.id)!.stopReason ?? '', /실행 계정/)

    const off = ChatProfileStore.create({ name: 'Off', engine: 'llm', providerName: 'test', model: 'off', isEnabled: false })
    const offRoom = CodexChatStore.createThread(1, 'off', 'llm', off.id)
    const failing = ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name: 'Broken', target: 'room', threadId: offRoom, message: 'm', scheduleType: 'interval', intervalMinutes: 5 }, 1), status: 'active' })
    for (let attempt = 0; attempt < 3; attempt += 1) await ChatRoutineRunner.fire(failing.id)
    const stopped = ChatRoutineStore.find(failing.id)!
    assert.equal(stopped.lastResult, 'failed')
    assert.equal(stopped.status, 'error_stopped')
    assert.equal(stopped.nextRunAt, null)
  })

  await t.test('a failed last repeat exhausts the schedule but still allows a manual run', async () => {
    const off = ChatProfileStore.create({ name: 'Repeat off', engine: 'llm', providerName: 'test', model: 'off', isEnabled: false })
    const threadId = CodexChatStore.createThread(1, 'repeat failure', 'llm', off.id)
    const input = { name: 'Limited', target: 'room', threadId, message: 'm', scheduleType: 'interval', intervalMinutes: 5, active: true }
    const { id, nextRunAt } = saveChatRoutine(null, { ...input, maxRunCount: 1 }, 1)
    const due = new Date(nextRunAt!)
    await ChatRoutineRunner.poll(due)
    for (let attempt = 0; attempt < 200 && ChatRoutineRunner.isRunning(id); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10))
    const failed = ChatRoutineStore.find(id)!
    assert.equal(failed.runCount, 1)
    assert.equal(failed.lastResult, 'failed')
    assert.ok(failed.lastError && failed.stopReason?.includes(failed.lastError))
    assert.equal(failed.status, 'error_stopped')
    assert.equal(failed.nextRunAt, null)
    const nextInterval = new Date(due.getTime() + 5 * 60_000)
    await ChatRoutineRunner.poll(nextInterval)
    assert.equal(ChatRoutineStore.find(id)?.runCount, 1)
    assert.throws(() => saveChatRoutine(id, { ...input, maxRunCount: 1 }, 1), /최대 실행 횟수/)
    assert.throws(() => saveChatRoutine(id, input, 1), /최대 실행 횟수/)
    assert.throws(() => setChatRoutineActive(id, true), /최대 실행 횟수/)

    // Older servers left exhausted routines active with the next time already set.
    ChatRoutineStore.update(id, { status: 'active', next_run_at: nextInterval.toISOString(), stop_reason: null })
    await ChatRoutineRunner.poll(nextInterval)
    assert.equal(ChatRoutineRunner.isRunning(id), false)
    const stopped = ChatRoutineStore.find(id)!
    assert.deepEqual([stopped.status, stopped.runCount, stopped.nextRunAt, stopped.lastError], ['error_stopped', 1, null, failed.lastError])
    assert.equal((await ChatRoutineRunner.fire(id, { manual: true }))?.runCount, 2)
    assert.equal(saveChatRoutine(id, { ...input, maxRunCount: 3 }, 1).status, 'active')
    ChatRoutineStore.delete(id)
  })

  await t.test('a failed scheduled one-time routine stops for explicit recovery', async (sub) => {
    const off = ChatProfileStore.create({ name: 'Once off', engine: 'llm', providerName: 'test', model: 'off', isEnabled: false })
    const room = CodexChatStore.createThread(1, 'once failure', 'llm', off.id)
    const due = new Date(Date.now() - 1000).toISOString()
    const routine = ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name: 'Once failure', target: 'room', threadId: room, message: 'm', scheduleType: 'once', runAt: due }, 1), status: 'active', next_run_at: due })
    const fire = ChatRoutineRunner.fire
    let pending: ReturnType<typeof fire> | undefined
    sub.mock.method(ChatRoutineRunner, 'fire', (...args: Parameters<typeof fire>) => {
      const result = fire(...args)
      if (args[0] === routine.id) pending = result
      return result
    })
    await ChatRoutineRunner.poll()
    assert.ok(pending)
    await pending
    const failed = ChatRoutineStore.find(routine.id)!
    assert.equal(failed.lastResult, 'failed')
    assert.equal(failed.status, 'error_stopped', 'a consumed once schedule must not stay active with no next run')
    assert.equal(failed.nextRunAt, null)
    assert.equal(failed.runCount, 1)
    assert.ok(failed.stopReason)
  })

  await t.test('a one-time routine ends after its run, but not after a manual one', async () => {
    const once = ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name: 'Once', target: 'dedicated', profileId: mina.id, message: 'm', scheduleType: 'once', runAt: new Date(Date.now() + 3600_000).toISOString() }, 1), status: 'active' })
    await ChatRoutineRunner.fire(once.id, { manual: true })
    assert.equal(ChatRoutineStore.find(once.id)!.status, 'active')
    await ChatRoutineRunner.fire(once.id)
    assert.equal(ChatRoutineStore.find(once.id)!.status, 'completed')
  })

  await t.test('the stop-everything switch holds due routines and schedules until it is off again', async () => {
    const { AutomationSwitch } = await import('../src/services/automationSwitch')
    const due = new Date(Date.now() - 1000).toISOString()
    const routine = ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name: 'Held', target: 'dedicated', profileId: mina.id, message: 'm', scheduleType: 'interval', intervalMinutes: 5 }, 1), status: 'active', next_run_at: due })
    const workflowId = GraphWorkflowModel.create({ name: 'held', graph } as any)
    const schedule = GraphWorkflowScheduleModel.create({ graph_workflow_id: workflowId, name: 'held', schedule_type: 'interval', interval_minutes: 5, status: 'active', confirmed_graph_version: 1, next_run_at: due, run_as_account_id: 1 } as any)
    assert.equal(AutomationSwitch.setPaused(true), true)
    await ChatRoutineRunner.poll()
    await (GraphWorkflowScheduleService as any).pollDueSchedules()
    assert.equal(ChatRoutineStore.find(routine.id)!.runCount, 0)
    assert.equal(ChatRoutineStore.find(routine.id)!.nextRunAt, due)
    assert.equal(GraphWorkflowScheduleModel.findById(schedule)!.last_execution_id ?? null, null)
    assert.equal(AutomationSwitch.setPaused(false), false)
    await (GraphWorkflowScheduleService as any).pollDueSchedules()
    assert.notEqual(GraphWorkflowScheduleModel.findById(schedule)!.last_execution_id ?? null, null)
    ChatRoutineStore.delete(routine.id)
  })

  await t.test('the stop-everything route takes only true or false and announces each actual change to every signed-in account', async () => {
    const { AutomationSwitch } = await import('../src/services/automationSwitch')
    const { RuntimeEventBroadcaster } = await import('../src/services/runtime-events/runtimeEventBroadcaster')
    const router = (await import('../src/routes/chat-routines.routes')).default as any
    const route = router.stack.find((layer: any) => layer.route?.path === '/switch' && layer.route.methods.put).route
    const put = (body: unknown) => {
      let status = 200
      let data: any
      const res = { status(code: number) { status = code; return this }, json(value: unknown) { data = value; return this } }
      route.stack[route.stack.length - 1].handle({ body }, res)
      return { status, paused: data.data?.paused }
    }
    const frames: string[] = []
    const stream = RuntimeEventBroadcaster.register({
      res: { write: (chunk: string) => frames.push(chunk), end() {} } as any,
      accountId: 2, isAdmin: false, topics: ['graph-schedule'], resumeCursor: null, revalidateAccess: () => ({ ok: true }),
    })
    const announced = () => frames.filter((frame) => frame.includes('event: automation.switch.changed')).map((frame) => JSON.parse(frame.split('data: ')[1]).payload)
    try {
      assert.deepEqual(put({ paused: true }), { status: 200, paused: true })
      for (const body of [undefined, {}, { paused: null }, { paused: 'false' }, { paused: 0 }, { paused: [] }]) assert.equal(put(body).status, 400)
      assert.equal(AutomationSwitch.isPaused(), true)
      assert.deepEqual(put({ paused: true }), { status: 200, paused: true })
      assert.deepEqual(announced(), [{ paused: true }])
      assert.deepEqual(put({ paused: false }), { status: 200, paused: false })
      assert.deepEqual(announced(), [{ paused: true }, { paused: false }])
    } finally {
      AutomationSwitch.setPaused(false)
      stream.close()
      RuntimeEventBroadcaster.shutdown()
    }
  })

  await t.test('shutdown holds new routines and drains an interrupted wake before allowing a restart', async (sub) => {
    const room = CodexChatStore.createThread(1, 'shutdown', 'llm', mina.id)
    const due = '2020-01-01T00:00:00.000Z'
    const once = (name: string) => ChatRoutineStore.create({ ...normalizeChatRoutineInput({ name, target: 'room', threadId: room, message: 'm', scheduleType: 'once', runAt: due }, 1), status: 'active', next_run_at: due })
    let entered!: () => void, release!: () => void
    const started = new Promise<void>((resolve) => { entered = resolve })
    const held = new Promise<void>((resolve) => { release = resolve })
    const engine = sub.mock.method(CodexChatService, 'sendMessage', async () => { entered(); await held })
    const active = once('in progress')
    await ChatRoutineRunner.poll()
    await started
    const waiting = once('still due')
    let drained = false
    const shutdown = ChatRoutineRunner.stopAndDrain().then(() => { drained = true })
    try {
      await ChatRoutineRunner.poll()
      assert.equal(ChatRoutineStore.find(waiting.id)!.nextRunAt, due)
      assert.throws(() => ChatRoutineRunner.fire(waiting.id, { manual: true }), (e: unknown) => (e as { status: number }).status === 503)
      assert.equal(drained, false)
    } finally {
      release()
      await shutdown
      engine.mock.restore()
    }
    const after = ChatRoutineStore.find(active.id)!
    assert.deepEqual([after.status, after.lastResult, after.runCount], ['error_stopped', 'failed', 1])
    ChatRoutineStore.delete(waiting.id)
    ChatRoutineRunner.start()
    assert.equal((await ChatRoutineRunner.fire(active.id, { manual: true }))?.lastResult, 'ok')
    assert.equal(ChatRoutineStore.find(active.id)!.runCount, 2)
  })

  // ---- Workflow nodes ------------------------------------------------------------------------------------------------
  async function runNode(operationKey: string, inputs: Record<string, unknown>, requester: number | null, handler = CHAT_NODE_HANDLERS[operationKey]) {
    const nodeGraph = { nodes: [{ id: 'n', module_id: moduleFor(operationKey).id, position: { x: 0, y: 0 }, input_values: {} }], edges: [] }
    const workflowId = GraphWorkflowModel.create({ name: `run ${operationKey}`, graph: nodeGraph } as any)
    const executionId = GraphExecutionModel.create({ graph_workflow_id: workflowId, graph_version: 1, requested_by_account_id: requester } as any)
    const context = {
      executionId, workflow: { id: workflowId, name: 'Night shift', graph: nodeGraph }, modulesById: new Map(), artifactsByNode: new Map(),
      signal: new AbortController().signal, abort: () => {}, getAbortReason: () => null, requestedByAccountId: requester,
    } as any
    await handler(context, nodeGraph.nodes[0] as any, parseModuleDefinition(moduleFor(operationKey)), inputs)
    const artifacts = context.artifactsByNode.get('n') as Record<string, { value: any }>
    return { workflowId, out: Object.fromEntries(Object.entries(artifacts).map(([key, artifact]) => [key, artifact.value])) as Record<string, any> }
  }

  await t.test('the wake node answers with the character’s reply and keeps its own room', async () => {
    assert.ok(getSupportedSystemOperationKeys().includes('system.wake_chat_room'))
    assert.ok(getSupportedSystemOperationKeys().includes('system.read_runtime_status'))
    const { out } = await runNode('system.wake_chat_room', { target: 'dedicated', profile_id: mina.id, message: 'Report.' }, 1)
    assert.equal(out.text, 'mina did it.')
    assert.equal(out.replies.status, 'ok')
    const room = CodexChatStore.findThread(out.room_id, 1)!
    assert.equal(room.title, 'Night shift · Mina')
    const sent = CodexChatStore.listMessages(room.id).find((message) => message.role === 'user')!
    assert.equal(sent.routing?.routine?.source, 'workflow')

    const picked = CodexChatStore.createThread(1, 'picked', 'llm', rui.id)
    const { out: roomOut } = await runNode('system.wake_chat_room', { target: 'room', room_id: picked, message: 'Report.' }, 1)
    assert.equal(roomOut.room_id, picked)
    assert.equal(roomOut.text, 'rui did it.')

    await withAuthConfigured(async () => {
      await assert.rejects(runNode('system.wake_chat_room', { target: 'dedicated', profile_id: mina.id, message: 'Report.' }, null), /저장한 계정이 기록되지 않았어/)
    })
  })

  await t.test('the status node reports idle servers, filtered by tag, and none while ComfyUI work waits', async (s) => {
    const server = (id: number, tags: string[]) => ({ id, name: `S${id}`, endpoint: `http://s${id}.invalid`, backend_type: 'modal', capacity: 1, routing_tags: tags, is_active: true, is_default: false, created_date: '', updated_date: '' })
    s.mock.method(ComfyUIServerModel, 'findActiveServers', () => [server(1, ['gpu']), server(2, [])])
    const handler = executeReadRuntimeStatusNode as any
    const all = await runNode('system.read_runtime_status', {}, 1, handler)
    assert.equal(all.out.has_idle, true)
    assert.deepEqual(all.out.idle_server_ids, [1, 2])
    const tagged = await runNode('system.read_runtime_status', { server_tag: 'GPU' }, 1, handler)
    assert.deepEqual(tagged.out.idle_server_ids, [1])
    s.mock.method(GenerationQueueModel, 'getStatusCounts', () => ({ queued: 2, dispatching: 0, running: 0, completed: 0, failed: 0, cancelled: 0 }))
    const busy = await runNode('system.read_runtime_status', {}, 1, handler)
    assert.equal(busy.out.has_idle, false)
    assert.equal(busy.out.queue_waiting, 2)
  })
})

import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { after, before, test } from 'node:test'
import express from 'express'
import sharp from 'sharp'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase, db } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { runtimePaths } from '../src/config/runtimePaths'
import { AuthPermissionGroup } from '../src/models/AuthPermissionGroup'
import { invalidateConfiguredAuthCache } from '../src/services/auth/sessionAccess'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { GraphWorkflowScheduleModel } from '../src/models/GraphWorkflowSchedule'
import { GraphExecutionModel } from '../src/models/GraphExecution'
import { ModuleDefinitionModel } from '../src/models/ModuleDefinition'
import { WorkflowModel } from '../src/models/Workflow'
import { GenerationQueueModel } from '../src/models/GenerationQueue'
import { GenerationQueueService } from '../src/services/generationQueueService'
import { ComfyUIService } from '../src/services/comfyuiService'
import { HistoryQueryRepository } from '../src/repositories/history/HistoryQueryRepository'
import { ChatLorebookStore } from '../src/services/codex-chat/chatLorebook'
import { OwnedLorebookStore } from '../src/services/codex-chat/chatLorebookFiles'
import { ChatProfileStore } from '../src/services/codex-chat/chatProfiles'
import { CodexChatStore } from '../src/services/codex-chat/codexChatStore'
import { GraphWorkflowExecutor, recordFailedGraphRun } from '../src/services/graphWorkflowExecutor'
import { GraphWorkflowExecutionQueue } from '../src/services/graphWorkflowExecutionQueue'
import { GraphWorkflowScheduleService } from '../src/services/graphWorkflowScheduleService'
import { executeComfyModule } from '../src/services/graph-workflow-executor/execute-comfy'
import { assertRunnerInputsAllowed, assertSaverMayUseProfiles, validateGraphRunInputs } from '../src/services/graph-workflow-executor/graphRunRules'
import { executeGenerationQueueJob } from '../src/services/generation-queue/queueJobExecutors'
import { withInputImageGrant } from '../src/services/workflowInputImages'
import { graphWorkflowRoutes } from '../src/routes/graphWorkflows'
import { workflowRoutes } from '../src/routes/workflows'
import publicWorkflowRoutes from '../src/routes/public-workflows.routes'
import { requireRunAccess } from '../src/middleware/authMiddleware'

/**
 * The run rules: the inside of a workflow is its maker's and is never checked against the runner; a runner answers
 * only for what they put in; runs and their results belong to the runner (and administrators).
 */

const hash = 'a'.repeat(48)
const ref = { composite_hash: hash }
let admin = 0
let guest = 0
let other = 0
let reader = 0
let runner = 0
let account = 0
let origin = ''
let server: http.Server

function createAccount(name: string, permissionKeys: string[], type = 'guest') {
  const id = Number(getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', ?)").run(name, type).lastInsertRowid)
  if (type === 'guest') AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name, permissionKeys }).id, id)
  return id
}

const port = (key: string, data_type = 'text') => ({ key, label: key, direction: 'input' as const, data_type: data_type as never })
function module(name: string, operationKey: string, inputs: ReturnType<typeof port>[], outputs: string[] = ['out']) {
  return ModuleDefinitionModel.create({
    name, engine_type: 'system', authoring_source: 'manual', template_defaults: { operation_key: operationKey },
    exposed_inputs: inputs, output_ports: outputs.map((key) => ({ key, label: key, direction: 'output' as const, data_type: 'any' as never })),
  })
}
function graphOf(moduleId: number, input_values: Record<string, unknown>, exposed: string[] = []) {
  return {
    nodes: [{ id: 'n', module_id: moduleId, position: { x: 0, y: 0 }, input_values }], edges: [],
    metadata: { exposed_inputs: exposed.map((key) => ({ id: key, node_id: 'n', port_key: key, label: key, data_type: 'any' as never, module_id: moduleId, direction: 'input' as const })) },
  } as never
}
const save = (name: string, graph: never, saved_by_account_id?: number) => GraphWorkflowModel.create({ name, graph, saved_by_account_id })

async function call(as: number, method: string, url: string, body?: unknown) {
  account = as
  const response = await fetch(origin + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: response.status, body: await response.json().catch(() => null) as any }
}

before(async () => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeApiGenerationDb()
  admin = createAccount('rules-admin', [], 'admin')
  guest = createAccount('rules-guest', [])
  runner = createAccount('rules-runner', ['page.generation.view'])
  other = createAccount('rules-other', [])
  reader = createAccount('rules-reader', ['content.read'])
  invalidateConfiguredAuthCache()
  await fs.promises.mkdir(runtimePaths.uploadsDir, { recursive: true })
  const imagePath = path.join(runtimePaths.uploadsDir, 'rules.png')
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#3366cc' } }).png().toBuffer()
  await fs.promises.writeFile(imagePath, image)
  const folder = (db.prepare('SELECT id FROM watched_folders ORDER BY id LIMIT 1').get() as { id: number }).id
  db.prepare("INSERT INTO media_items (composite_hash, prompt) VALUES (?, 'image prompt')").run(hash)
  db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, mime_type) VALUES (?, ?, ?, ?, 'image/png')").run(hash, imagePath, folder, image.length)
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    Object.assign(req, { session: { authenticated: true, accountId: account, accountType: account === admin ? 'admin' : 'guest' } })
    next()
  })
  app.use('/api/graph-workflows', graphWorkflowRoutes)
  app.use('/api/workflows', workflowRoutes)
  app.use('/api/public-workflows', publicWorkflowRoutes)
  app.get('/api/run-access', requireRunAccess, (_req, res) => { res.json({}) })
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/graph-workflows`
})

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  await GraphWorkflowExecutionQueue.stop()
  getAuthDb().close()
  closeApiGenerationDb()
  closeUserSettingsDb()
  closeDatabase()
  await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
})

test('no node checks the runner: only the run rules read rights', () => {
  const dir = path.resolve(__dirname, '../src/services/graph-workflow-executor')
  const checks = fs.readdirSync(dir).filter((name) => name.endsWith('.ts')
    && /requireRequesterRight|requesterHasRight|requireRequesterPermission|requireContextRight|requireContextPermission/.test(fs.readFileSync(path.join(dir, name), 'utf8')))
  assert.deepEqual(checks, ['graphRunRules.ts'])
})

test('a runner without any right gets the result of what the maker stored', async () => {
  const image = (key: string) => port(key, 'image')
  const constant = module('constant', 'system.constant_image', [image('image'), port('mask', 'mask'), { ...image('others'), multiple: true } as never, port('references', 'json')])
  const runs = [
    save('load image', graphOf(module('load', 'system.load_image_from_reference', [port('composite_hash')]), { composite_hash: hash })),
    save('load prompt', graphOf(module('prompt', 'system.load_prompt_from_reference', [port('composite_hash')]), { composite_hash: hash })),
    save('image', graphOf(constant, { image: ref })),
    save('mask', graphOf(constant, { image: ref, mask: ref })),
    save('many', graphOf(constant, { image: ref, others: [ref] })),
    save('references', graphOf(constant, { image: ref, references: JSON.stringify([{ role: 'item', data_url: ref }]) })),
  ]
  for (const id of runs) {
    for (const requestedByAccountId of [guest, null]) {
      assert.equal((await GraphWorkflowExecutor.execute(id, { requestedByAccountId })).status, 'completed', `${id} as ${requestedByAccountId}`)
    }
  }
  // A schedule saved before accounts were recorded keeps running.
  const runAt = new Date(Date.now() - 60_000).toISOString()
  const scheduleId = GraphWorkflowScheduleModel.create({ graph_workflow_id: runs[2], name: 'old', schedule_type: 'once', status: 'active', run_at: runAt, next_run_at: runAt, run_as_account_id: null })
  await (GraphWorkflowScheduleService as any).handleDueSchedule(GraphWorkflowScheduleModel.findById(scheduleId)!, new Date())
  const executionId = GraphWorkflowScheduleModel.findById(scheduleId)!.last_execution_id!
  assert.equal((await GraphWorkflowExecutor.execute(runs[2], { executionId })).status, 'completed')
})

test('a ComfyUI node\'s library image reaches the queue under a grant bound to that input', async (t) => {
  const fields = [{ id: 'image', type: 'image' }]
  const workflowId = WorkflowModel.create({ name: 'graph comfy', workflow_json: '{}', marked_fields: fields as any })
  const context = {
    executionId: 1, workflow: { id: 1, name: 'graph', graph: { nodes: [], edges: [] } },
    requestedByAccountId: guest, requestedByAccountType: 'guest', signal: new AbortController().signal, getAbortReason: () => null,
  } as any
  t.mock.method(ComfyUIService.prototype, 'uploadInputImage', async () => { throw new Error('upload reached') })
  t.mock.method(GenerationQueueService, 'waitForTerminalJob', async () => ({ status: 'failed', failure_message: 'job queued' } as any))
  t.mock.method(GenerationQueueService, 'requestDispatch', () => {})
  const node = { id: 'comfy', input_values: { image: ref } } as any
  await assert.rejects(executeComfyModule(context, node, { name: 'queue', source_workflow_id: workflowId, template_defaults: {}, output_ports: [] } as any, node.input_values), /job queued/)
  const { id } = getUserSettingsDb().prepare('SELECT id FROM generation_queue_jobs ORDER BY id DESC LIMIT 1').get() as { id: number }
  const job = GenerationQueueModel.findById(id)!
  assert.deepEqual([job.requested_by_account_id, job.requested_by_account_type], [guest, 'guest'])
  assert.equal(JSON.parse(job.request_payload).__conaiMcpImageGrant.kind, 'graph')
  await assert.rejects(executeGenerationQueueJob(job, null, {} as any), /upload reached/)

  const payload = JSON.parse(job.request_payload)
  const changed = { ...job, request_payload: JSON.stringify({ ...payload, prompt_data: { image: { composite_hash: 'c'.repeat(48) } } }) }
  await assert.rejects(executeGenerationQueueJob(changed as never, null, {} as any), /Invalid MCP queue image authorization/)
  const bare = { ...job, request_payload: JSON.stringify({ ...payload, __conaiMcpImageGrant: undefined }) }
  await assert.rejects(executeGenerationQueueJob(bare as never, null, {} as any), /content\.read/, 'a plain submission still reads as its account')

  GenerationQueueModel.update(id, { status: 'failed' } as any)
  const retried = GenerationQueueService.retryJob(id, { preserveGraphOrigin: true })!
  await assert.rejects(executeGenerationQueueJob(GenerationQueueModel.findById(retried.id)!, null, {} as any), /upload reached/, 'a retry keeps the grant')
})

test('a runner answers for what they put in', () => {
  const ports = ['image', 'profile_id', 'room_id', 'lorebook_id', 'character_setting_id', 'composite_hash', 'reference', 'text']
  const moduleId = module('inputs', 'system.constant_text', ports.map((key) => port(key)))
  const limited = ChatProfileStore.create({ name: 'Limited', engine: 'codex' })
  getUserSettingsDb().prepare("UPDATE llm_chat_profiles SET allowed_group_keys = ? WHERE id = ?").run(JSON.stringify(['vip']), limited.id)
  const room = CodexChatStore.createThread(guest, 'mine', 'llm', limited.id)
  const otherRoom = CodexChatStore.createThread(other, 'not mine', 'llm', limited.id)
  const global = ChatLorebookStore.create({ name: 'World', entries: [] } as any)
  const chatBook = OwnedLorebookStore.saveChatBook(otherRoom, [{ keys: ['x'], content: 'x' }])!
  const graph = graphOf(moduleId, { image: ref, room_id: otherRoom, profile_id: limited.id }, ports)
  const as = (accountId: number | null) => ({ requester: { accountId, accountType: null } })
  const allowed = (values: Record<string, unknown>, runner: any = as(guest)) => assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, values, runner), JSON.stringify(values))
  const refused = (values: Record<string, unknown>, runner: any = as(guest)) => assert.throws(() => assertRunnerInputsAllowed(graph, values, runner), { name: 'GraphRunInputError' }, JSON.stringify(values))
  const picked = { composite_hash: 'b'.repeat(48) }

  allowed({ text: 'hello', image: 'data:image/png;base64,eA==' })
  allowed({ image: ref, room_id: otherRoom, profile_id: limited.id })
  refused({ image: picked })
  refused({ text: JSON.stringify(picked) })
  refused({ image: [picked] })
  refused({ text: { nested: [{ data_url: picked }] } })
  refused({ composite_hash: 'b'.repeat(48) })
  refused({ reference: 'b'.repeat(48) })
  refused({ character_setting_id: 3 })
  refused({ lorebook_id: chatBook.id })
  allowed({ lorebook_id: global.id })
  refused({ room_id: otherRoom + 1000 })
  allowed({ room_id: room })
  allowed({ lorebook_id: chatBook.id, room_id: otherRoom }, as(other))

  // Their own upload is theirs, without reading the library; another account's grant is not.
  allowed({ image: withInputImageGrant(picked, guest) })
  refused({ image: withInputImageGrant(picked, other) })
  refused({ image: { ...withInputImageGrant(picked, guest), composite_hash: 'd'.repeat(48) } })

  allowed({ image: picked, character_setting_id: 3 }, as(reader))
  allowed({ image: picked }, as(admin))
  allowed({ image: picked }, {})
  refused({ image: picked }, { keyGroup: null })

  const open = graphOf(moduleId, {}, ports)
  assert.throws(() => assertRunnerInputsAllowed(open, { profile_id: limited.id }, as(guest)), { name: 'GraphRunInputError' })
  assert.throws(() => assertSaverMayUseProfiles(open === null ? open : graphOf(moduleId, { profile_id: limited.id }), null, guest), { name: 'GraphRunInputError' })
  assert.doesNotThrow(() => assertSaverMayUseProfiles(graphOf(moduleId, { profile_id: limited.id, text: 'new' }), graphOf(moduleId, { profile_id: limited.id }), guest), 'an unchanged character is left alone')
  assert.doesNotThrow(() => assertSaverMayUseProfiles(graphOf(moduleId, { profile_id: limited.id }), null, admin))
})

test('runs belong to the account that started them', async (t) => {
  t.mock.method(GraphWorkflowExecutionQueue as any, 'processQueue', () => {})
  const moduleId = module('text', 'system.constant_text', [port('text'), port('image', 'image')])
  const id = save('owned', graphOf(moduleId, { text: 'x' }, ['text', 'image']))
  AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: 'rules-page', permissionKeys: ['page.generation.view'] }).id, guest)
  invalidateConfiguredAuthCache()
  const started = await call(guest, 'POST', `/${id}/execute`, { input_values: { text: 'hi' } })
  assert.equal(started.status, 201)
  const executionId = started.body.data.executionId as number
  assert.equal((await call(guest, 'POST', `/${id}/execute`, { input_values: { image: { composite_hash: 'b'.repeat(48) } } })).status, 403)
  assert.equal((await call(guest, 'POST', '/schedules', { graph_workflow_id: id, name: 's', schedule_type: 'interval', interval_minutes: 5, input_values: { image: { composite_hash: 'b'.repeat(48) } } })).status, 403)
  assert.equal((await call(guest, 'POST', `/${id}/nodes/n/execute`, {})).status, 403, 'running one node is an editing tool')

  for (const url of [`/executions/${executionId}`, `/executions/${executionId}/status`, `/executions/${executionId}/progress`]) {
    assert.equal((await call(guest, 'GET', url)).status, 200, url)
    assert.equal((await call(admin, 'GET', url)).status, 200, url)
    for (const stranger of [other, reader]) assert.equal((await call(stranger, 'GET', url)).status, 404, url)
  }
  const listed = async (as: number) => (await call(as, 'GET', `/${id}/executions`)).body
  assert.deepEqual([(await listed(guest)).data.length, (await listed(guest)).meta.total], [1, 1])
  assert.deepEqual([(await listed(reader)).data.length, (await listed(reader)).meta.total], [0, 0])
  assert.equal((await listed(admin)).data.length, 1)
  const browsed = async (as: number) => (await call(as, 'GET', '/browse-content')).body.data.executions.filter((run: any) => run.graph_workflow_id === id).length
  assert.deepEqual([await browsed(guest), await browsed(other), await browsed(admin)], [1, 0, 1])
  const reserved = async (as: number) => (await call(as, 'GET', '/reservations')).body.data.executions.filter((run: any) => run.graph_workflow_id === id).length
  assert.deepEqual([await reserved(guest), await reserved(other), await reserved(admin)], [1, 0, 1])

  GraphExecutionModel.setOutput(executionId, { node_id: 'n', source_node_id: 'n', source_port_key: 'out', type: 'image', composite_hash: hash } as any)
  const cover = async (as: number) => (await call(as, 'GET', '/covers')).body.data[id] ?? null
  const media = `/api/graph-workflows/executions/${executionId}/media/${hash}`
  assert.deepEqual([await cover(guest), await cover(other), await cover(reader)], [media, null, `/api/images/${hash}/thumbnail`])
  const image = async (as: number, imageHash = hash) => {
    account = as
    return (await fetch(origin + `/executions/${executionId}/media/${imageHash}`)).status
  }
  assert.deepEqual([await image(guest), await image(admin), await image(other), await image(reader), await image(guest, 'b'.repeat(48))], [200, 200, 404, 404, 404], 'a library image as the result is shown to its runner')

  for (const stranger of [other, reader]) assert.equal((await call(stranger, 'POST', `/executions/${executionId}/cancel`)).status, 404)
  assert.equal(GraphExecutionModel.findById(executionId)!.status, 'queued')
  assert.equal((await call(guest, 'POST', `/executions/${executionId}/cancel`)).body.success, true)

  recordFailedGraphRun({ executionId, workflowId: id, workflowName: 'owned', errorMessage: 'boom', requestedByAccountId: guest })
  const [row] = HistoryQueryRepository.findAllWithMetadata({ graph_workflow_id: id } as any)
  assert.deepEqual([row.requested_by_account_id, row.requested_by_account_type], [guest, 'guest'], 'the runner finds it in their own history')
})

test('the generation page opens workflows for running, without how they are built', async () => {
  const base = origin.replace('/graph-workflows', '')
  const as = async (who: number, url: string) => {
    account = who
    const response = await fetch(base + url)
    return { status: response.status, body: await response.json().catch(() => null) as any }
  }
  assert.deepEqual([(await as(runner, '/run-access')).status, (await as(reader, '/run-access')).status, (await as(other, '/run-access')).status], [200, 200, 403])

  const moduleId = module('secret', 'system.constant_image', [port('image', 'image'), port('secret')])
  const id = save('run view', graphOf(moduleId, { image: ref, secret: 'how it is made' }, ['image']))
  const seen = (await as(runner, `/graph-workflows/${id}`)).body.data
  assert.deepEqual([seen.run_only, seen.graph.nodes, seen.graph.edges, seen.graph_json], [true, [], [], undefined])
  assert.equal(JSON.stringify(seen).includes('how it is made'), false)
  const [input] = seen.graph.metadata.exposed_inputs
  assert.equal(input.default_value.composite_hash, hash, 'the maker\'s own value is what the form starts with')
  account = runner
  assert.equal((await fetch(`${origin}/input-images/${hash}?grant=${input.default_value.grant}`)).status, 200)
  account = other
  assert.equal((await fetch(`${origin}/input-images/${hash}?grant=${input.default_value.grant}`)).status, 404)
  assert.equal((await as(admin, `/graph-workflows/${id}`)).body.data.graph.nodes.length, 1)
  assert.equal((await as(reader, '/graph-workflows/node-options/llm-models')).status === 403, false)
  assert.equal((await as(runner, '/graph-workflows/node-options/llm-models')).status, 403)
  assert.equal((await call(runner, 'POST', `/${id}/execute`, { input_values: { image: input.default_value } })).status, 201)
  assert.equal((await call(other, 'POST', `/${id}/execute`, {})).status, 403, 'running by id needs the generation page')

  const comfyId = WorkflowModel.create({
    name: 'comfy run view', workflow_json: JSON.stringify({ 1: { class_type: 'CLIPTextEncode', inputs: { text: 'inner' } } }),
    marked_fields: [{ id: 'a', label: 'A', type: 'text', jsonPath: '1.inputs.text' }, { id: 'b', label: 'B', type: 'text', jsonPath: '1.inputs.b', hidden: true, default_value: 'fixed' }] as any,
  })
  for (const url of ['/workflows', `/workflows/${comfyId}`]) {
    const { data } = (await as(runner, url)).body
    const workflow = Array.isArray(data) ? data.find((item: any) => item.id === comfyId) : data
    assert.deepEqual([workflow.workflow_json || '', workflow.api_endpoint, workflow.marked_fields.map((field: any) => field.id)], ['', '', ['a']], url)
  }
  assert.match((await as(admin, `/workflows/${comfyId}`)).body.data.workflow_json, /inner/)
  for (const url of [`/workflows/${comfyId}/export`, `/workflows/${comfyId}/history`, '/workflows/deleted']) assert.equal((await as(runner, url)).status, 403, url)
})

test('saving a graph records who may be named as its maker', async () => {
  const editor = createAccount('rules-editor', ['content.read', 'content.edit'])
  const moduleId = module('maker', 'system.constant_text', [port('text')])
  const created = await call(editor, 'POST', '', { name: 'made', graph: graphOf(moduleId, { text: 'x' }) })
  assert.equal(created.status, 201)
  const id = created.body.data.id as number
  assert.equal(GraphWorkflowModel.findById(id)!.saved_by_account_id, editor)
  await call(admin, 'PUT', `/${id}`, { name: 'renamed' })
  assert.equal(GraphWorkflowModel.findById(id)!.saved_by_account_id, editor)
  await call(admin, 'PUT', `/${id}`, { graph: graphOf(moduleId, { text: 'y' }) })
  assert.equal(GraphWorkflowModel.findById(id)!.saved_by_account_id, admin)
  assert.equal((await call(guest, 'GET', `/${id}/export`)).status, 403)
})

test('a node workflow is published on one set of addresses, and not when a runner could steer the server', async () => {
  const constant = module('public constant', 'system.constant_text', [port('text')], ['text'])
  const call_api = module('public call api', 'system.call_api', [port('url'), port('body')])
  const graph = graphOf(constant, { text: 'made by the maker' }, ['text'])
  const body = { name: 'public', graph, is_public_page: true, public_slug: 'My Page', public_queue_max_count: 2 }
  const created = await call(admin, 'POST', '', body)
  assert.equal(created.status, 201)
  const id = created.body.data.id
  assert.deepEqual((await call(admin, 'GET', `/${id}`)).body.data.public_slug, 'my-page')

  // The address is one space: another node workflow and a ComfyUI workflow are both refused it.
  assert.equal((await call(admin, 'POST', '', { ...body, name: 'second' })).status, 409)
  const comfy = await call(admin, 'POST', '/../workflows', { name: 'comfy taken', workflow_json: '{"1":{"class_type":"X","inputs":{}}}', is_public_page: true, public_slug: 'my-page' })
  assert.equal(comfy.status, 409)
  const comfyId = WorkflowModel.create({ name: 'comfy slug', workflow_json: '{}', is_public_page: true, public_slug: 'comfy-page' })
  assert.equal((await call(admin, 'PUT', `/${id}`, { is_public_page: true, public_slug: 'comfy-page' })).status, 409)
  assert.equal((await call(admin, 'PUT', `/${id}`, { is_public_page: true, public_slug: ' ' })).status, 400)
  assert.equal((await call(admin, 'PUT', `/${id}`, { is_public_page: true, public_slug: 'my-page', public_queue_max_count: 2 })).status, 200)
  assert.ok(comfyId)

  // A run input may not reach an address to call or a room to write to, directly or through the nodes between.
  const direct = graphOf(call_api, { url: 'https://example.com' }, ['url'])
  assert.equal((await call(admin, 'POST', '', { ...body, name: 'direct', public_slug: 'direct', graph: direct })).status, 400)
  const edge = (port_key: string) => ({ ...(graph as any), nodes: [...(graph as any).nodes, { id: 'api', module_id: call_api, position: { x: 1, y: 1 }, input_values: { url: 'https://example.com' } }],
    edges: [{ id: 'e', source_node_id: 'n', source_port_key: 'text', target_node_id: 'api', target_port_key: port_key }] })
  const through = await call(admin, 'PUT', `/${id}`, { graph: edge('url') })
  assert.equal(through.status, 400)
  assert.match(through.body.error, /'text'/)
  assert.equal((await call(admin, 'PUT', `/${id}`, { graph: edge('body') })).status, 200)
  assert.equal((await call(admin, 'PUT', `/${id}`, { graph })).status, 200)
})

test('a workflow published before the publish rules is refused at run, with the publish message', async () => {
  const call_api = module('legacy call api', 'system.call_api', [port('url'), port('body')])
  const graph = graphOf(call_api, { url: 'https://example.com' }, ['url'])
  const id = GraphWorkflowModel.create({ name: 'legacy public', graph, public_page: { is_public_page: true, public_slug: 'legacy-page', public_queue_max_count: 2, public_queue_role_limits: null } })
  const publish = await call(admin, 'POST', '', { name: 'legacy again', graph, is_public_page: true, public_slug: 'legacy-again' })
  const run = await call(guest, 'POST', '/../public-workflows/legacy-page/run', { input_values: { url: 'http://127.0.0.1:1' } })
  assert.equal(publish.status, 400)
  assert.equal(run.status, 400)
  assert.equal(run.body.error, publish.body.error)
  assert.equal(GraphExecutionModel.countByWorkflow(id, guest).queued_count, 0)
})

test('anyone signed in runs a published node workflow and gets only their own result', async () => {
  const constant = module('published constant', 'system.constant_text', [port('text')], ['text'])
  const id = (await call(admin, 'POST', '', { name: 'published', graph: graphOf(constant, { text: 'stored' }, ['text']), is_public_page: true, public_slug: 'published', public_queue_max_count: 2, public_queue_role_limits: { 'rules-other': 0 } })).body.data.id
  const pages = '/../public-workflows'
  const list = (await call(guest, 'GET', pages)).body.data
  assert.equal(list.find((entry: any) => entry.public_slug === 'published')?.engine, 'graph')
  const detail = (await call(guest, 'GET', `${pages}/published`)).body.data
  assert.deepEqual(detail.workflow.graph.nodes, [])
  assert.equal(detail.workflow.graph.metadata.exposed_inputs[0].default_value, 'stored')
  assert.equal('public_queue_role_limits' in detail.workflow, false)
  assert.equal('saved_by_account_id' in detail.workflow, false)

  const run = await call(guest, 'POST', `${pages}/published/run`, { count: 2, input_values: { text: 'mine' } })
  assert.equal(run.status, 201)
  assert.equal(run.body.data.executionIds.length, 2)
  assert.equal(GraphExecutionModel.findById(run.body.data.executionIds[0])?.requested_by_account_id, guest)
  assert.equal((await call(guest, 'GET', `/${id}/executions`)).body.data.length, 2)
  assert.equal((await call(other, 'GET', `/${id}/executions`)).body.data.length, 0)
  assert.equal((await call(guest, 'POST', `${pages}/published/run`, { count: 3 })).status, 400, 'over the per-request limit')

  // The per-role limit (0 forbids) holds on the public page and on the generation tab.
  const otherGroup = (getAuthDb().prepare("SELECT group_key FROM auth_permission_groups WHERE name = 'rules-other'").get() as { group_key: string }).group_key
  const runnerGroup = (getAuthDb().prepare("SELECT group_key FROM auth_permission_groups WHERE name = 'rules-runner'").get() as { group_key: string }).group_key
  assert.equal((await call(admin, 'PUT', `/${id}`, { is_public_page: true, public_slug: 'published', public_queue_max_count: 2, public_queue_role_limits: { [otherGroup]: 0, [runnerGroup]: 0 } })).status, 200)
  assert.equal((await call(other, 'POST', `${pages}/published/run`, {})).status, 429)
  assert.equal((await call(runner, 'POST', `/${id}/execute`, {})).status, 429)

  assert.equal((await call(admin, 'PUT', `/${id}`, { is_public_page: false })).status, 200)
  assert.equal((await call(guest, 'GET', `${pages}/published`)).status, 404)
  assert.equal((await call(guest, 'POST', `${pages}/published/run`, {})).status, 404)
})

test('the page of a published node workflow lets its runner bring an input image', async () => {
  const constant = module('upload constant', 'system.constant_image', [port('image', 'image')], ['image'])
  await call(admin, 'POST', '', { name: 'upload', graph: graphOf(constant, {}, ['image']), is_public_page: true, public_slug: 'upload-page' })
  const image = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#99cc33' } }).png().toBuffer()
  const data_url = `data:image/png;base64,${image.toString('base64')}`
  assert.equal((await call(guest, 'POST', '/input-images', { data_url })).status, 403)
  const uploaded = await call(guest, 'POST', '/input-images?publicWorkflow=upload-page', { data_url })
  assert.equal(uploaded.status, 201)
  const run = await call(guest, 'POST', '/../public-workflows/upload-page/run', { input_values: { image: uploaded.body.data } })
  assert.equal(run.status, 201, run.body?.error)
})

test('an on/off run input takes the old true/false text from MCP and chat and hands on a boolean', () => {
  const toggle = { id: 'toggle', node_id: 'n', port_key: 'boolean', label: 'Toggle', data_type: 'boolean' as const, required: true }
  // Workflows saved before the switch still list the old select.
  const savedAsSelect = { ...toggle, ui_data_type: 'select' as const, options: ['true', 'false'] }
  for (const input of [toggle, savedAsSelect]) {
    assert.deepEqual(validateGraphRunInputs([input], { toggle: 'true' }), { toggle: true })
    assert.deepEqual(validateGraphRunInputs([input], { toggle: ' FALSE ' }), { toggle: false })
    assert.deepEqual(validateGraphRunInputs([input], { toggle: false }), { toggle: false }, 'off is a value, not a missing input')
  }
  assert.deepEqual(validateGraphRunInputs([{ ...toggle, default_value: false }], {}), { toggle: false })
  assert.throws(() => validateGraphRunInputs([toggle], { toggle: 'yes' }), /must be a boolean/)
})

const nodeOf = (id: string, module_id: number, input_values: Record<string, unknown> = {}) => ({ id, module_id, position: { x: 0, y: 0 }, input_values })
const edgeOf = (source: string, source_port_key: string, target: string, target_port_key: string) => ({ id: `${source}-${target}`, source_node_id: source, source_port_key, target_node_id: target, target_port_key })
const exposedOf = (id: string, node_id: string, port_key: string) => ({ id, node_id, port_key, label: id, data_type: 'any' as never })

test('a run input answers at the ports it reaches through the nodes between', () => {
  const number = module('reach number', 'system.constant_number', [port('number', 'number')], ['number'])
  const text = module('reach text', 'system.constant_text', [port('text')], ['text'])
  const character = module('reach character', 'system.load_chat_profile', [port('profile_id', 'number')])
  const picture = module('reach picture', 'system.load_image_from_reference', [port('composite_hash')])
  const vip = createAccount('rules-vip', [])
  invalidateConfiguredAuthCache()
  const vipKey = (getAuthDb().prepare("SELECT group_key FROM auth_permission_groups WHERE name = 'rules-vip'").get() as { group_key: string }).group_key
  const members = ChatProfileStore.create({ name: 'Members only', engine: 'codex' })
  getUserSettingsDb().prepare('UPDATE llm_chat_profiles SET allowed_group_keys = ? WHERE id = ?').run(JSON.stringify([vipKey]), members.id)
  const graph = {
    nodes: [nodeOf('number', number), nodeOf('text', text), nodeOf('character', character), nodeOf('picture', picture)],
    edges: [edgeOf('number', 'number', 'character', 'profile_id'), edgeOf('text', 'text', 'picture', 'composite_hash')],
    metadata: { exposed_inputs: [exposedOf('number', 'number', 'number'), exposedOf('text', 'text', 'text')] },
  } as never
  const as = (accountId: number) => ({ requester: { accountId, accountType: null } })

  assert.throws(() => assertRunnerInputsAllowed(graph, { number: members.id }, as(guest)), { name: 'GraphRunInputError' })
  assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { number: members.id }, as(vip)))
  assert.throws(() => assertRunnerInputsAllowed(graph, { text: 'b'.repeat(48) }, as(guest)), { name: 'GraphRunInputError' })
  assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { text: 'b'.repeat(48) }, as(reader)))

  // A character the maker stores in a constant is checked against whoever saves it, and only when it is new.
  const stored = { ...(graph as any), nodes: [nodeOf('number', number, { number: members.id }), ...(graph as any).nodes.slice(1)] }
  assert.throws(() => assertSaverMayUseProfiles(stored, graph, guest), { name: 'GraphRunInputError' })
  assert.doesNotThrow(() => assertSaverMayUseProfiles(stored, graph, vip))
  assert.doesNotThrow(() => assertSaverMayUseProfiles(stored, stored, guest), 'an unchanged character is left alone')
  assert.doesNotThrow(() => assertRunnerInputsAllowed(stored, { number: members.id }, as(guest)), 'the maker\'s own value')
})

test('a node workflow is not published when a runner could pick a character through a constant', async () => {
  const number = module('publish number', 'system.constant_number', [port('number', 'number')], ['number'])
  const character = module('publish character', 'system.load_chat_profile', [port('profile_id', 'number')])
  const graph = {
    nodes: [nodeOf('number', number, { number: 1 }), nodeOf('character', character)],
    edges: [edgeOf('number', 'number', 'character', 'profile_id')],
    metadata: { exposed_inputs: [exposedOf('number', 'number', 'number')] },
  }
  const refused = await call(admin, 'POST', '', { name: 'pick a character', graph, is_public_page: true, public_slug: 'pick-character' })
  assert.equal(refused.status, 400)
  assert.match(refused.body.error, /'number'/)
  const fixed = await call(admin, 'POST', '', { name: 'the maker picks', graph: { ...graph, metadata: { exposed_inputs: [] } }, is_public_page: true, public_slug: 'maker-character' })
  assert.equal(fixed.status, 201)
})

test('the run form gets a grant for each image the maker left inside a list of references', async () => {
  const moduleId = module('nested refs', 'system.constant_json', [port('references', 'json')], ['references'])
  const id = save('nested refs', graphOf(moduleId, { references: JSON.stringify([{ role: 'item', data_url: ref }]) }, ['references']))
  account = runner
  const [input] = (await (await fetch(`${origin}/${id}`)).json() as any).data.graph.metadata.exposed_inputs
  const [entry] = JSON.parse(input.default_value)
  assert.equal(entry.data_url.composite_hash, hash)
  assert.equal((await fetch(`${origin}/input-images/${hash}?grant=${entry.data_url.grant}`)).status, 200)
  const run = await call(runner, 'POST', `/${id}/execute`, { input_values: { references: JSON.parse(input.default_value) } })
  assert.equal(run.status, 201, 'handing the maker\'s images back is not reading the library')
})

test('a schedule takes only the media values a run takes', async () => {
  const moduleId = module('schedule media', 'system.constant_image', [port('image', 'image')], ['image'])
  const id = save('schedule media', graphOf(moduleId, {}, ['image']))
  const create = (input_values: unknown) => call(admin, 'POST', '/schedules', { graph_workflow_id: id, name: 'media', schedule_type: 'interval', interval_minutes: 5, input_values })
  assert.equal((await create({ image: { storagePath: 'C:/secret.png' } })).status, 400)
  const created = await create({ image: ref })
  assert.equal(created.status, 201)
  assert.equal((await call(admin, 'PUT', `/schedules/${created.body.data.id}`, { input_values: { image: { composite_hash: 'not a hash' } } })).status, 400)
})

test('the character list of a node shows only characters the account may use', async () => {
  const members = ChatProfileStore.create({ name: 'Listed for members', engine: 'codex' })
  getUserSettingsDb().prepare('UPDATE llm_chat_profiles SET allowed_group_keys = ? WHERE id = ?').run(JSON.stringify(['no-such-group']), members.id)
  const listed = async (as: number) => (await call(as, 'GET', '/node-options/chat_profiles')).body.data.some((option: any) => option.value === String(members.id))
  assert.deepEqual([await listed(reader), await listed(admin)], [false, true])
})

test('a run input reaching group_path requires content.edit, while the maker\'s stored value stays allowed', async () => {
  const groupEditor = createAccount('rules-group-editor', ['content.edit'])
  invalidateConfiguredAuthCache()
  const text = module('group path text', 'system.constant_text', [port('text')], ['text'])
  const addToGroup = module('group path add', 'system.add_to_group', [port('group_path')], ['images'])
  const finalResult = module('group path final', 'system.final_result', [port('group_path')], [])
  const as = (accountId: number) => ({ requester: { accountId, accountType: null } })

  for (const targetModule of [addToGroup, finalResult]) {
    const graph = {
      nodes: [nodeOf('path', text, { text: 'Maker/Default' }), nodeOf('target', targetModule)],
      edges: [edgeOf('path', 'text', 'target', 'group_path')],
      metadata: { exposed_inputs: [exposedOf('path', 'path', 'text')] },
    } as never

    assert.throws(() => assertRunnerInputsAllowed(graph, { path: 'Runner/New' }, as(guest)), { name: 'GraphRunInputError', status: 403 })
    assert.throws(() => assertRunnerInputsAllowed(graph, { path: 'Runner/New' }, as(reader)), { name: 'GraphRunInputError', status: 403 })
    assert.throws(() => assertRunnerInputsAllowed(graph, { path: 'a/b/c/d/e/f' }, as(guest)), { name: 'GraphRunInputError', status: 403 })
    assert.throws(() => assertRunnerInputsAllowed(graph, { path: 'a/b/c/d/e/f' }, as(groupEditor)), { name: 'GraphRunInputError', status: 400 })
    assert.throws(() => assertRunnerInputsAllowed(graph, { path: '/' }, as(admin)), { name: 'GraphRunInputError', status: 400 })
    assert.throws(() => assertRunnerInputsAllowed(graph, { path: 123 }, as(admin)), { name: 'GraphRunInputError', status: 400 })
    assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { path: '   ' }, as(admin)), 'whitespace-only clears optional group_path')
    assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { path: 'Runner/New' }, as(groupEditor)))
    assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { path: 'Runner/New' }, as(admin)))
    assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { path: 'Maker/Default' }, as(guest)), 'the maker\'s stored group path stays allowed')
    assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { path: 'Maker/Default' }, as(reader)))
  }

  // An invalid group_path input fails with 400 at the execute endpoint before any execution is queued.
  const graphId = save('group path validation', {
    nodes: [nodeOf('path', text, { text: '' }), nodeOf('target', finalResult)],
    edges: [edgeOf('path', 'text', 'target', 'group_path')],
    metadata: { exposed_inputs: [exposedOf('path', 'path', 'text')] },
  } as never)
  const beforeCount = (getUserSettingsDb().prepare('SELECT COUNT(*) FROM graph_executions WHERE graph_workflow_id = ?').pluck().get(graphId) as number)
  const invalidRun = await call(admin, 'POST', `/${graphId}/execute`, { input_values: { path: 'a/b/c/d/e/f' } })
  assert.equal(invalidRun.status, 400)
  assert.match(String(invalidRun.body?.error), /depth/i)
  assert.equal(getUserSettingsDb().prepare('SELECT COUNT(*) FROM graph_executions WHERE graph_workflow_id = ?').pluck().get(graphId), beforeCount)
})

test('a run value keyed by its input\'s node:port meets the same rights, and naming one input both ways is refused', async (t) => {
  t.mock.method(GraphWorkflowExecutionQueue as any, 'processQueue', () => {})
  const viewer = createAccount('rules-key-viewer', ['page.generation.view', 'content.read'])
  invalidateConfiguredAuthCache()
  const moduleId = module('keyed image', 'system.constant_image', [port('image', 'image')], ['image'])
  const id = save('keyed inputs', { nodes: [nodeOf('n', moduleId)], edges: [], metadata: { exposed_inputs: [{ ...exposedOf('source-image', 'n', 'image'), data_type: 'image' }] } } as never)
  const picked = { composite_hash: 'b'.repeat(48) }
  const run = (as: number, input_values: Record<string, unknown>) => call(as, 'POST', `/${id}/execute`, { input_values })

  assert.equal((await run(runner, { 'n:image': picked })).status, 403, 'the node:port key meets the library read check')
  assert.equal((await run(runner, { 'source-image': picked })).status, 403)
  const legacy = await run(viewer, { 'n:image': picked })
  assert.equal(legacy.status, 201, JSON.stringify(legacy.body))
  const both = await run(viewer, { 'source-image': picked, 'n:image': picked })
  assert.equal(both.status, 400)
  assert.match(both.body.error, /source-image/)
})

test('saving or importing a workflow refuses repeated or malformed run input keys', async () => {
  const moduleId = module('input keys', 'system.constant_text', [port('text'), port('other')])
  const graphWith = (...inputs: Array<[id: string, portKey: string]>) => ({
    nodes: [nodeOf('n', moduleId)], edges: [],
    metadata: { exposed_inputs: inputs.map(([id, portKey]) => exposedOf(id, 'n', portKey)) },
  })
  const repeated = graphWith(['prompt', 'text'], ['prompt', 'other'])
  // A repeated key, a custom key with ':', and a key that is another input's node:port.
  for (const graph of [repeated, graphWith(['a:b', 'text']), graphWith(['n:other', 'text'], ['second', 'other'])]) {
    assert.equal((await call(admin, 'POST', '', { name: 'bad keys', graph })).status, 400, JSON.stringify(graph.metadata))
  }
  const created = await call(admin, 'POST', '', { name: 'good keys', graph: graphWith(['prompt', 'text'], ['n:other', 'other']) })
  assert.equal(created.status, 201)
  assert.equal((await call(admin, 'PUT', `/${created.body.data.id}`, { graph: repeated })).status, 400)
  const exported = (await call(admin, 'GET', `/${created.body.data.id}/export`)).body.data
  assert.equal((await call(admin, 'POST', '/import', { payload: { ...exported, workflow: { ...exported.workflow, graph: repeated } } })).status, 400)
  assert.equal((await call(admin, 'POST', '/import', { payload: exported })).status, 201)
})

test('an MCP run result carries its download while library postprocessing is pending, unless a rating ceiling holds it back', async (t) => {
  const { McpServer } = await import('@modelcontextprotocol/server')
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
  const { registerGraphWorkflowTools } = await import('../src/mcp/tools/graphWorkflowTools')
  const { HistoryCommandService } = await import('../src/services/historyCommandService')
  const { McpArtifactService } = await import('../src/services/mcpArtifactService')
  const { settingsService } = await import('../src/services/settingsService')
  const settings = settingsService.loadSettings()
  t.mock.method(settingsService, 'loadSettings', () => ({ ...settings, tagger: { ...settings.tagger, enabled: false } }))
  const pending = 'c'.repeat(48)
  const filePath = path.join(runtimePaths.uploadsDir, 'pending-result.png')
  const image = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#224488' } }).png().toBuffer()
  await fs.promises.writeFile(filePath, image)
  const folder = (db.prepare('SELECT id FROM watched_folders ORDER BY id LIMIT 1').get() as { id: number }).id
  db.prepare("INSERT INTO media_items (composite_hash, postprocess_status) VALUES (?, 'pending')").run(pending)
  db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, mime_type) VALUES (?, ?, ?, ?, 'image/png')").run(pending, filePath, folder, image.length)
  const historyId = HistoryCommandService.create({ service_type: 'comfyui', generation_status: 'pending' } as never)
  HistoryCommandService.updateImagePaths(historyId, { compositeHash: pending })
  HistoryCommandService.updateStatus(historyId, 'completed')
  const id = save('pending result', { nodes: [], edges: [] } as never)
  const outputs = [{ node_id: 'final', source_node_id: 'n', source_port_key: 'image', type: 'image', composite_hash: pending, history_id: historyId, mime_type: 'image/png' }]
  // The real executor ends the run row it is given; this one does the same without running nodes.
  t.mock.method(GraphWorkflowExecutor, 'execute', async (_workflowId: number, options: { executionId: number }) => {
    getUserSettingsDb().prepare("UPDATE graph_executions SET status = 'completed', outputs = ? WHERE id = ?").run(JSON.stringify(outputs), options.executionId)
    return { executionId: options.executionId }
  })
  GraphWorkflowExecutionQueue.start()
  t.after(() => GraphWorkflowExecutionQueue.stop())
  const baseUrl = 'http://127.0.0.1:1666'
  const callTool = async (context: Record<string, unknown>, name: string, args: Record<string, unknown>) => {
    const server = new McpServer({ name: 'rules-pending', version: '1.0.0' })
    const client = new Client({ name: 'rules-pending-client', version: '1.0.0' })
    registerGraphWorkflowTools(server, { scopes: ['read', 'generate'], ...context } as never)
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    try {
      const response = await client.callTool({ name, arguments: args })
      const text = (response.content as Array<{ text: string }>)[0].text
      assert.notEqual(response.isError, true, text)
      return JSON.parse(text)
    } finally {
      await client.close()
      await server.close()
    }
  }

  assert.ok((await McpArtifactService.createMediaDescriptor(pending, baseUrl))?.download_url, 'the library original is available during postprocessing')
  const run = await callTool({ baseUrl }, 'execute_graph_workflow', { workflow_id: id })
  assert.equal(run.execution.status, 'completed')
  assert.deepEqual([run.outputs[0].download?.history_id, run.outputs[0].download?.mime_type], [historyId, 'image/png'])
  const fetched = await callTool({ baseUrl }, 'get_graph_workflow_execution', { execution_id: run.graph_execution_id })
  assert.equal(fetched.outputs[0].download?.history_id, historyId)
  const limited = await callTool({ baseUrl, contentRatingLimit: 1 }, 'get_graph_workflow_execution', { execution_id: run.graph_execution_id })
  assert.equal(limited.outputs[0].download, undefined, 'a model with a rating ceiling is not handed an unrated result')
})

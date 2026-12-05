import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { after, before, test } from 'node:test'
import sharp from 'sharp'
import { runtimePaths } from '../src/config/runtimePaths'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase, db } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { AuthPermissionGroup } from '../src/models/AuthPermissionGroup'
import { GraphExecutionModel } from '../src/models/GraphExecution'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { invalidateConfiguredAuthCache } from '../src/services/auth/sessionAccess'
import { BackgroundQueueService } from '../src/services/backgroundQueue'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'
import { requestGraphExecutionAbort } from '../src/services/graph-workflow-executor/execution-abort'

/**
 * A workflow call node runs a saved workflow inside the run and passes on its final results; a loop node does so once
 * per item, in order. Called runs keep their own rows, stop with the caller, never call back into their callers, and
 * run only for a runner who could run them.
 */

type Nodes = Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>
type Edge = [source: string, sourcePort: string, target: string, targetPort: string]
type RunInput = [id: string, nodeId: string, portKey: string, label: string]

const libraryHash = 'b'.repeat(48)
let runner = 0
let guest = 0
let saved = 0

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

function graphOf(nodes: Nodes, edges: Edge[] = [], runInputs: RunInput[] = []) {
  return {
    nodes: Object.entries(nodes).map(([id, [operationKey, input_values]]) => ({ id, module_id: moduleIdOf(operationKey), position: { x: 0, y: 0 }, input_values: input_values ?? {} })),
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
    metadata: { exposed_inputs: runInputs.map(([id, node_id, port_key, label]) => ({ id, node_id, port_key, label, data_type: 'any' as const })) },
  } as never
}

function save(nodes: Nodes, edges: Edge[] = [], runInputs: RunInput[] = [], isPublic = false) {
  saved += 1
  return GraphWorkflowModel.create({
    name: `call ${saved}`,
    graph: graphOf(nodes, edges, runInputs),
    public_page: { is_public_page: isPublic, public_slug: isPublic ? `call-${saved}` : null, public_queue_max_count: null, public_queue_role_limits: null },
  })
}

function executionRow(executionId: number) {
  const row = GraphExecutionModel.findById(executionId)!
  return { ...row, outputList: JSON.parse(row.outputs ?? '[]') as Array<Record<string, unknown>> }
}

const runsOf = (workflowId: number) => getUserSettingsDb()
  .prepare('SELECT id, status, requested_by_account_id, error_message FROM graph_executions WHERE graph_workflow_id = ? ORDER BY id')
  .all(workflowId) as Array<{ id: number; status: string; requested_by_account_id: number | null; error_message: string | null }>

/** Run a workflow as the queue does, into a row made first, so a failed run (which throws) can be read back too. */
async function run(workflowId: number, options: { as?: number; runtimeInputValues?: Record<string, unknown> } = {}) {
  const requestedByAccountId = options.as ?? runner
  const executionId = GraphExecutionModel.create({ graph_workflow_id: workflowId, graph_version: GraphWorkflowModel.findById(workflowId)!.version, status: 'running', requested_by_account_id: requestedByAccountId })
  await GraphWorkflowExecutor.execute(workflowId, { executionId, requestedByAccountId, runtimeInputValues: options.runtimeInputValues }).catch(() => undefined)
  return executionRow(executionId)
}

/** A workflow whose run input "텍스트" is its final result. */
const echo = (isPublic = false) => save(
  { text: ['system.constant_text', { text: 'saved' }], final: ['system.final_result'] },
  [['text', 'text', 'final', 'value']],
  [['text', 'text', 'text', '텍스트']],
  isPublic,
)

function createAccount(name: string, permissionKeys: string[]) {
  const id = Number(getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', 'guest')").run(name).lastInsertRowid)
  AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name, permissionKeys }).id, id)
  return id
}

before(async () => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeApiGenerationDb()
  runner = createAccount('call-runner', ['page.generation.view'])
  guest = createAccount('call-guest', [])
  invalidateConfiguredAuthCache()
  await fs.promises.mkdir(runtimePaths.uploadsDir, { recursive: true })
  const imagePath = path.join(runtimePaths.uploadsDir, 'call.png')
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#cc6633' } }).png().toBuffer()
  await fs.promises.writeFile(imagePath, image)
  const folder = (db.prepare('SELECT id FROM watched_folders ORDER BY id LIMIT 1').get() as { id: number }).id
  db.prepare("INSERT INTO media_metadata (composite_hash, prompt) VALUES (?, 'library prompt')").run(libraryHash)
  db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, mime_type) VALUES (?, ?, ?, ?, 'image/png')").run(libraryHash, imagePath, folder, image.length)
})

after(async () => {
  getAuthDb().close()
  closeApiGenerationDb()
  closeUserSettingsDb()
  closeDatabase()
  await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
})

test('a call node returns the called run\'s final result, and the called run has its own row for the runner', async () => {
  const child = echo()
  const parent = save(
    { call: ['system.workflow_call', { workflow: child, value: 'hello' }], result: ['system.final_result'], id: ['system.final_result'] },
    [['call', 'result', 'result', 'value'], ['call', 'execution_id', 'id', 'value']],
  )
  const result = await run(parent)
  assert.equal(result.status, 'completed', result.error_message ?? '')
  const [value, executionId] = result.outputList.map((output) => output.value)
  assert.equal(value, 'hello')
  const childRun = executionRow(executionId as number)
  assert.equal(childRun.graph_workflow_id, child)
  assert.equal(childRun.status, 'completed')
  assert.equal(childRun.requested_by_account_id, runner)
  assert.deepEqual(childRun.outputList.map((output) => output.value), ['hello'])

  // Run inputs may be named by their label as well as their id.
  const byLabel = save({ call: ['system.workflow_call', { workflow: child, inputs: '{"텍스트": "by label"}' }], final: ['system.final_result'] }, [['call', 'result', 'final', 'value']])
  assert.deepEqual((await run(byLabel)).outputList.map((output) => output.value), ['by label'])
})

test('a loop node runs the workflow once per item, one after another, and keeps the results in item order', async () => {
  const child = echo()
  const parent = save(
    { loop: ['system.workflow_loop', { workflow: child, items: ['a', 'b', 'c'] }], results: ['system.final_result'], count: ['system.final_result'] },
    [['loop', 'results', 'results', 'value'], ['loop', 'count', 'count', 'value']],
  )
  const result = await run(parent)
  assert.equal(result.status, 'completed', result.error_message ?? '')
  assert.deepEqual(result.outputList.map((output) => output.value), [['a', 'b', 'c'], 3])
  assert.deepEqual(runsOf(child).map((row) => [row.status, executionRow(row.id).outputList[0]?.value]), [['completed', 'a'], ['completed', 'b'], ['completed', 'c']])
})

test('a media final result passes through by its library reference, never as base64', async (t) => {
  // Metadata extraction would outlive the databases this file closes.
  t.mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 30, g: 140, b: 90 } } }).png().toBuffer()
  const child = save({ image: ['system.constant_image', { image: `data:image/png;base64,${png.toString('base64')}` }], final: ['system.final_result'] }, [['image', 'image', 'final', 'value']])
  const parent = save(
    { call: ['system.workflow_call', { workflow: child }], result: ['system.final_result'], list: ['system.final_result'] },
    [['call', 'result', 'result', 'value'], ['call', 'results', 'list', 'value']],
  )
  const result = await run(parent)
  assert.equal(result.status, 'completed', result.error_message ?? '')
  const [childOutput] = executionRow(runsOf(child)[0].id).outputList
  assert.equal(typeof childOutput.composite_hash, 'string')
  const [resultOutput, listOutput] = result.outputList
  assert.equal(resultOutput.composite_hash, childOutput.composite_hash)
  assert.equal(resultOutput.value, undefined)
  assert.deepEqual(listOutput.value, [{ composite_hash: childOutput.composite_hash, history_id: childOutput.history_id, mime_type: childOutput.mime_type }])
  assert.ok(!(result.outputs ?? '').includes('base64'), result.outputs ?? '')
})

test('a stop node that fires in the called workflow stops the caller too, with its reason', async () => {
  const child = save({ if: ['system.logic_if_branch'], stop: ['system.workflow_stop', { reason: '할 게 없어' }] }, [['if', 'false_value', 'stop', 'condition']])
  const result = await run(save({ call: ['system.workflow_call', { workflow: child }], final: ['system.final_result'] }, [['call', 'result', 'final', 'value']]))
  assert.equal(result.status, 'cancelled')
  assert.equal(result.error_message, '할 게 없어')
  assert.equal(result.failed_node_id, null)
})

test('a workflow that would call itself, directly or through another, is refused, and so is a call deeper than three', async () => {
  const self = save({})
  GraphWorkflowModel.update(self, { graph: graphOf({ call: ['system.workflow_call', { workflow: self }] }) })
  const selfRun = await run(self)
  assert.equal(selfRun.status, 'failed')
  assert.match(selfRun.error_message ?? '', /자기를 다시 부르게 돼서 실행할 수 없어: call \d+ → call \d+$/)
  assert.equal(runsOf(self).length, 1)

  const a = save({})
  const b = save({ call: ['system.workflow_call', { workflow: a }] })
  GraphWorkflowModel.update(a, { graph: graphOf({ call: ['system.workflow_call', { workflow: b }] }) })
  const loopRun = await run(a)
  assert.equal(loopRun.status, 'failed')
  assert.ok(loopRun.error_message?.includes(`자기를 다시 부르게 돼서 실행할 수 없어: call ${a} → call ${b} → call ${a}`), loopRun.error_message ?? '')
  assert.deepEqual(runsOf(b).map((row) => row.status), ['failed'])

  const leaf = echo()
  const chain = [leaf]
  for (let depth = 0; depth < 4; depth += 1) {
    chain.unshift(save({ call: ['system.workflow_call', { workflow: chain[0], ...(depth === 0 ? { value: 'deep' } : {}) }], final: ['system.final_result'] }, [['call', 'result', 'final', 'value']]))
  }
  assert.deepEqual((await run(chain[1])).outputList.map((output) => output.value), ['deep'], 'three levels of calls run')
  const tooDeep = await run(chain[0])
  assert.equal(tooDeep.status, 'failed')
  assert.match(tooDeep.error_message ?? '', /3단계까지만/)
})

test('cancelling the caller stops the running called workflow and the loop runs no further item', async (t) => {
  let hits = 0
  let parentExecutionId = 0
  const server = http.createServer(() => {
    hits += 1
    // The request is left open: only the cancel can end it.
    requestGraphExecutionAbort(parentExecutionId, { kind: 'user_cancel' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/slow`
  const child = save(
    { item: ['system.constant_text', { text: 'x' }], api: ['system.api_request', { url, method: 'GET' }], final: ['system.final_result'] },
    [['api', 'response', 'final', 'value']],
    [['item', 'item', 'text', '항목']],
  )
  const parent = save({ loop: ['system.workflow_loop', { workflow: child, items: ['a', 'b', 'c'] }], final: ['system.final_result'] }, [['loop', 'results', 'final', 'value']])
  const result = run(parent)
  parentExecutionId = runsOf(parent)[0].id
  assert.equal((await result).status, 'cancelled')
  assert.equal(hits, 1)
  assert.deepEqual(runsOf(child).map((row) => row.status), ['cancelled'])
})

test('a runner who could not run the called workflow is refused unless it is public, and the values they put in meet the run rules', async () => {
  const privateChild = echo()
  const refused = await run(save({ call: ['system.workflow_call', { workflow: privateChild, value: 'x' }] }), { as: guest })
  assert.equal(refused.status, 'failed')
  assert.match(refused.error_message ?? '', /이 워크플로를 실행할 권한이 없어: call \d+/)
  assert.deepEqual(runsOf(privateChild), [])

  const publicChild = echo(true)
  const allowed = await run(save({ call: ['system.workflow_call', { workflow: publicChild, value: 'x' }], final: ['system.final_result'] }, [['call', 'result', 'final', 'value']]), { as: guest })
  assert.equal(allowed.status, 'completed', allowed.error_message ?? '')
  assert.deepEqual(allowed.outputList.map((output) => output.value), ['x'])

  // A hash the guest types names a library image they may not read; the same hash stored by the maker is the maker's.
  const byHash = save(
    { load: ['system.load_image_from_reference'], final: ['system.final_result'] },
    [['load', 'image_ref', 'final', 'value']],
    [['hash', 'load', 'composite_hash', '해시']],
    true,
  )
  const typed = save({ text: ['system.constant_text', { text: '' }], call: ['system.workflow_call', { workflow: byHash }] }, [['text', 'text', 'call', 'value']], [['text', 'text', 'text', '텍스트']])
  const typedRun = await run(typed, { as: guest, runtimeInputValues: { text: libraryHash } })
  assert.equal(typedRun.status, 'failed')
  assert.match(typedRun.error_message ?? '', /라이브러리를 볼 권한이 없어서/)
  const stored = save({ text: ['system.constant_text', { text: libraryHash }], call: ['system.workflow_call', { workflow: byHash }] }, [['text', 'text', 'call', 'value']])
  assert.equal((await run(stored, { as: guest })).status, 'completed')
})

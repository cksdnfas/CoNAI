import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import http from 'node:http'
import { after, before, test } from 'node:test'
import express from 'express'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { AuthPermissionGroup } from '../src/models/AuthPermissionGroup'
import { invalidateConfiguredAuthCache } from '../src/services/auth/sessionAccess'
import { WorkflowModel } from '../src/models/Workflow'
import { GenerationQueueModel } from '../src/models/GenerationQueue'
import { GroupPathService } from '../src/services/groupPathService'
import publicWorkflowRoutes from '../src/routes/public-workflows.routes'

/** A public workflow page may name its results and, with the edit right, pick their group; nothing else of the save. */

let server: http.Server
let account = 0
let plain = 0
let editor = 0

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
  plain = createAccount('public-visitor', [])
  editor = createAccount('public-editor', ['content.read', 'content.edit'])
  invalidateConfiguredAuthCache()
  WorkflowModel.create({
    name: 'public queue', workflow_json: JSON.stringify({ 1: { class_type: 'CLIPTextEncode', inputs: { text: '' } } }),
    marked_fields: [{ id: 'prompt', label: 'Prompt', type: 'text', jsonPath: '1.inputs.text' }] as never, is_public_page: true, public_slug: 'public-queue',
  })
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    Object.assign(req, { session: { authenticated: true, accountId: account, accountType: 'guest' } })
    next()
  })
  app.use('/api/public-workflows', publicWorkflowRoutes)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
})

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  getAuthDb().close()
  closeApiGenerationDb()
  closeUserSettingsDb()
  closeDatabase()
  await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
})

async function queue(as: number, extra: { imageSaveOptions?: unknown; requested_group_path?: unknown }) {
  account = as
  const { imageSaveOptions, ...body } = extra
  const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/public-workflows/public-queue/queue`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, request_payload: { prompt_data: { prompt: 'a cat' }, ...(imageSaveOptions === undefined ? {} : { imageSaveOptions }) } }),
  })
  const result = await response.json() as { record?: { id: number } }
  if (!result.record) return { status: response.status, payload: null, groupId: null }
  const job = GenerationQueueModel.findById(result.record.id)!
  const payload = (typeof job.request_payload === 'string' ? JSON.parse(job.request_payload) : job.request_payload) as { imageSaveOptions?: Record<string, unknown> }
  return { status: response.status, payload, groupId: job.requested_group_id ?? null }
}

test('a visitor names the result; the rest of the save stays the publisher\'s', async () => {
  const unnamed = (await queue(plain, {})).payload!.imageSaveOptions ?? {}
  assert.equal('fileName' in unnamed, false)

  const named = await queue(plain, { imageSaveOptions: { fileName: ' 고양이.png ', format: 'webp', quality: 1, resizeEnabled: true, maxPixels: 1, verifySavedFile: true } })
  assert.equal(named.status, 201)
  assert.deepEqual(named.payload!.imageSaveOptions, { ...unnamed, fileName: '고양이' })

  const path = (await queue(plain, { imageSaveOptions: { fileName: '../../etc/pass:wd' } })).payload!.imageSaveOptions!.fileName as string
  assert.doesNotMatch(path, /[\\/:]|^\./)

  for (const fileName of ['   ', '...', 5, null, { a: 1 }]) {
    assert.deepEqual((await queue(plain, { imageSaveOptions: { fileName } })).payload!.imageSaveOptions ?? {}, unnamed, JSON.stringify(fileName))
  }
  for (const imageSaveOptions of [null, 'x', []]) {
    assert.deepEqual((await queue(plain, { imageSaveOptions })).payload!.imageSaveOptions ?? {}, unnamed, JSON.stringify(imageSaveOptions))
  }
})

test('a result group needs the edit right, and a refused request creates no group', async () => {
  assert.equal((await queue(plain, {})).groupId, null)
  assert.equal((await queue(plain, { requested_group_path: '공용/거절' })).status, 403)
  assert.equal(GroupPathService.resolve('공용/거절', { create: false }), null)

  const queued = await queue(editor, { requested_group_path: '공용/결과' })
  assert.equal(queued.status, 201)
  assert.equal(queued.groupId, GroupPathService.resolve('공용/결과', { create: false })!.groupId)
  assert.equal((await queue(editor, { requested_group_path: 7 })).status, 400)
})

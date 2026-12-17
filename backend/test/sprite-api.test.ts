import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'

/**
 * /api/sprite and the sprite MCP tools over a real app: library input, permissions per route, job ownership, saving
 * to the library with the settings embedded, and the frames-ZIP artifact.
 */
test('sprite REST + MCP: permissions, ownership, library save and artifacts', { timeout: 240000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-sprite-api-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  process.env.FRONTEND_DIST_PATH = path.join(root, 'no-frontend')
  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const auth = authModule.getAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
  const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
  const { registerSpriteJobHandlers } = await import('../src/services/sprite/spriteService')
  const { shutdownSpriteWorker } = await import('../src/services/sprite/spriteWorkerClient')
  const { saveSpriteOutputToLibrary, readSpriteSettings } = await import('../src/services/sprite/spriteLibrary')
  const { GroupPathService } = await import('../src/services/groupPathService')
  const { McpArtifactService } = await import('../src/services/mcpArtifactService')
  const { BackgroundProcessorService } = await import('../src/services/backgroundProcessorService')
  const { MediaMetadataModel } = await import('../src/models/Image/MediaMetadataModel')
  const { MediaPostprocessVisibilityService } = await import('../src/services/mediaPostprocessVisibilityService')
  registerSpriteJobHandlers()
  t.after(async () => {
    await BackgroundProcessorService.stopAndDrain()
    await shutdownSpriteWorker()
    auth.close()
    user.closeUserSettingsDb()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    assert.ok(path.basename(root).startsWith('conai-sprite-api-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const account = (name: string, type: 'admin' | 'guest', permissionKeys?: string[]) => {
    const id = Number(auth.prepare('INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, ?, ?)').run(name, 'unused', type).lastInsertRowid)
    if (type === 'admin') auth.prepare("INSERT INTO auth_account_group_memberships (account_id, group_id) SELECT ?, id FROM auth_permission_groups WHERE group_key = 'admin'").run(id)
    if (permissionKeys) AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: `${name}-group`, permissionKeys }).id, id)
    return id
  }
  const adminId = account('admin', 'admin')
  const readerId = account('reader', 'guest', ['content.read'])
  const editorId = account('editor', 'guest', ['content.read', 'content.edit'])
  const makerId = account('maker', 'guest', ['content.read', 'content.edit', 'content.delete'])
  const otherMakerId = account('other-maker', 'guest', ['content.read', 'content.edit'])
  const outsiderId = account('outsider', 'guest', [])
  invalidateConfiguredAuthCache()

  const express = (await import('express')).default
  const { registerAppRoutes } = await import('../src/startup/registerAppRoutes')
  const app = express()
  app.use(express.json({ limit: '60mb' }))
  app.use((req, _res, next) => {
    const id = Number(req.header('x-test-account')) || undefined
    const type = id === adminId ? 'admin' : 'guest'
    Object.assign(req, { sessionID: `sprite-${id ?? 'anonymous'}`, session: { authenticated: Boolean(id), accountId: id, accountType: id ? type : undefined } })
    next()
  })
  const pass = (_req: unknown, _res: unknown, next: () => void) => next()
  registerAppRoutes(app, { uploadsDir: path.join(root, 'uploads'), tempDir: path.join(root, 'temp'), saveDir: path.join(root, 'save'), mcpLimiter: pass, readOnlyLimiter: pass, uploadLimiter: pass })
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const call = async (method: string, url: string, accountId: number | undefined, body?: unknown) => {
    const response = await fetch(origin + url, {
      method,
      headers: { ...(accountId ? { 'x-test-account': String(accountId) } : {}), 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const type = response.headers.get('content-type') ?? ''
    return { status: response.status, headers: response.headers, json: type.includes('json') ? await response.json() as any : null, bytes: type.includes('json') ? null : Buffer.from(await response.arrayBuffer()) }
  }
  const waitJob = async (jobId: string, accountId: number) => {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      const job = (await call('GET', `/api/jobs/${jobId}`, accountId)).json.data
      if (['completed', 'failed', 'cancelled'].includes(job.status)) return job
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`job ${jobId} did not finish`)
  }

  // A library video, registered like any other upload.
  const video = await saveSpriteOutputToLibrary({
    bytes: fs.readFileSync(path.join(__dirname, 'fixtures/av-golden/sprite/inputs/magenta.mp4')),
    extension: 'mp4', mimeType: 'video/mp4', group: { groupPath: 'sprite-test/inputs' },
  })
  const videoHash = video.compositeHash
  const extractBody = { videoHash, options: { intervalSeconds: 0.25 }, save: true }

  await t.test('routes need the read right; new copies need nothing more', async () => {
    assert.equal((await call('GET', `/api/sprite/videos/${videoHash}/info`, undefined)).status, 401)
    const info = await call('GET', `/api/sprite/videos/${videoHash}/info`, readerId)
    assert.equal(info.status, 200)
    assert.deepEqual([info.json.data.width, info.json.data.height, info.json.data.frameCount], [128, 128, 24])
    assert.equal((await call('POST', '/api/sprite/extract', readerId, { ...extractBody, videoHash: 'f'.repeat(48) })).status, 404, 'a reader reaches the job (unknown video)')
    assert.notEqual((await call('POST', '/api/sprite/normalize', readerId, { sheets: [] })).status, 403)
    assert.notEqual((await call('POST', '/api/sprite/animation', readerId, {})).status, 403)
    assert.equal((await call('POST', '/api/sprite/extract', editorId, { ...extractBody, save: false, videoHash: 'f'.repeat(48) })).status, 404, 'unknown video')
    const bad = await call('POST', '/api/sprite/extract', editorId, { ...extractBody, save: false, options: { keyColors: ['#FF00FF', '#00FF00'], despill: true } })
    assert.equal(bad.status, 422)
    assert.equal(bad.json.error, '디스필은 색상 하나만 지정할 수 있습니다.')
  })

  let buildId = ''
  let sheetHash = ''
  await t.test('extract job saves the sheet to "스프라이트" with its settings', async () => {
    const started = await call('POST', '/api/sprite/extract', makerId, extractBody)
    assert.equal(started.status, 202)
    assert.equal((await call('GET', `/api/jobs/${started.json.data.jobId}`, otherMakerId)).status, 403, 'job owner only')
    const job = await waitJob(started.json.data.jobId, makerId)
    assert.equal(job.status, 'completed', job.failureMessage ?? '')
    buildId = job.result.buildId
    sheetHash = job.result.saved.compositeHash
    assert.deepEqual([job.result.frameCount, job.result.frameIndices], [8, [0, 3, 6, 9, 12, 15, 18, 21]])
    assert.equal(job.result.saved.groupId, GroupPathService.resolve('스프라이트', { create: false })?.groupId)
    const settings = await readSpriteSettings(sheetHash) as Record<string, any>
    assert.equal(settings.kind, 'sprite-sheet')
    assert.equal(settings.source.compositeHash, videoHash)
    assert.deepEqual([settings.options.despill, settings.options.tolerance, settings.options.softness], [true, 0.08, 0.92])
    const viaRoute = await call('GET', `/api/sprite/settings/${sheetHash}`, readerId)
    assert.deepEqual(viaRoute.json.data, settings)
  })

  await t.test('builds are re-laid out, zipped and saved without re-extracting, owner only', async () => {
    assert.equal((await call('GET', `/api/sprite/builds/${buildId}`, otherMakerId)).status, 403)
    assert.equal((await call('GET', `/api/sprite/builds/${buildId}`, adminId)).status, 200)
    const summary = await call('GET', `/api/sprite/builds/${buildId}`, makerId)
    assert.equal(summary.json.data.frameCount, 8)
    const sheet = await call('GET', `/api/sprite/builds/${buildId}/sheet?columns=4&spacing=2`, makerId)
    assert.equal(sheet.status, 200)
    assert.deepEqual([sheet.headers.get('x-sheet-columns'), sheet.headers.get('x-sheet-rows')], ['4', '2'])
    assert.equal(Number(sheet.headers.get('x-sheet-width')), summary.json.data.frameWidth * 4 + 6)
    const frame = await call('GET', `/api/sprite/builds/${buildId}/frames/0?size=32`, makerId)
    assert.equal(frame.headers.get('content-type'), 'image/png')
    const zip = await call('GET', `/api/sprite/builds/${buildId}/frames.zip`, makerId)
    assert.equal(zip.status, 200)
    assert.equal(zip.bytes?.subarray(0, 2).toString(), 'PK')
    const saved = await call('POST', `/api/sprite/builds/${buildId}/save`, makerId, { render: { columns: 2 }, group: { groupPath: 'sprite-test/out' } })
    assert.equal(saved.status, 200)
    assert.notEqual(saved.json.data.compositeHash, sheetHash)
    assert.equal(saved.json.data.groupId, GroupPathService.resolve('sprite-test/out', { create: false })?.groupId)
    assert.equal((await call('GET', '/api/sprite/builds/00000000-0000-4000-8000-000000000000', makerId)).status, 410)
  })

  await t.test('cancelling a waiting job never lets the next job overtake the running sprite job', async () => {
    const { startExtractJob } = await import('../src/services/sprite/spriteService')
    const requester = { accountId: makerId, accountType: 'guest' }
    const first = await startExtractJob({ videoHash, requester, options: {
      sampleCount: 24, autoCrop: false, resizeMode: 'stretch', outputWidth: 1536, outputHeight: 1536,
    } })
    const middle = await startExtractJob({ videoHash, requester, options: { sampleCount: 2 } })
    const last = await startExtractJob({ videoHash, requester, options: { sampleCount: 2 } })
    assert.equal((await call('GET', `/api/jobs/${middle.jobId}`, makerId)).json.data.phase, 'waiting')
    assert.equal((await call('POST', `/api/jobs/${middle.jobId}/cancel`, makerId)).status, 202)
    assert.equal((await waitJob(middle.jobId, makerId)).status, 'cancelled')
    const lastResult = await waitJob(last.jobId, makerId)
    const firstResult = await waitJob(first.jobId, makerId)
    assert.equal(firstResult.status, 'completed', firstResult.failureMessage ?? '')
    assert.equal(lastResult.status, 'completed', lastResult.failureMessage ?? '')
    assert.ok(firstResult.completedAt <= lastResult.completedAt, 'the last, small job must finish after the first job releases its lane')
  })

  await t.test('normalise and animate library sheets', async () => {
    const normalized = await call('POST', '/api/sprite/normalize', makerId, { sheets: [{ imageHash: sheetHash, options: { columns: 3, rows: 3, frameCount: 8 } }], options: {}, save: true })
    assert.equal(normalized.status, 202, JSON.stringify(normalized.json))
    const normJob = await waitJob(normalized.json.data.jobId, makerId)
    assert.equal(normJob.status, 'completed', normJob.failureMessage ?? '')
    assert.equal(normJob.result.sheets.length, 1)
    assert.ok(normJob.result.sheets[0].compositeHash)
    const download = await call('GET', `/api/sprite/results/${normJob.result.workspaceId}/download`, makerId)
    assert.equal(download.headers.get('content-type'), 'application/zip')
    assert.equal((await call('GET', `/api/sprite/results/${normJob.result.workspaceId}/download`, otherMakerId)).status, 403)

    const bulk = await call('POST', '/api/sprite/normalize', makerId, {
      sheets: Array.from({ length: 17 }, () => ({ imageHash: sheetHash, options: { columns: 3, rows: 3, frameCount: 8 } })),
      options: { mode: 'group' }, save: true,
    })
    assert.equal(bulk.status, 202)
    const bulkJob = await waitJob(bulk.json.data.jobId, makerId)
    assert.equal(bulkJob.status, 'completed', bulkJob.failureMessage ?? '')
    assert.equal(bulkJob.result.sheets.length, 17, 'streamed files are all saved and returned')
    assert.equal(bulkJob.result.failures.length, 0)
    const bulkDownload = await call('GET', `/api/sprite/results/${bulkJob.result.workspaceId}/download`, makerId)
    const BulkZip = (await import('adm-zip')).default
    assert.equal(new BulkZip(bulkDownload.bytes!).getEntries().length, 36, '17 sheets, 17 metadata files and both manifests survive streaming')

    const animated = await call('POST', '/api/sprite/animation', makerId, { sheetHash, options: { columns: 3, rows: 3, frameCount: 8 }, save: true })
    const animJob = await waitJob(animated.json.data.jobId, makerId)
    assert.equal(animJob.status, 'completed', animJob.failureMessage ?? '')
    assert.deepEqual([animJob.result.mimeType, animJob.result.frameCount], ['image/webp', 8])
    assert.equal(((await readSpriteSettings(animJob.result.saved.compositeHash)) as Record<string, string>).kind, 'sprite-animation')
  })

  await t.test('presets are one shared list; changes need edit, removal delete', async () => {
    assert.equal((await call('POST', '/api/sprite/presets', readerId, { name: 'denied' })).status, 403)
    const created = await call('POST', '/api/sprite/presets', editorId, { name: '게임A · 걷기', options: { sampleCount: 14, keyColors: ['#5BE459'], despill: false, columns: 3 }, output: { zip: true, groupPath: '스프라이트/게임A' } })
    assert.equal(created.status, 201, JSON.stringify(created.json))
    const preset = created.json.data
    assert.deepEqual([preset.options.sampleCount, preset.options.keyColors, preset.options.columns, preset.options.tolerance], [14, ['#5BE459'], 3, 0.1], 'stored whole, defaults filled')
    assert.deepEqual(preset.output, { zip: true, groupPath: '스프라이트/게임A' })
    assert.equal((await call('POST', '/api/sprite/presets', makerId, { name: '게임a · 걷기' })).status, 409, 'names are unique, case-insensitive')
    const listed = await call('GET', '/api/sprite/presets', readerId)
    assert.deepEqual(listed.json.data.map((item: { id: string }) => item.id), [preset.id], 'every account sees the same list')
    const renamed = await call('PUT', `/api/sprite/presets/${preset.id}`, makerId, { name: '게임A · 공격', options: { sampleCount: 20 } })
    assert.deepEqual([renamed.json.data.name, renamed.json.data.options.sampleCount, renamed.json.data.options.columns], ['게임A · 공격', 20, 0], 'options are replaced, not merged')
    assert.deepEqual(renamed.json.data.output, preset.output, 'output kept when not sent')
    assert.equal((await call('DELETE', `/api/sprite/presets/${preset.id}`, readerId)).status, 403)
    assert.equal((await call('DELETE', `/api/sprite/presets/${preset.id}`, editorId)).status, 403, 'editing does not include removal')
    assert.equal((await call('DELETE', `/api/sprite/presets/${preset.id}`, makerId)).status, 200)
    assert.equal((await call('DELETE', `/api/sprite/presets/${preset.id}`, makerId)).status, 404)
  })

  await t.test('normalization cancellation stops after the current library save', async (st) => {
    const { BackgroundProcessorService } = await import('../src/services/backgroundProcessorService')
    const original = BackgroundProcessorService.processSavedMediaFile
    let entered!: () => void
    let release!: () => void
    const firstSave = new Promise<void>((resolve) => { entered = resolve })
    const continueSave = new Promise<void>((resolve) => { release = resolve })
    let saves = 0
    const mocked = st.mock.method(BackgroundProcessorService, 'processSavedMediaFile', async (...args: Parameters<typeof original>) => {
      const result = await original.apply(BackgroundProcessorService, args)
      saves++
      if (saves === 1) { entered(); await continueSave }
      return result
    })
    try {
      const started = await call('POST', '/api/sprite/normalize', makerId, {
        sheets: Array.from({ length: 3 }, () => ({ imageHash: sheetHash, options: { columns: 3, rows: 3, frameCount: 8 } })),
        options: {}, save: true,
      })
      assert.equal(started.status, 202)
      const finished = waitJob(started.json.data.jobId, makerId)
      await Promise.race([firstSave, finished.then((job) => { throw new Error(`job ended before saving: ${job.status}`) })])
      assert.equal((await call('POST', `/api/jobs/${started.json.data.jobId}/cancel`, makerId)).status, 202)
      release()
      const job = await finished
      assert.equal(job.status, 'cancelled')
      assert.equal(saves, 1, 'the completed save remains, later sheets are not saved')
      assert.equal(job.progress.succeeded, 1)
    } finally { release(); mocked.mock.restore() }
  })

  await t.test('download stream failures do not escape the request', async (st) => {
    const { createSpriteWorkspace } = await import('../src/services/sprite/spriteCache')
    const workspace = createSpriteWorkspace('normalize', { accountId: makerId, accountType: 'guest' })
    const file = path.join(workspace.dir, 'broken.zip')
    fs.writeFileSync(file, 'PK')
    const original = fs.createReadStream
    const mocked = st.mock.method(fs, 'createReadStream', (...args: Parameters<typeof original>) => {
      if (String(args[0]) !== file) return original(...args)
      const stream = new PassThrough()
      queueMicrotask(() => stream.destroy(Object.assign(new Error('test read failure'), { code: 'EIO', status: 500 })))
      return stream as unknown as fs.ReadStream
    })
    try {
      assert.equal((await call('GET', `/api/sprite/results/${workspace.id}/download?file=broken.zip`, makerId)).status, 500)
      assert.equal((await call('GET', `/api/sprite/videos/${videoHash}/info`, makerId)).status, 200, 'the server still handles requests')
    } finally { mocked.mock.restore() }
  })

  await t.test('batch: per-video states while running, ZIP of the saved sheets, stop after the current video', async () => {
    const green = await saveSpriteOutputToLibrary({ bytes: fs.readFileSync(path.join(__dirname, 'fixtures/av-golden/sprite/inputs/green.mp4')), extension: 'mp4', mimeType: 'video/mp4', group: { groupPath: 'sprite-test/inputs' } })
    const dupes = await saveSpriteOutputToLibrary({ bytes: fs.readFileSync(path.join(__dirname, 'fixtures/av-golden/sprite/inputs/dupes.mp4')), extension: 'mp4', mimeType: 'video/mp4', group: { groupPath: 'sprite-test/inputs' } })
    const started = await call('POST', '/api/sprite/extract-batch', makerId, { videoHashes: [videoHash, green.compositeHash], options: { intervalSeconds: 0.25 }, render: { columns: 2 }, zip: true })
    assert.equal(started.status, 202, JSON.stringify(started.json))
    const jobId = started.json.data.jobId
    assert.equal((await call('GET', `/api/sprite/batches/${jobId}/items`, otherMakerId)).status, 403, 'owner only')
    const job = await waitJob(jobId, makerId)
    assert.equal(job.status, 'completed', job.failureMessage ?? '')
    assert.deepEqual(job.result.items.map((item: { status: string }) => item.status), ['done', 'failed'], 'the green video fails on the magenta key')
    assert.deepEqual([job.result.succeeded, job.result.failed, job.result.skipped, job.result.stopped], [1, 1, 0, false])
    const live = await call('GET', `/api/sprite/batches/${jobId}/items`, makerId)
    assert.deepEqual(live.json.data.items.map((item: { status: string }) => item.status), ['done', 'failed'])
    assert.ok(job.result.zip, 'zip requested')
    const zip = await call('GET', `/api/sprite/results/${job.result.zip.workspaceId}/download?file=${encodeURIComponent(job.result.zip.fileName)}`, makerId)
    assert.equal(zip.headers.get('content-type'), 'application/zip')
    const AdmZip = (await import('adm-zip')).default
    const names = new AdmZip(zip.bytes!).getEntries().map((entry) => entry.entryName).sort()
    assert.equal(names.length, 2)
    assert.ok(names.includes('batch-manifest.json'))
    assert.match(names.find((name) => name !== 'batch-manifest.json')!, /\.png$/)
    assert.equal((await call('GET', `/api/sprite/results/${job.result.zip.workspaceId}/download?file=${encodeURIComponent(job.result.zip.fileName)}`, otherMakerId)).status, 403)

    const stopping = await call('POST', '/api/sprite/extract-batch', makerId, { videoHashes: [videoHash, dupes.compositeHash, green.compositeHash], options: { intervalSeconds: 0.25 } })
    const stopJobId = stopping.json.data.jobId
    assert.equal((await call('POST', `/api/sprite/batches/${stopJobId}/stop`, otherMakerId)).status, 403)
    assert.equal((await call('POST', `/api/sprite/batches/${stopJobId}/stop`, makerId)).status, 200)
    const stopped = await waitJob(stopJobId, makerId)
    assert.equal(stopped.status, 'completed', stopped.failureMessage ?? '')
    assert.equal(stopped.result.stopped, true)
    const statuses: string[] = stopped.result.items.map((item: { status: string }) => item.status)
    assert.ok(statuses.includes('skipped'), statuses.join(','))
    assert.deepEqual(statuses.slice(statuses.indexOf('skipped')), statuses.slice(statuses.indexOf('skipped')).map(() => 'skipped'), 'nothing runs after the stop')
    assert.equal(stopped.result.zip, null)
    assert.equal((await call('POST', `/api/sprite/batches/${stopJobId}/stop`, makerId)).status, 409, 'already finished')

    // One range for videos of different lengths: an end past a video means "to its end".
    const longRange = await call('POST', '/api/sprite/extract-batch', makerId, { videoHashes: [videoHash, dupes.compositeHash], options: { intervalSeconds: 0.25, startTime: 0, endTime: 999 } })
    assert.equal(longRange.status, 202, JSON.stringify(longRange.json))
    const clamped = await waitJob(longRange.json.data.jobId, makerId)
    assert.equal(clamped.status, 'completed', clamped.failureMessage ?? '')
    assert.ok(clamped.result.items.every((item: { status: string; error?: string }) => item.status === 'done' || !/종료 시간/.test(item.error ?? '')), JSON.stringify(clamped.result.items))
  })

  await t.test('a still of the video for browsers that cannot play it', async () => {
    assert.equal((await call('GET', `/api/sprite/videos/${videoHash}/frame?t=0.5`, undefined)).status, 401)
    const frame = await call('GET', `/api/sprite/videos/${videoHash}/frame?t=0.5&size=64`, readerId)
    assert.equal(frame.status, 200)
    assert.equal(frame.headers.get('content-type'), 'image/png')
    const sharp = (await import('sharp')).default
    const meta = await sharp(frame.bytes!).metadata()
    assert.deepEqual([meta.width, meta.height], [64, 64])
    assert.equal((await call('GET', `/api/sprite/videos/${sheetHash}/frame`, readerId)).status, 422, 'images are not videos')
  })

  await t.test('MCP tools: listing follows the account, results carry composite hashes, frames ZIP artifact', async () => {
    const { createMcpServer } = await import('../src/mcp/server')
    const { Client } = await import('@modelcontextprotocol/client')
    const { InMemoryTransport } = await import('@modelcontextprotocol/client')
    const connect = async (accountId: number, source: 'http' | 'codex-chat' = 'http') => {
      const mcp = createMcpServer({ scopes: ['read', 'generate'], source, baseUrl: origin, requester: { accountId, accountType: accountId === adminId ? 'admin' : 'guest' } })
      const client = new Client({ name: 'sprite-test', version: '1' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
      return { mcp, client, close: async () => { await client.close(); await mcp.close() } }
    }
    const names = async (accountId: number, source: 'http' | 'codex-chat' = 'http') => {
      const session = await connect(accountId, source)
      try {
        return (await session.client.listTools()).tools.map((tool) => tool.name).filter((name) => /sprite|video_info/.test(name)).sort()
      } finally {
        await session.close()
      }
    }
    const allSprite = ['create_sprite_animation', 'download_sprite_frames', 'extract_sprite_sheet', 'extract_sprite_sheets_batch', 'get_sprite_job', 'get_video_info', 'normalize_sprite_sheets', 'normalize_sprite_sources']
    assert.deepEqual(await names(outsiderId), [], 'no read, no sprite tools')
    assert.deepEqual(await names(readerId), allSprite, 'building makes new copies: read is enough')
    assert.deepEqual(await names(makerId), allSprite)
    assert.ok(!(await names(makerId, 'codex-chat')).includes('wait_sprite_job'), 'chat replies never block on a job')

    const maker = await connect(makerId)
    const other = await connect(otherMakerId)
    try {
      const text = (result: any) => JSON.parse(result.content[0].text)
      const { RuntimeJobStore } = await import('../src/services/runtimeJobs/runtimeJobStore')
      const large = RuntimeJobStore.create({ kind: 'sprite-normalize', singletonKey: null, requestedByAccountId: makerId })
      const largeResult = {
        workspaceId: '00000000-0000-4000-8000-000000000000',
        sheets: Array.from({ length: 500 }, (_, index) => ({ source: `sprite-${index}.png`, outputFilename: `sprite-${index}-normalized.png`, width: 1, height: 1, compositeHash: index.toString(16).padStart(48, '0'), warnings: ['원본 셀 경계를 확인하세요.'.repeat(8)] })),
        failures: [], common: null,
      }
      RuntimeJobStore.markCompleted(large.jobId, largeResult)
      const stored = user.getUserSettingsDb().prepare('SELECT result FROM runtime_jobs WHERE job_id = ?').get(large.jobId) as { result: string }
      assert.ok(Buffer.byteLength(stored.result) < 64 * 1024, 'the job table retains only a small reference')
      assert.equal(JSON.parse(stored.result).runtime_job_result_file, 1)
      assert.deepEqual((await call('GET', `/api/jobs/${large.jobId}`, makerId)).json.data.result, largeResult)
      assert.equal((await call('GET', `/api/jobs/${large.jobId}`, otherMakerId)).status, 403)
      const largeTool = text(await maker.client.callTool({ name: 'get_sprite_job', arguments: { job_id: large.jobId, wait_seconds: 600 } }))
      assert.equal(largeTool.sheets.length, 500, 'MCP reads the complete result file as well')
      assert.equal(largeTool.result, undefined, 'a summary replaces the raw result')
      assert.ok(!JSON.stringify(largeTool).includes(largeResult.workspaceId), 'internal workspace IDs stay out of MCP')
      assert.equal(largeTool.downloads, undefined, 'more than 5 outputs are not signed inline')
      assert.match(largeTool.download_hint, /get_media_download/)
      assert.equal((await other.client.callTool({ name: 'get_sprite_job', arguments: { job_id: large.jobId } })).isError, true)
      const resultFile = path.join(root, 'artifacts', 'runtime-job-results', `${large.jobId}.json`)
      assert.ok(fs.existsSync(resultFile), 'result survives independently of a sprite workspace')
      user.getUserSettingsDb().prepare("UPDATE runtime_jobs SET completed_at = '2000-01-01 00:00:00' WHERE job_id = ?").run(large.jobId)
      assert.equal(RuntimeJobStore.pruneExpired(), 1)
      assert.equal(fs.existsSync(resultFile), false, 'job expiration removes its result file')

      const extracted = text(await maker.client.callTool({ name: 'extract_sprite_sheet', arguments: { composite_hash: videoHash, options: { sample_count: 4, key_colors: ['#FF00FF'] }, wait_seconds: 60 } }))
      assert.equal(extracted.status, 'completed', JSON.stringify(extracted))
      assert.equal(extracted.composite_hashes.length, 1)
      assert.equal(extracted.frame_count, 4)
      const sourceImage = text(await maker.client.callTool({ name: 'normalize_sprite_sources', arguments: {
        composite_hashes: extracted.composite_hashes, key_color: '#123456', work_size: 32, canvas_size: 64,
        bottom_margin: 2, group_path: 'sprite-test/sources', wait_seconds: 60,
      } }))
      assert.equal(sourceImage.status, 'completed', JSON.stringify(sourceImage))
      assert.equal(sourceImage.composite_hashes.length, 2)
      assert.deepEqual(sourceImage.sheets.map((sheet: any) => [sheet.width, sheet.height]), [[32, 32], [64, 64]])
      assert.deepEqual(sourceImage.sheets[1].report, { borderExact: true, nearKeyCount: 0, passed: true })
      assert.ok(sourceImage.zip_download?.download_url)
      const unavailableZip = t.mock.method(McpArtifactService, 'createSpriteFramesDescriptor', async () => { throw new Error('ZIP cleaned up while opening it') })
      try {
        const completedWithoutZip = text(await maker.client.callTool({ name: 'get_sprite_job', arguments: { job_id: sourceImage.job_id } }))
        assert.equal(completedWithoutZip.status, 'completed')
        assert.deepEqual(completedWithoutZip.composite_hashes, sourceImage.composite_hashes)
        assert.equal(completedWithoutZip.zip_download, null)
      } finally {
        unavailableZip.mock.restore()
      }
      for (const extension of ['gif', 'webp']) {
        const animated = await saveSpriteOutputToLibrary({
          bytes: fs.readFileSync(path.join(__dirname, `fixtures/av-golden/sprite/animation/sheet_a.${extension}`)),
          extension, mimeType: `image/${extension}`, group: { groupPath: 'sprite-test/inputs' },
        })
        for (let attempt = 0; attempt < 50 && !MediaPostprocessVisibilityService.isReadyRecord(MediaMetadataModel.findByHash(animated.compositeHash)); attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        const unsupported = await maker.client.callTool({ name: 'normalize_sprite_sources', arguments: {
          composite_hashes: [animated.compositeHash], input: 'last_frame', wait_seconds: 0,
        } })
        assert.equal(unsupported.isError, true, `${extension} must be rejected before starting a last-frame job`)
        assert.match(JSON.stringify(unsupported.content), /GIF\/WebP/)
      }
      const pose = text(await maker.client.callTool({ name: 'normalize_sprite_sources', arguments: {
        composite_hashes: [videoHash], input: 'last_frame', canvas_size: 64, scale: 0.75, offset_x: 2, offset_y: -1,
        group_path: 'sprite-test/sources', wait_seconds: 60,
      } }))
      assert.equal(pose.status, 'completed', JSON.stringify(pose))
      assert.equal(pose.composite_hashes.length, 1)
      assert.deepEqual(pose.sheets[0].report, { borderExact: true, nearKeyCount: 0, passed: true })
      const delivery = text(await maker.client.callTool({ name: 'normalize_sprite_sheets', arguments: {
        sheets: [{ composite_hash: extracted.composite_hashes[0], columns: extracted.sheet.columns, rows: extracted.sheet.rows, frame_count: 4 }],
        mode: 'delivery', delivery: { frame_size: [64, 64], body_height: 24, bottom_margin: 4, scale_by_frame: true },
        wait_seconds: 60,
      } }))
      assert.equal(delivery.status, 'completed', JSON.stringify(delivery))
      assert.equal(delivery.composite_hashes.length, 1)
      assert.equal(delivery.sheets[0].width, extracted.sheet.columns * 64)
      const denied = await other.client.callTool({ name: 'get_sprite_job', arguments: { job_id: extracted.job_id } })
      assert.equal(denied.isError, true)
      const download = text(await maker.client.callTool({ name: 'download_sprite_frames', arguments: { build_id: extracted.build_id } }))
      assert.equal(download.frame_count, 4)
      assert.match(download.artifact.download_url, new RegExp(`/api/sprite/results/${extracted.build_id}/download\\?file=`))
      const resolved = McpArtifactService.resolve(download.artifact.artifact_id)
      assert.ok(resolved && fs.existsSync(resolved.absolutePath))
      assert.equal(resolved.mimeType, 'application/zip')
      const viaUrl = await call('GET', new URL(download.artifact.download_url).pathname + new URL(download.artifact.download_url).search, makerId)
      assert.equal(viaUrl.bytes?.subarray(0, 2).toString(), 'PK')
      assert.equal((await other.client.callTool({ name: 'refresh_artifact_download', arguments: { artifact_id: download.artifact.artifact_id } })).isError, true)
      assert.notEqual((await maker.client.callTool({ name: 'refresh_artifact_download', arguments: { artifact_id: download.artifact.artifact_id } })).isError, true)
      assert.equal((await other.client.callTool({ name: 'download_sprite_frames', arguments: { build_id: extracted.build_id } })).isError, true)

      // The saved sheet comes with a download link: the session original route for an account-bound caller.
      const sheetHash = extracted.composite_hashes[0]
      assert.equal(extracted.downloads[0].composite_hash, sheetHash)
      assert.match(extracted.downloads[0].download.download_url, new RegExp(`/api/images/${sheetHash}/download/original$`))
      const sheetBytes = await call('GET', new URL(extracted.downloads[0].download.download_url).pathname, makerId)
      assert.equal(sheetBytes.bytes?.subarray(1, 4).toString(), 'PNG')
      // get_media_download: any saved sheet later; a key caller (no account) gets the signed /mcp/artifacts URL.
      const later = text(await maker.client.callTool({ name: 'get_media_download', arguments: { composite_hashes: [sheetHash, 'f'.repeat(48)] } }))
      assert.equal(later.items[0].artifact.sha256, extracted.downloads[0].download.sha256)
      assert.equal(later.items[1].error, 'not found or not available')
      const keyMcp = createMcpServer({ scopes: ['read'], source: 'http', baseUrl: origin })
      const keyClient = new Client({ name: 'sprite-key-test', version: '1' })
      const [keyClientTransport, keyServerTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([keyMcp.connect(keyServerTransport), keyClient.connect(keyClientTransport)])
      try {
        const signed = text(await keyClient.callTool({ name: 'get_media_download', arguments: { composite_hashes: [sheetHash] } }))
        const url = new URL(signed.items[0].artifact.download_url)
        assert.match(url.pathname, /^\/mcp\/artifacts\//)
        const fetched = Buffer.from(await (await fetch(url)).arrayBuffer())
        assert.equal(fetched.subarray(1, 4).toString(), 'PNG')
      } finally {
        await keyClient.close()
        await keyMcp.close()
      }

      // A batch pairs each source video with its sheet or its failure, in request order.
      const green = await saveSpriteOutputToLibrary({ bytes: fs.readFileSync(path.join(__dirname, 'fixtures/av-golden/sprite/inputs/green.mp4')), extension: 'mp4', mimeType: 'video/mp4', group: { groupPath: 'sprite-test/inputs' } })
      const started = text(await maker.client.callTool({ name: 'extract_sprite_sheets_batch', arguments: { composite_hashes: [videoHash, green.compositeHash], options: { interval_seconds: 0.25 }, wait_seconds: 0 } }))
      const batch = text(await maker.client.callTool({ name: 'get_sprite_job', arguments: { job_id: started.job_id, wait_seconds: 120 } }))
      assert.equal(batch.status, 'completed', JSON.stringify(batch))
      assert.deepEqual(batch.items.map((item: { video_hash: string; status: string }) => [item.video_hash, item.status]), [[videoHash, 'done'], [green.compositeHash, 'failed']])
      assert.match(batch.items[0].video_name, /\.mp4$/)
      assert.match(batch.items[0].sheet_hash, /^[0-9a-f]{48}$/)
      assert.match(batch.items[0].download.download_url, new RegExp(`/api/images/${batch.items[0].sheet_hash}/download/original$`))
      assert.equal(batch.items[1].sheet_hash, null)
      assert.match(batch.items[1].error, /배경/)

      const fromDataUrl = text(await maker.client.callTool({ name: 'extract_sprite_sheet', arguments: {
        data_url: `data:video/mp4;base64,${fs.readFileSync(path.join(__dirname, 'fixtures/av-golden/sprite/inputs/green.mp4')).toString('base64')}`,
        options: { key_colors: ['#00FF00'], despill: false, sample_count: 3 }, save: false, wait_seconds: 60,
      } }))
      assert.equal(fromDataUrl.status, 'completed', JSON.stringify(fromDataUrl))
      assert.deepEqual(fromDataUrl.composite_hashes, [], 'save: false keeps it out of the library')
      assert.ok(GroupPathService.resolve('스프라이트/원본 영상', { create: false }), 'the uploaded video is filed with the sprite sources')
      const pathInput = await maker.client.callTool({ name: 'extract_sprite_sheet', arguments: { file_path: 'C:/secret.mp4' } as never })
      assert.equal(pathInput.isError, true)
    } finally {
      await maker.close()
      await other.close()
    }
  })
})

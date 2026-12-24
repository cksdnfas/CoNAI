import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/**
 * The unified AI worker's Node side: outdated Kaloscope results go back to the auto-tag queue, the merge keeps the
 * tagger when Kaloscope fails, and the vector store round-trips style vectors through vectors.db.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-ai-vision-'))
process.env.RUNTIME_BASE_PATH = root
for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
  process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
}
process.env.AI_RUNTIME_DIR = path.join(root, 'ai-runtime')

async function boot() {
  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  return { db: main.db }
}

const hash = (n: number) => n.toString(16).padStart(48, '0')

test('ai vision: outdated Kaloscope results are counted and re-queued, current ones stay', async () => {
  const { db } = await boot()
  const { kaloscopeTaggerService } = await import('../src/services/kaloscopeTaggerService')
  const { KALOSCOPE_MODEL } = await import('../src/services/autoTagsComposeService')

  const insert = db.prepare('INSERT INTO media_items (composite_hash, auto_tags) VALUES (?, ?)')
  db.transaction(() => {
    insert.run(hash(1), JSON.stringify({ version: 2, tagger: { model: 'vit' }, kaloscope: { model: 'kaloscope-onnx', status: 'success', artists: { a: 0.9 } } }))
    insert.run(hash(2), JSON.stringify({ version: 2, tagger: { model: 'vit' }, kaloscope: { model: KALOSCOPE_MODEL, status: 'success', artists: { b: 0.8 } } }))
    insert.run(hash(3), JSON.stringify({ version: 2, kaloscope: { model: 'kaloscope-onnx', status: 'failed' } }))
    insert.run(hash(4), JSON.stringify({ version: 2, tagger: { model: 'vit' } }))
    // Enough rows to cross a 500-row chunk boundary.
    for (let n = 10; n < 1210; n += 1) {
      insert.run(hash(n), JSON.stringify({ version: 2, kaloscope: { model: n % 2 ? KALOSCOPE_MODEL : 'kaloscope-onnx' } }))
    }
  })()

  assert.equal(kaloscopeTaggerService.countOutdatedResults(), 602)
  assert.equal(await kaloscopeTaggerService.requeueOutdatedResults(), 602)
  assert.equal(kaloscopeTaggerService.countOutdatedResults(), 0)

  const autoTags = (n: number) => (db.prepare('SELECT auto_tags FROM media_metadata WHERE composite_hash = ?').get(hash(n)) as { auto_tags: string }).auto_tags
  assert.deepEqual(JSON.parse(autoTags(1)), { version: 2, tagger: { model: 'vit' } })
  assert.equal(JSON.parse(autoTags(2)).kaloscope.model, KALOSCOPE_MODEL)
  // The media_metadata triggers re-arm the auto-tag queue for the dropped results only.
  db.prepare("UPDATE media_items SET auto_tag_state = 'done' WHERE composite_hash = ?").run(hash(2))
  const state = (n: number) => (db.prepare('SELECT auto_tag_state FROM media_metadata WHERE composite_hash = ?').get(hash(n)) as { auto_tag_state: string }).auto_tag_state
  assert.equal(state(1), 'pending')
  assert.equal(state(2), 'done')
  assert.deepEqual(JSON.parse(autoTags(3)), { version: 2 })
})

test('ai vision: merge keeps the tagger result when Kaloscope failed', async () => {
  const { buildMergedAutoTags } = await import('../src/services/hashTaggingService')
  const tagger = { success: true, taglist: '1girl', rating: { general: 1, sensitive: 0, questionable: 0, explicit: 0 }, general: { '1girl': 0.9 }, character: {}, model: 'vit' }
  const merged = JSON.parse(buildMergedAutoTags(null, tagger, { success: false, error: 'boom', error_type: 'WorkerError' }))
  assert.equal(merged.tagger.model, 'vit')
  assert.equal(merged.kaloscope, undefined)

  const both = JSON.parse(buildMergedAutoTags(null, tagger, { success: true, model: 'kaloscope-3.0-preview', topk: 2, artists: { x: 0.5 }, taglist: 'x' }))
  assert.deepEqual(both.kaloscope.artists, { x: 0.5 })
  assert.equal(both.kaloscope.status, 'success')
})

test('overlapping manual and scheduled results preserve the latest tags, score, visibility and index', async t => {
  const { db } = await boot()
  const { imageTaggerService } = await import('../src/services/imageTaggerService')
  const { settingsService } = await import('../src/services/settingsService')
  const { autoTagScheduler } = await import('../src/services/autoTagScheduler')
  const { processHashTaggingItem } = await import('../src/services/hashTaggingService')
  const { MediaMetadataModel } = await import('../src/models/Image/MediaMetadataModel')
  const settings = settingsService.loadSettings()
  t.mock.method(settingsService, 'loadSettings', () => ({ ...settings, tagger: { ...settings.tagger, enabled: true, autoTagOnUpload: true },
    kaloscope: { ...settings.kaloscope, enabled: true, autoTagOnUpload: true } }))
  const file = path.join(root, 'uploads', 'overlap.png')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, 'test worker input')
  const id = hash(30001)
  db.prepare("INSERT INTO media_items (composite_hash, metadata_extraction_status, postprocess_status) VALUES (?, 'completed', 'pending')").run(id)
  db.prepare(`INSERT INTO image_files (composite_hash, original_file_path, file_type, folder_id, file_status, file_size, mime_type)
    VALUES (?, 'overlap.png', 'image', (SELECT min(id) FROM watched_folders), 'active', 17, 'image/png')`).run(id)
  let started!: () => void, resume!: () => void
  let called = new Promise<void>(resolve => { started = resolve })
  let gate = new Promise<void>(resolve => { resume = resolve })
  t.mock.method(imageTaggerService, 'analyze', async (...[target, _video, _tasks, options]: Parameters<typeof imageTaggerService.analyze>) => {
    assert.equal(target, file)
    if (options?.priority === 'low') {
      started()
      await gate
      return { tagger: { success: false, error: 'old failure' }, kaloscope: { success: true, artists: { 'new artist': 1 } } }
    }
    return { tagger: { success: true, general: { 'manual tag': 1 }, rating: { general: 1, sensitive: 0, questionable: 0, explicit: 0 } } }
  })
  try {
    assert.equal(autoTagScheduler.getStatus().untaggedCount, 1)
    const pending = autoTagScheduler.triggerManualProcessing(id)
    await called
    MediaMetadataModel.update(id, { auto_tags: '{"custom":"kept"}' })
    const manual = await processHashTaggingItem(id, '[test]')
    assert.equal(manual.success, true)
    const snapshot = () => db.prepare('SELECT auto_tags, rating_score, postprocess_status FROM media_metadata WHERE composite_hash = ?').get(id) as { auto_tags: string; rating_score: number; postprocess_status: string }
    const score = snapshot().rating_score
    assert.equal(typeof score, 'number')
    resume()
    await pending
    const row = snapshot(), tags = JSON.parse(row.auto_tags)
    assert.deepEqual([tags.custom, tags.tagger.general, tags.kaloscope.artists, row.rating_score, row.postprocess_status],
      ['kept', { 'manual tag': 1 }, { 'new artist': 1 }, score, 'ready'])
    db.exec("CREATE TEMP TRIGGER hold_tag_index BEFORE INSERT ON media_auto_tags BEGIN SELECT RAISE(ABORT, 'held index'); END")
    try {
      assert.throws(() => MediaMetadataModel.update(id, { auto_tags: '{"tagger":{"general":{"rejected":1}}}', rating_score: 99 }), /held index/)
      assert.deepEqual(snapshot(), row)
      assert.equal(db.prepare(`SELECT count(*) FROM media_auto_tags a JOIN auto_tag_terms t ON t.term_id=a.term_id
        JOIN media_metadata mm ON mm.media_id=a.media_id WHERE mm.composite_hash=? AND t.tag_key='manual tag'`).pluck().get(id), 1)
    } finally { db.exec('DROP TRIGGER hold_tag_index') }

    MediaMetadataModel.update(id, { auto_tags: null })
    called = new Promise<void>(resolve => { started = resolve })
    gate = new Promise<void>(resolve => { resume = resolve })
    const last = autoTagScheduler.triggerManualProcessing(id)
    await called
    const drained = autoTagScheduler.stopAndDrain()
    autoTagScheduler.restart()
    assert.equal(autoTagScheduler.start(), false)
    await autoTagScheduler.triggerManualProcessing(id)
    resume()
    await Promise.all([drained, last])
    assert.equal(snapshot().auto_tags, null, 'shutdown does not persist a worker failure or release pending work')
  } finally {
    resume()
    await autoTagScheduler.stopAndDrain()
  }
})

test('ai vision: style vectors round-trip through vectors.db and search ranks by cosine', async () => {
  await boot()
  const { vectorStore } = await import('../src/services/vectors/vectorStore')
  const { saveMediaStyleVector, MEDIA_STYLE_SPACE, MEDIA_STYLE_MODEL_KEY } = await import('../src/services/aiWorker/aiVisionService')

  const axis = (i: number, w = 1) => Array.from({ length: 256 }, (_, k) => (k === i ? w : k === i + 1 ? 0.1 : 0))
  saveMediaStyleVector(hash(100), axis(0, 3))
  saveMediaStyleVector(hash(101), axis(5))
  saveMediaStyleVector(hash(102), axis(0, 2).map((v, k) => (k === 7 ? 1 : v)))

  const stored = vectorStore.get(MEDIA_STYLE_SPACE, hash(100), MEDIA_STYLE_MODEL_KEY)
  assert.equal(stored.length, 1)
  const norm = Math.hypot(...Array.from(stored[0].vector))
  assert.ok(Math.abs(norm - 1) < 1e-5, 'stored vectors are L2-normalized')

  const hits = vectorStore.search(MEDIA_STYLE_SPACE, MEDIA_STYLE_MODEL_KEY, axis(0), { limit: 2 })
  assert.deepEqual(hits.map((hit) => hit.sourceKey), [hash(100), hash(102)])

  // Re-saving replaces, and the cached matrix follows the write.
  saveMediaStyleVector(hash(101), axis(0))
  assert.equal(vectorStore.search(MEDIA_STYLE_SPACE, MEDIA_STYLE_MODEL_KEY, axis(0), { limit: 1 })[0].score > 0.99, true)
  assert.equal(vectorStore.count(MEDIA_STYLE_SPACE, MEDIA_STYLE_MODEL_KEY), 3)
})

test('ai vision: PixAI is listed as GPU-only, refused without a usable GPU, and its artist/meta tags are kept', async (t) => {
  await boot()
  const http = await import('node:http')
  const express = (await import('express')).default
  const { taggerSettingsRoutes } = await import('../src/routes/settings/tagger-settings.routes')
  const { settingsService } = await import('../src/services/settingsService')
  const { buildMergedAutoTags } = await import('../src/services/hashTaggingService')

  const app = express()
  app.use(express.json())
  app.use('/api/settings', taggerSettingsRoutes)
  const server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const call = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(origin + url, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: response.status, body: await response.json() }
  }

  // No AI runtime here (and not the machine's own python), so no GPU.
  settingsService.updateAiRuntimeSettings({ pythonSource: 'custom', customPythonPath: path.join(root, 'no-python.exe') })
  const models = await call('/api/settings/tagger/models')
  const haruka = models.body.data[0]
  assert.equal(haruka.name, 'haruka')
  assert.equal(haruka.group, 'haruka')
  assert.equal(haruka.trainingCutoff, '2026-11')
  assert.equal(haruka.recommended, true)
  assert.equal(haruka.requiresGpu, undefined)
  assert.equal(haruka.available, undefined)
  assert.ok(haruka.vramEstimate && haruka.ramEstimate)
  const pixai = models.body.data.find((model: { name: string }) => model.name === 'pixai-v1')
  assert.equal(pixai.requiresGpu, true)
  assert.equal(pixai.available, false)
  assert.equal(models.body.data.find((model: { name: string }) => model.name === 'vit').available, undefined)

  assert.equal((await call('/api/settings/tagger', 'PUT', { model: 'pixai-v1' })).status, 400)
  assert.equal((await call('/api/settings/tagger', 'PUT', { model: 'pixai-v1', device: 'cpu' })).status, 400)
  assert.equal(settingsService.loadSettings().tagger.model, 'haruka')
  assert.equal((await call('/api/settings/tagger', 'PUT', { model: 'haruka', device: 'cpu' })).status, 200)
  assert.equal((await call('/api/settings/tagger', 'PUT', { model: 'swinv2' })).status, 200)

  const merged = JSON.parse(buildMergedAutoTags(null, {
    success: true, model: 'pixai-v1', caption: 'a', taglist: 'a', rating: { general: 0.9 }, general: { a: 0.9 }, character: {},
    artist: { someone: 0.93 }, meta: { highres: 0.8 },
  }))
  assert.deepEqual(merged.tagger.artist, { someone: 0.93 })
  assert.deepEqual(merged.tagger.meta, { highres: 0.8 })
  const plain = JSON.parse(buildMergedAutoTags(null, { success: true, model: 'vit', general: { a: 0.9 }, character: {}, artist: {} }))
  assert.equal('artist' in plain.tagger, false)

  const { TagMergeService } = await import('../src/services/tagMergeService')
  const frame = { success: true, model: 'haruka', rating: { general: 0.9 }, general: { a: 0.9 }, character: {} }
  const video = TagMergeService.mergeVideoTagResults([
    { ...frame, artist: { someone: 0.75 }, meta: { highres: 0.5 } },
    { ...frame, artist: { someone: 0.25 } },
  ])
  assert.deepEqual(video.artist, { someone: 0.5 })
  assert.deepEqual(video.meta, { highres: 0.5 })
  assert.equal(video.caption, 'a')
  const plainVideo = TagMergeService.mergeVideoTagResults([frame, { ...frame, artist: {} }])
  assert.equal('artist' in plainVideo || 'meta' in plainVideo, false)
})

test('AI worker queue is bounded, cancelled waits leave the queue, and deadlines include queue time', async t => {
  const { AiWorkerClient } = await import('../src/services/aiWorker/aiWorkerClient')
  const worker = new AiWorkerClient({ label: 'queue-test', idleMinutes: () => 1 })
  // Hold dispatch without starting Python; exercise the real queue admission, cleanup and timers.
  t.mock.method(worker as any, 'pump', async () => undefined)
  const controller = new AbortController()
  const first = worker.request('embed', {}, { signal: controller.signal }).catch(error => error)
  const waiting = Array.from({ length: 63 }, () => worker.request('embed').catch(error => error))
  assert.equal(worker.status().queued, 64)
  await assert.rejects(worker.request('embed'), error => (error as { errorType: string }).errorType === 'QueueFull')
  const unload = worker.request('unload').catch(error => error)
  assert.equal(worker.status().queued, 64, 'unload can displace work without growing the queue')
  controller.abort()
  assert.equal((await first).name, 'AbortError')
  assert.equal(worker.status().queued, 63)
  await worker.stop()
  const results = await Promise.all(waiting)
  assert.equal(results.filter(error => error.errorType === 'QueueFull').length, 1)
  assert.ok(results.slice(0, -1).every(error => error.errorType === 'WorkerStopped'))
  assert.equal((await unload).errorType, 'WorkerStopped')
  assert.equal(worker.status().queued, 0)
  const keepAlive = setTimeout(() => undefined, 1000)
  try {
    await assert.rejects(worker.request('embed', {}, { timeoutMs: 5 }), error => (error as { errorType: string }).errorType === 'QueueTimeout')
    assert.equal(worker.status().queued, 0)
  } finally { clearTimeout(keepAlive); await worker.stop() }
})

test('AI worker retains active slots after cancellation and ignores late replies after timeout until restart', async t => {
  const childProcess = (await import('node:child_process')).default
  const { EventEmitter } = await import('node:events')
  const { PassThrough } = await import('node:stream')
  const { AiWorkerClient } = await import('../src/services/aiWorker/aiWorkerClient')
  const children: Array<any> = []
  t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, commands: [] as Array<{ id: string; op: string }> })
    child.stdin.on('data', bytes => {
      const command = JSON.parse(bytes.toString())
      child.commands.push(command)
      if (command.op === 'shutdown') queueMicrotask(() => { child.exitCode = 0; child.emit('exit', 0, null); child.stdout.end() })
    })
    children.push(child)
    queueMicrotask(() => child.stdout.write(JSON.stringify({ event: 'ready', pid: 'fake', torch: 'fake', cudaAvailable: false }) + '\n'))
    return child as any
  })
  const worker = new AiWorkerClient({ label: 'lifecycle-test', idleMinutes: () => 1 })
  const keepAlive = setTimeout(() => undefined, 2000)
  t.after(async () => { clearTimeout(keepAlive); await worker.stop() })
  const controller = new AbortController()
  const first = worker.request('embed', {}, { signal: controller.signal })
  first.catch(() => undefined)
  const second = worker.request('embed')
  second.catch(() => undefined)
  await new Promise<void>(resolve => setImmediate(resolve))
  const child = children[0]
  assert.equal(child.commands.length, 1)
  controller.abort()
  await assert.rejects(first)
  assert.equal(child.commands.length, 1, 'cancellation does not send the next request over an active one')
  child.stdout.write(JSON.stringify({ id: child.commands[0].id, ok: true, result: { device: 'cpu' } }) + '\n')
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(child.commands.length, 2)
  child.stdout.write(JSON.stringify({ id: child.commands[1].id, ok: true, result: { device: 'cpu' } }) + '\n')
  await second

  const timedOut = worker.request('embed', {}, { timeoutMs: 30 })
  const afterRestart = worker.request('embed')
  afterRestart.catch(() => undefined)
  await assert.rejects(timedOut, error => (error as { errorType: string }).errorType === 'Timeout')
  child.stdout.write(JSON.stringify({ id: child.commands[2].id, ok: true, result: { device: 'cpu' } }) + '\n')
  assert.equal(child.commands.length, 3, 'a late success cannot free a timed-out process for another request')
  child.exitCode = 1
  child.emit('exit', 1, null)
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(children.length, 2)
  const replacement = children[1]
  assert.equal(replacement.commands.length, 1)
  replacement.stdout.write(JSON.stringify({ id: replacement.commands[0].id, ok: true, result: { device: 'cpu' } }) + '\n')
  await afterRestart
})

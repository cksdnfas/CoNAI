import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import sharp, { type Sharp } from 'sharp'
import { runtimePaths } from '../src/config/runtimePaths'
import { closeDatabase, db, initializeDatabase } from '../src/database/init'
import { closeUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'
import { BackgroundQueueService as queue } from '../src/services/backgroundQueue'
import { ImageMediaProcessor } from '../src/services/background-media/imageMediaProcessor'
import { computePixelHash } from '../src/services/imageIdentityService'
import { ImageSimilarityService } from '../src/services/imageSimilarity'
import { MetadataExtractor } from '../src/services/metadata'
import { PromptCollectionService } from '../src/services/promptCollectionService'
import { SystemMaintenanceLockService } from '../src/services/systemMaintenanceLockService'
import { FileSaver } from '../src/utils/fileSaver'
import { ThumbnailGenerator } from '../src/utils/thumbnailGenerator'

before(async () => {
  await initializeDatabase()
  initializeUserSettingsDb()
})
after(async () => {
  await queue.stopAndDrain()
  closeUserSettingsDb()
  if (db.open) closeDatabase()
})

test('at most two pixel hashes own a decoder through the final SHA-256 slice', async t => {
  const width = 1025, height = 1024
  const pixels = Buffer.alloc(width * height * 4, 123)
  const expected = crypto.createHash('sha256').update(`${width}x${height}x4:`).update(pixels).digest('hex')
  const file = path.join(scratchDir, 'hash.png')
  await sharp(pixels, { raw: { width, height, channels: 4 } }).png().toFile(file)
  const source = sharp(file)
  const clone = source.clone.bind(source)
  const handles: Sharp[] = []
  let peak = 0
  t.mock.method(source, 'clone', () => {
    const image = clone()
    handles.push(image)
    peak = Math.max(peak, handles.filter(handle => !handle.destroyed).length)
    return image
  })
  const results = await Promise.all(Array.from({ length: 6 }, () => computePixelHash(source)))
  assert.deepEqual(results, Array(6).fill(expected))
  assert.equal(peak, 2)
  assert.ok(handles.every(handle => handle.destroyed))
  assert.equal(source.destroyed, false)
  source.destroy()
  await assert.rejects(computePixelHash(path.join(scratchDir, 'missing.png')))
  assert.equal(await computePixelHash(file), expected)
})

test('a failing histogram still lets the thumbnail clone the source before it is destroyed', async t => {
  const source = sharp(await sharp({ create: { width: 32, height: 16, channels: 3, background: '#123456' } }).png().toBuffer())
  t.mock.method(ImageSimilarityService, 'createSharedSourceImage', async () => source)
  const failure = new Error('histogram failed')
  t.mock.method(ImageSimilarityService, 'generateColorHistogram', async () => { throw failure })
  let available = false
  t.mock.method(ThumbnailGenerator, 'generateThumbnail', async () => {
    await tick()
    available = !source.destroyed
    return 'thumbnail.webp'
  })
  const result = await ImageMediaProcessor.process({
    id: 1, original_file_path: 'test.png', folder_id: 1, mime_type: 'image/png', file_type: 'image',
  })
  assert.equal(result.cause, failure)
  assert.equal(result.stage, 'thumbnail')
  assert.ok(available)
  assert.ok(source.destroyed)
})

test('untouched images copy directly or stage outside uploads without reading the source into JS', async t => {
  const source = path.join(scratchDir, 'original.png')
  const bytes = await sharp({ create: { width: 32, height: 16, channels: 3, background: '#126489' } })
    .withExif({ IFD0: { ImageDescription: 'keep this metadata' } }).png().toBuffer()
  fs.writeFileSync(source, bytes)
  const read = t.mock.method(fs.promises, 'readFile')
  const options = { format: 'png', fileName: 'copy', resizeEnabled: true, maxPixels: 512 } as const
  const direct = await FileSaver.saveGeneratedFile(source, 'codex', options)
  let staged = ''
  const verified = await FileSaver.saveGeneratedFile(source, 'codex', {
    ...options,
    verifySavedFile: async file => {
      staged = file
      assert.equal(path.dirname(path.dirname(file)), runtimePaths.tempDir)
      assert.deepEqual(fs.readFileSync(file), bytes)
    },
  })
  assert.ok(staged && !fs.existsSync(path.dirname(staged)))
  assert.notEqual(direct.originalPath, verified.originalPath)
  for (const saved of [direct, verified]) {
    assert.deepEqual([saved.width, saved.height, saved.fileSize, saved.mimeType], [32, 16, bytes.length, 'image/png'])
    assert.deepEqual(fs.readFileSync(path.join(runtimePaths.uploadsDir, saved.originalPath)), bytes)
  }
  const directory = path.dirname(path.join(runtimePaths.uploadsDir, direct.originalPath))
  const before = fs.readdirSync(directory)
  await assert.rejects(FileSaver.saveGeneratedFile(source, 'codex', {
    verifySavedFile: async file => { staged = file; throw new Error('verification rejected') },
  }), /verification rejected/)
  assert.deepEqual(fs.readdirSync(directory), before)
  assert.ok(!fs.existsSync(path.dirname(staged)))
  assert.ok(!read.mock.calls.some(call => call.arguments[0] === source))
})

test('resize, format and metadata edits each trigger a rewrite of a static file', async () => {
  const source = path.join(scratchDir, 'transform.png')
  await sharp({ create: { width: 32, height: 16, channels: 3, background: '#112233' } }).png().toFile(source)
  const resized = await FileSaver.saveGeneratedFile(source, 'codex', { resizeEnabled: true, maxPixels: 128 })
  const size = await sharp(path.join(runtimePaths.uploadsDir, resized.originalPath)).metadata()
  assert.deepEqual([size.width, size.height, resized.width, resized.height], [16, 8, 16, 8])
  const converted = await FileSaver.saveGeneratedFile(source, 'codex', { format: 'webp' })
  assert.equal((await sharp(path.join(runtimePaths.uploadsDir, converted.originalPath)).metadata()).format, 'webp')
  const patched = await FileSaver.saveGeneratedFile(source, 'codex', { metadataPatch: { prompt: 'blue lake' } })
  assert.equal((await MetadataExtractor.extractMetadata(path.join(runtimePaths.uploadsDir, patched.originalPath))).ai_info?.prompt, 'blue lake')
})

function skipBatchPauses(t: TestContext) {
  const timer = setTimeout
  t.mock.method(globalThis, 'setTimeout', (...args: Parameters<typeof setTimeout>) =>
    args[1] === 100 ? setImmediate(args[0]) : timer(...args))
}

async function waitForIdle() {
  while (queue.getQueueStatus().queueLength || queue.getQueueStatus().processing) await tick()
}

test('completed re-extractions refill between batches without a metadata recovery timer', { timeout: 15000 }, async t => {
  skipBatchPauses(t)
  const rematch = 'ba'.repeat(24)
  db.prepare("INSERT INTO media_items (composite_hash, metadata_extraction_status) VALUES (?, 'completed')").run(rematch)
  const extract = t.mock.method(queue, 'extractAndPersistMetadata', async () => true)
  for (let i = 0; i < 2000; i++) queue.addMetadataExtractionTask(`${i}.png`, rematch)
  const overflow = Array.from({ length: 103 }, (_, i) => `rematch-${i}.png`)
  for (const file of overflow) {
    queue.addMetadataExtractionTask(file, rematch)
    queue.addMetadataExtractionTask(`./${file}`, rematch)
  }
  assert.equal(queue.getQueueStatus().queueLength, 2000)
  const tracked = queue.trackMetadataExtractionTask('tracked.png', rematch)
  assert.equal(queue.trackMetadataExtractionTask('tracked.png', rematch), tracked)
  assert.equal(queue.getQueueStatus().queueLength, 2001)
  assert.equal(await tracked, true)
  await waitForIdle()
  assert.equal(extract.mock.callCount(), 2001 + overflow.length)
  assert.deepEqual(extract.mock.calls.slice(2001).map(call => call.arguments),
    overflow.map(file => [path.join(runtimePaths.uploadsDir, file), rematch]))
})

test('prompt overflow refills to capacity and processes each normalized key once', { timeout: 15000 }, async t => {
  skipBatchPauses(t)
  const hash = 'ad'.repeat(24)
  db.prepare("INSERT INTO media_items (composite_hash, prompt) VALUES (?, 'normal prompt')").run(hash)
  const collect = t.mock.method(PromptCollectionService, 'collectFromImage', async () => {})
  for (let i = 0; i < 2103; i++) {
    queue.addPromptCollectionTask(`prompt-${i}.png`, hash)
    queue.addPromptCollectionTask(path.join(runtimePaths.uploadsDir, `prompt-${i}.png`), hash)
  }
  const status = queue.getQueueStatus()
  assert.equal(status.activeCount + status.queueLength, 2000)
  let firstRefill: number | undefined
  const unsubscribe = queue.onQueueChange(() => { firstRefill ??= queue.getQueueStatus().queueLength })
  t.after(unsubscribe)
  await waitForIdle()
  assert.equal(firstRefill, 2000)
  assert.equal(collect.mock.callCount(), 2103)
  queue.addPromptCollectionTask('prompt-2102.png', hash)
  await waitForIdle()
  assert.equal(collect.mock.callCount(), 2104)
})

test('pending metadata at capacity still uses durable recovery', { timeout: 15000 }, async t => {
  skipBatchPauses(t)
  const hash = 'af'.repeat(24)
  db.prepare("INSERT INTO media_items (composite_hash, metadata_extraction_status) VALUES (?, 'pending')").run(hash)
  db.prepare(`INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, file_type, mime_type)
    VALUES (?, 'deferred.png', (SELECT id FROM watched_folders LIMIT 1), 1, 'image', 'image/png')`).run(hash)
  const extract = t.mock.method(queue, 'extractAndPersistMetadata', async () => true)
  for (let i = 0; i < 2000; i++) queue.addMetadataExtractionTask(`${i}.png`, hash)
  queue.addMetadataExtractionTask('deferred.png', hash)
  await waitForIdle()
  assert.equal(extract.mock.callCount(), 2000)
  queue.startMetadataRecovery()
  await waitForIdle()
  assert.equal(extract.mock.callCount(), 2001)
  assert.deepEqual(extract.mock.calls.at(-1)?.arguments, [path.join(runtimePaths.uploadsDir, 'deferred.png'), hash])
})

test('deferred tasks recover when SQLite loses or empties its temporary tables', () => {
  const prompts = queue['deferredPrompts']
  const metadata = queue['deferredReextractions']
  const hash = 'ca'.repeat(24)
  prompts.add('old.png', hash)
  metadata.add('old.png', hash)
  db.exec('DROP TABLE temp.deferred_prompt_collections; DROP TABLE temp.deferred_reextractions')

  metadata.remove('old.png', hash)
  assert.equal(metadata['count'], 0)
  prompts.add('new.png', hash)
  assert.equal(prompts['count'], 1, 'the first insert recreated the table and retried')
  prompts.add('./new.png', hash)
  assert.equal(prompts['count'], 1)
  const files: string[] = []
  prompts.refill(2, file => files.push(file))
  assert.deepEqual(files, [path.join(runtimePaths.uploadsDir, 'new.png')])

  db.exec('DROP TABLE temp.deferred_prompt_collections')
  prompts.refill(1, file => files.push(file))
  assert.equal(prompts['count'], 0)
  prompts.add('empty.png', hash)
  db.exec('DELETE FROM temp.deferred_prompt_collections')
  prompts.refill(1, file => files.push(file))
  assert.equal(prompts['count'], 0)
  assert.equal(files.length, 1)
})

test('shutdown drains queued and spilled prompts while releasing tracked metadata callers', async t => {
  const hash = 'ac'.repeat(24)
  db.prepare("INSERT INTO media_items (composite_hash, prompt) VALUES (?, 'shutdown prompt')").run(hash)
  const collect = t.mock.method(PromptCollectionService, 'collectFromImage', async () => {})
  queue.addPromptCollectionTask('same.png', hash)
  queue.addPromptCollectionTask(path.join(runtimePaths.uploadsDir, 'same.png'), hash)
  await tick()
  assert.equal(collect.mock.callCount(), 1)
  const lock = SystemMaintenanceLockService.acquireExclusive({ owner: 'bounds', reason: 'test', message: 'test' })
  try {
    queue.addPromptCollectionTask('same.png', hash)
    queue.addPromptCollectionTask('./same.png', hash)
    assert.equal(queue.getQueueStatus().queueLength, 1)
    for (let i = 0; i < 2100; i++) queue.addPromptCollectionTask(`prompt-${i}.png`, hash)
    queue.addPromptCollectionTask('./prompt-2099.png', hash)
    assert.equal(queue.getQueueStatus().queueLength, 2000)
    const waiting = queue.trackMetadataExtractionTask('waiting.png', hash)
    const drain = queue.stopAndDrain()
    assert.equal(queue.stopAndDrain(), drain)
    assert.equal(await waiting, false)
    assert.equal(await queue.trackMetadataExtractionTask('late.png', hash), false)
  } finally {
    lock.release()
    await queue.stopAndDrain()
  }
  assert.equal(collect.mock.callCount(), 2102)
  assert.deepEqual(queue.getQueueStatus(), { queueLength: 0, activeCount: 0, processing: false })
})

test('deferred tasks discard stale counts safely after the scratch database closes', () => {
  const prompts = queue['deferredPrompts']
  const metadata = queue['deferredReextractions']
  const hash = 'cb'.repeat(24)
  prompts.add('queued.png', hash)
  metadata.add('queued.png', hash)
  closeDatabase()
  assert.equal(db.open, false)
  prompts.add('late.png', hash)
  metadata.remove('queued.png', hash)
  assert.equal(prompts['count'], 0)
  assert.equal(metadata['count'], 0)
  prompts.refill(1, () => assert.fail('a closed database cannot supply tasks'))
  prompts.add('late.png', hash)
})

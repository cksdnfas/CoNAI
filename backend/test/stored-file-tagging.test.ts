import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { VisionResult, VisionTasks } from '../src/services/aiWorker/aiVisionService'

/** Tags and score of a stored picture belong to its current bytes; one run serves everyone who asks. */
test('stored file tagging', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-stored-file-tagging-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE']) process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  t.after(async () => {
    authModule.getAuthDb().close()
    user.closeUserSettingsDb()
    main.closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('conai-stored-file-tagging-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const sharp = (await import('sharp')).default
  const { FileStoreService } = await import('../src/services/fileStoreService')
  const { imageTaggerService } = await import('../src/services/imageTaggerService')
  const { settingsService } = await import('../src/services/settingsService')
  const { ensureStoredMedia, storedMediaInfo, tagStoredFile } = await import('../src/services/storedFileMedia')
  await import('../src/services/contentRating') // registers the background rating
  const owner = 'bootstrap'

  const settings = settingsService.loadSettings()
  let taggerOnUpload = false
  t.mock.method(settingsService, 'loadSettings', () => ({ ...settings, tagger: { ...settings.tagger, enabled: taggerOnUpload }, kaloscope: { ...settings.kaloscope, enabled: true } }))
  // Every model run waits here until the test answers it.
  const runs: Array<{ tasks: VisionTasks; priority?: string; finish: () => void }> = []
  t.mock.method(imageTaggerService, 'analyze', (...[, , tasks, options]: Parameters<typeof imageTaggerService.analyze>) => new Promise<VisionResult>((resolve) => {
    runs.push({ tasks, priority: options?.priority, finish: () => resolve({
      ...(tasks.tagger && { tagger: { success: true, general: { tree: 0.9 }, character: {}, rating: { general: 1, sensitive: 0, questionable: 0, explicit: 0 } } }),
      ...(tasks.kaloscope && { kaloscope: { success: true, artists: { someone: 0.8 } } }),
    }) })
  }))
  const runNumber = async (count: number) => {
    while (runs.length < count) await new Promise((resolve) => setTimeout(resolve, 5))
    return runs[count - 1]
  }
  const upload = async (name: string, background: string, replace?: { id: string }) => {
    const staged = path.join(root, 'staged.png')
    await sharp({ create: { width: 8, height: 8, channels: 3, background } }).png().toFile(staged)
    return FileStoreService.upload(owner, null, [{ originalname: name, path: staged, size: fs.statSync(staged).size, mimetype: 'image/png' } as Express.Multer.File], false, replace)[0]
  }
  const saved = async (id: string) => {
    const tags = await storedMediaInfo(id, FileStoreService.resolveFile(owner, id).filePath)
    return { score: tags.rating_score, tagger: Boolean(tags.auto_tags?.tagger), artist: Boolean(tags.auto_tags?.kaloscope) }
  }
  const mark = async (id: string) => {
    main.db.prepare("UPDATE media_items SET rating_score = 3, auto_tags = '{\"tagger\":{},\"kaloscope\":{}}' WHERE composite_hash = ?").run((await ensureStoredMedia(id))!.composite_hash)
  }
  const kept = { score: 3, tagger: true, artist: true }
  const cleared = { score: null, tagger: false, artist: false }

  await t.test('an overwrite clears what described the old bytes; a trash restore keeps it', async () => {
    const picture = await upload('kept.png', '#112233')
    await mark(picture.id)
    const [trashed] = FileStoreService.delete(owner, [picture.id], { trash: true }).trashedIds
    FileStoreService.restoreTrash(owner, [trashed])
    assert.deepEqual(await saved(picture.id), kept)
    await upload('kept.png', '#445566', { id: picture.id })
    assert.deepEqual(await saved(picture.id), cleared)

    const drawing = FileStoreService.writeText(owner, null, 'drawing.svg', '<svg/>')
    await mark(drawing.id)
    FileStoreService.updateText(owner, drawing.id, '<svg></svg>')
    assert.deepEqual(await saved(drawing.id), cleared)
  })

  await t.test('a second press joins; the result of replaced bytes is not saved', async () => {
    const picture = await upload('pressed.png', '#112233')
    const before = runs.length
    const presses = [tagStoredFile(picture.id, 'all', 'high'), tagStoredFile(picture.id, 'all', 'high')]
    const run = await runNumber(before + 1)
    assert.equal((await storedMediaInfo(picture.id, FileStoreService.resolveFile(owner, picture.id).filePath)).tagging?.status, 'running')
    await upload('pressed.png', '#445566', { id: picture.id })
    run.finish()
    for (const result of await Promise.all(presses)) assert.equal(result.success, false)
    assert.equal(runs.length, before + 1, 'one run for both presses')
    assert.deepEqual(await saved(picture.id), cleared)
  })

  await t.test('uploads are rated one at a time; a press leaves the line, and one on a running file adds only the artist', async () => {
    // The files written above leave the line first: a written file waits a second before it is read.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    taggerOnUpload = true
    const before = runs.length
    const [first, second] = [await upload('first.png', '#101010'), await upload('second.png', '#202020')]
    const background = await runNumber(before + 1)
    assert.deepEqual([background.tasks.kaloscope, background.priority], [false, 'low'])

    const joined = tagStoredFile(first.id, 'all', 'high')
    const waited = tagStoredFile(second.id, 'all', 'high')
    const pressed = await runNumber(before + 2)
    assert.deepEqual([pressed.tasks.kaloscope, pressed.priority], [true, 'high'])
    pressed.finish()
    await waited
    background.finish()
    const artist = await runNumber(before + 3)
    assert.deepEqual([artist.tasks, artist.priority], [{ tagger: false, kaloscope: true }, 'high'])
    artist.finish()
    await joined
    for (const { id } of [first, second]) {
      const { score, tagger, artist: hasArtist } = await saved(id)
      assert.deepEqual([typeof score, tagger, hasArtist], ['number', true, true])
    }
    assert.equal(runs.length, before + 3, 'a file with a score is not rated again')
  })
})

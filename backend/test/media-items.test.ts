import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, before, test } from 'node:test'
import type Database from 'better-sqlite3'
import sharp from 'sharp'
import { runtimePaths } from '../src/config/runtimePaths'
import { closeDatabase, db, initializeDatabase } from '../src/database/init'
import { closeUserSettingsDb, getUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'
import { runUserSettingsMigrations } from '../src/database/userSettingsMigrations'
import { MediaMetadataModel } from '../src/models/Image/MediaMetadataModel'
import { DataRematchService } from '../src/services/dataRematchService'
import { chatAttachmentOwner, FileStoreService } from '../src/services/fileStoreService'
import { findMediaItem, pruneUnheldMediaItems, releaseFromLibrary } from '../src/services/mediaItems'
import { ensureStoredMedia, registerStoredMedia, storedImageInfo, storedMedia } from '../src/services/storedFileMedia'

/**
 * One row per media hash for the library, the file store and chat attachments (migration 048): nothing known about a
 * picture is lost while anything holds it, the gallery shows only library media, and an attachment stays its owner's.
 */
const OWNER = 'account:1'
let userDb: Database.Database
const count = (sql: string, ...params: unknown[]) => db.prepare(sql).pluck().get(...params) as number

before(async () => {
  await initializeDatabase()
  initializeUserSettingsDb()
  userDb = getUserSettingsDb()
})
after(() => { closeUserSettingsDb(); closeDatabase() })

/** A picture whose PNG text carries an A1111 prompt, or none. */
async function picture(color: string, prompt?: string) {
  const image = sharp({ create: { width: 16, height: 12, channels: 3, background: color } })
  return (prompt ? image.withExif({ IFD0: { ImageDescription: `${prompt}\nNegative prompt: blurry\nSteps: 20, Sampler: Euler, CFG scale: 7, Seed: 5, Size: 16x12, Model: test` } }) : image).png().toBuffer()
}
let staged = 0
function store(name: string, bytes: Buffer, options: { owner?: string; replace?: string } = {}) {
  const part = path.join(scratchDir, `staged-${++staged}`)
  fs.writeFileSync(part, bytes)
  return FileStoreService.upload(options.owner ?? OWNER, null, [{ path: part, originalname: name, mimetype: 'image/png', size: bytes.length } as Express.Multer.File], true, options.replace ? { id: options.replace } : undefined)[0]
}
/** What registering a library file does first (background-media/imageMediaProcessor.ts), with the file row it leaves. */
function addToLibrary(hash: string) {
  const admitted = MediaMetadataModel.admit(hash, { width: 16, height: 12, thumbnail_path: null, postprocess_status: 'ready', metadata_extraction_status: 'pending' })
  const folderId = count('SELECT id FROM watched_folders LIMIT 1')
  db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, mime_type) VALUES (?, ?, ?, 1, 'image/png')").run(hash, `/library/${hash}.png`, folderId)
  return admitted
}
const TAGS = JSON.stringify({ version: 2, tagger: { general: { tree: 0.9 }, status: 'success' } })

test('a stored picture gets the shared row, outside everything the library reads', async () => {
  const bytes = await picture('#112233')
  const file = store('only-here.png', bytes)
  const media = (await ensureStoredMedia(file.id))!
  assert.equal(media.in_library, 0)
  assert.deepEqual([media.width, media.height], [16, 12])
  MediaMetadataModel.mergeAutoTags(media.composite_hash, () => ({ auto_tags: TAGS, rating_score: 4 }))

  assert.ok(!MediaMetadataModel.findByHash(media.composite_hash))
  for (const table of ['media_metadata', 'media_auto_tags', 'media_similarity_index']) assert.equal(count(`SELECT COUNT(*) FROM ${table}`), 0, table)
  assert.throws(() => db.prepare("UPDATE media_metadata SET prompt = 'x'").run(), /view/)
  assert.equal(findMediaItem(media.composite_hash)!.rating_score, 4)

  // The same pixels again, under another name: the same row.
  const twin = store('twin.png', bytes)
  assert.equal((await ensureStoredMedia(twin.id))!.media_id, media.media_id)
})

test('joining and leaving the library keeps what is known, on one row', async () => {
  const file = store('travels.png', await picture('#445566'))
  const { composite_hash: hash, media_id: id } = (await ensureStoredMedia(file.id))!
  MediaMetadataModel.update(hash, { prompt: 'a red fox' })
  MediaMetadataModel.mergeAutoTags(hash, () => ({ auto_tags: TAGS, rating_score: 4 }))

  assert.equal(addToLibrary(hash), true)
  assert.equal(MediaMetadataModel.admit(hash, { width: 1 }), false, 'a second copy is a duplicate')
  const inLibrary = MediaMetadataModel.findByHash(hash)! as ReturnType<typeof findMediaItem> & object
  assert.deepEqual([inLibrary.media_id, inLibrary.prompt, inLibrary.auto_tags, inLibrary.rating_score, inLibrary.width], [id, 'a red fox', TAGS, 4, 16])
  assert.equal(count('SELECT COUNT(*) FROM media_auto_tags WHERE media_id = ?', id), 1, 'searchable by tag now')

  // An edit made in the library is what the file shows.
  MediaMetadataModel.update(hash, { prompt: 'a red fox, edited' })
  assert.equal(((await storedImageInfo(OWNER, file.id)).ai_metadata as { prompts: { prompt: string } }).prompts.prompt, 'a red fox, edited')

  const groupId = Number(db.prepare("INSERT INTO groups (name) VALUES ('g')").run().lastInsertRowid)
  db.prepare('INSERT INTO image_groups (group_id, composite_hash) VALUES (?, ?)').run(groupId, hash)
  db.prepare('DELETE FROM image_files WHERE composite_hash = ?').run(hash)
  assert.equal(releaseFromLibrary(hash), true)
  assert.ok(!MediaMetadataModel.findByHash(hash))
  assert.equal(count('SELECT COUNT(*) FROM image_groups WHERE composite_hash = ?', hash), 0)
  assert.equal(count('SELECT COUNT(*) FROM media_auto_tags WHERE media_id = ?', id), 0)
  assert.equal(findMediaItem(hash)!.prompt, 'a red fox, edited')
})

test('a row lives as long as a file, a trash item or the library holds it', async () => {
  const file = store('short-lived.png', await picture('#778899'))
  const hash = (await ensureStoredMedia(file.id))!.composite_hash
  FileStoreService.delete(OWNER, [file.id], { trash: true })
  pruneUnheldMediaItems()
  assert.ok(findMediaItem(hash), 'the trash still has it')

  // Overwritten bytes go to the trash with their link; the file itself becomes other media.
  const replaced = store('replaced.png', await picture('#a0a0a0'))
  const before = (await ensureStoredMedia(replaced.id))!.composite_hash
  store('replaced.png', await picture('#b0b0b0'), { replace: replaced.id })
  pruneUnheldMediaItems()
  assert.ok(findMediaItem(before))
  assert.notEqual((await ensureStoredMedia(replaced.id))!.composite_hash, before)

  userDb.prepare('DELETE FROM stored_file_entries WHERE composite_hash IN (?, ?)').run(hash, before)
  pruneUnheldMediaItems()
  assert.deepEqual([findMediaItem(hash), findMediaItem(before)], [null, null])
  assert.ok(storedMedia(replaced.id))
  assert.equal(releaseFromLibrary('f'.repeat(48)), false)
})

test('a copy without a prompt never clears one; a copy with one fills the gap', async () => {
  const [plain, prompted] = [await picture('#224466'), await picture('#224466', 'a blue whale')]
  const first = store('plain.png', plain)
  const hash = (await ensureStoredMedia(first.id))!.composite_hash
  assert.equal(findMediaItem(hash)!.prompt, null)
  const second = store('prompted.png', prompted)
  assert.equal((await ensureStoredMedia(second.id))!.composite_hash, hash)
  assert.match(findMediaItem(hash)!.prompt!, /blue whale/)
  await ensureStoredMedia(store('plain-again.png', plain).id)
  assert.match(findMediaItem(hash)!.prompt!, /blue whale/)
})

test('formats the library does not take are identified by their bytes', async () => {
  const psd = store('layers.psd', Buffer.from('8BPS not really'))
  const media = (await ensureStoredMedia(psd.id))!
  assert.match(media.composite_hash, /^[0-9a-f]{48}$/)
  assert.equal(await ensureStoredMedia(store('notes.txt', Buffer.from('text')).id), null)
})

test('the background pass merges per-file tags and scores, and the next boot drops their empty storage', async () => {
  const file = store('older.png', await picture('#336699'))
  const seen = store('older-tagged.png', await picture('#996633'))
  const known = (await ensureStoredMedia(seen.id))!.composite_hash
  MediaMetadataModel.mergeAutoTags(known, () => ({ auto_tags: TAGS, rating_score: 1 }))
  // The shape versions before 048 leave behind.
  userDb.exec(`ALTER TABLE stored_file_entries ADD COLUMN rating_score REAL;
    UPDATE stored_file_entries SET composite_hash = NULL WHERE id IN ('${file.id}', '${seen.id}');
    UPDATE stored_file_entries SET rating_score = 7 WHERE id IN ('${file.id}', '${seen.id}')`)
  const { ensureFileStoreSchema } = await import('../src/database/fileStoreSchema')
  ensureFileStoreSchema(userDb)
  const legacyTags = JSON.stringify({ version: 2, tagger: { general: { sky: 0.8 }, status: 'success' }, kaloscope: { status: 'failed' } })
  for (const id of [file.id, seen.id]) userDb.prepare('INSERT INTO stored_file_media_meta (file_id, auto_tags) VALUES (?, ?)').run(id, legacyTags)

  await registerStoredMedia()
  const merged = storedMedia(file.id)!
  assert.deepEqual([Object.keys(JSON.parse(merged.auto_tags!)).sort(), merged.rating_score], [['tagger', 'version'], 7])
  assert.equal(JSON.parse(merged.auto_tags!).tagger.general.sky, 0.8)
  assert.deepEqual([storedMedia(seen.id)!.auto_tags, storedMedia(seen.id)!.rating_score], [TAGS, 1], 'tags already on the row win')
  assert.equal(userDb.prepare('SELECT 1 FROM stored_file_media_meta LIMIT 1').get(), undefined)
  assert.equal(userDb.prepare('SELECT 1 FROM stored_file_entries WHERE rating_score IS NOT NULL LIMIT 1').get(), undefined)

  const assertLegacyStorageRemoved = () => {
    assert.equal(userDb.prepare("SELECT 1 FROM main.sqlite_master WHERE name IN ('stored_file_media_meta', 'stored_file_media_meta_reset')").get(), undefined)
    assert.equal(userDb.prepare("SELECT 1 FROM pragma_table_info('stored_file_entries') WHERE name = 'rating_score'").get(), undefined)
  }
  runUserSettingsMigrations(userDb)
  assertLegacyStorageRemoved()
  ensureFileStoreSchema(userDb)
  assertLegacyStorageRemoved()
})

test('an attachment shares the row but only its owner reaches the file', async () => {
  const [mine, other] = [chatAttachmentOwner(1), chatAttachmentOwner(2)]
  const bytes = await picture('#5a5a00')
  const attachment = store('private.png', bytes, { owner: mine })
  const hash = (await ensureStoredMedia(attachment.id))!.composite_hash
  assert.ok(!MediaMetadataModel.findByHash(hash), 'a hash route finds nothing')
  assert.equal((await storedImageInfo(mine, attachment.id)).composite_hash, null)
  for (const owner of [other, 'account:2', 'account:1']) await assert.rejects(() => storedImageInfo(owner, attachment.id), owner)
  assert.ok(!JSON.stringify(FileStoreService.list('account:2', null, 0, 200)).includes(attachment.id))

  // Whoever has the same picture sees what is known about it, and nothing of the other copy.
  MediaMetadataModel.mergeAutoTags(hash, () => ({ auto_tags: TAGS, rating_score: 2 }))
  const copy = store('same-picture.png', bytes, { owner: other })
  const info = await storedImageInfo(other, copy.id)
  assert.deepEqual([info.id, info.rating_score, info.original_file_path], [copy.id, 2, 'same-picture.png'])
  assert.ok(!JSON.stringify(info).includes(attachment.id) && !JSON.stringify(info).includes('private.png'))
})

test('regenerating hashes keeps generation history and picture links, also when the hash stays the same', async () => {
  const old = 'f'.repeat(48)
  fs.mkdirSync(runtimePaths.uploadsDir, { recursive: true })
  fs.writeFileSync(path.join(runtimePaths.uploadsDir, 'old-id.png'), await picture('#0a7b3c'))
  MediaMetadataModel.create({ composite_hash: old, prompt: 'kept' } as Parameters<typeof MediaMetadataModel.create>[0])
  const fileId = db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, mime_type) VALUES (?, 'old-id.png', (SELECT id FROM watched_folders LIMIT 1), 1, 'image/png')").run(old).lastInsertRowid
  const historyId = userDb.prepare("INSERT INTO api_generation_history (service_type, generation_status, composite_hash) VALUES ('novelai', 'completed', ?)").run(old).lastInsertRowid
  userDb.prepare("INSERT INTO chat_card_media (source_url, composite_hash, extension) VALUES ('https://example.invalid/a.png', ?, 'png')").run(old)
  const hashes = () => [
    db.prepare('SELECT composite_hash FROM image_files WHERE id = ?').pluck().get(fileId),
    userDb.prepare('SELECT composite_hash FROM api_generation_history WHERE id = ?').pluck().get(historyId),
    userDb.prepare('SELECT composite_hash FROM chat_card_media').pluck().get(),
  ]
  const regenerate = async () => {
    DataRematchService.startJob({ hash: true, confirmHashRegeneration: true })
    while (DataRematchService.getStatus().status === 'running') await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(DataRematchService.getStatus().errors, [])
  }

  await regenerate()
  const [hash] = hashes()
  assert.notEqual(hash, old)
  assert.deepEqual(hashes(), [hash, hash, hash])
  assert.equal(findMediaItem(hash as string)!.prompt, 'kept')
  await regenerate()
  assert.deepEqual(hashes(), [hash, hash, hash])
})

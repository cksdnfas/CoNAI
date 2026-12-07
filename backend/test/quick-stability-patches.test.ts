import './support/testTemp'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

/** user.db joins the manual VACUUM job, and the sliced pixel hash keeps every existing image id. */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-quick-stability-'))
process.env.RUNTIME_BASE_PATH = root
for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
  process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
}
process.env.FRONTEND_DIST_PATH = path.join(root, 'no-frontend')

async function boot() {
  ;(await import('../src/database/authDb')).initializeAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  return { db: main.db, userDb: user.getUserSettingsDb() }
}

const booted = boot()

test('database compaction vacuums user.db too and sums both files into one result', async () => {
  const { db, userDb } = await booted
  const { compactImagesDatabase } = await import('../src/services/maintenance/databaseCompactionService')
  userDb.exec('CREATE TABLE IF NOT EXISTS compaction_probe (payload BLOB)')
  const insert = userDb.prepare('INSERT INTO compaction_probe (payload) VALUES (?)')
  userDb.transaction(() => { for (let i = 0; i < 400; i++) insert.run(Buffer.alloc(16 * 1024, i % 256)) })()
  userDb.exec('DELETE FROM compaction_probe')
  userDb.pragma('wal_checkpoint(TRUNCATE)')
  const userFreeBefore = Number(userDb.pragma('freelist_count', { simple: true }))
  const imagesFreeBefore = Number(db.pragma('freelist_count', { simple: true }))
  assert.ok(userFreeBefore > 100)

  const result = compactImagesDatabase(db, null)

  assert.equal(Number(userDb.pragma('freelist_count', { simple: true })), 0)
  assert.equal(result.freePagesBefore, userFreeBefore + imagesFreeBefore)
  assert.ok(result.bytesBefore - result.bytesAfter >= (userFreeBefore - 1) * Number(userDb.pragma('page_size', { simple: true })))
})

test('pixel hash streamed in slices equals one SHA-256 update over the whole buffer', async () => {
  await booted
  const { computePixelHash } = await import('../src/services/imageIdentityService')
  // 1500x1500 RGBA = 9 MB: three slices, the last one partial. 1x1 stays a single slice.
  for (const size of [1, 1500]) {
    const png = await sharp(crypto.randomBytes(size * size * 4), { raw: { width: size, height: size, channels: 4 } }).png().toBuffer()
    const { data, info } = await sharp(png).rotate().ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const expected = crypto.createHash('sha256').update(`${info.width}x${info.height}x${info.channels}:`).update(data).digest('hex')
    assert.equal(await computePixelHash(sharp(png)), expected)
  }
})

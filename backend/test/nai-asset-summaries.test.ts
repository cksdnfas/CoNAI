import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

test('NAI summaries preserve legacy repair, detail, and mutations', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-nai-summaries-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  process.env.RUNTIME_RECYCLE_BIN_DIR = path.join(root, 'RecycleBin')
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  t.after(async () => {
    user.closeUserSettingsDb()
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const { settingsService } = await import('../src/services/settingsService')
  const settings = settingsService.loadSettings()
  t.mock.method(settingsService, 'loadSettings', () => ({ ...settings, general: { ...settings.general, deleteProtection: { ...settings.general.deleteProtection, enabled: true } } }))
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).png().toBuffer()
  const dataUrl = `data:image/png;base64,${image.toString('base64')}`
  const vibeDir = path.join(root, 'save', 'vibe_transfer', 'model')
  const referenceDir = path.join(root, 'save', 'character_reference')
  await fs.promises.mkdir(vibeDir, { recursive: true })
  await fs.promises.mkdir(referenceDir, { recursive: true })
  const created_date = '2026-01-01T00:00:00.000Z'
  await fs.promises.writeFile(path.join(vibeDir, 'old.json'), JSON.stringify({
    id: 'old', label: 'old vibe', model: 'model', encoded: 'payload', image_data_url: dataUrl,
    strength: 0.6, information_extracted: 1, created_date,
  }))
  await fs.promises.writeFile(path.join(referenceDir, 'old.json'), JSON.stringify({
    id: 'old', label: 'old reference', type: 'character', image_data_url: dataUrl,
    strength: 0.6, fidelity: 1, has_letterbox: false, created_date,
  }))
  const store = await import('../src/services/naiAssetStore')
  const vibes = await store.listNaiVibeAssets('model')
  const references = await store.listNaiCharacterReferenceAssets()
  assert.ok(vibes[0].image_url && vibes[0].thumbnail_url)
  assert.ok(references[0].image_url && references[0].thumbnail_url)
  assert.ok(!('encoded' in vibes[0]))
  assert.equal((await store.getNaiVibeAsset('old'))?.encoded, 'payload')
  const [, updated] = await Promise.all([
    store.listNaiVibeAssets('model'),
    store.updateNaiVibeAsset('old', { label: 'updated' }),
  ])
  assert.equal(updated?.label, 'updated')
  assert.equal((await store.listNaiVibeAssets('model'))[0].label, 'updated')
  await store.updateNaiCharacterReferenceAsset('old', { label: 'updated reference' })
  assert.equal((await store.listNaiCharacterReferenceAssets())[0].label, 'updated reference')
  assert.equal(await store.deleteNaiVibeAsset('old'), true)
  assert.equal(await store.deleteNaiCharacterReferenceAsset('old'), true)
  assert.deepEqual(await store.listNaiVibeAssets('model'), [])
  assert.deepEqual(await store.listNaiCharacterReferenceAssets(), [])

  // Protected deletes keep the paid encoding and source image restorable as one unit; thumbnails are rebuilt on load.
  const recycle = await import('../src/utils/recycleBin')
  const origins = [...recycle.readRecycleBinOrigins(fs.readdirSync(recycle.RECYCLE_BIN_PATH)).values()]
  const binned = (original: string) => origins.find(origin => origin.originalPath === path.resolve(original))
  for (const dir of [vibeDir, referenceDir]) {
    const primary = binned(path.join(dir, 'old.json'))
    const companion = binned(path.join(dir, 'old.png'))
    assert.ok(primary && companion)
    assert.equal(primary.source, 'nai-asset')
    assert.equal(companion.source, 'nai-asset')
    const companions = user.getUserSettingsDb().prepare('SELECT companions FROM recycle_bin_entries WHERE bin_name = ?').pluck().get(primary.binName) as string
    assert.deepEqual(JSON.parse(companions), [companion.binName])
    assert.ok(!fs.existsSync(path.join(dir, 'thumbnails', 'old.webp')))
    for (const origin of [primary, companion]) {
      await recycle.moveFileWithoutReplacing(path.join(recycle.RECYCLE_BIN_PATH, origin.binName), origin.originalPath)
    }
  }
  assert.deepEqual(await store.listNaiVibeAssets('model'), [])
  await store.invalidateNaiAssetCaches()
  assert.equal((await store.listNaiVibeAssets('model'))[0]?.label, 'updated')
  assert.equal((await store.listNaiCharacterReferenceAssets())[0]?.label, 'updated reference')
  assert.ok(fs.existsSync(path.join(vibeDir, 'thumbnails', 'old.webp')))
  assert.ok(fs.existsSync(path.join(referenceDir, 'thumbnails', 'old.webp')))

  // A route id cannot reach files outside the store, and a copy renamed on restore is not listed twice.
  const outside = path.join(root, 'save', 'outside.json')
  await fs.promises.writeFile(outside, '{"id":"outside"}')
  assert.equal(await store.deleteNaiCharacterReferenceAsset('../outside'), false)
  assert.equal(await store.updateNaiCharacterReferenceAsset('../outside', { label: 'x' }), null)
  assert.equal(fs.readFileSync(outside, 'utf8'), '{"id":"outside"}')
  await fs.promises.copyFile(path.join(vibeDir, 'old.json'), path.join(vibeDir, 'old (1).json'))
  await fs.promises.copyFile(path.join(referenceDir, 'old.json'), path.join(referenceDir, 'old (1).json'))
  await store.invalidateNaiAssetCaches()
  assert.equal((await store.listNaiVibeAssets('model')).length, 1)
  assert.equal((await store.listNaiCharacterReferenceAssets()).length, 1)
})

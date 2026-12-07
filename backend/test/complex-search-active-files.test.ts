import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/**
 * Complex search returns the same population as the feed: media with at least one active file. Media whose files
 * are all missing/deleted (or that has no file row, e.g. an orphan kept for a chat reference) is not a result.
 * Group auto-collect keeps matching them, as before.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-complex-active-'))
process.env.RUNTIME_BASE_PATH = root
for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
  process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
}

let booted: Promise<{ db: any }> | undefined
const boot = () => (booted ??= bootOnce())

async function bootOnce() {
  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  const { QueryCacheService } = await import('../src/services/QueryCacheService')
  QueryCacheService.initialize()
  return { db: main.db }
}

const hash = (n: number) => n.toString(16).padStart(48, '0')

test('complex search skips media without an active file; auto-collect still sees it', async () => {
  const { db } = await boot()
  const folderId = (db.prepare('SELECT id FROM watched_folders ORDER BY id LIMIT 1').get() as { id: number }).id
  const insertMedia = db.prepare("INSERT INTO media_metadata (composite_hash, prompt, first_seen_date) VALUES (?, 'zebra, 1girl', '2026-01-02 00:00:00')")
  const insertFile = db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_status, file_size, mime_type) VALUES (?, ?, ?, ?, 1, 'image/png')")
  db.transaction(() => {
    insertMedia.run(hash(1))
    insertFile.run(hash(1), 'D:\\ca\\1.png', folderId, 'active')
    insertMedia.run(hash(2))
    insertFile.run(hash(2), 'D:\\ca\\2.png', folderId, 'missing')
    insertMedia.run(hash(3))
    insertFile.run(hash(3), 'D:\\ca\\3.png', folderId, 'deleted')
    insertMedia.run(hash(4)) // no file row at all
    insertMedia.run(hash(5))
    insertFile.run(hash(5), 'D:\\ca\\5a.png', folderId, 'missing')
    insertFile.run(hash(5), 'D:\\ca\\5b.png', folderId, 'active')
  })()

  const { ComplexFilterService } = await import('../src/services/complexFilterService')
  const filter = { and_group: [{ category: 'positive_prompt', type: 'prompt_contains', value: 'zebra' }] } as any

  const result = await ComplexFilterService.executeComplexSearch(filter, undefined, { page: 1, limit: 50, includeStats: false })
  assert.deepEqual(result.images.map((image: { composite_hash: string }) => image.composite_hash).sort(), [hash(1), hash(5)])
  assert.equal(result.total, 2)

  const ids = await ComplexFilterService.executeComplexSearchIds(filter)
  assert.deepEqual([...ids.ids].sort(), [hash(1), hash(5)])

  const autoCollect = await ComplexFilterService.buildComplexSearchHashesQuery(filter, undefined, { includeMediaWithoutActiveFile: true })
  const collected = (db.prepare(autoCollect.query).all(...autoCollect.params) as Array<{ composite_hash: string }>).map((row) => row.composite_hash).sort()
  assert.deepEqual(collected, [hash(1), hash(2), hash(3), hash(4), hash(5)])
})

test('complex search: per-leaf FTS prefilter keeps OR/NOT/AND results identical to plain LIKE', async () => {
  const { db } = await boot()
  const folderId = (db.prepare('SELECT id FROM watched_folders ORDER BY id LIMIT 1').get() as { id: number }).id
  const insertMedia = db.prepare(`INSERT INTO media_metadata (composite_hash, prompt, negative_prompt, character_prompt_text, raw_nai_parameters, first_seen_date)
    VALUES (?, ?, ?, ?, ?, '2026-01-03 00:00:00')`)
  const insertFile = db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_status, file_size, mime_type) VALUES (?, ?, ?, 'active', 1, 'image/png')")
  const captions = (text: string) => JSON.stringify({ v4_prompt: { caption: { char_captions: [{ char_caption: text }] } } })
  const rows: Array<[number, string | null, string | null, string | null, string | null]> = [
    [101, 'okapi stripes, savanna', 'blurry', null, null],
    [102, 'lion mane', 'lowres', null, null],
    [103, '1girl', null, 'Okapi Costume', null],
    [104, 'cat', 'blurry', null, captions('tiger okapi')],
    [105, 'Okapi (striped)', null, null, null],
    [106, 'plain grass', 'blurry okapi', null, null],
    [107, 'okapi 50%_off', null, null, null],
  ]
  db.transaction(() => {
    for (const [n, prompt, negative, character, raw] of rows) {
      insertMedia.run(hash(n), prompt, negative, character, raw)
      insertFile.run(hash(n), `D:\\ca\\${n}.png`, folderId)
    }
  })()

  const { ComplexFilterService } = await import('../src/services/complexFilterService')
  const { PromptSearchIndexService } = await import('../src/services/promptSearchIndexService')
  const prompt = (value: string, extra: object = {}) => ({ category: 'positive_prompt', type: 'prompt_contains', value, ...extra })
  const negative = (value: string) => ({ category: 'negative_prompt', type: 'negative_prompt_contains', value })
  const filters: Record<string, any> = {
    orWithNot: { or_group: [prompt('okapi'), prompt('lion')], exclude_group: [negative('blurry')] },
    andMixed: { and_group: [prompt('OKAPI'), negative('blurry')] },
    notOnly: { exclude_group: [prompt('okapi')] },
    normalizedLeaf: { or_group: [prompt('okapi (striped)'), prompt('lion')] },
    caseSensitive: { and_group: [prompt('Okapi', { case_sensitive: true })] },
    literalWildcards: { and_group: [prompt('50%_off')] },
    negativeOr: { or_group: [negative('okapi'), prompt('mane')] },
  }
  const run = async () => Object.fromEntries(await Promise.all(Object.entries(filters).map(async ([name, filter]) => {
    const result = await ComplexFilterService.executeComplexSearch(filter, undefined, { page: 1, limit: 100 })
    const ids = await ComplexFilterService.executeComplexSearchIds(filter)
    return [name, {
      images: result.images.map((image: { composite_hash: string }) => image.composite_hash).filter((h: string) => h >= hash(101)).sort(),
      total: result.total,
      stats: { ...result.stats, execution_time_ms: 0 },
      ids: [...ids.ids].sort(),
    }]
  })))

  const plain = await run()
  const state = PromptSearchIndexService.readState()
  if (state.status !== 'ready') {
    PromptSearchIndexService.indexRowidRange(state.lastRowid, PromptSearchIndexService.readMaxRowid())
    PromptSearchIndexService.markReady()
  }
  assert.equal(PromptSearchIndexService.isReady(), true)
  const prefiltered = await run()
  assert.deepEqual(prefiltered, plain)
  assert.deepEqual(plain.orWithNot.images, [hash(102), hash(103), hash(105), hash(107)])
  assert.deepEqual(plain.andMixed.images, [hash(101), hash(104)])
  assert.deepEqual(plain.normalizedLeaf.images, [hash(102), hash(105)])
  assert.deepEqual(plain.caseSensitive.images, [hash(101), hash(103), hash(104), hash(105), hash(107)], 'SQLite LIKE folds ASCII case')
  assert.deepEqual(plain.literalWildcards.images, [hash(107)])
  assert.deepEqual(plain.negativeOr.images, [hash(102), hash(106)])

  // The index is attached to every eligible leaf, never to a group; a normalized-spelling leaf goes without it.
  const ftsLeaves = (filter: any) => (ComplexFilterService.buildComplexQuery(filter, null).query.match(/media_prompt_fts MATCH/g) ?? []).length
  assert.equal(ftsLeaves(filters.orWithNot), 3)
  assert.equal(ftsLeaves(filters.normalizedLeaf), 1)
  assert.equal(ftsLeaves({ and_group: [prompt('ok')] }), 0, 'shorter than one trigram')
})

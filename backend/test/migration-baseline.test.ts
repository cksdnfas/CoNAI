import './support/testTemp'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
// The baseline resolves the default upload folder from the runtime base; keep it in a scratch folder.
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-test-migrations-'))
process.env.RUNTIME_BASE_PATH = scratchDir
import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import {
  BASELINE_MIGRATION_VERSION,
  MigrationManager,
  SQUASHED_MIGRATION_VERSIONS,
} from '../src/database/migrationManager'

const KEPT_MIGRATIONS = [
  '036_scope_group_name_uniqueness_to_parent',
  '037_add_group_emoticons',
  '038_add_media_pixel_hash',
  '039_drop_civitai_temp_urls',
  '040_restructure_auto_tag_index',
  '041_rebuild_media_metadata_with_id',
  '042_add_media_similarity_index',
  '043_add_request_path_indexes',
  '044_add_media_postprocess_state',
  '045_add_group_resources',
  '046_add_prompt_group_page_indexes',
  '047_track_group_collection_type',
  '048_unify_media_items',
  '049_drop_unused_tables',
  '050_analyze_media_items',
  '051_repair_media_prompt_fts',
]

let dbCounter = 0

test('postprocess migration preserves visible media and resumes unfinished metadata without resetting jobs', async () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`CREATE TABLE media_metadata (composite_hash TEXT PRIMARY KEY, postprocess_status TEXT);
    INSERT INTO media_metadata VALUES ('visible', 'ready'), ('unfinished', 'pending');`)
  const migration = await import('../src/database/migrations/044_add_media_postprocess_state')
  await migration.up(db)
  assert.equal((db.prepare("SELECT metadata_extraction_status AS status FROM media_metadata WHERE composite_hash = 'visible'").get() as { status: string }).status, 'completed')
  assert.equal((db.prepare("SELECT metadata_extraction_status AS status FROM media_metadata WHERE composite_hash = 'unfinished'").get() as { status: string }).status, 'pending')
  db.exec(`INSERT INTO generated_video_optimizations
    (composite_hash, source_path, source_size, source_mtime, crf, audio_bitrate, status, attempts)
    VALUES ('unfinished', '/original.mp4', 128, 1, 23, 128, 'processing', 1)`)
  await migration.up(db)
  assert.equal((db.prepare('SELECT attempts FROM generated_video_optimizations').get() as { attempts: number }).attempts, 1)
  db.exec("DELETE FROM media_metadata WHERE composite_hash = 'unfinished'")
  assert.equal(db.prepare('SELECT 1 FROM generated_video_optimizations').get(), undefined)
  db.close()
})
function openDb(): Database.Database {
  dbCounter += 1
  const db = new Database(path.join(scratchDir, `images-${dbCounter}.db`))
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  return db
}

function appliedVersions(db: Database.Database): string[] {
  return (db.prepare('SELECT version FROM migrations ORDER BY version').all() as Array<{ version: string }>).map((row) => row.version)
}

function schemaSnapshot(db: Database.Database): string {
  return JSON.stringify(db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY type, name').all())
}

function hasTable(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

async function freshDb(): Promise<Database.Database> {
  const db = openDb()
  await new MigrationManager(db).migrate({ requireBaseline: true })
  return db
}

test('a fresh database runs the baseline, records the squashed history and the kept migrations', async () => {
  const db = await freshDb()
  const expected = [BASELINE_MIGRATION_VERSION, ...SQUASHED_MIGRATION_VERSIONS, ...KEPT_MIGRATIONS].sort()
  assert.deepEqual(appliedVersions(db), expected)

  for (const table of ['media_items', 'image_files', 'auto_folder_groups', 'backup_sources', 'media_prompt_fts']) {
    assert.ok(hasTable(db, table), `${table} exists`)
  }
  assert.ok(!hasTable(db, 'civitai_temp_urls'), '039 leaves no civitai_temp_urls behind')
  assert.ok(!hasTable(db, 'model_info'), '049 leaves no unused tables behind')
  const groupColumns = (db.prepare('PRAGMA table_info(groups)').all() as Array<{ name: string }>).map((column) => column.name)
  assert.ok(groupColumns.includes('emoticon_enabled'), '037 ran on top of the baseline')

  const before = schemaSnapshot(db)
  await new MigrationManager(db).migrate()
  assert.equal(schemaSnapshot(db), before, 'a second run changes nothing')
  assert.deepEqual(appliedVersions(db), expected)
  db.close()
})

test('051 keeps prompt FTS in sync across the library boundary, rebuilds and recovers after disable', async (t) => {
  process.env.RUNTIME_DATABASE_DIR = path.join(scratchDir, 'database')
  const { db, migrationManager, closeDatabase } = await import('../src/database/init')
  t.after(closeDatabase)
  await migrationManager.migrate({ requireBaseline: true })
  const { PromptSearchIndexService: index, POSITIVE_TEXT_SQL, NEGATIVE_TEXT_SQL } = await import('../src/services/promptSearchIndexService')
  const hits = (query: string) => db.prepare('SELECT rowid FROM media_prompt_fts WHERE media_prompt_fts MATCH ? ORDER BY rowid').pluck().all(query)
  const checkContent = () => db.exec("INSERT INTO media_prompt_fts(media_prompt_fts, rank) VALUES('integrity-check', 1)")
  const pending = { status: 'pending', lastRowid: 0, indexedRows: 0 }

  db.exec(`
    INSERT INTO media_items (media_id, composite_hash, in_library, prompt, negative_prompt, character_prompt_text, raw_nai_parameters)
    VALUES (2, 'library', 1, 'sunrise', 'fog', 'raven', 'not json'),
           (7, 'outside', 0, 'sunrise', 'blur', NULL, '{"v4_prompt":{"caption":{"char_captions":[{"char_caption":"forest"},{},{"char_caption":"lake"}]}}}');
  `)
  assert.deepEqual(index.readState(), pending)
  assert.deepEqual(hits('sunrise'), [])
  assert.equal(index.readMaxRowid(), 7)
  assert.equal(index.indexRowidRange(0, 2), 1)
  db.exec("UPDATE media_items SET prompt = 'moonlight'")
  assert.deepEqual(hits('sunrise'), [])
  assert.deepEqual(hits('moonlight'), [2], 'only rows through the watermark are synced')
  assert.equal(index.indexRowidRange(2, index.readMaxRowid()), 1)
  index.markReady()
  assert.deepEqual(index.readState(), { status: 'ready', lastRowid: 7, indexedRows: 2 })
  assert.deepEqual(hits('moonlight'), [2, 7])
  const filter = index.buildPrefilter('positive_text', 'moonlight', 'im')
  assert.ok(filter)
  assert.deepEqual(db.prepare(`SELECT media_id FROM media_metadata im WHERE ${filter.sql}`).pluck().all(...filter.params), [2])
  assert.deepEqual(
    db.prepare('SELECT rowid, positive_text, negative_text FROM media_prompt_fts ORDER BY rowid').all(),
    db.prepare(`SELECT media_id AS rowid, ${POSITIVE_TEXT_SQL} AS positive_text, ${NEGATIVE_TEXT_SQL} AS negative_text FROM media_items im ORDER BY media_id`).all(),
  )
  assert.equal(db.prepare('SELECT positive_text FROM media_prompt_fts WHERE rowid = 7').pluck().get(), 'moonlight\n\nforest\n\nlake')
  checkContent()
  db.exec("INSERT INTO media_prompt_fts(media_prompt_fts) VALUES('integrity-check')")
  db.exec("INSERT INTO media_prompt_fts(media_prompt_fts) VALUES('rebuild')")
  assert.deepEqual(hits('positive_text:forest'), [7])
  assert.deepEqual(hits('positive_text:raven'), [2])
  assert.deepEqual(hits('negative_text:blur'), [7])

  db.exec(`
    INSERT INTO media_items (composite_hash, in_library, prompt) VALUES ('third', 0, 'sunset');
    UPDATE media_items SET negative_prompt = 'noise' WHERE media_id = 7;
    DELETE FROM media_items WHERE media_id = 2;
  `)
  assert.deepEqual(hits('sunset'), [8])
  assert.deepEqual(hits('blur'), [])
  assert.deepEqual(hits('noise'), [7])
  assert.deepEqual(hits('raven'), [])
  checkContent()

  index.markDisabled('simulate a failed backfill')
  assert.equal(index.readState().status, 'disabled')
  assert.equal(index.needsBackfill(), false)
  db.exec("UPDATE media_items SET prompt = 'daylight' WHERE media_id = 7")
  assert.deepEqual(hits('moonlight'), [7])
  index.resetForRebuild()
  assert.deepEqual(index.readState(), pending)
  assert.equal(index.needsBackfill(), true)
  assert.deepEqual(hits('moonlight'), [])
  assert.equal(index.indexRowidRange(0, index.readMaxRowid()), 2)
  index.markReady()
  assert.deepEqual(hits('daylight'), [7])
  checkContent()
})

test('a database missing a squashed migration is refused before anything changes', async () => {
  const db = await freshDb()
  db.prepare('DELETE FROM migrations WHERE version = ?').run('034_add_background_media_retry_state')
  // Leave real work pending: if the guard let the run through, 039 would drop this table.
  db.prepare('DELETE FROM migrations WHERE version = ?').run('039_drop_civitai_temp_urls')
  db.exec('CREATE TABLE civitai_temp_urls (id INTEGER PRIMARY KEY)')
  const schemaBefore = schemaSnapshot(db)
  const versionsBefore = appliedVersions(db)

  await assert.rejects(
    () => new MigrationManager(db).migrate(),
    (error: Error) => error.message.includes('034_add_background_media_retry_state') && error.message.includes('너무 오래돼서'),
  )
  assert.equal(schemaSnapshot(db), schemaBefore)
  assert.deepEqual(appliedVersions(db), versionsBefore)
  db.close()
})

test('squashed versions that never touched images.db are filled in instead of refused', async () => {
  const db = await freshDb()
  db.prepare('DELETE FROM migrations WHERE version = ?').run('035_add_generation_queue_idempotency')
  await new MigrationManager(db).migrate()
  assert.ok(appliedVersions(db).includes('035_add_generation_queue_idempotency'))
  db.close()
})

test('the baseline never runs over media tables that have no migration history', async () => {
  const db = openDb()
  db.exec('CREATE TABLE media_metadata (composite_hash TEXT PRIMARY KEY)')
  await assert.rejects(() => new MigrationManager(db).migrate(), /baseline/)
  assert.ok(!hasTable(db, 'migrations'), 'the refused run did not even create the migrations table')
  assert.ok(!hasTable(db, 'image_files'))
  db.close()
})

test('a squashed migration cannot be rolled back on its own', async () => {
  const db = await freshDb()
  const before = schemaSnapshot(db)
  await assert.rejects(() => new MigrationManager(db).rollback('034_add_background_media_retry_state'), /롤백할 수 없습니다/)
  assert.equal(schemaSnapshot(db), before)
  db.close()
})

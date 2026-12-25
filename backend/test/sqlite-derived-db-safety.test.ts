import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { attachSearchDatabase, SEARCH_DB_PATH } from '../src/database/searchDb'
import { attachVectorDatabase, VECTOR_DB_PATH } from '../src/database/vectorDb'
import { closeUserSettingsDb, getUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'
import { maybeTruncateAllWals } from '../src/database/walMaintenance'
import { closeAuthDb, getAuthDb, initializeAuthDb } from '../src/database/authDb'
import { openFileStoreJournal, recoverFileStoreJournal } from '../src/services/fileStoreJournal'
import { fileStoreJournalPath, storedFilePath } from '../src/services/fileStorePaths'

const derived = [
  { file: SEARCH_DB_PATH, schema: 'search_db', table: 'search_documents', attach: attachSearchDatabase },
  { file: VECTOR_DB_PATH, schema: 'vector_db', table: 'vectors', attach: attachVectorDatabase },
]

function removeDatabase(file: string) {
  // This test overwrites and deletes these files, so they must never resolve to a real data root.
  assert.ok(path.resolve(file).startsWith(path.resolve(scratchDir) + path.sep))
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true })
  fs.mkdirSync(path.dirname(file), { recursive: true })
}

function connect() {
  return new Database(':memory:', { timeout: 50 })
}

const attached = (db: Database.Database, schema: string) =>
  (db.pragma('database_list') as Array<{ name: string }>).some(entry => entry.name === schema)

for (const { file, schema, table, attach } of derived) {
  const name = path.basename(file)

  test(`${name}: a file that is not a database is recreated`, () => {
    removeDatabase(file)
    fs.writeFileSync(file, 'not a database '.repeat(1024))
    const db = connect()
    try {
      attach(db)
      assert.equal(db.pragma(`${schema}.integrity_check`, { simple: true }), 'ok')
      assert.equal(db.prepare(`SELECT COUNT(*) FROM ${schema}.${table}`).pluck().get(), 0)
    } finally { db.close() }
  })

  test(`${name}: a locked file is reported, detached and kept`, () => {
    removeDatabase(file)
    const holder = new Database(file)
    const db = connect()
    try {
      holder.exec("CREATE TABLE kept (note TEXT); INSERT INTO kept VALUES ('keep'); BEGIN EXCLUSIVE")
      assert.throws(() => attach(db), { code: 'SQLITE_BUSY' })
      assert.equal(attached(db, schema), false)
      holder.exec('ROLLBACK')
      attach(db)
      assert.equal(db.prepare(`SELECT note FROM ${schema}.kept`).pluck().get(), 'keep')
    } finally { db.close(); holder.close() }
  })

  test(`${name}: a schema error is reported, detached and the file kept`, () => {
    removeDatabase(file)
    const seed = new Database(file)
    seed.exec(`CREATE TABLE ${table} (note TEXT); INSERT INTO ${table} VALUES ('keep')`)
    seed.close()
    const db = connect()
    try {
      assert.throws(() => attach(db), { code: 'SQLITE_ERROR' })
      assert.equal(attached(db, schema), false)
    } finally { db.close() }
    const check = new Database(file, { readonly: true })
    try { assert.equal(check.prepare(`SELECT note FROM ${table}`).pluck().get(), 'keep') } finally { check.close() }
  })
}

test('WAL maintenance skips closed databases and small WALs, and truncates each large WAL on its own', (t) => {
  const previousThreshold = process.env.SQLITE_WAL_TRUNCATE_THRESHOLD_MB
  process.env.SQLITE_WAL_TRUNCATE_THRESHOLD_MB = '1'
  t.after(() => {
    closeUserSettingsDb()
    if (previousThreshold === undefined) delete process.env.SQLITE_WAL_TRUNCATE_THRESHOLD_MB
    else process.env.SQLITE_WAL_TRUNCATE_THRESHOLD_MB = previousThreshold
  })
  const closed = maybeTruncateAllWals('test')
  assert.deepEqual([closed.user.checked, closed.vectors.checked], [false, false])

  for (const { file } of derived) removeDatabase(file)
  initializeUserSettingsDb()
  const db = getUserSettingsDb()
  db.pragma('wal_checkpoint(TRUNCATE)')
  const small = maybeTruncateAllWals('test')
  for (const result of [small.user, small.vectors]) assert.deepEqual([result.checked, result.attempted], [true, false])

  const grow = (schema: string) => db.exec(`CREATE TABLE ${schema}.wal_filler AS SELECT randomblob(2097152) AS data`)
  grow('vector_db')
  const vectorsOnly = maybeTruncateAllWals('test')
  assert.deepEqual([vectorsOnly.user.attempted, vectorsOnly.vectors.attempted, vectorsOnly.vectors.busy], [false, true, false])
  assert.ok(vectorsOnly.vectors.beforeBytes > 1048576)
  assert.equal(vectorsOnly.vectors.afterBytes, 0)

  // The vectors attempt must not use up user.db's own interval.
  grow('main')
  const user = maybeTruncateAllWals('test').user
  assert.deepEqual([user.attempted, user.busy, user.afterBytes], [true, false, 0])

  db.exec('DETACH DATABASE vector_db')
  assert.equal(maybeTruncateAllWals('test').vectors.checked, false)
})

test('file-store journal recovery skips OS metadata files and still refuses anything else', () => {
  const db = connect()
  try {
    openFileStoreJournal(db)
    const dir = fileStoreJournalPath()
    fs.mkdirSync(dir, { recursive: true })
    const metadata = ['.DS_Store', '._.DS_Store', 'Thumbs.db', 'desktop.ini']
    for (const name of metadata) fs.writeFileSync(path.join(dir, name), 'os')
    recoverFileStoreJournal(db)

    // An uncommitted write next to them is still rolled back.
    const store = db.prepare('SELECT store FROM stored_file_write_state WHERE id = 1').pluck().get() as string
    const id = 'a'.repeat(32)
    const marker = (owner: string, transaction: string, index: number) => path.join(dir, `${owner}.${transaction}.${index}.${id}.new`)
    fs.writeFileSync(storedFilePath('', id), 'uncommitted')
    fs.writeFileSync(marker(store, 'b'.repeat(32), 1), '')
    recoverFileStoreJournal(db)
    assert.equal(fs.existsSync(storedFilePath('', id)), false)
    assert.deepEqual(fs.readdirSync(dir).sort(), [...metadata].sort())

    const refuses = (...files: string[]) => {
      for (const file of files) fs.writeFileSync(file, '')
      assert.throws(() => recoverFileStoreJournal(db), /Unrecognized file-store journal/)
      for (const file of files) { assert.ok(fs.existsSync(file)); fs.rmSync(file) }
    }
    refuses(path.join(dir, 'notes.txt'))
    refuses(marker('c'.repeat(32), 'b'.repeat(32), 1))
    refuses(marker(store, 'b'.repeat(32), 1), marker(store, 'd'.repeat(32), 2))
    fs.rmSync(path.join(dir, '.DS_Store'))
    fs.mkdirSync(path.join(dir, '.DS_Store'))
    assert.throws(() => recoverFileStoreJournal(db), /Unrecognized file-store journal/)
  } finally { db.close() }
})

test('closeAuthDb closes the auth database and is safe before init and when repeated', () => {
  closeAuthDb()
  initializeAuthDb()
  const db = getAuthDb()
  assert.equal(db.open, true)
  closeAuthDb()
  assert.equal(db.open, false)
  closeAuthDb()
})

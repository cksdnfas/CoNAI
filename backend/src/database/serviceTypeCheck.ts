import type Database from 'better-sqlite3'
import { SERVICE_TYPES } from '@conai/shared'

const SERVICE_TYPE_CHECK_SQL = `CHECK(service_type IN (${SERVICE_TYPES.map((value) => `'${value}'`).join(', ')}))`

const SERVICE_TYPE_CHECK_PATTERN = /CHECK\s*\(\s*service_type\s+IN\s*\([^)]*\)\s*\)/i

function quoteIdent(name: string) {
  return `"${name.replace(/"/g, '""')}"`
}

/**
 * Widens a table's `service_type` CHECK to the shared SERVICE_TYPES. SQLite cannot alter a CHECK, so the table is rebuilt
 * with SQLite's documented procedure: foreign keys off (outside the transaction), copy into a new table, drop the old
 * one, rename. Renaming the old table first would retarget the children's foreign keys at it, and dropping it with
 * foreign keys on would CASCADE-delete them (generation_queue_idempotency, workflow_input_asset_job_refs).
 */
export function widenServiceTypeCheck(db: Database.Database, table: string): boolean {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql?: string } | undefined
  const sql = row?.sql
  if (!sql || !SERVICE_TYPE_CHECK_PATTERN.test(sql) || SERVICE_TYPES.every((value) => sql.includes(`'${value}'`))) {
    return false
  }
  if (db.inTransaction) throw new Error(`Cannot widen ${table}.service_type inside a transaction`)

  const temp = `${table}__service_type_rebuild`
  const createSql = sql
    .replace(SERVICE_TYPE_CHECK_PATTERN, SERVICE_TYPE_CHECK_SQL)
    .replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?("?)[^\s("]+\2/i, `CREATE TABLE ${quoteIdent(temp)}`)
  const companions = (db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL").all(table) as Array<{ sql: string }>)
    .map((entry) => entry.sql)
  const columns = (db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{ name: string }>)
    .map((column) => quoteIdent(column.name)).join(', ')

  const foreignKeys = db.pragma('foreign_keys', { simple: true }) === 1
  if (foreignKeys) db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec(`DROP TABLE IF EXISTS ${quoteIdent(temp)}`)
      db.exec(createSql)
      db.exec(`INSERT INTO ${quoteIdent(temp)} (${columns}) SELECT ${columns} FROM ${quoteIdent(table)}`)
      db.exec(`DROP TABLE ${quoteIdent(table)}`)
      db.exec(`ALTER TABLE ${quoteIdent(temp)} RENAME TO ${quoteIdent(table)}`)
      for (const companion of companions) db.exec(companion)
      const broken = (db.pragma('foreign_key_check') as Array<{ parent: string }>).filter((entry) => entry.parent === table)
      if (broken.length > 0) throw new Error(`Rebuilding ${table} left ${broken.length} broken foreign keys`)
    })()
  } finally {
    if (foreignKeys) db.pragma('foreign_keys = ON')
  }
  console.log(`  Migrated ${table}: service_type now allows ${SERVICE_TYPES.join(', ')}`)
  return true
}

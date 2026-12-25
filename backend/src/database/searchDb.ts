import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { runtimePaths } from '../config/runtimePaths';
import { configureAttachedSqliteDatabase } from './sqlitePragmas';

/**
 * Derived search text, attached to user.db as `search_db`. Nothing here is original data: it is rebuilt from the
 * sources on demand, kept out of database backups, and a broken file is simply deleted and recreated.
 */
export const SEARCH_DB_PATH = path.join(runtimePaths.databaseDir, 'search.db');

/**
 * One searchable document per (source, source_id): `file` = a file store entry id (later `post`, …). `revision`
 * is whatever the source uses to tell its text changed (files: `size|updated_at`); a mismatch means re-read.
 */
function ensureSearchSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS search_db.search_documents (
      source TEXT NOT NULL,
      source_id TEXT NOT NULL,
      owner_key TEXT,
      revision TEXT NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (source, source_id)
    );
    CREATE INDEX IF NOT EXISTS search_db.idx_search_documents_owner ON search_documents(source, owner_key);
    CREATE TABLE IF NOT EXISTS search_db.document_chunks (
      source TEXT NOT NULL, source_id TEXT NOT NULL, chunk INTEGER NOT NULL, body BLOB NOT NULL,
      PRIMARY KEY (source, source_id, chunk),
      FOREIGN KEY (source, source_id) REFERENCES search_documents(source, source_id) ON DELETE CASCADE
    );
  `);
  const columns = new Set((db.prepare('PRAGMA search_db.table_info(search_documents)').all() as Array<{ name: string }>).map(row => row.name));
  for (const [name, definition] of Object.entries({ extraction_state: "TEXT NOT NULL DEFAULT 'ready'", extraction_note: 'TEXT', sections: "TEXT NOT NULL DEFAULT '[]'", content_hash: "TEXT NOT NULL DEFAULT ''", body_bytes: 'INTEGER NOT NULL DEFAULT 0', retry_count: 'INTEGER NOT NULL DEFAULT 0', retry_after: 'INTEGER', retryable: 'INTEGER NOT NULL DEFAULT 0', last_attempt: 'INTEGER' })) {
    if (!columns.has(name)) db.exec(`ALTER TABLE search_db.search_documents ADD COLUMN ${name} ${definition}`);
  }
}

/** Only a file SQLite itself calls corrupt may be deleted; a lock or an I/O or schema error says nothing about its data. */
export function isSqliteFileCorruption(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /^SQLITE_(CORRUPT|NOTADB)/.test(String((error as { code?: unknown }).code))
    || /database disk image is malformed|file is not a database/i.test(error.message);
}

export function attachSearchDatabase(db: Database.Database): void {
  if ((db.prepare('PRAGMA database_list').all() as Array<{ name: string }>).some((entry) => entry.name === 'search_db')) return;
  const attach = () => {
    db.exec(`ATTACH DATABASE '${SEARCH_DB_PATH.replace(/'/g, "''")}' AS search_db`);
    configureAttachedSqliteDatabase(db, 'search_db', 'search_db/search.db', { cacheSizeMb: 8 });
    ensureSearchSchema(db);
  };
  try {
    attach();
  } catch (error) {
    try { db.exec('DETACH DATABASE search_db'); } catch { /* not attached */ }
    if (!isSqliteFileCorruption(error)) throw error;
    console.warn('⚠️ search.db corrupt, recreating it:', error instanceof Error ? error.message : error);
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${SEARCH_DB_PATH}${suffix}`, { force: true });
    attach();
  }
}

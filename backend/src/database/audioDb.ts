import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { runtimePaths } from '../config/runtimePaths';
import { ensureAudioSchema } from './audioSchema';
import { configureSqliteConnection } from './sqlitePragmas';

export const AUDIO_DB_PATH = path.join(runtimePaths.databaseDir, 'audio.db');

let audioDb: Database.Database | null = null;
let audioQueueReadDb: { db: Database.Database; userDbPath: string } | null = null;
let audioQueueReadDepth = 0;

/** Preserve the UI's Unicode case-insensitive substring semantics while filtering before group aggregates. */
function registerAudioSearchMatch(db: Database.Database): void {
  db.function('audio_search_match', { deterministic: true }, (name, label, description, query) =>
    Number([name, label, description].some(value => String(value ?? '').toLowerCase().includes(String(query)))));
}

/** Open audio.db and ensure its schema. Safe to call again; later calls reuse the open connection. */
export function initializeAudioDb(): Database.Database {
  if (audioDb) return audioDb;
  fs.mkdirSync(path.dirname(AUDIO_DB_PATH), { recursive: true });
  const isNew = !fs.existsSync(AUDIO_DB_PATH);
  const db = new Database(AUDIO_DB_PATH);
  configureSqliteConnection(db, { label: 'audio.db', cacheSizeMb: 16 });
  registerAudioSearchMatch(db);
  ensureAudioSchema(db);
  audioDb = db;
  console.log(isNew ? '✅ New audio database created' : '✅ Connected to audio database');
  return db;
}

/**
 * The open audio.db connection. Opens it on first use, so runtime-job subprocesses and the stdio MCP server, which
 * only initialise the databases they always need, can still reach the audio workspace. Inside
 * `withAudioQueueReadDb` it is the read-only connection that also sees user.db.
 */
export function getAudioDb(): Database.Database {
  if (audioQueueReadDepth > 0 && audioQueueReadDb) return audioQueueReadDb.db;
  return audioDb ?? initializeAudioDb();
}

/**
 * The read-only audio.db connection with user.db attached as `audio_queue`. It is separate because BEGIN IMMEDIATE
 * locks every attached database: on the main connection, each audio write would also take user.db's write lock.
 */
function openAudioQueueReadDb(userDbPath: string): void {
  if (audioQueueReadDb?.userDbPath === userDbPath) return;
  initializeAudioDb();
  closeAudioQueueReadDb();
  const db = new Database(AUDIO_DB_PATH, { readonly: true });
  try {
    db.pragma('busy_timeout = 60000');
    db.pragma('cache_size = -16384');
    registerAudioSearchMatch(db);
    db.prepare('ATTACH DATABASE ? AS audio_queue').run(userDbPath);
    db.pragma('audio_queue.cache_size = -16384');
    // Connection-wide, so it covers the attached user.db too.
    db.pragma('query_only = ON');
  } catch (error) {
    db.close();
    throw error;
  }
  audioQueueReadDb = { db, userDbPath };
}

function closeAudioQueueReadDb(): void {
  audioQueueReadDb?.db.close();
  audioQueueReadDb = null;
}

/** Run a synchronous read during which `getAudioDb()` is that connection. It sees committed data only. */
export function withAudioQueueReadDb<T>(userDbPath: string, read: () => T): T {
  openAudioQueueReadDb(userDbPath);
  audioQueueReadDepth += 1;
  try {
    return read();
  } finally {
    audioQueueReadDepth -= 1;
  }
}

/**
 * Whether there is an audio workspace to maintain. Maintenance passes (backup, orphan sweep, verification, retention)
 * check this first so they never create an empty audio.db, or hold one open, in a process that has none.
 */
export function hasAudioDb(): boolean {
  return audioDb !== null || fs.existsSync(AUDIO_DB_PATH);
}

export function closeAudioDb(): void {
  closeAudioQueueReadDb();
  if (!audioDb) return;
  audioDb.close();
  audioDb = null;
  console.log('Audio database connection closed');
}

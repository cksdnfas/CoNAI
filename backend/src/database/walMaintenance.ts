import fs from 'fs';
import type Database from 'better-sqlite3';
import { db } from './init';
import { USER_DB_PATH } from './userSettingsBootstrap';
import { userSettingsDb } from './userSettingsDb';
import { VECTOR_DB_PATH } from './vectorDb';
import { runtimePaths } from '../config/runtimePaths';

const ONE_MIB = 1024 * 1024;
// `wal_checkpoint(TRUNCATE)` runs synchronously on the single Node event loop, so its cost scales
// with how much WAL has piled up. A 256MiB backlog produced multi-second freezes for every
// connected client; truncating at 32MiB trades that for short, frequent pauses.
const DEFAULT_TRUNCATE_THRESHOLD_BYTES = 32 * ONE_MIB;
const DEFAULT_MIN_INTERVAL_MS = 30_000;

type WalDatabaseName = 'images.db' | 'user.db' | 'vectors.db';

const lastAttemptAtByDb = new Map<WalDatabaseName, number>();

export interface WalMaintenanceResult {
  /** False when the database is not open (or not attached), so nothing was looked at. */
  checked: boolean;
  attempted: boolean;
  busy: boolean;
  beforeBytes: number;
  afterBytes: number;
  reason: string;
}

export type ImagesWalMaintenanceResult = WalMaintenanceResult;

function parsePositiveInteger(value: string | undefined): number | null {
  if (!value) {
    return null;
  }

  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function getTruncateThresholdBytes(): number {
  const thresholdMb = parsePositiveInteger(process.env.SQLITE_WAL_TRUNCATE_THRESHOLD_MB);
  return thresholdMb ? thresholdMb * ONE_MIB : DEFAULT_TRUNCATE_THRESHOLD_BYTES;
}

function getMinIntervalMs(): number {
  return parsePositiveInteger(process.env.SQLITE_WAL_TRUNCATE_MIN_INTERVAL_MS) ?? DEFAULT_MIN_INTERVAL_MS;
}

function getFileSizeBytes(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function skippedResult(reason: string): WalMaintenanceResult {
  return { checked: false, attempted: false, busy: false, beforeBytes: 0, afterBytes: 0, reason };
}

function maybeTruncateWal(
  name: WalDatabaseName,
  databasePath: string,
  connection: Database.Database,
  checkpointPragma: string,
  reason: string,
): WalMaintenanceResult {
  const walPath = `${databasePath}-wal`;
  const beforeBytes = getFileSizeBytes(walPath);
  const thresholdBytes = getTruncateThresholdBytes();

  if (beforeBytes < thresholdBytes) {
    return {
      checked: true,
      attempted: false,
      busy: false,
      beforeBytes,
      afterBytes: beforeBytes,
      reason,
    };
  }

  const now = Date.now();
  const minIntervalMs = getMinIntervalMs();
  if (now - (lastAttemptAtByDb.get(name) ?? 0) < minIntervalMs) {
    return {
      checked: true,
      attempted: false,
      busy: false,
      beforeBytes,
      afterBytes: beforeBytes,
      reason,
    };
  }

  lastAttemptAtByDb.set(name, now);

  try {
    const result = connection.pragma(checkpointPragma) as Array<{
      busy?: number;
      log?: number;
      checkpointed?: number;
    }>;
    const busy = Number(result[0]?.busy ?? 0) !== 0;
    const afterBytes = getFileSizeBytes(walPath);

    console.log(
      `[SQLiteWAL] ${name} checkpoint ${busy ? 'busy' : 'ok'} ` +
        `reason=${reason} before=${Math.round(beforeBytes / ONE_MIB)}MB after=${Math.round(afterBytes / ONE_MIB)}MB`
    );

    return {
      checked: true,
      attempted: true,
      busy,
      beforeBytes,
      afterBytes,
      reason,
    };
  } catch (error) {
    const afterBytes = getFileSizeBytes(walPath);
    console.warn(
      `[SQLiteWAL] ${name} checkpoint failed reason=${reason}:`,
      error instanceof Error ? error.message : error
    );

    return {
      checked: true,
      attempted: true,
      busy: false,
      beforeBytes,
      afterBytes,
      reason,
    };
  }
}

export function maybeTruncateImagesWal(reason: string): ImagesWalMaintenanceResult {
  return maybeTruncateWal('images.db', runtimePaths.databaseFile, db, 'wal_checkpoint(TRUNCATE)', reason);
}

export function maybeTruncateUserWal(reason: string): WalMaintenanceResult {
  if (!userSettingsDb?.open) return skippedResult(reason);
  // `main.` matters: without a schema SQLite checkpoints every attached database (images, search, vectors) too.
  return maybeTruncateWal('user.db', USER_DB_PATH, userSettingsDb, 'main.wal_checkpoint(TRUNCATE)', reason);
}

function maybeTruncateVectorsWal(reason: string): WalMaintenanceResult {
  if (!userSettingsDb?.open) return skippedResult(reason);
  const attached = (userSettingsDb.pragma('database_list') as Array<{ name: string }>).some((entry) => entry.name === 'vector_db');
  if (!attached) return skippedResult(reason);
  return maybeTruncateWal('vectors.db', VECTOR_DB_PATH, userSettingsDb, 'vector_db.wal_checkpoint(TRUNCATE)', reason);
}

export function maybeTruncateAllWals(reason: string): Record<'images' | 'user' | 'vectors', WalMaintenanceResult> {
  return {
    images: maybeTruncateImagesWal(reason),
    user: maybeTruncateUserWal(reason),
    vectors: maybeTruncateVectorsWal(reason),
  };
}

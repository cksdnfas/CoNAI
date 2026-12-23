import { db } from '../database/init';
import { userSettingsDb } from '../database/userSettingsDb';
import type { ImageMetadataRecord } from '../types/image';
import { chunkSqliteValues, sqliteInPlaceholders } from '../utils/sqliteBatch';
import { AutoTagsComposeService } from './autoTagsComposeService';

/**
 * `media_items`: one row per media hash, shared by everything that holds a file of it. `image_files` puts it in the
 * library, `stored_file_entries.composite_hash` (user.db) in the file store or a chat; those say only where the file is.
 * `media_metadata` is the view of the rows with `in_library = 1` (migration 048), so library code keeps using that name
 * to read. The two databases share no foreign key: a hash without a row is registered again (storedFileMedia.ts), and a
 * row nothing holds is removed here.
 */
export type MediaItem = ImageMetadataRecord & { media_id: number; in_library: 0 | 1; pixel_hash: string | null; metadata_extraction_status: string };

export function findMediaItem(compositeHash: string): MediaItem | null {
  return db.prepare('SELECT * FROM media_items WHERE composite_hash = ?').get(compositeHash) as MediaItem | undefined ?? null;
}

/** Whether a stored file (live or in the trash) or a chat attachment is this media. */
function storedFilesHold(compositeHash: string): boolean {
  // Only maintenance scripts run without user.db.
  return Boolean(userSettingsDb?.prepare('SELECT 1 FROM stored_file_entries WHERE composite_hash = ? LIMIT 1').get(compositeHash));
}

/** Saved tags without the parts whose model failed, which would hide a library item; null when none are left. */
export function finishedTags(autoTags: string | null | undefined, withoutArtist = false): string | null {
  const tags = AutoTagsComposeService.parse(autoTags);
  if (withoutArtist) delete tags.kaloscope;
  for (const part of ['tagger', 'kaloscope']) {
    if ((tags[part] as { status?: string } | null | undefined)?.status === 'failed') delete tags[part];
  }
  const finished = JSON.stringify(tags);
  return AutoTagsComposeService.hasTagger(finished) || AutoTagsComposeService.hasKaloscope(finished) ? finished : null;
}

/**
 * Take a row out of the library: deleted, or kept outside it while a stored file is this media. Its library links go
 * either way (foreign keys, or the trigger of migration 048). The thumbnail file belongs to the library.
 */
export function releaseFromLibrary(compositeHash: string): boolean {
  const statement = storedFilesHold(compositeHash)
    ? 'UPDATE media_items SET in_library = 0, thumbnail_path = NULL WHERE composite_hash = ? AND in_library = 1'
    : 'DELETE FROM media_items WHERE composite_hash = ? AND in_library = 1';
  return db.prepare(statement).run(compositeHash).changes > 0;
}

/** Remove rows outside the library that no stored file is any more: among `candidateHashes`, or all of them when left out. */
export function pruneUnheldMediaItems(candidateHashes?: Iterable<string>): number {
  if (!userSettingsDb?.open) return 0;
  const outside = candidateHashes === undefined
    ? db.prepare('SELECT composite_hash FROM media_items WHERE in_library = 0').pluck().all() as string[]
    : chunkSqliteValues([...new Set(candidateHashes)].filter(Boolean)).flatMap((hashes) =>
      db.prepare(`SELECT composite_hash FROM media_items WHERE in_library = 0 AND composite_hash IN (${sqliteInPlaceholders(hashes)})`).pluck().all(...hashes) as string[]);
  const unheld = chunkSqliteValues(outside).flatMap((hashes) => {
    const held = new Set(userSettingsDb.prepare(`SELECT DISTINCT composite_hash FROM stored_file_entries WHERE composite_hash IN (${sqliteInPlaceholders(hashes)})`).pluck().all(...hashes));
    return hashes.filter((hash) => !held.has(hash));
  });
  if (unheld.length === 0) return 0;
  const remove = db.prepare('DELETE FROM media_items WHERE composite_hash = ? AND in_library = 0');
  return db.transaction(() => unheld.reduce((sum, hash) => sum + remove.run(hash).changes, 0))();
}

let pruneTimer: NodeJS.Timeout | undefined;
let pendingPruneHashes = new Set<string>();
let pendingFullPrune = false;
/** Called with the hashes stored files gave up (none given: check every row); one pass serves a burst of them. */
export function schedulePruneUnheldMediaItems(compositeHashes?: Iterable<string>): void {
  if (compositeHashes === undefined) pendingFullPrune = true;
  else for (const hash of compositeHashes) if (hash) pendingPruneHashes.add(hash);
  if (pruneTimer || (!pendingFullPrune && pendingPruneHashes.size === 0)) return;
  pruneTimer = setTimeout(() => {
    const hashes = pendingFullPrune ? undefined : pendingPruneHashes;
    pruneTimer = undefined;
    pendingPruneHashes = new Set();
    pendingFullPrune = false;
    try {
      if (db.open) pruneUnheldMediaItems(hashes);
    } catch (error) {
      console.warn('[MediaItems] Removing unused media information failed:', error instanceof Error ? error.message : error);
    }
  }, 2_000);
  pruneTimer.unref();
}

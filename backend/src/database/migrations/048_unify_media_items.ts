import type { Database } from 'better-sqlite3';

/**
 * One row per media hash for the whole app. `media_metadata` becomes `media_items`: what a picture or video is (prompt,
 * model, size, tags, score), whoever holds a file of it. `image_files` (library) and user.db `stored_file_entries`
 * (file store, chat attachments) only say where their files are.
 *
 * `in_library` marks the rows the gallery owns, and `media_metadata` lives on as a view of exactly those. Every library
 * query keeps reading that name, so one that forgets about the file store cannot show its pictures; writing through the
 * view fails instead of going wrong. Writers name `media_items`.
 *
 * RENAME rewrites the foreign keys, triggers and views that point at the table and moves no rows. Rowids stay, so the
 * prompt index (FTS5, all rows) and media_auto_tags (library rows) keep pointing at the right media.
 */

const TABLE = 'media_items';
/** Finds a row by its pixels for every holder, so it covers all rows. */
const INDEX_OF_ALL_ROWS = 'idx_media_metadata_pixel_hash';

function replaceOnce(sql: string, pattern: RegExp, replacement: string, what: string): string {
  if (!pattern.test(sql)) throw new Error(`048: unexpected definition of ${what}`);
  return sql.replace(pattern, () => replacement);
}

export const up = async (db: Database): Promise<void> => {
  db.exec(`
    ALTER TABLE media_metadata ADD COLUMN in_library INTEGER NOT NULL DEFAULT 1 CHECK(in_library IN (0, 1));
    ALTER TABLE media_metadata RENAME TO ${TABLE};
  `);

  // Partial indexes: library queries (through the view) stay answered from the index alone, and file store rows cost them nothing.
  const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL")
    .all(TABLE) as Array<{ name: string; sql: string }>;
  for (const { name, sql } of indexes) {
    if (name === INDEX_OF_ALL_ROWS) continue;
    const at = sql.search(/\sWHERE\s/i);
    const partial = at < 0
      ? `${sql} WHERE in_library = 1`
      : `${sql.slice(0, at)} WHERE in_library = 1 AND (${sql.slice(at).replace(/^\s+WHERE\s/i, '')})`;
    db.exec(`DROP INDEX "${name}"`);
    db.exec(partial);
  }
  db.exec(`CREATE INDEX idx_media_items_outside_library ON ${TABLE}(composite_hash) WHERE in_library = 0`);

  // The similarity index holds library rows only; joining the library indexes a row, leaving it drops it (below).
  const triggerSql = (name: string) => {
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").pluck().get(name) as string | undefined;
    if (!sql) throw new Error(`048: ${name} is missing`);
    db.exec(`DROP TRIGGER ${name}`);
    return sql;
  };
  const onTable = new RegExp(`ON\\s+"?${TABLE}"?\\s+BEGIN`);
  const onLibraryRow = `ON ${TABLE} WHEN NEW.in_library = 1 BEGIN`;
  db.exec(replaceOnce(triggerSql('trg_media_similarity_index_insert'), onTable, onLibraryRow, 'the similarity insert trigger'));
  db.exec(replaceOnce(
    replaceOnce(triggerSql('trg_media_similarity_index_update'), onTable, onLibraryRow, 'the similarity update trigger'),
    /UPDATE OF\s+/, 'UPDATE OF in_library, ', 'the similarity update columns',
  ));

  db.exec(`
    -- What the foreign keys do when a row is deleted, for a row that only leaves the library.
    CREATE TRIGGER trg_media_items_leave_library AFTER UPDATE OF in_library ON ${TABLE}
    WHEN OLD.in_library = 1 AND NEW.in_library = 0
    BEGIN
      DELETE FROM image_groups WHERE composite_hash = OLD.composite_hash;
      DELETE FROM auto_folder_group_images WHERE composite_hash = OLD.composite_hash;
      DELETE FROM generated_video_optimizations WHERE composite_hash = OLD.composite_hash;
      DELETE FROM media_auto_tags WHERE media_id = OLD.media_id;
      DELETE FROM media_image_features WHERE media_id = OLD.media_id;
      DELETE FROM media_similarity_index WHERE media_id = OLD.media_id;
      UPDATE image_files SET composite_hash = NULL WHERE composite_hash = OLD.composite_hash;
    END;

    CREATE VIEW media_metadata AS SELECT * FROM ${TABLE} WHERE in_library = 1;
  `);
};

export const down = async (_db: Database): Promise<void> => {
  throw new Error('048 cannot be rolled back; restore the backup in database/backups/before-unified-media.');
};

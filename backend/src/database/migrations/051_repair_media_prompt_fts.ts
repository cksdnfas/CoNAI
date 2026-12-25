import type { Database } from 'better-sqlite3';

// Portable migrations cannot import the service. Keep these expressions identical to its exported SQL.
// SQLite 3.53.4 prepares FTS5 rebuild and integrity scans with NO_VTAB, so json_each cannot run in this view.
function positiveTextSql(prefix: string): string {
  return `(
    COALESCE(${prefix}.prompt, '') || char(10) ||
    COALESCE(${prefix}.character_prompt_text, '') || char(10) ||
    CASE WHEN json_valid(${prefix}.raw_nai_parameters) = 1 THEN COALESCE((
      WITH RECURSIVE char_item(i, total) AS (
        SELECT 0, json_array_length(${prefix}.raw_nai_parameters, '$.v4_prompt.caption.char_captions')
        UNION ALL
        SELECT i + 1, total FROM char_item WHERE i + 1 < total
      )
      SELECT group_concat(COALESCE(json_extract(${prefix}.raw_nai_parameters,
        '$.v4_prompt.caption.char_captions[' || i || '].char_caption'), ''), char(10))
      FROM char_item WHERE total > 0
    ), '') ELSE '' END
  )`;
}

function negativeTextSql(prefix: string): string {
  return `COALESCE(${prefix}.negative_prompt, '')`;
}

function syncGateSql(prefix: string): string {
  return `EXISTS (
    SELECT 1 FROM media_prompt_fts_state s
    WHERE s.id = 1 AND (s.status = 'ready' OR (s.status = 'pending' AND ${prefix}.media_id <= s.last_rowid))
  )`;
}

export const up = async (db: Database): Promise<void> => {
  // Since 048 media_metadata exposes only library rows and has no rowid or computed prompt columns.
  db.exec(`
    DROP TRIGGER IF EXISTS trg_media_prompt_fts_insert;
    DROP TRIGGER IF EXISTS trg_media_prompt_fts_delete;
    DROP TRIGGER IF EXISTS trg_media_prompt_fts_update;
    DROP VIEW IF EXISTS media_prompt_fts_source;
    CREATE VIEW media_prompt_fts_source AS
      SELECT im.media_id, ${positiveTextSql('im')} AS positive_text, ${negativeTextSql('im')} AS negative_text
      FROM media_items im;
  `);

  try {
    db.exec(`
      DROP TABLE IF EXISTS media_prompt_fts;
      CREATE VIRTUAL TABLE media_prompt_fts USING fts5(
        positive_text, negative_text,
        content='media_prompt_fts_source', content_rowid='media_id', tokenize='trigram'
      );
    `);
  } catch (error) {
    if (!(error instanceof Error) || !/no such (module: fts5|tokenizer: trigram)/i.test(error.message)) throw error;
    db.exec("UPDATE media_prompt_fts_state SET status = 'disabled', updated_at = CURRENT_TIMESTAMP WHERE id = 1");
    console.warn('051: FTS5 trigram unavailable, keeping LIKE search:', error.message);
    return;
  }

  const insert = `
    INSERT INTO media_prompt_fts(rowid, positive_text, negative_text)
    SELECT NEW.media_id, ${positiveTextSql('NEW')}, ${negativeTextSql('NEW')}
    WHERE ${syncGateSql('NEW')};`;
  const remove = `
    INSERT INTO media_prompt_fts(media_prompt_fts, rowid, positive_text, negative_text)
    SELECT 'delete', OLD.media_id, ${positiveTextSql('OLD')}, ${negativeTextSql('OLD')}
    WHERE ${syncGateSql('OLD')};`;

  // Leave the full scan to the incremental media-prompt-index job.
  db.exec(`
    CREATE TRIGGER trg_media_prompt_fts_insert AFTER INSERT ON media_items
    BEGIN ${insert} END;
    CREATE TRIGGER trg_media_prompt_fts_delete AFTER DELETE ON media_items
    BEGIN ${remove} END;
    CREATE TRIGGER trg_media_prompt_fts_update
    AFTER UPDATE OF media_id, prompt, negative_prompt, character_prompt_text, raw_nai_parameters ON media_items
    BEGIN ${remove} ${insert} END;

    INSERT OR REPLACE INTO media_prompt_fts_state (id, status, last_rowid, indexed_rows)
    VALUES (1, 'pending', 0, 0);
  `);
};

export const down = async (_db: Database): Promise<void> => {
  // Older readers use the same FTS columns and rowids. Keep the working content binding.
};

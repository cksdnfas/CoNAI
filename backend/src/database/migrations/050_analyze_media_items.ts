import type { Database } from 'better-sqlite3';

export const up = async (db: Database): Promise<void> => {
  const prevLimit = db.pragma('analysis_limit', { simple: true });
  try {
    db.pragma('analysis_limit = 1000');

    // 048 renamed the table and rebuilt its library indexes, leaving statistics under the old name.
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    let removed = 0;
    for (const table of ['sqlite_stat1', 'sqlite_stat4']) {
      if (hasTable.get(table)) {
        removed += db.prepare(`DELETE FROM ${table} WHERE tbl = 'media_metadata'`).run().changes;
      }
    }

    // Tiny index estimates can keep SQLite scanning the entire library after ingest.
    const analyzeItems = Boolean(db.prepare('SELECT 1 FROM media_items WHERE in_library = 1 LIMIT 1 OFFSET 4').get());
    const analyzeTags = Boolean(db.prepare('SELECT 1 FROM media_auto_tags LIMIT 1 OFFSET 4').get());
    if (analyzeItems) db.exec('ANALYZE media_items');
    if (analyzeTags) db.exec('ANALYZE media_auto_tags');
    if (removed > 0 && !analyzeItems && !analyzeTags) db.exec('ANALYZE sqlite_master');
  } finally {
    if (db.open && typeof prevLimit === 'number' && Number.isInteger(prevLimit) && prevLimit >= 0) {
      try {
        db.pragma(`analysis_limit = ${prevLimit}`);
      } catch (error) {
        console.warn('050: failed to restore analysis_limit:', error);
      }
    }
  }
};

export const down = async (_db: Database): Promise<void> => {
  // Planner statistics need no rollback.
};

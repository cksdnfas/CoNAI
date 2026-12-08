import type Database from 'better-sqlite3';
import { normalizeLegacyWorkflowFieldRoles } from '@conai/shared';

/**
 * Marked fields saved with the former audio-tab `audio_role` carry the shared `role` instead (prompt → positive,
 * seconds → duration, seed → seed, custom → custom). Idempotent: once no row holds the old key, nothing is read.
 */
export function migrateWorkflowFieldRoles(db: Database.Database): void {
  const rows = db.prepare(`SELECT id, marked_fields FROM workflows WHERE marked_fields LIKE '%"audio_role"%'`).all() as Array<{ id: number; marked_fields: string }>;
  if (rows.length === 0) return;
  const update = db.prepare('UPDATE workflows SET marked_fields = ? WHERE id = ?');
  db.transaction(() => {
    for (const row of rows) {
      let fields: unknown;
      try { fields = JSON.parse(row.marked_fields); } catch { continue; }
      if (!Array.isArray(fields)) continue;
      update.run(JSON.stringify(normalizeLegacyWorkflowFieldRoles(fields)), row.id);
    }
  })();
}

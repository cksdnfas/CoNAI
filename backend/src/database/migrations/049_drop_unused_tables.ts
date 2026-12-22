import type { Database } from 'better-sqlite3';

/**
 * Tables no code reads or fills: the old Civitai lookup (model_info, image_models, civitai_settings) and the images.db
 * copy of graph_execution_node_io. One that holds anything of a person's is left alone.
 */
export const up = async (db: Database): Promise<void> => {
  const holdsData: Array<[table: string, sql: string]> = [
    ['image_models', 'SELECT 1 FROM image_models LIMIT 1'],
    ['model_info', 'SELECT 1 FROM model_info LIMIT 1'],
    // 000 seeds one row of defaults.
    ['civitai_settings', 'SELECT 1 FROM civitai_settings WHERE enabled <> 0 OR total_lookups <> 0 LIMIT 1'],
    ['graph_execution_node_io', 'SELECT 1 FROM graph_execution_node_io LIMIT 1'],
  ];
  for (const [table, sql] of holdsData) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue;
    if (db.prepare(sql).get()) console.warn(`  049: ${table} holds data and stays`);
    else db.exec(`DROP TABLE ${table}`);
  }
};

export const down = async (_db: Database): Promise<void> => {
  // The tables were empty and unused.
};

import type Database from 'better-sqlite3';
import { ensureRecycleBinSchema } from './recycleBinSchema';

const migrations = [
  { version: 1, name: '001_consolidate_lazy_service_schemas', apply: consolidateLazyServiceSchemas },
  { version: 2, name: '002_chat_message_media_and_alternatives', apply: normalizeChatMessages },
  { version: 3, name: '003_chat_engine_sessions', apply: normalizeChatEngineSessions },
].sort((a, b) => a.version - b.version);

export function runUserSettingsMigrations(db: Database.Database): void {
  // Triggers persist across restarts, SQLite functions are local to the connection.
  db.function('chat_message_media_hashes', { deterministic: true }, content => {
    const hashes = new Set<string>();
    for (const match of String(content).matchAll(/media:([a-f0-9]{48}|[a-f0-9]{32})\./g)) hashes.add(match[1]);
    return JSON.stringify([...hashes]);
  });
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS user_db_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
    const applied = db.prepare('SELECT 1 FROM user_db_migrations WHERE version = ?');
    const record = db.prepare('INSERT INTO user_db_migrations (version, name) VALUES (?, ?)');
    for (const { version, name, apply } of migrations) {
      if (applied.get(version)) continue;
      apply(db);
      record.run(version, name);
    }

    // The background pass may finish on a later boot, after all versions have been applied.
    dropEmptyLegacyMedia(db);
  }).immediate();
}

function normalizeChatEngineSessions(db: Database.Database): void {
  for (const table of ['codex_chat_threads', 'chat_group_members']) {
    db.exec(`
      ALTER TABLE ${table} ADD COLUMN session_runtime TEXT CHECK(session_runtime IN ('claude', 'pi'));
      ALTER TABLE ${table} ADD COLUMN session_id TEXT;
      ALTER TABLE ${table} ADD COLUMN session_system_hash TEXT;

      WITH legacy AS (
        SELECT rowid AS source_id, substr(codex_thread_id, 1, instr(codex_thread_id, ':') - 1) AS runtime,
          substr(codex_thread_id, instr(codex_thread_id, ':') + 1) AS payload
        FROM ${table} WHERE codex_thread_id GLOB 'claude:?*:?*' OR codex_thread_id GLOB 'pi:?*:?*'
      )
      UPDATE ${table} SET session_runtime = legacy.runtime,
        session_id = substr(payload, 1, instr(payload, ':') - 1),
        session_system_hash = substr(payload, instr(payload, ':') + 1),
        codex_thread_id = NULL
      FROM legacy WHERE ${table}.rowid = legacy.source_id;
    `);
  }
}

function normalizeChatMessages(db: Database.Database): void {
  const indexContent = `INSERT INTO chat_message_media_refs (message_id, composite_hash)
    SELECT NEW.id, value FROM json_each(chat_message_media_hashes(NEW.content))`;
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_message_media_refs (
      message_id INTEGER NOT NULL,
      composite_hash TEXT NOT NULL,
      PRIMARY KEY (composite_hash, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_message_media_refs_message ON chat_message_media_refs(message_id);
    CREATE TABLE IF NOT EXISTS chat_message_alternatives (
      message_id INTEGER NOT NULL,
      alt_index INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (message_id, alt_index)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_message_alternatives_reply
      ON chat_message_alternatives(message_id, json_extract(payload, '$.routing.replyId')) WHERE json_valid(payload);
    CREATE TRIGGER IF NOT EXISTS chat_message_media_insert AFTER INSERT ON codex_chat_messages
    WHEN instr(NEW.content, 'media:') > 0 BEGIN
      ${indexContent};
    END;
    CREATE TRIGGER IF NOT EXISTS chat_message_media_update AFTER UPDATE OF content ON codex_chat_messages
    WHEN OLD.content IS NOT NEW.content AND (instr(OLD.content, 'media:') > 0 OR instr(NEW.content, 'media:') > 0) BEGIN
      DELETE FROM chat_message_media_refs WHERE message_id = OLD.id;
      ${indexContent};
    END;
    CREATE TRIGGER IF NOT EXISTS chat_message_cleanup AFTER DELETE ON codex_chat_messages BEGIN
      DELETE FROM chat_message_media_refs WHERE message_id = OLD.id;
      DELETE FROM chat_message_alternatives WHERE message_id = OLD.id;
    END;
    INSERT INTO chat_message_media_refs (message_id, composite_hash)
      SELECT m.id, h.value FROM codex_chat_messages m CROSS JOIN json_each(chat_message_media_hashes(m.content)) h
      WHERE instr(m.content, 'media:') > 0;
  `);

  const page = db.prepare(`SELECT id, alternatives FROM codex_chat_messages
    WHERE id > ? AND alternatives IS NOT NULL AND alternatives != '' AND alternatives != '[]' ORDER BY id LIMIT 32`);
  const insert = db.prepare('INSERT INTO chat_message_alternatives (message_id, alt_index, payload) VALUES (?, ?, ?)');
  const clear = db.prepare('UPDATE codex_chat_messages SET alternatives = NULL WHERE id = ?');
  let lastId = 0;
  for (;;) {
    const rows = page.all(lastId) as Array<{ id: number; alternatives: string }>;
    if (!rows.length) break;
    for (const { id, alternatives } of rows) {
      lastId = id;
      let parsed: unknown;
      try { parsed = JSON.parse(alternatives); } catch { continue; } // Preserve unreadable legacy data.
      if (!Array.isArray(parsed)) continue;
      parsed.forEach((entry, index) => insert.run(id, index, JSON.stringify(entry)));
      clear.run(id);
    }
  }
}

function dropEmptyLegacyMedia(db: Database.Database): void {
  // ensureFileStoreSchema creates the metadata table and reset trigger whenever the score column exists.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('stored_file_entries') WHERE name = 'rating_score'").get()) return;
  const hasLibraryHash = db.prepare("SELECT 1 FROM pragma_table_info('stored_file_media_meta') WHERE name = 'library_hash'").get();
  if (db.prepare(`SELECT 1 FROM stored_file_media_meta
    WHERE auto_tags IS NOT NULL ${hasLibraryHash ? 'OR library_hash IS NOT NULL' : ''} LIMIT 1`).get()) return;
  if (db.prepare('SELECT 1 FROM stored_file_entries WHERE rating_score IS NOT NULL LIMIT 1').get()) return;
  db.exec(`
    DROP TRIGGER IF EXISTS stored_file_media_meta_reset;
    DROP TABLE stored_file_media_meta;
    ALTER TABLE stored_file_entries DROP COLUMN rating_score;
  `);
}

function consolidateLazyServiceSchemas(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id INTEGER NOT NULL,
      goal TEXT NOT NULL,
      steps TEXT NOT NULL,
      status TEXT NOT NULL,
      wait TEXT,
      wait_ids TEXT,
      reason TEXT,
      budget TEXT NOT NULL,
      used TEXT NOT NULL,
      progress TEXT,
      stalled INTEGER NOT NULL DEFAULT 0,
      active_since TEXT,
      waiting_since TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_chat_tasks_thread ON chat_tasks (thread_id, id);
    CREATE INDEX IF NOT EXISTS idx_chat_tasks_live ON chat_tasks (thread_id, id) WHERE status IN ('awaiting_plan', 'running', 'waiting', 'paused');
    CREATE INDEX IF NOT EXISTS idx_chat_tasks_wait ON chat_tasks (wait) WHERE status = 'waiting';
    CREATE INDEX IF NOT EXISTS idx_chat_tasks_attention ON chat_tasks (id)
      WHERE status IN ('awaiting_plan', 'failed') OR (status = 'waiting' AND wait = 'approval');

    CREATE TABLE IF NOT EXISTS chat_routines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      account_id INTEGER,
      target TEXT NOT NULL,
      profile_id INTEGER,
      thread_id INTEGER,
      message TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      run_at TEXT,
      interval_minutes INTEGER,
      daily_time TEXT,
      timezone TEXT NOT NULL,
      chain_limit INTEGER,
      max_run_count INTEGER,
      run_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      stop_reason TEXT,
      next_run_at TEXT,
      last_run_at TEXT,
      last_result TEXT,
      last_error TEXT,
      fail_streak INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_chat_routines_due ON chat_routines (status, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_chat_routines_thread ON chat_routines (thread_id);
    CREATE INDEX IF NOT EXISTS idx_chat_routines_failed ON chat_routines (id)
      WHERE status = 'error_stopped' OR last_result = 'failed';

    CREATE TABLE IF NOT EXISTS chat_automation_rooms (
      account_key TEXT NOT NULL,
      room_key TEXT NOT NULL,
      thread_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (account_key, room_key)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_automation_rooms_thread ON chat_automation_rooms(thread_id);

    CREATE TABLE IF NOT EXISTS chat_agent_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL,
      caller_thread_id INTEGER NOT NULL, caller_profile_id INTEGER NOT NULL,
      agent_profile_id INTEGER NOT NULL, agent_thread_id INTEGER, agent_after_message_id INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL, caller_name TEXT NOT NULL, instruction TEXT NOT NULL,
      on_done TEXT NOT NULL CHECK(on_done IN ('notify','react')),
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled')),
      error TEXT, result_message_id INTEGER, finished_at TEXT, expires_at TEXT,
      created_at TEXT NOT NULL, reaction_state TEXT NOT NULL DEFAULT 'pending',
      reaction_attempts INTEGER NOT NULL DEFAULT 0, log_file_id TEXT, publish_failed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS chat_agent_calls_caller ON chat_agent_calls(caller_thread_id, status);
    CREATE INDEX IF NOT EXISTS chat_agent_calls_expiry ON chat_agent_calls(expires_at);
    CREATE INDEX IF NOT EXISTS chat_agent_calls_state ON chat_agent_calls(status, reaction_state);

    CREATE TABLE IF NOT EXISTS chat_file_changes (
      thread_id INTEGER NOT NULL,
      reply_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      owner_key TEXT NOT NULL,
      name TEXT NOT NULL,
      created INTEGER NOT NULL DEFAULT 0,
      undone_at TEXT,
      changed_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (thread_id, reply_id, file_id)
    );

    -- Keep block history independent of context_revision so a judge fence does not invalidate the summary.
    CREATE TABLE IF NOT EXISTS chat_block_history_revisions (
      thread_id INTEGER PRIMARY KEY REFERENCES codex_chat_threads(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL DEFAULT 0
    );
    CREATE TRIGGER IF NOT EXISTS chat_block_history_update
    AFTER UPDATE OF content, role, speaker_profile_id ON codex_chat_messages
    WHEN (OLD.role = 'assistant' OR NEW.role = 'assistant')
      AND (OLD.content IS NOT NEW.content OR OLD.role IS NOT NEW.role OR OLD.speaker_profile_id IS NOT NEW.speaker_profile_id)
    BEGIN
      INSERT INTO chat_block_history_revisions(thread_id, revision) VALUES (NEW.thread_id, 1)
      ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_block_history_delete
    AFTER DELETE ON codex_chat_messages
    WHEN OLD.role = 'assistant' AND EXISTS (SELECT 1 FROM codex_chat_threads WHERE id = OLD.thread_id)
    BEGIN
      INSERT INTO chat_block_history_revisions(thread_id, revision) VALUES (OLD.thread_id, 1)
      ON CONFLICT(thread_id) DO UPDATE SET revision = revision + 1;
    END;

    CREATE TABLE IF NOT EXISTS automation_state (
      key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest TEXT NOT NULL, digest TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0, installed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS plugin_instances (
      id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL,
      page_id TEXT NOT NULL, session_key TEXT NOT NULL, owner_key TEXT NOT NULL, files TEXT NOT NULL,
      expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS plugin_instances_expiry ON plugin_instances(expires_at);
    CREATE INDEX IF NOT EXISTS plugin_instances_session ON plugin_instances(session_key, expires_at);
    CREATE TABLE IF NOT EXISTS plugin_proposals (
      id TEXT PRIMARY KEY, instance_id TEXT NOT NULL, file_id TEXT NOT NULL, body TEXT NOT NULL,
      approval_hash TEXT, result TEXT, expires_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS plugin_proposals_instance ON plugin_proposals(instance_id);
    CREATE TABLE IF NOT EXISTS plugin_app_requests (
      id TEXT PRIMARY KEY, owner_key TEXT NOT NULL, request_key TEXT NOT NULL, fingerprint TEXT NOT NULL,
      plugin_id TEXT NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL, context TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', job_id TEXT, expires_at INTEGER NOT NULL,
      UNIQUE(owner_key,request_key));
    CREATE INDEX IF NOT EXISTS plugin_app_requests_owner ON plugin_app_requests(owner_key,expires_at);
    CREATE INDEX IF NOT EXISTS plugin_app_requests_status ON plugin_app_requests(status);
    CREATE TABLE IF NOT EXISTS plugin_llm_requests (
      plugin_id TEXT NOT NULL, owner_key TEXT NOT NULL, request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, digest TEXT NOT NULL, profile_id INTEGER NOT NULL,
      job_id TEXT NOT NULL UNIQUE, expires_at INTEGER NOT NULL,
      PRIMARY KEY(plugin_id, owner_key, request_key));
    CREATE INDEX IF NOT EXISTS plugin_llm_requests_expiry ON plugin_llm_requests(expires_at);
    CREATE TABLE IF NOT EXISTS plugin_task_requests (
      plugin_id TEXT NOT NULL, owner_key TEXT NOT NULL, request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, digest TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE,
      expires_at INTEGER NOT NULL, PRIMARY KEY(plugin_id, owner_key, request_key));
    CREATE INDEX IF NOT EXISTS plugin_task_requests_expiry ON plugin_task_requests(expires_at);
    CREATE TABLE IF NOT EXISTS plugin_storage (
      plugin_id TEXT NOT NULL, owner_key TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, revision TEXT NOT NULL,
      PRIMARY KEY(plugin_id,owner_key,key));
    CREATE TABLE IF NOT EXISTS plugin_sources (
      plugin_id TEXT PRIMARY KEY, url TEXT NOT NULL, provider TEXT NOT NULL, ref TEXT NOT NULL, path TEXT NOT NULL,
      commit_sha TEXT NOT NULL, digest TEXT NOT NULL, latest_commit TEXT, checked_at TEXT, check_error TEXT);
    -- Pages an administrator shared with every signed-in account; kept across updates, void while the page is gone.
    CREATE TABLE IF NOT EXISTS plugin_public_pages (
      plugin_id TEXT NOT NULL, page_id TEXT NOT NULL, PRIMARY KEY(plugin_id, page_id));

    CREATE TABLE IF NOT EXISTS plugin_drafts (
      id TEXT PRIMARY KEY, plugin_id TEXT NOT NULL, name TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      base_digest TEXT, created_input TEXT NOT NULL, last_request TEXT, last_input TEXT,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE IF NOT EXISTS plugin_draft_files (
      draft_id TEXT NOT NULL REFERENCES plugin_drafts(id) ON DELETE CASCADE, name TEXT NOT NULL COLLATE NOCASE,
      bytes BLOB NOT NULL, PRIMARY KEY(draft_id,name));

    CREATE TABLE IF NOT EXISTS workflow_input_asset_job_refs (
      job_id INTEGER NOT NULL REFERENCES generation_queue_jobs(id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL,
      PRIMARY KEY (job_id, asset_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_input_asset_job_refs_asset
      ON workflow_input_asset_job_refs(asset_id);
  `);

  // Older installations may have created only some of these tables and columns.
  function addMissingColumns(table: string, columns: Record<string, string>) {
    const existing = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table));
    for (const [name, definition] of Object.entries(columns)) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
  }
  addMissingColumns('chat_tasks', { active_since: 'TEXT', wait_ids: 'TEXT', waiting_since: 'TEXT' });
  addMissingColumns('chat_agent_calls', {
    publish_failed: 'INTEGER NOT NULL DEFAULT 0',
    private_attachments: 'INTEGER NOT NULL DEFAULT 0',
  });
  addMissingColumns('plugin_instances', { workspace: 'TEXT' });
  addMissingColumns('plugin_public_pages', { scope: 'TEXT' });
  addMissingColumns('plugin_llm_requests', { delivery: 'TEXT' });
  addMissingColumns('plugins', {
    enabled_by: 'INTEGER',
    bundled: 'INTEGER NOT NULL DEFAULT 0',
    updated_at: 'TEXT',
    previous_version: 'TEXT',
  });
  ensureRecycleBinSchema(db);
}

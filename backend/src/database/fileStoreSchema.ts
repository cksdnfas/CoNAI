import type Database from 'better-sqlite3';

type AudioSearchTags = { title: string | null; artist: string | null; album: string | null; albumArtist: string | null; genre: string | null };

/** What a track's tags add to audio library search (fileStoreAudio listAudioTracks): NFC, lower case, like name_key. */
export const buildAudioSearchText = (meta: AudioSearchTags) =>
  [meta.title, meta.artist, meta.album, meta.albumArtist, meta.genre].filter(Boolean).join(' ').normalize('NFC').toLowerCase();

/** Additive and idempotent for both packaged and SQL-migration startup paths. */
export function ensureFileStoreSchema(db: Database.Database): void {
  db.transaction(() => {
  const hadPrivateContexts = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_private_attachment_contexts'").get());
  db.exec(`
    CREATE TABLE IF NOT EXISTS stored_file_entries (
      id TEXT PRIMARY KEY,
      owner_key TEXT NOT NULL,
      parent_id TEXT REFERENCES stored_file_entries(id) ON DELETE RESTRICT,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('file', 'folder')),
      mime_type TEXT,
      size INTEGER NOT NULL DEFAULT 0 CHECK(size >= 0),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      deleted_at TEXT
    );
    CREATE TABLE IF NOT EXISTS chat_file_attachments (
      message_id INTEGER NOT NULL REFERENCES codex_chat_messages(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL REFERENCES stored_file_entries(id) ON DELETE RESTRICT,
      PRIMARY KEY(message_id, file_id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_file_attachments_file ON chat_file_attachments(file_id);
    CREATE TABLE IF NOT EXISTS chat_private_attachment_contexts (
      thread_id INTEGER PRIMARY KEY REFERENCES codex_chat_threads(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS stored_file_revisions (
      id TEXT PRIMARY KEY, file_id TEXT NOT NULL, owner_key TEXT NOT NULL, size INTEGER NOT NULL,
      written_at TEXT NOT NULL, written_by TEXT, replaced_at TEXT NOT NULL DEFAULT (datetime('now')), replaced_by TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_stored_file_revisions_file ON stored_file_revisions(file_id, replaced_at DESC);
    CREATE TABLE IF NOT EXISTS stored_file_writers (file_id TEXT PRIMARY KEY, written_by TEXT);
  `);
  if (!(db.prepare('PRAGMA table_info(stored_file_entries)').all() as Array<{ name: string }>).some(column => column.name === 'chat_owner_key')) {
    db.exec('ALTER TABLE stored_file_entries ADD COLUMN chat_owner_key TEXT');
  }
  const sharedIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_stored_files_shared_name'").get() as { sql: string } | undefined;
  if (sharedIndex && !sharedIndex.sql.includes('chat_owner_key')) db.exec('DROP INDEX idx_stored_files_shared_name');
  // owner_key is historical provenance only. Resolve old per-account root collisions once,
  // preserving IDs, descendants, attachments and existing file references.
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_stored_files_shared_name'").get()) {
    db.transaction(() => {
      const collisions = db.prepare(`SELECT id,name,parent_id FROM (
        SELECT id,name,parent_id,ROW_NUMBER() OVER (PARTITION BY COALESCE(parent_id,''),name_key ORDER BY owner_key,id) AS n
        FROM stored_file_entries WHERE deleted_at IS NULL AND chat_owner_key IS NULL) WHERE n>1`).all() as Array<{id:string;name:string;parent_id:string|null}>;
      const exists = db.prepare('SELECT 1 FROM stored_file_entries WHERE parent_id IS ? AND name_key=? AND deleted_at IS NULL AND chat_owner_key IS NULL');
      const rename = db.prepare('UPDATE stored_file_entries SET name=?,name_key=? WHERE id=?');
      for (const row of collisions) {
        const dot = row.name.lastIndexOf('.');
        const extension = dot > 0 && Buffer.byteLength(row.name.slice(dot)) < 64 ? row.name.slice(dot) : '';
        let stem = extension ? row.name.slice(0,dot) : row.name;
        let suffix = ` (이전 ${row.id.slice(0,8)})`;
        let attempt = 0;
        while (Buffer.byteLength(stem+suffix+extension)>240) stem = Array.from(stem).slice(0,-1).join('');
        let name = stem+suffix+extension;
        while (exists.get(row.parent_id,name.toLowerCase())) {
          suffix = ` (이전 ${row.id.slice(0,8)}-${++attempt})`;
          while (Buffer.byteLength(stem+suffix+extension)>240) stem = Array.from(stem).slice(0,-1).join('');
          name = stem+suffix+extension;
        }
        rename.run(name,name.toLowerCase(),row.id);
      }
      db.exec(`DROP INDEX IF EXISTS idx_stored_files_name;
        DROP INDEX IF EXISTS idx_stored_files_parent;
        CREATE UNIQUE INDEX idx_stored_files_shared_name ON stored_file_entries(COALESCE(parent_id,''),name_key) WHERE deleted_at IS NULL AND chat_owner_key IS NULL;
        CREATE INDEX IF NOT EXISTS idx_stored_files_shared_parent ON stored_file_entries(parent_id,deleted_at);`);
    }).immediate();
  }
  const entryColumns = new Set((db.prepare('PRAGMA table_info(stored_file_entries)').all() as Array<{ name: string }>).map((column) => column.name));
  // Which media an image or video file is: its media_items row in images.db (storedFileMedia.ts). Null until registered,
  // and again when its bytes change.
  if (!entryColumns.has('composite_hash')) db.exec('ALTER TABLE stored_file_entries ADD COLUMN composite_hash TEXT');
  // Scores and tags from before files shared media_items; storedFileMedia.ts merges them into it, then drops both.
  if (entryColumns.has('rating_score')) {
    db.exec(`CREATE TABLE IF NOT EXISTS stored_file_media_meta (
      file_id TEXT PRIMARY KEY REFERENCES stored_file_entries(id) ON DELETE CASCADE,
      auto_tags TEXT, library_hash TEXT
    );
    -- Linking a file merges what it kept for itself; new bytes make it wrong. Either way it is over.
    CREATE TRIGGER IF NOT EXISTS stored_file_media_meta_reset AFTER UPDATE OF composite_hash ON stored_file_entries BEGIN
      DELETE FROM stored_file_media_meta WHERE file_id = NEW.id;
      UPDATE stored_file_entries SET rating_score = NULL WHERE id = NEW.id;
    END`);
  }
  // File-store trash: trashed trees keep deleted_at set and share trash_root_id (equals id on the top-level item).
  if (!entryColumns.has('trash_root_id')) db.exec('ALTER TABLE stored_file_entries ADD COLUMN trash_root_id TEXT');
  if (!entryColumns.has('trash_original_parent_id')) db.exec('ALTER TABLE stored_file_entries ADD COLUMN trash_original_parent_id TEXT');
  if (!entryColumns.has('trash_original_path')) db.exec('ALTER TABLE stored_file_entries ADD COLUMN trash_original_path TEXT');
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_stored_files_trash_roots
      ON stored_file_entries(deleted_at DESC, id DESC)
      WHERE trash_root_id = id AND deleted_at IS NOT NULL AND chat_owner_key IS NULL;
    CREATE INDEX IF NOT EXISTS idx_stored_files_trash_members
      ON stored_file_entries(trash_root_id)
      WHERE trash_root_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_stored_files_media ON stored_file_entries(composite_hash) WHERE composite_hash IS NOT NULL;
  `);
  if (!hadPrivateContexts) {
    db.exec(`INSERT OR IGNORE INTO chat_private_attachment_contexts (thread_id)
      SELECT m.thread_id FROM chat_file_attachments a
      JOIN stored_file_entries e ON e.id = a.file_id AND e.chat_owner_key IS NOT NULL
      JOIN codex_chat_messages m ON m.id = a.message_id;
      INSERT OR IGNORE INTO chat_private_attachment_contexts (thread_id)
      SELECT m.thread_id FROM codex_chat_messages m
      WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(m.tool_calls) THEN m.tool_calls ELSE '[]' END) c
        WHERE json_extract(c.value, '$.tool') = 'read_chat_attachment')
        OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(m.alternatives) THEN m.alternatives ELSE '[]' END) v,
          json_each(v.value, '$.tool_calls') c WHERE json_extract(c.value, '$.tool') = 'read_chat_attachment');`);
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_stored_files_chat_owner ON stored_file_entries(chat_owner_key, created_at)
      WHERE chat_owner_key IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS chat_attachment_private_context AFTER INSERT ON chat_file_attachments
      WHEN EXISTS (SELECT 1 FROM stored_file_entries WHERE id = NEW.file_id AND chat_owner_key IS NOT NULL)
      BEGIN
        INSERT OR IGNORE INTO chat_private_attachment_contexts (thread_id)
          SELECT thread_id FROM codex_chat_messages WHERE id = NEW.message_id;
      END;
    CREATE TRIGGER IF NOT EXISTS chat_attachment_owner BEFORE INSERT ON chat_file_attachments
      WHEN EXISTS (SELECT 1 FROM stored_file_entries WHERE id = NEW.file_id AND chat_owner_key IS NOT NULL)
      BEGIN
        SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM stored_file_entries e
          JOIN codex_chat_messages m ON m.id = NEW.message_id
          JOIN codex_chat_threads t ON t.id = m.thread_id
          WHERE e.id = NEW.file_id AND e.deleted_at IS NULL
            AND e.chat_owner_key = 'chat-attachment:' || CASE WHEN t.account_id IS NULL THEN 'bootstrap' ELSE 'account:' || t.account_id END
        ) THEN RAISE(ABORT, 'Private attachment owner mismatch') END;
      END;
    CREATE TABLE IF NOT EXISTS stored_file_audio_meta (
      file_id TEXT PRIMARY KEY REFERENCES stored_file_entries(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('ready', 'error')),
      duration REAL, codec TEXT, sample_rate INTEGER, channels INTEGER, bitrate INTEGER,
      title TEXT, artist TEXT, album TEXT, album_artist TEXT, genre TEXT, track_number INTEGER, year INTEGER,
      has_cover INTEGER NOT NULL DEFAULT 0 CHECK(has_cover IN (0, 1)),
      error TEXT, probed_at TEXT NOT NULL
    );
    -- No FK: a later table rebuild must not cascade away the pins; reads join live shared folders.
    CREATE TABLE IF NOT EXISTS stored_audio_mounts (
      folder_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_stored_files_shared_folders ON stored_file_entries(parent_id)
      WHERE kind = 'folder' AND deleted_at IS NULL AND chat_owner_key IS NULL;
    CREATE TRIGGER IF NOT EXISTS chat_attachment_release AFTER DELETE ON chat_file_attachments BEGIN
      UPDATE stored_file_entries SET deleted_at = CURRENT_TIMESTAMP
        WHERE id = OLD.file_id AND chat_owner_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM chat_file_attachments WHERE file_id = OLD.file_id);
    END;
  `);
  if (!(db.prepare('PRAGMA table_info(stored_file_audio_meta)').all() as Array<{ name: string }>).some(column => column.name === 'search_text')) {
    db.exec("ALTER TABLE stored_file_audio_meta ADD COLUMN search_text TEXT NOT NULL DEFAULT ''");
    // Rows probed before the column existed; JS lower-casing (SQLite lower() is ASCII only) matches what indexing writes.
    const rows = db.prepare(`SELECT file_id, title, artist, album, album_artist AS albumArtist, genre FROM stored_file_audio_meta
      WHERE status = 'ready' AND search_text = '' AND COALESCE(title, artist, album, album_artist, genre) IS NOT NULL`).all() as Array<AudioSearchTags & { file_id: string }>;
    const update = db.prepare('UPDATE stored_file_audio_meta SET search_text = ? WHERE file_id = ?');
    for (const row of rows) update.run(buildAudioSearchText(row), row.file_id);
  }
  }).immediate();
}

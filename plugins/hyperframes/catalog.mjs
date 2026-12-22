import { createHash } from 'node:crypto'
import { t } from './lang.mjs'

// A bounded discovery index only. Project documents remain in the native shared file store.
export function projectCatalog(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS projects (
    file_id TEXT PRIMARY KEY, title TEXT NOT NULL, stage TEXT NOT NULL,
    revision TEXT NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS projects_updated ON projects(updated_at DESC, file_id);
  CREATE INDEX IF NOT EXISTS projects_stage ON projects(stage, updated_at DESC, file_id);
  CREATE TABLE IF NOT EXISTS outputs (
    job_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, account_key TEXT NOT NULL,
    revision TEXT NOT NULL, preview INTEGER NOT NULL, status TEXT NOT NULL,
    hash TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS outputs_project ON outputs(file_id, account_key, created_at DESC);`)
  // 1.2.0: the first visual source, shown as the project's thumbnail in the list.
  // 1.6.0: the request that created a project (a retry returns it instead of saving twice), since when its file is
  // missing, and why an output failed.
  const addColumn = (table, column, type = 'TEXT') => { if (!db.prepare(`PRAGMA table_info(${table})`).all().some(item => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`) }
  addColumn('projects', 'cover'); addColumn('projects', 'request_id'); addColumn('projects', 'missing_at', 'INTEGER'); addColumn('outputs', 'error')
  return {
    /** A deleted file may come back from the trash: its project only leaves the list and keeps its outputs. */
    missing(fileId, gone = true) { db.prepare('UPDATE projects SET missing_at=? WHERE file_id=?').run(gone ? Date.now() : null, fileId) },
    /** The hidden projects that were looked for longest ago. */
    hidden() { return db.prepare('SELECT file_id AS fileId FROM projects WHERE missing_at IS NOT NULL ORDER BY missing_at LIMIT 20').all().map(item => item.fileId) },
    /** Only the same account sending the same document under the same id again is a retry. */
    requestKey: (account, requestId, document) => createHash('sha256').update(JSON.stringify([accountKey(account), requestId, document])).digest('hex'),
    created(fileId, requestKey) { db.prepare('UPDATE projects SET request_id=? WHERE file_id=?').run(requestKey, fileId) },
    createdBy(requestKey) { return db.prepare('SELECT file_id AS fileId FROM projects WHERE request_id=? AND missing_at IS NULL').get(requestKey)?.fileId ?? null },
    remember({ fileId, revision, project }, updatedAt = Date.now()) {
      db.prepare(`INSERT INTO projects(file_id,title,stage,revision,updated_at,cover) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(file_id) DO UPDATE SET title=excluded.title,stage=excluded.stage,revision=excluded.revision,cover=excluded.cover,missing_at=NULL,
          updated_at=CASE WHEN projects.revision != excluded.revision THEN excluded.updated_at ELSE projects.updated_at END
        WHERE projects.revision != excluded.revision OR projects.cover IS NOT excluded.cover OR projects.missing_at IS NOT NULL`).run(fileId, project.title, project.stage ?? 'draft', revision, updatedAt, cover(project))
    },
    list({ query = '', stage = 'active', offset = 0 } = {}) {
      if (typeof query !== 'string' || query.length > 100 || !['active', 'all', 'draft', 'completed', 'archived'].includes(stage)
        || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000) throw new Error(t({ ko: '프로젝트 검색 조건을 확인해줘.', en: 'Check the project search options.' }))
      const filter = `missing_at IS NULL AND title LIKE ? ESCAPE '\\' AND (? = 'all' OR (? = 'active' AND stage != 'archived') OR stage = ?)`
      const args = [`%${query.trim().replace(/[\\%_]/g, c => `\\${c}`)}%`, stage, stage, stage]
      const total = db.prepare(`SELECT count(*) AS n FROM projects WHERE ${filter}`).get(...args).n
      const items = db.prepare(`SELECT file_id AS fileId,title,stage,revision,updated_at AS updatedAt,cover FROM projects WHERE ${filter}
        ORDER BY updated_at DESC,file_id LIMIT 20 OFFSET ?`).all(...args, offset)
      return { items, total, offset, nextOffset: offset + items.length < total ? offset + 20 : null }
    },
    started(input, jobId, account, status = 'queued') {
      db.prepare('INSERT INTO outputs(job_id,file_id,account_key,revision,preview,status,created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id) DO NOTHING')
        .run(jobId, input.fileId, accountKey(account), input.revision, input.preview ? 1 : 0, status, Date.now())
      db.prepare(`DELETE FROM outputs WHERE file_id=? AND account_key=? AND job_id NOT IN
        (SELECT job_id FROM outputs WHERE file_id=? AND account_key=? ORDER BY created_at DESC,job_id DESC LIMIT 20)`)
        .run(input.fileId, accountKey(account), input.fileId, accountKey(account))
    },
    /** The first reason stays: the render's own is more exact than what the host tells later. */
    finished(jobId, status, { hash = null, error = null } = {}) {
      db.prepare('UPDATE outputs SET status=?,hash=COALESCE(?,hash),error=COALESCE(error,?) WHERE job_id=?').run(status, hash, error && String(error).slice(0, 600), jobId)
    },
    /** What is left of a job the host no longer knows; null when it is not this account's. An unfinished one was interrupted. */
    lost(jobId, account, reason) {
      db.prepare("UPDATE outputs SET status='failed',error=COALESCE(error,?) WHERE job_id=? AND account_key=? AND status IN ('queued','running')").run(reason, jobId, accountKey(account))
      const item = db.prepare('SELECT status,hash,error,file_id AS fileId,revision FROM outputs WHERE job_id=? AND account_key=?').get(jobId, accountKey(account))
      return item ? { jobId, status: item.status, error: item.error, result: item.hash ? { compositeHash: item.hash, projectFileId: item.fileId, projectRevision: item.revision } : null } : null
    },
    history(fileId, account) {
      return db.prepare(`SELECT job_id AS jobId,revision,preview,status,hash AS compositeHash,error,created_at AS createdAt
        FROM outputs WHERE file_id=? AND account_key=? ORDER BY created_at DESC,job_id DESC LIMIT 20`).all(fileId, accountKey(account))
    },
  }
}
function cover(project) {
  const reference = project.assets?.find(asset => /^(image|video)\//.test(asset.mimeType ?? ''))?.reference
  return reference?.source === 'library' ? `library:${reference.compositeHash}` : reference?.source === 'files' ? `files:${reference.fileId}` : null
}
function accountKey(account) {
  if (!account) throw new Error(t({ ko: '로그인이 필요해.', en: 'Sign in first.' }))
  return account.id === null ? 'bootstrap' : `account:${account.id}`
}

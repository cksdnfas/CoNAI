import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { widenServiceTypeCheck } from '../src/database/serviceTypeCheck'

test('widening service_type keeps CASCADE children, indexes and rows', () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE IF NOT EXISTS generation_queue_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      service_type TEXT NOT NULL CHECK(service_type IN ('comfyui', 'novelai', 'codex')),
      request_payload TEXT NOT NULL
    );
    CREATE INDEX idx_jobs_service ON generation_queue_jobs(service_type);
    CREATE TABLE generation_queue_idempotency (
      job_id INTEGER NOT NULL UNIQUE,
      FOREIGN KEY (job_id) REFERENCES generation_queue_jobs(id) ON DELETE CASCADE
    );
    INSERT INTO generation_queue_jobs (id, service_type, request_payload) VALUES (7, 'codex', '{}');
    INSERT INTO generation_queue_idempotency (job_id) VALUES (7);
  `)
  assert.throws(() => db.prepare("INSERT INTO generation_queue_jobs (service_type, request_payload) VALUES ('image_api', '{}')").run())

  assert.equal(widenServiceTypeCheck(db, 'generation_queue_jobs'), true)
  assert.equal(widenServiceTypeCheck(db, 'generation_queue_jobs'), false)

  assert.deepEqual(db.prepare('SELECT job_id FROM generation_queue_idempotency').all(), [{ job_id: 7 }])
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_jobs_service'").get())
  const childSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'generation_queue_idempotency'").get() as { sql: string }).sql
  assert.match(childSql, /REFERENCES generation_queue_jobs\(id\)/)
  const id = Number(db.prepare("INSERT INTO generation_queue_jobs (service_type, request_payload) VALUES ('image_api', '{}')").run().lastInsertRowid)
  assert.equal(id, 8)
  assert.throws(() => db.prepare("INSERT INTO generation_queue_jobs (service_type, request_payload) VALUES ('other', '{}')").run())
  // CASCADE still points at the rebuilt table.
  db.prepare('DELETE FROM generation_queue_jobs WHERE id = 7').run()
  assert.deepEqual(db.prepare('SELECT job_id FROM generation_queue_idempotency').all(), [])
  db.close()
})

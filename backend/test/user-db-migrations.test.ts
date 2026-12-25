import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'

test('user.db boot migrations', async t => {
  process.env.RUNTIME_DATABASE_DIR = path.join(scratchDir, 'database')
  const { initializeUserSettingsDb, getUserSettingsDb, closeUserSettingsDb } = await import('../src/database/userSettingsDb')
  initializeUserSettingsDb()
  t.after(async () => {
    closeUserSettingsDb()
    ;(await import('../src/database/init')).closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>(resolve => logger.close(resolve))
  })

  await t.test('the schema is ready before any service runs', () => {
    const db = getUserSettingsDb()
    assert.equal(db.prepare('SELECT name FROM user_db_migrations WHERE version = 1 AND applied_at IS NOT NULL').pluck().get(),
      '001_consolidate_lazy_service_schemas')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all())
    for (const table of [
      'chat_tasks', 'chat_routines', 'chat_automation_rooms', 'chat_agent_calls', 'chat_file_changes',
      'chat_block_history_revisions', 'automation_state', 'recycle_bin_entries', 'workflow_input_asset_job_refs',
      'plugins', 'plugin_instances', 'plugin_proposals', 'plugin_app_requests', 'plugin_llm_requests',
      'plugin_task_requests', 'plugin_storage', 'plugin_sources', 'plugin_public_pages', 'plugin_drafts', 'plugin_draft_files',
    ]) assert.ok(tables.has(table), table)
    assert.equal(db.prepare(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'trigger'
      AND name IN ('chat_block_history_update', 'chat_block_history_delete')`).pluck().get(), 2)
  })

  await t.test('rolling back the first service writes leaves the tables usable', async () => {
    const { ChatTaskStore } = await import('../src/services/codex-chat/chatTasks')
    const { ChatRoutineStore } = await import('../src/services/codex-chat/chatRoutines')
    const { pluginDb } = await import('../src/services/plugins/pluginStore')
    const { forgetThreadFileChanges } = await import('../src/services/codex-chat/chatFileChanges')
    const db = getUserSettingsDb()
    const write = () => {
      const task = ChatTaskStore.create(1, 'test', [{ title: 'step' }])
      const routine = ChatRoutineStore.create({
        name: 'check', target: 'room', thread_id: 1, message: 'run', schedule_type: 'daily', daily_time: '09:00', timezone: 'UTC', status: 'paused',
      })
      pluginDb().exec("INSERT INTO plugin_storage (plugin_id, owner_key, key, value, revision) VALUES ('p', 'u', 'k', '1', 'r')")
      forgetThreadFileChanges(1)
      db.exec("INSERT INTO chat_file_changes (thread_id, reply_id, file_id, owner_key, name) VALUES (1, 'reply', 'f', 'u', 'file')")
      return { task, routine }
    }
    assert.throws(db.transaction(() => {
      write()
      throw new Error('force rollback')
    }), /force rollback/)
    for (const table of ['chat_tasks', 'chat_routines', 'plugin_storage', 'chat_file_changes']) {
      assert.equal(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), 0, table)
    }
    const { task, routine } = write()
    assert.equal(ChatTaskStore.find(task.id)?.goal, 'test')
    assert.equal(ChatRoutineStore.find(routine.id)?.name, 'check')
    assert.equal(pluginDb().prepare('SELECT value FROM plugin_storage').pluck().get(), '1')
    assert.equal(db.prepare('SELECT name FROM chat_file_changes').pluck().get(), 'file')
  })

  await t.test('each boot preserves pending scores and file metadata until all values are empty', () => {
    const reboot = () => {
      closeUserSettingsDb()
      initializeUserSettingsDb()
      return getUserSettingsDb()
    }
    getUserSettingsDb().exec(`ALTER TABLE stored_file_entries ADD COLUMN rating_score REAL;
      INSERT INTO stored_file_entries (id, owner_key, name, name_key, kind, rating_score)
      VALUES ('f', 'u', 'file', 'file', 'file', 0)`)
    const scored = reboot()
    assert.equal(scored.prepare("SELECT rating_score FROM stored_file_entries WHERE id = 'f'").pluck().get(), 0)
    scored.exec(`UPDATE stored_file_entries SET rating_score = NULL WHERE id = 'f';
      INSERT INTO stored_file_media_meta (file_id, auto_tags) VALUES ('f', '{}')`)
    const tagged = reboot()
    assert.equal(tagged.prepare("SELECT auto_tags FROM stored_file_media_meta WHERE file_id = 'f'").pluck().get(), '{}')
    tagged.exec("UPDATE stored_file_media_meta SET auto_tags = NULL, library_hash = 'legacy' WHERE file_id = 'f'")
    const linked = reboot()
    assert.equal(linked.prepare("SELECT library_hash FROM stored_file_media_meta WHERE file_id = 'f'").pluck().get(), 'legacy')
    linked.exec("UPDATE stored_file_entries SET composite_hash = 'merged' WHERE id = 'f'")
    const clean = reboot()
    assert.equal(clean.prepare("SELECT 1 FROM pragma_table_info('stored_file_entries') WHERE name = 'rating_score'").get(), undefined)
    assert.equal(clean.prepare("SELECT 1 FROM sqlite_master WHERE name IN ('stored_file_media_meta', 'stored_file_media_meta_reset')").get(), undefined)
    assert.equal(clean.prepare("SELECT composite_hash FROM stored_file_entries WHERE id = 'f'").pluck().get(), 'merged')
  })
})

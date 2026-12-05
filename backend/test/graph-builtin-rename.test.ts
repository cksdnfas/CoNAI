import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { ensureBuiltinSystemModules } from '../src/database/userSettingsBuiltinModules'
import { closeUserSettingsDb, getUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'

after(() => closeUserSettingsDb())

test('the library video node saved under its old name is renamed in place, not added again', () => {
  initializeUserSettingsDb()
  const db = getUserSettingsDb()
  ensureBuiltinSystemModules(db)
  const read = () => db.prepare(`
    SELECT id, name, output_ports FROM module_definitions
    WHERE name IN ('라이브러리 랜덤 비디오', '라이브러리 랜덤 영상') OR internal_fixed_values LIKE '%system.random_video_from_library%'
  `).all() as Array<{ id: number; name: string; output_ports: string }>
  const [saved] = read()
  // A row from before the rename (and before external keys) as an older database keeps it.
  const oldPorts = [{ key: 'video', label: '비디오', direction: 'output', data_type: 'video' }, { key: 'video_ref', label: '비디오 참조', direction: 'output', data_type: 'json' }]
  db.prepare('UPDATE module_definitions SET name = ?, external_key = NULL, output_ports = ? WHERE id = ?').run('라이브러리 랜덤 비디오', JSON.stringify(oldPorts), saved.id)

  ensureBuiltinSystemModules(db)
  const rows = read()
  assert.deepEqual(rows.map((row) => [row.id, row.name]), [[saved.id, '라이브러리 랜덤 영상']])
  assert.deepEqual((JSON.parse(rows[0].output_ports) as Array<{ label: string }>).map((port) => port.label), ['영상', '영상 참조', '메타데이터'])
})

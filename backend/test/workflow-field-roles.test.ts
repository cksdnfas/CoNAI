import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import Database from 'better-sqlite3'
import { normalizeLegacyWorkflowFieldRoles, validateWorkflowFieldRoles } from '@conai/shared'
import { substituteComfyPromptData } from '../src/services/comfyui/workflowSubstitution'
import { normalizeWorkflowNumericPromptValues } from '../src/services/workflowNumericFieldPolicy'
import { migrateWorkflowFieldRoles } from '../src/database/workflowFieldRoleMigration'
import { comfyAssetFields } from '../src/services/codex-chat/chatGenerationPresets'
import { describeMcpMarkedField } from '../src/services/comfyui/comfyWorkflowInputs'
import { completeProfile, validateProfile } from '../../plugins/video-canvas/domain.mjs'
import type { MarkedField } from '../src/types/workflow'

/**
 * Shared marked-field roles: the save check and the audio_role migration, seed rolling by role (a custom node's seed
 * rolls, a 'custom' seed input never does, -1 is never clamped to a fixed 0), and the consumers that pick fields by role.
 */

const graph = JSON.stringify({
  '7': { class_type: 'PrimitiveInt', inputs: { value: 0 } },
  '3': { class_type: 'KSampler', inputs: { seed: 5, steps: 20 } },
})
const run = (fields: MarkedField[], data: Record<string, unknown> = {}) => substituteComfyPromptData(graph, fields, normalizeWorkflowNumericPromptValues(fields, data))
const roleSeed: MarkedField = { id: 'seed', label: 'seed', jsonPath: '7.inputs.value', type: 'number', min: 0, role: 'seed' }

test('a role seed on a custom node rolls when empty or -1 (within its max) and keeps a value of 0 or more', () => {
  const empty = [run([roleSeed]), run([roleSeed])].map((workflow) => workflow['7'].inputs.value)
  assert.ok(empty.every((value) => Number.isInteger(value) && value >= 0))
  assert.notEqual(empty[0], empty[1], 'each run rolls its own seed')
  assert.equal(normalizeWorkflowNumericPromptValues([roleSeed], { seed: -1 }).seed, -1, '-1 is not clamped to min 0')
  assert.equal(normalizeWorkflowNumericPromptValues([{ ...roleSeed, role: undefined, jsonPath: '7.inputs.steps' }], { seed: -1 }).seed, 0, 'other numbers still clamp')
  const negative = [run([roleSeed], { seed: -1 }), run([roleSeed], { seed: -1 })].map((workflow) => workflow['7'].inputs.value)
  assert.ok(negative.every((value) => Number.isInteger(value) && value >= 0) && negative[0] !== negative[1])
  assert.deepEqual([run([roleSeed], { seed: 5 }), run([roleSeed], { seed: 5 })].map((workflow) => workflow['7'].inputs.value), [5, 5])
  const bounded = Array.from({ length: 30 }, () => run([{ ...roleSeed, max: 9 }], { seed: -1 })['7'].inputs.value)
  assert.ok(bounded.every((value) => value >= 0 && value <= 9), 'the marked max bounds the roll')
})

test("a 'custom' role keeps a seed input fixed; unmarked literal seeds still roll", () => {
  const custom: MarkedField = { id: 'ks', label: 'ks', jsonPath: '3.inputs.seed', type: 'number', role: 'custom' }
  assert.deepEqual([run([custom]), run([custom])].map((workflow) => workflow['3'].inputs.seed), [5, 5])
  assert.equal(normalizeWorkflowNumericPromptValues([{ ...custom, min: 0 }], { ks: -1 }).ks, 0, "a 'custom' field is no seed: clamped")
  const unmarked = [run([]), run([])].map((workflow) => workflow['3'].inputs.seed)
  assert.ok(unmarked[0] !== 5 || unmarked[1] !== 5)
  assert.equal(run([])['7'].inputs.value, 0, 'an unmarked non-seed input is left alone')
})

test('role save check and the audio_role → role migration of user.db workflows', () => {
  const field = (id: string, type: string, extra: Record<string, unknown> = {}) => ({ id, label: id, jsonPath: `1.inputs.${id}`, type, ...extra })
  assert.equal(validateWorkflowFieldRoles([field('p', 'text', { role: 'positive' }), field('a', 'number', { role: 'seed' }), field('b', 'number', { role: 'seed' }), field('h', 'number', { role: 'custom', hidden: true }), field('v', 'video', { role: 'video_input' }), field('r', 'audio', { role: 'reference_audio' })]), null, 'several seeds are fine')
  assert.match(String(validateWorkflowFieldRoles([field('p', 'text', { role: 'prompt' })])), /role/)
  assert.match(String(validateWorkflowFieldRoles([field('p', 'text', { role: 'positive', hidden: true })])), /숨긴/)
  assert.match(String(validateWorkflowFieldRoles([field('p', 'number', { role: 'positive' })])), /text\/textarea/)
  assert.match(String(validateWorkflowFieldRoles([field('r', 'image', { role: 'reference_audio' })])), /audio/)
  assert.match(String(validateWorkflowFieldRoles([field('a', 'number', { role: 'duration' }), field('b', 'number', { role: 'duration' })])), /두 필드/)

  const legacy = [{ id: 'p', audio_role: 'prompt' }, { id: 's', audio_role: 'seconds' }, { id: 'r', audio_role: 'seed' }, { id: 'c', audio_role: 'custom' }, { id: 'n', role: 'negative', audio_role: 'prompt' }, { id: 'x' }]
  const migrated = [{ id: 'p', role: 'positive' }, { id: 's', role: 'duration' }, { id: 'r', role: 'seed' }, { id: 'c', role: 'custom' }, { id: 'n', role: 'negative' }, { id: 'x' }]
  assert.deepEqual(normalizeLegacyWorkflowFieldRoles(legacy), migrated)
  const db = new Database(':memory:')
  try {
    db.exec('CREATE TABLE workflows (id INTEGER PRIMARY KEY, marked_fields TEXT)')
    const insert = db.prepare('INSERT INTO workflows (id, marked_fields) VALUES (?, ?)')
    insert.run(1, JSON.stringify(legacy))
    insert.run(2, JSON.stringify([{ id: 'plain', role: 'positive' }]))
    insert.run(3, '{"audio_role": broken')
    migrateWorkflowFieldRoles(db)
    const read = (id: number) => db.prepare('SELECT marked_fields FROM workflows WHERE id = ?').pluck().get(id) as string
    assert.deepEqual(JSON.parse(read(1)), migrated)
    assert.equal(read(2), JSON.stringify([{ id: 'plain', role: 'positive' }]))
    assert.equal(read(3), '{"audio_role": broken', 'unreadable JSON is left as it is')
    const once = read(1)
    migrateWorkflowFieldRoles(db)
    assert.equal(read(1), once, 'a second run changes nothing')
  } finally {
    db.close()
  }
})

test('consumers pick fields by role: chat presets, MCP descriptions and video canvas profiles', () => {
  const fields: MarkedField[] = [
    { id: 'neg', label: 'Positive prompt (not really)', jsonPath: '1.inputs.text', type: 'text', role: 'negative' },
    { id: 'main', label: 'main', jsonPath: '2.inputs.text', type: 'textarea', role: 'positive' },
    { id: 'mask', label: 'mask', jsonPath: '4.inputs.image', type: 'image' },
    { id: 'ref', label: 'ref', jsonPath: '5.inputs.image', type: 'image', role: 'reference_image' },
    { id: 'rng', label: 'rng', jsonPath: '7.inputs.value', type: 'number', role: 'seed' },
  ]
  const config = { workflowId: 1, serverId: null, serverTag: null, fixedInputs: {}, exposedFieldIds: [], referenceField: null, promptField: null }
  const picked = comfyAssetFields(config, fields)
  assert.deepEqual([picked.promptField, picked.referenceField, picked.hasSeed], ['main', 'ref', true])
  assert.equal(comfyAssetFields(config, fields.map((field) => (field.id === 'main' ? { ...field, role: undefined } : field))).promptField, 'main', 'a negative role is never inferred as the prompt')

  assert.deepEqual([describeMcpMarkedField(fields[4]).role, Boolean(describeMcpMarkedField(fields[4]).seed_rule)], ['seed', true])
  const customSeed = describeMcpMarkedField({ id: 'ks', label: 'ks', jsonPath: '3.inputs.seed', type: 'number', role: 'custom' })
  assert.deepEqual([customSeed.role, 'seed_rule' in customSeed], ['custom', false])

  const schema = fields.map(describeMcpMarkedField)
  const director = { name: 'Director', input_schema: [{ id: 'director', type: 'node', node_editor: 'minimax_h3_director_dasiwa' }, schema[4]] }
  assert.equal(completeProfile({ label: 'd', workflowId: 1 }, director).seedFieldId, 'rng', 'a role seed on a custom node is the Director seed')
  assert.doesNotThrow(() => validateProfile({ label: 'd', workflowId: 1, directorFieldId: 'director', seedFieldId: 'rng' }, director))
  const customOnly = { name: 'Director', input_schema: [director.input_schema[0], { id: 'ks', type: 'number', json_path: '3.inputs.seed', role: 'custom' }] }
  assert.equal(completeProfile({ label: 'd', workflowId: 1 }, customOnly).seedFieldId, undefined, "a 'custom' seed input is no seed")

  const gen = { name: 'gen', input_schema: [...schema, { id: 'clip', type: 'video', json_path: '9.inputs.file', role: 'video_input' }] }
  const completed = completeProfile({ label: 'g', workflowId: 2, output: 'video', videoFieldId: 'clip' }, gen)
  assert.deepEqual([completed.promptFieldId, completed.seedFieldId], ['main', 'rng'])
  assert.doesNotThrow(() => validateProfile(completed, gen), 'a video_input field of video type is an upscale input')
})

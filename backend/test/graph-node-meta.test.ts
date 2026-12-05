import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { GRAPH_NODE_META } from '@conai/shared'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../src/database/userSettingsBuiltinModuleDefinitionData'

test('every built-in node has a row in the node meta table, and every row is a node', () => {
  const builtinKeys = BUILTIN_SYSTEM_MODULE_DEFINITIONS.map((definition) => definition.internalFixedValues.operation_key)
  assert.deepEqual(builtinKeys.filter((key) => !Object.prototype.hasOwnProperty.call(GRAPH_NODE_META, key)), [], 'add these to GRAPH_NODE_META (shared/src/utils/graphNodeMeta.ts)')
  const engines = ['nai', 'codex', 'comfyui', 'custom_js']
  assert.deepEqual(Object.keys(GRAPH_NODE_META).filter((key) => !builtinKeys.includes(key) && !engines.includes(key)), [])
})

test('built-in node names are unique (seeding matches modules by name)', () => {
  const names = BUILTIN_SYSTEM_MODULE_DEFINITIONS.map((definition) => definition.name)
  assert.deepEqual(names.filter((name, index) => names.indexOf(name) !== index), [])
})

test('a chat preset node reserves the lane of its preset, or every lane when an edge picks the preset', { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-graph-node-meta-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  t.after(async () => {
    user.closeUserSettingsDb()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })
  const { ModuleDefinitionModel } = await import('../src/models/ModuleDefinition')
  const { GraphWorkflowModel } = await import('../src/models/GraphWorkflow')
  const { ChatGenerationPresetStore } = await import('../src/services/codex-chat/chatGenerationPresets')
  const { GraphWorkflowExecutionQueue } = await import('../src/services/graphWorkflowExecutionQueue')

  const systemModule = (name: string, operationKey: string, input: string, output: string) => ModuleDefinitionModel.create({
    name, engine_type: 'system', authoring_source: 'manual', template_defaults: { operation_key: operationKey },
    exposed_inputs: [{ key: input, label: input, direction: 'input', data_type: 'number' }],
    output_ports: [{ key: output, label: output, direction: 'output', data_type: 'number' }],
  })
  const presetModule = systemModule('preset node', 'system.generate_with_chat_preset', 'preset_id', 'image')
  const numberModule = systemModule('number node', 'system.constant_number', 'number', 'number')
  const node = (id: string, moduleId: number, input_values: Record<string, unknown> = {}) => ({ id, module_id: moduleId, position: { x: 0, y: 0 }, input_values })
  let saved = 0
  // The lanes a scheduled run of this graph waits on.
  const lanesOf = (graph: unknown) => {
    const workflowId = GraphWorkflowModel.create({ name: `lanes ${++saved}`, graph: graph as never })
    return () => [...(GraphWorkflowExecutionQueue as any).resolveReservationLanesForJob({ executionId: 0, workflowId, triggerType: 'schedule' })].sort()
  }

  const nai = ChatGenerationPresetStore.create({ name: 'NAI preset', kind: 'nai', nai: { characterReference: 'none' } })
  const imageApi = ChatGenerationPresetStore.create({ name: 'API preset', kind: 'image_api', imageApi: { provider: 'gemini' } })
  assert.deepEqual(lanesOf({ nodes: [node('p', presetModule, { preset_id: imageApi.id })], edges: [] })(), ['image_api'])

  const stored = lanesOf({ nodes: [node('p', presetModule, { preset_id: String(nai.id) })], edges: [] })
  assert.deepEqual(stored(), ['novelai'])
  ChatGenerationPresetStore.update(nai.id, { kind: 'codex', codex: {} })
  assert.deepEqual(stored(), ['codex'], 'a preset changes kind without a graph edit')

  const picked = lanesOf({
    nodes: [node('n', numberModule, { number: imageApi.id }), node('p', presetModule, { preset_id: nai.id })],
    edges: [{ id: 'e', source_node_id: 'n', source_port_key: 'number', target_node_id: 'p', target_port_key: 'preset_id' }],
  })
  assert.deepEqual(picked(), ['codex', 'comfyui', 'image_api', 'novelai'])
})

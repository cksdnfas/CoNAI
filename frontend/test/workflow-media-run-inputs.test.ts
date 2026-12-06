import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { GraphWorkflowExposedInput, ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphNode } from '../src/features/module-graph/module-graph-types'
import {
  WORKFLOW_INPUT_ENABLED_KEY,
  buildWorkflowInputDefinitionFromNode,
  buildWorkflowRunInputDefaults,
  findMissingWorkflowRunInputs,
  isWorkflowInputSourceModule,
} from '../src/features/module-graph/module-graph-workflow-inputs'
import { loadPersistedWorkflowRunnerDraft, persistWorkflowRunnerDraft } from '../src/features/module-graph/workflow-runner-draft-storage'

/** A built-in node as the editor gets it from the API. */
function builtinModule(operationKey: string): ModuleDefinitionRecord {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === operationKey)
  assert.ok(definition, operationKey)
  return {
    id: 1, name: definition.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModuleDefinitionRecord['exposed_inputs'],
    output_ports: definition.outputPorts as ModuleDefinitionRecord['output_ports'],
    internal_fixed_values: definition.internalFixedValues,
    ui_schema: definition.uiSchema as ModuleUiFieldDefinition[],
    version: 1, is_active: true, created_date: '', updated_date: '',
  }
}

test('video and audio value nodes are run inputs of their own type that carry the picked library item', () => {
  const cases = [
    ['system.constant_video', 'video', { composite_hash: 'a'.repeat(48) }],
    ['system.constant_audio', 'audio', { audio_candidate_id: '0b0f0c4e-6f1a-4c39-9d36-3b1c3c7f2a10' }],
  ] as const
  for (const [operationKey, portKey, value] of cases) {
    const module = builtinModule(operationKey)
    assert.ok(isWorkflowInputSourceModule(module), operationKey)
    const valueNode: ModuleGraphNode = { id: portKey, type: 'module', position: { x: 0, y: 0 }, data: { module, inputValues: { [WORKFLOW_INPUT_ENABLED_KEY]: true, [portKey]: value } } }
    const definition = buildWorkflowInputDefinitionFromNode(valueNode, [valueNode], [])
    assert.equal(definition?.data_type, portKey)
    assert.equal(definition?.port_key, portKey)
    assert.deepEqual(definition?.default_value, value, 'the saved pick is the run default')
    assert.deepEqual(findMissingWorkflowRunInputs([definition!], buildWorkflowRunInputDefaults([definition!])), [])
  }
})

test('a runner draft keeps a picked library image and its upload grant, never a pasted picture', (t) => {
  const store = new Map<string, string>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const localStorage = { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => void store.set(key, value) }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage } })
  t.after(() => (previous ? Object.defineProperty(globalThis, 'window', previous) : Reflect.deleteProperty(globalThis, 'window')))

  const inputs = [{ id: 'picked', data_type: 'image' }, { id: 'mask', data_type: 'mask' }, { id: 'pasted', data_type: 'image' }] as GraphWorkflowExposedInput[]
  const grant = 'b'.repeat(64)
  persistWorkflowRunnerDraft('me', 1, inputs, {
    picked: { composite_hash: 'a'.repeat(48), label: 'extra' },
    mask: { composite_hash: 'c'.repeat(32), grant },
    pasted: 'data:image/png;base64,AA',
  })
  const expected = { picked: { composite_hash: 'a'.repeat(48) }, mask: { composite_hash: 'c'.repeat(32), grant } }
  assert.deepEqual(JSON.parse([...store.values()][0]), expected, 'the data: URL is never written')
  assert.deepEqual(loadPersistedWorkflowRunnerDraft('me', 1, inputs), expected)

  // An older or edited draft with a picture in it restores nothing for that input.
  store.set([...store.keys()][0], JSON.stringify({ picked: 'data:image/png;base64,AA', mask: { composite_hash: 'not-a-hash' } }))
  assert.deepEqual(loadPersistedWorkflowRunnerDraft('me', 1, inputs), {})
})

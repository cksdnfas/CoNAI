import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphNode } from '../src/features/module-graph/module-graph-types'
import {
  WORKFLOW_INPUT_ENABLED_KEY,
  buildWorkflowInputDefinitionFromNode,
  buildWorkflowRunInputDefaults,
  findMissingWorkflowRunInputs,
  isWorkflowInputSourceModule,
} from '../src/features/module-graph/module-graph-workflow-inputs'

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

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../../backend/src/database/userSettingsBuiltinModuleDefinitionData'
import type { ModuleDefinitionRecord, ModuleUiFieldDefinition } from '../src/lib/api-module-graph'
import type { ModuleGraphEdge, ModuleGraphNode } from '../src/features/module-graph/module-graph-types'
import {
  WORKFLOW_INPUT_ENABLED_KEY,
  WORKFLOW_INPUT_KEY_KEY,
  WORKFLOW_INPUT_LABEL_KEY,
  WORKFLOW_INPUT_REQUIRED_KEY,
  applySavedWorkflowInputMetadataToNodes,
  buildWorkflowInputDefinitionFromNode,
  buildWorkflowRunInputDefaults,
  deriveWorkflowExposedInputsFromNodes,
  findMissingWorkflowRunInputs,
} from '../src/features/module-graph/module-graph-workflow-inputs'

/** A built-in node as the editor gets it from the API. */
function builtinModule(operationKey: string, id: number): ModuleDefinitionRecord {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === operationKey)
  assert.ok(definition, operationKey)
  return {
    id, name: definition.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModuleDefinitionRecord['exposed_inputs'],
    output_ports: definition.outputPorts as ModuleDefinitionRecord['output_ports'],
    internal_fixed_values: definition.internalFixedValues,
    ui_schema: definition.uiSchema as ModuleUiFieldDefinition[],
    version: 1, is_active: true, created_date: '', updated_date: '',
  }
}

function node(id: string, module: ModuleDefinitionRecord, inputValues: Record<string, unknown> = {}, label?: string): ModuleGraphNode {
  return { id, type: 'module', position: { x: 0, y: 0 }, data: { module, label, inputValues } }
}

const runInput = (id: string, module: ModuleDefinitionRecord, inputValues: Record<string, unknown> = {}, label?: string) =>
  node(id, module, { [WORKFLOW_INPUT_ENABLED_KEY]: true, ...inputValues }, label)

function edge(source: string, sourcePort: string, target: string, targetPort: string): ModuleGraphEdge {
  return { id: `${source}-${target}`, source, target, sourceHandle: `out:${sourcePort}`, targetHandle: `in:${targetPort}` }
}

const numberModule = builtinModule('system.constant_number', 1)
const booleanModule = builtinModule('system.constant_boolean', 2)
const translateModule = builtinModule('system.translate_text', 3)
const judgeModule = builtinModule('system.judge_text', 4)
const textModule = builtinModule('system.constant_text', 5)
const finalResultModule = builtinModule('system.final_result', 6)
const addToGroupModule = builtinModule('system.add_to_group', 7)
const mergeTextModule = builtinModule('system.merge_text', 8)
const imageApiModule = builtinModule('system.generate_image_api', 9)

test('a run input fed into a picker port picks its value the way that port does', () => {
  const character = runInput('character', numberModule, { number: 3 })
  const threshold = runInput('threshold', numberModule)
  const loose = runInput('loose', numberModule)
  const nodes = [character, threshold, loose, node('translate', translateModule), node('judge', judgeModule)]
  const edges = [edge('character', 'number', 'translate', 'profile_id'), edge('threshold', 'number', 'judge', 'threshold')]

  const characterInput = buildWorkflowInputDefinitionFromNode(character, nodes, edges)
  assert.equal(characterInput?.options_source, 'chat_profiles', 'a number feeding profile_id offers the character list')
  assert.equal(characterInput?.default_value, 3)

  const thresholdInput = buildWorkflowInputDefinitionFromNode(threshold, nodes, edges)
  assert.deepEqual([thresholdInput?.min, thresholdInput?.max, thresholdInput?.step], [0, 1, 0.05])
  assert.equal(thresholdInput?.options_source, undefined)

  const looseInput = buildWorkflowInputDefinitionFromNode(loose, nodes, edges)
  assert.deepEqual([looseInput?.options_source, looseInput?.min, looseInput?.max, looseInput?.step], [undefined, undefined, undefined, undefined])
})

test('run inputs are required until the node turns that off, and a load keeps the choice', () => {
  const required = runInput('required', numberModule)
  const optional = runInput('optional', numberModule, { [WORKFLOW_INPUT_REQUIRED_KEY]: false })
  const definitions = deriveWorkflowExposedInputsFromNodes([required, optional], [])
  assert.deepEqual(definitions.map((definition) => definition.required), [true, false])
  assert.deepEqual(findMissingWorkflowRunInputs(definitions, {}).map((definition) => definition.node_id), ['required'], 'an empty optional input does not block a run')

  const [reloaded] = applySavedWorkflowInputMetadataToNodes([node('optional', numberModule)], [definitions[1]])
  assert.equal(buildWorkflowInputDefinitionFromNode(reloaded, [reloaded], [])?.required, false)
})

test('a run input is named after its node until its own name is typed', () => {
  const input = runInput('value', numberModule, {}, 'Seed')
  assert.equal(buildWorkflowInputDefinitionFromNode(input, [input], [])?.label, 'Seed')
  const renamed = { ...input, data: { ...input.data, label: 'Base seed' } }
  assert.equal(buildWorkflowInputDefinitionFromNode(renamed, [renamed], [])?.label, 'Base seed')

  // A saved workflow hands its labels back on load; one that only repeats the node name keeps following it.
  const saved = buildWorkflowInputDefinitionFromNode(input, [input], [])!
  const [loaded] = applySavedWorkflowInputMetadataToNodes([node('value', numberModule, {}, 'Seed')], [saved])
  const loadedThenRenamed = { ...loaded, data: { ...loaded.data, label: 'Base seed' } }
  assert.equal(buildWorkflowInputDefinitionFromNode(loadedThenRenamed, [loadedThenRenamed], [])?.label, 'Base seed')

  const named = { ...renamed, data: { ...renamed.data, inputValues: { ...renamed.data.inputValues, [WORKFLOW_INPUT_LABEL_KEY]: 'Lucky number' } } }
  assert.equal(buildWorkflowInputDefinitionFromNode(named, [named], [])?.label, 'Lucky number')
  const [reloadedNamed] = applySavedWorkflowInputMetadataToNodes([node('value', numberModule, {}, 'Base seed')], [buildWorkflowInputDefinitionFromNode(named, [named], [])!])
  assert.equal(buildWorkflowInputDefinitionFromNode(reloadedNamed, [reloadedNamed], [])?.label, 'Lucky number')
})

test('an on/off value left untouched is off, a real boolean, and counts as filled in', () => {
  const toggle = runInput('toggle', booleanModule)
  const definition = buildWorkflowInputDefinitionFromNode(toggle, [toggle], [])!
  assert.equal(definition.data_type, 'boolean')
  assert.equal(definition.ui_data_type, 'boolean')
  assert.equal(definition.options, undefined, 'no text true/false list')
  assert.equal(definition.default_value, false)
  const values = buildWorkflowRunInputDefaults([definition])
  assert.equal(values[definition.id], false)
  assert.deepEqual(findMissingWorkflowRunInputs([definition], values), [])
})

test('a text run input wired into group_path inherits the group_path ui_hint and placeholder', () => {
  const finalGroup = runInput('final-group', textModule, { text: '프로젝트/최종' })
  const addGroup = runInput('add-group', textModule)
  const fannedGroup = runInput('fanned-group', textModule)
  const plainText = runInput('plain-text', textModule)
  const nodes = [
    finalGroup,
    addGroup,
    fannedGroup,
    plainText,
    node('final', finalResultModule),
    node('add', addToGroupModule),
    node('merge', mergeTextModule),
  ]
  const edges = [
    edge('final-group', 'text', 'final', 'group_path'),
    edge('add-group', 'text', 'add', 'group_path'),
    edge('fanned-group', 'text', 'merge', 'text_a'),
    edge('fanned-group', 'text', 'add', 'group_path'),
    edge('plain-text', 'text', 'merge', 'text_b'),
  ]

  const finalInput = buildWorkflowInputDefinitionFromNode(finalGroup, nodes, edges)
  assert.equal(finalInput?.ui_hint, 'group_path')
  assert.equal(finalInput?.placeholder, '프로젝트/이펙트 (비우면 실행 기본 그룹)')
  assert.equal(finalInput?.default_value, '프로젝트/최종')

  const addInput = buildWorkflowInputDefinitionFromNode(addGroup, nodes, edges)
  assert.equal(addInput?.ui_hint, 'group_path')
  assert.equal(addInput?.placeholder, '프로젝트/이펙트 (비우면 실행 기본 그룹)')

  const fannedInput = buildWorkflowInputDefinitionFromNode(fannedGroup, nodes, edges)
  assert.equal(fannedInput?.ui_hint, 'group_path', 'prefers group_path over plain text fields')
  assert.equal(fannedInput?.placeholder, '프로젝트/이펙트 (비우면 실행 기본 그룹)')

  const plainInput = buildWorkflowInputDefinitionFromNode(plainText, nodes, edges)
  assert.equal(plainInput?.ui_hint, undefined)
  assert.equal(plainInput?.placeholder, '텍스트 입력')
})

test('a run input keeps its fixed key, and a saved workflow hands the key back to its node', () => {
  const fixed = runInput('subject', textModule, { [WORKFLOW_INPUT_KEY_KEY]: ' prompt ' })
  const plain = runInput('plain', textModule)
  const [fixedInput, plainInput] = deriveWorkflowExposedInputsFromNodes([fixed, plain], [])
  assert.equal(fixedInput.id, 'prompt')
  assert.equal(plainInput.id, `plain:${plainInput.port_key}`, 'an empty key keeps node:port')

  // Matched by node and port, so the input saved under "prompt" still finds its node.
  const [reloaded, reloadedPlain] = applySavedWorkflowInputMetadataToNodes([node('subject', textModule), node('plain', textModule)], [fixedInput, plainInput])
  assert.equal(reloaded.data.inputValues?.[WORKFLOW_INPUT_ENABLED_KEY], true)
  assert.equal(reloaded.data.inputValues?.[WORKFLOW_INPUT_KEY_KEY], 'prompt')
  assert.equal(buildWorkflowInputDefinitionFromNode(reloaded, [reloaded], [])?.id, 'prompt')
  assert.equal(buildWorkflowInputDefinitionFromNode(reloadedPlain, [reloadedPlain], [])?.id, plainInput.id)
})

test('a run input fed into an image API model picks from that node\'s provider models, or both providers\' when that is open', () => {
  const nodes = ['plain', 'fixed', 'linked', 'mixed', 'provider'].map((id) => runInput(id, textModule))
  nodes.push(node('openai', imageApiModule), node('gemini', imageApiModule, { provider: 'gemini' }), node('open', imageApiModule), node('openai-2', imageApiModule))
  const edges = [
    edge('plain', 'text', 'openai', 'model'),
    edge('fixed', 'text', 'gemini', 'model'),
    edge('linked', 'text', 'open', 'model'),
    edge('provider', 'text', 'open', 'provider'),
    edge('mixed', 'text', 'openai-2', 'model'),
    edge('mixed', 'text', 'gemini', 'model'),
  ]
  const source = (id: string) => buildWorkflowInputDefinitionFromNode(nodes.find((entry) => entry.id === id)!, nodes, edges)?.options_source
  assert.equal(source('plain'), 'image_api_models_openai', 'an unset provider runs on openai')
  assert.equal(source('fixed'), 'image_api_models_gemini')
  assert.equal(source('linked'), 'image_api_models', 'a linked provider is known only at run time')
  assert.equal(source('mixed'), 'image_api_models', 'one value fed to both providers')
})

test('a text run input fed into a fixed-choice port is picked from its list, typed values only where the port takes them', () => {
  const size = runInput('size', textModule)
  const quality = runInput('quality', textModule)
  const nodes = [size, quality, node('image', imageApiModule)]
  const edges = [edge('size', 'text', 'image', 'size'), edge('quality', 'text', 'image', 'quality')]

  const sizeInput = buildWorkflowInputDefinitionFromNode(size, nodes, edges)
  assert.equal(sizeInput?.ui_data_type, 'select')
  assert.ok(sizeInput?.options?.includes('1024x1024'))
  assert.equal(sizeInput?.allow_custom_value, true, 'an image size may be typed as WIDTHxHEIGHT')

  const qualityInput = buildWorkflowInputDefinitionFromNode(quality, nodes, edges)
  assert.deepEqual(qualityInput?.options, ['auto', 'low', 'medium', 'high'])
  assert.equal(qualityInput?.allow_custom_value, undefined)
})

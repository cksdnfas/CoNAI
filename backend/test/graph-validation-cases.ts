import type { GraphValidationIssueCode, GraphWorkflowDocument, ModulePortDefinition, ModuleUiFieldDefinition } from '@conai/shared'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../src/database/userSettingsBuiltinModuleDefinitionData'

/**
 * Graphs fed to both the server (graph-validation.test.ts) and the editor (frontend/test/module-graph-validation.test.ts):
 * each side must refuse exactly the graphs listed with a code, with that code.
 */

const DIRECTOR_MODULE_ID = 9000

/** Built-in nodes and a MiniMax Director stand-in, in the shape both the server and the editor read. */
export const CASE_MODULES = [
  ...BUILTIN_SYSTEM_MODULE_DEFINITIONS.map((definition, index) => ({
    id: index + 1,
    name: definition.name,
    engine_type: 'system',
    authoring_source: 'manual',
    template_defaults: {},
    exposed_inputs: definition.exposedInputs as ModulePortDefinition[],
    output_ports: definition.outputPorts as ModulePortDefinition[],
    internal_fixed_values: definition.internalFixedValues as Record<string, unknown>,
    ui_schema: (definition.uiSchema ?? []) as ModuleUiFieldDefinition[],
    version: 1,
    is_active: true,
    created_date: '',
    updated_date: '',
  })),
  {
    id: DIRECTOR_MODULE_ID,
    name: 'Director',
    engine_type: 'comfyui',
    authoring_source: 'manual',
    template_defaults: {},
    exposed_inputs: [{
      key: 'director.__minimax__.reference_image', label: '참조 이미지', direction: 'input', data_type: 'image', multiple: true,
      node_binding: { node_editor: 'minimax_h3_director_dasiwa', field_key: 'director', input_key: 'reference_image', active_modes: ['REF2VA'] },
    }] as ModulePortDefinition[],
    output_ports: [] as ModulePortDefinition[],
    internal_fixed_values: {},
    ui_schema: [{ key: 'director', label: 'Director', data_type: 'json', node_editor: 'minimax_h3_director_dasiwa', default_value: { mode: 'FL2VA' } }] as ModuleUiFieldDefinition[],
    version: 1,
    is_active: true,
    created_date: '',
    updated_date: '',
  },
]

function moduleIdOf(operation: string | number) {
  if (typeof operation === 'number') return operation
  const module = CASE_MODULES.find((candidate) => candidate.internal_fixed_values.operation_key === operation)
  if (!module) throw new Error(`No built-in node ${operation}`)
  return module.id
}

type CaseNode = [id: string, operation: string | number, values?: Record<string, unknown>, disabled?: true]

/** Links are `source.port>target.port`; a node id has no dot, a port key may. */
export function caseGraph(nodes: CaseNode[], links: string[] = []): GraphWorkflowDocument {
  const end = (text: string) => [text.slice(0, text.indexOf('.')), text.slice(text.indexOf('.') + 1)]
  return {
    nodes: nodes.map(([id, operation, values = {}, disabled]) => ({ id, module_id: moduleIdOf(operation), position: { x: 0, y: 0 }, input_values: values, ...(disabled ? { disabled } : {}) })),
    edges: links.map((link, index) => {
      const [[sourceId, sourcePort], [targetId, targetPort]] = link.split('>').map(end)
      return { id: `e${index}`, source_node_id: sourceId, source_port_key: sourcePort, target_node_id: targetId, target_port_key: targetPort }
    }),
  }
}

const text = (id: string): CaseNode => [id, 'system.constant_text', { text: 'hi' }]
const image = (id: string, disabled?: true): CaseNode => (disabled ? [id, 'system.constant_image', { image: 'abc' }, true] : [id, 'system.constant_image', { image: 'abc' }])
const branch = (id: string, disabled?: true): CaseNode => (disabled ? [id, 'system.logic_if_branch', {}, true] : [id, 'system.logic_if_branch'])
const preset = { preset_id: 1, prompt: 'a girl' }
const judge = { text: 'hello', question: 'happy?', mode: 'choice' }

export const GRAPH_VALIDATION_CASES: Array<{ name: string; graph: GraphWorkflowDocument; code: GraphValidationIssueCode | null }> = [
  { name: 'a workflow with only side effects and no final result runs', code: null,
    graph: caseGraph([text('text'), ['post', 'system.post_to_chat_room', { room_id: 1 }]], ['text.text>post.text']) },
  { name: 'a link between port types that do not fit', code: 'port-type-mismatch',
    graph: caseGraph([image('image'), ['number', 'system.constant_number', { number: 1 }]], ['image.image>number.number']) },
  { name: 'a JSON reference feeds nothing but video or audio', code: 'port-type-mismatch',
    graph: caseGraph([['json', 'system.constant_json', { json: '{}' }], ['number', 'system.constant_number', { number: 1 }]], ['json.json>number.number']) },
  { name: 'a link to a key-value row that was renamed', code: 'missing-port',
    graph: caseGraph([text('text'), ['api', 'system.api_request', { url: 'https://example.com', method: 'GET', values: [{ key: 'other', value: '' }] }]], ['text.text>api.values.prompt']) },
  { name: 'a link to a live key-value row', code: null,
    graph: caseGraph([text('text'), ['api', 'system.api_request', { url: 'https://example.com', method: 'GET', values: [{ key: 'prompt', value: '' }] }]], ['text.text>api.values.prompt']) },
  { name: 'a link to a Director port its mode turns off', code: 'missing-port',
    graph: caseGraph([image('image'), ['director', DIRECTOR_MODULE_ID]], ['image.image>director.director.__minimax__.reference_image']) },
  { name: 'a link to a Director port its mode uses', code: null,
    graph: caseGraph([image('image'), ['director', DIRECTOR_MODULE_ID, { director: { mode: 'REF2VA' } }]], ['image.image>director.director.__minimax__.reference_image']) },
  { name: 'two links into one single input', code: 'single-input-taken',
    graph: caseGraph([text('a'), text('b'), ['post', 'system.post_to_chat_room', { room_id: 1 }]], ['a.text>post.text', 'b.text>post.text']) },
  { name: 'the two branches of one IF meet in one input', code: null,
    graph: caseGraph([text('text'), branch('if'), ['final', 'system.final_result']], ['text.text>if.value', 'if.true_value>final.value', 'if.false_value>final.value']) },
  { name: 'the branches of one Switch meet in one input', code: null,
    graph: caseGraph([text('text'), ['switch', 'system.logic_switch'], ['final', 'system.final_result']], ['text.text>switch.value', 'switch.case_1>final.value', 'switch.default>final.value']) },
  { name: 'branches of two different Switches meet in one input', code: 'single-input-taken',
    graph: caseGraph([text('text'), ['a', 'system.logic_switch'], ['b', 'system.logic_switch'], ['final', 'system.final_result']], ['text.text>a.value', 'text.text>b.value', 'a.case_1>final.value', 'b.case_2>final.value']) },
  { name: 'links that go round in a cycle', code: 'cycle',
    graph: caseGraph([branch('a'), branch('b')], ['a.true_value>b.value', 'b.true_value>a.value']) },
  { name: 'a disabled node keeps its bad links, its cycle and its missing module out', code: null,
    graph: caseGraph(
      [image('image', true), ['number', 'system.constant_number', { number: 1 }], branch('a'), branch('off', true), ['gone', 99999, {}, true]],
      ['image.image>number.number', 'a.true_value>off.value', 'off.true_value>a.value', 'gone.out>a.compare_value'],
    ) },
  { name: 'a node whose module is gone', code: 'missing-module', graph: caseGraph([['gone', 99999]]) },
  { name: 'a link to a node that is not there', code: 'missing-node', graph: caseGraph([text('text')], ['text.text>ghost.value']) },
  { name: 'a chat preset given both a profile and a character setting', code: 'input-rule',
    graph: caseGraph([['gen', 'system.generate_with_chat_preset', { ...preset, profile_id: 1, character_setting_id: 2 }]]) },
  { name: 'a chat preset given a profile', code: null,
    graph: caseGraph([['gen', 'system.generate_with_chat_preset', { ...preset, profile_id: 1 }]]) },
  { name: 'waking a chat room with no room', code: 'input-rule',
    graph: caseGraph([['wake', 'system.wake_chat_room', { target: 'room', message: 'hi' }]]) },
  { name: "waking a character's own chat with no character", code: 'input-rule',
    graph: caseGraph([['wake', 'system.wake_chat_room', { message: 'hi' }]]) },
  { name: 'waking a chat room picked by a linked value', code: null,
    graph: caseGraph([['room', 'system.constant_number', { number: 3 }], ['wake', 'system.wake_chat_room', { target: 'room', message: 'hi' }]], ['room.number>wake.room_id']) },
  { name: 'a choice judge with one choice', code: 'input-rule',
    graph: caseGraph([['judge', 'system.judge_text', { ...judge, choices: 'yes' }]]) },
  { name: 'a choice judge with two choices', code: null,
    graph: caseGraph([['judge', 'system.judge_text', { ...judge, choices: 'yes\nno' }]]) },
  { name: 'posting neither text nor an image', code: 'input-rule',
    graph: caseGraph([['post', 'system.post_to_chat_room', { room_id: 1 }]]) },
  { name: 'posting a linked image', code: null,
    graph: caseGraph([image('image'), ['post', 'system.post_to_chat_room', { room_id: 1 }]], ['image.image>post.image']) },
  { name: 'loading a reference with nothing to load', code: 'input-rule',
    graph: caseGraph([['load', 'system.load_image_from_reference']]) },
  { name: 'loading a prompt by composite hash', code: null,
    graph: caseGraph([['load', 'system.load_prompt_from_reference', { composite_hash: 'abc' }]]) },
]

/** A post with nothing to post, beside a text node: a run up to the text node does not reach the post. */
export const PARTIAL_RUN_GRAPH = caseGraph([text('text'), ['post', 'system.post_to_chat_room', { room_id: 1 }]])

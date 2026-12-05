import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyChatWorkflowOperations, describeChatWorkflowModule, type ChatWorkflowSnapshot } from '@conai/shared'
import { CASE_MODULES } from './graph-validation-cases'

const modules = CASE_MODULES.map(describeChatWorkflowModule)
const idOf = (operation: string) => modules.find((module) => module.operation === operation)!.id
const node = (id: string, operation: string, input_values: Record<string, unknown> = {}) => ({ id, module_id: idOf(operation), label: id, disabled: false, position: { x: 0, y: 0 }, input_values }) as ChatWorkflowSnapshot['nodes'][number]
const snapshot = (nodes: ChatWorkflowSnapshot['nodes'], edges: ChatWorkflowSnapshot['edges'] = []): ChatWorkflowSnapshot => ({ revision: 'revision-1', name: 'rows', description: '', nodes, edges })
const connect = (graph: ChatWorkflowSnapshot, target: string, targetPort: string) => applyChatWorkflowOperations(graph, modules, [{ type: 'connect', edgeId: 'link', sourceNodeId: 'text', sourcePort: 'text', targetNodeId: target, targetPort }])

test('a chat edit links only into rows the node has now, as the editor does', () => {
  const text = node('text', 'system.constant_text', { text: 'hi' })
  const api = snapshot([text, node('api', 'system.api_request', { values: [{ key: 'prompt', value: '' }] })])
  assert.equal(connect(api, 'api', 'values.prompt').graph.edges.length, 1)
  assert.throws(() => connect(api, 'api', 'values.other'), /없는 포트/)
  assert.throws(() => connect(snapshot([text, node('api', 'system.api_request')]), 'api', 'values.prompt'), /없는 포트/)

  // A random choice node starts with two rows before its list is ever set.
  const choice = snapshot([text, node('choice', 'system.random_text_choice')])
  assert.equal(connect(choice, 'choice', 'options.text_1').graph.edges.length, 1)
  assert.throws(() => connect(choice, 'choice', 'options.text_9'), /없는 포트/)
})

test('links the editor already made into rows the chat cannot see stay valid', () => {
  // Header values are protected, so the chat snapshot never carries them.
  const graph = snapshot(
    [node('text', 'system.constant_text', { text: 'hi' }), node('api', 'system.api_request')],
    [{ id: 'header', source_node_id: 'text', source_port_key: 'text', target_node_id: 'api', target_port_key: 'headers.Accept' }],
  )
  assert.equal(applyChatWorkflowOperations(graph, modules, [{ type: 'set_workflow', name: 'renamed' }]).graph.edges.length, 1)
})

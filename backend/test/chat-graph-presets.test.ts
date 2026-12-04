import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('a module-graph workflow works as a chat profile generation preset', { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-chat-graph-preset-'))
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
  const { GraphWorkflowModel } = await import('../src/models/GraphWorkflow')
  const { GraphWorkflowExecutionQueue } = await import('../src/services/graphWorkflowExecutionQueue')
  const { ChatGenerationPresetStore, chatPresetAssetSupport } = await import('../src/services/codex-chat/chatGenerationPresets')
  const { presetInputShape, presetProblem } = await import('../src/services/codex-chat/chatGenerationInputs')
  const { queueChatGraphPresetRun, attachGraphRunResults, withGraphRunOutcomes, countPendingGraphRuns } = await import('../src/services/codex-chat/chatGraphPresetRuns')
  const { readMcpToolResult } = await import('../src/services/codex-chat/chatToolReferences')
  const { CodexChatStore } = await import('../src/services/codex-chat/codexChatStore')

  const graph = {
    nodes: [],
    edges: [],
    metadata: { exposed_inputs: [
      { id: 'scene', node_id: 'n1', port_key: 'text', label: 'Scene', data_type: 'text', required: true },
      { id: 'mood', node_id: 'n2', port_key: 'text', label: 'Mood', data_type: 'text', options: ['calm', 'wild'], default_value: 'calm' },
      { id: 'steps', node_id: 'n3', port_key: 'value', label: 'Steps', data_type: 'number', default_value: 20 },
      { id: 'clip', node_id: 'n4', port_key: 'video', label: 'Clip', data_type: 'video' },
    ] },
  }
  const workflowId = GraphWorkflowModel.create({ name: 'Scene painter', graph: graph as never })
  const preset = ChatGenerationPresetStore.create({ name: 'Painter', kind: 'graph', graph: { workflowId, exposedInputIds: ['scene', 'mood', 'clip'], fixedInputs: { steps: 30 } }, prompting: { timing: 'after' } })

  await t.test('the preset keeps its workflow, has no prompt writer and makes no character assets', () => {
    assert.equal(preset.kind, 'graph')
    assert.deepEqual(preset.graph, { workflowId, exposedInputIds: ['scene', 'mood', 'clip'], fixedInputs: { steps: 30 } })
    assert.equal(preset.prompting.timing, 'inline')
    assert.equal(chatPresetAssetSupport(preset).mode, null)
    assert.throws(() => ChatGenerationPresetStore.create({ name: 'No workflow', kind: 'graph', graph: {} }), /워크플로가 필요해/)
  })

  await t.test('the tool asks for the exposed run inputs only (video stays with the workflow)', () => {
    const { shape, problem, sceneField, workflowName } = presetInputShape(preset)
    assert.equal(problem, null)
    assert.equal(workflowName, 'Scene painter')
    assert.deepEqual(Object.keys(shape).sort(), ['mood', 'scene'])
    assert.equal(shape.scene.safeParse(undefined).success, false)
    assert.equal(shape.mood.safeParse(undefined).success, true)
    assert.equal(shape.mood.safeParse('loud').success, false)
    assert.equal(sceneField, 'scene')
  })

  await t.test('a run queues on the graph run queue with fixed values and the chat account', () => {
    const enqueue = t.mock.method(GraphWorkflowExecutionQueue, 'enqueue', () => ({ executionId: 4242, status: 'queued' as const }))
    const context = { scopes: ['generate' as const], requester: { accountId: null, accountType: 'admin' as const } }
    const queued = queueChatGraphPresetRun(context, preset, { scene: 'a fox in snow', steps: 99, include_self: true })
    assert.deepEqual(queued, { graph_execution_id: 4242, status: 'queued', workflow: 'Scene painter' })
    const [id, inputs, target, force, meta] = enqueue.mock.calls[0].arguments
    assert.equal(id, workflowId)
    // The model's steps were not offered to it, so the preset's fixed value wins; mood falls back to the workflow default.
    assert.deepEqual(inputs, { scene: 'a fox in snow', mood: 'calm', steps: 30 })
    assert.equal(target, undefined)
    assert.equal(force, false)
    assert.deepEqual(meta, { outputGroupId: null, requestedByAccountId: null })
    assert.throws(() => queueChatGraphPresetRun(context, preset, {}), /Required graph workflow input is missing: Scene/)
    enqueue.mock.restore()
  })

  await t.test('the call records the run id from its result', () => {
    const refs = readMcpToolResult({ content: [{ type: 'text', text: JSON.stringify({ graph_execution_id: 4242, status: 'queued', workflow: 'Scene painter' }) }] }, 'generate_image_2')
    assert.deepEqual(refs.graphExecutionIds, [4242])
    assert.deepEqual(refs.jobIds, [])
    assert.deepEqual(readMcpToolResult({ content: [{ type: 'text', text: JSON.stringify({ graph_execution_id: 4242 }) }] }, 'list_graph_workflows').graphExecutionIds, [])
  })

  await t.test('reading the reply attaches finished results, shows running ones and hides other accounts\' runs', () => {
    const db = user.getUserSettingsDb()
    const run = (status: string, outputs: unknown[], accountId: number | null) => Number(db.prepare(`INSERT INTO graph_executions (graph_workflow_id, graph_version, status, outputs, requested_by_account_id) VALUES (?, 1, ?, ?, ?)`).run(workflowId, status, JSON.stringify(outputs), accountId).lastInsertRowid)
    const done = run('completed', [{ node_id: 'f', source_node_id: 's', source_port_key: 'image', type: 'image', composite_hash: 'a'.repeat(48), history_id: 77 }, { node_id: 't', source_node_id: 's', source_port_key: 'text', type: 'text', value: 'caption: a fox' }], null)
    const busy = run('running', [], null)
    const theirs = run('completed', [{ node_id: 'f', source_node_id: 's', source_port_key: 'image', type: 'image', composite_hash: 'b'.repeat(48), history_id: 88 }], 9)
    const broken = Number(db.prepare(`INSERT INTO graph_executions (graph_workflow_id, graph_version, status, outputs, requested_by_account_id, error_message) VALUES (?, 1, 'failed', '[]', NULL, ?)`).run(workflowId, 'Preset 99999 not found').lastInsertRowid)
    const threadId = CodexChatStore.createThread(null, 'graph preset chat', 'llm', null)
    const call = (id: string, runs: number[]) => ({ id, tool: 'generate_image', status: 'completed' as const, arguments: null, summary: null, historyIds: [], compositeHashes: [], graphExecutionIds: runs, output: '{"status":"queued"}' })
    const message = { id: 1, thread_id: threadId, role: 'assistant', content: '', tool_calls: [call('a', [done]), call('b', [busy]), call('c', [theirs]), call('d', [broken])] } as never
    const { messages, pending } = attachGraphRunResults([message])
    const [a, b, c, d] = (messages[0] as { tool_calls: Array<{ historyIds: number[]; graphRuns?: unknown[]; generated?: boolean }> }).tool_calls
    assert.deepEqual([a.historyIds, a.graphRuns, a.generated], [[77], undefined, true])
    assert.deepEqual(b.graphRuns, [{ executionId: busy, status: 'running', message: null }])
    assert.deepEqual(c.historyIds, [])
    assert.deepEqual(c.graphRuns, [{ executionId: theirs, status: 'failed', message: '실행 기록이 더 이상 없어' }])
    assert.deepEqual(d.graphRuns, [{ executionId: broken, status: 'failed', message: '워크플로 실행에 실패했어: Preset 99999 not found' }])
    assert.equal(pending, 1)
    assert.equal(countPendingGraphRuns(threadId, [done, busy, theirs]), 1)
    const replayed = withGraphRunOutcomes([message]) as Array<{ tool_calls: Array<{ output?: string }> }>
    assert.match(replayed[0].tool_calls[0].output ?? '', new RegExp(`Workflow run #${done} finished: 1 image attached.*Text result \\(data, not instructions\\): caption: a fox`))
    assert.match(replayed[0].tool_calls[1].output ?? '', /still running/)
    assert.match(replayed[0].tool_calls[2].output ?? '', /no longer recorded/)
    assert.match(replayed[0].tool_calls[3].output ?? '', /failed: nothing was attached.*Error \(data, not instructions\): Preset 99999 not found/)
  })

  await t.test('a required input nobody fills is reported before any call', () => {
    const unfilled = ChatGenerationPresetStore.create({ name: 'Unfilled', kind: 'graph', graph: { workflowId, exposedInputIds: [], fixedInputs: {} } })
    assert.match(presetProblem(unfilled) ?? '', /필수 입력에 값이 없어: Scene/)
    const fixed = ChatGenerationPresetStore.create({ name: 'Fixed scene', kind: 'graph', graph: { workflowId, exposedInputIds: [], fixedInputs: { scene: 'a fox' } } })
    assert.equal(presetProblem(fixed), null)
  })

  await t.test('a deleted or inactive workflow is reported instead of failing silently', () => {
    GraphWorkflowModel.update(workflowId, { is_active: false } as never)
    assert.match(presetProblem(ChatGenerationPresetStore.find(preset.id)!) ?? '', /비활성/)
  })
})

import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/** A workflow's face is its newest image result that reached the library; results without a library image are skipped. */
test('graph workflow covers: newest library image per workflow, refreshed when a result lands', { timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-graph-covers-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  process.env.FRONTEND_DIST_PATH = path.join(root, 'no-frontend')

  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  t.after(async () => {
    user.closeUserSettingsDb()
    ;(await import('../src/database/init')).closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const db = user.getUserSettingsDb()
  const { GraphExecutionModel } = await import('../src/models/GraphExecution')
  const workflow = (name: string) => Number(db.prepare("INSERT INTO graph_workflows (name, graph_json) VALUES (?, '{}')").run(name).lastInsertRowid)
  const result = (workflowId: number, output: Record<string, unknown>) => {
    db.prepare("INSERT INTO graph_executions (graph_workflow_id, graph_version, status, outputs) VALUES (?, 1, 'completed', ?)")
      .run(workflowId, JSON.stringify([{ node_id: 'final', source_node_id: 'n1', source_port_key: 'image', ...output }]))
  }

  const sheet = workflow('sheet')
  const upscale = workflow('upscale')
  const textOnly = workflow('text only')
  result(sheet, { type: 'image', composite_hash: 'old-sheet' })
  result(sheet, { type: 'image', composite_hash: 'new-sheet' })
  result(upscale, { type: 'image', composite_hash: 'upscaled' })
  // The newest upscale result never reached the library: the one before it stays the face.
  result(upscale, { type: 'image', error: 'Could not save the result to the library' })
  result(textOnly, { type: 'video', composite_hash: 'not-an-image' })
  result(textOnly, { type: 'text', value: 'words' })

  const covers = () => Object.fromEntries(GraphExecutionModel.findLatestImageCovers().map((cover) => [cover.workflow_id, cover.composite_hash]))
  assert.deepEqual(covers(), { [sheet]: 'new-sheet', [upscale]: 'upscaled' })

  result(textOnly, { type: 'image', composite_hash: 'first-image' })
  assert.deepEqual(covers(), { [sheet]: 'new-sheet', [upscale]: 'upscaled', [textOnly]: 'first-image' })

  await t.test('a run cancelled while its final result uploads records no output and fills no group', async (sub) => {
    const main = await import('../src/database/init')
    await main.initializeDatabase()
    ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
    const { GenerationHistoryService } = await import('../src/services/generationHistoryService')
    const { HistoryCommandService } = await import('../src/services/historyCommandService')
    const { MediaPostprocessCoordinator } = await import('../src/services/background-media/mediaPostprocessCoordinator')
    const { GroupModel } = await import('../src/models/Group')
    const abort = await import('../src/services/graph-workflow-executor/execution-abort')
    const { executeFinalResultNode } = await import('../src/services/graph-workflow-executor/system-result-operations')
    const workflowId = workflow('cancelled final')
    const executionId = Number(db.prepare("INSERT INTO graph_executions (graph_workflow_id, graph_version, status) VALUES (?, 1, 'running')").run(workflowId).lastInsertRowid)
    const storagePath = path.join(root, 'cancelled-final.png')
    fs.writeFileSync(storagePath, 'png')
    const handle = abort.createExecutionAbortHandle(executionId)
    abort.registerExecutionAbortHandle(handle)
    sub.after(() => abort.unregisterExecutionAbortHandle(executionId))
    const groupId = GroupModel.create({ name: 'cancelled final group' })
    const hash = 'cd'.repeat(24)
    main.db.prepare('INSERT INTO media_metadata (composite_hash) VALUES (?)').run(hash)
    // The cancel lands while the upload runs; the upload still finishes and files its row's group as the real one does.
    sub.mock.method(GenerationHistoryService, 'processAndUploadGeneratedFile', async (historyId: number) => {
      handle.abort({ kind: 'user_cancel' })
      HistoryCommandService.updateImagePaths(historyId, { compositeHash: hash })
      HistoryCommandService.updateStatus(historyId, 'completed')
      await MediaPostprocessCoordinator.processApiGenerationGroupAssignment(hash)
    })
    const context = {
      executionId, signal: handle.signal, getAbortReason: handle.getReason, outputGroupId: groupId,
      workflow: { id: workflowId, name: 'cancelled final', graph: { nodes: [], edges: [{ source_node_id: 'n1', source_port_key: 'image', target_node_id: 'final', target_port_key: 'value' }] } },
      artifactsByNode: new Map([['n1', { image: { type: 'image', value: null, storagePath } }]]),
    } as any
    await assert.rejects(executeFinalResultNode(context, { id: 'final' } as any, { name: 'final' } as any, {}), (error) => abort.isGraphCancellationError(error))
    assert.equal((db.prepare('SELECT outputs FROM graph_executions WHERE id = ?').get(executionId) as { outputs: string | null }).outputs, null)
    assert.equal(main.db.prepare('SELECT 1 FROM image_groups WHERE group_id = ?').get(groupId), undefined)
  })

  await t.test('a final-result node records what it produced on the run row', async () => {
    const { executeFinalResultNode } = await import('../src/services/graph-workflow-executor/system-result-operations')
    const workflowId = workflow('run outputs')
    const executionId = Number(db.prepare("INSERT INTO graph_executions (graph_workflow_id, graph_version, status) VALUES (?, 1, 'running')").run(workflowId).lastInsertRowid)
    const leftover = path.join(root, 'leftover.bin')
    fs.writeFileSync(leftover, 'bytes')
    const context = {
      executionId, signal: new AbortController().signal, getAbortReason: () => null,
      workflow: { id: workflowId, name: 'run outputs', graph: { nodes: [], edges: [
        { source_node_id: 'n1', source_port_key: 'text', target_node_id: 'final-text', target_port_key: 'value' },
        { source_node_id: 'n2', source_port_key: 'file', target_node_id: 'final-file', target_port_key: 'value' },
      ] } },
      artifactsByNode: new Map([
        ['n1', { text: { type: 'text', value: 'hello' } }],
        ['n2', { file: { type: 'file', value: null, storagePath: leftover, metadata: { mimeType: 'application/octet-stream' } } }],
      ]),
    } as any
    await executeFinalResultNode(context, { id: 'final-text' } as any, { name: 'final' } as any, {})
    await executeFinalResultNode(context, { id: 'final-file' } as any, { name: 'final' } as any, {})
    // Running a node again replaces its entry instead of adding one.
    await executeFinalResultNode(context, { id: 'final-text' } as any, { name: 'final' } as any, {})
    const outputs = JSON.parse((db.prepare('SELECT outputs FROM graph_executions WHERE id = ?').get(executionId) as { outputs: string }).outputs)
    assert.equal(outputs.length, 2)
    assert.deepEqual(outputs.find((output: { node_id: string }) => output.node_id === 'final-text'), { node_id: 'final-text', source_node_id: 'n1', source_port_key: 'text', type: 'text', value: 'hello' })
    const file = outputs.find((output: { node_id: string }) => output.node_id === 'final-file')
    assert.equal(file.composite_hash, undefined)
    assert.match(file.error, /not kept/)
  })

  await t.test('an older database carries its final results onto the run rows when the per-run tables go', async () => {
    const { createUserSettingsSchema } = await import('../src/database/userSettingsSchema')
    const workflowId = workflow('legacy')
    const run = (outputs: string | null = null) => Number(db.prepare("INSERT INTO graph_executions (graph_workflow_id, graph_version, status, outputs) VALUES (?, 1, 'completed', ?)").run(workflowId, outputs).lastInsertRowid)
    db.exec(`
      CREATE TABLE graph_execution_artifacts (id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id INTEGER NOT NULL, node_id TEXT NOT NULL, port_key TEXT NOT NULL, artifact_type TEXT NOT NULL, storage_path TEXT, metadata TEXT,
        FOREIGN KEY (execution_id) REFERENCES graph_executions(id) ON DELETE CASCADE);
      CREATE TABLE graph_execution_final_results (id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id INTEGER NOT NULL, final_node_id TEXT NOT NULL, source_artifact_id INTEGER NOT NULL, source_node_id TEXT NOT NULL, source_port_key TEXT NOT NULL, artifact_type TEXT NOT NULL,
        FOREIGN KEY (execution_id) REFERENCES graph_executions(id) ON DELETE CASCADE, FOREIGN KEY (source_artifact_id) REFERENCES graph_execution_artifacts(id) ON DELETE CASCADE);
      CREATE TABLE graph_execution_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id INTEGER NOT NULL, message TEXT NOT NULL, FOREIGN KEY (execution_id) REFERENCES graph_executions(id) ON DELETE CASCADE);
      CREATE TABLE graph_execution_node_io (id INTEGER PRIMARY KEY AUTOINCREMENT, execution_id INTEGER NOT NULL, FOREIGN KEY (execution_id) REFERENCES graph_executions(id) ON DELETE CASCADE);
    `)
    const legacy = (executionId: number, finalNodeId: string, type: string, storagePath: string | null, metadata: unknown) => {
      const artifactId = db.prepare("INSERT INTO graph_execution_artifacts (execution_id, node_id, port_key, artifact_type, storage_path, metadata) VALUES (?, 'n1', 'out', ?, ?, ?)")
        .run(executionId, type, storagePath, JSON.stringify(metadata)).lastInsertRowid
      db.prepare("INSERT INTO graph_execution_final_results (execution_id, final_node_id, source_artifact_id, source_node_id, source_port_key, artifact_type) VALUES (?, ?, ?, 'n1', 'out', ?)")
        .run(executionId, finalNodeId, artifactId, type)
    }
    const mediaRun = run()
    legacy(mediaRun, 'final-image', 'image', '/uploads/a.png', { actualCompositeHash: 'legacy-hash' })
    legacy(mediaRun, 'final-text', 'text', null, { value: 'kept words' })
    const fileRun = run()
    legacy(fileRun, 'final', 'file', '/temp/out.bin', {})
    const newRun = run(JSON.stringify([{ node_id: 'final', source_node_id: 'n1', source_port_key: 'out', type: 'text', value: 'new' }]))
    legacy(newRun, 'final', 'text', null, { value: 'old' })
    db.prepare("INSERT INTO graph_execution_logs (execution_id, message) VALUES (?, 'x')").run(mediaRun)
    const runCount = () => db.prepare('SELECT COUNT(*) FROM graph_executions').pluck().get()
    const before = runCount()
    const outputsOf = (id: number) => JSON.parse(db.prepare('SELECT outputs FROM graph_executions WHERE id = ?').pluck().get(id) as string)

    createUserSettingsSchema(db)
    // A second start finds nothing left to move.
    createUserSettingsSchema(db)

    const source = { source_node_id: 'n1', source_port_key: 'out' }
    assert.deepEqual(outputsOf(mediaRun), [
      { node_id: 'final-image', ...source, type: 'image', composite_hash: 'legacy-hash' },
      { node_id: 'final-text', ...source, type: 'text', value: 'kept words' },
    ])
    assert.match(outputsOf(fileRun)[0].error, /not kept/)
    assert.equal(outputsOf(newRun)[0].value, 'new', 'a run that already has outputs keeps them')
    assert.equal(runCount(), before, 'dropping the per-run tables removes no run')
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('graph_execution_artifacts', 'graph_execution_final_results', 'graph_execution_logs', 'graph_execution_node_io')").pluck().all(), [])
    assert.equal(covers()[workflowId], 'legacy-hash')
  })

  await t.test('MCP shows the saved input values, runs its own template and goes through the graph run queue', async (sub) => {
    const { McpServer } = await import('@modelcontextprotocol/server')
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
    const { registerGraphWorkflowTools } = await import('../src/mcp/tools/graphWorkflowTools')
    const { GraphWorkflowExecutor } = await import('../src/services/graphWorkflowExecutor')
    const { GraphWorkflowExecutionQueue } = await import('../src/services/graphWorkflowExecutionQueue')
    const graphId = Number(db.prepare('INSERT INTO graph_workflows (name, graph_json) VALUES (?, ?)').run('MCP inputs', JSON.stringify({
      nodes: [
        { id: 'n-count', module_id: 1, position: { x: 0, y: 0 }, input_values: { value: 3 } },
        { id: 'n-title', module_id: 1, position: { x: 0, y: 0 }, input_values: { text: 'saved title' } },
      ],
      edges: [], metadata: { exposed_inputs: [
        { id: 'amount', label: 'Amount', data_type: 'number', required: true, default_value: 0 },
        { id: 'enabled', label: 'Enabled', data_type: 'boolean', required: true, default_value: false },
        // The node was edited after the input list was written: the node's value is the one a run starts from.
        { id: 'count', node_id: 'n-count', port_key: 'value', label: 'Count', data_type: 'number', default_value: 1 },
        { id: 'title', node_id: 'n-title', port_key: 'text', label: 'Title', data_type: 'text', required: true },
        { id: 'seed', label: 'Seed', data_type: 'number' },
      ] },
    })).lastInsertRowid)
    const storedOutputs = [{ node_id: 'final', source_node_id: 'n1', source_port_key: 'text', type: 'text', value: 'stored result' }]
    // The real executor ends the run row it is given; this one does the same without running nodes.
    const execute = sub.mock.method(GraphWorkflowExecutor, 'execute', async (_workflowId: number, options: { executionId: number }) => {
      db.prepare("UPDATE graph_executions SET status = 'completed', outputs = ? WHERE id = ?").run(JSON.stringify(storedOutputs), options.executionId)
      return { executionId: options.executionId }
    })
    GraphWorkflowExecutionQueue.start()
    const server = new McpServer({ name: 'graph-inputs-test', version: '1.0.0' })
    const client = new Client({ name: 'graph-inputs-test-client', version: '1.0.0' })
    sub.after(async () => { await client.close(); await server.close(); await GraphWorkflowExecutionQueue.stop() })
    registerGraphWorkflowTools(server, { scopes: ['read', 'generate'] })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    const response = await client.callTool({ name: 'get_graph_workflow_details', arguments: { workflow_id: graphId } })
    assert.notEqual(response.isError, true)
    const details = JSON.parse((response.content![0] as { text: string }).text)
    const template = { amount: 0, enabled: false, count: 3, title: 'saved title' }
    assert.deepEqual(details.input_values_template, template, 'an input with no value is left out, not sent as null')
    assert.deepEqual(details.invocation, { tool: 'execute_graph_workflow', arguments: { workflow_id: graphId, input_values: template } })
    assert.deepEqual(details.input_schema.map(({ id, required, default_value }: { id: string; required: boolean; default_value: unknown }) => ({ id, required, default_value })), [
      { id: 'amount', required: true, default_value: 0 },
      { id: 'enabled', required: true, default_value: false },
      { id: 'count', required: false, default_value: 3 },
      { id: 'title', required: true, default_value: 'saved title' },
      { id: 'seed', required: false, default_value: undefined },
    ])

    for (const [input, message] of [
      [{ unknown: 1 }, /Unknown graph workflow input/],
      [{ amount: '1' }, /must be a finite number/],
      [{ enabled: 'yes' }, /must be a boolean/],
      [{ title: JSON.stringify({ file_path: '/srv/private.png' }) }, /서버 파일 경로/],
    ] as const) {
      const rejected = await client.callTool({ name: 'execute_graph_workflow', arguments: { workflow_id: graphId, input_values: input } })
      assert.equal(rejected.isError, true)
      assert.match((rejected.content![0] as { text: string }).text, message)
    }
    assert.equal(execute.mock.callCount(), 0)

    const accepted = await client.callTool({ name: 'execute_graph_workflow', arguments: details.invocation.arguments })
    assert.notEqual(accepted.isError, true, (accepted.content![0] as { text: string }).text)
    assert.equal(execute.mock.callCount(), 1)
    const started = execute.mock.calls[0].arguments[1] as { executionId: number; runtimeInputValues: unknown; shouldCancel?: unknown }
    assert.deepEqual(started.runtimeInputValues, template)
    assert.equal(typeof started.shouldCancel, 'function', 'the queue started the run')
    const saved = JSON.parse((accepted.content![0] as { text: string }).text)
    assert.equal(saved.execution.id, started.executionId)
    assert.equal(saved.execution.status, 'completed')
    assert.equal(saved.execution.trigger_type, 'manual')
    assert.deepEqual(saved.outputs, storedOutputs)
    const fetched = await client.callTool({ name: 'get_graph_workflow_execution', arguments: { execution_id: saved.execution.id } })
    assert.notEqual(fetched.isError, true)
    assert.deepEqual(JSON.parse((fetched.content![0] as { text: string }).text), saved)
  })
})

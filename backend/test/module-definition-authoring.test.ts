import './support/testTemp'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

// Promise.withResolvers is ES2024: the Node runtime has it, but the test tsconfig lib (ES2023) does not declare it.
type WithResolversConstructor = PromiseConstructor & { withResolvers<T>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void; reject: (reason?: unknown) => void } }

test('custom node authoring keeps saved definitions', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-module-authoring-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  const auth = await import('../src/database/authDb')
  auth.initializeAuthDb()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  const { ModuleDefinitionModel } = await import('../src/models/ModuleDefinition')
  t.after(async () => {
    user.closeUserSettingsDb()
    auth.getAuthDb().close()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
  })

  await t.test('file rescans reconcile only changes from a unique source and keep the last valid definition', async () => {
    const { CustomNodeRegistryService: registry } = await import('../src/services/customNodeRegistryService')
    const { getModuleDefinitionRevision } = await import('../src/models/ModuleDefinition')
    const input = { folderName: 'sample', name: 'Local sample', key: 'local.sample', description: 'Before edit' }
    const attempts = await Promise.allSettled([registry.scaffoldCustomNode(input), registry.scaffoldCustomNode(input)])
    const created = attempts.filter(result => result.status === 'fulfilled')
    assert.equal(created.length, 1, 'only the caller that created this directory owns its files')
    const { manifestPath, folderPath } = created[0].value
    const saved = () => ModuleDefinitionModel.findByExternalKey(input.key)!
    const original = saved()
    const revision = getModuleDefinitionRevision()
    assert.equal((await registry.syncCustomNodesFromFileSystem()).updatedCount, 0)
    assert.equal(getModuleDefinitionRevision(), revision)
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    delete manifest.description
    fs.writeFileSync(manifestPath, JSON.stringify(manifest))
    assert.equal((await registry.syncCustomNodesFromFileSystem()).updatedCount, 1)
    assert.equal(saved().description, null)

    const copy = path.join(path.dirname(folderPath), 'sample-copy')
    fs.cpSync(folderPath, copy, { recursive: true })
    fs.writeFileSync(path.join(copy, 'node.json'), JSON.stringify({ ...manifest, name: 'Copied sample' }))
    const ambiguous = await registry.syncCustomNodesFromFileSystem()
    assert.deepEqual(ambiguous.errors.map(error => error.folderName).sort(), ['sample', 'sample-copy'])
    assert.equal(ambiguous.deactivatedCount, 1)
    assert.equal(saved().name, input.name)
    assert.equal(Boolean(saved().is_active), false)
    assert.equal((await registry.syncCustomNodesFromFileSystem()).deactivatedCount, 0)
    fs.rmSync(copy, { recursive: true })
    await registry.syncCustomNodesFromFileSystem()
    assert.equal(saved().id, original.id)
    assert.equal(Boolean(saved().is_active), true)

    const otherId = ModuleDefinitionModel.create({ name: 'Saved module', external_key: 'saved.module', engine_type: 'system',
      authoring_source: 'manual', template_defaults: {}, exposed_inputs: [], output_ports: [] })
    const other = ModuleDefinitionModel.findById(otherId)
    fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, key: 'saved.module' }))
    assert.equal((await registry.syncCustomNodesFromFileSystem()).errors.length, 1)
    assert.deepEqual(ModuleDefinitionModel.findById(otherId), other)
  })

  await t.test('stopping the custom node watcher drains the active read and discards late file events', async t => {
    const { CustomNodeWatcherService: service } = await import('../src/services/customNodeWatcherService')
    const chokidar: typeof import('chokidar').default = require('chokidar').default
    const watcher = Object.assign(new EventEmitter(), { close: async () => {} })
    const watch = t.mock.method(chokidar, 'watch', () => watcher)
    const cancelledStart = service.initialize()
    await service.stopAll()
    await cancelledStart
    assert.equal(watch.mock.callCount(), 0)
    await Promise.all([service.initialize(), service.initialize()])
    assert.equal(watch.mock.callCount(), 1)
    const entered = (Promise as WithResolversConstructor).withResolvers<void>()
    const release = (Promise as WithResolversConstructor).withResolvers<void>()
    const list = fs.promises.readdir.bind(fs.promises)
    const reads = t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof list>) => {
      entered.resolve()
      await release.promise
      return list(...args)
    })
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const event = () => { watcher.emit('change', 'node.json'); t.mock.timers.runAll() }
    try {
      event()
      await entered.promise
      event()
      assert.equal(service.getStatus().hasPendingSync, true)
      let done = false
      const stopped = service.stopAll().then(() => { done = true })
      watcher.emit('ready')
      event()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(done, false, 'the database cannot close while the active scan is reading files')
      release.resolve()
      await stopped
      assert.equal(service.getStatus().state, 'stopped')
      assert.equal(reads.mock.callCount(), 1)
    } finally {
      release.resolve()
      await service.stopAll()
      t.mock.timers.reset()
    }
  })

  await t.test('registry shutdown finishes accepted HTTP and scaffold writes but rejects new ones', async t => {
    const { CustomNodeRegistryService: registry } = await import('../src/services/customNodeRegistryService')
    const entered = (Promise as WithResolversConstructor).withResolvers<void>()
    const release = (Promise as WithResolversConstructor).withResolvers<void>()
    const list = fs.promises.readdir.bind(fs.promises)
    t.mock.method(fs.promises, 'readdir', async (...args: Parameters<typeof list>) => {
      const entries = await list(...args)
      entered.resolve()
      await release.promise
      return entries
    })
    const manual = registry.syncCustomNodesFromFileSystem()
    await entered.promise
    const input = { name: 'Last accepted node', folderName: 'accepted', key: 'local.accepted' }
    const scaffold = registry.scaffoldCustomNode(input)
    let drained = false
    const stop = registry.stopAndDrain().then(() => { drained = true })
    try {
      await assert.rejects(registry.syncCustomNodesFromFileSystem(), { statusCode: 503 })
      await assert.rejects(registry.scaffoldCustomNode({ ...input, folderName: 'rejected' }), { statusCode: 503 })
      assert.equal(drained, false)
    } finally {
      release.resolve()
      await stop
    }
    assert.equal(Boolean(ModuleDefinitionModel.findByExternalKey(input.key)?.is_active), true)
    await Promise.all([manual, scaffold])
  })

  await t.test('editing a module keeps node routing and dynamic-port links; built-in and in-use modules are guarded', async () => {
    const { GraphWorkflowModel } = await import('../src/models/GraphWorkflow')
    const port = (key: string, data_type: string, direction = 'input') => ({ key, label: key, direction, data_type, required: false, multiple: false }) as any
    const comfyId = ModuleDefinitionModel.create({ name: 'Routed comfy', engine_type: 'comfyui', authoring_source: 'comfyui_workflow_wrap',
      template_defaults: {}, exposed_inputs: [port('prompt', 'prompt'), port('seed', 'number')], output_ports: [port('image', 'image', 'output')] })
    const apiId = ModuleDefinitionModel.create({ name: 'Api request copy', engine_type: 'system', authoring_source: 'manual', template_defaults: {},
      internal_fixed_values: { operation_key: 'system.api_request' }, exposed_inputs: [port('url', 'text'), port('values', 'json')], output_ports: [port('response', 'any', 'output')] })
    const routing = { execution_target_mode: 'tag', execution_target_tag: 'gpu', execution_target_server_id: 3 }
    const workflowId = GraphWorkflowModel.create({ name: 'Uses comfy', graph: {
      nodes: [
        { id: 'comfy', module_id: comfyId, position: { x: 0, y: 0 }, input_values: { prompt: 'cat', seed: 4, ...routing } },
        { id: 'api', module_id: apiId, position: { x: 1, y: 0 } },
      ],
      edges: [{ id: 'image-to-row', source_node_id: 'comfy', source_port_key: 'image', target_node_id: 'api', target_port_key: 'values.image' }],
    } } as any)
    const savedGraph = () => JSON.parse(GraphWorkflowModel.findById(workflowId)!.graph_json)

    ModuleDefinitionModel.update(comfyId, { exposed_inputs: [port('prompt', 'prompt')] })
    assert.deepEqual(savedGraph().nodes[0].input_values, { prompt: 'cat', ...routing })
    ModuleDefinitionModel.update(apiId, { exposed_inputs: [port('url', 'text'), port('values', 'json'), port('method', 'text')] })
    assert.deepEqual(savedGraph().edges.map((edge: { id: string }) => edge.id), ['image-to-row'])

    const express = (await import('express')).default
    const { moduleDefinitionRoutes } = await import('../src/routes/moduleDefinitions')
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { (req as unknown as { session: object }).session = {}; next() })
    app.use('/api/module-definitions', moduleDefinitionRoutes)
    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/module-definitions`
    const call = async (method: string, id: number, body?: unknown) => {
      const response = await fetch(`${base}/${id}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
      return { status: response.status, body: await response.json() as { error?: string } }
    }
    try {
      const inUse = await call('DELETE', comfyId)
      assert.equal(inUse.status, 409)
      assert.match(inUse.body.error ?? '', /Uses comfy/)
      assert.ok(ModuleDefinitionModel.findById(comfyId))
      assert.equal((await call('PUT', apiId, { name: 'Renamed' })).status, 403)
      assert.equal(ModuleDefinitionModel.findById(apiId)!.name, 'Api request copy')
      assert.equal((await call('DELETE', apiId)).status, 403)
      GraphWorkflowModel.update(workflowId, { graph: { nodes: [], edges: [] } } as any)
      assert.equal((await call('DELETE', comfyId)).status, 200)
      assert.equal(ModuleDefinitionModel.findById(comfyId), null)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

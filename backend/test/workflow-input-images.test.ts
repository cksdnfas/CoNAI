import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

test('workflow input images: data URLs go into the library once and come back as data for non-ComfyUI engines', { timeout: 60000 }, async (t) => {
  const temp = path.resolve(__dirname, '../../temp')
  fs.mkdirSync(temp, { recursive: true })
  const root = fs.mkdtempSync(path.join(temp, 'conai-workflow-input-images-test-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  process.env.RUNTIME_SAVE_DIR = path.join(root, 'save')
  process.env.RUNTIME_UPLOADS_DIR = path.join(root, 'uploads')
  process.env.RUNTIME_TEMP_DIR = path.join(root, 'temp')
  const settings = await import('../src/database/userSettingsDb')
  settings.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  const auth = await import('../src/database/authDb')
  auth.initializeAuthDb()
  const images = await import('../src/database/init')
  await images.initializeDatabase()
  const {
    WORKFLOW_INPUT_IMAGE_GROUP_PATH,
    WorkflowInputImageError,
    ingestWorkflowInputImage,
    isLibraryImageRef,
    materializeLibraryImageInputs,
    readLibraryImageAsDataUrl,
  } = await import('../src/services/workflowInputImages')
  const { GroupPathService } = await import('../src/services/groupPathService')
  const { BackgroundQueueService } = await import('../src/services/backgroundQueue')
  // Metadata extraction runs in the background and would outlive the scratch runtime.
  t.mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  t.after(async () => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    settings.closeUserSettingsDb()
    auth.getAuthDb().close()
    images.closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), temp)
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } }).png().toBuffer()
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`

  const ref = await ingestWorkflowInputImage(dataUrl)
  assert.ok(isLibraryImageRef(ref))
  assert.deepEqual(await ingestWorkflowInputImage(dataUrl), ref, 'the same image is reused, not copied again')

  const group = GroupPathService.resolveOrCreate(WORKFLOW_INPUT_IMAGE_GROUP_PATH)
  const member = images.db.prepare('SELECT 1 FROM image_groups WHERE group_id = ? AND composite_hash = ?').get(group.groupId, ref.composite_hash)
  assert.ok(member, 'filed under the workflow input group')

  const ports = [
    { key: 'image', label: 'Image', direction: 'input' as const, data_type: 'image' as const },
    { key: 'refs', label: 'Refs', direction: 'input' as const, data_type: 'image' as const, multiple: true },
    { key: 'meta', label: 'Meta', direction: 'input' as const, data_type: 'json' as const },
  ]
  const inputs = { image: ref, refs: [ref, 'data:image/png;base64,AAAA'], meta: ref }

  const forNai = await materializeLibraryImageInputs('nai', ports, inputs)
  assert.ok(typeof forNai.image === 'string' && forNai.image.startsWith('data:image/png;base64,'))
  assert.equal(forNai.refs[0], forNai.image)
  assert.equal(forNai.refs[1], 'data:image/png;base64,AAAA')
  assert.deepEqual(forNai.meta, ref, 'only image ports are resolved')
  assert.deepEqual(inputs.image, ref, 'the caller inputs are left alone')

  assert.equal(await materializeLibraryImageInputs('comfyui', ports, inputs), inputs, 'ComfyUI uploads the library file itself')
  const referencePorts = [{ key: 'references', label: 'References', direction: 'input' as const, data_type: 'json' as const }]
  const references = [{ role: 'item', label: 'first', data_url: ref }, { role: 'style', data_url: ref }]
  for (const engine of ['codex', 'system']) {
    const result = await materializeLibraryImageInputs(engine, referencePorts, { references: JSON.stringify(references) })
    assert.deepEqual(result.references, [
      { role: 'item', label: 'first', data_url: forNai.image, source_composite_hash: ref.composite_hash },
      { role: 'style', data_url: forNai.image, source_composite_hash: ref.composite_hash },
    ])
    assert.deepEqual(references[0].data_url, ref)
    for (const empty of ['', ' ', null, 'null']) assert.equal((await materializeLibraryImageInputs(engine, referencePorts, { references: empty })).references, undefined)
  }

  await t.test('library type and stat limits reject before reading complete bytes', async (sub) => {
    const { ImageUploadService } = await import('../src/services/imageUploadService')
    const video = path.join(root, 'large.mp4')
    const largeImage = path.join(root, 'large.png')
    fs.writeFileSync(video, 'not an image')
    fs.writeFileSync(largeImage, '')
    fs.truncateSync(largeImage, 10 * 1024 * 1024 + 1)
    let target = video
    sub.mock.method(ImageUploadService, 'getActiveFilePath', () => target)
    sub.mock.method(fs.promises, 'readFile', () => { throw new Error('unexpected whole-file read') })
    await assert.rejects(readLibraryImageAsDataUrl(ref, 10 * 1024 * 1024), /not video/)
    target = largeImage
    await assert.rejects(materializeLibraryImageInputs('codex', referencePorts, { references: JSON.stringify(references) }), /byte limit/)
  })

  await t.test('the image API node takes its provider\'s reference count and no Codex size cap; a Codex node keeps Codex limits', async () => {
    const wide = await ingestWorkflowInputImage(`data:image/png;base64,${(await sharp({ create: { width: 4100, height: 4, channels: 3, background: '#cc6633' } }).png().toBuffer()).toString('base64')}`)
    const refs = (count: number, data_url = ref) => JSON.stringify(Array.from({ length: count }, () => ({ data_url })))
    const imageApi = (references: string, provider?: string) => materializeLibraryImageInputs('system', referencePorts, { provider, references }, 'system.generate_image_api')
    const codex = (references: string) => materializeLibraryImageInputs('system', referencePorts, { references }, 'system.generate_image_codex')
    assert.equal((await imageApi(refs(8))).references.length, 8)
    assert.equal((await imageApi(refs(1, wide))).references.length, 1)
    await assert.rejects(imageApi(refs(15), 'gemini'), /at most 14/)
    // Every picture on the image port counts, not just whether it has one.
    const withImages = (count: number) => materializeLibraryImageInputs('system', referencePorts, { provider: 'gemini', image: Array.from({ length: count }, () => ref), references: refs(12) }, 'system.generate_image_api')
    assert.equal((await withImages(2)).references.length, 12)
    await assert.rejects(withImages(3), /at most 14/)
    await assert.rejects(codex(refs(6)), /at most 5/)
    await assert.rejects(codex(refs(1, wide)), /4096/)
  })

  await t.test('Codex graph node normalizes editor JSON and library references before durable enqueue', async (sub) => {
    const { executeCodexImageGenerationNode } = await import('../src/services/graph-workflow-executor/system-codex-operations')
    const { GenerationQueueService } = await import('../src/services/generationQueueService')
    const { GenerationQueueModel } = await import('../src/models/GenerationQueue')
    const { hydrateQueueInputDataUrls } = await import('../src/services/generation-queue/queueInputStore')
    const childProcess = (await import('node:child_process')).default
    const { EventEmitter } = await import('node:events')
    const { PassThrough } = await import('node:stream')
    sub.mock.method(childProcess, 'spawn', () => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
      queueMicrotask(() => { child.stdout.write('Logged in using ChatGPT'); child.emit('close', 0, null) })
      return child
    })
    sub.mock.method(GenerationQueueService, 'requestDispatch', () => {})
    let jobId = 0
    sub.mock.method(GenerationQueueService, 'waitForTerminalJob', async (id: number) => {
      jobId = id
      return { id, status: 'failed', failure_message: 'fixture: stop after enqueue' }
    })
    const context = { executionId: 99999, workflow: { name: 'Codex references' }, signal: new AbortController().signal } as never
    const node = { id: 'codex', label: 'Codex' } as never
    const module = { name: 'Codex', output_ports: [] } as never
    for (const referenceInput of [JSON.stringify([{ role: 'style', data_url: dataUrl }]), JSON.stringify(references)]) {
      const inputs = await materializeLibraryImageInputs('system', referencePorts, { prompt: 'graph', references: referenceInput })
      await assert.rejects(executeCodexImageGenerationNode(context, node, module, inputs), /fixture: stop after enqueue/)
      const payload = hydrateQueueInputDataUrls(JSON.parse(GenerationQueueModel.findById(jobId)!.request_payload))
      assert.equal(payload.references[0].data_url, forNai.image)
      assert.equal(payload.references[0].role, JSON.parse(referenceInput)[0].role)
    }
  })

  await t.test('the image API node sends its image port first, with each picture\'s library source, and keeps a lossless PNG when asked', async (sub) => {
    const { executeImageApiGenerationNode } = await import('../src/services/graph-workflow-executor/system-image-api-operations')
    const { saveImageApiKey } = await import('../src/services/imageApi/imageApiKeys')
    const { GenerationQueueService } = await import('../src/services/generationQueueService')
    const { GenerationQueueModel } = await import('../src/models/GenerationQueue')
    saveImageApiKey('openai', 'sk-test-openai')
    sub.mock.method(GenerationQueueService, 'requestDispatch', () => {})
    let jobId = 0
    sub.mock.method(GenerationQueueService, 'waitForTerminalJob', async (id: number) => {
      jobId = id
      return { id, status: 'failed', failure_message: 'fixture: stop after enqueue' }
    })
    const imageApiPorts = [{ key: 'image', label: 'Image', direction: 'input' as const, data_type: 'image' as const, multiple: true }, ...referencePorts]
    const enqueued = async (node: { id: string; input_values?: Record<string, unknown> }, edges: unknown[], inputs: Record<string, unknown>) => {
      const context = {
        executionId: 99998, workflow: { name: 'API references', graph: { nodes: [node], edges } }, signal: new AbortController().signal,
        artifactsByNode: new Map([['up', { image: { type: 'image', value: forNai.image, metadata: { compositeHash: ref.composite_hash } } }]]),
      } as never
      const resolved = await materializeLibraryImageInputs('system', imageApiPorts, { prompt: 'graph', ...inputs }, 'system.generate_image_api')
      await assert.rejects(executeImageApiGenerationNode(context, node as never, { name: 'API', output_ports: [] } as never, resolved), /fixture: stop after enqueue/)
      return JSON.parse(GenerationQueueModel.findById(jobId)!.request_payload)
    }

    const own = await enqueued({ id: 'api', input_values: { image: [ref, ref] } }, [], { image: [ref, ref], preserve_png: true })
    assert.deepEqual(own.references.map(({ label, source_composite_hash }: Record<string, unknown>) => [label, source_composite_hash]), [['Reference 1', ref.composite_hash], ['Reference 2', ref.composite_hash]])
    assert.deepEqual([own.imageSaveOptions?.format, own.imageSaveOptions?.resizeEnabled], ['png', false])
    const linked = await enqueued({ id: 'api' }, [{ id: 'e', source_node_id: 'up', source_port_key: 'image', target_node_id: 'api', target_port_key: 'image' }], { image: [forNai.image] })
    assert.deepEqual(linked.references.map(({ label, source_composite_hash }: Record<string, unknown>) => [label, source_composite_hash]), [['Reference', ref.composite_hash]])
    const { buildQueueImageSaveOptions } = await import('../src/services/graph-workflow-executor/queue-image-save-options')
    assert.deepEqual(linked.imageSaveOptions, buildQueueImageSaveOptions({}), 'off, the save settings are left as they are')
  })

  await assert.rejects(ingestWorkflowInputImage('data:image/png;base64,'), WorkflowInputImageError)
  await assert.rejects(ingestWorkflowInputImage(`data:image/png;base64,${Buffer.from('<html></html>').toString('base64')}`), WorkflowInputImageError)
})

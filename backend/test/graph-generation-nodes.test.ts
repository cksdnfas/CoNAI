import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'
import { applyBuiltinNodeVariant, IMAGE_API_DEFAULT_MODELS, isValidOpenAiImageSize, NAI_SAMPLER_IDS } from '@conai/shared'
import { getAuthDb, initializeAuthDb } from '../src/database/authDb'
import { closeDatabase, initializeDatabase } from '../src/database/init'
import { closeUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'
import { runtimePaths } from '../src/config/runtimePaths'
import { BUILTIN_GENERATION_NODE_DEFINITIONS } from '../src/database/userSettingsBuiltinGenerationModuleDefinitionData'
import { GenerationQueueModel } from '../src/models/GenerationQueue'
import { HistoryQueryRepository } from '../src/repositories/history/HistoryQueryRepository'
import { HistoryCommandService } from '../src/services/historyCommandService'
import { GenerationQueueService } from '../src/services/generationQueueService'
import { hydrateQueueInputDataUrls } from '../src/services/generation-queue/queueInputStore'
import { resolveNodeInputs } from '../src/services/graph-workflow-executor/artifacts'
import { NODE_OPTION_SOURCES } from '../src/services/graph-workflow-executor/node-option-sources'
import { executeCodexImageGenerationNode, resolveQueueBackedGenerationOutput } from '../src/services/graph-workflow-executor/system-codex-operations'
import { executeFinalResultNode } from '../src/services/graph-workflow-executor/system-result-operations'
import { preprocessMetadata } from '../src/utils/nai/metadata'

const definition = (operation: string) => BUILTIN_GENERATION_NODE_DEFINITIONS.find((entry) => entry.internalFixedValues.operation_key === operation)!
const asModule = (operation: string, id = 1) => {
  const entry = definition(operation) as any
  return {
    id, name: entry.name, engine_type: 'system', authoring_source: 'manual', template_defaults: {},
    internal_fixed_values: entry.internalFixedValues, exposed_inputs: entry.exposedInputs, output_ports: entry.outputPorts, ui_schema: entry.uiSchema,
  }
}
const field = (operation: string, key: string) => asModule(operation).ui_schema.find((entry: { key: string }) => entry.key === key)
const outputKeys = (operation: string) => asModule(operation).output_ports.map((port: { key: string }) => port.key)

test('generation nodes offer what the generation screens offer', { timeout: 60000 }, async (t) => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  t.after(async () => {
    getAuthDb().close()
    closeUserSettingsDb()
    closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
  })

  await t.test('NovelAI: image_ref output, every sampler, scale up to 30, inpaint strength 1 unless set', () => {
    assert.ok(outputKeys('system.generate_image_nai').includes('image_ref'))
    assert.deepEqual(field('system.generate_image_nai', 'sampler').options, [...NAI_SAMPLER_IDS])
    assert.ok(field('system.generate_image_nai', 'sampler').options.includes('k_dpmpp_2m_sde'))
    assert.equal(field('system.generate_image_nai', 'scale').max, 30)
    const nai = asModule('system.generate_image_nai') as any
    const image = 'data:image/png;base64,AA'
    const strength = (values: Record<string, unknown>) => preprocessMetadata(resolveNodeInputs(
      { id: 'nai', module_id: 1, input_values: { prompt: 'cat', image, mask: image, ...values } } as any, nai, {},
    ) as any).strength
    assert.equal(strength({ action: 'infill' }), 1)
    assert.equal(strength({ action: 'img2img' }), 0.3)
    assert.equal(strength({ action: 'infill', strength: 0.5 }), 0.5)
  })

  await t.test('Codex: model list, and quality, background, format and size reach the queued request', async (sub) => {
    assert.equal(field('system.generate_image_codex', 'model').options_source, 'codex_models')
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
    const codex = asModule('system.generate_image_codex') as any
    const inputs = resolveNodeInputs({ id: 'codex', module_id: 1, input_values: {
      prompt: 'a fox', quality: 'high', background: 'transparent', output_format: 'webp', width: 1536, height: 1024,
    } } as any, codex, {})
    const context = { executionId: 99998, workflow: { name: 'Codex options' }, signal: new AbortController().signal } as never
    await assert.rejects(executeCodexImageGenerationNode(context, { id: 'codex', label: 'Codex' } as never, codex, inputs), /fixture: stop after enqueue/)
    const payload = hydrateQueueInputDataUrls(JSON.parse(GenerationQueueModel.findById(jobId)!.request_payload))
    assert.deepEqual([payload.quality, payload.background, payload.output_format, payload.size], ['high', 'transparent', 'webp', '1536x1024'])
    // Fields left on 기본 send no hint at all.
    await assert.rejects(executeCodexImageGenerationNode(context, { id: 'codex', label: 'Codex' } as never, codex, resolveNodeInputs({ id: 'codex', module_id: 1, input_values: { prompt: 'a fox' } } as any, codex, {})), /fixture/)
    const plain = JSON.parse(GenerationQueueModel.findById(jobId)!.request_payload)
    assert.deepEqual([plain.quality, plain.background, plain.output_format], [undefined, undefined, undefined])
  })

  await t.test('image API: a model list for both providers, the screen\'s sizes, and text and usage outputs', async (sub) => {
    assert.equal(field('system.generate_image_api', 'model').options_source, 'image_api_models')
    const models = await NODE_OPTION_SOURCES.image_api_models({ accountId: null })
    assert.deepEqual(models[0], { value: '', label: '공급자 기본' })
    for (const provider of ['openai', 'gemini'] as const) assert.ok(models.some((option) => option.value === IMAGE_API_DEFAULT_MODELS[provider][0].id))
    // A node whose provider is set picks from that provider's list: no empty row, so the empty choice names the real default.
    for (const provider of ['openai', 'gemini'] as const) {
      const own = await NODE_OPTION_SOURCES[`image_api_models_${provider}`]({ accountId: null })
      assert.ok(own.length > 0 && own.every((option) => option.value !== ''), provider)
      assert.deepEqual(own.filter((option) => option.is_default).map((option) => option.value), [IMAGE_API_DEFAULT_MODELS[provider][0].id])
    }
    const sizes = field('system.generate_image_api', 'size').options as string[]
    for (const size of ['auto', '1536x1024', '2048x1152', '3840x2160', '2160x3840']) assert.ok(sizes.includes(size), size)
    assert.ok(sizes.every(isValidOpenAiImageSize))
    assert.ok(['images', 'svg', 'text', 'usage'].every((key) => outputKeys('system.generate_image_api').includes(key)))
    assert.ok(field('system.generate_image_api', 'task'))
    assert.ok(field('system.generate_image_api', 'thinking_level'))
    assert.ok(field('system.generate_image_api', 'mask'))
    assert.ok((field('system.generate_image_api', 'aspect_ratio').options as string[]).includes('8:1'))
    assert.ok((field('system.generate_image_api', 'image_size').options as unknown[]).includes('8K'))

    const file = path.join(runtimePaths.basePath, 'image-api-result.png')
    await fs.promises.writeFile(file, await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).png().toBuffer())
    const usage = { input_tokens: 12, output_tokens: 34 }
    sub.mock.method(GenerationQueueModel, 'findListRecordById', (id: number) => ({ id }) as any)
    sub.mock.method(GenerationQueueModel, 'readDebugMeta', () => ({ history_ids: [7], result_original_path: file, result_mime_type: 'image/png' }))
    sub.mock.method(HistoryQueryRepository, 'findById', () => ({ id: 7, composite_hash: null, metadata: JSON.stringify({ image_api_text: 'a fox, revised', image_api_usage: usage }) }) as any)
    sub.mock.method(HistoryQueryRepository, 'findAll', () => [])
    const context = { executionId: 99997, workflow: { name: 'graph', graph: { nodes: [], edges: [] } }, artifactsByNode: new Map() } as any
    await resolveQueueBackedGenerationOutput({
      context, node: { id: 'api' } as any, moduleDefinition: asModule('system.generate_image_api') as any, completedJobId: 5,
      requestedSize: { width: null, height: null, aspectRatio: null, resolution: null }, serviceType: 'image_api',
    })
    const outputs = context.artifactsByNode.get('api')
    assert.equal(outputs.text.value, 'a fox, revised')
    assert.deepEqual(outputs.usage.value, usage)
    assert.ok(!Object.values(outputs.image_ref.value).some((value) => typeof value === 'string' && path.isAbsolute(value)), 'no server path in the reference')
  })

  await t.test('a queue-uploaded final result still lands in the run\'s group', async (sub) => {
    sub.mock.method(GenerationQueueModel, 'isGraphOrigin', () => true)
    sub.mock.method(HistoryQueryRepository, 'findById', (id: number) => ({ id, queue_job_id: 5 }) as any)
    const updates: Array<[number, Record<string, unknown>]> = []
    sub.mock.method(HistoryCommandService, 'update', (id: number, patch: Record<string, unknown>) => { updates.push([id, patch]); return true })
    const context = {
      executionId: 99996, outputGroupId: 3, artifactsByNode: new Map([['gen', { image: { type: 'image', value: null, metadata: { compositeHash: 'd'.repeat(48), historyId: 7, queueJobId: 5 } } }]]),
      workflow: { id: 1, name: 'graph', graph: { nodes: [], edges: [{ id: 'e', source_node_id: 'gen', source_port_key: 'image', target_node_id: 'final', target_port_key: 'value' }] } },
      signal: new AbortController().signal, getAbortReason: () => null,
    } as any
    await executeFinalResultNode(context, { id: 'final' } as any, { name: 'final' } as any, {})
    assert.ok(updates.some(([id, patch]) => id === 7 && patch.assigned_group_id === 3), JSON.stringify(updates))
  })

  await t.test('the image generation family switches between NovelAI, Codex and image API keeping the prompt', () => {
    const modules = ['system.generate_image_nai', 'system.generate_image_codex', 'system.generate_image_api'].map((operation, index) => asModule(operation, index + 1))
    const graph = { nodes: [{ id: 'gen', module_id: 1, input_values: { prompt: 'a fox in snow' } }], edges: [] }
    const toApi = applyBuiltinNodeVariant(graph, modules as any, 'gen', 'generate.api')
    assert.equal(toApi.nodes[0].module_id, 3)
    assert.equal(toApi.nodes[0].input_values?.prompt, 'a fox in snow')
    const toCodex = applyBuiltinNodeVariant(toApi, modules as any, 'gen', 'generate.codex')
    assert.equal(toCodex.nodes[0].module_id, 2)
    assert.equal(toCodex.nodes[0].input_values?.prompt, 'a fox in snow')
  })
})

import './support/testTemp'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

test('image API jobs run through the queue for both providers', { timeout: 60_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-image-api-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  const auth = await import('../src/database/authDb')
  auth.initializeAuthDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  const { settingsService } = await import('../src/services/settingsService')
  const settings = settingsService.loadSettings()
  t.mock.method(settingsService, 'loadSettings', () => ({ ...settings,
    tagger: { ...settings.tagger, enabled: false },
    kaloscope: { ...settings.kaloscope, enabled: false },
  }))
  const { saveImageApiKey } = await import('../src/services/imageApi/imageApiKeys')
  const { parseImageApiGenerationRequest } = await import('../src/services/imageApi/imageApiRequest')
  const { enqueueGenerationJobs } = await import('../src/services/generation-queue/queueEnqueue')
  const { externalizeQueueInputDataUrls } = await import('../src/services/generation-queue/queueInputStore')
  const { executeGenerationQueueJob } = await import('../src/services/generation-queue/queueJobExecutors')
  const { GenerationQueueModel } = await import('../src/models/GenerationQueue')
  const { HistoryQueryRepository } = await import('../src/repositories/history/HistoryQueryRepository')
  const { GenerationQueueService } = await import('../src/services/generationQueueService')
  t.mock.method(GenerationQueueService, 'requestDispatch', () => {})
  const { BackgroundQueueService } = await import('../src/services/backgroundQueue')
  t.after(async () => {
    await BackgroundQueueService.stopAndDrain()
    user.closeUserSettingsDb()
    auth.getAuthDb().close()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#3366aa' } }).png().toBuffer()
  const dataUrl = `data:image/png;base64,${png.toString('base64')}`
  saveImageApiKey('openai', 'sk-test-openai')
  saveImageApiKey('gemini', 'gm-test-gemini')

  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = []
  let respond: (url: string) => Response = () => new Response('{}', { status: 500 })
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null })
    return respond(url)
  })

  const run = async (request: unknown) => {
    const payload = externalizeQueueInputDataUrls(parseImageApiGenerationRequest(request)).value as Record<string, unknown>
    const [jobId] = enqueueGenerationJobs({ service_type: 'image_api', request_payload: payload }).jobIds
    GenerationQueueModel.update(jobId, { status: 'dispatching' })
    const job = GenerationQueueModel.findById(jobId)!
    const statuses: string[] = []
    const context = {
      transitionJob: (id: number, status: any) => { statuses.push(status); GenerationQueueModel.update(id, { status }); return null },
      attemptUpstreamCancellation: async () => undefined,
    }
    let error: unknown = null
    await executeGenerationQueueJob(job, null, context as never).catch((caught) => { error = caught })
    const history = HistoryQueryRepository.findAll({ queue_job_id: jobId })[0] ?? null
    return { jobId, statuses, error, history, state: GenerationQueueModel.readCancelState(jobId) }
  }

  await t.test('request contract keeps only the chosen provider options and enforces caps', () => {
    const openai = parseImageApiGenerationRequest({ provider: 'openai', prompt: 'cat', size: '1536x1024', aspect_ratio: '16:9' })
    assert.equal(openai.size, '1536x1024')
    assert.equal('aspect_ratio' in openai, false)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'openai', prompt: 'cat', size: '1000x1000' }), /Invalid OpenAI image size/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'openai', prompt: 'cat', background: 'transparent', output_format: 'jpeg' }), /transparent/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', prompt: 'cat', references: Array.from({ length: 15 }, () => ({ data_url: dataUrl })) }), /at most 14/)
    const gemini = parseImageApiGenerationRequest({ provider: 'gemini', prompt: 'cat', quality: 'high', image_size: '2K', imageSaveOptions: { fileName: 'mine' } })
    assert.equal('quality' in gemini, false)
    assert.equal((gemini.imageSaveOptions as { fileName?: string }).fileName, 'mine')
  })

  await t.test('OpenAI with a reference uses edits, saves one image and records usage', async () => {
    calls.length = 0
    respond = () => Response.json({ data: [{ b64_json: png.toString('base64') }], output_format: 'png', usage: { total_tokens: 42 } })
    const result = await run({ provider: 'openai', prompt: 'a blue card', references: [{ data_url: dataUrl }], quality: 'low' })
    assert.equal(result.error, null, String(result.error))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://api.openai.com/v1/images/edits')
    assert.equal(calls[0].headers.Authorization, 'Bearer sk-test-openai')
    assert.deepEqual([calls[0].body.model, calls[0].body.n, calls[0].body.quality, calls[0].body.images[0].image_url], ['gpt-image-2.6-sunburst', 1, 'low', dataUrl])
    assert.deepEqual(result.statuses, ['running', 'completed'])
    assert.equal(result.history?.generation_status, 'completed')
    assert.ok(result.history?.composite_hash)
    const metadata = JSON.parse(String(result.history?.metadata))
    assert.deepEqual([metadata.image_api_provider, metadata.image_api_usage.total_tokens, metadata.width], ['openai', 42, 64])
  })

  await t.test('Gemini sends interactions input parts and reads the model_output image', async () => {
    calls.length = 0
    respond = () => Response.json({ status: 'completed', steps: [
      { type: 'thought', content: [{ type: 'image', mime_type: 'image/png', data: 'AAAA' }] },
      { type: 'model_output', content: [{ type: 'text', text: 'here you go' }, { type: 'image', mime_type: 'image/png', data: png.toString('base64') }] },
    ], usage: { total_tokens: 7 } })
    const result = await run({ provider: 'gemini', model: 'gemini-3-pro-image', prompt: 'a blue card', references: [{ data_url: dataUrl }], aspect_ratio: '4:3', image_size: '1K' })
    assert.equal(result.error, null, String(result.error))
    assert.equal(calls[0].url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
    assert.equal(calls[0].headers['x-goog-api-key'], 'gm-test-gemini')
    assert.deepEqual(calls[0].body.response_format, { type: 'image', aspect_ratio: '4:3', image_size: '1K' })
    assert.deepEqual(calls[0].body.input.map((part: { type: string }) => part.type), ['text', 'image'])
    assert.equal(calls[0].body.input[1].data, png.toString('base64'))
    assert.equal(result.history?.generation_status, 'completed')
    assert.equal(JSON.parse(String(result.history?.metadata)).image_api_text, 'here you go')
  })

  await t.test('a chat preset keeps only valid options and builds an image_api job', async () => {
    const { ChatGenerationPresetStore } = await import('../src/services/codex-chat/chatGenerationPresets')
    const { buildChatGenerationPresetJob } = await import('../src/services/codex-chat/chatGenerationPayload')
    assert.throws(() => ChatGenerationPresetStore.create({ name: 'bad', kind: 'image_api', imageApi: { provider: 'openai', options: { size: '1000x1000' } } }), /올바르지 않아/)
    const preset = ChatGenerationPresetStore.create({ name: 'API preset', kind: 'image_api', imageApi: {
      provider: 'gemini', model: 'gemini-3-pro-image', promptPrefix: 'watercolor', promptSuffix: 'soft light',
      options: { aspect_ratio: '16:9', image_size: '2K', quality: 'high' }, characterReference: 'none',
    } })
    assert.equal(preset.kind, 'image_api')
    assert.deepEqual(preset.imageApi?.options, { aspect_ratio: '16:9', image_size: '2K' })
    const job = await buildChatGenerationPresetJob(preset, { prompt: 'a fox in snow' })
    assert.equal(job.service_type, 'image_api')
    calls.length = 0
    respond = () => Response.json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: png.toString('base64') }] }] })
    const result = await run(job.request_payload)
    assert.equal(result.error, null, String(result.error))
    assert.equal(calls[0].body.model, 'gemini-3-pro-image')
    assert.equal(calls[0].body.input[0].text, ['watercolor', 'a fox in snow', 'soft light'].join('\n\n'))
    assert.deepEqual(calls[0].body.response_format, { type: 'image', aspect_ratio: '16:9', image_size: '2K' })
  })

  await t.test('image API sends natural-language prompts verbatim without Danbooru wildcard or comment parsing', async () => {
    calls.length = 0
    const naturalPrompt = 'Pixel art banner: C++ QUEST ++ EDITION, RGB (color, 255, 0, 255), __star__ badge, https://example.com//a//b,\nsecond line\u001Ethird line'
    const expectedPrompt = naturalPrompt.replace(/\u001E/g, '\n')
    respond = () => Response.json({ data: [{ b64_json: png.toString('base64') }], output_format: 'png' })
    const result = await run({ provider: 'openai', prompt: naturalPrompt })
    assert.equal(result.error, null, String(result.error))
    assert.equal(calls[0].body.prompt, expectedPrompt)
    assert.equal(JSON.parse(String(result.history?.metadata)).prompt, expectedPrompt)
  })

  await t.test('a provider refusal fails cleanly; 5xx, malformed 2xx and cut connections are marked possibly billed', async () => {
    respond = () => Response.json({ error: { code: 'moderation_blocked', message: 'blocked' } }, { status: 400 })
    const refused = await run({ provider: 'openai', prompt: 'x' })
    assert.match(String((refused.error as Error)?.message), /OpenAI 400 moderation_blocked: blocked/)
    assert.equal(refused.history?.generation_status, 'failed')
    assert.equal(refused.state?.providerSubmitState, 'none')
    GenerationQueueModel.update(refused.jobId, { status: 'failed' })
    assert.ok(GenerationQueueService.retryJob(refused.jobId), '4xx refusal remains retryable without force')

    respond = () => Response.json({ error: { code: 'bad_gateway', message: 'upstream timeout' } }, { status: 502 })
    const serverErr = await run({ provider: 'openai', prompt: 'x' })
    assert.ok(serverErr.error)
    assert.equal(serverErr.state?.providerSubmitState, 'orphan_unresolved')
    assert.equal((serverErr.error as { queueFailureCode?: string }).queueFailureCode, 'image_api_submit_ambiguous')
    assert.match(String(serverErr.history?.error_message), /OpenAI 502 bad_gateway: upstream timeout/)
    GenerationQueueModel.update(serverErr.jobId, { status: 'failed', failure_code: 'image_api_submit_ambiguous' })
    assert.throws(() => GenerationQueueService.retryJob(serverErr.jobId), /may already have been billed/)

    respond = () => Response.json({ data: [] }, { status: 200 })
    const noImage = await run({ provider: 'openai', prompt: 'x' })
    assert.ok(noImage.error)
    assert.equal(noImage.state?.providerSubmitState, 'orphan_unresolved')
    assert.equal((noImage.error as { queueFailureCode?: string }).queueFailureCode, 'image_api_submit_ambiguous')
    assert.match(String(noImage.history?.error_message), /OpenAI returned no image/)

    respond = () => { throw new TypeError('terminated') }
    const cut = await run({ provider: 'gemini', prompt: 'x' })
    assert.ok(cut.error)
    assert.equal(cut.state?.providerSubmitState, 'orphan_unresolved')
    assert.equal((cut.error as { queueFailureCode?: string }).queueFailureCode, 'image_api_submit_ambiguous')
  })

  await t.test('a result keeps its tool in lossless PNG and WebP, reports the file it kept and traces its library references', async () => {
    const { MetadataExtractor } = await import('../src/services/metadata')
    const { ImageUploadService } = await import('../src/services/imageUploadService')
    const { resolveUploadsPath } = await import('../src/config/runtimePaths')
    const { readQueueDebugMeta } = await import('../src/services/generation-queue/queueDebugMeta')
    const { buildGenerationHistoryRequestSnapshot } = await import('../src/services/generationHistoryRequestSnapshot')
    const { COMPACTED_TERMINAL_REQUEST_PAYLOAD } = await import('../src/models/GenerationQueue')
    const { getUserSettingsDb } = await import('../src/database/userSettingsDb')
    let shade = 0
    let libraryHash = ''
    for (const provider of ['openai', 'gemini'] as const) {
      for (const format of ['png', 'webp'] as const) {
        // A distinct picture per run: the library keys stills by their pixels.
        const image = await sharp({ create: { width: 40, height: 30, channels: 3, background: { r: 20 + 50 * shade++, g: 90, b: 160 } } }).png().toBuffer()
        respond = () => provider === 'openai'
          ? Response.json({ data: [{ b64_json: image.toString('base64') }], output_format: 'png' })
          : Response.json({ status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: image.toString('base64') }] }] })
        const result = await run({ provider, prompt: `${provider} ${format}`, imageSaveOptions: { format, resizeEnabled: false } })
        assert.equal(result.error, null, String(result.error))
        libraryHash = result.history!.composite_hash!
        const filePath = resolveUploadsPath(ImageUploadService.getActiveFilePath(libraryHash)!)
        assert.equal(path.extname(filePath), `.${format}`)
        assert.equal((await MetadataExtractor.extractMetadata(filePath)).ai_info.ai_tool, provider, `${provider} ${format}`)
        assert.equal(readQueueDebugMeta(result.jobId)?.result_mime_type, `image/${format}`, 'the kept file, not what the provider sent')
      }
    }

    respond = () => Response.json({ data: [{ b64_json: png.toString('base64') }], output_format: 'png' })
    const traced = await run({ provider: 'openai', prompt: 'traced', references: [
      { label: 'Library pick', data_url: dataUrl, source_composite_hash: libraryHash },
      { data_url: dataUrl, source_composite_hash: 'f'.repeat(48) },
    ] })
    assert.equal(traced.error, null, String(traced.error))
    const sha256 = crypto.createHash('sha256').update(png).digest('hex')
    const sources = [{ label: 'Library pick', source_composite_hash: libraryHash, sha256 }, { sha256 }]
    assert.deepEqual(JSON.parse(String(traced.history!.metadata)).image_api_references, sources, 'a hash the library does not hold is dropped')
    const snapshot = () => buildGenerationHistoryRequestSnapshot(HistoryQueryRepository.findAllWithMetadata({ ids: [traced.history!.id!], limit: 1 })[0])
    const available = snapshot()
    assert.equal(available.payload_status, 'available')
    assert.deepEqual(available.request_payload?.references, sources.map((source) => ({ ...source, data_url: null })))
    getUserSettingsDb().prepare('UPDATE generation_queue_jobs SET request_payload = ? WHERE id = ?').run(COMPACTED_TERMINAL_REQUEST_PAYLOAD, traced.jobId)
    const pruned = snapshot()
    assert.deepEqual([pruned.payload_status, pruned.request_payload], ['pruned', { references: sources }], 'the history row still names the references')
  })

  await t.test('image details name only references the viewer may see, as bare composite hashes', async (st) => {
    const { RatingScoreModel } = await import('../src/models/RatingScore')
    const { listVisibleImageApiReferenceHashes } = await import('../src/services/imageApi/imageApiReferenceHashes')
    const { queryFileRoutes } = await import('../src/routes/images/query-file.routes')
    const express = (await import('express')).default
    const http = await import('node:http')
    const made: string[] = []
    for (const shade of [1, 2, 3, 4]) {
      const image = await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 230, g: 50 * shade, b: 10 } } }).png().toBuffer()
      respond = () => Response.json({ data: [{ b64_json: image.toString('base64') }], output_format: 'png' })
      const references = made.length === 3
        ? [...made, made[0], 'f'.repeat(48)].map((hash, index) => ({ label: `private-${index}.png`, data_url: dataUrl, source_composite_hash: hash }))
        : undefined
      const result = await run({ provider: 'openai', prompt: `reference ${shade}`, references })
      assert.equal(result.error, null, String(result.error))
      made.push(result.history!.composite_hash!)
    }
    const [ready, pending, hidden, traced] = made
    main.db.prepare("UPDATE media_items SET postprocess_status = 'ready'").run()
    // The history retains both references. Only the hidden rating blocks access.
    main.db.prepare("UPDATE media_items SET postprocess_status = 'pending' WHERE composite_hash = ?").run(pending)
    RatingScoreModel.createTier({ tier_name: '테스트 숨김', min_score: 10000, max_score: null, tier_order: -100, color: '#000000', feed_visibility: 'hide' })
    main.db.prepare('UPDATE media_items SET rating_score = 20000 WHERE composite_hash = ?').run(hidden)

    const metadata = HistoryQueryRepository.findLatestImageApiMetadata(traced)
    const kept = JSON.parse(String(metadata)).image_api_references.map((reference: { source_composite_hash?: string }) => reference.source_composite_hash)
    assert.deepEqual(kept, [ready, pending, hidden, ready, undefined], 'the run kept every library reference')
    assert.deepEqual(listVisibleImageApiReferenceHashes(metadata), [ready, pending])
    assert.deepEqual(listVisibleImageApiReferenceHashes(JSON.stringify({ image_api_references: [{ source_composite_hash: 'e'.repeat(48) }, { sha256: 'x' }] })), [], 'a hash the library lacks is dropped')
    assert.deepEqual(listVisibleImageApiReferenceHashes('{broken'), [])

    const server = express().use('/api/images', queryFileRoutes).listen(0)
    st.after(() => { server.close() })
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as import('node:net').AddressInfo
    const body = await new Promise<string>((resolve, reject) => http.get(`http://127.0.0.1:${port}/api/images/${traced}`, (response) => {
      let text = ''
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolve(text))
    }).on('error', reject))
    assert.deepEqual(JSON.parse(body).data.reference_hashes, [ready, pending])
    const sha256 = crypto.createHash('sha256').update(png).digest('hex')
    assert.equal(body.includes('private-') || body.includes(sha256), false, 'labels and byte hashes stay on the server')
  })

  await t.test('Nano Banana 3 is the Gemini default, live model listing includes nano-banana ids, and per-model limits are enforced', async () => {
    const { getGeminiImageModelCapabilities } = await import('@conai/shared')
    const { getImageApiModelOptions, invalidateImageApiModelOptions, listImageApiModels, resolveImageApiModel } = await import('../src/services/imageApi/imageApiProviders')
    const { validateImageApiMediaInputs } = await import('../src/services/imageApi/imageApiRequest')
    assert.equal(resolveImageApiModel({ provider: 'gemini' }), 'gemini-nano-banana-3')
    assert.deepEqual(getGeminiImageModelCapabilities('nano-banana-pro-preview'), getGeminiImageModelCapabilities('gemini-3-pro-image'))

    calls.length = 0
    respond = () => Response.json({
      models: [
        { name: 'models/gemini-nano-banana-3', displayName: 'Nano Banana 3' },
        { name: 'models/gemini-nano-banana-2.1', displayName: 'Nano Banana 2.1' },
        { name: 'models/gemini-3.1-flash-image', displayName: 'Nano Banana 2' },
        { name: 'models/gemini-2.5-flash-image', displayName: 'Nano Banana' },
        { name: 'models/gemini-3-pro-image-preview', displayName: 'Nano Banana Pro' },
        { name: 'models/nano-banana-pro-preview', displayName: 'Nano Banana Pro' },
        { name: 'models/gemini-3.1-flash-image-preview', displayName: 'Nano Banana 2' },
        { name: 'models/gemini-2.5-flash-image-preview', displayName: 'Nano Banana' },
        { name: 'models/gemini-2.0-flash-preview-image-generation', displayName: 'Gemini 2.0 Flash Image' },
        { name: 'models/imagen-4.0-generate-001', displayName: 'Imagen 4' },
        { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
      ],
    })
    const listed = await listImageApiModels('gemini', 'gm-test-gemini')
    assert.deepEqual(listed.map((model) => model.id), ['gemini-nano-banana-3', 'gemini-nano-banana-2.1', 'gemini-3.1-flash-image', 'gemini-2.5-flash-image'])

    invalidateImageApiModelOptions('gemini')
    const options = await getImageApiModelOptions('gemini')
    assert.deepEqual(
      options.map((model) => ({ id: model.id, label: model.label })),
      [
        { id: 'gemini-nano-banana-3', label: 'Nano Banana 3' },
        { id: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1' },
        { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2' },
        { id: 'gemini-3.1-flash-lite-image', label: 'Nano Banana 2 Lite' },
        { id: 'gemini-3-pro-image', label: 'Nano Banana Pro' },
        { id: 'gemini-2.5-flash-image', label: 'Nano Banana' },
      ],
    )

    // Future preview aliases of active models collapse, brand-new preview-only models stay, and colliding labels disambiguate.
    invalidateImageApiModelOptions('gemini')
    respond = () => Response.json({
      models: [
        { name: 'models/gemini-nano-banana-3-preview', displayName: 'Nano Banana 3' },
        { name: 'models/nano-banana-3-preview', displayName: 'Nano Banana 3' },
        { name: 'models/gemini-nano-banana-4-preview', displayName: 'Nano Banana 4' },
        { name: 'models/gemini-4-custom-image', displayName: 'Nano Banana 4' },
      ],
    })
    const futureOptions = await getImageApiModelOptions('gemini')
    assert.deepEqual(
      futureOptions.slice(5).map((model) => ({ id: model.id, label: model.label })),
      [{ id: 'gemini-4-custom-image', label: 'Nano Banana 4' }],
      'preview variant with same displayName collapses when a canonical non-preview model shares it',
    )

    invalidateImageApiModelOptions('gemini')
    respond = () => Response.json({
      models: [
        { name: 'models/gemini-nano-banana-4-preview', displayName: 'Nano Banana 4' },
        { name: 'models/nano-banana-4-preview', displayName: 'Nano Banana 4' },
      ],
    })
    const previewOnlyOptions = await getImageApiModelOptions('gemini')
    assert.deepEqual(
      previewOnlyOptions.slice(5).map((model) => ({ id: model.id, label: model.label })),
      [
        { id: 'gemini-nano-banana-4-preview', label: 'Nano Banana 4 (gemini-nano-banana-4-preview)' },
        { id: 'nano-banana-4-preview', label: 'Nano Banana 4 (nano-banana-4-preview)' },
      ],
      'brand-new preview-only models stay and disambiguate colliding labels with their ids',
    )
    invalidateImageApiModelOptions('gemini')

    const nb3 = parseImageApiGenerationRequest({
      provider: 'gemini',
      prompt: 'a compass icon',
      aspect_ratio: '8:1',
      image_size: '8K',
      background: 'transparent',
      output_format: 'png',
      thinking_level: 'high',
    })
    assert.deepEqual(
      [nb3.aspect_ratio, nb3.image_size, nb3.background, nb3.output_format, nb3.thinking_level],
      ['8:1', '8K', 'transparent', 'png', 'high'],
    )
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', model: 'gemini-3-pro-image', prompt: 'x', aspect_ratio: '8:1' }), /does not support aspect_ratio/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', model: 'gemini-nano-banana-2.1', prompt: 'x', image_size: '8K' }), /does not support image_size/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', model: 'gemini-nano-banana-2.1', prompt: 'x', background: 'transparent' }), /does not support background/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', prompt: 'x', background: 'transparent', output_format: 'jpeg' }), /transparent/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', model: 'gemini-3-pro-image', prompt: 'x', thinking_level: 'high' }), /does not support thinking_level/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', task: 'upscale', prompt: 'not allowed', references: [{ data_url: dataUrl }] }), /no text prompt/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', task: 'upscale', references: [{ data_url: dataUrl }], aspect_ratio: '1:1' }), /aspect_ratio/)
    assert.throws(() => parseImageApiGenerationRequest({ provider: 'gemini', task: 'layer_decomposition', prompt: 'split', references: [{ data_url: dataUrl }], background: 'transparent' }), /Layer 0/)

    // 8K direct upscale requires >=2K input; a 64x48 input is rejected before billing.
    const smallUpscale = parseImageApiGenerationRequest({ provider: 'gemini', task: 'upscale', references: [{ data_url: dataUrl }], image_size: '8K' })
    await assert.rejects(() => validateImageApiMediaInputs(smallUpscale), /2K-tier/)
  })

  await t.test('Nano Banana 3 transparent, upscale, mask_edit, layer_decomposition, svg_layering and >16383px WebP fallback work end-to-end', async (st) => {
    const { FileSaver } = await import('../src/utils/fileSaver')
    const { DeletionService } = await import('../src/services/deletionService')
    const { McpArtifactService } = await import('../src/services/mcpArtifactService')
    const { resolveImageApiSvgAbsolutePath, parseImageApiSvgMetadata } = await import('../src/services/imageApi/imageApiSvgStore')
    const { queryFileRoutes } = await import('../src/routes/images/query-file.routes')
    const express = (await import('express')).default
    const http = await import('node:http')

    // 1. Transparent RGBA PNG + thinking_level payload
    calls.length = 0
    const rgbaPng = await sharp({ create: { width: 32, height: 32, channels: 4, background: { r: 20, g: 180, b: 90, alpha: 0.5 } } }).png().toBuffer()
    respond = () => Response.json({
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: rgbaPng.toString('base64') }] }],
    })
    const transparentRun = await run({
      provider: 'gemini',
      prompt: 'transparent emerald icon',
      aspect_ratio: '1:4',
      image_size: '2K',
      background: 'transparent',
      output_format: 'png',
      thinking_level: 'high',
      imageSaveOptions: { format: 'jpeg' },
    })
    assert.equal(transparentRun.error, null, String(transparentRun.error))
    assert.equal(calls[0].body.model, 'gemini-nano-banana-3')
    assert.deepEqual(calls[0].body.generation_config, { thinking_level: 'high' })
    assert.deepEqual(calls[0].body.response_format, { type: 'image', aspect_ratio: '1:4', image_size: '2K', background: 'transparent', mime_type: 'image/png' })
    const { ImageUploadService } = await import('../src/services/imageUploadService')
    const { resolveUploadsPath } = await import('../src/config/runtimePaths')
    const transparentSaved = resolveUploadsPath(ImageUploadService.getActiveFilePath(transparentRun.history!.composite_hash!)!)
    assert.equal(path.extname(transparentSaved), '.png', 'transparent background forces PNG instead of JPEG')

    // 2. Direct upscale (image-only, no prompt, no aspect_ratio, multi-output)
    calls.length = 0
    const up1 = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#112233' } }).png().toBuffer()
    const up2 = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#445566' } }).png().toBuffer()
    respond = () => Response.json({
      status: 'completed',
      steps: [{ type: 'model_output', content: [
        { type: 'image', mime_type: 'image/png', data: up1.toString('base64') },
        { type: 'image', mime_type: 'image/png', data: up2.toString('base64') },
      ] }],
    })
    const upscaleRun = await run({
      provider: 'gemini',
      task: 'upscale',
      references: [{ data_url: dataUrl }, { data_url: dataUrl }],
      image_size: '4K',
      imageSaveOptions: { format: 'png', resizeEnabled: true, maxPixels: 100 },
    })
    assert.equal(upscaleRun.error, null, String(upscaleRun.error))
    assert.deepEqual(calls[0].body.generation_config, { image_config: { task: 'upscale' } })
    assert.deepEqual(calls[0].body.response_format, { type: 'image', image_size: '4K' })
    assert.deepEqual(calls[0].body.input.map((part: { type: string }) => part.type), ['image', 'image'])
    const upscaleHistories = HistoryQueryRepository.findAll({ queue_job_id: upscaleRun.jobId })
    assert.equal(upscaleHistories.length, 2, 'each upscaled output gets its own history row')
    const upSavedMeta = await sharp(resolveUploadsPath(ImageUploadService.getActiveFilePath(upscaleHistories[0].composite_hash!)!)).metadata()
    assert.deepEqual([upSavedMeta.width, upSavedMeta.height], [48, 48], 'upscale disables resizeEnabled shrink')

    // 3. Hard mask editing (annotations + PNG mask dimension/polarity checks)
    const basePng = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#224466' } }).png().toBuffer()
    const validMaskPng = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#ffffff' } }).png().toBuffer()
    const allBlackMaskPng = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#000000' } }).png().toBuffer()
    const wrongSizeMaskPng = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#ffffff' } }).png().toBuffer()
    const baseDataUrl = `data:image/png;base64,${basePng.toString('base64')}`
    const validMaskUrl = `data:image/png;base64,${validMaskPng.toString('base64')}`
    const badBlack = await run({ provider: 'gemini', task: 'mask_edit', prompt: 'edit mug', image: baseDataUrl, mask: `data:image/png;base64,${allBlackMaskPng.toString('base64')}` })
    assert.match(String((badBlack.error as Error)?.message), /white/)
    assert.equal(badBlack.state?.providerSubmitState, 'none', 'pre-send 400 mask error is not marked possibly billed')
    const badDim = await run({ provider: 'gemini', task: 'mask_edit', prompt: 'edit mug', image: baseDataUrl, mask: `data:image/png;base64,${wrongSizeMaskPng.toString('base64')}` })
    assert.match(String((badDim.error as Error)?.message), /dimensions/)

    calls.length = 0
    const maskResult = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#aa5522' } }).png().toBuffer()
    respond = () => Response.json({
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'image', mime_type: 'image/png', data: maskResult.toString('base64') }] }],
    })
    const maskRun = await run({
      provider: 'gemini',
      task: 'mask_edit',
      prompt: 'replace mug with ceramic teapot',
      image: baseDataUrl,
      mask: validMaskUrl,
      image_size: '2K',
      thinking_level: 'medium',
    })
    assert.equal(maskRun.error, null, String(maskRun.error))
    assert.deepEqual(calls[0].body.response_modalities, ['text', 'image'])
    assert.deepEqual(calls[0].body.input[0].annotations, [{ type: 'image_metadata', reference_type: 'base_image' }])
    assert.deepEqual(calls[0].body.input[1].annotations, [{ type: 'image_metadata', reference_type: 'mask' }])
    assert.equal(calls[0].body.input[2].type, 'text')
    assert.deepEqual(calls[0].body.response_format, { type: 'image', image_size: '2K', mime_type: 'image/png' })

    // 4. Layer decomposition (multi-layer lossless PNGs, no background: transparent)
    calls.length = 0
    const layer0 = await sharp({ create: { width: 36, height: 36, channels: 3, background: '#102030' } }).png().toBuffer()
    const layer1 = await sharp({ create: { width: 36, height: 36, channels: 4, background: { r: 200, g: 40, b: 40, alpha: 0.4 } } }).png().toBuffer()
    const layer2 = await sharp({ create: { width: 36, height: 36, channels: 4, background: { r: 40, g: 200, b: 40, alpha: 0.7 } } }).png().toBuffer()
    respond = () => Response.json({
      status: 'completed',
      steps: [{ type: 'model_output', content: [
        { type: 'image', mime_type: 'image/png', data: layer0.toString('base64') },
        { type: 'image', mime_type: 'image/png', data: layer1.toString('base64') },
        { type: 'image', mime_type: 'image/png', data: layer2.toString('base64') },
      ] }],
    })
    const layerRun = await run({
      provider: 'gemini',
      task: 'layer_decomposition',
      prompt: 'Decompose into 3 layers',
      references: [{ data_url: dataUrl }],
      aspect_ratio: '1:1',
      image_size: '2K',
      thinking_level: 'high',
      imageSaveOptions: { format: 'jpeg', resizeEnabled: true, maxPixels: 100 },
    })
    assert.equal(layerRun.error, null, String(layerRun.error))
    assert.deepEqual(calls[0].body.response_format, { type: 'image', aspect_ratio: '1:1', image_size: '2K', mime_type: 'image/png' })
    const layerHistories = HistoryQueryRepository.findAll({ queue_job_id: layerRun.jobId })
    assert.equal(layerHistories.length, 3)
    for (const row of layerHistories) {
      const saved = resolveUploadsPath(ImageUploadService.getActiveFilePath(row.composite_hash!)!)
      assert.equal(path.extname(saved), '.png', 'all decomposed layers are saved as lossless PNG')
    }

    // 5. Layered SVG generation (PNG preview + sidecar .svg + sandboxed download + MCP artifact + cleanup)
    calls.length = 0
    const svgSource = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><text x="4" y="20">JAZZ</text></svg>'
    const svgPreview = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#cc7733' } }).png().toBuffer()
    respond = () => Response.json({
      status: 'completed',
      steps: [{ type: 'model_output', content: [
        { type: 'image', mime_type: 'image/svg+xml', data: Buffer.from(svgSource, 'utf8').toString('base64') },
        { type: 'image', mime_type: 'image/png', data: svgPreview.toString('base64') },
      ] }],
    })
    const svgRun = await run({
      provider: 'gemini',
      task: 'svg_layering',
      prompt: 'Jazz poster',
      aspect_ratio: '3:4',
      image_size: '2K',
      thinking_level: 'medium',
    })
    assert.equal(svgRun.error, null, String(svgRun.error))
    assert.deepEqual(calls[0].body.generation_config, { image_config: { task: 'svg_layering' }, thinking_level: 'medium' })
    assert.deepEqual(calls[0].body.response_modalities, ['text', 'image'])
    const svgHistory = svgRun.history!
    const svgMeta = parseImageApiSvgMetadata(svgHistory.metadata)
    assert.ok(svgMeta)
    const svgAbsPath = resolveImageApiSvgAbsolutePath(svgMeta)!
    assert.ok(svgAbsPath)
    assert.equal(fs.readFileSync(svgAbsPath, 'utf8'), svgSource)

    const svgArtifact = await McpArtifactService.createHistorySvgDescriptor(svgHistory.id!, 'http://127.0.0.1:1666')
    assert.equal(svgArtifact?.mime_type, 'image/svg+xml')
    assert.equal(svgArtifact?.file_name, svgMeta.file_name)

    main.db.prepare("UPDATE media_items SET postprocess_status = 'ready' WHERE composite_hash = ?").run(svgHistory.composite_hash)
    const server = express().use('/api/images', queryFileRoutes).listen(0)
    st.after(() => { server.close() })
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as import('node:net').AddressInfo
    const detailJson = await new Promise<any>((resolve, reject) => http.get(`http://127.0.0.1:${port}/api/images/${svgHistory.composite_hash}`, (response) => {
      let text = ''
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolve(JSON.parse(text)))
    }).on('error', reject))
    assert.equal(detailJson.data.svg_url, `/api/images/${svgHistory.composite_hash}/svg`)
    const svgHttp = await new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; body: string }>((resolve, reject) => http.get(`http://127.0.0.1:${port}${detailJson.data.svg_url}`, (response) => {
      let text = ''
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }))
    }).on('error', reject))
    assert.equal(svgHttp.status, 200)
    assert.match(String(svgHttp.headers['content-type']), /image\/svg\+xml/)
    assert.match(String(svgHttp.headers['content-disposition']), /attachment/)
    assert.match(String(svgHttp.headers['content-security-policy']), /sandbox/)
    assert.equal(svgHttp.headers['x-content-type-options'], 'nosniff')
    assert.equal(svgHttp.body, svgSource)

    await DeletionService.deleteGenerationHistoryWithFiles(svgHistory.id!)
    assert.equal(fs.existsSync(svgAbsPath), false, 'deleting history with files removes the sidecar SVG')

    // 6. WebP >16383px guard (8K 4:1 / 8:1 banners exceed libwebp's 16383px max dimension)
    const wideBanner = await sharp({ create: { width: 16384, height: 8, channels: 3, background: '#334455' } }).png().toBuffer()
    const savedBanner = await FileSaver.saveGeneratedImage(wideBanner, 'image_api', { format: 'webp', quality: 90 })
    assert.equal(savedBanner.mimeType, 'image/png', 'oversized >16383px WebP request safely falls back to PNG')
    assert.equal(savedBanner.width, 16384)

    // 7. Google Search grounding validation, Interactions API tools payload, and sanitized citation extraction
    assert.throws(() => parseImageApiGenerationRequest({
      provider: 'gemini', model: 'gemini-3.1-flash-lite-image', prompt: 'weather', google_search: 'web',
    }), /google_search/)
    assert.throws(() => parseImageApiGenerationRequest({
      provider: 'gemini', model: 'gemini-3-pro-image', prompt: 'weather', google_search: 'web_and_image',
    }), /google_search/)
    assert.throws(() => parseImageApiGenerationRequest({
      provider: 'gemini', model: 'gemini-nano-banana-3', task: 'upscale', references: [{ data_url: dataUrl }], google_search: 'web',
    }), /upscale/)
    assert.equal(parseImageApiGenerationRequest({
      provider: 'gemini', model: 'gemini-3-pro-image', prompt: 'weather', google_search: 'web',
    }).google_search, 'web')
    assert.equal(parseImageApiGenerationRequest({
      provider: 'gemini', model: 'gemini-nano-banana-3', prompt: 'weather', google_search: 'off',
    }).google_search, undefined, 'off is omitted from normalized payload')

    calls.length = 0
    const groundedPng = await sharp({ create: { width: 24, height: 24, channels: 3, background: '#225588' } }).png().toBuffer()
    respond = () => Response.json({
      status: 'completed',
      steps: [
        { type: 'google_search_call', arguments: { queries: ['Seoul 5 day weather forecast'] } },
        {
          type: 'google_search_result',
          result: [
            { title: 'KMA Weather', url: 'https://weather.example.com/seoul' },
            { title: 'Blocked XSS', url: 'javascript:alert(1)' },
          ],
        },
        {
          type: 'model_output',
          content: [
            {
              type: 'text',
              text: 'Generated weather chart.',
              annotations: [
                { type: 'url_citation', title: 'Seoul Forecast', url: 'https://forecast.example.com/5day' },
                { type: 'url_citation', title: 'Duplicate', url: 'https://weather.example.com/seoul' },
              ],
            },
            { type: 'image', mime_type: 'image/png', data: groundedPng.toString('base64') },
          ],
        },
      ],
    })
    const groundedRun = await run({
      provider: 'gemini',
      model: 'gemini-nano-banana-3',
      prompt: 'Seoul 5-day weather forecast chart',
      aspect_ratio: '16:9',
      image_size: '2K',
      google_search: 'web_and_image',
    })
    assert.equal(groundedRun.error, null, String(groundedRun.error))
    assert.deepEqual(calls[0].body.tools, [{ type: 'google_search', search_types: ['web_search', 'image_search'] }])
    const groundedHistory = groundedRun.history!
    main.db.prepare("UPDATE media_items SET postprocess_status = 'ready' WHERE composite_hash = ?").run(groundedHistory.composite_hash)
    const groundedDetail = await new Promise<any>((resolve, reject) => http.get(`http://127.0.0.1:${port}/api/images/${groundedHistory.composite_hash}`, (response) => {
      let text = ''
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => resolve(JSON.parse(text)))
    }).on('error', reject))
    assert.deepEqual(groundedDetail.data.grounding, {
      queries: ['Seoul 5 day weather forecast'],
      sources: [
        { title: 'KMA Weather', url: 'https://weather.example.com/seoul' },
        { title: 'Seoul Forecast', url: 'https://forecast.example.com/5day' },
      ],
    }, 'grounding exposes queries and sanitized http(s) citation URLs only')

    calls.length = 0
    const webOnlyRun = await run({
      provider: 'gemini',
      model: 'gemini-3-pro-image',
      prompt: 'Stock chart',
      aspect_ratio: '16:9',
      image_size: '1K',
      google_search: 'web',
    })
    assert.equal(webOnlyRun.error, null, String(webOnlyRun.error))
    assert.deepEqual(calls[0].body.tools, [{ type: 'google_search' }])
  })
})

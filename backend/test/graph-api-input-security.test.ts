import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase, db } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb } from '../src/database/userSettingsDb'
import { runtimePaths } from '../src/config/runtimePaths'
import { invalidateConfiguredAuthCache } from '../src/services/auth/sessionAccess'
import { prepareComfyPromptData } from '../src/services/prepareComfyPromptData'
import { storeQueueInputBuffer } from '../src/services/generation-queue/queueInputStore'
import { storeWorkflowInputAssetFile } from '../src/services/workflowInputAssetStore'
import { createTrustedGraphMedia } from '../src/services/graph-workflow-executor/trustedGraphMedia'
import { executeApiRequestNode, executeBase64EncodeNode } from '../src/services/graph-workflow-executor/system-api-operations'
import { resolveFinalResultPromotionCandidate } from '../src/services/graph-workflow-executor/final-result-promotion'
import { executeLoadImageFromReference } from '../src/services/graph-workflow-executor/system-reference-operations'
import { executeFindSimilarImages } from '../src/services/graph-workflow-executor/system-image-analysis-operations'
import { ImageSimilarityService } from '../src/services/imageSimilarity'
import sharp from 'sharp'

test('graph API inputs never read request paths and resolve only stored references', { timeout: 60000 }, async (t) => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  const auth = getAuthDb()
  auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('admin', 'unused', 'admin')").run()
  invalidateConfiguredAuthCache()
  // Nodes do not check the runner, so an account without any right is enough throughout.
  const runnerId = Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('api-runner', 'unused', 'guest')").run().lastInsertRowid)
  t.after(async () => {
    auth.close()
    closeUserSettingsDb()
    closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
  })

  const secret = path.join(runtimePaths.basePath, 'private-server.png')
  const secretBytes = Buffer.from('server private bytes')
  await fs.promises.writeFile(secret, secretBytes)
  const controller = new AbortController()
  const context = { executionId: 1, workflow: { id: 1 }, requestedByAccountId: runnerId, signal: controller.signal, getAbortReason: () => null } as any
  const node = { id: 'api' } as any
  const module = { name: 'api' } as any
  let body: unknown
  let fetches = 0
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    fetches += 1
    if (init?.body instanceof FormData) {
      const values: Record<string, string> = {}
      for (const [key, value] of init.body.entries()) {
        values[key] = typeof value === 'string' ? value : `data:${value.type};base64,${Buffer.from(await value.arrayBuffer()).toString('base64')}`
      }
      body = values
    } else {
      body = JSON.parse(String(init?.body))
    }
    throw new Error('fetch reached')
  })
  const runApi = (payload: unknown) => executeApiRequestNode(context, node, module, {
    url: 'http://127.0.0.1:1', method: 'POST', body_mode: 'json', payload,
  })
  for (const key of ['storagePath', 'storage_path', 'outputPath', 'output_path', 'originalFilePath', 'original_file_path', 'imagePath', 'image_path', 'filePath', 'file_path']) {
    await assert.rejects(runApi({ nested: [{ [key]: secret }] }), /경로/, key)
    await assert.rejects(executeBase64EncodeNode(context, node, module, { value: { [key]: secret } }), /경로/, key)
  }
  assert.equal(fetches, 0)
  assert.equal(resolveFinalResultPromotionCandidate({ type: 'json', value: { outputPath: secret, mimeType: 'image/png' } } as any).shouldPromote, false)

  await t.test('a bare string image is data, never a server path', async (sub) => {
    const originalRead = fs.promises.readFile.bind(fs.promises)
    sub.mock.method(fs.promises, 'readFile', async (...args: Parameters<typeof fs.promises.readFile>) => {
      if (String(args[0]) === secret) throw new Error('unexpected private file read')
      return originalRead(...args)
    })
    await assert.rejects(runApi({ image: secret }), /fetch reached/)
    assert.deepEqual(body, { image: secret })
    let upload: Buffer | undefined
    const comfy = { uploadInputImage: async (_name: string, value: Buffer) => { upload = value; return 'input.png' } } as any
    await prepareComfyPromptData(comfy, [{ id: 'image', label: 'image', jsonPath: '1.inputs.image', type: 'image' }], { image: secret })
    assert.ok(Buffer.isBuffer(upload))
    assert.notDeepEqual(upload, secretBytes)
  })

  const bytes = Buffer.from('trusted input bytes')
  const temp = path.join(runtimePaths.basePath, 'asset.tmp')
  await fs.promises.writeFile(temp, bytes)
  const asset = storeWorkflowInputAssetFile(temp, { fileName: 'input.png', mimeType: 'image/png', bytes: bytes.length })
  const queue = storeQueueInputBuffer(bytes, { fileName: 'input.png', mimeType: 'image/png' })
  const graphFile = path.join(runtimePaths.basePath, 'graph-output.png')
  await fs.promises.writeFile(graphFile, bytes)
  const graph = createTrustedGraphMedia(graphFile, 'output.png', 'image/png')
  const hash = 'b'.repeat(48)
  await fs.promises.mkdir(runtimePaths.uploadsDir, { recursive: true })
  const libraryFile = path.join(runtimePaths.uploadsDir, 'library.png')
  await fs.promises.writeFile(libraryFile, bytes)
  const folder = (db.prepare('SELECT id FROM watched_folders ORDER BY id LIMIT 1').get() as { id: number }).id
  db.prepare('INSERT INTO media_metadata (composite_hash) VALUES (?)').run(hash)
  db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, mime_type) VALUES (?, ?, ?, ?, 'image/png')").run(hash, libraryFile, folder, bytes.length)
  const expected = `data:image/png;base64,${bytes.toString('base64')}`
  for (const input of [asset, queue, graph, { composite_hash: hash }, expected]) {
    await assert.rejects(runApi({ image: input }), /fetch reached/)
    assert.deepEqual(body, { image: expected })
  }
  await assert.rejects(runApi({ imagePath: expected }), /fetch reached/)
  assert.deepEqual(body, { imagePath: expected })

  await t.test('library reference outputs carry no server path and wire into an API node', async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#3366cc' } }).png().toBuffer()
    const pngHash = 'c'.repeat(48)
    const pngFile = path.join(runtimePaths.uploadsDir, 'similar.png')
    await fs.promises.writeFile(pngFile, png)
    const { perceptualHash } = await ImageSimilarityService.generateCompositeHash(pngFile)
    db.prepare('INSERT INTO media_metadata (composite_hash, perceptual_hash) VALUES (?, ?)').run(pngHash, perceptualHash)
    db.prepare("INSERT INTO image_files (composite_hash, original_file_path, folder_id, file_size, mime_type) VALUES (?, ?, ?, ?, 'image/png')").run(pngHash, pngFile, folder, png.length)
    const pngDataUrl = `data:image/png;base64,${png.toString('base64')}`
    const graphContext = { ...context, artifactsByNode: new Map(), workflow: { id: 1, graph: { nodes: [], edges: [] } } }
    await executeLoadImageFromReference(graphContext, { id: 'ref' } as any, module, { composite_hash: pngHash })
    await executeFindSimilarImages(graphContext, { id: 'similar' } as any, module, { image: pngDataUrl })
    const imageRef = graphContext.artifactsByNode.get('ref').image_ref.value
    const matches = graphContext.artifactsByNode.get('similar').matches.value
    for (const value of [imageRef, matches]) assert.ok(!JSON.stringify(value).includes('similar.png'), JSON.stringify(value))

    await assert.rejects(runApi({ image: imageRef }), /fetch reached/)
    assert.deepEqual(body, { image: pngDataUrl })
    await assert.rejects(runApi({ matches }), /fetch reached/)
    assert.deepEqual((body as any).matches.items, [pngDataUrl])
  })
})

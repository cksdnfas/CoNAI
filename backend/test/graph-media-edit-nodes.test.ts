import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { after, before, mock, test } from 'node:test'
import sharp from 'sharp'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase, db } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { AuthPermissionGroup } from '../src/models/AuthPermissionGroup'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { visionWorker } from '../src/services/aiWorker/aiVisionService'
import { invalidateConfiguredAuthCache } from '../src/services/auth/sessionAccess'
import { MediaPostprocessCoordinator } from '../src/services/background-media/mediaPostprocessCoordinator'
import { skippedStage } from '../src/services/background-media/mediaProcessingTypes'
import { BackgroundQueueService } from '../src/services/backgroundQueue'
import { requestGraphExecutionAbort } from '../src/services/graph-workflow-executor/execution-abort'
import { assertRunnerInputsAllowed } from '../src/services/graph-workflow-executor/graphRunRules'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'
import { settingsService } from '../src/services/settingsService'
import { probeVideo } from '../src/services/sprite/spriteFfmpeg'
import { findLibraryMedia } from '../src/services/sprite/spriteLibrary'
import { ingestWorkflowInputMedia } from '../src/services/workflowInputImages'

/** Server media nodes: each edits the media it is given and puts out a new library item a final result points at. */

type Edge = [source: string, sourcePort: string, target: string, targetPort: string]
type Nodes = Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>

const ffmpeg = createRequire(__filename)('ffmpeg-static') as string
const fixtures = path.join(scratchDir, 'media-edit-fixtures')
let longVideo = { composite_hash: '' }
let shortVideo = { composite_hash: '' }
let square = { composite_hash: '' }
// libvips keeps opened files cached, which on Windows blocks removing them.
sharp.cache(false)

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

function graphOf(nodes: Nodes, edges: Edge[], runInputs: string[] = []) {
  const graphNodes = Object.entries(nodes).map(([id, [operationKey, input_values]]) => ({ id, module_id: moduleIdOf(operationKey), position: { x: 0, y: 0 }, input_values: input_values ?? {} }))
  return {
    nodes: graphNodes,
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
    metadata: {
      exposed_inputs: runInputs.map((key) => {
        const [nodeId, portKey] = key.split('.')
        const node = graphNodes.find((candidate) => candidate.id === nodeId)!
        return { id: key, node_id: nodeId, port_key: portKey, label: portKey, data_type: portKey, required: true, module_id: node.module_id, direction: 'input' }
      }),
    },
  } as never
}

async function run(nodes: Nodes, edges: Edge[]) {
  const workflowId = GraphWorkflowModel.create({ name: `media edit ${Date.now()}`, graph: graphOf(nodes, edges) })
  const result = await GraphWorkflowExecutor.execute(workflowId, {}).catch((error: Error) => ({ executionId: 0, error }))
  if ('error' in result) return { status: 'failed', error_message: result.error.message, outputList: [] as Array<Record<string, any>> }
  const row = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as
    { status: string; error_message: string | null; outputs: string | null }
  return { ...row, outputList: JSON.parse(row.outputs ?? '[]') as Array<Record<string, any>> }
}

/** The library file of a run's only final result. */
function resultFile(result: Awaited<ReturnType<typeof run>>) {
  assert.equal(result.status, 'completed', result.error_message ?? '')
  const [output] = result.outputList
  assert.equal(typeof output?.composite_hash, 'string', JSON.stringify(output))
  const media = findLibraryMedia(output.composite_hash)
  assert.ok(media, 'the result is a library item')
  return media
}

const libraryFileCount = () => db.prepare('SELECT COUNT(*) FROM image_files').pluck().get() as number

function makeVideo(name: string, source: string) {
  const file = path.join(fixtures, name)
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, '-pix_fmt', 'yuv420p', file])
  return ingestWorkflowInputMedia(fs.readFileSync(file), 'video')
}

before(async () => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeApiGenerationDb()
  // Metadata extraction and tagging run in the background and would outlive the databases this file closes.
  mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  mock.method(MediaPostprocessCoordinator, 'triggerAutoTagProcessing', () => skippedStage('auto-tag', 'test'))
  const settings = settingsService.loadSettings()
  mock.method(settingsService, 'loadSettings', () => ({ ...settings, tagger: { ...settings.tagger, enabled: false } }))

  fs.mkdirSync(fixtures, { recursive: true })
  longVideo = await makeVideo('long.mp4', 'testsrc=size=64x48:rate=10:duration=2')
  shortVideo = await makeVideo('short.mp4', 'testsrc2=size=64x48:rate=10:duration=1')
  // A white square with a red block at (8, 8)-(24, 24).
  const red = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#ff0000' } }).png().toBuffer()
  square = await ingestWorkflowInputMedia(await sharp({ create: { width: 64, height: 64, channels: 3, background: '#ffffff' } }).composite([{ input: red, left: 8, top: 8 }]).png().toBuffer(), 'image')
})

after(async () => {
  mock.restoreAll()
  getAuthDb().close()
  closeApiGenerationDb()
  closeUserSettingsDb()
  closeDatabase()
  await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
})

test('video frame: the first and last frames of a library video are new images of its size', async () => {
  const frame = (position: string) => run(
    { clip: ['system.constant_video', { video: longVideo }], frame: ['system.video_frame', { position }], final: ['system.final_result'] },
    [['clip', 'video', 'frame', 'video'], ['frame', 'image', 'final', 'value']],
  )
  const first = resultFile(await frame('first'))
  const last = resultFile(await frame('last'))
  for (const media of [first, last]) {
    assert.equal(media.mimeType, 'image/png')
    const { width, height } = await sharp(media.filePath).metadata()
    assert.deepEqual([width, height], [64, 48])
  }
  assert.notEqual(first.compositeHash, last.compositeHash, 'the test pattern moves, so the frames differ')
  assert.notEqual(first.compositeHash, longVideo.composite_hash)

  const late = await run(
    { clip: ['system.constant_video', { video: longVideo }], frame: ['system.video_frame', { position: 'seconds', seconds: 5 }] },
    [['clip', 'video', 'frame', 'video']],
  )
  assert.equal(late.status, 'failed')
  assert.match(late.error_message ?? '', /past the end/)
})

test('image size and format: resize 64x64 to a 32x32 WebP, crop, and scale', async () => {
  const edit = (values: Record<string, unknown>) => run(
    { image: ['system.constant_image', { image: square }], edit: ['system.image_resize', values], final: ['system.final_result'] },
    [['image', 'image', 'edit', 'image'], ['edit', 'image', 'final', 'value']],
  )
  const webp = resultFile(await edit({ width: 32, height: 32, format: 'webp' }))
  assert.equal(webp.mimeType, 'image/webp')
  assert.deepEqual(await sharp(webp.filePath).metadata().then(({ width, height, format }) => [width, height, format]), [32, 32, 'webp'])

  const cropped = resultFile(await edit({ crop_x: 8, crop_y: 8, crop_width: 16, crop_height: 16 }))
  const { data, info } = await sharp(cropped.filePath).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height], [16, 16])
  assert.ok(data[0] > 200 && data[1] < 50 && data[2] < 50, 'the crop is the red block')

  const scaled = resultFile(await edit({ scale: 0.25, format: 'jpeg' }))
  assert.deepEqual(await sharp(scaled.filePath).metadata().then(({ width, height, format }) => [width, height, format]), [16, 16, 'jpeg'])
})

test('video trim yields a shorter video, and its output feeds a frame node while still being processed', async () => {
  const trimmed = resultFile(await run(
    { clip: ['system.constant_video', { video: longVideo }], trim: ['system.video_trim', { start: 0.5, end: 1.2 }], final: ['system.final_result'] },
    [['clip', 'video', 'trim', 'video'], ['trim', 'video', 'final', 'value']],
  ))
  assert.equal(trimmed.mimeType, 'video/mp4')
  const { duration } = await probeVideo(trimmed.filePath)
  assert.ok(Math.abs(duration - 0.7) < 0.15, `trimmed to ${duration}s`)

  // A fresh library video stays "pending" until its background pass; the next node must not wait for or refuse it.
  const frame = resultFile(await run(
    { clip: ['system.constant_video', { video: longVideo }], trim: ['system.video_trim', { start: 0.5 }], frame: ['system.video_frame', { position: 'last' }], final: ['system.final_result'] },
    [['clip', 'video', 'trim', 'video'], ['trim', 'video', 'frame', 'video'], ['frame', 'image', 'final', 'value']],
  ))
  assert.equal(frame.mimeType, 'image/png')

  const backwards = await run(
    { clip: ['system.constant_video', { video: longVideo }], trim: ['system.video_trim', { start: 1.5, end: 1 }] },
    [['clip', 'video', 'trim', 'video']],
  )
  assert.equal(backwards.status, 'failed')
  assert.match(backwards.error_message ?? '', /끝 초가 시작 초보다 커야 해/)
})

test('video concat joins its linked videos in order into one longer video', async () => {
  const joined = resultFile(await run(
    {
      a: ['system.constant_video', { video: longVideo }], b: ['system.constant_video', { video: shortVideo }],
      join: ['system.video_concat'], final: ['system.final_result'],
    },
    [['a', 'video', 'join', 'videos'], ['b', 'video', 'join', 'videos'], ['join', 'video', 'final', 'value']],
  ))
  const { duration } = await probeVideo(joined.filePath)
  assert.ok(duration > 2.7 && duration < 3.3, `joined to ${duration}s`)

  const single = await run({ a: ['system.constant_video', { video: longVideo }], join: ['system.video_concat'] }, [['a', 'video', 'join', 'videos']])
  assert.equal(single.status, 'failed')
  assert.match(single.error_message ?? '', /2개 이상/)
})

/** Answer the AI runtime probe as if LaMa's packages were installed; every other process runs for real. */
function fakeAiRuntime(t: { mock: typeof mock }) {
  const spawn = childProcess.spawn
  t.mock.method(childProcess, 'spawn', ((command: string, args: string[], options: unknown) => {
    if (!args?.some((arg) => String(arg).endsWith('ai_runtime_probe.py'))) return spawn(command, args, options as never)
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true, pid: 0, exitCode: 0 })
    queueMicrotask(() => {
      child.stdout.end(JSON.stringify({
        ok: true, python: '3.11', torch: '2.0', torchCuda: null, cudaAvailable: false, devices: [], archList: [], gpuSupported: null, gpuComputeOk: null,
        packages: { torch: '2.0', 'huggingface-hub': '0.20', pillow: '10', numpy: '1.26' }, error: null,
      }) + '\n')
      child.stdout.once('end', () => child.emit('close', 0, null))
    })
    return child as never
  }) as never)
  t.mock.method(visionWorker, 'touch', () => {})
}

test('AI erase sends the image and its mask to the local LaMa worker and keeps what it paints', async (t) => {
  fakeAiRuntime(t)
  const requests: Array<{ op: string; device: unknown; signal: boolean }> = []
  t.mock.method(visionWorker, 'request', (async (op: string, payload: Record<string, string>, options?: { signal?: AbortSignal }) => {
    requests.push({ op, device: payload.device, signal: options?.signal instanceof AbortSignal })
    // Stand-in for the model: the inverted picture, same size.
    await sharp(payload.image).negate({ alpha: false }).png().toFile(payload.output)
    return { width: 64, height: 64, device: 'cpu' }
  }) as never)
  // A mask is set on the node itself (no image output links into a mask port).
  const mask = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#000000' } }).png().toBuffer()
  const erased = resultFile(await run(
    {
      image: ['system.constant_image', { image: square }],
      erase: ['system.ai_erase', { mask: `data:image/png;base64,${mask.toString('base64')}` }], final: ['system.final_result'],
    },
    [['image', 'image', 'erase', 'image'], ['erase', 'image', 'final', 'value']],
  ))
  assert.deepEqual(requests, [{ op: 'inpaint', device: 'cpu', signal: true }])
  const { data, info } = await sharp(erased.filePath).raw().toBuffer({ resolveWithObject: true })
  assert.deepEqual([info.width, info.height], [64, 64])
  assert.deepEqual([...data.subarray(0, 3)], [0, 0, 0], 'the white corner came back inverted: the worker output was saved')
})

test('cancelling a run stops the AI erase in the worker and saves nothing', async (t) => {
  fakeAiRuntime(t)
  let started!: () => void
  const waiting = new Promise<void>((resolve) => { started = resolve })
  t.mock.method(visionWorker, 'request', ((_op: string, _payload: unknown, options?: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true })
    started()
  })) as never)
  const before = libraryFileCount()
  const pending = run(
    { image: ['system.constant_image', { image: square }], erase: ['system.ai_erase', { mask: square }], final: ['system.final_result'] },
    [['image', 'image', 'erase', 'image'], ['erase', 'image', 'final', 'value']],
  )
  await Promise.race([waiting, pending.then((result) => assert.fail(`the run ended first: ${result.status} ${result.error_message}`))])
  const executionId = getUserSettingsDb().prepare("SELECT id FROM graph_executions WHERE status = 'running' ORDER BY id DESC").pluck().get() as number
  assert.ok(requestGraphExecutionAbort(executionId, { kind: 'user_cancel' }))
  const result = await pending
  assert.equal(result.status, 'cancelled')
  assert.deepEqual(result.outputList, [])
  assert.equal(libraryFileCount(), before, 'no new library item')
})

test('cancelling a run stops a running ffmpeg edit and saves nothing', async (t) => {
  const spawn = childProcess.spawn
  let killed = false
  let started!: () => void
  const encoding = new Promise<void>((resolve) => { started = resolve })
  // The trim's encode never finishes on its own; only a kill ends it.
  t.mock.method(childProcess, 'spawn', ((command: string, args: string[], options: unknown) => {
    if (!args?.some((arg) => String(arg).endsWith(`clip.mp4`))) return spawn(command, args, options as never)
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(),
      kill: () => { killed = true; queueMicrotask(() => child.emit('close', null, 'SIGKILL')); return true },
    })
    started()
    return child as never
  }) as never)
  const before = libraryFileCount()
  const pending = run(
    { clip: ['system.constant_video', { video: longVideo }], trim: ['system.video_trim', { start: 0.2, end: 1 }], final: ['system.final_result'] },
    [['clip', 'video', 'trim', 'video'], ['trim', 'video', 'final', 'value']],
  )
  await Promise.race([encoding, pending.then((result) => assert.fail(`the run ended first: ${result.status} ${result.error_message}`))])
  const executionId = getUserSettingsDb().prepare("SELECT id FROM graph_executions WHERE status = 'running' ORDER BY id DESC").pluck().get() as number
  assert.ok(requestGraphExecutionAbort(executionId, { kind: 'user_cancel' }))
  const result = await pending
  assert.equal(result.status, 'cancelled', result.error_message ?? '')
  assert.ok(killed, 'ffmpeg was stopped')
  assert.equal(libraryFileCount(), before, 'no new library item')
})

test('a runner picks a library video for a media node only when they may read the library', () => {
  getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('media-edit-admin', 'unused', 'admin')").run()
  const accountId = Number(getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('media-edit-guest', 'unused', 'guest')").run().lastInsertRowid)
  AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: 'media-edit-guest', permissionKeys: ['page.generation.view'] }).id, accountId)
  invalidateConfiguredAuthCache()
  const graph = graphOf({ frame: ['system.video_frame'] }, [], ['frame.video'])
  assert.throws(() => assertRunnerInputsAllowed(graph, { 'frame.video': longVideo }, { requester: { accountId, accountType: null } }), { name: 'GraphRunInputError' })
})

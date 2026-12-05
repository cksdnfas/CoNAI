import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { after, before, mock, test } from 'node:test'
import express from 'express'
import { getModulePortCompatibility } from '@conai/shared'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeAudioDb, closeAudioDb, getAudioDb } from '../src/database/audioDb'
import { initializeDatabase, closeDatabase, db } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../src/database/userSettingsBuiltinModuleDefinitionData'
import { AuthPermissionGroup } from '../src/models/AuthPermissionGroup'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { graphWorkflowRoutes } from '../src/routes/graphWorkflows'
import { invalidateConfiguredAuthCache } from '../src/services/auth/sessionAccess'
import { AUDIO_GENERATION_TAB_PROJECT_NAME, WORKFLOW_INPUT_AUDIO_PROJECT_NAME, storeWorkflowInputAudio } from '../src/services/audio/audioGenerationOutputs'
import { createAudioProject, importAudioUpload } from '../src/services/audio/audioService'
import { BackgroundQueueService } from '../src/services/backgroundQueue'
import { promoteFinalResultArtifactToGenerationHistory } from '../src/services/graph-workflow-executor/final-result-promotion'
import { assertRunnerInputsAllowed } from '../src/services/graph-workflow-executor/graphRunRules'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'
import { ingestWorkflowInputMedia, isOwnInputImage, withInputImageGrant } from '../src/services/workflowInputImages'

/**
 * Video and audio value nodes: their values are library items picked or uploaded, a run input sets them, and a final
 * result keeps a sound in the audio library (生成 탭 project) by reference instead of copying it into the run record.
 */

type Edge = [source: string, sourcePort: string, target: string, targetPort: string]

const ffmpeg = createRequire(__filename)('ffmpeg-static') as string
const fixtures = path.join(scratchDir, 'media-fixtures')
let soundFile = ''
let videoFile = ''
let guest = 0
let other = 0
let account = 0
let origin = ''
let server: http.Server

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

function graphOf(nodes: Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>, edges: Edge[], runInputs: string[] = []) {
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

async function run(nodes: Parameters<typeof graphOf>[0], edges: Edge[], runtimeInputValues?: Record<string, unknown>) {
  const graph = graphOf(nodes, edges, Object.keys(runtimeInputValues ?? {}))
  const workflowId = GraphWorkflowModel.create({ name: 'media constants', graph })
  const result = await GraphWorkflowExecutor.execute(workflowId, { runtimeInputValues })
  const row = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as
    { status: string; error_message: string | null; outputs: string | null }
  return { ...row, outputList: JSON.parse(row.outputs ?? '[]') as Array<Record<string, unknown>> }
}

const candidateRows = (projectName?: string) => getAudioDb().prepare(`
  SELECT c.id, c.origin FROM audio_candidates c JOIN audio_groups g ON g.id = c.group_id JOIN audio_projects p ON p.id = g.project_id
  WHERE (? IS NULL OR p.name = ?) ORDER BY c.created_at`).all(projectName ?? null, projectName ?? null) as Array<{ id: string; origin: string }>

/** A staged copy, since an upload consumes its file. */
function staged(source: string) {
  const copy = path.join(fixtures, `staged-${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(source)}`)
  fs.copyFileSync(source, copy)
  return copy
}

function createAccount(name: string, permissionKeys: string[]) {
  const id = Number(getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', 'guest')").run(name).lastInsertRowid)
  AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name, permissionKeys }).id, id)
  return id
}

before(async () => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeApiGenerationDb()
  initializeAudioDb()
  // Metadata extraction runs in the background and would outlive the databases this file closes.
  mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('media-admin', 'unused', 'admin')").run()
  guest = createAccount('media-guest', ['page.generation.view', 'files.attach'])
  other = createAccount('media-other', [])
  invalidateConfiguredAuthCache()

  fs.mkdirSync(fixtures, { recursive: true })
  soundFile = path.join(fixtures, 'tone.flac')
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-ac', '1', '-ar', '22050', soundFile])
  videoFile = path.join(fixtures, 'clip.mp4')
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=0.5', '-pix_fmt', 'yuv420p', videoFile])

  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    Object.assign(req, { session: { authenticated: true, accountId: account, accountType: 'guest' } })
    next()
  })
  app.use('/api/graph-workflows', graphWorkflowRoutes)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/graph-workflows`
})

after(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  mock.restoreAll()
  getAuthDb().close()
  closeAudioDb()
  closeApiGenerationDb()
  closeUserSettingsDb()
  closeDatabase()
  await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
})

test('an uploaded sound in an audio node reaches the final result as that same candidate, not a copy in 생성 탭', async () => {
  const uploaded = await storeWorkflowInputAudio(staged(soundFile), 'tone.flac', null)
  assert.deepEqual(candidateRows(WORKFLOW_INPUT_AUDIO_PROJECT_NAME).map((row) => row.id), [uploaded.id])
  const generatedBefore = candidateRows(AUDIO_GENERATION_TAB_PROJECT_NAME).length

  const result = await run({ sound: ['system.constant_audio', { audio: { audio_candidate_id: uploaded.id } }], final: ['system.final_result'] }, [['sound', 'audio', 'final', 'value']])
  assert.equal(result.status, 'completed', result.error_message ?? '')
  const [output] = result.outputList
  assert.equal(output.audio_candidate_id, uploaded.id)
  assert.equal(output.type, 'audio')
  assert.equal(output.value, undefined, 'the run record keeps the reference, not the sound')
  assert.equal(output.error, undefined)
  assert.deepEqual(candidateRows(WORKFLOW_INPUT_AUDIO_PROJECT_NAME).map((row) => row.id), [uploaded.id])
  assert.equal(candidateRows(AUDIO_GENERATION_TAB_PROJECT_NAME).length, generatedBefore, 'no copy in 생성 탭')
})

test('a sound picked from another project passes through without a copy', async () => {
  const project = createAudioProject({ name: 'Elsewhere' }, null)
  const picked = await importAudioUpload({ projectId: project.id }, staged(soundFile), 'picked.flac', null)
  const before = candidateRows().length

  const result = await run({ sound: ['system.constant_audio', { audio: { audio_candidate_id: picked.id } }], final: ['system.final_result'] }, [['sound', 'audio', 'final', 'value']])
  assert.equal(result.status, 'completed', result.error_message ?? '')
  assert.equal(result.outputList[0].audio_candidate_id, picked.id)
  assert.equal(candidateRows().length, before, 'no new candidate anywhere')

  await assert.rejects(run({ sound: ['system.constant_audio', { audio: { audio_candidate_id: '00000000-0000-4000-8000-000000000000' } }] }, []), /후보를 찾을 수 없어/)
})

test('a sound file that is not a candidate yet becomes one generated candidate of 생성 탭, once per run and node', async () => {
  const runFile = path.join(fixtures, 'node-output.flac')
  fs.copyFileSync(soundFile, runFile)
  const params = {
    executionId: 4242, workflowId: 1, workflowName: 'sound maker', finalNodeId: 'final', sourceNodeId: 'maker', sourcePortKey: 'audio',
    sourceArtifact: { type: 'audio' as const, value: { mimeType: 'audio/flac' }, storagePath: runFile, metadata: { mimeType: 'audio/flac' } },
    owner: { requested_by_account_id: null, requested_by_account_type: null },
  }
  const before = candidateRows(AUDIO_GENERATION_TAB_PROJECT_NAME).length
  const first = await promoteFinalResultArtifactToGenerationHistory(params)
  const again = await promoteFinalResultArtifactToGenerationHistory(params)
  assert.ok('audioCandidateId' in first && typeof first.audioCandidateId === 'string')
  assert.equal('audioCandidateId' in again && again.audioCandidateId, first.audioCandidateId, 'a retried final result does not store it twice')
  const rows = candidateRows(AUDIO_GENERATION_TAB_PROJECT_NAME)
  assert.equal(rows.length, before + 1)
  assert.equal(rows.find((row) => row.id === first.audioCandidateId)?.origin, 'generated')
  assert.ok(fs.existsSync(runFile), 'the run file stays for later nodes')

  // A ComfyUI sound names its candidate in the executor's metadata: pointed at, never stored again.
  const comfy = await promoteFinalResultArtifactToGenerationHistory({ ...params, executionId: 4243, sourceArtifact: { ...params.sourceArtifact, metadata: { mimeType: 'audio/flac', audioCandidateId: first.audioCandidateId } } })
  assert.equal('audioCandidateId' in comfy && comfy.audioCandidateId, first.audioCandidateId)
  assert.equal(candidateRows(AUDIO_GENERATION_TAB_PROJECT_NAME).length, before + 1)
})

test('a video run input resolves to the library video, which the final result points at', async () => {
  const ref = await ingestWorkflowInputMedia(fs.readFileSync(videoFile), 'video')
  assert.deepEqual(await ingestWorkflowInputMedia(fs.readFileSync(videoFile), 'video'), ref, 'the same video is reused, not copied again')

  const result = await run(
    { clip: ['system.constant_video'], final: ['system.final_result'] },
    [['clip', 'video', 'final', 'value']],
    { 'clip.video': ref },
  )
  assert.equal(result.status, 'completed', result.error_message ?? '')
  const [output] = result.outputList
  assert.equal(output.type, 'video')
  assert.equal(output.composite_hash, ref.composite_hash)
  assert.equal(output.value, undefined)

  await assert.rejects(run({ clip: ['system.constant_video', { video: { composite_hash: 'f'.repeat(48) } }] }, []), /영상 노드/)
})

test('the library video node puts out a video port', async () => {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((candidate) => candidate.internalFixedValues.operation_key === 'system.random_video_from_library')
  assert.equal((definition?.outputPorts as Array<{ key: string; data_type: string }>).find((port) => port.key === 'video')?.data_type, 'video')
  // Saved links from it into "anything" and video inputs stay valid.
  assert.equal(getModulePortCompatibility('video', 'any'), 'exact')
  assert.equal(getModulePortCompatibility('video', 'video'), 'exact')

  const { composite_hash } = await ingestWorkflowInputMedia(fs.readFileSync(videoFile), 'video')
  // The background metadata pass is stubbed here; a picked video must be one that pass has finished.
  db.prepare("UPDATE media_metadata SET postprocess_status = 'ready'").run()

  const result = await run({ random: ['system.random_video_from_library'], final: ['system.final_result'] }, [['random', 'video', 'final', 'value']])
  assert.equal(result.status, 'completed', result.error_message ?? '')
  assert.equal(result.outputList[0].type, 'video')
  assert.equal(result.outputList[0].composite_hash, composite_hash)
})

test('a runner brings a sound only by reading the library or as their own upload', async () => {
  const graph = graphOf({ sound: ['system.constant_audio'] }, [], ['sound.audio'])
  const sound = { audio_candidate_id: '0b0f0c4e-6f1a-4c39-9d36-3b1c3c7f2a10' }
  const as = (accountId: number) => ({ requester: { accountId, accountType: null } })
  assert.throws(() => assertRunnerInputsAllowed(graph, { 'sound.audio': sound }, as(guest)), { name: 'GraphRunInputError' })
  assert.doesNotThrow(() => assertRunnerInputsAllowed(graph, { 'sound.audio': withInputImageGrant(sound, guest) }, as(guest)))
  assert.throws(() => assertRunnerInputsAllowed(graph, { 'sound.audio': withInputImageGrant(sound, other) }, as(guest)), { name: 'GraphRunInputError' })
  // A grant names one id: a sound's grant does not cover a library image riding along.
  assert.throws(() => assertRunnerInputsAllowed(graph, { 'sound.audio': { ...withInputImageGrant(sound, guest), composite_hash: 'd'.repeat(48) } }, as(guest)), { name: 'GraphRunInputError' })
})

test('the upload route files a sound into 워크플로 입력 and grants it to an uploader who cannot read the library', async () => {
  account = guest
  const form = new FormData()
  form.append('kind', 'audio')
  form.append('file', new Blob([fs.readFileSync(soundFile)], { type: 'audio/flac' }), '소리.flac')
  const response = await fetch(`${origin}/input-media`, { method: 'POST', body: form })
  const body = await response.json() as { success: boolean; data: { audio_candidate_id: string; grant: string } }
  assert.equal(response.status, 201, JSON.stringify(body))
  assert.ok(candidateRows(WORKFLOW_INPUT_AUDIO_PROJECT_NAME).some((row) => row.id === body.data.audio_candidate_id))
  assert.ok(isOwnInputImage(body.data, guest))
  assert.equal(isOwnInputImage(body.data, other), false)
})

test('a run plays its sound and video results through the run, and its record names the sound', async () => {
  const sound = await storeWorkflowInputAudio(staged(soundFile), 'run tone.flac', null)
  const video = await ingestWorkflowInputMedia(fs.readFileSync(videoFile), 'video')
  const graph = graphOf(
    { sound: ['system.constant_audio', { audio: { audio_candidate_id: sound.id } }], clip: ['system.constant_video', { video }], heard: ['system.final_result'], seen: ['system.final_result'] },
    [['sound', 'audio', 'heard', 'value'], ['clip', 'video', 'seen', 'value']],
  )
  const { executionId } = await GraphWorkflowExecutor.execute(GraphWorkflowModel.create({ name: 'played results', graph }), { requestedByAccountId: guest })
  account = guest

  const read = await (await fetch(`${origin}/executions/${executionId}`)).json() as { data: { execution: { status: string; outputs: Array<Record<string, unknown>> } } }
  assert.equal(read.data.execution.status, 'completed')
  const heard = read.data.execution.outputs.find((output) => output.node_id === 'heard')
  const { duration, ...entry } = (heard?.audio ?? {}) as Record<string, unknown>
  assert.deepEqual(entry, { id: sound.id, name: sound.name, file_hash: sound.file_hash, mime_type: 'audio/flac', group_id: sound.group_id })
  assert.ok(typeof duration === 'number' && duration > 0, 'the length the row shows')

  const played = await fetch(`${origin}/executions/${executionId}/audio/${sound.id}`)
  assert.equal(played.status, 200)
  assert.match(played.headers.get('content-type') ?? '', /^audio\//)
  await played.arrayBuffer()
  const watched = await fetch(`${origin}/executions/${executionId}/media/${video.composite_hash}/file`)
  assert.equal(watched.status, 200)
  assert.match(watched.headers.get('content-type') ?? '', /^video\//)
  await watched.arrayBuffer()

  assert.equal((await fetch(`${origin}/executions/${executionId}/audio/0b0f0c4e-6f1a-4c39-9d36-3b1c3c7f2a10`)).status, 404, 'only the sounds the run put out')
  account = other
  assert.equal((await fetch(`${origin}/executions/${executionId}/audio/${sound.id}`)).status, 404, "another account's run answers as if it were not there")
  assert.equal((await fetch(`${origin}/executions/${executionId}/media/${video.composite_hash}/file`)).status, 404)
})

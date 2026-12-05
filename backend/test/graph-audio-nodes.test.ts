import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { after, before, mock, test } from 'node:test'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeAudioDb, closeAudioDb, getAudioDb } from '../src/database/audioDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeApiGenerationDb, closeApiGenerationDb } from '../src/database/apiGenerationDb'
import { ComfyUIServerModel } from '../src/models/ComfyUIServer'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { AUDIO_GENERATION_TAB_PROJECT_NAME } from '../src/services/audio/audioGenerationOutputs'
import { findAudioOrderJobByQueueJob, getAudioOrder, storeAudioOrderOutputs } from '../src/services/audio/audioOrders'
import { audioCandidateFile, createAudioProject, importAudioUpload } from '../src/services/audio/audioService'
import { addDefaultStableAudioWorkflow } from '../src/services/audio/audioWorkflows'
import { BackgroundQueueService } from '../src/services/backgroundQueue'
import { requestGraphExecutionAbort } from '../src/services/graph-workflow-executor/execution-abort'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'

/**
 * Audio nodes: the order node places the audio studio's order (one ComfyUI queue job per sound, mocked here by
 * finishing the queue rows), waits for it and hands on its sounds; the edit node renders a real trim with ffmpeg.
 */

type Edge = [source: string, sourcePort: string, target: string, targetPort: string]

const ffmpeg = createRequire(__filename)('ffmpeg-static') as string
const fixtures = path.join(scratchDir, 'audio-node-fixtures')
let toneFile = ''
let workflow: { id: number; name: string; updated_date: string }

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

/** Start a run and hand back its promise; the run goes on while the test plays the queue. */
function start(nodes: Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>, edges: Edge[]) {
  const graph = {
    nodes: Object.entries(nodes).map(([id, [operationKey, input_values]]) => ({ id, module_id: moduleIdOf(operationKey), position: { x: 0, y: 0 }, input_values: input_values ?? {} })),
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
  } as never
  const workflowId = GraphWorkflowModel.create({ name: 'audio nodes', graph })
  return GraphWorkflowExecutor.execute(workflowId).then((result) => {
    const row = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as
      { status: string; error_message: string | null; outputs: string | null }
    return { ...row, executionId: result.executionId, outputList: JSON.parse(row.outputs ?? '[]') as Array<Record<string, unknown>> }
  })
}

/** The order for this text once every one of its sounds has a queue job. */
async function queuedOrder(text: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const row = getAudioDb().prepare('SELECT id FROM audio_orders WHERE text = ?').get(text) as { id: string } | undefined
    const order = row ? getAudioOrder(row.id) : null
    if (order && order.jobs.length > 0 && order.jobs.every((job) => job.job_id !== null)) return order
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('the node placed no order')
}

/** What ComfyUI and the queue do for one job: the sound lands through the order's sink, then the job completes. */
async function finishJob(jobId: number) {
  const staged = path.join(fixtures, `take-${jobId}.flac`)
  fs.copyFileSync(toneFile, staged)
  await storeAudioOrderOutputs(findAudioOrderJobByQueueJob(jobId)!, [{ tempPath: staged, filename: 'take.flac', nodeId: '8', kind: 'audio' } as never], {
    queueJobId: jobId, promptId: `p${jobId}`, serverId: null, serverName: null, workflow,
  })
  getUserSettingsDb().prepare("UPDATE generation_queue_jobs SET status = 'completed' WHERE id = ?").run(jobId)
}

const queueStatus = (jobId: number) => getUserSettingsDb().prepare('SELECT status FROM generation_queue_jobs WHERE id = ?').pluck().get(jobId)
const projectOf = (candidateId: string) => getAudioDb().prepare(`
  SELECT p.name FROM audio_candidates c JOIN audio_groups g ON g.id = c.group_id JOIN audio_projects p ON p.id = g.project_id WHERE c.id = ?`).pluck().get(candidateId)

before(async () => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeApiGenerationDb()
  initializeAudioDb()
  mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  fs.mkdirSync(fixtures, { recursive: true })
  toneFile = path.join(fixtures, 'tone.flac')
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-ac', '1', '-ar', '22050', toneFile])
  // Orders need a regular server to route to; nothing answers there and the queue never starts, so jobs stay queued.
  ComfyUIServerModel.create({ name: 'silent', endpoint: 'http://127.0.0.1:9', capacity: 1, is_active: true })
  const added = await addDefaultStableAudioWorkflow()
  workflow = { id: added.id, name: added.name, updated_date: added.updated_date }
})

after(async () => {
  mock.restoreAll()
  getAuthDb().close()
  closeAudioDb()
  closeApiGenerationDb()
  closeUserSettingsDb()
  closeDatabase()
  await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
})

test('the audio order node places the studio order, waits for its queue jobs and hands on the sounds', async () => {
  const run = start({
    order: ['system.audio_order', { prompt: 'rain on a tin roof', seconds: 2, count: 2, seed: 7 }],
    sound: ['system.final_result'],
    list: ['system.final_result'],
  }, [['order', 'audio', 'sound', 'value'], ['order', 'audios', 'list', 'value']])

  const order = await queuedOrder('rain on a tin roof')
  assert.deepEqual({ text: order.text, seconds: order.seconds, count: order.count, base_seed: order.base_seed, workflow_id: order.workflow_id },
    { text: 'rain on a tin roof', seconds: 2, count: 2, base_seed: 7, workflow_id: workflow.id })
  const payloads = order.job_ids.map((jobId) => JSON.parse(getUserSettingsDb().prepare('SELECT request_payload FROM generation_queue_jobs WHERE id = ?').pluck().get(jobId) as string).prompt_data)
  assert.deepEqual(payloads, [{ prompt: 'rain on a tin roof', seconds: 2, seed: 7 }, { prompt: 'rain on a tin roof', seconds: 2, seed: 8 }].map((expected) => ({ ...payloads[0], ...expected })))

  await finishJob(order.job_ids[0])
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(getAudioOrder(order.id).status, 'active', 'still waiting for the second sound')
  await finishJob(order.job_ids[1])

  const result = await run
  assert.equal(result.status, 'completed', result.error_message ?? '')
  const done = getAudioOrder(order.id)
  assert.equal(done.audio_candidate_ids.length, 2)
  const sound = result.outputList.find((output) => output.node_id === 'sound')!
  assert.equal(sound.audio_candidate_id, done.audio_candidate_ids[0], 'the first sound, kept where the order put it')
  assert.equal(projectOf(done.audio_candidate_ids[0]), AUDIO_GENERATION_TAB_PROJECT_NAME)
  const list = result.outputList.find((output) => output.node_id === 'list')!
  assert.deepEqual(list.value, done.audio_candidate_ids.map((id) => ({ audio_candidate_id: id })))
})

test('cancelling the run cancels the audio order', async () => {
  const run = start({ order: ['system.audio_order', { prompt: 'distant thunder' }], sound: ['system.final_result'] }, [['order', 'audio', 'sound', 'value']])
  const order = await queuedOrder('distant thunder')
  const executionId = getUserSettingsDb().prepare("SELECT id FROM graph_executions WHERE status = 'running' ORDER BY id DESC LIMIT 1").pluck().get() as number
  assert.ok(requestGraphExecutionAbort(executionId, { kind: 'user_cancel' }))

  const result = await run
  assert.equal(result.status, 'cancelled', result.error_message ?? '')
  assert.equal(queueStatus(order.job_ids[0]), 'cancelled')
  assert.equal(getAudioOrder(order.id).status, 'cancelled')
})

test('the audio edit node trims a real sound into a new candidate beside it', async () => {
  const project = createAudioProject({ name: 'Edits' }, null)
  const staged = path.join(fixtures, 'edit-source.flac')
  fs.copyFileSync(toneFile, staged)
  const source = await importAudioUpload({ projectId: project.id }, staged, 'tone.flac', null)

  const edit = async (inputs: Record<string, unknown>) => {
    const result = await start({
      sound: ['system.constant_audio', { audio: { audio_candidate_id: source.id } }],
      edit: ['system.audio_edit', inputs],
      final: ['system.final_result'],
    }, [['sound', 'audio', 'edit', 'audio'], ['edit', 'audio', 'final', 'value']])
    assert.equal(result.status, 'completed', result.error_message ?? '')
    const id = result.outputList[0].audio_candidate_id as string
    assert.notEqual(id, source.id)
    const { candidate, file } = audioCandidateFile(id)
    assert.equal(candidate.parent_id, source.id)
    assert.equal(projectOf(id), 'Edits', 'beside its source, as the studio saves an edit')
    return file.duration!
  }

  assert.ok(Math.abs(await edit({ start: 0.2, end: 0.7 }) - 0.5) < 0.02)
  assert.ok(Math.abs(await edit({ start: 0.25, end: 5 }) - 0.75) < 0.02, 'an end past the sound stops at its end')
})

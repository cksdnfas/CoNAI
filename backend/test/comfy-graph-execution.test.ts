import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { initializeAudioDb, closeAudioDb } from '../src/database/audioDb'
import { runtimePaths } from '../src/config/runtimePaths'
import { WorkflowModel } from '../src/models/Workflow'
import { GenerationQueueModel } from '../src/models/GenerationQueue'
import { GenerationQueueService } from '../src/services/generationQueueService'
import { storeGenerationTabAudioOutputs } from '../src/services/audio/audioGenerationOutputs'
import { resolveNodeInputs, saveArtifactBuffer } from '../src/services/graph-workflow-executor/artifacts'
import { executeComfyModule, resolveQueueBackedOutput } from '../src/services/graph-workflow-executor/execute-comfy'
import { buildMiniMaxDirectorPorts } from '../src/services/moduleDefinitions/minimaxDirectorPorts'

test('comfy graph nodes: queued prompts and queue results', { timeout: 60000 }, async (t) => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeAudioDb()
  t.after(async () => {
    await GenerationQueueService.stopAndDrain()
    getAuthDb().close()
    closeUserSettingsDb()
    closeAudioDb()
    closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
  })

  await t.test('a MiniMax Director virtual port reaches the queued prompt when the node never edited the field', async (sub) => {
    const field = { id: 'director', label: 'Director', type: 'node' as const, node_editor: 'minimax_h3_director_dasiwa' as const, jsonPath: '1.inputs.timeline_data', default_value: { mode: 'T2VA', duration: 5 } }
    const workflowId = WorkflowModel.create({ name: 'director', workflow_json: '{}', marked_fields: [field] })
    const module = {
      name: 'director', source_workflow_id: workflowId, template_defaults: {}, internal_fixed_values: {},
      exposed_inputs: buildMiniMaxDirectorPorts(field), output_ports: [{ key: 'media', data_type: 'any' }],
      ui_schema: [{ key: 'director', label: 'Director', data_type: 'json', node_editor: field.node_editor, default_value: field.default_value }],
    } as any
    const promptPort = 'director.__minimax__.prompt.simple_prompt'
    const node = { id: 'director-node', module_id: 2 } as any
    const context = {
      executionId: 1,
      workflow: { name: 'graph', graph: { nodes: [{ id: 'text', module_id: 1 }, node], edges: [{ id: 'e1', source_node_id: 'text', source_port_key: 'text', target_node_id: node.id, target_port_key: promptPort }] } },
      modulesById: new Map(), artifactsByNode: new Map(), signal: new AbortController().signal, getAbortReason: () => null,
    } as any
    const resolvedInputs = resolveNodeInputs(node, module, { [promptPort]: { type: 'prompt', value: 'a red fox' } })
    sub.mock.method(GenerationQueueService, 'waitForTerminalJob', async () => ({ status: 'failed', failure_message: 'queue stopped' } as any))
    await assert.rejects(executeComfyModule(context, node, module, resolvedInputs), /queue stopped/)
    const row = getUserSettingsDb().prepare('SELECT request_payload FROM generation_queue_jobs ORDER BY id DESC LIMIT 1').get() as { request_payload: string }
    const director = JSON.parse(row.request_payload).prompt_data.director
    assert.equal(JSON.parse(director?.builder_state ?? '{}').simple_prompt, 'a red fox')
  })

  await t.test('queue jobs that save no library file resolve to their sound, artifact folder or RefMod record', async (sub) => {
    const ffmpeg = createRequire(__filename)('ffmpeg-static') as string
    const staged = path.join(runtimePaths.basePath, 'take.flac')
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=0.2', '-ac', '1', '-ar', '22050', staged])
    const [candidateId] = await storeGenerationTabAudioOutputs([{ tempPath: staged, filename: 'take.flac', nodeId: '9', kind: 'audio' } as any], {
      queueJobId: 41, promptId: 'p', historyId: null, accountId: null, serverId: null, serverName: null, workflow: { id: 1, name: 'sound', updated_date: '' },
    })
    assert.ok(candidateId)
    const debugByJob = new Map<number, Record<string, unknown>>([
      [41, { audio_candidate_ids: [candidateId] }],
      [42, { artifact_directory: 'renders/run-1', saved_artifact_count: 2, attempted_artifact_count: 2 }],
      [43, { refmod_record_id: 7, refmod_name: 'pose', refmod_record_ids: [7], refmod_names: ['pose'] }],
      [44, {}],
    ])
    sub.mock.method(GenerationQueueModel, 'findListRecordById', (id: number) => ({ id }) as any)
    sub.mock.method(GenerationQueueModel, 'readDebugMeta', (id: number) => debugByJob.get(id) ?? null)
    const context = { executionId: 2, workflow: { name: 'graph', graph: { nodes: [], edges: [] } }, artifactsByNode: new Map(), getAbortReason: () => null } as any
    const resolve = async (jobId: number) => {
      const node = { id: `node-${jobId}` } as any
      await resolveQueueBackedOutput({
        context, node, moduleDefinition: { name: 'queued', template_defaults: {}, output_ports: [] } as any,
        outputPortKey: 'image', completedJobId: jobId, target: { mode: 'auto', requestedServerId: null, requestedServerTag: null },
      })
      return context.artifactsByNode.get(node.id)
    }

    const sound = await resolve(41)
    assert.equal(sound.image.type, 'audio')
    assert.equal(sound.image.value.mimeType, 'audio/flac')
    assert.ok(fs.existsSync(sound.image.storagePath))
    assert.equal(sound.metadata.value.output_kind, 'audio')

    const folder = await resolve(42)
    assert.equal(folder.image.type, 'json')
    assert.deepEqual(folder.image.value, { artifact_directory: 'renders/run-1', saved_artifact_count: 2 })
    assert.equal(folder.metadata.value.queue_job_id, 42)

    const refmod = await resolve(43)
    assert.equal(refmod.image.type, 'json')
    assert.deepEqual(refmod.image.value, { refmod_record_id: 7, refmod_name: 'pose', refmod_record_ids: [7], refmod_names: ['pose'] })

    await assert.rejects(resolve(44), /could not be resolved/)
  })

  await t.test('a binary output with only a MIME type gets that type\'s extension', async () => {
    const audio = await saveArtifactBuffer(3, 'node', 'audio', 'audio', Buffer.from('RIFF'), { mimeType: 'audio/wav' })
    assert.equal(path.extname(audio.storagePath), '.wav')
    const video = await saveArtifactBuffer(3, 'node', 'video', 'video', Buffer.from('mp4'), { mimeType: 'video/mp4' })
    assert.equal(path.extname(video.storagePath), '.mp4')
  })
})

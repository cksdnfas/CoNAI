import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import axios from 'axios'
import { closeUserSettingsDb, getUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'
import { ComfyUIServerModel } from '../src/models/ComfyUIServer'
import { GenerationQueueModel } from '../src/models/GenerationQueue'
import { WorkflowModel } from '../src/models/Workflow'
import { ComfyUIService } from '../src/services/comfyuiService'
import { enqueueGenerationJobs } from '../src/services/generation-queue/queueEnqueue'
import { attemptQueueUpstreamCancellation } from '../src/services/generation-queue/queueUpstreamCancellation'
import { GenerationQueueService } from '../src/services/generationQueueService'
import { compensateComfySubmit } from '../src/services/generation-queue/queueOrphanReconciler'
import type { ComfyUIServerRecord } from '../src/types/comfyuiServer'
import type { GenerationQueueJobListRecord } from '../src/types/generationQueue'
import type { WorkflowRecord } from '../src/types/workflow'

test('ordinary and compensating cancellation preserve endpoint priority and safe fallbacks', { timeout: 60000 }, async (t) => {
  const requests: Array<{ server: string; method: string | undefined; url: string | undefined; body: unknown }> = []
  const endpoints: Record<string, string> = {}
  for (const name of ['provided', 'assigned', 'workflow']) {
    const server = http.createServer((req, res) => {
      let raw = ''
      req.on('data', (chunk) => { raw += chunk })
      req.on('end', () => {
        requests.push({ server: name, method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null })
        res.setHeader('Content-Type', 'application/json')
        if (req.method === 'GET' && req.url === '/queue') {
          res.end(JSON.stringify({
            queue_pending: [[1, 'owned-prompt', {}, {}, []]],
            queue_running: [[2, 'foreign-prompt', {}, {}, []]],
          }))
        } else if (req.method === 'POST' && req.url === '/queue') {
          res.end('{}')
        } else {
          res.statusCode = 404
          res.end('{"error":"unexpected cancellation request"}')
        }
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
    endpoints[name] = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }

  const serverRecord = (endpoint: string, id = 17): ComfyUIServerRecord => ({
    id, endpoint, name: 'routing fixture', backend_type: 'comfyui', capacity: 1,
    is_active: true, is_default: false, created_date: '2026-01-01', updated_date: '2026-01-01',
  })
  const baseJob = {
    id: 7, service_type: 'comfyui', assigned_server_id: 17, workflow_id: 31, provider_job_id: 'owned-prompt',
  } as GenerationQueueJobListRecord
  let job = baseJob
  let storedServer: ComfyUIServerRecord | null = null
  let storedWorkflow: WorkflowRecord | null = null
  const submitStates: Array<{ state: string; patch: unknown }> = []
  const cancelStates: string[] = []
  t.mock.method(GenerationQueueModel, 'findListRecordById', (id: number) => id === 7 ? job : null)
  t.mock.method(ComfyUIServerModel, 'findById', (id: number) => id === 17 ? storedServer : null)
  t.mock.method(WorkflowModel, 'findById', (id: number) => id === 31 ? storedWorkflow : null)
  t.mock.method(GenerationQueueModel, 'markProviderSubmitState', (_id: number, state: string, patch: unknown) => {
    submitStates.push({ state, patch })
  })
  t.mock.method(GenerationQueueModel, 'markProviderCancelState', (_id: number, state: string) => {
    cancelStates.push(state)
  })
  t.mock.method(GenerationQueueModel, 'updateDebugMeta', () => {})

  const scenarios: Array<{
    name: string
    provided?: ComfyUIServerRecord
    stored: ComfyUIServerRecord | null
    workflow: boolean
    target: string | null
  }> = [
    { name: 'provided endpoint wins over stored server and workflow', provided: serverRecord(endpoints.provided, 99), stored: serverRecord(endpoints.assigned), workflow: true, target: 'provided' },
    { name: 'stored assigned server wins over workflow', stored: serverRecord(endpoints.assigned), workflow: true, target: 'assigned' },
    { name: 'a provided server without an endpoint still falls back to its stored assignment', provided: serverRecord('', 99), stored: serverRecord(endpoints.assigned), workflow: true, target: 'assigned' },
    { name: 'a missing assigned server falls back to the workflow', stored: null, workflow: true, target: 'workflow' },
    { name: 'missing endpoints never send a request', stored: null, workflow: false, target: null },
  ]

  for (const mode of ['ordinary', 'compensating'] as const) {
    for (const scenario of scenarios) {
      await t.test(`${mode}: ${scenario.name}`, async () => {
        job = baseJob
        storedServer = scenario.stored
        storedWorkflow = scenario.workflow ? { id: 31, api_endpoint: endpoints.workflow } as WorkflowRecord : null
        requests.length = 0
        submitStates.length = 0
        cancelStates.length = 0

        if (mode === 'ordinary') {
          const result = await attemptQueueUpstreamCancellation(7, { assignedServer: scenario.provided })
          assert.equal(result?.deleted ?? false, scenario.target !== null)
        } else {
          const result = await compensateComfySubmit(7, { assignedServer: scenario.provided, attempts: 1 })
          assert.equal(result, scenario.target === null ? 'orphan_unresolved' : 'cancel_confirmed')
        }

        if (scenario.target === null) {
          assert.deepEqual(requests, [])
          assert.deepEqual(submitStates, mode === 'ordinary' ? [] : [{ state: 'orphan_unresolved', patch: { providerCancelState: 'missing_endpoint' } }])
          assert.deepEqual(cancelStates, mode === 'ordinary' ? ['missing_endpoint'] : [])
        } else {
          assert.deepEqual(requests, [
            { server: scenario.target, method: 'GET', url: '/queue', body: null },
            { server: scenario.target, method: 'POST', url: '/queue', body: { delete: ['owned-prompt'] } },
          ], 'only the selected server may remove the owned prompt; the foreign running prompt is never interrupted')
          assert.deepEqual(submitStates, [{
            state: 'cancel_confirmed',
            patch: { providerCancelState: mode === 'ordinary' ? 'requested' : 'deleted', providerJobId: 'owned-prompt' },
          }])
          assert.deepEqual(cancelStates, [])
        }
      })
    }
    await t.test(`${mode}: non-ComfyUI jobs never contact any server`, async () => {
      job = { ...baseJob, service_type: 'novelai' }
      requests.length = 0
      submitStates.length = 0
      cancelStates.length = 0
      const result = mode === 'ordinary'
        ? await attemptQueueUpstreamCancellation(7, { assignedServer: serverRecord(endpoints.provided) })
        : await compensateComfySubmit(7, { assignedServer: serverRecord(endpoints.provided), attempts: 1 })
      assert.equal(result, mode === 'ordinary' ? null : 'not_found')
      assert.deepEqual(requests, [])
      assert.deepEqual(submitStates, [])
      assert.deepEqual(cancelStates, [])
    })
  }

  await t.test('a job saving outputs after releasing its server slot never cancels upstream and still holds shutdown', async () => {
    job = baseJob
    storedServer = serverRecord(endpoints.assigned)
    requests.length = 0
    const postProcessing = (GenerationQueueService as unknown as { postProcessingJobIds: Set<number> }).postProcessingJobIds
    postProcessing.add(7)
    try {
      assert.equal(await GenerationQueueService.attemptUpstreamCancellation(7), null)
      assert.deepEqual(requests, [], 'the prompt already finished; a cancel must not reach the job now running upstream')
      let drained = false
      const draining = GenerationQueueService.stopAndDrain().then(() => { drained = true })
      await new Promise((resolve) => setTimeout(resolve, 80))
      assert.equal(drained, false, 'shutdown waits for the save before the DB closes')
      postProcessing.delete(7)
      await draining
    } finally {
      postProcessing.delete(7)
    }
  })
})

test('generation queue wakes from idle and drains outstanding ComfyUI requests', async (t) => {
  initializeUserSettingsDb()
  t.after(async () => {
    await GenerationQueueService.stopAndDrain()
    closeUserSettingsDb()
  })
  const serverId = ComfyUIServerModel.create({ name: 'mock', endpoint: 'http://127.0.0.1:1' })
  const job = { service_type: 'comfyui', request_payload: {}, requested_server_id: serverId } as const
  const busy = { is_idle: false, running_count: 1, pending_count: 0 }
  const free = { ...busy, is_idle: true, running_count: 0 }
  const claim = t.mock.method(GenerationQueueService, 'claimQueuedJobForDispatch', () => null)

  await t.test('an empty minute keeps recovery checks and enqueue immediately probes a busy server', async (s) => {
    s.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
    const probe = s.mock.method(ComfyUIService.prototype, 'getQueueState', async () => busy)
    GenerationQueueService.start()
    await setImmediate()
    const prepare = s.mock.method(getUserSettingsDb(), 'prepare')
    for (let elapsed = 0; elapsed < 60_000; elapsed += 3000) {
      s.mock.timers.tick(3000)
      await setImmediate()
    }
    const reads = prepare.mock.calls.filter(({ arguments: [sql] }) => /FROM generation_queue_jobs\b/i.test(sql))
    s.diagnostic(`idle queue SELECT preparations in 60 simulated seconds: ${reads.length}`)
    assert.equal(probe.mock.callCount(), 0)
    const [id] = enqueueGenerationJobs(job).jobIds
    await setImmediate()
    assert.equal(probe.mock.callCount(), 1, 'enqueue wakes dispatch without advancing the clock')
    probe.mock.mockImplementation(async () => free)
    s.mock.timers.tick(3000)
    await setImmediate()
    assert.deepEqual(claim.mock.calls.map((call) => call.arguments), [[id, serverId]])
    assert.equal((await GenerationQueueService.requestCancellation(id))?.status, 'cancelled')
    const missed = GenerationQueueModel.create(job)
    s.mock.timers.tick(30_000)
    await setImmediate()
    assert.deepEqual(claim.mock.calls.at(-1)?.arguments, [missed, serverId], 'recover a job without an enqueue signal')
    await GenerationQueueService.requestCancellation(missed)
    await GenerationQueueService.stopAndDrain()
    assert.equal(reads.length, 2, 'one existence check per 30 seconds')
  })

  for (const restart of [false, true]) {
    await t.test(`a late free slot cannot claim work after ${restart ? 'restart' : 'stop'}`, async (s) => {
      const response = Promise.withResolvers<void>()
      const probe = s.mock.method(ComfyUIService.prototype, 'getQueueState', async () => busy)
      probe.mock.mockImplementationOnce(() => response.promise.then(() => free))
      claim.mock.resetCalls()
      GenerationQueueService.start()
      const [id] = enqueueGenerationJobs(job).jobIds
      await setImmediate()
      let drained = false
      const draining = GenerationQueueService.stopAndDrain().then(() => { drained = true })
      if (restart) GenerationQueueService.start()
      await setImmediate()
      const drainedBeforeProbe = drained
      response.resolve()
      await draining
      await setImmediate()
      await GenerationQueueService.requestCancellation(id)
      await GenerationQueueService.stopAndDrain()
      assert.equal(claim.mock.callCount(), 0, 'the old free-slot response must be discarded')
      assert.equal(drainedBeforeProbe, false)
      assert.equal(probe.mock.callCount(), restart ? 2 : 1, 'each startup checks occupancy')
    })
  }

  await t.test('shutdown aborts both queue reads and cancellation posts, then startup rechecks the prompt', async (s) => {
    const queued = GenerationQueueModel.create(job)
    const orphan = GenerationQueueModel.create({
      ...job, status: 'cancelled', assigned_server_id: serverId, provider_job_id: 'owned', provider_submit_state: 'orphan_suspected',
    })
    const original = axios.defaults.adapter
    s.after(() => { axios.defaults.adapter = original })
    const aborted: string[] = []
    for (const delayed of ['get /queue', 'post /queue', 'post /interrupt', null]) {
      axios.defaults.adapter = async (config) => {
        const request = `${config.method} ${config.url}`
        if (request === delayed) {
          const signal = config.signal
          if (!signal) throw new Error('missing shutdown signal')
          return new Promise<never>((_, reject) => {
            signal.addEventListener?.('abort', () => {
              aborted.push(request)
              reject(new Error('stopped'))
            }, { once: true })
          })
        }
        const queue = delayed === 'post /queue' ? 'queue_pending' : 'queue_running'
        const data = { [queue]: [[1, 'owned', {}, {}, []]] }
        return { config, data, headers: {}, status: 200, statusText: 'OK' }
      }
      GenerationQueueService.start()
      await setImmediate()
      await GenerationQueueService.stopAndDrain()
      assert.equal(GenerationQueueModel.readCancelState(orphan)?.providerSubmitState, delayed ? 'orphan_suspected' : 'cancel_confirmed')
      if (delayed === 'get /queue') await GenerationQueueService.requestCancellation(queued)
    }
    assert.deepEqual(aborted, ['get /queue', 'get /queue', 'post /queue', 'post /interrupt'])
  })

  await t.test('shutdown waits for the in-flight orphan cancellation to be saved', async (s) => {
    const orphan = { ...job, status: 'cancelled', assigned_server_id: serverId, provider_submit_state: 'orphan_suspected' } as const
    const [id, next] = GenerationQueueModel.createMany([orphan, orphan])
    const response = Promise.withResolvers<{ deleted: boolean }>()
    const cancel = s.mock.method(ComfyUIService.prototype, 'cancelPrompt', () => response.promise)
    GenerationQueueService.start()
    await setImmediate()
    let drained = false
    const draining = GenerationQueueService.stopAndDrain().then(() => { drained = true })
    await setImmediate()
    const drainedBeforeSave = drained
    response.resolve({ deleted: true })
    await draining
    assert.equal(cancel.mock.callCount(), 1)
    assert.equal(drainedBeforeSave, false)
    assert.equal(GenerationQueueModel.readCancelState(id)?.providerSubmitState, 'cancel_confirmed')
    assert.equal(GenerationQueueModel.readCancelState(next)?.providerSubmitState, 'orphan_suspected')
  })
})

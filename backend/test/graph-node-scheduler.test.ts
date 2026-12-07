import './support/testTemp'
import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { createExecutionAbortHandle, GraphAbortError } from '../src/services/graph-workflow-executor/execution-abort'
import { getGraphNodeThrottleActiveCount, runReadyGraphNodes } from '../src/services/graph-workflow-executor/node-scheduler'

test('manual graph runs fill each generation lane on its own; a busy lane never holds back another', async (t) => {
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  const { GraphExecutionModel } = await import('../src/models/GraphExecution')
  const { GraphWorkflowExecutor } = await import('../src/services/graphWorkflowExecutor')
  const { GraphWorkflowExecutionQueue } = await import('../src/services/graphWorkflowExecutionQueue')
  const db = user.getUserSettingsDb()
  const workflow = (name: string) => Number(db.prepare("INSERT INTO graph_workflows (name, graph_json) VALUES (?, '{\"nodes\":[],\"edges\":[]}')").run(name).lastInsertRowid)
  const comfy = workflow('video')
  const nai = workflow('image')
  const both = workflow('mixed')
  const lanes = new Map([[comfy, ['comfyui']], [nai, ['novelai']], [both, ['comfyui', 'novelai']]])
  t.mock.method(GraphWorkflowExecutionQueue as any, 'resolveReservationLanesForJob', (job: { workflowId: number }) => new Set(lanes.get(job.workflowId)))
  const gate = Promise.withResolvers<void>()
  t.mock.method(GraphWorkflowExecutor, 'execute', async (_workflowId: number, options: { executionId: number }) => {
    await gate.promise
    db.prepare("UPDATE graph_executions SET status = 'completed' WHERE id = ?").run(options.executionId)
    return { executionId: options.executionId }
  })
  GraphWorkflowExecutionQueue.start()
  t.after(async () => { gate.resolve(); await GraphWorkflowExecutionQueue.stop(); user.closeUserSettingsDb() })

  const ids = [comfy, comfy, comfy, comfy, both, nai].map((id) => GraphWorkflowExecutionQueue.enqueue(id).executionId)
  const statuses = () => ids.map((id) => GraphExecutionModel.findById(id)!.status)
  // The mixed run waits behind the fourth video run (shared ComfyUI lane) and holds NovelAI for itself: the later
  // NovelAI-only run waits too, so a run never jumps an older one it shares a lane with.
  assert.deepEqual(statuses(), ['running', 'running', 'running', 'queued', 'queued', 'queued'])

  const onlyNai = GraphWorkflowExecutionQueue.enqueue(nai).executionId
  GraphExecutionModel.updateStatus(ids[4], 'cancelled')
  GraphExecutionModel.updateStatus(ids[3], 'cancelled')
  ;(GraphWorkflowExecutionQueue as any).processQueue()
  assert.deepEqual([...statuses().slice(3), GraphExecutionModel.findById(onlyNai)!.status], ['cancelled', 'cancelled', 'running', 'running'],
    'with three ComfyUI runs still busy, NovelAI runs start at once')
  gate.resolve()
  for (let tries = 0; tries < 100 && [ids[0], ids[1], ids[2], ids[5], onlyNai].some((id) => GraphExecutionModel.findById(id)!.status !== 'completed'); tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.deepEqual([ids[0], ids[1], ids[2], ids[5], onlyNai].map((id) => GraphExecutionModel.findById(id)!.status), Array(5).fill('completed'))
})

test('a failed node notification cannot bypass sibling draining or replace the original failure', async () => {
  const names = ['CONAI_GRAPH_READY_NODE_CONCURRENCY', 'CONAI_GRAPH_EXTERNAL_GENERATION_NODE_CONCURRENCY']
  const previous = names.map(name => process.env[name])
  for (const name of names) process.env[name] = '2'
  const handle = createExecutionAbortHandle(1)
  const sibling = Promise.withResolvers<void>()
  const failure = new GraphAbortError({ kind: 'node_failure', nodeId: 'failed', message: 'engine failed' })
  let settled = false
  const running = runReadyGraphNodes({
    orderedNodeIds: ['failed', 'sibling'],
    dependenciesByNode: new Map(),
    signal: handle.signal,
    abort: handle.abort,
    getNodeThrottleLane: () => 'external_generation',
    executeNode: nodeId => nodeId === 'failed' ? Promise.reject(failure) : sibling.promise,
    onNodeSettled: nodeId => { if (nodeId === 'failed') throw new Error('log write failed') },
  }).then(() => { settled = true; return null }, error => { settled = true; return error })
  try {
    await setImmediate()
    assert.equal(handle.signal.aborted, true)
    assert.equal(settled, false, 'the graph must wait for the still-running sibling')
    sibling.resolve()
    assert.equal(await running, failure)
    assert.equal(getGraphNodeThrottleActiveCount('external_generation'), 0)
  } finally {
    sibling.resolve()
    await running
    for (const [index, name] of names.entries()) {
      if (previous[index] === undefined) delete process.env[name]
      else process.env[name] = previous[index]
    }
  }
})

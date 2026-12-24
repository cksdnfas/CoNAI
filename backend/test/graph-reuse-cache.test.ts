import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
import { getIncomingArtifacts } from '../src/services/graph-workflow-executor/artifacts'
import type { ExecutionContext, RuntimeArtifact } from '../src/services/graph-workflow-executor/shared'
import { getTrustedGraphMedia } from '../src/services/graph-workflow-executor/trustedGraphMedia'
import {
  beginGraphRun,
  endGraphRun,
  findReusableGraphNodeOutputs,
  getGraphExecutionTempDir,
} from '../src/services/graph-workflow-executor/reuse-cache'

function writeOutput(executionId: number, name: string) {
  const filePath = path.join(getGraphExecutionTempDir(executionId), name)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, name)
  return filePath
}

const run = (workflowId: number, executionId: number, inputSignature: string, outputs: Map<string, Record<string, any>> | null, graphVersion = 1) => {
  beginGraphRun(workflowId)
  endGraphRun({ workflowId, executionId, graphVersion, inputSignature, outputs })
}

test('a completed run is reusable only for the same graph version and inputs, and only while its files exist', async () => {
  const image = writeOutput(1, 'a.png')
  run(10, 1, 'in-1', new Map([
    ['a', { image: { type: 'image', value: null, storagePath: image } }],
    ['b', { text: { type: 'text', value: 'hello' } }],
    ['final', {}],
  ]))

  const reusable = findReusableGraphNodeOutputs(10, 1, 'in-1', ['a', 'b', 'final', 'never-ran'])
  assert.deepEqual([...reusable.keys()], ['a', 'b'], 'a node that left nothing runs again')
  assert.equal(reusable.get('b')?.text.value, 'hello')
  assert.equal(findReusableGraphNodeOutputs(10, 2, 'in-1', ['a', 'b']).size, 0, 'the graph changed')
  assert.equal(findReusableGraphNodeOutputs(10, 1, 'in-2', ['a', 'b']).size, 0, 'the inputs changed')
  assert.equal(findReusableGraphNodeOutputs(11, 1, 'in-1', ['a', 'b']).size, 0, 'another workflow')

  fs.rmSync(image)
  assert.deepEqual([...findReusableGraphNodeOutputs(10, 1, 'in-1', ['a', 'b']).keys()], ['b'])
})

test('new and merged runs drop inline file bytes and resolve them only for the consuming port', async () => {
  const types = ['image', 'mask', 'audio', 'video', 'file'] as const
  for (const executionId of [11, 12]) {
    const outputs: Record<string, RuntimeArtifact> = {
      text: { type: 'text', value: 'data:text/plain;base64,YQ==' },
      number: { type: 'number', value: 0 },
      json: { type: 'json', value: { id: 42 } },
      inline: { type: 'image', value: 'data:image/png;base64,YQ==' },
    }
    for (const type of types) {
      const name = `${executionId}-${type}.bin`
      const mimeType = { image: 'image/png', mask: 'image/png', audio: 'audio/wav', video: 'video/mp4', file: 'application/octet-stream' }[type]
      outputs[type] = Object.freeze({
        type, storagePath: writeOutput(executionId, name), metadata: { mimeType },
        value: `data:${mimeType};base64,${Buffer.from(name).toString('base64')}`,
      })
    }
    run(12, executionId, 'same', new Map([['source', Object.freeze(outputs)]]))
    const artifactsByNode = findReusableGraphNodeOutputs(12, 1, 'same', ['source'])
    const cached = artifactsByNode.get('source')!
    for (const port of ['text', 'number', 'json', 'inline']) assert.deepEqual(cached[port], outputs[port])
    const context = {
      workflow: { graph: {
        nodes: [{ id: 'target', module_id: 1 }],
        edges: types.map(port => ({ source_node_id: 'source', source_port_key: port, target_node_id: 'target', target_port_key: port })),
      } },
      modulesById: new Map(), artifactsByNode,
    } as ExecutionContext
    const incoming = await getIncomingArtifacts(context, 'target')
    for (const type of types) {
      assert.notEqual(cached[type], outputs[type])
      assert.notEqual(typeof cached[type].value, 'string')
      assert.match(outputs[type].value, /^data:/)
      assert.deepEqual(incoming[type], outputs[type])
    }
    context.modulesById.set(1, { engine_type: 'comfyui', exposed_inputs: [{ key: 'image', data_type: 'image' }] } as any)
    const image = (await getIncomingArtifacts(context, 'target')).image as RuntimeArtifact
    assert.equal(getTrustedGraphMedia(image.value)?.filePath, outputs.image.storagePath)
    context.modulesById.set(1, { internal_fixed_values: { operation_key: 'system.coalesce' }, exposed_inputs: [] } as any)
    assert.ok(((await getIncomingArtifacts(context, 'target')).image as RuntimeArtifact).value)
  }
})

test('temp folders go once nothing reusable points into them, but not under a run that is still going', async () => {
  const first = writeOutput(21, 'a.png')
  run(20, 21, 'same', new Map([['a', { image: { type: 'image', value: null, storagePath: first } }]]))

  // A run that did not complete leaves nothing behind and takes nothing away.
  writeOutput(22, 'partial.png')
  run(20, 22, 'same', null)
  await wait(50)
  assert.ok(!fs.existsSync(getGraphExecutionTempDir(22)))
  assert.ok(fs.existsSync(first))

  // The same inputs again replace node a's file: the first folder is no longer needed, but a run is still reading it.
  beginGraphRun(20)
  const second = writeOutput(23, 'a.png')
  run(20, 23, 'same', new Map([['a', { image: { type: 'image', value: null, storagePath: second } }]]))
  await wait(50)
  assert.ok(fs.existsSync(first), 'kept while another run of the workflow is going')
  endGraphRun({ workflowId: 20, executionId: 24, graphVersion: 1, inputSignature: 'same', outputs: null })
  await wait(50)
  assert.ok(!fs.existsSync(getGraphExecutionTempDir(21)))
  assert.equal(findReusableGraphNodeOutputs(20, 1, 'same', ['a']).get('a')?.image.storagePath, second)

  // Different inputs replace everything kept for the workflow.
  run(20, 25, 'other', new Map([['a', { text: { type: 'text', value: 'x' } }]]))
  await wait(50)
  assert.ok(!fs.existsSync(getGraphExecutionTempDir(23)))
  assert.equal(findReusableGraphNodeOutputs(20, 1, 'same', ['a']).size, 0)
})

test('only the most recently run workflows stay reusable', async () => {
  const oldest = writeOutput(31, 'a.png')
  run(30, 31, 's', new Map([['a', { image: { type: 'image', value: null, storagePath: oldest } }]]))
  for (let workflowId = 31; workflowId <= 35; workflowId += 1) {
    run(workflowId, workflowId + 100, 's', new Map([['a', { text: { type: 'text', value: 'x' } }]]))
  }
  await wait(50)
  assert.equal(findReusableGraphNodeOutputs(30, 1, 's', ['a']).size, 0)
  assert.ok(!fs.existsSync(getGraphExecutionTempDir(31)))
  assert.equal(findReusableGraphNodeOutputs(35, 1, 's', ['a']).size, 1)
})

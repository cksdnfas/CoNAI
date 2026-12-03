import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { test } from 'node:test'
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

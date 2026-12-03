import './support/testTemp'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getGraphNodeRunStates, setGraphNodeRunState } from '../src/services/graph-workflow-executor/node-progress'

test('node states of a run stay readable after it ends and leave once 20 newer runs started', () => {
  setGraphNodeRunState(1001, 'a', 'running')
  setGraphNodeRunState(1001, 'a', 'completed')
  setGraphNodeRunState(1001, 'b', 'failed')
  assert.deepEqual(getGraphNodeRunStates(1001), { a: 'completed', b: 'failed' })
  assert.deepEqual(getGraphNodeRunStates(999), {})

  for (let id = 1002; id <= 1020; id += 1) setGraphNodeRunState(id, 'a', 'running')
  assert.deepEqual(getGraphNodeRunStates(1001), { a: 'completed', b: 'failed' }, 'still inside the kept window')
  setGraphNodeRunState(1021, 'a', 'running')
  assert.deepEqual(getGraphNodeRunStates(1001), {})
  assert.deepEqual(getGraphNodeRunStates(1021), { a: 'running' })
})

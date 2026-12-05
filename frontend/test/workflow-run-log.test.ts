import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GraphExecutionOutput, GraphExecutionRecord } from '../src/lib/api-module-graph'
import { listRunsOutsideHistory } from '../src/features/module-graph/components/graph-execution-panel-helpers'

const output = (fields: Partial<GraphExecutionOutput>): GraphExecutionOutput => ({ node_id: 'final', source_node_id: 'src', source_port_key: 'out', type: 'text', ...fields })
const run = (id: number, status: GraphExecutionRecord['status'], outputs: GraphExecutionOutput[]): GraphExecutionRecord => ({
  id, graph_workflow_id: 1, graph_version: 1, status, outputs, created_date: '2026-12-01 00:00:00', updated_date: '2026-12-01 00:00:00',
})

test('the log gets a row for each finished run the history feed has no row for', () => {
  const rows = listRunsOutsideHistory([
    run(7, 'running', []),
    run(6, 'failed', []),
    run(5, 'completed', [output({ type: 'image', composite_hash: 'new', history_id: 31 })]),
    run(4, 'completed', [output({ type: 'image', composite_hash: 'new', history_id: 30 }), output({ value: ' first line\nsecond ' })]),
    run(3, 'completed', [output({ type: 'image', composite_hash: 'library' }), output({ type: 'json', value: { a: 1 } }), output({ type: 'audio' })]),
    run(2, 'cancelled', []),
    run(1, 'completed', []),
  ])

  assert.deepEqual(rows.map((row) => row.execution.id), [4, 3, 2, 1])
  assert.deepEqual(rows[0].outputs.map((item) => item.value), [' first line\nsecond '])
  assert.equal(rows[0].summary, 'first line')
  assert.deepEqual(rows[1].outputs.map((item) => item.type), ['image', 'json'])
  assert.equal(rows[1].summary, '{')
  assert.deepEqual(rows[2], { execution: rows[2].execution, outputs: [], summary: null })
  assert.equal(rows[3].summary, null)
})

test('a sound result gets its place in the log; a sound deleted from the library has nothing to show', () => {
  const rows = listRunsOutsideHistory([
    run(2, 'completed', [output({ type: 'audio', audio_candidate_id: 'kept', audio: { name: 'tone', file_hash: 'f'.repeat(64), duration: 1.5, group_id: 'g' } })]),
    run(1, 'completed', [output({ type: 'audio', audio_candidate_id: 'deleted', audio: null })]),
  ])
  assert.deepEqual(rows.map((row) => row.outputs.map((item) => item.audio_candidate_id)), [['kept'], []])
})

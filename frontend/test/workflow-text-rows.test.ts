import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getWorkflowTextRows, toWorkflowTextRows } from '../src/features/module-graph/workflow-text-rows'

test('a run input is one plain text; its rows stay split only while they still make that text', () => {
  const typed = toWorkflowTextRows(['1girl,\nsolo', 'night city'])
  assert.equal(typed.text, '1girl,\nsolo\nnight city')
  assert.deepEqual(getWorkflowTextRows(typed.text, typed), ['1girl,\nsolo', 'night city'])
  // Text set from elsewhere (a default, chat, a loaded style) is one row, even with line breaks.
  assert.deepEqual(getWorkflowTextRows('line 1\nline 2', typed), ['line 1\nline 2'])
  // Blank rows count as no input, so a required field reports as missing.
  assert.equal(toWorkflowTextRows(['', '  ']).text, '')
  assert.deepEqual(getWorkflowTextRows(undefined), [''])
})

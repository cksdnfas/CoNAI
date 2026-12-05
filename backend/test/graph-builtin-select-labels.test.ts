import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { BUILTIN_SYSTEM_MODULE_DEFINITIONS } from '../src/database/userSettingsBuiltinModuleDefinitionData'
import { ensureBuiltinSystemModules } from '../src/database/userSettingsBuiltinModules'
import { closeUserSettingsDb, getUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'

type Option = string | { value: string; label: string }

const LOGIC_SELECTS: Array<[operation: string, key: string, values: string[]]> = [
  ['system.logic_compare', 'operator', ['equals', 'not_equals', 'greater_than', 'greater_than_or_equal', 'less_than', 'less_than_or_equal']],
  ['system.logic_text_match', 'mode', ['contains', 'not_contains', 'starts_with', 'ends_with', 'regex']],
  ['system.logic_value_presence', 'mode', ['exists', 'empty', 'not_empty']],
]

function optionsOf(operation: string, key: string) {
  const definition = BUILTIN_SYSTEM_MODULE_DEFINITIONS.find((entry) => (entry.internalFixedValues as { operation_key?: string }).operation_key === operation)
  return ((definition?.uiSchema ?? []) as Array<{ key: string; options?: Option[] }>).find((field) => field.key === key)?.options ?? []
}

after(() => closeUserSettingsDb())

test('compare, text match and value-exists selects show the IF node words for the values they keep', () => {
  const ifLabels = new Map(optionsOf('system.logic_if_branch', 'mode').map((option) => (typeof option === 'string' ? [option, option] : [option.value, option.label])))
  for (const [operation, key, values] of LOGIC_SELECTS) {
    const options = optionsOf(operation, key)
    assert.deepEqual(options.map((option) => (typeof option === 'string' ? option : option.value)), values, `${operation} keeps its stored values`)
    for (const option of options) {
      assert.equal(typeof option, 'object', `${operation}: ${String(option)} has a label`)
      if (typeof option === 'object') assert.equal(option.label, ifLabels.get(option.value))
    }
  }
})

test('starting the server relabels a compare node saved with the raw values', () => {
  initializeUserSettingsDb()
  const db = getUserSettingsDb()
  ensureBuiltinSystemModules(db)
  const read = () => db.prepare("SELECT id, ui_schema FROM module_definitions WHERE external_key = 'system.logic_compare'").get() as { id: number; ui_schema: string }
  const raw = [{ key: 'operator', label: '연산자', data_type: 'select', default_value: 'equals', options: LOGIC_SELECTS[0][2] }]
  db.prepare('UPDATE module_definitions SET ui_schema = ? WHERE id = ?').run(JSON.stringify(raw), read().id)
  ensureBuiltinSystemModules(db)
  const [operator] = JSON.parse(read().ui_schema) as Array<{ options: Option[] }>
  assert.deepEqual(operator.options[2], { value: 'greater_than', label: '초과' })
})

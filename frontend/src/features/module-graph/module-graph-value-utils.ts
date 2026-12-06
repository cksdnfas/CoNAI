import type { ModuleGraphNodeData } from './module-graph-types'

/** Check whether one inline value should count as user-provided content. */
export function hasMeaningfulValue(value: unknown) {
  return value !== undefined && value !== null && value !== ''
}

/** The value a node input runs with when no link feeds it: the stored value, else the port's (then the ui field's) default. */
export function resolveNodeInputValue(data: Pick<ModuleGraphNodeData, 'module' | 'inputValues'>, key: string) {
  const stored = data.inputValues?.[key]
  return hasMeaningfulValue(stored)
    ? stored
    : data.module.exposed_inputs?.find((port) => port.key === key)?.default_value ?? data.module.ui_schema?.find((field) => field.key === key)?.default_value
}

/** A value typed into an "anything" input: exactly true/false is a boolean, a plain number a number, the rest text. */
export function parseTypedAnyValue(text: string): unknown {
  if (text === 'true' || text === 'false') return text === 'true'
  const trimmed = text.trim()
  const number = Number(trimmed)
  // Only text a number reads back unchanged: "007" and "1e3" stay text.
  return trimmed !== '' && Number.isFinite(number) && String(number) === trimmed ? number : text
}

/** The text an "anything" input shows for its stored value. */
export function formatTypedAnyValue(value: unknown) {
  if (value === undefined || value === null) return ''
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

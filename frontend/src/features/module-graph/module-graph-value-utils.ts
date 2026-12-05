/** Check whether one inline value should count as user-provided content. */
export function hasMeaningfulValue(value: unknown) {
  return value !== undefined && value !== null && value !== ''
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

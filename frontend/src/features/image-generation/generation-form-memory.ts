// Drafts in localStorage leave pictures out, so the whole forms stay here until the page reloads.
const keptForms = new Map<string, unknown>()
/** Forms hold base64 pictures: only the newest few stay. */
const KEPT_FORM_LIMIT = 8

/** The form kept under `key` (which names the account) when its panel was last open in this browser tab. */
export function readKeptForm<T>(key: string): T | undefined {
  return keptForms.get(key) as T | undefined
}

/** `undefined` forgets the form. */
export function keepForm(key: string, form: unknown) {
  keptForms.delete(key)
  if (form === undefined) return
  keptForms.set(key, form)
  if (keptForms.size > KEPT_FORM_LIMIT) {
    keptForms.delete([...keptForms.keys()][0])
  }
}

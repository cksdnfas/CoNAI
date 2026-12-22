/** api.storage with the revision this page last saw, so a change made in another window is noticed instead of overwritten. */
export function createStore(api) {
  const revisions = new Map()
  let queue = Promise.resolve()
  const inOrder = (task) => { const run = queue.then(task); queue = run.catch(() => undefined); return run }
  const read = async (key) => { const { value, revision } = await api.storage.get(key); return { value, revision } }
  return {
    get: (key) => inOrder(async () => { const { value, revision } = await read(key); revisions.set(key, revision); return value }),
    /** Rejects with status 409 when the stored value changed elsewhere; `overwrite` writes anyway. */
    set: (key, value, { overwrite = false } = {}) => inOrder(async () => {
      const known = overwrite ? (await read(key)).revision : revisions.get(key) ?? null
      revisions.set(key, (await api.storage.set(key, value, known)).revision)
    }),
    changedElsewhere: (key) => inOrder(async () => (await read(key)).revision !== (revisions.get(key) ?? null)),
  }
}

/** A stored value is limited to 64 KiB; this leaves room for the encoding around it. */
export const fits = (value) => new TextEncoder().encode(JSON.stringify(value)).length < 60_000

/**
 * Undo history of one document. `read()` gives the document as a string and `write(text, view)` puts one back; `view()` is what
 * goes with it but is no change of its own (the selected region). Changes with the same `group` in quick succession are one step.
 */
export function createHistory({ read, write, view, limit = 100 }) {
  let past = [], future = [], now = { text: read(), view: view() }, group = null, at = 0
  const step = (from, to) => {
    if (!from.length) return false
    to.push(now)
    now = from.pop()
    group = null
    write(now.text, now.view)
    return true
  }
  const undo = () => step(past, future)
  return {
    undo,
    redo: () => step(future, past),
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    /** Call after every change; false when nothing differs. */
    commit(key = null) {
      const text = read()
      if (text === now.text) return false
      const time = Date.now()
      if (!key || key !== group || time - at > 1500) { past.push(now); if (past.length > limit) past.shift() }
      now = { text, view: view() }
      future = []
      group = key
      at = time
      return true
    },
    /** Ends a run of typing, so the next change is a step of its own. */
    pause() { group = null },
    /** Keeps the selection of the current state up to date. */
    look() { now.view = view() },
    /** The current state, to come back to with `undoTo`. */
    mark: () => now,
    undoTo(mark) { if (past.includes(mark)) while (now !== mark && undo()); },
    reset() { past = []; future = []; now = { text: read(), view: view() }; group = null },
  }
}

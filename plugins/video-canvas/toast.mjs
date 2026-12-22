import { busy, errorText } from './conai-plugin.js'
import { $ } from './util.mjs'
import { ctx } from './state.mjs'

/** A short notice in the app's own place; an error inside an open dialog is shown there instead. */
export function toast(message, { error = false, action, key } = {}) {
  if (!message) return
  const text = error ? errorText(message) : message, line = error && $('modal').open && $('dialog-message')
  if (!line) return ctx.api.ui.notify(text, { tone: error ? 'error' : 'info', action, key })
  line.textContent = text; line.hidden = false
  line.scrollIntoView?.({ block: 'nearest' })
}
export const notice = (message, error = false) => toast(message, { error })
/** Tells a person about a failure: in the words the error has for them (its message goes back to the assistant whole), with the next step it offers. */
export const tell = (error, asError = true) => toast(error.notice ?? error.message, { error: asError, action: error.action })
/** Marks the pressed control, if there is one, busy while the work runs; a second press meanwhile does nothing. */
export const withBusy = async (el, fn) => el ? busy(el, fn) : fn()

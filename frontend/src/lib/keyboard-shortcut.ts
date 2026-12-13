import { useEffect, useLayoutEffect, useRef } from 'react'

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent)

/**
 * The key press belongs to a text field or an editor surface (CodeMirror, rich text and any other contenteditable
 * root), so page shortcuts leave it alone.
 */
export function isTypingTarget(event: { target: EventTarget | null }) {
  const target = event.target
  return target instanceof HTMLElement && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
}

/** Open dialogs, drawers, viewers and full-screen editors; a dialog's own keys check for one opened over it (count > 1). */
export function openDialogs() {
  return Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"], [aria-modal="true"]'))
    .filter(element => !element.closest('[inert]') && element.dataset.state !== 'closed' && window.getComputedStyle(element).pointerEvents !== 'none')
}

export function openDialogCount() {
  return openDialogs().length
}

/** Any open dialog, drawer, viewer or full-screen editor owns the keyboard while it is up. */
export function hasOpenDialog() {
  return openDialogCount() > 0
}

/** Skip hidden responsive controls, disabled fields and programmatic focus targets. */
export function dialogTabStops(dialog: HTMLElement) {
  return Array.from(dialog.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'))
    .filter(element => element.tabIndex >= 0 && !element.matches(':disabled') && !element.closest('[inert]')
      && element.getClientRects().length > 0 && getComputedStyle(element).visibility === 'visible')
}

/** Does the key press match a "Mod+Shift+K" chord? Mod is ⌘ on Apple devices and Ctrl elsewhere. */
function matchesShortcut(event: KeyboardEvent, keys: string) {
  const parts = keys.split('+')
  const key = parts[parts.length - 1].toLowerCase()
  const mod = parts.includes('Mod')
  const ctrl = parts.includes('Ctrl') || (mod && !isMac)
  const meta = mod && isMac
  // Letters also match by physical key, so a Korean IME layout still reaches the shortcut.
  const keyMatches = event.key.toLowerCase() === key || (/^[a-z]$/.test(key) && event.code === `Key${key.toUpperCase()}`)
  return keyMatches && event.ctrlKey === ctrl && event.metaKey === meta && event.altKey === parts.includes('Alt') && event.shiftKey === parts.includes('Shift')
}

/**
 * One document keydown listener for a "Mod+K"-style chord while `enabled`. The handler always sees its latest closure.
 * Typing in a field (`isTypingTarget`), IME composition, auto-repeat and events already handled are skipped.
 */
export function useHotkey(keys: string, handler: (event: KeyboardEvent) => void, enabled = true) {
  const handlerRef = useRef(handler)
  useLayoutEffect(() => {
    handlerRef.current = handler
  })

  useEffect(() => {
    if (!enabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || isTypingTarget(event) || !matchesShortcut(event, keys)) return
      handlerRef.current(event)
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [enabled, keys])
}

/**
 * Blur the focused text field so it commits what is typed (a tag input adds its text on blur) before a save reads the
 * state. The returned function puts focus back after the save, unless something else took it meanwhile.
 */
export function commitFocusedField() {
  const active = document.activeElement
  const typing = active instanceof HTMLElement && isTypingTarget({ target: active }) ? active : null
  typing?.blur()
  return () => {
    if (typing?.isConnected && (!document.activeElement || document.activeElement === document.body)) typing.focus({ preventScroll: true })
  }
}

/** Save a page after the focused field commits; dialogs and the chat dock own their own shortcuts. */
export function usePageSaveShortcut(onSave: (() => void) | undefined, saving = false) {
  const saveRef = useRef(onSave)
  const savingRef = useRef(saving)
  const timerRef = useRef<number | null>(null)
  const enabled = Boolean(onSave)

  useLayoutEffect(() => {
    saveRef.current = onSave
    savingRef.current = saving
  }, [onSave, saving])

  useEffect(() => {
    if (!enabled) return
    const handleKeyDown = (event: KeyboardEvent) => {
      // Shift+Mod+S is "save as" where a page offers it; this plain save never takes it over.
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || (event.key.toLowerCase() !== 's' && event.code !== 'KeyS')) return
      if (event.defaultPrevented || (event.target instanceof Element && event.target.closest('[data-chat-dock]')) || hasOpenDialog()) return
      event.preventDefault()
      if (event.repeat || savingRef.current || timerRef.current !== null) return
      const restoreFocus = commitFocusedField()
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        if (!savingRef.current && !hasOpenDialog()) saveRef.current?.()
        // The blur only commits the field: typing continues there unless something else took focus.
        restoreFocus()
      }, 0)
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [enabled])
}

const MAC_KEYS: Record<string, string> = { Mod: '⌘', Ctrl: '⌃', Alt: '⌥', Shift: '⇧' }

/** "Mod+Alt+1" → "Ctrl+Alt+1", or "⌘⌥1" on Apple devices, for tooltips and menus. */
export function formatShortcut(keys: string) {
  const parts = keys.split('+')
  return isMac ? parts.map((part) => MAC_KEYS[part] ?? part).join('') : parts.map((part) => (part === 'Mod' ? 'Ctrl' : part)).join('+')
}

/** A label with its shortcut in parentheses: "굵게 (Ctrl+B)". */
export function withShortcut(label: string, keys: string) {
  return `${label} (${formatShortcut(keys)})`
}

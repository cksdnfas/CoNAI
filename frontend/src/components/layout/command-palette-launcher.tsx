import { Suspense, lazy, useEffect, useEffectEvent, useSyncExternalStore, type RefObject } from 'react'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import { hasOpenDialog, openDialogs, useHotkey } from '@/lib/keyboard-shortcut'

// The palette loads on first use, so it never weighs on the shell's first load.
const CommandPaletteLazy = lazy(() => import('./command-palette').then((module) => ({ default: module.CommandPalette })))

const CLOSED = { open: false, itemEntries: [] as ActionMenuEntry[] }
let palette = CLOSED
/** Stays mounted after the first open, so closing goes through the dialog and focus returns to where it was. */
let isLoaded = false
const listeners = new Set<() => void>()

function setPalette(next: typeof palette) {
  palette = next
  isLoaded ||= next.open
  listeners.forEach((listener) => listener())
}

/** The items open on screen, each with its ⋯ list. */
const itemSources: Array<{ anchor: RefObject<HTMLElement | null>; entries: () => ActionMenuEntry[] }> = []

/**
 * Offer the ⋯ list of the item this surface shows as the palette's 이 항목 group. `anchor` is an element of the surface
 * and tells which window is the item's. For the item that is open only, never for tiles or rows.
 */
export function usePaletteItem(anchor: RefObject<HTMLElement | null>, entries: () => ActionMenuEntry[]) {
  const readEntries = useEffectEvent(entries)
  useEffect(() => {
    const source = { anchor, entries: () => readEntries() }
    itemSources.push(source)
    return () => { itemSources.splice(itemSources.indexOf(source), 1) }
  }, [anchor])
}

/** The item of the top-most dialog, or of the page while no dialog is open. */
function currentItem() {
  const top = openDialogs().at(-1) ?? null
  return itemSources.filter(({ anchor }) => anchor.current && anchor.current.closest('[role="dialog"]') === top).at(-1)
}

/** Open the command palette, from the shortcut or a menu (touch screens have no Ctrl/⌘+K). */
export function openCommandPalette() {
  if (!palette.open) setPalette({ open: true, itemEntries: currentItem()?.entries() ?? [] })
}

const closeCommandPalette = () => setPalette(CLOSED)

/**
 * Ctrl/⌘+K opens the palette. Text fields and editor surfaces keep the key (`isTypingTarget`), and an open dialog,
 * viewer or full-screen editor (the image editor) owns the keyboard, so the palette does not open over it, unless it
 * shows an item (`usePaletteItem`).
 */
export function CommandPaletteLauncher() {
  const { open, itemEntries } = useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, () => palette)

  useHotkey('Mod+K', (event) => {
    if (hasOpenDialog() && !currentItem()) return
    event.preventDefault()
    openCommandPalette()
  }, !open)

  return isLoaded ? (
    <Suspense fallback={null}>
      <CommandPaletteLazy open={open} itemEntries={itemEntries} onClose={closeCommandPalette} />
    </Suspense>
  ) : null
}

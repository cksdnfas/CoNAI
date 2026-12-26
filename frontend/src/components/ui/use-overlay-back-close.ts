import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigationType, type Blocker, type createHashRouter } from 'react-router-dom'
import { createRandomUuid } from '@/lib/random-uuid'

interface UseOverlayBackCloseOptions {
  open: boolean
  onClose: () => void
  enabled?: boolean
  /** The page blocker confirms this draft before a POP can unmount the dialog. */
  draft?: { message: string; discard: () => void }
  /**
   * A fixed name for the history entry, for a screen that is up again when its page comes back or reloads: it takes up
   * the entry it left there instead of stacking another. Without it every opening gets an entry of its own.
   */
  entryName?: string
  /** With `entryName`: browser forward came back to the entry after back closed the screen, so it shows again. */
  onReopen?: () => void
}

/** Starts the id of an entry without an `entryName`: nothing shows it again once its overlay is gone. */
const UNNAMED_ENTRY = 'opening:'
/** The entry of every open overlay, the top one last, and where the page stood when it was added. */
const heldEntries = new Map<string, { index: number | undefined; href: string; draft?: UseOverlayBackCloseOptions['draft'] }>()
/** Entries left behind below a page opened from their overlay. */
const entriesBelowPage = new Set<string>()
/** The router's index of the page on screen (see `useOverlayHistory`); the overlays opened on it share it. */
let pageIndex: number | undefined
// The browser can be ahead of the rendered page during a lazy navigation or a blocked POP.
let historyIndex: number | undefined
let guardState: Blocker['state'] = 'unblocked'
let rollback: 'pending' | 'returned' | undefined
const confirmedPops = new WeakSet<PopStateEvent>()

function readHistoryState() {
  return (window.history.state ?? {}) as { idx?: number; __conaiOverlayBackClose?: string }
}

/** PUSH and REPLACE update history without a popstate. Follow them before React renders the next page. */
export function trackHashHistory(router: ReturnType<typeof createHashRouter>) {
  historyIndex = readHistoryState().idx
  return router.subscribe(({ blockers }) => {
    historyIndex = readHistoryState().idx ?? historyIndex
    guardState = blockers.values().next().value?.state ?? 'unblocked'
    if (guardState === 'blocked' && historyIndex !== pageIndex) rollback = 'pending'
    finishRollback()
  })
}

/** Back within the page shares its index and goes through the dialog's own close confirmation. */
export function overlayLeaveMessage() {
  if (historyIndex === pageIndex) return
  for (const entry of heldEntries.values()) {
    if (entry.draft && entry.index !== historyIndex) return entry.draft.message
  }
}

/** Whether the page stands on the history entry of the overlay with this `entryName`. */
export function isOnOverlayEntry(entryName: string) {
  return readHistoryState().__conaiOverlayBackClose === entryName
}

const overlayRewinds = new WeakSet<PopStateEvent>()
/** The history step for a close or a restored opening has not delivered its popstate yet. */
let isRewinding = false

// Register before createHashRouter and the overlays. Capture alone does not guarantee that order:
// Chromium calls the popstate listeners of window in the order they were added, capture or not.
if (typeof window !== 'undefined') {
  window.addEventListener('popstate', (event) => {
    const state = readHistoryState()
    if (historyIndex !== undefined) {
      // A typed hash adds one entry with no idx. Without a delta the router ignores its blocker.
      historyIndex = state.idx ?? historyIndex + 1
      if (state.idx == null) window.history.replaceState({ ...state, idx: historyIndex, key: createRandomUuid() }, '')
    }
    // React Router consumes this POP without notifying subscribers. Never skip a closed overlay on this step.
    if (rollback === 'pending') {
      rollback = 'returned'
      overlayRewinds.add(event)
      finishRollback()
      return
    }
    // The router may clear the blocker synchronously on replay.
    if (guardState === 'proceeding') confirmedPops.add(event)
    const isRewind = isRewinding
    if (isRewind) {
      isRewinding = false
      overlayRewinds.add(event)
    }
    // Same address, so the router reports no move.
    if (guardState === 'unblocked' && historyIndex === pageIndex) stepOverGoneEntry(isRewind)
  }, true)
}

function rewindOverlayEntry() {
  isRewinding = true
  window.history.back()
}

// The entry of an overlay that closed to make way for another one opened in the same update (see `handOff`).
let pendingOverlayHandoff: string | null = null

/**
 * On the entry of an overlay that is gone nothing shows, and back would do nothing: go on to the page opened from the
 * overlay, or back to the page below it.
 */
function stepOverGoneEntry(cameBack: boolean) {
  const entryId = readHistoryState().__conaiOverlayBackClose
  if (!entryId?.startsWith(UNNAMED_ENTRY) || heldEntries.has(entryId) || entryId === pendingOverlayHandoff) return
  if (cameBack) entriesBelowPage.add(entryId)
  if (!cameBack && entriesBelowPage.has(entryId)) window.history.forward()
  else rewindOverlayEntry()
}

// The answer and the router's rollback can arrive in either order. Leave replays from the rollback entry.
// Only Stay needs to recover the exact position among entries sharing the page index.
function finishRollback() {
  if (rollback !== 'returned' || guardState === 'blocked') return
  rollback = undefined
  if (guardState !== 'unblocked' || historyIndex !== pageIndex) return
  const current = readHistoryState().__conaiOverlayBackClose
  if (current && !heldEntries.has(current)) {
    stepOverGoneEntry(true)
    return
  }
  let steps = 0
  for (const [id, entry] of heldEntries) {
    if (entry.index !== pageIndex || entry.href !== window.location.href) continue
    steps = id === current ? 0 : steps + 1
  }
  if (steps > 0) {
    isRewinding = true
    window.history.go(steps)
  }
}

/**
 * Keep the overlays' history entries right as the router moves between pages. Used once, in the app shell. It runs after
 * the router took the step, so a step held back by an unsaved-changes question is left alone.
 */
export function useOverlayHistory() {
  const location = useLocation()
  const navigationType = useNavigationType()

  useEffect(() => {
    if (guardState !== 'unblocked' || rollback) return
    const state = readHistoryState()
    const changedPage = state.idx !== pageIndex
    const cameBack = pageIndex !== undefined && state.idx !== undefined && state.idx < pageIndex
    pageIndex = state.idx
    if (isRewinding) return
    if (state.__conaiOverlayBackClose) {
      // The popstate listener already handled steps within this page.
      if (changedPage) stepOverGoneEntry(cameBack)
      return
    }

    // A link to the page that is open already replaces the entry's state, id and all. After a back press the overlay
    // still holds its entry here: the router hears of the step first.
    const [topId, top] = [...heldEntries].at(-1) ?? []
    if (navigationType === 'REPLACE' && top && top.index === state.idx && top.href === window.location.href) {
      window.history.replaceState({ ...state, __conaiOverlayBackClose: topId }, '', window.location.href)
    }
  }, [location, navigationType])
}

/**
 * Close one open overlay before browser back navigates away from the current page.
 * `handOff()` before closing lets an overlay opened in the same update take over this one's history entry,
 * so the switch neither rewinds nor stacks one: back then closes the new overlay straight to the page.
 */
export function useOverlayBackClose({ open, onClose, enabled = true, entryName, onReopen, draft }: UseOverlayBackCloseOptions) {
  // The history entry of this opening, null without one. Each opening gets its own id: a page opened from the overlay
  // leaves that entry behind, and back to it must close a later opening.
  const entryRef = useRef<string | null>(null)
  const handOffRef = useRef(false)
  const openRef = useRef(open)
  const onCloseRef = useRef(onClose)
  const onReopenRef = useRef(onReopen)
  // Bumped after a browser-back close attempt so a declined close (e.g. discard confirm cancelled) re-pushes the entry.
  const [backCloseAttempt, setBackCloseAttempt] = useState(0)

  useEffect(() => {
    openRef.current = open
  }, [open])

  useEffect(() => {
    onCloseRef.current = onClose
    onReopenRef.current = onReopen
  }, [onClose, onReopen])

  useEffect(() => {
    if (typeof window === 'undefined' || !enabled) {
      return
    }

    if (open) {
      if (entryRef.current !== null) {
        const entry = heldEntries.get(entryRef.current)
        if (entry) entry.draft = draft
        return
      }
      // Strict Mode replays mount effects. Only the surviving setup should write a history entry.
      let cancelled = false
      const addEntry = () => {
        if (cancelled) return
        // Another overlay closed in the same update and its step back is under way: an entry added now would be stepped over.
        if (isRewinding) {
          window.addEventListener('popstate', addEntry, { once: true })
          return
        }
        const baseState = window.history.state && typeof window.history.state === 'object'
          ? window.history.state
          : {}
        const takeOver = pendingOverlayHandoff !== null && baseState.__conaiOverlayBackClose === pendingOverlayHandoff
        pendingOverlayHandoff = null
        const entryId = entryName ?? `${UNNAMED_ENTRY}${createRandomUuid()}`

        if (!isOnOverlayEntry(entryId)) {
          window.history[takeOver ? 'replaceState' : 'pushState']({
            ...baseState,
            __conaiOverlayBackClose: entryId,
          }, '', window.location.href)
        }
        entryRef.current = entryId
        heldEntries.set(entryId, { index: readHistoryState().idx, href: window.location.href, draft })
      }
      queueMicrotask(addEntry)
      return () => { cancelled = true }
    }

    if (entryRef.current !== null) {
      const entryId = entryRef.current
      const handingOff = handOffRef.current
      handOffRef.current = false
      entryRef.current = null
      heldEntries.delete(entryId)
      if (window.history.state?.__conaiOverlayBackClose !== entryId) return

      if (handingOff) {
        // Give the next overlay until the next task to take over this entry.
        pendingOverlayHandoff = entryId
        window.setTimeout(() => {
          if (pendingOverlayHandoff !== entryId) return
          pendingOverlayHandoff = null
          if (window.history.state?.__conaiOverlayBackClose !== entryId) return
          rewindOverlayEntry()
        }, 0)
        return
      }

      rewindOverlayEntry()
    }
  }, [backCloseAttempt, draft, enabled, entryName, open])

  useEffect(() => {
    if (typeof window === 'undefined' || !enabled) {
      return
    }

    const handlePopState = (event: PopStateEvent) => {
      if (guardState === 'blocked') return
      if (confirmedPops.has(event)) {
        // A query change can keep the dialog's parent mounted. Close without asking again.
        const entry = entryRef.current && heldEntries.get(entryRef.current)
        if (entry && entry.index !== historyIndex) entry.draft?.discard()
        return
      }
      if (entryName && !openRef.current && isOnOverlayEntry(entryName)) {
        // A dialog above that closes after this overlay rewinds onto the entry this one could not take back: step over it.
        if (overlayRewinds.has(event)) rewindOverlayEntry()
        else onReopenRef.current?.()
        return
      }
      if (entryRef.current === null || overlayRewinds.has(event)) return
      if (window.history.state?.__conaiOverlayBackClose === entryRef.current) return

      heldEntries.delete(entryRef.current)
      entryRef.current = null
      if (openRef.current) {
        onCloseRef.current()
        setBackCloseAttempt((current) => current + 1)
      }
    }

    window.addEventListener('popstate', handlePopState)
    return () => {
      window.removeEventListener('popstate', handlePopState)
      const entryId = entryRef.current
      if (entryId === null) {
        return
      }

      entryRef.current = null
      heldEntries.delete(entryId)
      if (window.history.state?.__conaiOverlayBackClose === entryId) rewindOverlayEntry()
    }
  }, [enabled, entryName])

  const handOff = useCallback(() => {
    handOffRef.current = true
  }, [])

  return { handOff }
}

import { useCallback, useEffect, useRef, useState } from 'react'
import { createRandomUuid } from '@/lib/random-uuid'

interface UseOverlayBackCloseOptions {
  open: boolean
  onClose: () => void
  enabled?: boolean
}

const overlayRewinds = new WeakSet<PopStateEvent>()

/** Only the popstate caused by this close should be ignored by other overlays. */
function rewindOverlayEntry() {
  window.addEventListener('popstate', (event) => overlayRewinds.add(event), { capture: true, once: true })
  window.history.back()
}

// The entry of an overlay that closed to make way for another one opened in the same update (see `handOff`).
let pendingOverlayHandoff: string | null = null

/**
 * Close one open overlay before browser back navigates away from the current page.
 * `handOff()` before closing lets an overlay opened in the same update take over this one's history entry,
 * so the switch neither rewinds nor stacks one: back then closes the new overlay straight to the page.
 */
export function useOverlayBackClose({ open, onClose, enabled = true }: UseOverlayBackCloseOptions) {
  // The history entry of this opening, null without one. Each opening gets its own id: a page opened from the overlay
  // leaves that entry behind, and back to it must close a later opening.
  const entryRef = useRef<string | null>(null)
  const handOffRef = useRef(false)
  const openRef = useRef(open)
  const onCloseRef = useRef(onClose)
  // Bumped after a browser-back close attempt so a declined close (e.g. discard confirm cancelled) re-pushes the entry.
  const [backCloseAttempt, setBackCloseAttempt] = useState(0)

  useEffect(() => {
    openRef.current = open
  }, [open])

  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  useEffect(() => {
    if (typeof window === 'undefined' || !enabled) {
      return
    }

    if (open && entryRef.current === null) {
      // Strict Mode replays mount effects. Only the surviving setup should write a history entry.
      let cancelled = false
      queueMicrotask(() => {
        if (cancelled) return
        const baseState = window.history.state && typeof window.history.state === 'object'
          ? window.history.state
          : {}
        const takeOver = pendingOverlayHandoff !== null && baseState.__conaiOverlayBackClose === pendingOverlayHandoff
        pendingOverlayHandoff = null
        const entryId = createRandomUuid()

        window.history[takeOver ? 'replaceState' : 'pushState']({
          ...baseState,
          __conaiOverlayBackClose: entryId,
        }, '', window.location.href)
        entryRef.current = entryId
      })
      return () => { cancelled = true }
    }

    if (!open && entryRef.current !== null) {
      const entryId = entryRef.current
      const handingOff = handOffRef.current
      handOffRef.current = false
      entryRef.current = null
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
  }, [backCloseAttempt, enabled, open])

  useEffect(() => {
    if (typeof window === 'undefined' || !enabled) {
      return
    }

    const handlePopState = (event: PopStateEvent) => {
      if (entryRef.current === null || overlayRewinds.has(event)) return
      if (window.history.state?.__conaiOverlayBackClose === entryRef.current) return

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
      if (window.history.state?.__conaiOverlayBackClose === entryId) rewindOverlayEntry()
    }
  }, [enabled])

  const handOff = useCallback(() => {
    handOffRef.current = true
  }, [])

  return { handOff }
}

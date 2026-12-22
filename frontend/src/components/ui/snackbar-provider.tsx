import type { PropsWithChildren, ReactNode } from 'react'
import { useCallback, useMemo, useRef, useState } from 'react'
import { Snackbar } from './snackbar'
import { SnackbarContext, type ShowSnackbarOptions, type SnackbarTone, type SnackbarAction } from './snackbar-context'

const INFO_DURATION_MS = 2800
const ACTION_DURATION_MS = 10000
/** Errors stay visible long enough to read (and hover pauses them further); they can always be closed by hand. */
const MIN_ERROR_DURATION_MS = 8000
const MAX_VISIBLE_SNACKBARS = 3

interface SnackbarItem {
  id: number
  message: string
  content?: ReactNode
  action?: SnackbarAction
  secondaryAction?: SnackbarAction
  key?: string
  tone: SnackbarTone
  durationMs: number | null
  nonce: number
  repeatCount: number
}

export function SnackbarProvider({ children }: PropsWithChildren) {
  const [items, setItems] = useState<SnackbarItem[]>([])
  const nextIdRef = useRef(0)

  const dismissSnackbar = useCallback((id: number) => {
    setItems((current) => current.filter((item) => item.id !== id))
  }, [])

  const closeSnackbar = useCallback((key?: string) => {
    setItems((current) => key === undefined ? [] : current.filter((item) => item.key !== key))
  }, [])

  const showSnackbar = useCallback(({ message, content, action, secondaryAction, key, tone = 'info', durationMs }: ShowSnackbarOptions) => {
    const hasAction = Boolean(action ?? secondaryAction)
    const defaultDuration = hasAction ? ACTION_DURATION_MS : INFO_DURATION_MS
    const timedDurationMs = tone === 'error'
      ? Math.max(durationMs ?? (hasAction ? ACTION_DURATION_MS : MIN_ERROR_DURATION_MS), MIN_ERROR_DURATION_MS)
      : durationMs ?? defaultDuration
    const resolvedDurationMs = durationMs === null ? null : timedDurationMs

    setItems((current) => {
      const newest = current[current.length - 1]
      const matchIndex = key !== undefined
        ? current.findIndex((item) => item.key === key)
        : !hasAction && newest && !newest.action && !newest.secondaryAction && newest.key === undefined && newest.message === message && newest.tone === tone ? current.length - 1 : -1
      if (matchIndex >= 0) {
        // Keyed results replace one reply's card; ordinary repeated messages keep their counter.
        return current.map((item, index) => index === matchIndex
          ? { ...item, message, content, action, secondaryAction, tone, durationMs: resolvedDurationMs, nonce: item.nonce + 1, repeatCount: key !== undefined ? 1 : item.repeatCount + 1 }
          : item)
      }

      nextIdRef.current += 1
      const nextItem: SnackbarItem = { id: nextIdRef.current, message, content, action, secondaryAction, key, tone, durationMs: resolvedDurationMs, nonce: 0, repeatCount: 1 }
      const next = [...current, nextItem]
      // Ordinary notices must not push out a card that waits for its result.
      const overflow = next.filter((item) => item.durationMs !== null).slice(0, -MAX_VISIBLE_SNACKBARS)
      return next.filter((item) => !overflow.includes(item))
    })
  }, [])

  const value = useMemo(
    () => ({
      showSnackbar,
      closeSnackbar,
    }),
    [closeSnackbar, showSnackbar],
  )

  return (
    <SnackbarContext.Provider value={value}>
      {children}
      {/* Bottom-right stack of the page side, clear of a docked chat panel, the selection bar and a page's own bottom bar: newest card sits at the bottom, closest to the corner. */}
      <div className="pointer-events-none fixed left-0 right-[var(--chat-dock-width,0px)] bottom-[calc(var(--shell-float-bottom)+var(--selection-bar-height,0px)+var(--page-bottom-bar,0px))] z-toast flex flex-col items-end gap-2 p-4 sm:p-6">
        {items.map((item) => (
          <SnackbarStackItem key={item.id} item={item} onDismiss={dismissSnackbar} />
        ))}
      </div>
    </SnackbarContext.Provider>
  )
}

function SnackbarStackItem({ item, onDismiss }: { item: SnackbarItem; onDismiss: (id: number) => void }) {
  const { id } = item
  const handleClose = useCallback(() => onDismiss(id), [id, onDismiss])

  return (
    <Snackbar
      message={item.message}
      content={item.content}
      action={item.action}
      secondaryAction={item.secondaryAction}
      tone={item.tone}
      durationMs={item.durationMs}
      nonce={item.nonce}
      repeatCount={item.repeatCount}
      onClose={handleClose}
    />
  )
}

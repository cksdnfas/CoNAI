import { createContext, createElement, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type PropsWithChildren } from 'react'
import { useBlocker, type BlockerFunction, type Location } from 'react-router-dom'
import { useBlockerConfirm, useUnsavedChangesConfirm } from '@/components/ui/use-blocker-confirm'
import { overlayLeaveMessage } from '@/components/ui/use-overlay-back-close'
import { useUnloadGuard } from '@/lib/use-unload-guard'

/** Which navigations leave a guarded draft: false = another path, true = another path or query, or a custom test. */
export type GuardedLeave = boolean | ((current: Location, next: Location) => boolean)

type Guard = { message: string; leaves: GuardedLeave }
type Register = (id: string, guard: Guard) => () => void
const GuardContext = createContext<Register>(() => () => {})

type ConfirmedExit = {
  /** Ask once about the drafts that going to `path` would lose; `true` when there are none or the user leaves. */
  confirmExit: (current: Location, path: string) => Promise<boolean>
  /** Run one navigation to `path` that was already confirmed; every other navigation stays guarded. */
  exitTo: (path: string, navigate: () => void) => void
}
const ConfirmedExitContext = createContext<ConfirmedExit>({ confirmExit: async () => true, exitTo: (_path, navigate) => navigate() })

function leavesDraft(leaves: GuardedLeave, current: Location, next: Location) {
  if (typeof leaves === 'function') return leaves(current, next)
  return current.pathname !== next.pathname || (leaves && current.search !== next.search)
}

function draftMessages(guards: Record<string, Guard>, current: Location, next: Location) {
  return [...new Set(Object.values(guards).filter((guard) => leavesDraft(guard.leaves, current, next)).map((guard) => guard.message))]
}

/**
 * React Router consults only the last registered blocker, so this provider owns the app's single one and combines
 * every page editor's, native draft's and settings overlay's guard. Never call useBlocker elsewhere.
 */
export function UnsavedSettingsGuardProvider({ children }: PropsWithChildren) {
  const [guards, setGuards] = useState<Record<string, Guard>>({})
  const [matchedMessages, setMatchedMessages] = useState<string[]>([])
  const register = useCallback<Register>((id, guard) => {
    setGuards((current) => ({ ...current, [id]: guard }))
    return () => setGuards((current) => { const next = { ...current }; delete next[id]; return next })
  }, [])
  useUnloadGuard(Object.keys(guards).length > 0)
  const confirmedPath = useRef<string | null>(null)
  const shouldBlock = useCallback<BlockerFunction>(({ currentLocation, nextLocation, historyAction }) => {
    if (confirmedPath.current === nextLocation.pathname) return false
    const messages = draftMessages(guards, currentLocation, nextLocation)
    if (historyAction === 'POP' && messages.length === 0) {
      const message = overlayLeaveMessage()
      if (message) messages.push(message)
    }
    if (messages.length === 0) {
      return false
    }
    setMatchedMessages(messages)
    return true
  }, [guards])
  const confirmUnsaved = useUnsavedChangesConfirm()
  const confirmedExit = useMemo<ConfirmedExit>(() => ({
    confirmExit: async (current, path) => {
      const messages = draftMessages(guards, current, { ...current, pathname: path, search: '', hash: '' })
      return messages.length === 0 || confirmUnsaved(messages.join('\n'))
    },
    exitTo: (path, navigate) => {
      // The router asks the blocker before navigate() returns, so the pass never outlives this call.
      confirmedPath.current = path
      try { navigate() } finally { confirmedPath.current = null }
    },
  }), [guards, confirmUnsaved])
  const fallbackMessages = [...new Set(Object.values(guards).map((guard) => guard.message))]
  useBlockerConfirm(useBlocker(shouldBlock), (matchedMessages.length > 0 ? matchedMessages : fallbackMessages).join('\n'))
  return createElement(GuardContext.Provider, { value: register },
    createElement(ConfirmedExitContext.Provider, { value: confirmedExit }, children))
}

/** For an action that must ask about unsaved drafts before it runs and leaves the page after (sign-out). */
export function useConfirmedExit() {
  return useContext(ConfirmedExitContext)
}

/** Shared by page editors, native drafts and settings dialogs; a custom `leaves` test must keep a stable identity. */
export function useUnsavedSettingsGuard(hasUnsavedChanges: boolean, confirmMessage: string, leaves: GuardedLeave = false) {
  const register = useContext(GuardContext)
  const id = useId()
  useEffect(() => hasUnsavedChanges ? register(id, { message: confirmMessage, leaves }) : undefined, [hasUnsavedChanges, confirmMessage, leaves, register, id])
}

/** A page editor's guarded leave and its own successful save/delete navigation. */
export function useEditorPageGuard(hasUnsavedChanges: boolean, confirmMessage: string, leaves: GuardedLeave, allowLeave?: (current: Location, next: Location) => boolean) {
  const mounted = useRef(true)
  const allowedNavigation = useRef<string | null>(null)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const guardedLeave = useCallback((current: Location, next: Location) => {
    if (allowedNavigation.current === `${next.pathname}${next.search}`) {
      allowedNavigation.current = null
      return false
    }
    return !allowLeave?.(current, next) && leavesDraft(leaves, current, next)
  }, [allowLeave, leaves])
  useUnsavedSettingsGuard(hasUnsavedChanges, confirmMessage, guardedLeave)
  const allowNavigation = useCallback((path: string, navigate: () => void) => {
    allowedNavigation.current = path
    try { navigate() } finally { allowedNavigation.current = null }
  }, [])
  return { mounted, allowNavigation }
}

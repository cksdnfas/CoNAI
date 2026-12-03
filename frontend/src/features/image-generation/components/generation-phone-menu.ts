import { useEffect, useSyncExternalStore } from 'react'
import { useMinWidth } from '@/lib/use-min-width'
import { usePortalTargetById } from './generation-toolbar-status'

/** Tailwind `sm`: below it the engine status and layout picker move from the page toolbar into the Generate bar's "…" menu. */
const SM_MIN_WIDTH = 640

let menuSlot: HTMLElement | null = null
let barCount = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Callback ref of the status slot inside the open "…" menu; null while the menu is closed. */
export function setPhoneMenuStatusSlot(element: HTMLElement | null) {
  if (menuSlot === element) return
  menuSlot = element
  emit()
}

/** A Generate bar that owns a "…" menu calls this while mounted; without one the toolbar keeps the tools. */
export function useRegisterPhoneToolsMenu(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return undefined
    barCount += 1
    emit()
    return () => {
      barCount -= 1
      emit()
    }
  }, [enabled])
}

/** True on a phone-width screen while some Generate bar can host the tools in its menu. */
export function usePhoneToolsInMenu() {
  const wide = useMinWidth(SM_MIN_WIDTH)
  const hasMenu = useSyncExternalStore(subscribe, () => barCount > 0, () => false)
  return !wide && hasMenu
}

/** Where a panel portals its engine status: the toolbar slot, or the open "…" menu on a phone (null while it is closed). */
export function useToolbarStatusTarget(toolbarSlotId: string | undefined) {
  const toolbarTarget = usePortalTargetById(toolbarSlotId)
  const slot = useSyncExternalStore(subscribe, () => menuSlot, () => null)
  return usePhoneToolsInMenu() ? slot : toolbarTarget
}

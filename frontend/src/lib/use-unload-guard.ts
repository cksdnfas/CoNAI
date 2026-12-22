import { useEffect } from 'react'

/** Until the returned function runs, reloading or closing the tab asks first (the browser's own prompt). */
export function guardUnload() {
  const guard = (event: BeforeUnloadEvent) => {
    event.preventDefault()
    event.returnValue = ''
  }
  window.addEventListener('beforeunload', guard)
  return () => window.removeEventListener('beforeunload', guard)
}

/** `guardUnload` while `active`. For unsaved edits anywhere. */
export function useUnloadGuard(active: boolean) {
  useEffect(() => (active ? guardUnload() : undefined), [active])
}

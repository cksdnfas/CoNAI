/** Press-and-hold timing for the shared Tip: a held finger shows the control's name, the lift after it must not click. */
export const TOUCH_HOLD_MS = 500
export const TOUCH_HOLD_LINGER_MS = 1500
const MOVE_TOLERANCE_PX = 10

type PointerLike = { pointerType: string; clientX: number; clientY: number }
type Timers = { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (id: unknown) => void }

const browserTimers: Timers = {
  setTimeout: (fn, ms) => window.setTimeout(fn, ms),
  clearTimeout: (id) => window.clearTimeout(id as number),
}

export function createTouchHold(onOpenChange: (open: boolean) => void, timers: Timers = browserTimers) {
  let holdTimer: unknown = null
  let lingerTimer: unknown = null
  let pressing = false
  let shown = false
  let swallowClick = false
  let origin = { x: 0, y: 0 }

  const clearHold = () => {
    if (holdTimer !== null) timers.clearTimeout(holdTimer)
    holdTimer = null
  }
  const clearLinger = () => {
    if (lingerTimer !== null) timers.clearTimeout(lingerTimer)
    lingerTimer = null
  }
  const release = () => {
    pressing = false
    clearHold()
    if (shown && lingerTimer === null) {
      lingerTimer = timers.setTimeout(() => {
        lingerTimer = null
        shown = false
        onOpenChange(false)
      }, TOUCH_HOLD_LINGER_MS)
    }
  }

  return {
    down(event: PointerLike) {
      if (event.pointerType !== 'touch') return
      clearHold()
      clearLinger()
      shown = false
      swallowClick = false
      pressing = true
      origin = { x: event.clientX, y: event.clientY }
      holdTimer = timers.setTimeout(() => {
        holdTimer = null
        shown = true
        swallowClick = true
        onOpenChange(true)
      }, TOUCH_HOLD_MS)
    },
    move(event: PointerLike) {
      if (!pressing || shown) return
      if (Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > MOVE_TOLERANCE_PX) {
        pressing = false
        clearHold()
      }
    },
    up: release,
    cancel: release,
    /** True once after a hold: the click that follows the lift must be dropped. */
    consumeClick() {
      const swallow = swallowClick
      swallowClick = false
      return swallow
    },
    /** True while a hold is pending or its tooltip is up; Radix's own close requests (pointer leave on lift) are ignored then. */
    active: () => pressing || shown,
    dispose() {
      clearHold()
      clearLinger()
    },
  }
}

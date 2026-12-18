import { useEffect, useRef, type DragEvent, type PointerEvent } from 'react'
import { setDragCountBadge } from './drag-count-badge'

type EffectAllowed = DataTransfer['effectAllowed']

/**
 * Starts dragging list items (`ids`) to move them; `type` keeps one browser's drags out of another's drops. A
 * `badgeLabel` swaps the ghost for a count badge.
 */
export function startMoveDrag(event: DragEvent, type: string, ids: string[], { effectAllowed = 'move', badgeLabel }: { effectAllowed?: EffectAllowed; badgeLabel?: string } = {}) {
  event.dataTransfer.setData(type, JSON.stringify(ids))
  event.dataTransfer.effectAllowed = effectAllowed
  if (badgeLabel) setDragCountBadge(event.dataTransfer, badgeLabel)
}

/** Whether a drag over a drop zone is one of ours (a move) rather than files from the computer (an import). */
export function isMoveDrag(event: DragEvent, type: string) {
  return event.dataTransfer.types.includes(type)
}

/** The ids a move drop carries; null when it is not a move of ours (files from the computer, unrelated payloads). */
export function droppedIds(event: DragEvent, type: string) {
  const dragged = event.dataTransfer.getData(type)
  if (!dragged) return null
  try {
    const ids: unknown = JSON.parse(dragged)
    return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? ids as string[] : []
  } catch {
    return []
  }
}

/**
 * The source side of a move drag of `type`. Allowing a target is the page's call (`useDropTarget`'s `accepts`), which
 * reads `getDraggedIds()` because a dragover cannot read the payload. With `trackPointer` on the source's
 * `onPointerDown`, a touch or pen long-press does not start a drag, so it stays the row's context menu.
 */
export function useMoveDrag(type: string, { effectAllowed }: { effectAllowed?: EffectAllowed } = {}) {
  const dragged = useRef<string[]>([])
  const pointerType = useRef('mouse')

  // The source may unmount mid-drag (a move re-renders the list), so its own onDragEnd never runs. The drop clear waits
  // a task so the drop target's `accepts` still sees the ids.
  useEffect(() => {
    const clear = () => { dragged.current = [] }
    const clearAfterDrop = () => window.setTimeout(clear)
    document.addEventListener('dragend', clear, true)
    document.addEventListener('drop', clearAfterDrop, true)
    return () => {
      document.removeEventListener('dragend', clear, true)
      document.removeEventListener('drop', clearAfterDrop, true)
    }
  }, [])

  return {
    getDraggedIds: () => dragged.current,
    trackPointer: (event: PointerEvent) => { pointerType.current = event.pointerType },
    /** Starts the drag of `ids`; false (and the drag is cancelled) when a touch or pen press began it. */
    start: (event: DragEvent, ids: string[], badgeLabel?: string) => {
      if (pointerType.current !== 'mouse') {
        event.preventDefault()
        return false
      }
      dragged.current = ids
      startMoveDrag(event, type, ids, { effectAllowed, badgeLabel })
      return true
    },
    end: () => { dragged.current = [] },
    isDrag: (event: DragEvent) => isMoveDrag(event, type),
    readDrop: (event: DragEvent) => droppedIds(event, type),
  }
}

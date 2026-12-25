import { useEffect, useEffectEvent, useRef, type ReactNode } from 'react'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { releaseFocus } from './audio-waveform'

/** The board's window-scrolled list; it brings the row in hand into view and leaves the keyboard to the board. */
export function AudioBoardList<T extends { key: string }>({ entries, activeKey, busy, onEnd, children }: {
  entries: T[]
  activeKey: string | null
  busy: boolean
  onEnd: () => void
  children: (entry: T) => ReactNode
}) {
  const list = useRef<VirtuosoHandle>(null)
  const reveal = useEffectEvent((key: string) => {
    const row = document.querySelector(`[data-board-row="${CSS.escape(key)}"]`)
    if (row) { row.scrollIntoView({ block: 'nearest' }); return }
    const index = entries.findIndex((entry) => entry.key === key)
    if (index >= 0) list.current?.scrollToIndex({ index, align: 'center' })
  })
  useEffect(() => { if (activeKey) reveal(activeKey) }, [activeKey])
  return (
    <div aria-busy={busy} className={busy ? 'opacity-60' : undefined} onMouseDown={(event) => {
      if (!(event.target as HTMLElement).closest('button, [role="button"]')) return
      event.preventDefault()
      releaseFocus()
    }}>
      <Virtuoso
        ref={list}
        useWindowScroll
        data={entries}
        computeItemKey={(_, entry) => entry.key}
        increaseViewportBy={600}
        endReached={onEnd}
        itemContent={(_, entry) => children(entry)}
      />
    </div>
  )
}

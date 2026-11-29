import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { layoutMasonry } from '@/lib/masonry-layout'

/** Cards rendered beyond each edge of the viewport, in viewport heights. */
const OVERSCAN_VIEWPORTS = 1

interface VirtualMasonryProps<T> {
  items: readonly T[]
  columnCount: number
  columnGap: number
  rowGap: number
  getItemKey: (item: T) => string
  /** Card height at this column width before it renders; the measured height replaces it afterwards. */
  estimateItemHeight: (item: T, columnWidth: number) => number
  renderItem: (item: T) => ReactNode
  /** Scroll with the page. Otherwise this component is the scroller, styled by `style`. */
  useWindowScroll?: boolean
  style?: CSSProperties
}

interface RenderWindow {
  top: number
  bottom: number
}

/** Virtualized masonry: every card goes under the column that ends highest, so the layout follows the list order. */
export function VirtualMasonry<T>({
  items,
  columnCount,
  columnGap,
  rowGap,
  getItemKey,
  estimateItemHeight,
  renderItem,
  useWindowScroll = false,
  style,
}: VirtualMasonryProps<T>) {
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  const [renderWindow, setRenderWindow] = useState<RenderWindow>({ top: 0, bottom: 0 })
  const [measured, setMeasured] = useState<ReadonlyMap<string, number>>(() => new Map())
  const columnWidth = Math.max(0, (width - columnGap * (columnCount - 1)) / columnCount)

  const [resizeObserver] = useState(() => new ResizeObserver((entries) => {
    setMeasured((previous) => {
      let next: Map<string, number> | null = null
      for (const entry of entries) {
        const key = (entry.target as HTMLElement).dataset.masonryKey
        const height = entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height
        if (key === undefined || Math.abs((previous.get(key) ?? -1) - height) < 0.5) continue
        next ??= new Map(previous)
        next.set(key, height)
      }
      return next ?? previous
    })
  }))
  const measureCard = useCallback((element: HTMLDivElement | null) => {
    if (!element) return
    resizeObserver.observe(element)
    return () => resizeObserver.unobserve(element)
  }, [resizeObserver])

  // Heights measured at another column width are stale; cards still on screen report again once re-observed.
  useLayoutEffect(() => {
    setMeasured((previous) => previous.size > 0 ? new Map() : previous)
    for (const card of contentRef.current?.children ?? []) {
      resizeObserver.unobserve(card)
      resizeObserver.observe(card)
    }
  }, [columnWidth, resizeObserver])

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    const scroller = useWindowScroll ? null : scrollerRef.current
    let frame = 0
    const update = () => {
      frame = 0
      setWidth(content.clientWidth)
      const top = scroller ? scroller.scrollTop : -content.getBoundingClientRect().top
      const height = scroller ? scroller.clientHeight : window.innerHeight
      const overscan = height * OVERSCAN_VIEWPORTS
      // Re-render only once the viewport nears the edge of what is already rendered.
      setRenderWindow((previous) => top - overscan / 2 >= previous.top && top + height + overscan / 2 <= previous.bottom
        ? previous
        : { top: top - overscan, bottom: top + height + overscan })
    }
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    const scrollTarget = scroller ?? window
    const sizeObserver = new ResizeObserver(schedule)
    sizeObserver.observe(content)
    if (scroller) sizeObserver.observe(scroller)
    scrollTarget.addEventListener('scroll', schedule, { passive: true })
    window.addEventListener('resize', schedule)
    return () => {
      cancelAnimationFrame(frame)
      sizeObserver.disconnect()
      scrollTarget.removeEventListener('scroll', schedule)
      window.removeEventListener('resize', schedule)
    }
  }, [useWindowScroll])

  const heights = items.map((item) => measured.get(getItemKey(item)) ?? estimateItemHeight(item, columnWidth))
  const layout = layoutMasonry(heights, columnCount, rowGap)

  const content = (
    <div ref={contentRef} style={{ position: 'relative', height: layout.height }}>
      {columnWidth > 0
        ? items.map((item, index) => {
          const top = layout.tops[index]
          if (top >= renderWindow.bottom || top + heights[index] <= renderWindow.top) return null
          const key = getItemKey(item)
          return (
            <div
              key={key}
              ref={measureCard}
              data-masonry-key={key}
              style={{ position: 'absolute', top, left: layout.columns[index] * (columnWidth + columnGap), width: columnWidth }}
            >
              {renderItem(item)}
            </div>
          )
        })
        : null}
    </div>
  )

  return useWindowScroll ? content : <div ref={scrollerRef} style={style}>{content}</div>
}

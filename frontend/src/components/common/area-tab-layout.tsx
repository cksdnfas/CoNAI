import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { TextTabs, type TextTabItem } from '@/components/common/text-tabs'
import { cn } from '@/lib/utils'

/**
 * One area's row of screens (the chat workspace, the generation area): text tabs under the app header with the screens
 * below it. The row's measured height becomes `--page-top-offset`, so pages under it stick below it and full-height
 * layouts subtract it (see PageWithSidebar, PageToolbar). `mode`: 'sticky' keeps the row under the header while the page
 * scrolls; 'flow' lets it scroll away with the page like that page's own toolbar; 'fill' is for a wrapper that already
 * bleeds to the shell edges (`className` carries page-bleed) and fills the shell's height.
 */
export function AreaTabLayout<T extends string>({
  value,
  items,
  onChange,
  ariaLabel,
  heading,
  mode = 'sticky',
  className,
  children,
}: {
  value: T
  items: Array<TextTabItem<T>>
  onChange: (value: T) => void
  ariaLabel: string
  /** The page's hidden h1, for screens that have none of their own. */
  heading?: string
  mode?: 'sticky' | 'flow' | 'fill'
  /** On the wrapper that holds the row and the screen. */
  className?: string
  children: ReactNode
}) {
  const stripRef = useRef<HTMLDivElement>(null)
  const [stripHeight, setStripHeight] = useState(0)
  useLayoutEffect(() => {
    const node = stripRef.current
    if (!node) return
    const measure = () => setStripHeight(node.getBoundingClientRect().height)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return (
    <div className={className} style={{ '--page-top-offset': `${stripHeight}px` } as CSSProperties}>
      <div
        ref={stripRef}
        className={cn('z-sticky border-b border-line bg-background px-(--theme-shell-inline-padding) pt-2', mode === 'fill' ? 'shrink-0' : '-mx-(--theme-shell-inline-padding)', mode === 'sticky' && 'sticky top-(--theme-shell-header-height)')}
      >
        <TextTabs<T> value={value} onChange={onChange} items={items} ariaLabel={ariaLabel} hairline={false} />
        {heading ? <h1 className="sr-only">{heading}</h1> : null}
      </div>
      {children}
    </div>
  )
}

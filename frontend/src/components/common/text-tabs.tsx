import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { cn } from '@/lib/utils'

export type TextTabItem<T extends string> = {
  value: T
  label: ReactNode
  /** Shown before the label; when the strip runs out of room, the icons go and only the labels stay. */
  icon?: LucideIcon
  /** A state mark after the label (input needed, filled in). */
  mark?: ReactNode
  /** Small mono count after the label. */
  count?: number | string | null
}

/**
 * Underlined text tabs (the app's in-place tab style) on one hairline, with an optional trailing slot for icon actions.
 * The one tab strip of the app: never hand-roll TabsList/TabsTrigger classes in a feature.
 * Content: either the caller renders it for the active value, or passes `TabsContent` children (for forceMount panes).
 * Tabs with icons drop the icons when icon and name do not fit on one line, so the names stay readable; names that still
 * do not fit scroll sideways in that one line.
 */
export function TextTabs<T extends string>({
  value,
  items,
  onChange,
  actions,
  ariaLabel,
  hairline = true,
  className,
  stripClassName,
  children,
}: {
  value: T
  items: Array<TextTabItem<T>>
  onChange: (value: T) => void
  actions?: ReactNode
  ariaLabel?: string
  /** The bottom rule under the strip; off where the surrounding bar already draws one. */
  hairline?: boolean
  className?: string
  stripClassName?: string
  /** `TabsContent` panes under the strip. */
  children?: ReactNode
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const [compact, setCompact] = useState(false)
  // The iconed strip's width when it last overflowed: the icons come back once the strip has that much room again.
  const namedWidthRef = useRef(0)
  const foldable = items.some((item) => item.icon)
  const itemsKey = items.map((item) => item.value).join('\n')
  useLayoutEffect(() => {
    const list = listRef.current
    if (!foldable || !list) return
    const fit = () => {
      if (!compact) {
        if (list.scrollWidth > list.clientWidth + 1) {
          namedWidthRef.current = list.scrollWidth
          setCompact(true)
        }
      } else if (list.clientWidth >= namedWidthRef.current) setCompact(false)
    }
    fit()
    // The tabs themselves too: a name or count that grows changes no size of the list.
    const observer = new ResizeObserver(fit)
    observer.observe(list)
    for (const tab of list.children) observer.observe(tab)
    return () => observer.disconnect()
  }, [foldable, compact, itemsKey])
  // A scrolling strip keeps the chosen tab in view.
  useLayoutEffect(() => {
    const list = listRef.current
    const tab = compact ? list?.querySelector<HTMLElement>('[data-state="active"]') : null
    if (!list || !tab) return
    const room = list.getBoundingClientRect()
    const box = tab.getBoundingClientRect()
    if (box.left < room.left) list.scrollLeft -= room.left - box.left
    else if (box.right > room.right) list.scrollLeft += box.right - room.right
  }, [compact, value])

  return (
    <Tabs value={value} onValueChange={(next) => onChange(next as T)} flush className={cn('min-w-0', className)}>
      <div className={cn('flex min-w-0 items-end gap-2', hairline && 'border-b border-line', stripClassName)}>
        {/* One line always: the icons go first, then the strip scrolls. */}
        <TabsList ref={listRef} aria-label={ariaLabel} variant="text" scroll={foldable}>
          {items.map((item) => {
            const Icon = compact ? undefined : item.icon
            return (
              <TabsTrigger key={item.value} value={item.value} variant="text">
                {/* One text line tall, so the strip keeps its height. */}
                {Icon ? <span className="flex h-[1lh] items-center"><Icon aria-hidden /></span> : null}
                <span>{item.label}</span>
                {item.mark}
                {item.count !== undefined && item.count !== null ? (
                  <span className="ml-1 font-mono text-2xs font-normal text-muted-foreground">{item.count}</span>
                ) : null}
              </TabsTrigger>
            )
          })}
        </TabsList>
        {actions ? <div className="flex shrink-0 items-center gap-0.5 pb-1">{actions}</div> : null}
      </div>
      {children}
    </Tabs>
  )
}

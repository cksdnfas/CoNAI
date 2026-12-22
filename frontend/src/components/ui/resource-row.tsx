import type { ComponentProps, ComponentType, MouseEvent, ReactNode } from 'react'
import { Info, Pencil } from 'lucide-react'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { ActionContextMenu, ActionMenuButton, type ActionMenuEntry } from './action-menu'
import { IconButton } from './icon-button'
import { Tip } from './tooltip'

interface ResourceRowProps extends Omit<ComponentProps<'div'>, 'title'> {
  /** Icon, avatar, drag handle… (does not shrink). Icons take `size-4`; give a kind its colour with `text-resource-*` on the icon. */
  leading?: ReactNode
  name: ReactNode
  /** One muted line under the name (a plugin's summary, an id): cut with an ellipsis; on phones it takes the whole row width. */
  description?: ReactNode
  /** Small pieces beside the name: kind chip, mono key, and a `ResourceRowStatus` for a state that needs attention. */
  extra?: ReactNode
  /** Small muted facts at the row end, before the controls: `ResourceRowStat` counts or a short date. Detail goes in their tooltip. */
  aside?: ReactNode
  /** Controls at the row end (switch, star…). Clicks here do not open the row. */
  trailing?: ReactNode
  /** The same actions from a right-click on the row or its hover menu. */
  menu?: ActionMenuEntry[]
  /** Opens the editor: the whole row is clickable and ends in a pencil. */
  onOpen?: () => void
  /** `detail`: `onOpen` shows details instead of an editor. An info key replaces the pencil; on phones the row itself is the key. */
  openKind?: 'edit' | 'detail'
  openLabel?: string
  /** Hidden / inactive thing, or the row being dragged: the whole row dims. */
  dimmed?: boolean
  /** A dragged row would drop here: primary wash. */
  dropTarget?: boolean
}

/**
 * One named thing in a list (preset, profile, lorebook…) on one line: leading icon, name + chips, muted stats,
 * controls, edit. On phones the chips and stats drop under the name before the name gets cut. Hairline between rows at content width, hover wash a little wider. Stack rows directly (no
 * `space-y-*`) in a `RowGroup`.
 */
function ResourceRow({ leading, name, description, extra, aside, trailing, menu, onOpen, openKind = 'edit', openLabel, dimmed = false, dropTarget = false, className, children, onClick, ...props }: ResourceRowProps) {
  const { t } = useI18n()
  const stop = (event: MouseEvent) => event.stopPropagation()

  const row = (
    <div
      data-slot="resource-row"
      className={cn(
        'group/resource-row relative -mx-2 flex items-center gap-3 rounded-sm px-2 transition-colors',
        description ? 'min-h-14 py-2' : 'min-h-11 py-1.5',
        'before:pointer-events-none before:absolute before:inset-x-2 before:top-0 before:border-t before:border-line first:before:hidden',
        onOpen && 'cursor-pointer hover:bg-fill',
        dimmed && 'opacity-55',
        dropTarget && 'bg-primary/8 hover:bg-primary/8',
        className,
      )}
      onClick={(event) => {
        onClick?.(event)
        onOpen?.()
      }}
      {...props}
    >
      {leading ? (
        <span data-slot="resource-row-leading" className="flex shrink-0 items-center text-muted-foreground [&_svg:not([class*=size-])]:size-4">
          {leading}
        </span>
      ) : null}
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] items-center">
        <div className="flex min-w-0 items-center gap-x-3 gap-y-1 max-sm:flex-wrap">
          <div className="flex min-w-0 flex-1 items-center gap-x-2 gap-y-1 max-sm:basis-auto max-sm:flex-wrap">
            <span className="truncate text-sm font-medium text-foreground" title={typeof name === 'string' ? name : undefined}>{name}</span>
            {extra}
          </div>
          {children}
          {aside ? (
            <span data-slot="resource-row-aside" className="flex shrink-0 items-center gap-3 text-xs text-muted-foreground tabular-nums">
              {aside}
            </span>
          ) : null}
        </div>
        {trailing || menu?.length || onOpen ? (
          <div className={cn('ml-3 flex items-center gap-3', description && 'sm:row-span-2')}>
            {trailing || menu?.length ? (
              <span data-slot="resource-row-trailing" className="flex shrink-0 items-center gap-1" onClick={stop}>
                {trailing}
                {menu?.length ? (
                  <ActionMenuButton
                    entries={menu}
                    size="icon-sm"
                    variant="ghost"
                    label={t({ ko: '작업', en: 'Actions' })}
                    className="opacity-0 transition-opacity motion-reduce:transition-none group-hover/resource-row:opacity-100 group-focus-within/resource-row:opacity-100 pointer-coarse:opacity-100 data-[state=open]:opacity-100"
                  />
                ) : null}
              </span>
            ) : null}
            {onOpen ? (
              <IconButton
                size="icon-sm"
                variant="ghost"
                className={openKind === 'detail' ? 'max-sm:not-focus-visible:sr-only' : undefined}
                onClick={(event) => {
                  event.stopPropagation()
                  onOpen()
                }}
                label={openLabel ?? (openKind === 'detail' ? t({ ko: '자세히', en: 'Details' }) : t({ ko: '편집', en: 'Edit' }))}
              >
                {openKind === 'detail' ? <Info /> : <Pencil />}
              </IconButton>
            ) : null}
          </div>
        ) : null}
        {description ? <span data-slot="resource-row-description" className="mt-0.5 truncate text-xs text-muted-foreground max-sm:col-span-2 max-sm:mt-1 sm:max-w-3xl">{description}</span> : null}
      </div>
    </div>
  )
  return menu?.length ? <ActionContextMenu entries={menu}>{row}</ActionContextMenu> : row
}

/** A state beside the name that needs attention (not linked, missing, failed): a small status chip with a dot. `tip` says what exactly. */
function ResourceRowStatus({ tone = 'warning', tip, className, ...props }: ComponentProps<'span'> & { tone?: 'warning' | 'destructive'; tip?: ReactNode }) {
  return (
    <Tip content={tip}>
      <span
        data-slot="resource-row-status"
        className={cn(
          'inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs font-medium whitespace-nowrap before:size-1.5 before:shrink-0 before:rounded-full before:bg-current',
          tone === 'destructive' ? 'bg-destructive-soft text-destructive-soft-foreground' : 'bg-warning-soft text-warning-soft-foreground',
          className,
        )}
        {...props}
      />
    </Tip>
  )
}

type StatIcon = ComponentType<{ className?: string; 'aria-hidden'?: boolean }>

/** One muted fact in `aside`: an icon and a number (or a short date) with the detail in a tooltip. */
function ResourceRowStat({ icon: Icon, tip, children, className }: { icon?: StatIcon; tip?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <Tip content={tip}>
      <span data-slot="resource-row-stat" className={cn('inline-flex items-center gap-1 whitespace-nowrap', className)}>
        {Icon ? <Icon className="size-3.5" aria-hidden /> : null}
        {children}
      </span>
    </Tip>
  )
}

export { ResourceRow, ResourceRowStat, ResourceRowStatus }
export type { ResourceRowProps }

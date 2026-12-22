import * as React from 'react'
import { ContextMenu as ContextMenuPrimitive, DropdownMenu as DropdownMenuPrimitive } from 'radix-ui'
import { Check, MoreHorizontal } from 'lucide-react'
import { stopAtPortalEdge } from '@/lib/portal-events'
import { cn } from '@/lib/utils'
import {
  floatingMenuClassName,
  floatingMenuItemClassName,
  floatingMenuItemDestructiveClassName,
  floatingMenuSeparatorClassName,
} from './floating-surface'
import { IconButton } from './icon-button'

/**
 * One entry of an action menu: an action, `'-'` for a separator, or null / false for an action that does not apply.
 * Entries are data so the same list can open from a ⋯ button and from a right-click / long-press on the thing.
 */
export type ActionMenuAction = {
  key: string
  label: React.ReactNode
  icon?: React.ComponentType<{ className?: string }>
  onSelect: () => void
  disabled?: boolean
  destructive?: boolean
  /** A choice in a set (e.g. list layout): shows a check while picked. */
  checked?: boolean
}
export type ActionMenuEntry = ActionMenuAction | '-' | null | false
/**
 * A function builds the list only while its menu is open (long menus on every row of a list). It counts as having
 * actions, so pass one only when at least one applies, and `[]` otherwise.
 */
export type ActionMenuEntries = ActionMenuEntry[] | (() => ActionMenuEntry[])

const surfaceClassName = cn(floatingMenuClassName, 'min-w-44')
const itemClassName = floatingMenuItemClassName
const destructiveClassName = floatingMenuItemDestructiveClassName
const separatorClassName = floatingMenuSeparatorClassName

/** Drop missing actions, and separators at the edges or doubled, so callers can put `'-'` between groups that may be empty. */
export function tidyActionEntries(entries: ActionMenuEntry[]) {
  const out: Array<ActionMenuAction | '-'> = []
  for (const entry of entries) {
    if (!entry) continue
    if (entry === '-' && (out.length === 0 || out[out.length - 1] === '-')) continue
    out.push(entry)
  }
  while (out.length && out[out.length - 1] === '-') out.pop()
  return out
}

function hasActions(entries: ActionMenuEntries) {
  return typeof entries === 'function' || entries.some((entry) => entry && entry !== '-')
}

type Primitive = typeof DropdownMenuPrimitive | typeof ContextMenuPrimitive

function Entries({ entries, primitive }: { entries: ActionMenuEntries; primitive: Primitive }) {
  const { Item, Separator } = primitive
  const tidy = tidyActionEntries(typeof entries === 'function' ? entries() : entries)
  const anyChecked = tidy.some((entry) => entry !== '-' && entry.checked !== undefined)
  return tidy.map((entry, index) => {
    if (entry === '-') return <Separator key={`separator-${index}`} className={separatorClassName} />
    const Icon = entry.icon
    return (
      <Item key={entry.key} disabled={entry.disabled} onSelect={entry.onSelect}
        className={cn(itemClassName, entry.destructive && destructiveClassName)}>
        {anyChecked ? <Check className={cn('size-4', entry.checked ? 'text-primary-text' : 'invisible')} /> : Icon ? <Icon /> : null}
        {entry.label}
      </Item>
    )
  })
}

/** The ⋯ button that opens an action menu. Renders nothing when there is no action. */
export function ActionMenuButton({ entries, label, size = 'icon-sm', variant = 'ghost', className, align = 'end', icon: Icon = MoreHorizontal, trigger, open, onOpenChange }: {
  entries: ActionMenuEntries
  label: string
  size?: 'icon' | 'icon-xs' | 'icon-sm' | 'icon-lg'
  variant?: React.ComponentProps<typeof IconButton>['variant']
  className?: string
  align?: 'start' | 'center' | 'end'
  icon?: React.ComponentType<{ className?: string }>
  /** Opens the menu in place of the icon button (e.g. a button with text); a single element that takes a ref. */
  trigger?: React.ReactElement
  /** Controlled open state, together with `onOpenChange`. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  if (!hasActions(entries)) return null
  return (
    <DropdownMenuPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DropdownMenuPrimitive.Trigger asChild>
        {trigger ?? <IconButton variant={variant} size={size} label={label} className={className}><Icon /></IconButton>}
      </DropdownMenuPrimitive.Trigger>
      <DropdownMenuPrimitive.Portal>
        <DropdownMenuPrimitive.Content align={align} sideOffset={4} onClick={stopAtPortalEdge()}
          className={cn(surfaceClassName, 'max-h-(--radix-dropdown-menu-content-available-height) origin-(--radix-dropdown-menu-content-transform-origin)')}>
          <Entries entries={entries} primitive={DropdownMenuPrimitive} />
        </DropdownMenuPrimitive.Content>
      </DropdownMenuPrimitive.Portal>
    </DropdownMenuPrimitive.Root>
  )
}

/**
 * Right-click (long-press on touch) on `children` opens the same entries at the pointer. `children` must be a single
 * element that takes a ref; with no action it is rendered as is.
 *
 * `mouseOnly` is one menu for a whole list: only a mouse right-click or the menu key opens it (a touch or pen long-press
 * stays with `children`, e.g. long-press selection), and `entries` builds the list of the pressed spot from the event.
 * With nothing to show there, and on Shift+right-click, the browser's own menu opens.
 */
export function ActionContextMenu({ entries, mouseOnly, children, disabled = false, openOnClick = false, onOpenChange }: {
  children: React.ReactElement
  disabled?: boolean
  /** A plain click opens the menu too (for items that have nothing else to open). */
  openOnClick?: boolean
  onOpenChange?: (open: boolean) => void
} & (
  | { mouseOnly?: false; entries: ActionMenuEntries }
  | { mouseOnly: true; entries: (event: React.MouseEvent<HTMLElement>) => ActionMenuEntry[] | null }
)) {
  const pressPointerTypeRef = React.useRef('mouse')
  // State, not a ref: a panel still closing over one spot must not keep that spot's actions when another is pressed.
  const [pressedEntries, setPressedEntries] = React.useState<ActionMenuEntry[]>([])
  if (!mouseOnly && !hasActions(entries)) return children
  // `disabled` keeps the Root mounted (the trigger just stops opening): swapping the wrapper would remount `children`
  // and drop keyboard focus, e.g. when a list enters selection mode from its focused row.
  const openAtPointer = (event: React.MouseEvent<HTMLElement>) => {
    event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY }))
  }
  // Radix skips its handlers for a React event marked as prevented. The native event stays untouched, so the browser
  // still opens its own menu and still moves the focus on a tap.
  const keepFromRadix = (event: React.SyntheticEvent) => {
    event.defaultPrevented = true
  }
  // Stops Radix's touch long-press timer.
  const keepTouchPress = (event: React.PointerEvent<HTMLElement>) => {
    pressPointerTypeRef.current = event.pointerType
    if (event.pointerType !== 'mouse') keepFromRadix(event)
  }
  const openPressed = (event: React.MouseEvent<HTMLElement>) => {
    const isOurs = pressPointerTypeRef.current === 'mouse'
      // A dialog opened from inside `children` bubbles here through React.
      && event.currentTarget.contains(event.target as Node)
      // Shift+F10 is the menu key, not a right button.
      && !(event.shiftKey && event.button === 2)
    const next = mouseOnly && isOurs ? entries(event) : null
    if (next && hasActions(next)) setPressedEntries(next)
    else keepFromRadix(event)
  }
  // A keyboard menu key raises contextmenu without a press: forget the touch once it ends.
  const endPress = () => {
    pressPointerTypeRef.current = 'mouse'
  }
  return (
    <ContextMenuPrimitive.Root onOpenChange={onOpenChange}>
      <ContextMenuPrimitive.Trigger asChild disabled={disabled} onClick={openOnClick && !disabled ? openAtPointer : undefined}
        onPointerDown={mouseOnly ? keepTouchPress : undefined} onContextMenu={mouseOnly ? openPressed : undefined}
        onPointerUp={mouseOnly ? endPress : undefined} onPointerCancel={mouseOnly ? endPress : undefined}>
        {children}
      </ContextMenuPrimitive.Trigger>
      <ContextMenuPrimitive.Portal>
        <ContextMenuPrimitive.Content onClick={stopAtPortalEdge()}
          className={cn(surfaceClassName, 'max-h-(--radix-context-menu-content-available-height) origin-(--radix-context-menu-content-transform-origin)')}>
          <Entries entries={mouseOnly ? pressedEntries : entries} primitive={ContextMenuPrimitive} />
        </ContextMenuPrimitive.Content>
      </ContextMenuPrimitive.Portal>
    </ContextMenuPrimitive.Root>
  )
}

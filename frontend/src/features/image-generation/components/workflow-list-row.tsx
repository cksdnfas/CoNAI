import type { ReactNode } from 'react'
import { Ellipsis, Pencil } from 'lucide-react'
import { ActionContextMenu, ActionMenuButton, type ActionMenuEntry } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'

/** Heading label of a workflow-list section: small icon + overline text (RowGroup styles the text). */
export function SectionLabel({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return <span className="inline-flex items-center gap-1.5 [&_svg]:size-3.5">{icon}{children}</span>
}

/** One row of a workflow list (ComfyUI and module-graph): colour dot, name, edit key and ⋯ (also on right-click). */
export function WorkflowListRow({
  name,
  description,
  color = 'var(--color-primary)',
  marker,
  leading,
  badges,
  depth = 0,
  selected = false,
  pressed,
  entries = [],
  menuLabel,
  onSelect,
  onEdit,
  editDisabled = false,
}: {
  name: string
  description?: ReactNode
  /** Colour of the dot and of the selected row's left accent. */
  color?: string
  /** Replaces the colour dot (a folder's icon). */
  marker?: ReactNode
  /** Before the name, outside its button (a folder's chevron). */
  leading?: ReactNode
  badges?: ReactNode
  depth?: number
  selected?: boolean
  /** The name is a toggle (a folder that sets the scope) instead of a link to the open item. */
  pressed?: boolean
  entries?: ActionMenuEntry[]
  menuLabel?: string
  onSelect: () => void
  onEdit?: () => void
  editDisabled?: boolean
}) {
  const { t } = useI18n()
  return (
    <ActionContextMenu entries={entries}>
      <div
        data-selected={selected || undefined}
        className="relative -mx-2 flex min-h-11 items-center gap-1 rounded-sm px-2 before:pointer-events-none before:absolute before:inset-x-2 before:top-0 before:border-t before:border-line first:before:hidden data-[selected=true]:bg-primary/8"
        style={{
          // The workflow's own colour marks the selected row as a left accent (tone, not an outline).
          ...(selected ? { boxShadow: `inset 3px 0 0 ${color}` } : {}),
          ...(depth > 0 ? { paddingLeft: `${0.5 + depth * 1.25}rem` } : {}),
        }}
      >
        {leading}
        <Button
          type="button"
          variant="nav"
          onClick={onSelect}
          // Not "true": that value draws the nav button's own selection inside the selected row.
          aria-current={pressed === undefined && selected ? 'location' : undefined}
          aria-pressed={pressed}
          className="min-w-0 flex-1"
        >
          {marker ?? <span aria-hidden="true" className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
          <Tip content={description || null} align="start">
            <span className="truncate text-sm font-medium text-foreground">{name}</span>
          </Tip>
          {badges}
        </Button>
        {onEdit ? (
          <IconButton size="icon-sm" variant="ghost" onClick={onEdit} disabled={editDisabled} label={t({ ko: '{name} 수정', en: 'Edit {name}' }, { name })}>
            <Pencil />
          </IconButton>
        ) : null}
        <ActionMenuButton entries={entries} icon={Ellipsis} label={menuLabel ?? t({ ko: '더 보기', en: 'More' })} />
      </div>
    </ActionContextMenu>
  )
}

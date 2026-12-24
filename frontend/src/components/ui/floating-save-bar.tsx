import type { ReactNode } from 'react'
import { CircleDot, LoaderCircle } from 'lucide-react'
import { useI18n } from '@/i18n'
import { formatShortcut } from '@/lib/keyboard-shortcut'
import { cn } from '@/lib/utils'
import { Button } from './button'
import { floatingSurfaceClassName } from './floating-surface'

/**
 * The page-wide bar that floats up while something is unsaved (the one surface with a shadow on the page): what is
 * unsaved and the save shortcut on the left, Revert and Save in words on the right. Settings and editor pages share it;
 * the caller renders it only while there are changes (or a save is running) and confirms a revert itself. A new item that
 * was never saved shows it before the first edit too, since Save lives only here: then `unsaved={false}` and the label
 * names the item.
 */
export function FloatingSaveBar({ label, unsaved = true, saving, canSave = true, onSave, onDiscard, onCancel, saveLabel, ariaLabel, children }: {
  /** What is unsaved, e.g. "저장 안 한 변경" or "변경 2건"; with `unsaved={false}` the new item's name, e.g. "새 글". */
  label: ReactNode
  /** False while a new item has no edits yet: the orange unsaved mark goes. */
  unsaved?: boolean
  saving: boolean
  canSave?: boolean
  onSave: () => void
  onDiscard?: () => void
  /** Leaves the editor (the caller asks first when something would be lost). */
  onCancel?: () => void
  saveLabel?: string
  ariaLabel?: string
  /** Shortcuts to the changed places (chips). */
  children?: ReactNode
}) {
  const { t } = useI18n()
  return (
    <div className="sticky bottom-[calc(var(--shell-float-bottom)+1rem)] z-sticky mt-8" role="region" aria-label={ariaLabel ?? t({ ko: '저장', en: 'Save' })}>
      <div className={cn('theme-floating-panel', floatingSurfaceClassName, 'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg py-2 pr-2 pl-4')}>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2" aria-live="polite">
          <div className="flex min-w-0 items-center gap-2 text-sm font-semibold text-foreground">
            {unsaved ? <CircleDot className="size-4 shrink-0 text-primary-text" aria-hidden /> : null}
            <span className="truncate">{label}</span>
          </div>
          <kbd className="hidden rounded-xs border border-line px-2 font-sans text-2xs text-muted-foreground sm:inline">{formatShortcut('Mod+S')}</kbd>
          {children ? <div className="flex min-w-0 flex-wrap gap-2">{children}</div> : null}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {onDiscard ? <Button size="sm" variant="ghost" disabled={saving} onClick={onDiscard}>{t({ ko: '되돌리기', en: 'Revert' })}</Button> : null}
          {onCancel ? <Button size="sm" variant="ghost" disabled={saving} onClick={onCancel}>{t({ ko: '취소', en: 'Cancel' })}</Button> : null}
          <Button size="sm" disabled={saving || !canSave} aria-busy={saving || undefined} onClick={onSave}>
            {saving ? <LoaderCircle className="motion-safe:animate-spin" /> : null}
            {saveLabel ?? t({ ko: '저장', en: 'Save' })}
          </Button>
        </div>
      </div>
    </div>
  )
}

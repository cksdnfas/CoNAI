import type { ComponentProps, ReactNode } from 'react'
import { ChevronDown, Pencil, Workflow } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { useI18n } from '@/i18n'

/** The open workflow's name as the button that opens its picker (a menu or popover trigger through `asChild`). */
export function WorkflowPickerButton({ name, description, ...props }: ComponentProps<typeof Button> & { name?: string; description?: string | null }) {
  const { t } = useI18n()
  return (
    <Button type="button" variant="secondary" aria-label={t({ ko: '워크플로우 고르기', en: 'Choose workflow' })} title={description || undefined} className="max-w-full min-w-0 shrink justify-start" {...props}>
      <Workflow aria-hidden />
      <span className="min-w-0 truncate">{name}</span>
      <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Button>
  )
}

/** Header of an open workflow's form: the picker and the edit key. */
export function WorkflowPickerHeader({ leading, picker, onEdit, editDisabled }: { leading?: ReactNode; picker: ReactNode; onEdit: () => void; editDisabled?: boolean }) {
  const { t } = useI18n()
  return (
    <div className="flex min-w-0 items-center gap-2">
      {leading}
      {picker}
      <IconButton variant="ghost" size="icon-sm" className="ml-auto shrink-0" onClick={onEdit} disabled={editDisabled} label={t({ ko: '워크플로우 편집', en: 'Edit workflow' })}>
        <Pencil />
      </IconButton>
    </div>
  )
}

import { CONTENT_PERMISSIONS } from '@conai/shared'
import { useState } from 'react'
import { Folder, FolderInput } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { GenerationTargetGroupModal } from '@/features/groups/components/generation-target-group-control'
import { useI18n } from '@/i18n'
import { NodeTextControl, stopNodeEvent } from './module-graph-node-controls'

export const GROUP_PATH_UI_HINT = 'group_path'

/** Whether a node ui field or run input takes a library group path with the existing-group picker. */
export function isGroupPathUiField(field?: { ui_hint?: string } | null): boolean {
  return field?.ui_hint === GROUP_PATH_UI_HINT
}

type GroupPathInputProps = {
  variant: 'node' | 'field'
  value: unknown
  onChange: (value: string) => void
  ariaLabel: string
  placeholder?: string
  invalid?: boolean
  errorMessageId?: string
}

/** Hybrid group path input: type a path directly or pick an existing group from the hierarchy modal. */
export function GroupPathInput({
  variant,
  value,
  onChange,
  ariaLabel,
  placeholder,
  invalid,
  errorMessageId,
}: GroupPathInputProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const featurePermissions = useFeaturePermissions()
  const authStatusQuery = useAuthStatusQuery()
  const canPickGroup = featurePermissions.canRead || hasAuthPermission(authStatusQuery.data?.permissionKeys, CONTENT_PERMISSIONS.read)
  const textValue = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  const hasValue = textValue.trim().length > 0
  const pickLabel = t({ ko: '기존 그룹에서 고르기', en: 'Pick an existing group' })

  const modal = open ? (
    <GenerationTargetGroupModal
      initialPath={textValue}
      onClose={() => setOpen(false)}
      onApply={(nextPath) => {
        onChange(nextPath)
        setOpen(false)
      }}
    />
  ) : null

  if (variant === 'node') {
    return (
      <span className="flex min-w-0 flex-1 items-center gap-0.5" onMouseDown={stopNodeEvent} onPointerDown={stopNodeEvent}>
        <NodeTextControl
          ariaLabel={ariaLabel}
          value={textValue}
          onChange={onChange}
          placeholder={placeholder}
          className="min-w-0 flex-1"
        />
        <IconButton
          size="icon-xs"
          variant="ghost"
          className="nodrag shrink-0"
          disabled={!canPickGroup}
          label={pickLabel}
          onMouseDown={stopNodeEvent}
          onPointerDown={stopNodeEvent}
          onClick={(event) => {
            event.stopPropagation()
            setOpen(true)
          }}
        >
          {hasValue ? <FolderInput /> : <Folder />}
        </IconButton>
        {modal}
      </span>
    )
  }

  return (
    <>
      <div className="flex min-w-0 items-center gap-1.5">
        <Input
          className="min-w-0 flex-1"
          aria-label={ariaLabel}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorMessageId : undefined}
          value={textValue}
          placeholder={placeholder}
          onChange={(event) => onChange(event.target.value)}
        />
        <IconButton
          type="button"
          variant="secondary"
          size="icon"
          className="shrink-0"
          disabled={!canPickGroup}
          label={pickLabel}
          onClick={() => setOpen(true)}
        >
          {hasValue ? <FolderInput /> : <Folder />}
        </IconButton>
      </div>
      {modal}
    </>
  )
}

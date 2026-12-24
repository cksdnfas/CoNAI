import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { FolderInput, Trash2, WandSparkles } from 'lucide-react'
import { SelectionActionBar, SelectionBarAction } from '@/components/common/selection-action-bar'
import { useI18n } from '@/i18n'

interface PromptSelectionBarProps {
  selectedCount: number
  isSubmitting?: boolean
  isDeleting?: boolean
  onAssignGroup: () => void
  onDeleteSelected?: () => void
  /** Left out without the generation page. */
  onUseInGeneration?: () => void
  onClear: () => void
}

export function PromptSelectionBar({ selectedCount, isSubmitting = false, isDeleting = false, onAssignGroup, onDeleteSelected, onUseInGeneration, onClear }: PromptSelectionBarProps) {
  const { canEdit, canDelete } = useFeaturePermissions()
  const { t } = useI18n()

  return (
    <SelectionActionBar
      selectedCount={selectedCount}
      onClear={onClear}
      actions={(
        <>
          <SelectionBarAction
            icon={Trash2}
            label={isDeleting ? t('prompts.components.prompt.selection.bar.deleting') : t('prompts.components.prompt.selection.bar.delete')}
            onClick={onDeleteSelected}
            disabled={!canDelete || !onDeleteSelected || isDeleting}
          />

          {onUseInGeneration ? <SelectionBarAction icon={WandSparkles} label={t({ ko: '생성에 넣기', en: 'Add to generation' })} onClick={onUseInGeneration} /> : null}

          <SelectionBarAction
            icon={FolderInput}
            label={isSubmitting ? t('prompts.components.prompt.selection.bar.applying') : t('prompts.components.prompt.selection.bar.assign.group')}
            variant="default"
            onClick={onAssignGroup}
            disabled={!canEdit || isSubmitting}
          />
        </>
      )}
    />
  )
}

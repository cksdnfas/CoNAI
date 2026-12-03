import { Fragment, useRef, useState } from 'react'
import { BookmarkPlus, Plus, Trash2 } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { Separator } from '@/components/ui/separator'
import { useI18n } from '@/i18n'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { cn } from '@/lib/utils'
import { useMinWidth } from '@/lib/use-min-width'
import { appendPromptRowText, getTextSegmentSpreadsheetRows, type TextSegmentSpreadsheetValue } from './prompt-text-segment-helpers'
import { PromptPresetInlinePicker } from './prompt-preset-inline-picker'
import { WildcardInlinePickerField } from './wildcard-inline-picker-field'
import type { PromptTypeFilter } from '@/types/prompt'
import type { PromptWildcardTool } from './wildcard-inline-picker-helpers'

export { getTextSegmentSpreadsheetRows, joinTextSegmentSpreadsheetRows, normalizeTextSegmentSpreadsheetText, TEXT_SEGMENT_SPREADSHEET_ROW_SEPARATOR, type TextSegmentSpreadsheetValue } from './prompt-text-segment-helpers'

export const DEFAULT_PROMPT_TEXTAREA_ROWS = 5

type TextSegmentSpreadsheetInputProps = {
  tool: PromptWildcardTool
  value: TextSegmentSpreadsheetValue
  placeholder?: string
  showDetectedSyntax?: boolean
  className?: string
  autocompletePromptType?: PromptTypeFilter
  invalid?: boolean
  errorMessageId?: string
  /** Accessible name of the rows; each row adds its number ("Positive prompt 1"). */
  ariaLabel?: string
  onChange: (value: string[]) => void
}

/** Render one expandable spreadsheet-style prompt editor with add/remove rows. */
export function TextSegmentSpreadsheetInput({
  tool,
  value,
  placeholder = '',
  showDetectedSyntax = true,
  className,
  autocompletePromptType = 'positive',
  invalid = false,
  errorMessageId,
  ariaLabel,
  onChange,
}: TextSegmentSpreadsheetInputProps) {
  const { t } = useI18n()
  const { canRead } = useFeaturePermissions()
  // Below sm the preset and delete keys join the field's tool strip under the text area instead of a side column.
  const isPhoneWidth = !useMinWidth(640)
  const rows = getTextSegmentSpreadsheetRows(value)
  const presetButtonRefs = useRef(new Map<number, HTMLButtonElement | null>())
  const [presetPickerRowIndex, setPresetPickerRowIndex] = useState<number | null>(null)

  const handleRowChange = (index: number, nextValue: string) => {
    onChange(rows.map((row, rowIndex) => (rowIndex === index ? nextValue : row)))
  }

  const handleAddRow = () => {
    onChange([...rows, ''])
  }

  const handleInsertPreset = (index: number, insertionText: string) => {
    if (!canRead) return
    handleRowChange(index, appendPromptRowText(rows[index] ?? '', insertionText))
  }

  const handleRemoveRow = (index: number) => {
    if (rows.length === 1) {
      onChange([''])
      return
    }

    onChange(rows.filter((_, rowIndex) => rowIndex !== index))
  }

  const renderRowTools = (index: number, size: 'icon-sm' | 'icon-lg') => (
    <>
      <IconButton
        ref={(node: HTMLButtonElement | null) => {
          presetButtonRefs.current.set(index, node)
        }}
        size={size}
        variant="ghost"
        disabled={!canRead}
        onClick={() => setPresetPickerRowIndex((current) => current === index ? null : index)}
        label={t('image-generation.components.text.segment.spreadsheet.input.insert.preset.into.prompt.row', { row: index + 1 })}
        tooltipSide={isPhoneWidth ? 'top' : 'left'}
      >
        <BookmarkPlus />
      </IconButton>
      <IconButton
        size={size}
        variant="destructive-ghost"
        className={isPhoneWidth ? 'ml-auto' : 'mt-auto'}
        onClick={() => handleRemoveRow(index)}
        label={t('image-generation.components.text.segment.spreadsheet.input.delete.prompt.row', { row: index + 1 })}
        tooltipSide={isPhoneWidth ? 'top' : 'left'}
      >
        <Trash2 />
      </IconButton>

      <PromptPresetInlinePicker
        open={presetPickerRowIndex === index}
        anchorRef={{ current: presetButtonRefs.current.get(index) ?? null }}
        onClose={() => setPresetPickerRowIndex(null)}
        onInsert={(text) => handleInsertPreset(index, text)}
      />
    </>
  )

  return (
    <div className={cn('space-y-1', className)}>
      {/* One field fill around every row; the row actions sit on the same fill, rows split by a hairline. */}
      <div
        className={cn(
          'theme-input-surface overflow-hidden rounded-sm border transition focus-within:border-primary/55 focus-within:ring-2 focus-within:ring-primary/15',
          invalid && 'border-destructive/70 focus-within:border-destructive/70 focus-within:ring-destructive/20',
        )}
      >
        {rows.map((row, index) => (
          <Fragment key={index}>
            {index > 0 ? <Separator /> : null}
            <div className="flex items-stretch">
              <div className="min-w-0 flex-1">
                <WildcardInlinePickerField
                  tool={tool}
                  multiline
                  rows={DEFAULT_PROMPT_TEXTAREA_ROWS}
                  value={row}
                  placeholder={placeholder}
                  showDetectedSyntax={showDetectedSyntax}
                  autocompletePromptType={autocompletePromptType}
                  invalid={invalid}
                  errorMessageId={errorMessageId}
                  ariaLabel={ariaLabel ? `${ariaLabel} ${index + 1}` : undefined}
                  className="min-h-[8.5rem] !rounded-none !border-0 !bg-transparent px-3 py-2 focus:!ring-0"
                  phoneTools={isPhoneWidth ? renderRowTools(index, 'icon-lg') : undefined}
                  onChange={(nextValue) => handleRowChange(index, nextValue)}
                />
              </div>

              {isPhoneWidth ? null : (
                <div className="flex w-10 shrink-0 flex-col items-center gap-1 py-1.5">{renderRowTools(index, 'icon-sm')}</div>
              )}
            </div>
          </Fragment>
        ))}
      </div>

      <IconButton
        size="icon-xs"
        variant="ghost"
        onClick={handleAddRow}
        label={t({ ko: '행 추가', en: 'Add row' })}
      >
        <Plus />
      </IconButton>
    </div>
  )
}

import { TextSegmentSpreadsheetInput } from '@/features/image-generation/components/text-segment-spreadsheet-input'
import { getWorkflowTextRows, toWorkflowTextRows, type WorkflowTextRows } from '../workflow-text-rows'

/** The ComfyUI form's prompt box over a run input's plain text. */
export function WorkflowTextInput({ value, typedRows, placeholder, invalid, errorMessageId, onChange }: {
  value: unknown
  typedRows?: WorkflowTextRows
  placeholder?: string
  invalid?: boolean
  errorMessageId?: string
  onChange: (next: WorkflowTextRows) => void
}) {
  return (
    <TextSegmentSpreadsheetInput
      tool="general"
      value={getWorkflowTextRows(value, typedRows)}
      placeholder={placeholder}
      invalid={invalid}
      errorMessageId={errorMessageId}
      onChange={(rows) => onChange(toWorkflowTextRows(rows))}
    />
  )
}

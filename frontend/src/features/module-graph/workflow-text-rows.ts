import { joinTextSegmentSpreadsheetRows, normalizeTextSegmentSpreadsheetText } from '@/features/image-generation/components/prompt-text-segment-helpers'

/** The rows typed into a prompt box and the one text they make, which is what a run takes. */
export type WorkflowTextRows = { rows: string[]; text: string }

export function toWorkflowTextRows(rows: string[]): WorkflowTextRows {
  const text = normalizeTextSegmentSpreadsheetText(joinTextSegmentSpreadsheetRows(rows))
  return { rows, text: text.trim() ? text : '' }
}

/** Rows to show for a value: the typed ones while they still make it; text from elsewhere (defaults, chat, a loaded style) is one row, whatever its line breaks. */
export function getWorkflowTextRows(value: unknown, typed?: WorkflowTextRows) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value)
  return typed && typed.text === text ? typed.rows : [text]
}

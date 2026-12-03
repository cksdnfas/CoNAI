import { useEffect, useState, type ReactNode } from 'react'
import { CircleQuestionMark } from 'lucide-react'
import { DisclosureButton } from '@/components/ui/disclosure-button'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

/** Flat field block (DESIGN_PRESET "Flat"): a plain disclosure row over the field, no surface of its own. */
export const WORKFLOW_FIELD_DISCLOSURE_SURFACE_CLASS = 'min-w-0'
/** Body under the disclosure header, separated by spacing instead of a divider. */
const WORKFLOW_FIELD_DISCLOSURE_CONTENT_CLASS = 'pb-1'

/** Selector for the fields marked by the last failed generate validation (see `data-workflow-field-invalid`). */
export const WORKFLOW_FIELD_INVALID_SELECTOR = '[data-workflow-field-invalid="true"]'

function buildWorkflowFieldErrorId(fieldId: string) {
  return `workflow-field-error-${fieldId.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}

/** One workflow input as a collapsible row: label, required dot, help icon, the last validation message, then its control. */
export function WorkflowFieldDisclosure({
  fieldId,
  label,
  required = false,
  description,
  grouped = false,
  defaultCollapsed = false,
  hasInnerIssue = false,
  issueMessage,
  children,
}: {
  fieldId: string
  label: string
  required?: boolean
  description?: string | null
  grouped?: boolean
  defaultCollapsed?: boolean
  /** The control reports problems of its own: colours the label without marking the field invalid. */
  hasInnerIssue?: boolean
  /** Validation message from the last generate attempt; marks the field invalid while set. */
  issueMessage?: string
  children: (state: { invalid: boolean; errorMessageId: string }) => ReactNode
}) {
  const { t } = useI18n()
  const [isExpanded, setIsExpanded] = useState(!defaultCollapsed)
  const isInvalid = Boolean(issueMessage)
  const errorMessageId = buildWorkflowFieldErrorId(fieldId)

  useEffect(() => {
    setIsExpanded(!defaultCollapsed)
  }, [defaultCollapsed, fieldId])

  useEffect(() => {
    // 검증 실패 필드는 접혀 있어도 펼쳐서 바로 고칠 수 있게 한다.
    if (issueMessage) {
      setIsExpanded(true)
    }
  }, [issueMessage])

  return (
    <div
      className={cn(WORKFLOW_FIELD_DISCLOSURE_SURFACE_CLASS, grouped && 'py-1')}
      data-workflow-field-invalid={isInvalid ? 'true' : undefined}
    >
      <DisclosureButton align="start" open={isExpanded} onClick={() => setIsExpanded((current) => !current)}>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <span className={cn('min-w-0 truncate font-medium', isInvalid || hasInnerIssue ? 'text-destructive' : 'text-foreground')}>{label}</span>
          {required ? (
            <Tip content={t('image-generation.components.workflow.field.disclosure.card.required')}>
              <span
                className="size-1.5 shrink-0 rounded-full bg-primary"
                role="img"
                aria-label={t('image-generation.components.workflow.field.disclosure.card.required')}
              />
            </Tip>
          ) : null}
          {description ? (
            <Tip content={description}>
              <span
                className="inline-flex cursor-help text-muted-foreground"
                role="img"
                aria-label={t('image-generation.components.workflow.field.disclosure.card.description', { label })}
              >
                <CircleQuestionMark className="size-3.5" />
              </span>
            </Tip>
          ) : null}
        </span>
      </DisclosureButton>
      {issueMessage ? (
        <p id={errorMessageId} className="-mt-1 pb-2 pl-7 text-xs text-destructive">{issueMessage}</p>
      ) : null}

      {isExpanded ? (
        <div className={WORKFLOW_FIELD_DISCLOSURE_CONTENT_CLASS}>
          {children({ invalid: isInvalid, errorMessageId })}
        </div>
      ) : null}
    </div>
  )
}

import { Badge } from '@/components/ui/badge'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { WorkflowMarkedField } from '@/lib/api-image-generation-types'
import type { SelectedImageDraft, WorkflowFieldDraftValue } from '../image-generation-shared'
import { WORKFLOW_FIELD_DISCLOSURE_SURFACE_CLASS, WorkflowFieldDisclosure } from './workflow-field-disclosure'
import { WorkflowFieldInput } from './workflow-field-input'
import { validateMiniMaxH3DirectorNodeValue } from './minimax-h3-director-dasiwa-utils'

/** Collapse the authoring default "Title-Title" (node title repeated as the input label) to one title. */
export function formatWorkflowFieldLabel(field: Pick<WorkflowMarkedField, 'id' | 'label'>) {
  const label = field.label || field.id
  const repeated = /^(.+)-\1$/.exec(label)
  return repeated ? repeated[1] : label
}

type WorkflowFieldDisclosureCardProps = {
  field: WorkflowMarkedField
  value: WorkflowFieldDraftValue
  grouped?: boolean
  loraOptions?: string[]
  isRefreshingOptions?: boolean
  onRefreshOptions?: () => Promise<void> | void
  /** Validation message from the last generate attempt; marks the field invalid while set. */
  issueMessage?: string
  comfyServerId?: number
  refModExportOnly?: boolean
  onChange: (value: WorkflowFieldDraftValue) => void
  onImageChange: (image?: SelectedImageDraft) => Promise<void> | void
}

/** Render one runtime workflow field inside a collapsible card. */
export function WorkflowFieldDisclosureCard({ field, value, grouped = false, loraOptions, isRefreshingOptions = false, onRefreshOptions, issueMessage, comfyServerId, refModExportOnly, onChange, onImageChange }: WorkflowFieldDisclosureCardProps) {
  const isDirectorField = field.type === 'node' && field.node_editor === 'minimax_h3_director_dasiwa'
  const hasNodeIssues = isDirectorField
    && typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && validateMiniMaxH3DirectorNodeValue(value, { refModExportOnly }).length > 0

  return (
    <WorkflowFieldDisclosure
      fieldId={field.id}
      label={formatWorkflowFieldLabel(field)}
      required={field.required}
      description={field.description}
      grouped={grouped}
      defaultCollapsed={field.default_collapsed === true}
      hasInnerIssue={hasNodeIssues}
      issueMessage={issueMessage}
    >
      {({ invalid, errorMessageId }) => (
        <WorkflowFieldInput
          field={field}
          value={value}
          hideLabel
          loraOptions={loraOptions}
          isRefreshingOptions={isRefreshingOptions}
          onRefreshOptions={onRefreshOptions}
          invalid={invalid}
          errorMessageId={errorMessageId}
          comfyServerId={comfyServerId}
          refModExportOnly={refModExportOnly}
          onChange={onChange}
          onImageChange={onImageChange}
        />
      )}
    </WorkflowFieldDisclosure>
  )
}

type WorkflowNodeFieldDisclosureCardProps = {
  nodeId: string | null
  nodeTitle: string | null
  fields: WorkflowMarkedField[]
  values: Record<string, WorkflowFieldDraftValue>
  loraOptions?: string[]
  isRefreshingOptions?: boolean
  onRefreshOptions?: () => Promise<void> | void
  fieldIssues?: Record<string, string>
  comfyServerId?: number
  refModExportOnly?: boolean
  onChange: (fieldId: string, value: WorkflowFieldDraftValue) => void
  onImageChange: (fieldId: string, image?: SelectedImageDraft) => Promise<void> | void
}

/** Render multiple fields from one workflow node inside a single outer surface. */
export function WorkflowNodeFieldDisclosureCard({
  nodeId,
  nodeTitle,
  fields,
  values,
  loraOptions,
  isRefreshingOptions = false,
  onRefreshOptions,
  fieldIssues,
  comfyServerId,
  refModExportOnly,
  onChange,
  onImageChange,
}: WorkflowNodeFieldDisclosureCardProps) {
  const { t } = useI18n()
  const issueCount = fields.reduce((count, field) => {
    const value = values[field.id]
    if (field.type !== 'node'
      || field.node_editor !== 'minimax_h3_director_dasiwa'
      || typeof value !== 'object'
      || value === null
      || Array.isArray(value)) {
      return count
    }

    return count + validateMiniMaxH3DirectorNodeValue(value, { refModExportOnly }).length
  }, 0)
  const hasFieldIssues = fields.some((field) => Boolean(fieldIssues?.[field.id]))

  return (
    <div className={WORKFLOW_FIELD_DISCLOSURE_SURFACE_CLASS}>
      <div className="flex items-start justify-between gap-3 py-2">
        <Tip content={nodeId ? t('image-generation.components.workflow.field.group.node.id', { id: nodeId }) : null}>
          <div className={cn('min-w-0 truncate text-sm font-semibold', issueCount > 0 || hasFieldIssues ? 'text-destructive' : 'text-foreground')}>{nodeTitle ?? t('image-generation.components.workflow.field.group.unknown.node')}</div>
        </Tip>
        {issueCount > 0 ? <Badge variant="destructive" className="shrink-0">{t('image-generation.components.workflow.field.group.error.count', { count: issueCount })}</Badge> : null}
      </div>

      <div className="divide-y divide-line">
        {fields.map((field) => (
          <WorkflowFieldDisclosureCard
            key={field.id}
            grouped
            field={field}
            value={values[field.id] ?? ''}
            loraOptions={loraOptions}
            isRefreshingOptions={isRefreshingOptions}
            onRefreshOptions={onRefreshOptions}
            issueMessage={fieldIssues?.[field.id]}
            comfyServerId={comfyServerId}
            refModExportOnly={refModExportOnly}
            onChange={(value) => onChange(field.id, value)}
            onImageChange={(image) => onImageChange(field.id, image)}
          />
        ))}
      </div>
    </div>
  )
}

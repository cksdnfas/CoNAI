import { useEffect, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { Heading } from '@/components/ui/heading'
import { EmptyState } from '@/components/ui/empty-state'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { SelectedImageDraft } from '@/features/image-generation/image-generation-shared'
import { revealFirstInvalidField } from '@/features/image-generation/components/focus-invalid-field'
import { GenerateActionBar, GenerateActionBarIconButton } from '@/features/image-generation/components/generate-action-bar'
import { WORKFLOW_FIELD_INVALID_SELECTOR } from '@/features/image-generation/components/workflow-field-disclosure'
import { WorkflowFormShell } from '@/features/image-generation/components/workflow-form-shell'
import { WorkflowPickerButton, WorkflowPickerHeader } from '@/features/image-generation/components/workflow-picker-header'
import { GenerationFileNameField } from '@/features/image-generation/components/generation-file-name-field'
import { buildGraphWorkflowTargetGroupKey } from '@/features/groups/generation-target-group-store'
import { useI18n } from '@/i18n'
import type { GraphExecutionRecord, GraphWorkflowExposedInput, GraphWorkflowFolderRecord, GraphWorkflowRecord, GraphWorkflowSummaryRecord } from '@/lib/api-module-graph'
import type { WorkflowValidationIssue } from '../module-graph-types'
import { findMissingWorkflowRunInputs, formatWorkflowInputLabel } from '../module-graph-workflow-inputs'
import { useWorkflowRunnerChatPage } from '../use-workflow-runner-chat-page'
import { WorkflowInputFields } from './workflow-input-fields'
import { isGroupPathUiField } from './module-graph-group-path-input'
import { WorkflowListPanel } from './workflow-list-panel'

/** How many runs one click can queue, as on the ComfyUI form. */
const MAX_REPEAT = 32
const LISTED_ISSUES = 3

type WorkflowRunnerPanelProps = {
  selectedGraph: GraphWorkflowRecord
  /** Switching to another workflow and editing this one; a public page has neither. */
  picker?: {
    graphs: GraphWorkflowSummaryRecord[]
    folders: GraphWorkflowFolderRecord[]
    onSwitchGraph: (graph: GraphWorkflowSummaryRecord) => void
    onEdit: () => void
  }
  /** How many runs one click can queue (public pages can lower it). */
  maxRepeat?: number
  /** Message above the fields, e.g. the viewer's queue limit on a public page. */
  notice?: ReactNode
  inputDefinitions: GraphWorkflowExposedInput[]
  inputValues: Record<string, unknown>
  isExecuting: boolean
  canExecute: boolean
  validationIssues: WorkflowValidationIssue[]
  /** The selected workflow's newest runs (newest first), shown to a connected chat. */
  recentRuns: GraphExecutionRecord[]
  /** The run in progress, if any. */
  activeRun: GraphExecutionRecord | null
  /** Wide page: the form and `result` as the shared block layout. */
  blockLayout?: { result: ReactNode }
  /** Narrow page: the generate bar is portalled into this fixed bottom slot. */
  compactActionBarContentTargetId?: string
  onInputValueChange: (inputId: string, value: unknown) => void
  onInputValueClear: (inputId: string) => void
  onInputImageChange: (inputId: string, image?: SelectedImageDraft) => Promise<void> | void
  onResetInputs: () => void
  onExecute: (count: number) => Promise<boolean>
  onCancelRun: (execution: GraphExecutionRecord) => void
  onRefreshRuns: () => Promise<unknown>
  onBack: () => void
  onValidationIssueSelect?: (issue: WorkflowValidationIssue) => void
}

/** An open workflow on the workflows tab: the ComfyUI form's frame over the graph's run inputs. */
export function WorkflowRunnerPanel({
  selectedGraph,
  picker,
  maxRepeat = MAX_REPEAT,
  notice,
  inputDefinitions,
  inputValues,
  isExecuting,
  canExecute,
  validationIssues,
  recentRuns,
  activeRun,
  blockLayout,
  compactActionBarContentTargetId,
  onInputValueChange,
  onInputValueClear,
  onInputImageChange,
  onResetInputs,
  onExecute,
  onCancelRun,
  onRefreshRuns,
  onBack,
  onValidationIssueSelect,
}: WorkflowRunnerPanelProps) {
  const { canEdit } = useFeaturePermissions()
  const { t } = useI18n()
  const confirm = useConfirm()
  const [isPickerOpen, setIsPickerOpen] = useState(false)
  const [repeat, setRepeat] = useState('1')
  const [revealNonce, setRevealNonce] = useState(0)

  const repeatCount = Number(repeat)
  const isRepeatValid = Number.isInteger(repeatCount) && repeatCount >= 1 && repeatCount <= maxRepeat
  const missingInputs = findMissingWorkflowRunInputs(inputDefinitions, inputValues)
  const errors = validationIssues.filter((issue) => issue.severity === 'error')
  const runDisabled = !canExecute || isExecuting || missingInputs.length > 0 || !isRepeatValid
  const run = () => onExecute(repeatCount)
  useWorkflowRunnerChatPage({ graph: selectedGraph, definitions: inputDefinitions, values: inputValues, change: onInputValueChange, clear: onInputValueClear, enabled: true, canRun: canExecute && !isExecuting && isRepeatValid, run, running: isExecuting, refresh: onRefreshRuns, recentRuns })

  const listed = (labels: string[], separator: string) => {
    const rest = labels.length - LISTED_ISSUES
    return labels.slice(0, LISTED_ISSUES).join(separator) + (rest > 0 ? t({ ko: ' 외 {count}개', en: ' and {count} more' }, { count: rest }) : '')
  }
  const readinessIssues = [
    ...(missingInputs.length > 0 ? [t({ ko: '필수 입력 누락: {labels}', en: 'Missing required inputs: {labels}' }, { labels: listed(missingInputs.map((definition) => formatWorkflowInputLabel(definition.label)), ', ') })] : []),
    ...(errors.length > 0 ? [listed(errors.map((issue) => `${issue.nodeLabel}: ${issue.title}`), ' / ')] : []),
    ...(isRepeatValid ? [] : [t({ ko: '큐 등록 개수는 1~{max} 정수여야 해.', en: 'Queue count must be an integer from 1 to {max}.' }, { max: maxRepeat })]),
  ]
  useEffect(() => {
    if (revealNonce === 0) return
    const frame = window.requestAnimationFrame(() => revealFirstInvalidField(WORKFLOW_FIELD_INVALID_SELECTOR))
    return () => window.cancelAnimationFrame(frame)
  }, [revealNonce])
  const revealIssues = missingInputs.length > 0
    ? () => setRevealNonce((current) => current + 1)
    : errors.length > 0 && onValidationIssueSelect ? () => onValidationIssueSelect(errors[0]) : undefined
  const fieldIssues = revealNonce > 0
    ? Object.fromEntries(missingInputs.map((definition) => [definition.id, t({ ko: '필수 입력이야.', en: 'This field is required.' })]))
    : undefined

  const resetInputs = async () => {
    const confirmed = await confirm({
      title: t({ ko: '워크플로 입력을 초기화할까?', en: 'Reset the workflow inputs?' }),
      description: t({ ko: '{name}의 입력값이 기본값으로 돌아가. 되돌릴 수 없어.', en: 'All inputs of {name} go back to their defaults. This cannot be undone.' }, { name: selectedGraph.name }),
      confirmLabel: t({ ko: '초기화', en: 'Reset' }),
      tone: 'destructive',
    })
    if (!confirmed) return
    setRevealNonce(0)
    onResetInputs()
  }

  const target = (definition: GraphWorkflowExposedInput) => ({ id: definition.id, label: formatWorkflowInputLabel(definition.label) })
  const textTargets = inputDefinitions
    .filter((definition) => (definition.data_type === 'text' || definition.data_type === 'prompt') && !isGroupPathUiField(definition))
    .map(target)
  const imageTargets = inputDefinitions.filter((definition) => definition.data_type === 'image').map(target)

  const workflowPicker = picker ? (
    <Popover open={isPickerOpen} onOpenChange={setIsPickerOpen}>
      <PopoverTrigger asChild>
        <WorkflowPickerButton name={selectedGraph.name} description={selectedGraph.description} />
      </PopoverTrigger>
      <PopoverContent align="start" padding="sm" className="flex max-h-[min(60vh,480px)] w-[min(360px,calc(100vw-2rem))] flex-col">
        <WorkflowListPanel
          variant="picker"
          graphs={picker.graphs}
          folders={picker.folders}
          selectedFolderId={null}
          selectedGraphId={selectedGraph.id}
          onSelectFolder={() => {}}
          onOpenGraph={(graph) => {
            setIsPickerOpen(false)
            picker.onSwitchGraph(graph)
          }}
          className="min-h-0 flex-1"
        />
      </PopoverContent>
    </Popover>
  ) : (
    <Heading level={3} as="div" className="min-w-0 flex-1 truncate" title={selectedGraph.description || undefined}>{selectedGraph.name}</Heading>
  )

  return (
    <WorkflowFormShell
      header={(
        <WorkflowPickerHeader
          onBack={onBack}
          picker={workflowPicker}
          onEdit={picker?.onEdit}
          editDisabled={!canEdit}
        />
      )}
      fileNameField={<GenerationFileNameField />}
      textTargets={textTargets}
      imageTargets={imageTargets}
      readText={(inputId) => {
        const value = inputValues[inputId]
        return typeof value === 'string' ? value : ''
      }}
      writeText={onInputValueChange}
      onLoadImages={(inputId, images) => {
        if (images[0]) void onInputImageChange(inputId, images[0])
      }}
      notice={notice}
      readinessIssues={readinessIssues}
      onRevealFieldIssues={revealIssues}
      fields={inputDefinitions.length > 0 ? (
        <WorkflowInputFields
          inputDefinitions={inputDefinitions}
          inputValues={inputValues}
          fieldIssues={fieldIssues}
          onInputValueChange={onInputValueChange}
          onInputImageChange={onInputImageChange}
        />
      ) : (
        <EmptyState size="compact" title={t({ ko: '노출된 입력 필드 없음', en: 'No exposed input fields' })} />
      )}
      actionBar={(variant) => (
        <GenerateActionBar
          variant={variant}
          generateLabel={t({ ko: '생성', en: 'Generate' })}
          generatingLabel={t({ ko: '큐 등록 중…', en: 'Queueing…' })}
          onGenerate={() => void run()}
          generateDisabled={runDisabled}
          isGenerating={isExecuting}
          repeat={{ value: repeat, min: 1, max: maxRepeat, onChange: setRepeat }}
          secondaryActions={activeRun ? (
            <GenerateActionBarIconButton
              type="button"
              label={activeRun.cancel_requested ? t({ ko: '취소 요청됨', en: 'Cancel requested' }) : t({ ko: '실행 취소', en: 'Cancel run' })}
              onClick={() => onCancelRun(activeRun)}
              disabled={activeRun.cancel_requested}
            >
              <X />
            </GenerateActionBarIconButton>
          ) : null}
          onReset={inputDefinitions.length > 0 ? () => void resetInputs() : undefined}
          resetLabel={t({ ko: '워크플로 설정 초기화', en: 'Reset workflow settings' })}
          targetGroupStorageKey={buildGraphWorkflowTargetGroupKey(selectedGraph.id)}
        />
      )}
      blockLayout={blockLayout}
      compactActionBarContentTargetId={compactActionBarContentTargetId}
    />
  )
}

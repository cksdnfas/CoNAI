import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CalendarClock, Pause, Play, Plus, Rocket, SquarePen, Trash2 } from 'lucide-react'
import { FieldTabs, FramedField } from '@/components/common/field-tabs'
import { PageToolbar } from '@/components/common/page-toolbar'
import { ScheduleField, toDateTimeLocal, type ScheduleValue } from '@/components/common/schedule-field'
import { Button } from '@/components/ui/button'
import { CountSummary } from '@/components/ui/count-summary'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EditorGroup } from '@/components/ui/editor-group'
import { Input } from '@/components/ui/input'
import type { SelectedImageDraft } from '@/features/image-generation/image-generation-shared'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Modal } from '@/components/ui/modal'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { useI18n } from '@/i18n'
import { COUNT_UNITS } from '@/lib/count-display'
import { createRandomUuid } from '@/lib/random-uuid'
import { createGraphWorkflowSchedule, getGraphWorkflow, updateGraphWorkflowSchedule } from '@/lib/api-module-graph'
import type {
  GraphWorkflowNameRecord,
  GraphWorkflowRecord,
  GraphWorkflowScheduleFailurePolicy,
  GraphWorkflowScheduleRecord,
  GraphWorkflowScheduleType,
} from '@/lib/api-module-graph'
import { WorkflowInputFields } from './workflow-input-fields'
import { toWorkflowImageValue } from '../module-graph-image-values'
import { buildWorkflowRunInputDefaults, findMissingWorkflowRunInputs } from '../module-graph-workflow-inputs'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { EmptyState } from '@/components/ui/empty-state'
import { WorkflowPicker } from './workflow-picker'
import { WorkflowScheduleRow } from './workflow-schedule-row'

type ScheduleMutationPayload = {
  name: string
  schedule_type: GraphWorkflowScheduleType
  status?: 'active' | 'paused'
  run_at?: string | null
  interval_minutes?: number | null
  daily_time?: string | null
  max_run_count?: number | null
  run_enqueue_count?: number | null
  failure_policy?: GraphWorkflowScheduleFailurePolicy | null
  input_values?: Record<string, unknown> | null
}

type Draft = {
  workflowId: string
  name: string
  schedule: ScheduleValue
  active: boolean
  failurePolicy: GraphWorkflowScheduleFailurePolicy
  enqueueCount: number
  inputValues: Record<string, unknown>
}

const ENQUEUE_MAX = 100

function parseStoredInputValues(value?: string | null) {
  if (!value) {
    return {}
  }

  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

function newDraft(workflowId: string): Draft {
  return {
    workflowId,
    name: '',
    schedule: { type: 'once', runAt: toDateTimeLocal(null), intervalMinutes: 60, dailyTime: '09:00', maxRuns: null },
    active: true,
    failurePolicy: 'stop',
    enqueueCount: 1,
    inputValues: {},
  }
}

function draftOf(schedule: GraphWorkflowScheduleRecord): Draft {
  return {
    workflowId: String(schedule.graph_workflow_id),
    name: schedule.name,
    schedule: {
      type: schedule.schedule_type,
      runAt: schedule.run_at ? toDateTimeLocal(schedule.run_at) : '',
      intervalMinutes: schedule.interval_minutes ?? 60,
      dailyTime: schedule.daily_time || '09:00',
      // -1 and an unset limit both run without end.
      maxRuns: schedule.max_run_count && schedule.max_run_count > 0 ? schedule.max_run_count : null,
    },
    active: schedule.status === 'active',
    failurePolicy: schedule.failure_policy === 'continue' ? 'continue' : 'stop',
    enqueueCount: schedule.run_enqueue_count ?? 1,
    inputValues: parseStoredInputValues(schedule.input_values),
  }
}

/** The payload a draft saves, or null while it is missing something. */
function payloadOf(draft: Draft): ScheduleMutationPayload | null {
  const name = draft.name.trim()
  const { schedule } = draft
  const runAt = schedule.type === 'once' && schedule.runAt ? new Date(schedule.runAt) : null
  if (!name || !Number.isFinite(Number(draft.workflowId)) || !draft.workflowId) return null
  if (schedule.type === 'once' && (!runAt || Number.isNaN(runAt.getTime()))) return null
  if (schedule.type === 'interval' && !(schedule.intervalMinutes > 0)) return null
  if (schedule.type === 'daily' && !/^\d{2}:\d{2}$/.test(schedule.dailyTime)) return null
  if (draft.enqueueCount < 1 || draft.enqueueCount > ENQUEUE_MAX) return null
  return {
    name,
    schedule_type: schedule.type,
    status: draft.active ? 'active' : 'paused',
    run_at: runAt ? runAt.toISOString() : null,
    interval_minutes: schedule.type === 'interval' ? schedule.intervalMinutes : null,
    daily_time: schedule.type === 'daily' ? schedule.dailyTime : null,
    max_run_count: schedule.maxRuns ?? -1,
    run_enqueue_count: Math.floor(draft.enqueueCount),
    failure_policy: draft.failurePolicy,
    input_values: Object.keys(draft.inputValues).length > 0 ? draft.inputValues : null,
  }
}

/**
 * The reservations page: its toolbar (name, count, the page's own `actions`, then the create key), the workflow autoruns
 * and their editor.
 */
export function ModuleWorkflowSchedulesPanel({
  actions,
  covers,
  schedules,
  workflows,
  workflowNameById,
  isMutating,
  onSavingChange,
  onPauseSchedule,
  onResumeSchedule,
  onDeleteSchedule,
  onRunNow,
}: {
  /** Before the create key: refresh, the stop-all state. */
  actions?: ReactNode
  /** Workflow id → its newest library image. */
  covers: Record<string, string>
  schedules: GraphWorkflowScheduleRecord[]
  workflows: GraphWorkflowNameRecord[]
  workflowNameById: Map<number, string>
  isMutating: boolean
  onSavingChange: (saving: boolean) => void
  onPauseSchedule: (schedule: GraphWorkflowScheduleRecord) => Promise<void> | void
  onResumeSchedule: (schedule: GraphWorkflowScheduleRecord) => Promise<void> | void
  onDeleteSchedule: (scheduleId: number) => Promise<void> | void
  onRunNow: (scheduleId: number) => Promise<void> | void
}) {
  const { canEdit, canDelete } = useFeaturePermissions()
  const accountId = useAuthStatusQuery().data?.accountId
  const { t, formatNumber } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const [editorMode, setEditorMode] = useState<'create' | 'edit' | null>(null)
  const [editingSchedule, setEditingSchedule] = useState<{ id: number; revision: number; active: boolean } | null>(null)
  const [reviewedWorkflow, setReviewedWorkflow] = useState<GraphWorkflowRecord | null>(null)
  const [reviewOwner] = useState(createRandomUuid)
  const [reviewSession, setReviewSession] = useState(0)
  const [isSaving, setIsSaving] = useState(false)
  const [draft, setDraft] = useState<Draft>(() => newDraft(''))
  /** The draft as the editor opened, to tell unsaved edits (null until the opened values have rendered). */
  const [openedSnapshot, setOpenedSnapshot] = useState<string | null>(null)
  const draftSnapshot = JSON.stringify(draft)
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }))

  // Each opening or workflow switch starts a fresh review, never a cached detail from an earlier session.
  const draftWorkflowNumericId = Number(draft.workflowId)
  const hasDraftWorkflowId = Number.isInteger(draftWorkflowNumericId) && draftWorkflowNumericId > 0
  const selectedWorkflowDetailQuery = useQuery({
    queryKey: ['schedule-editor-workflow-detail', reviewOwner, hasDraftWorkflowId ? draftWorkflowNumericId : null, reviewSession],
    queryFn: () => getGraphWorkflow(draftWorkflowNumericId),
    enabled: editorMode !== null && hasDraftWorkflowId,
    staleTime: Infinity,
    gcTime: 0,
  })
  useEffect(() => {
    const workflow = selectedWorkflowDetailQuery.data
    if (editorMode !== null && reviewedWorkflow === null && workflow?.id === draftWorkflowNumericId) {
      setReviewedWorkflow(workflow)
      // Inputs not set yet start at the workflow's defaults, as on the run screen; filling them does not count as an edit.
      setDraft((current) => ({ ...current, inputValues: { ...buildWorkflowRunInputDefaults(workflow.graph.metadata?.exposed_inputs ?? []), ...current.inputValues } }))
      if (openedSnapshot === draftSnapshot) setOpenedSnapshot(null)
    }
  }, [draftSnapshot, draftWorkflowNumericId, editorMode, openedSnapshot, reviewedWorkflow, selectedWorkflowDetailQuery.data])
  const selectedInputDefinitions = reviewedWorkflow?.graph.metadata?.exposed_inputs ?? []
  const missingInputs = findMissingWorkflowRunInputs(selectedInputDefinitions, draft.inputValues)

  // How many autoruns each workflow already has (a line under it in the picker).
  const scheduleCountByWorkflow = useMemo(() => {
    const counts = new Map<number, number>()
    for (const schedule of schedules) counts.set(schedule.graph_workflow_id, (counts.get(schedule.graph_workflow_id) ?? 0) + 1)
    return counts
  }, [schedules])
  const workflowDetail = (workflowId: number) => {
    const count = scheduleCountByWorkflow.get(workflowId) ?? 0
    return count > 0 ? t({ ko: '자동 실행 {count}개', en: '{count} autoruns' }, { count: formatNumber(count) }) : undefined
  }

  const closeEditor = () => {
    setEditorMode(null)
    setEditingSchedule(null)
    setReviewedWorkflow(null)
    setOpenedSnapshot(null)
  }

  useEffect(() => {
    if (editorMode !== null && openedSnapshot === null) {
      setOpenedSnapshot(draftSnapshot)
    }
  }, [draftSnapshot, editorMode, openedSnapshot])

  const openCreateEditor = () => {
    setReviewSession((current) => current + 1)
    setDraft(newDraft(workflows[0] ? String(workflows[0].id) : ''))
    setEditingSchedule(null)
    setReviewedWorkflow(null)
    setOpenedSnapshot(null)
    setEditorMode('create')
  }

  const openEditEditor = (schedule: GraphWorkflowScheduleRecord) => {
    setReviewSession((current) => current + 1)
    setDraft(draftOf(schedule))
    setEditingSchedule({ id: schedule.id, revision: schedule.revision, active: schedule.status === 'active' })
    setReviewedWorkflow(null)
    setOpenedSnapshot(null)
    setEditorMode('edit')
  }

  const payload = useMemo(() => payloadOf(draft), [draft])

  const handleSubmit = async (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault()
    if (!payload || !reviewedWorkflow || isSaving) {
      return
    }

    try {
      setIsSaving(true)
      onSavingChange(true)
      if (editorMode === 'edit' && editingSchedule) {
        const { status, ...configuration } = payload
        await updateGraphWorkflowSchedule(editingSchedule.id, {
          ...configuration,
          ...(draft.active !== editingSchedule.active ? { status } : {}),
          expected_revision: editingSchedule.revision,
          expected_graph_version: reviewedWorkflow.version,
        })
      } else {
        await createGraphWorkflowSchedule({
          graph_workflow_id: Number(draft.workflowId),
          ...payload,
          expected_graph_version: reviewedWorkflow.version,
        })
      }
      closeEditor()
      showSnackbar({ message: t({ ko: '자동 실행을 저장했어.', en: 'Saved the autorun.' }), tone: 'info' })
      await queryClient.invalidateQueries({ queryKey: ['graph-workflow-reservations'] })
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '자동 실행을 저장하지 못했어.', en: 'Could not save the autorun.' }), tone: 'error' })
    } finally {
      setIsSaving(false)
      onSavingChange(false)
    }
  }

  const draftDirty = editorMode !== null && openedSnapshot !== null && draftSnapshot !== openedSnapshot
  const canManage = canEdit
  const createButton = (
    <Button size="sm" onClick={openCreateEditor} disabled={!canManage || workflows.length === 0 || isMutating}>
      <Plus />{t({ ko: '자동 실행 추가', en: 'Add autorun' })}
    </Button>
  )
  const canSaveDraft = canManage && !isMutating && !isSaving && reviewedWorkflow !== null && payload !== null && missingInputs.length === 0 && (draftDirty || editorMode === 'create')

  return (
    <>
      <div>
        <PageToolbar
          sticky={false}
          title={t({ ko: '예약 작업', en: 'Reservations' })}
          start={<CountSummary status="known" total={schedules.length} unit={COUNT_UNITS.items} />}
          actions={<>{actions}{createButton}</>}
        />
        {schedules.length === 0 ? (
          <EmptyState
            icon={CalendarClock}
            title={workflows.length === 0 ? t({ ko: '자동 실행할 워크플로가 아직 없어', en: 'No workflow to run yet' }) : t({ ko: '아직 자동 실행이 없어', en: 'No autoruns yet' })}
            action={canManage && workflows.length > 0 ? createButton : undefined}
          />
        ) : (
          <div className="border-t border-line">
            {schedules.map((schedule) => (
              <WorkflowScheduleRow
                key={schedule.id}
                schedule={schedule}
                workflowName={workflowNameById.get(schedule.graph_workflow_id) ?? t({ ko: '워크플로 #{id}', en: 'Workflow #{id}' }, { id: schedule.graph_workflow_id })}
                cover={covers[schedule.graph_workflow_id]}
                actions={<>
                  <IconButton size="icon-sm" variant="ghost" onClick={() => openEditEditor(schedule)} disabled={!canManage || isMutating} label={t({ ko: '자동 실행 수정', en: 'Edit autorun' })}>
                    <SquarePen />
                  </IconButton>
                  {schedule.status === 'active' ? (
                    <IconButton size="icon-sm" variant="ghost" onClick={() => void onPauseSchedule(schedule)} disabled={isMutating} label={t({ ko: '자동 실행 일시정지', en: 'Pause autorun' })}>
                      <Pause />
                    </IconButton>
                  ) : (
                    <IconButton size="icon-sm" variant="ghost" onClick={() => void onResumeSchedule(schedule)} disabled={isMutating} label={t({ ko: '자동 실행 재개', en: 'Resume autorun' })}>
                      <Play />
                    </IconButton>
                  )}
                  <IconButton size="icon-sm" variant="ghost" onClick={() => void onRunNow(schedule.id)} disabled={isMutating} label={t({ ko: '지금 1회 실행', en: 'Run once now' })}>
                    <Rocket />
                  </IconButton>
                  <IconButton size="icon-sm" variant="ghost" onClick={() => void onDeleteSchedule(schedule.id)} disabled={!(canDelete || (schedule.run_as_account_id != null && schedule.run_as_account_id === accountId)) || isMutating} label={t({ ko: '자동 실행 삭제', en: 'Delete autorun' })}>
                    <Trash2 />
                  </IconButton>
                </>}
              />
            ))}
          </div>
        )}
      </div>

      <Modal
        open={editorMode !== null}
        onClose={() => { if (!isSaving) closeEditor() }}
        title={editorMode === 'edit' ? t({ ko: '자동 실행 수정', en: 'Edit autorun' }) : t({ ko: '자동 실행 추가', en: 'Add autorun' })}
        size="lg"
        height="tall"
        dirty={draftDirty}
        onSave={canSaveDraft ? () => void handleSubmit() : undefined}
      >
        <form className="space-y-5" onSubmit={(event) => void handleSubmit(event)}>
          <fieldset disabled={isMutating || isSaving} className="space-y-5">
          <Field label={t({ ko: '이름', en: 'Name' })}>
            <Input variant="settings" value={draft.name} onChange={(event) => set('name', event.target.value)} disabled={isMutating} />
          </Field>
          <FramedField label={t({ ko: '워크플로', en: 'Workflow' })}>
            <WorkflowPicker
              workflows={workflows}
              covers={covers}
              value={draft.workflowId}
              onChange={(workflowId) => {
                if (workflowId === draft.workflowId) return
                setReviewSession((current) => current + 1)
                setReviewedWorkflow(null)
                setDraft((current) => ({ ...current, workflowId, inputValues: {} }))
              }}
              disabled={editorMode === 'edit' || isMutating}
              detailOf={workflowDetail}
            />
          </FramedField>
          <ScheduleField
            value={draft.schedule}
            disabled={isMutating}
            onChange={(patch) => setDraft((current) => ({ ...current, schedule: { ...current.schedule, ...patch } }))}
          />
          <div className="grid gap-3 md:grid-cols-2">
            <Field label={t({ ko: '한 번에 큐 등록', en: 'Queued per run' })}>
              <NumberStepperInput variant="settings" min={1} max={ENQUEUE_MAX} value={draft.enqueueCount} onValueCommit={(value) => set('enqueueCount', Math.max(1, Math.floor(Number(value)) || 1))} disabled={isMutating} />
            </Field>
            <FramedField label={t({ ko: '실패하면', en: 'On failure' })}>
              <FieldTabs
                bare
                value={draft.failurePolicy}
                onChange={(value) => set('failurePolicy', value)}
                disabled={isMutating}
                ariaLabel={t({ ko: '실패 처리', en: 'Failure handling' })}
                items={[
                  { value: 'stop', label: t({ ko: '멈추기', en: 'Stop' }) },
                  { value: 'continue', label: t({ ko: '계속', en: 'Continue' }) },
                ]}
              />
            </FramedField>
          </div>

          <div className="border-t border-line">
            <SettingsSwitchRow
              label={t({ ko: '활성', en: 'Active' })}
              checked={draft.active}
              disabled={isMutating}
              onCheckedChange={(checked) => set('active', checked)}
            />
          </div>

          {selectedInputDefinitions.length > 0 ? (
            <EditorGroup label={t({ ko: '저장 입력값', en: 'Saved inputs' })}>
              <WorkflowInputFields
                inputDefinitions={selectedInputDefinitions}
                inputValues={draft.inputValues}
                fieldIssues={Object.fromEntries(missingInputs.map((definition) => [definition.id, t({ ko: '필수 입력이야.', en: 'This field is required.' })]))}
                onInputValueChange={(inputId, value) => setDraft((current) => ({ ...current, inputValues: { ...current.inputValues, [inputId]: value } }))}
                onInputImageChange={async (inputId: string, image?: SelectedImageDraft) => {
                  // A library ref when the image can go into the library; the inline image still works if it cannot.
                  const value = image ? await toWorkflowImageValue(image).catch(() => image.dataUrl) : undefined
                  setDraft((current) => {
                    const next = { ...current.inputValues }
                    if (value === undefined) {
                      delete next[inputId]
                    } else {
                      next[inputId] = value
                    }
                    return { ...current, inputValues: next }
                  })
                }}
              />
            </EditorGroup>
          ) : null}
          </fieldset>

          <EditorFooter
            saveSubmit
            canSave={canSaveDraft}
            saving={isMutating || isSaving}
            saveLabel={editorMode === 'edit' ? t({ ko: '저장', en: 'Save' }) : t({ ko: '추가', en: 'Add' })}
          />
        </form>
      </Modal>
    </>
  )
}

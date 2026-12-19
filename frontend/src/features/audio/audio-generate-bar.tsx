import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { CONTENT_PERMISSIONS } from '@conai/shared'
import { useNavigate } from 'react-router-dom'
import { AudioLines, ChevronDown, Dices, ExternalLink, ListPlus, LoaderCircle, Lock, Pause, Play, Plus, RefreshCw, RotateCcw, Server, SlidersHorizontal, Wand, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { CountBadge } from '@/components/ui/count-badge'
import { Field, FieldInfo } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Panel } from '@/components/ui/panel'
import { Textarea } from '@/components/ui/textarea'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select } from '@/components/ui/select'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import {
  AUDIO_QUERY_KEY,
  addDefaultAudioWorkflow,
  checkAudioWorkflow,
  createAudioOrder,
  getAudioCandidate,
  listAudioWorkflows,
  updateAudioGroup,
  type AudioCandidate,
  type AudioGroup,
  type AudioOrder,
} from '@/lib/api-audio'
import type { WorkflowMarkedField } from '@/lib/api-image-generation-types'
import { importWorkflowInputAudioFromFile, uploadWorkflowInputMedia, WORKFLOW_INPUT_AUDIO_EXTENSIONS } from '@/lib/api-module-graph'
import { isLibraryAudioRef } from '@/lib/library-image-ref'
import { AttachModal } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { AttachAudioTab } from '@/features/posts/post-attach-audio-tab'
import { comfyUIServersQueryKey, getGenerationComfyUIServers, getGenerationCustomDropdownLists } from '@/lib/api-image-generation-workflows'
import { WorkflowFieldGroupList } from '@/features/image-generation/components/workflow-field-group-list'
import { formatWorkflowFieldLabel } from '@/features/image-generation/components/workflow-field-disclosure-card'
import { hasAuthPermission, resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { resolveVisibleWorkflowFields } from '@/features/image-generation/workflow-field-choices'
import { getErrorMessage } from '@/lib/error-message'
import { createRandomUuid } from '@/lib/random-uuid'
import { cn } from '@/lib/utils'
import { CompatLine } from './audio-settings-dialog'
import { formatSeconds } from './audio-candidate-list'
import { audioPlayer, useAudioPlayerFor } from './audio-player'
import { WaveformThumb } from './audio-waveform'
import {
  audioCustomFields, audioSettingsKey, defaultText, isTextField, loadAudioSettings, prepareAudioOrder,
  saveAudioSettings, selectedWorkflow, workflowValues,
  type AudioGenerationSettings, type GenerationPrefs, type GenerationRoute,
} from './audio-generation'

export { audioCustomFields } from './audio-generation'

/** Inline under the prompt: an open textarea (lyrics); every other custom field sits in the 추가 입력 popover. */
export const isInlineAudioField = (field: Pick<WorkflowMarkedField, 'type' | 'default_collapsed'>) => field.type === 'textarea' && field.default_collapsed !== true

type TextEntry = { text: string; synced: string; seen: string }
type DraftValues = { settings: AudioGenerationSettings; prompt: TextEntry; texts: Record<string, TextEntry> }
type Draft = DraftValues & { key: string; restorePoint: DraftValues | null }

function textEntry(saved: string, text = saved): TextEntry {
  return { text, synced: saved, seen: saved }
}

function followSavedText(entry: TextEntry | undefined, saved: string) {
  if (entry?.seen === saved) return entry
  return textEntry(saved, entry && entry.text !== entry.synced ? entry.text : saved)
}

export type AudioGenerateDraft = ReturnType<typeof useAudioGenerateDraft>

/** Owned by the page, so switching panels never disconnects the assistant's generation action. */
export function useAudioGenerateDraft(group: AudioGroup | null, active: boolean, onOrdered?: (order: AudioOrder) => void) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const auth = useAuthStatusQuery().data
  const owner = resolveAccountDraftOwner(auth)
  const session = useRef<string | null>(owner)
  useEffect(() => {
    session.current = owner
    return () => { session.current = null }
  }, [owner])
  const canEdit = auth?.authenticated && (!auth.hasCredentials || hasAuthPermission(auth.permissionKeys, CONTENT_PERMISSIONS.edit))
  const groupId = group?.id ?? ''
  const key = audioSettingsKey(owner, groupId)
  const initial = (): Draft => ({
    key, prompt: textEntry(group?.prompt ?? ''), texts: {}, settings: loadAudioSettings(owner, groupId), restorePoint: null,
  })
  const [stored, setStored] = useState(initial)
  const draft = stored.key === key ? stored : initial()
  const { settings, restorePoint } = draft
  const workflows = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'workflows'], queryFn: listAudioWorkflows, enabled: active })
  const servers = useQuery({ queryKey: comfyUIServersQueryKey(true), queryFn: () => getGenerationComfyUIServers(true), enabled: active, retry: false })
  const list = useMemo(() => workflows.data ?? [], [workflows.data])
  const usable = useMemo(() => list.filter((entry) => entry.usable && entry.is_active), [list])
  const workflow = selectedWorkflow(usable, settings.workflowId)
  const workflowId = workflow?.id
  const rawFields = workflow ? audioCustomFields(workflow.fields, workflow.roles) : []
  const needsDropdowns = rawFields.some((field) => field.dropdown_list_name)
  const dropdownLists = useQuery({
    queryKey: ['image-generation-custom-dropdown-lists'],
    queryFn: () => getGenerationCustomDropdownLists(),
    enabled: active && needsDropdowns,
    staleTime: 60_000,
  })
  const dropdowns = new Map((dropdownLists.data ?? []).map((entry) => [entry.name, entry]))
  const customFields = resolveVisibleWorkflowFields(rawFields, dropdowns)
  const storedText = (field: WorkflowMarkedField) => group?.inputs?.[field.id] ?? defaultText(field)

  // Keep a local edit on a refetch, but follow external edits while the field is untouched.
  const prompt = followSavedText(draft.prompt, group?.prompt ?? '')
  let texts = draft.texts
  for (const field of customFields.filter(isTextField)) {
    const entry = followSavedText(texts[field.id], storedText(field))
    if (entry !== texts[field.id]) {
      if (texts === draft.texts) texts = { ...texts }
      texts[field.id] = entry
    }
  }
  if (stored !== draft || prompt !== draft.prompt || texts !== draft.texts) setStored({ ...draft, prompt, texts })

  // Browsing an effect must not allocate a new preference entry or replace its saved choices with a preview.
  const lastSettings = useRef({ key, settings })
  useEffect(() => {
    if (restorePoint) return
    if (groupId && owner !== 'anonymous' && lastSettings.current.key === key && lastSettings.current.settings !== settings) {
      saveAudioSettings(key, settings)
    }
    lastSettings.current = { key, settings }
  }, [groupId, owner, restorePoint, key, settings])

  const patchDraft = (change: (current: Draft) => Partial<Draft>) => {
    setStored((current) => current.key === key ? { ...current, ...change(current) } : current)
  }
  const patchSettings = (patch: Partial<GenerationPrefs & GenerationRoute>) => patchDraft((current) => ({ settings: { ...current.settings, ...patch } }))
  const prefValues = useMemo<Record<string, string>>(() => workflowId ? workflowValues(settings, workflowId) : {}, [settings, workflowId])
  const customValues: Record<string, string> = {}
  for (const field of customFields) customValues[field.id] = isTextField(field) ? texts[field.id]?.text ?? storedText(field) : prefValues[field.id] ?? defaultText(field)
  const setInputs = (ids: string[], value?: string) => {
    if (!workflowId) return
    patchDraft((current) => {
      const entries = { ...current.texts }
      const values = { ...(current.settings.values[workflowId] ?? prefValues) }
      let changed = false
      for (const field of customFields.filter((entry) => ids.includes(entry.id))) {
        if (isTextField(field)) {
          entries[field.id] = { ...entries[field.id], text: value ?? defaultText(field) }
        } else {
          changed = true
          if (value === undefined) delete values[field.id]
          else values[field.id] = value
        }
      }
      return { texts: entries, settings: changed ? { ...current.settings, values: { ...current.settings.values, [workflowId]: values } } : current.settings }
    })
  }

  const restoreOrder = (order: AudioOrder) => {
    const target = usable.find((entry) => entry.id === order.workflow_id)
    if (!target || order.group_id !== groupId || group?.is_inbox) {
      throw new Error(t({ ko: '작업과 워크플로를 확인해 줘.', en: 'Check the task and workflow.' }))
    }
    const fields = resolveVisibleWorkflowFields(audioCustomFields(target.fields, target.roles), dropdowns)
    if (Object.keys(order.inputs).some((id) => !fields.some((field) => field.id === id))) {
      throw new Error(t({ ko: '주문 이후 워크플로의 입력이 달라졌어.', en: 'The workflow inputs have changed since this order.' }))
    }
    const entries: Record<string, TextEntry> = {}
    const values: Record<string, string> = {}
    for (const field of fields) {
      const raw = order.inputs[field.id]
      if (raw != null && (field.type === 'audio') !== isLibraryAudioRef(raw)) {
        throw new Error(t({ ko: '주문 이후 입력 형식이 달라졌어.', en: 'An input type has changed since this order.' }))
      }
      const value = raw == null ? defaultText(field) : isLibraryAudioRef(raw) ? raw.audio_candidate_id : String(raw)
      if (isTextField(field)) entries[field.id] = textEntry(storedText(field), value)
      if (!isTextField(field) || field.dropdown_list_name) values[field.id] = value
    }
    patchDraft((current) => ({
      restorePoint: current.restorePoint ?? { prompt: current.prompt, texts: current.texts, settings: current.settings },
      prompt: textEntry(group?.prompt ?? '', order.text),
      texts: entries,
      settings: {
        workflowId: target.id,
        route: order.server_id !== null ? `server:${order.server_id}` : order.server_tag ? `tag:${order.server_tag}` : '',
        seconds: target.roles.seconds && order.seconds !== null ? String(order.seconds) : '',
        count: String(order.count),
        seed: target.roles.seed && order.has_seed && order.base_seed >= 0 ? String(order.base_seed) : '',
        values: { ...current.settings.values, [target.id]: values },
      },
    }))
  }

  const copyInputs = () => Object.fromEntries(customFields.filter((field) => isTextField(field) && customValues[field.id] !== defaultText(field)).map((field) => [field.id, customValues[field.id]]))
  const copySettingsTo = (groupIds: string[]) => {
    if (!groupId || owner === 'anonymous') return
    const values = Object.fromEntries(customFields.filter((field) => !isTextField(field)).map((field) => [field.id, customValues[field.id]]))
    const copy = { ...settings, workflowId: workflowId ?? settings.workflowId, seed: '', values: workflowId ? { [workflowId]: values } : {} }
    for (const id of groupIds) {
      if (!saveAudioSettings(audioSettingsKey(owner, id), copy)) {
        showSnackbar({ tone: 'error', message: t({ ko: '브라우저에 생성 설정을 저장하지 못했어.', en: 'Could not save generation settings in this browser.' }) })
        break
      }
    }
  }

  const tags = [...new Set((servers.data ?? []).flatMap((server) => server.routing_tags ?? []))]
  const routeServers = (servers.data ?? []).filter((server) => server.backend_type !== 'modal')
  const plan = prepareAudioOrder(groupId, prompt.text, settings, workflow, customFields, customValues, t)
  const audioFields = customFields.filter((field) => field.type === 'audio')
  const referenceIds = audioFields.map((field) => customValues[field.id] ?? '')
  const references = useQueries({ queries: referenceIds.map((id) => ({ queryKey: [AUDIO_QUERY_KEY, 'candidate', id], queryFn: () => getAudioCandidate(id), enabled: active && id !== '', retry: false, staleTime: 60_000 })) })
  const referenceMissing = referenceIds.map((id, index) => id !== '' && (references[index].isError || Boolean(references[index].data?.deleted_at)))
  audioFields.forEach((field, index) => {
    if (referenceMissing[index]) plan.issues[field.id] = t({ ko: '참조 음성을 찾을 수 없어.', en: 'Reference sound not found.' })
  })
  const ready = active && group !== null && !group.is_inbox && workflows.isSuccess && (!needsDropdowns || dropdownLists.isSuccess)
    && !(servers.isSuccess && servers.data.length === 0) && !referenceMissing.includes(true)

  const saving = useRef<{ key: string; promise: Promise<void> } | null>(null)
  const saveEffect = async (onSaved?: () => void) => {
    if (!group || !canEdit || group.is_inbox) return
    const next = prompt.text.trim()
    const inputs: Record<string, string | null> = {}
    for (const field of customFields.filter(isTextField)) {
      const text = customValues[field.id]
      if (text !== storedText(field)) inputs[field.id] = text === defaultText(field) ? null : text
    }
    const promptChanged = next !== group.prompt.trim()
    if (!promptChanged && !Object.keys(inputs).length) return
    const changes = { ...(promptChanged ? { prompt: next } : {}), ...(Object.keys(inputs).length ? { inputs } : {}) }
    const saveKey = JSON.stringify([key, changes])
    if (saving.current?.key === saveKey) return saving.current.promise
    const promise = updateAudioGroup(groupId, changes).then((updated) => {
      if (session.current !== owner) return
      patchDraft((current) => {
        const entries = { ...current.texts }
        for (const id of Object.keys(inputs)) {
          if (entries[id]) entries[id] = { ...entries[id], synced: customValues[id] }
        }
        return { prompt: promptChanged ? { ...current.prompt, synced: next } : current.prompt, texts: entries }
      })
      queryClient.setQueryData([AUDIO_QUERY_KEY, 'group', groupId], updated)
      if (onSaved) onSaved()
      else void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'groups'] })
    })
    saving.current = { key: saveKey, promise }
    try {
      await promise
    } finally {
      if (saving.current?.promise === promise) saving.current = null
    }
  }
  const [ordering, setOrdering] = useState(false)
  const submitting = useRef(false)
  const retry = useRef<{ signature: string; key: string } | null>(null)
  const generate = async (notify = onOrdered, onSaved?: () => void) => {
    if (!ready || !plan.input) throw new Error(plan.problem ?? t({ ko: '입력값과 워크플로 상태를 확인해 줘.', en: 'Check the inputs and workflow status.' }))
    if (submitting.current) throw new Error(t({ ko: '이미 주문을 보내고 있어.', en: 'An order is already being sent.' }))
    submitting.current = true
    setOrdering(true)
    try {
      await saveEffect(onSaved)
      if (session.current !== owner) throw new Error(t({ ko: '세션이 바뀌어 주문을 보내지 않았어.', en: 'Session changed. The order was not submitted.' }))
      const signature = JSON.stringify([key, plan.input])
      if (retry.current?.signature !== signature) retry.current = { signature, key: createRandomUuid() }
      const order = await createAudioOrder({ ...plan.input, request_key: retry.current.key })
      retry.current = null
      patchDraft((current) => current.restorePoint === restorePoint ? { restorePoint: null } : {})
      if (session.current === owner) notify?.(order)
    } finally {
      submitting.current = false
      setOrdering(false)
    }
  }
  return {
    groupId, owner, text: prompt.text, prefs: settings, route: settings.route, workflows, servers, list, usable, workflow, customFields, customValues,
    tags, routeServers, plan, ready, audioFields, referenceIds, references, referenceMissing, ordering,
    retryDropdowns: needsDropdowns && dropdownLists.isError ? dropdownLists.refetch : null,
    setText: (text: string) => patchDraft((current) => ({ prompt: { ...current.prompt, text } })),
    setPrefs: patchSettings,
    setGlobal: patchSettings,
    setCustomValue: (fieldId: string, value: string) => setInputs([fieldId], value),
    resetCustomValues: (fieldIds: string[]) => setInputs(fieldIds),
    restoreOrder, copySettingsTo, copyInputs, generate,
    restoring: restorePoint !== null,
    cancelRestore: () => { if (restorePoint) patchDraft(() => ({ ...restorePoint, restorePoint: null })) },
    save: async (onSaved: () => void, explicit = false) => {
      if (ordering || (restorePoint && !explicit)) return
      await saveEffect(onSaved)
      if (explicit) patchDraft(() => ({ restorePoint: null }))
    },
  }
}

type Readiness =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'no-permission' }
  | { kind: 'no-workflow' }
  | { kind: 'no-server' }
  | { kind: 'unusable'; workflowId: number; reason: string }
  | { kind: 'servers'; blocked: boolean }
  | { kind: 'ready' }

/**
 * Inline generation for one effect: its representative prompt (saved back to the effect on generate), the workflow's
 * own inputs (open textareas inline under the prompt, the rest behind 추가 입력), length and seed when the workflow has
 * those roles, count, and a status chip that says which workflow and servers will run it. When something blocks
 * generation the chip turns red or amber and the fix sits next to it; the generate button stays in place, disabled.
 */
export function AudioGenerateBar({ group, draft, autoFocus = false, canGenerate, canAddWorkflow, onOrdered, onPromptSaved, onOpenSettings }: {
  group: AudioGroup
  /** useAudioGenerateDraft for this group. */
  draft: AudioGenerateDraft
  /** Focus the prompt (a just-created effect). */
  autoFocus?: boolean
  canGenerate: boolean
  /** The edit right: may register the default Stable Audio 3 workflow. */
  canAddWorkflow: boolean
  onOrdered: (order: AudioOrder) => void
  /** The effect's prompt or inputs were saved. */
  onPromptSaved: () => void
  /** Open 오디오 설정 › 워크플로 on this workflow. */
  onOpenSettings: (workflowId: number | null) => void
}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const { text, setText, prefs, setPrefs: set, workflows, servers, usable, workflow, customFields, customValues, setCustomValue, resetCustomValues, tags, routeServers, route, setGlobal, audioFields, referenceIds, references, referenceMissing } = draft
  const { secondsField, secondsText, secondsMin, secondsMax, hasSeed, secondsInvalid, seedInvalid, count, issues, scoped, okServers, blocked } = draft.plan
  const [task, setBusy] = useState<'fix' | 'check' | null>(null)
  const busy = draft.ordering ? 'order' : task
  const [chipOpen, setChipOpen] = useState(false)
  const fail = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
  const compat = workflow?.compat ?? null
  const active = workflows.data?.filter((entry) => entry.is_active) ?? []
  const readiness: Readiness = !canGenerate ? { kind: 'no-permission' }
    : workflows.isPending ? { kind: 'loading' }
    : workflows.isError ? { kind: 'error' }
    : active.length === 0 ? { kind: 'no-workflow' }
    : !workflow ? { kind: 'unusable', workflowId: active[0].id, reason: active[0].unusable_reason ?? '' }
    : servers.isSuccess && servers.data.length === 0 ? { kind: 'no-server' }
    : scoped.length > 0 && okServers === 0 ? { kind: 'servers', blocked }
    : { kind: 'ready' }

  const inlineFields = customFields.filter(isInlineAudioField)
  const popoverFields = customFields.filter((field) => !isInlineAudioField(field) && field.type !== 'audio')
  const popoverInvalid = popoverFields.some((field) => issues[field.id])
  const runnable = canGenerate && draft.ready && group.id === draft.groupId && !!draft.plan.input && !busy

  const refreshWorkflows = () => queryClient.fetchQuery({ queryKey: [AUDIO_QUERY_KEY, 'workflows'], queryFn: listAudioWorkflows, staleTime: 0 })
  const runFix = async (work: () => Promise<void>) => {
    setBusy('fix')
    try {
      await work()
    } catch (error) {
      fail(error)
    } finally {
      setBusy(null)
    }
  }
  const addDefault = () => runFix(async () => {
    const created = await addDefaultAudioWorkflow() as { id?: number } | null
    await refreshWorkflows()
    if (typeof created?.id === 'number') setGlobal({ workflowId: created.id })
  })
  const recheck = async () => {
    if (!workflow) return
    setBusy('check')
    try {
      await checkAudioWorkflow(workflow.id)
      await refreshWorkflows()
    } catch (error) {
      fail(error)
    } finally {
      setBusy(null)
    }
  }

  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (runnable) void draft.generate(onOrdered, onPromptSaved).catch(fail)
  }
  const submitOnShortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  const save = () => void draft.save(onPromptSaved).catch(fail)

  const workflowDetail = workflow ? [
    workflow.name,
    secondsMax !== null ? t({ ko: '최대 {max}초', en: 'max {max} s' }, { max: secondsMax }) : null,
    scoped.length > 0 ? t({ ko: '서버 {ok}/{total} 사용 가능', en: '{ok}/{total} servers usable' }, { ok: okServers, total: scoped.length }) : null,
  ].filter(Boolean).join(' · ') : ''

  let chip: ReactNode
  let fix: ReactNode = null
  if (readiness.kind === 'no-permission') {
    chip = <StatusChip icon={<Lock className="size-3.5" />}>{t({ ko: '생성 권한 없음', en: 'No permission to generate' })}</StatusChip>
  } else if (readiness.kind === 'loading') {
    chip = <StatusChip tone="idle">…</StatusChip>
  } else if (readiness.kind === 'error') {
    chip = <StatusChip tone="bad">{t({ ko: '워크플로 목록을 못 불러왔어', en: 'Could not load workflows' })}</StatusChip>
  } else if (readiness.kind === 'no-workflow') {
    chip = <StatusChip tone="bad">{t({ ko: '오디오 워크플로 없음', en: 'No audio workflow' })}</StatusChip>
    if (canAddWorkflow) fix = <IconButton variant="secondary" size="icon-sm" disabled={busy !== null} onClick={() => void addDefault()} label={t({ ko: 'Stable Audio 3 추가', en: 'Add Stable Audio 3' })}><Plus /></IconButton>
  } else if (readiness.kind === 'no-server') {
    chip = <StatusChip tone="bad">{t({ ko: 'ComfyUI 서버 없음', en: 'No ComfyUI server' })}</StatusChip>
    fix = <IconButton variant="secondary" size="icon-sm" onClick={() => navigate('/generation?tab=comfyui')} label={t({ ko: '서버 추가', en: 'Add a server' })}><Server /></IconButton>
  } else if (readiness.kind === 'unusable') {
    const { workflowId, reason } = readiness
    chip = usable.length ? (
      <Select value="" aria-label={t({ ko: '워크플로', en: 'Workflow' })} onChange={(event) => setGlobal({ workflowId: Number(event.target.value) })}>
        <option value="" disabled>{t({ ko: '워크플로를 다시 골라 줘.', en: 'Choose an available workflow.' })}</option>
        {usable.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </Select>
    ) : (
      <Tip content={reason}>
        <span className="min-w-0"><StatusChip tone="warn">{t({ ko: '쓸 수 있는 오디오 워크플로 없음', en: 'No usable audio workflow' })}</StatusChip></span>
      </Tip>
    )
    fix = usable.length ? null : (
      <>
        {canAddWorkflow ? <IconButton variant="secondary" size="icon-sm" onClick={() => onOpenSettings(workflowId)} label={t({ ko: '오디오 설정', en: 'Audio settings' })}><SlidersHorizontal /></IconButton> : null}
        <IconButton variant="secondary" size="icon-sm" onClick={() => navigate(`/generation?tab=comfyui&workflow=${workflowId}`)} label={t({ ko: '생성 화면에서 편집', en: 'Edit in Generation' })}><ExternalLink /></IconButton>
      </>
    )
  } else {
    chip = (
      <Popover open={chipOpen} onOpenChange={setChipOpen}>
        <Tip content={t({ ko: '{detail}\n눌러서 워크플로·서버 고르기', en: '{detail}\nClick to pick the workflow and server' }, { detail: workflowDetail })} className="whitespace-pre-line">
          <PopoverTrigger asChild>
            <Button type="button" variant="ghost" size="xs" className="max-w-full min-w-0">
              <span className={cn('size-1.5 shrink-0 rounded-full', readiness.kind === 'ready' ? 'bg-success' : readiness.blocked ? 'bg-destructive' : 'bg-warning')} aria-hidden />
              <span className="min-w-0 truncate">{workflow?.name}</span>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            </Button>
          </PopoverTrigger>
        </Tip>
        <PopoverContent align="end" className="w-80 space-y-3">
          {usable.length > 1 ? (
            <Field label={t({ ko: '워크플로', en: 'Workflow' })}>
              <Select value={workflow?.id ?? ''} onChange={(event) => setGlobal({ workflowId: Number(event.target.value) })}>
                {usable.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </Select>
            </Field>
          ) : null}
          <Field label={t({ ko: '서버', en: 'Server' })}>
            <Select value={route} onChange={(event) => setGlobal({ route: event.target.value })}>
              <option value="">{t({ ko: '자동', en: 'Auto' })}</option>
              {route && !tags.some((tag) => route === `tag:${tag}`) && !routeServers.some((server) => route === `server:${server.id}`) ? <option value={route}>{route}</option> : null}
              {tags.map((tag) => <option key={`tag:${tag}`} value={`tag:${tag}`}>{t({ ko: '자동 · {tag}', en: 'Auto · {tag}' }, { tag })}</option>)}
              {routeServers.map((server) => <option key={server.id} value={`server:${server.id}`}>{server.name}</option>)}
            </Select>
          </Field>
          <CompatLine compat={compat} />
          <div className="flex items-center justify-end gap-1">
            <IconButton variant="ghost" size="icon-xs" disabled={busy !== null} onClick={() => void recheck()} label={t({ ko: '다시 검사: 서버와 워크플로 호환성을 다시 확인해', en: 'Check again: re-test servers against this workflow' })}><RefreshCw /></IconButton>
            <IconButton variant="ghost" size="icon-xs" onClick={() => { setChipOpen(false); onOpenSettings(workflow?.id ?? null) }} label={t({ ko: '오디오 설정', en: 'Audio settings' })}><SlidersHorizontal /></IconButton>
          </div>
        </PopoverContent>
      </Popover>
    )
  }

  const seedText = prefs.seed.trim()
  const lengthTip = secondsMax !== null
    ? t({ ko: '길이(초): 만들 오디오 길이, 최대 {max}초', en: 'Length (s): clip length, up to {max} s' }, { max: secondsMax })
    : t({ ko: '길이(초): 만들 오디오 길이', en: 'Length (s): clip length' })
  const promptInput = (
    <Textarea variant="inline"
      autoFocus={autoFocus}
      rows={4}
      maxLength={8000}
      aria-label={t({ ko: '대표 프롬프트', en: 'Representative prompt' })}
      placeholder={t({ ko: '대표 프롬프트', en: 'Representative prompt' })}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={save}
      onKeyDown={submitOnShortcut}
    />
  )

  // A composer: the prompt (and the workflow's open textareas) with one row of parameter chips under it; each chip opens its own small field.
  return (
    <form className="@container min-w-0 space-y-2" onSubmit={submit}>
      {draft.restoring ? (
        <div className="flex flex-wrap items-center gap-1">
          <span className="mr-auto text-xs text-muted-foreground">{t({ ko: '기록에서 불러온 초안', en: 'Draft from history' })}</span>
          <Button type="button" size="xs" variant="ghost" disabled={!!busy} onClick={draft.cancelRestore}>{t({ ko: '되돌리기', en: 'Revert' })}</Button>
          {canAddWorkflow ? <Button type="button" size="xs" variant="secondary" disabled={!!busy} onClick={() => void runFix(() => draft.save(onPromptSaved, true))}>{t({ ko: '작업에 적용', en: 'Apply to task' })}</Button> : null}
        </div>
      ) : null}
      <Panel treatment="composer" padding="sm" radius="md">
        {inlineFields.length === 0 ? promptInput : (
          <div className="space-y-2">
            <Field label={t({ ko: '대표 프롬프트', en: 'Representative prompt' })}>{promptInput}</Field>
            {inlineFields.map((field) => (
              <div key={field.id} className="border-t border-line pt-2">
                <Field label={field.required ? `${formatWorkflowFieldLabel(field)} *` : formatWorkflowFieldLabel(field)} info={field.description}>
                  <Textarea variant="inline"
                    autoGrow
                    rows={3}
                    maxLength={16000}
                    placeholder={field.placeholder}
                    aria-label={formatWorkflowFieldLabel(field)}
                    aria-invalid={Boolean(issues[field.id]) || undefined}
                    value={customValues[field.id] ?? ''}
                    onChange={(event) => setCustomValue(field.id, event.target.value)}
                    onBlur={save}
                    onKeyDown={submitOnShortcut}
                  />
                </Field>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-end gap-1.5">
          <div className="flex min-h-8 min-w-0 flex-1 flex-wrap items-center gap-x-0.5 gap-y-1">
            {secondsField ? (
              <ParamChip
                tip={lengthTip}
                ariaLabel={t({ ko: '길이 {value}초', en: 'Length {value} s' }, { value: secondsText })}
                invalid={secondsInvalid}
                value={<>{secondsText}<span className="text-muted-foreground">{t({ ko: '초', en: 's' })}</span></>}
              >
                <NumberStepperInput autoFocus mono controlSize="compact" className="w-32" min={secondsMin} max={secondsMax ?? undefined} precision={1} aria-label={t({ ko: '길이(초)', en: 'Length (s)' })} value={secondsText} aria-invalid={secondsInvalid || undefined} onValueCommit={(value) => set({ seconds: value })} />
              </ParamChip>
            ) : null}
            <ParamChip
              tip={t({ ko: '개수: 한 번에 만들 후보 수 (1–50)', en: 'Count: candidates per run (1–50)' })}
              ariaLabel={t({ ko: '개수 {value}', en: 'Count {value}' }, { value: prefs.count })}
              value={<><span className="text-muted-foreground">×</span>{prefs.count}</>}
            >
              <NumberStepperInput autoFocus mono controlSize="compact" className="w-32" min={1} max={50} precision={0} aria-label={t({ ko: '개수', en: 'Count' })} value={prefs.count} onValueCommit={(value) => set({ count: value })} />
            </ParamChip>
            {hasSeed ? (
              <ParamChip
                tip={t({ ko: 'seed: 비워두면 매번 랜덤', en: 'Seed: leave empty for a random one each time' })}
                ariaLabel={seedText ? `seed ${seedText}` : t({ ko: 'seed 랜덤', en: 'seed: random' })}
                invalid={seedInvalid}
                value={<><Dices className="size-3.5 text-muted-foreground" />{seedText ? <span className="max-w-20 truncate">{seedText}</span> : null}</>}
              >
                <Input autoFocus mono controlSize="compact" className="w-36" inputMode="numeric" aria-label="seed" placeholder={t({ ko: 'seed 랜덤', en: 'seed: random' })} value={prefs.seed} onChange={(event) => set({ seed: event.target.value })} />
              </ParamChip>
            ) : null}
            {audioFields.map((field, index) => (
              <ReferenceAudioChip
                key={field.id}
                field={field}
                candidateId={referenceIds[index]}
                candidate={references[index].data ?? null}
                missing={referenceMissing[index]}
                invalid={Boolean(issues[field.id])}
                onChange={(candidateId) => setCustomValue(field.id, candidateId)}
              />
            ))}
            {popoverFields.length > 0 && workflow ? (
              <Popover onOpenChange={(open) => { if (!open) save() }}>
                <Tip content={t({ ko: '추가 입력', en: 'More inputs' })}>
                  <PopoverTrigger asChild>
                    <Button type="button" variant={popoverInvalid ? 'destructive-ghost' : 'ghost'} size="xs" aria-invalid={popoverInvalid || undefined} className="shrink-0">
                      <ListPlus className="text-muted-foreground" aria-hidden />
                      <span className="hidden @sm:inline">{t({ ko: '추가 입력', en: 'More inputs' })}</span>
                      <CountBadge count={popoverFields.length} size="xs" tone={popoverInvalid ? 'destructive' : 'primary'} />
                    </Button>
                  </PopoverTrigger>
                </Tip>
                {/* Focus the panel, not its first key: an auto-focused icon key would pop its tooltip on every open. */}
                <PopoverContent align="start" padding="md" className="max-h-(--radix-popover-content-available-height) w-80 space-y-2 overflow-y-auto overscroll-contain" onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus() }}>
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 flex-1 truncate text-sm font-semibold">{t({ ko: '추가 입력', en: 'More inputs' })}</span>
                    <IconButton type="button" variant="ghost" size="icon-xs" label={t({ ko: '초기화', en: 'Reset' })} onClick={() => resetCustomValues(popoverFields.map((field) => field.id))}>
                      <RotateCcw />
                    </IconButton>
                  </div>
                  <WorkflowFieldGroupList
                    fields={popoverFields}
                    values={customValues}
                    fieldIssues={issues}
                    onChange={(fieldId, value) => setCustomValue(fieldId, typeof value === 'string' ? value : Array.isArray(value) ? value.join('') : '')}
                    onImageChange={() => undefined}
                  />
                </PopoverContent>
              </Popover>
            ) : null}
            <div className="flex w-full min-w-0 items-center gap-1 @md:w-auto">
              {chip}
              {fix}
            </div>
          </div>
          <IconButton type="submit" size="icon-sm" className="shrink-0" label={t({ ko: '{count}개 생성', en: 'Generate {count}' }, { count: Number.isInteger(count) && count > 0 ? count : 0 })} disabled={!runnable}>
            {draft.ordering ? <LoaderCircle className="motion-safe:animate-spin" /> : <Wand />}
          </IconButton>
        </div>
      </Panel>
      {draft.retryDropdowns ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-destructive">{t({ ko: '선택지를 불러오지 못했어.', en: 'Could not load workflow choices.' })}</span>
          <Button type="button" size="xs" variant="secondary" onClick={() => void draft.retryDropdowns?.()}>{t({ ko: '다시 시도', en: 'Retry' })}</Button>
        </div>
      ) : null}
    </form>
  )
}

/** One parameter in the composer row: its value as a small chip that opens the field to change it. */
function ParamChip({ tip, ariaLabel, invalid = false, value, children }: { tip: string; ariaLabel: string; invalid?: boolean; value: ReactNode; children: ReactNode }) {
  return (
    <Popover>
      <Tip content={tip}>
        <PopoverTrigger asChild>
          <Button type="button" variant={invalid ? 'destructive-ghost' : 'ghost'} size="xs" aria-label={ariaLabel} aria-invalid={invalid || undefined} className="shrink-0 tabular-nums">
            <span className="inline-flex items-center gap-0.5 font-mono">{value}</span>
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent align="start" padding="sm" className="w-auto">
        {children}
      </PopoverContent>
    </Popover>
  )
}

/**
 * A reference sound input (an audio field) as a parameter chip: the picked take's name, or the field's label while
 * empty. Its popover previews the take and picks another from the audio library or from an uploaded file (stored in
 * the "워크플로 입력" audio project).
 */
function ReferenceAudioChip({ field, candidateId, candidate, missing, invalid, onChange }: {
  field: WorkflowMarkedField
  /** '' = none picked. */
  candidateId: string
  candidate: AudioCandidate | null
  missing: boolean
  invalid: boolean
  onChange: (candidateId: string) => void
}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const { canBrowseLibrary } = useAttachAccess()
  const player = useAudioPlayerFor(candidateId)
  const [open, setOpen] = useState(false)
  const [picking, setPicking] = useState(false)
  const [uploading, setUploading] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const label = formatWorkflowFieldLabel(field)
  const pick = (id: string) => {
    onChange(id)
    setPicking(false)
  }
  // An uploaded file or a stored one both land in the "워크플로 입력" audio project as a new take.
  const store = async (load: () => Promise<unknown>) => {
    setUploading(true)
    try {
      const ref = await load()
      if (!isLibraryAudioRef(ref)) throw new Error(t({ ko: '오디오 파일이 아니야.', en: 'Not an audio file.' }))
      pick(ref.audio_candidate_id)
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '파일을 올리지 못했어.', en: 'Could not upload the file.' })), tone: 'error' })
    } finally {
      setUploading(false)
    }
  }
  const upload = (file?: File) => file ? store(() => uploadWorkflowInputMedia(file, 'audio')) : undefined
  const progress = player.key === candidateId && player.duration > 0 ? player.currentTime / player.duration : undefined
  const name = missing ? t({ ko: '없는 음성', en: 'Missing sound' }) : candidate?.name ?? (candidateId ? '…' : '')

  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Tip content={invalid && candidateId === '' ? t({ ko: '{label}: 필수 입력이야', en: '{label}: required' }, { label }) : label}>
          <PopoverTrigger asChild>
            <Button type="button" variant={invalid ? 'destructive-ghost' : 'ghost'} size="xs" aria-label={candidateId ? `${label}: ${name}` : label} aria-invalid={invalid || undefined} className="min-w-0 shrink">
              {uploading ? <LoaderCircle className="animate-spin" aria-hidden /> : <AudioLines className={invalid ? undefined : 'text-muted-foreground'} aria-hidden />}
              <span className="max-w-24 truncate sm:max-w-36">{candidateId ? name : label}</span>
            </Button>
          </PopoverTrigger>
        </Tip>
        <PopoverContent align="start" padding="md" className="w-72 space-y-3" onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus() }}>
          <div className="flex min-h-6 items-center gap-2">
            <span className="min-w-0 truncate text-sm font-semibold">{label}</span>
            {field.description ? <FieldInfo>{field.description}</FieldInfo> : null}
            {field.required && !candidateId ? (
              <Badge variant="destructive" size="sm" casing="sentence">{t({ ko: '필수', en: 'Required' })}</Badge>
            ) : null}
            {candidateId ? (
              <IconButton type="button" variant="ghost" size="icon-xs" className="ml-auto" label={t({ ko: '빼기', en: 'Remove' })} onClick={() => onChange('')}>
                <X />
              </IconButton>
            ) : null}
          </div>
          {missing ? (
            <p className="text-xs text-destructive">{t({ ko: '음성을 찾을 수 없어.', en: 'Sound not found.' })}</p>
          ) : candidateId ? (
            <div className="space-y-1 rounded-md bg-surface-low/60 px-2.5 py-2">
              <div className="flex items-baseline gap-2 text-sm">
                <span className="min-w-0 flex-1 truncate">{candidate?.name ?? '…'}</span>
                <span className="shrink-0 font-mono text-2xs text-muted-foreground">{formatSeconds(candidate?.file.duration)}</span>
              </div>
              <div className="flex items-center gap-1">
                <IconButton variant="ghost" size="icon-sm" disabled={!candidate} label={player.playing ? t({ ko: '일시정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onClick={() => audioPlayer.toggle(candidateId)}>
                  {player.playing ? <Pause /> : <Play />}
                </IconButton>
                {candidate ? (
                  <WaveformThumb candidateId={candidateId} fileHash={candidate.file_hash} progress={progress} duration={player.duration > 0 ? player.duration : candidate.file.duration ?? 0} onToggle={() => audioPlayer.toggle(candidateId)} onSeek={(seconds) => audioPlayer.seekOrPlay(candidateId, seconds)} className="h-8 min-w-0 flex-1" />
                ) : <span className="h-8 min-w-0 flex-1 animate-pulse rounded-sm bg-surface-low" />}
              </div>
            </div>
          ) : null}
          <div className={cn('grid gap-1.5', canBrowseLibrary && 'grid-cols-2')}>
            {canBrowseLibrary ? (
              <Button type="button" variant="secondary" size="sm" onClick={() => { setOpen(false); setPicking(true) }}>
                {t({ ko: '라이브러리', en: 'Library' })}
              </Button>
            ) : null}
            <Button type="button" variant="secondary" size="sm" disabled={uploading} aria-busy={uploading || undefined} onClick={() => fileInput.current?.click()}>
              {uploading ? <LoaderCircle className="animate-spin" aria-hidden /> : null}
              {t({ ko: '파일 업로드', en: 'Upload file' })}
            </Button>
          </div>
        </PopoverContent>
      </Popover>
      <input
        ref={fileInput}
        type="file"
        accept="audio/*"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0]
          event.target.value = ''
          void upload(file)
        }}
      />
      {picking ? (
        <AttachModal
          title={label}
          busy={uploading}
          upload={{ accept: 'audio/*', onPick: (files) => void upload(files[0]) }}
          files={{ accept: WORKFLOW_INPUT_AUDIO_EXTENSIONS, onPick: ([entry]) => { if (entry) void store(() => importWorkflowInputAudioFromFile(entry.id)) } }}
          extraTabs={canBrowseLibrary ? [{
            value: 'audio',
            label: t({ ko: '오디오', en: 'Audio' }),
            leading: true,
            // A take is picked by clicking it: the tab adds it to an empty selection.
            content: <AttachAudioTab selected={[]} setSelected={(action) => {
              const [item] = typeof action === 'function' ? action([]) : action
              if (item?.kind === 'audio') pick(item.id)
            }} />,
          }] : []}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </>
  )
}

function StatusChip({ tone = 'idle', icon, children }: { tone?: 'idle' | 'warn' | 'bad'; icon?: ReactNode; children: ReactNode }) {
  return (
    <Chip tone="muted" className="h-6 shrink">
      {icon ?? <span className={cn('size-1.5 shrink-0 rounded-full', tone === 'bad' ? 'bg-destructive' : tone === 'warn' ? 'bg-warning' : 'bg-muted-foreground/50')} aria-hidden />}
      <span className="truncate">{children}</span>
    </Chip>
  )
}

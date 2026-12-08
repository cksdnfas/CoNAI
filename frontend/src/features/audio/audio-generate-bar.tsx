import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { ChevronDown, Dices, ExternalLink, ListPlus, Lock, Plus, RefreshCw, RotateCcw, Server, SlidersHorizontal, Wand } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { CountBadge } from '@/components/ui/count-badge'
import { Field } from '@/components/ui/field'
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
  listAudioWorkflows,
  updateAudioGroup,
  type AudioGroup,
  type AudioOrder,
  type AudioWorkflowField,
  type AudioWorkflowRole,
} from '@/lib/api-audio'
import type { WorkflowMarkedField } from '@/lib/api-image-generation-types'
import { comfyUIServersQueryKey, getGenerationComfyUIServers, getGenerationCustomDropdownLists } from '@/lib/api-image-generation-workflows'
import { WorkflowFieldGroupList } from '@/features/image-generation/components/workflow-field-group-list'
import { formatWorkflowFieldLabel } from '@/features/image-generation/components/workflow-field-disclosure-card'
import { buildWorkflowPromptData } from '@/features/image-generation/image-generation-drafts'
import { resolveVisibleWorkflowFields } from '@/features/image-generation/workflow-field-choices'
import { getErrorMessage } from '@/lib/error-message'
import { createRandomUuid } from '@/lib/random-uuid'
import { cn } from '@/lib/utils'
import { CompatLine } from './audio-settings-dialog'

const GLOBAL_PREFS_KEY = 'conai:audio:generate'
const GENERATION_PREFS_KEY = 'conai:audio:generate:parameters'
const legacyGroupPrefsKey = (groupId: string) => `conai:audio:generate:${groupId}`
/** Number and select custom inputs, per workflow, so one model's steps / BPM never leak into another. */
const workflowPrefsKey = (workflowId: number) => `conai:audio:generate:wf:${workflowId}`
const SCALAR_FIELD_TYPES: ReadonlySet<string> = new Set(['text', 'textarea', 'number', 'select'])

interface GenerationPrefs { seconds: string; count: string; seed: string }
interface GlobalPrefs { workflowId: number | null; route: string }

function readPrefs<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key)
    return raw ? { ...fallback, ...(JSON.parse(raw) as Partial<T>) } : fallback
  } catch {
    return fallback
  }
}

function writePrefs(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Storage blocked: the values still hold for this visit.
  }
}

// seconds '' = the workflow's seconds field default.
const DEFAULT_PREFS: GenerationPrefs = { seconds: '', count: '4', seed: '' }

const isTextField = (field: Pick<WorkflowMarkedField, 'type'>) => field.type === 'text' || field.type === 'textarea'
const defaultText = (field: Pick<WorkflowMarkedField, 'default_value'>) =>
  field.default_value === undefined || field.default_value === null || typeof field.default_value === 'object' ? '' : String(field.default_value)

/** A workflow's visible scalar fields that hold no role (lyrics, bpm, ...), as generation-form fields. */
export function audioCustomFields(fields: AudioWorkflowField[], roles: Record<AudioWorkflowRole, string | null>): WorkflowMarkedField[] {
  const roleIds = new Set(Object.values(roles))
  return fields
    .filter((field) => SCALAR_FIELD_TYPES.has(field.type) && !roleIds.has(field.id))
    .map(({ json_path: jsonPath, node_class_type: classType, ...field }) => ({ ...field, jsonPath, node_class_type: classType ?? undefined }))
}

/** Inline under the prompt: an open textarea (lyrics); every other custom field sits in the 추가 입력 popover. */
export const isInlineAudioField = (field: Pick<WorkflowMarkedField, 'type' | 'default_collapsed'>) => field.type === 'textarea' && field.default_collapsed !== true

/** Messages for custom inputs a run would refuse: a required one left empty, a number out of its bounds. */
function customFieldIssues(fields: WorkflowMarkedField[], values: Record<string, string>, t: ReturnType<typeof useI18n>['t']) {
  const issues: Record<string, string> = {}
  for (const field of fields) {
    const value = (values[field.id] ?? '').trim()
    if (!value) {
      if (field.required) issues[field.id] = t({ ko: '필수 입력이야.', en: 'Required.' })
      continue
    }
    if (field.type !== 'number') continue
    const number = Number(value)
    if (!Number.isFinite(number)) issues[field.id] = t({ ko: '숫자를 넣어줘.', en: 'Enter a number.' })
    else if (typeof field.min === 'number' && number < field.min) issues[field.id] = t({ ko: '{min} 이상이어야 해.', en: 'Must be at least {min}.' }, { min: field.min })
    else if (typeof field.max === 'number' && number > field.max) issues[field.id] = t({ ko: '{max} 이하여야 해.', en: 'Must be at most {max}.' }, { max: field.max })
  }
  return issues
}

type TextEntry = { text: string; synced: string; seen: string }

export type AudioGenerateDraft = ReturnType<typeof useAudioGenerateDraft>

/**
 * The composer's draft (prompt, length, count, seed, workflow and server route), held by the page so the connected chat
 * can fill it as well. The prompt follows the effect's representative prompt while it is untouched (a dialog edit shows
 * up at once) and starts over when another effect opens; the other values carry across effects. `active`: the bar is
 * shown and may generate, so the workflow and server lists are worth loading.
 */
export function useAudioGenerateDraft(group: AudioGroup | null, active: boolean) {
  const groupId = group?.id ?? null
  const groupPrompt = group?.prompt ?? ''
  // seen: the last representative prompt observed; synced: the prompt the text counts as untouched against.
  const [draft, setDraft] = useState({ groupId, text: groupPrompt, synced: groupPrompt, seen: groupPrompt })
  if (draft.groupId !== groupId) setDraft({ groupId, text: groupPrompt, synced: groupPrompt, seen: groupPrompt })
  else if (draft.seen !== groupPrompt) setDraft({ groupId, text: draft.text === draft.synced ? groupPrompt : draft.text, synced: groupPrompt, seen: groupPrompt })
  // Keep the last generation settings across effects; migrate the first effect's saved values on first use.
  const [prefs, setPrefs] = useState<GenerationPrefs>(() => readPrefs(GENERATION_PREFS_KEY, group ? readPrefs(legacyGroupPrefsKey(group.id), DEFAULT_PREFS) : DEFAULT_PREFS))
  useEffect(() => { writePrefs(GENERATION_PREFS_KEY, prefs) }, [prefs])
  const workflows = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'workflows'], queryFn: listAudioWorkflows, enabled: active })
  const servers = useQuery({ queryKey: comfyUIServersQueryKey(true), queryFn: () => getGenerationComfyUIServers(true), enabled: active, retry: false })
  const [global, setGlobal] = useState<GlobalPrefs>(() => readPrefs(GLOBAL_PREFS_KEY, { workflowId: null, route: '' }))
  useEffect(() => { writePrefs(GLOBAL_PREFS_KEY, global) }, [global])
  const list = useMemo(() => workflows.data ?? [], [workflows.data])
  // Every active audio workflow the tab can fill runs without a separate link step.
  const usable = useMemo(() => list.filter((entry) => entry.usable && entry.is_active), [list])
  const workflow = usable.find((entry) => entry.id === global.workflowId) ?? usable.find((entry) => entry.is_default) ?? usable[0] ?? null
  const workflowId = workflow?.id ?? null

  // Custom inputs: dropdown-list selects resolve like the generation tab.
  const rawFields = workflow ? audioCustomFields(workflow.fields, workflow.roles) : []
  const dropdownLists = useQuery({
    queryKey: ['image-generation-custom-dropdown-lists'],
    queryFn: () => getGenerationCustomDropdownLists(),
    enabled: active && rawFields.some((field) => field.dropdown_list_name),
    staleTime: 60_000,
  })
  const customFields = resolveVisibleWorkflowFields(rawFields, new Map((dropdownLists.data ?? []).map((entry) => [entry.name, entry])))

  // Text inputs live on the effect (group.inputs), like the prompt: untouched ones follow outside edits at once.
  const storedText = (field: WorkflowMarkedField) => group?.inputs?.[field.id] ?? defaultText(field)
  const [texts, setTexts] = useState<{ groupId: string | null; entries: Record<string, TextEntry> }>({ groupId, entries: {} })
  const nextEntries = texts.groupId === groupId ? { ...texts.entries } : {}
  let textsChanged = texts.groupId !== groupId
  for (const field of customFields.filter(isTextField)) {
    const value = storedText(field)
    const entry = nextEntries[field.id]
    if (entry && entry.seen === value) continue
    nextEntries[field.id] = { text: entry && entry.text !== entry.synced ? entry.text : value, synced: value, seen: value }
    textsChanged = true
  }
  if (textsChanged) setTexts({ groupId, entries: nextEntries })
  const textEntries = textsChanged ? nextEntries : texts.entries

  // Number and select inputs: remembered per workflow in this browser.
  const [workflowPrefs, setWorkflowPrefs] = useState<{ workflowId: number | null; values: Record<string, string> }>({ workflowId: null, values: {} })
  if (workflowPrefs.workflowId !== workflowId) setWorkflowPrefs({ workflowId, values: workflowId === null ? {} : readPrefs<Record<string, string>>(workflowPrefsKey(workflowId), {}) })
  const prefValues = workflowPrefs.workflowId === workflowId ? workflowPrefs.values : workflowId === null ? {} : readPrefs<Record<string, string>>(workflowPrefsKey(workflowId), {})
  const updateWorkflowPrefs = (change: (values: Record<string, string>) => Record<string, string>) => setWorkflowPrefs((current) => {
    if (current.workflowId === null) return current
    const values = change(current.values)
    writePrefs(workflowPrefsKey(current.workflowId), values)
    return { ...current, values }
  })

  const customValues: Record<string, string> = {}
  for (const field of customFields) customValues[field.id] = isTextField(field) ? textEntries[field.id]?.text ?? storedText(field) : prefValues[field.id] ?? defaultText(field)
  const tags = [...new Set((servers.data ?? []).flatMap((server) => server.routing_tags ?? []))]
  const routeServers = (servers.data ?? []).filter((server) => server.backend_type !== 'modal')
  // The shown bar's generate (it alone knows the workflow, servers and readiness); the chat's audio.generate runs it.
  const runner = useRef<(() => Promise<void>) | null>(null)
  return {
    text: draft.text,
    setText: (text: string) => setDraft((current) => ({ ...current, text })),
    /** The text was saved as the representative prompt. */
    markSaved: (prompt: string) => setDraft((current) => ({ ...current, synced: prompt })),
    prefs,
    setPrefs: (patch: Partial<GenerationPrefs>) => setPrefs((current) => ({ ...current, ...patch })),
    workflows,
    servers,
    list,
    /** Active audio workflows the tab can run. */
    usable,
    /** The workflow a run uses: the picked one (when usable), else the default, else the first usable one. */
    workflow,
    /** The workflow's custom inputs (no role), resolved like the generation form, and their current values. */
    customFields,
    customValues,
    setCustomValue: (fieldId: string, value: string) => {
      const field = customFields.find((entry) => entry.id === fieldId)
      if (!field) return
      if (isTextField(field)) setTexts((current) => ({ ...current, entries: { ...current.entries, [fieldId]: { ...(current.entries[fieldId] ?? { synced: storedText(field), seen: storedText(field) }), text: value } } }))
      else updateWorkflowPrefs((values) => ({ ...values, [fieldId]: value }))
    },
    /** Back to the workflow defaults (text ones are saved to the effect with the next save). */
    resetCustomValues: (fieldIds: string[]) => {
      const targets = customFields.filter((field) => fieldIds.includes(field.id))
      setTexts((current) => {
        const entries = { ...current.entries }
        for (const field of targets.filter(isTextField)) if (entries[field.id]) entries[field.id] = { ...entries[field.id], text: defaultText(field) }
        return { ...current, entries }
      })
      updateWorkflowPrefs((current) => {
        const values = { ...current }
        for (const field of targets) if (!isTextField(field)) delete values[field.id]
        return values
      })
    },
    /** Text inputs that differ from the effect's saved ones; null = back to the workflow default. */
    textInputsPatch: () => {
      const patch: Record<string, string | null> = {}
      for (const field of customFields.filter(isTextField)) {
        const text = customValues[field.id]
        if (text !== storedText(field)) patch[field.id] = text === defaultText(field) ? null : text
      }
      return patch
    },
    /** The patch was saved: those values now count as untouched (later typing stays a local edit). */
    markInputsSaved: (patch: Record<string, string | null>) => setTexts((current) => {
      const entries = { ...current.entries }
      for (const [fieldId, value] of Object.entries(patch)) {
        const field = customFields.find((entry) => entry.id === fieldId)
        if (entries[fieldId] && field) entries[fieldId] = { ...entries[fieldId], synced: value ?? defaultText(field) }
      }
      return { ...current, entries }
    }),
    tags,
    routeServers,
    /** '' = automatic, `tag:<tag>` = automatic among servers with that tag, `server:<id>` = that server. */
    route: global.route,
    setGlobal: (patch: Partial<GlobalPrefs>) => setGlobal((current) => ({ ...current, ...patch })),
    bindRunner: (run: (() => Promise<void>) | null) => { runner.current = run },
    /** Generate with the current draft, as the bar's button does; rejects when the bar is not shown or cannot run. */
    generate: () => runner.current ? runner.current() : Promise.reject(new Error('생성 바가 열려 있지 않아.')),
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
  const { text, setText, markSaved, prefs, setPrefs: set, workflows, servers, usable, workflow, customFields, customValues, setCustomValue, resetCustomValues, textInputsPatch, markInputsSaved, tags, routeServers, route, setGlobal } = draft
  const [busy, setBusy] = useState<'order' | 'fix' | 'check' | null>(null)
  const [chipOpen, setChipOpen] = useState(false)
  const fail = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })

  const compat = workflow?.compat ?? null
  const routeServerId = route.startsWith('server:') ? Number(route.slice(7)) : null
  const scoped = compat ? (routeServerId !== null ? compat.servers.filter((entry) => entry.server_id === routeServerId) : compat.servers) : []
  const okServers = scoped.filter((entry) => entry.status === 'ok').length

  // Length and seed exist only when the workflow has those roles.
  const secondsField = workflow?.roles.seconds ? workflow.fields.find((field) => field.id === workflow.roles.seconds) ?? null : null
  const hasSeed = Boolean(workflow?.roles.seed)
  const secondsText = prefs.seconds.trim() || (typeof secondsField?.default_value === 'number' ? String(secondsField.default_value) : '3')
  const secondsMin = Math.max(0.1, secondsField?.min ?? 0.1)
  const secondsMaxes = [secondsField?.max, compat?.seconds_max].filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  const secondsMax = secondsField && secondsMaxes.length > 0 ? Math.min(...secondsMaxes) : null

  const active = workflows.data?.filter((entry) => entry.is_active) ?? []
  const readiness: Readiness = !canGenerate ? { kind: 'no-permission' }
    : workflows.isPending ? { kind: 'loading' }
    : workflows.isError ? { kind: 'error' }
    : active.length === 0 ? { kind: 'no-workflow' }
    : !workflow ? { kind: 'unusable', workflowId: active[0].id, reason: active[0].unusable_reason ?? '' }
    : servers.isSuccess && servers.data.length === 0 ? { kind: 'no-server' }
    // The server refuses an order only when every server it may use is incompatible; unreachable ones only warn.
    : scoped.length > 0 && okServers === 0 ? { kind: 'servers', blocked: scoped.every((entry) => entry.status === 'incompatible') }
    : { kind: 'ready' }

  const seconds = Number(secondsText)
  const count = Number(prefs.count)
  const secondsInvalid = secondsField !== null && !(seconds >= secondsMin && (secondsMax === null || seconds <= secondsMax))
  const seedInvalid = hasSeed && prefs.seed.trim() !== '' && !/^\d+$/.test(prefs.seed.trim())
  const issues = customFieldIssues(customFields, customValues, t)
  const inlineFields = customFields.filter(isInlineAudioField)
  const popoverFields = customFields.filter((field) => !isInlineAudioField(field))
  const popoverInvalid = popoverFields.some((field) => issues[field.id])
  const valid = text.trim().length > 0 && !secondsInvalid && !seedInvalid && Number.isInteger(count) && count >= 1 && count <= 50 && Object.keys(issues).length === 0
  const runnable = workflow !== null && (readiness.kind === 'ready' || (readiness.kind === 'servers' && !readiness.blocked))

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

  const order = async () => {
    if (!runnable || !valid || !workflow) throw new Error(t({ ko: '생성할 수 없어. 입력값과 워크플로 상태를 확인해.', en: 'Cannot generate now. Check the inputs and workflow status.' }))
    if (busy) throw new Error(t({ ko: '생성 바가 다른 작업 중이야.', en: 'The generate bar is busy.' }))
    setBusy('order')
    try {
      const prompt = text.trim()
      const inputsPatch = textInputsPatch()
      const promptChanged = prompt !== group.prompt.trim()
      if (promptChanged || Object.keys(inputsPatch).length > 0) {
        await updateAudioGroup(group.id, { ...(promptChanged ? { prompt } : {}), ...(Object.keys(inputsPatch).length > 0 ? { inputs: inputsPatch } : {}) })
        if (promptChanged) markSaved(prompt)
        markInputsSaved(inputsPatch)
        onPromptSaved()
      }
      const inputs = buildWorkflowPromptData(customFields, customValues)
      onOrdered(await createAudioOrder({
        group_id: group.id,
        workflow_id: workflow.id,
        text: prompt,
        ...(secondsField ? { seconds } : {}),
        count,
        ...(hasSeed ? { seed: prefs.seed.trim() === '' ? null : Number(prefs.seed.trim()) } : {}),
        ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
        request_key: createRandomUuid(),
        server_id: routeServerId,
        server_tag: route.startsWith('tag:') ? route.slice(4) : null,
      }))
    } finally {
      setBusy(null)
    }
  }
  useEffect(() => {
    draft.bindRunner(order)
    return () => draft.bindRunner(null)
  })
  const submit = (event?: FormEvent) => {
    event?.preventDefault()
    if (!runnable || !valid || !workflow || busy) return
    order().catch(fail)
  }
  const submitOnShortcut = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing) {
      event.preventDefault()
      void submit()
    }
  }

  const savePrompt = async () => {
    const prompt = text.trim()
    if (!prompt || prompt === group.prompt.trim() || busy === 'order') return
    try {
      await updateAudioGroup(group.id, { prompt })
      markSaved(prompt)
      onPromptSaved()
    } catch (error) {
      fail(error)
    }
  }
  const saveInputs = async () => {
    const patch = textInputsPatch()
    if (Object.keys(patch).length === 0 || busy === 'order') return
    try {
      await updateAudioGroup(group.id, { inputs: patch })
      markInputsSaved(patch)
      onPromptSaved()
    } catch (error) {
      fail(error)
    }
  }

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
    chip = (
      <Tip content={reason}>
        <span className="min-w-0"><StatusChip tone="warn">{t({ ko: '쓸 수 있는 오디오 워크플로 없음', en: 'No usable audio workflow' })}</StatusChip></span>
      </Tip>
    )
    fix = (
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
      rows={2}
      maxLength={8000}
      aria-label={t({ ko: '대표 프롬프트', en: 'Representative prompt' })}
      placeholder={t({ ko: '대표 프롬프트', en: 'Representative prompt' })}
      value={text}
      onChange={(event) => setText(event.target.value)}
      onBlur={() => void savePrompt()}
      onKeyDown={submitOnShortcut}
    />
  )

  // A composer: the prompt (and the workflow's open textareas) with one row of parameter chips under it; each chip opens its own small field.
  return (
    <form className="border-b border-line pb-4" onSubmit={(event) => void submit(event)}>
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
                    onBlur={() => void saveInputs()}
                    onKeyDown={submitOnShortcut}
                  />
                </Field>
              </div>
            ))}
          </div>
        )}
        <div className="flex items-center gap-0.5">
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
          {popoverFields.length > 0 && workflow ? (
            <Popover onOpenChange={(open) => { if (!open) void saveInputs() }}>
              <Tip content={t({ ko: '추가 입력: 이 워크플로의 다른 입력값', en: 'More inputs: this workflow\'s other inputs' })}>
                <PopoverTrigger asChild>
                  <Button type="button" variant={popoverInvalid ? 'destructive-ghost' : 'ghost'} size="xs" aria-invalid={popoverInvalid || undefined} className="shrink-0">
                    <ListPlus className="text-muted-foreground" aria-hidden />
                    <span className="hidden sm:inline">{t({ ko: '추가 입력', en: 'More inputs' })}</span>
                    <CountBadge count={popoverFields.length} size="xs" tone={popoverInvalid ? 'destructive' : 'primary'} />
                  </Button>
                </PopoverTrigger>
              </Tip>
              <PopoverContent align="start" padding="md" className="max-h-(--radix-popover-content-available-height) w-80 space-y-2 overflow-y-auto overscroll-contain">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">{t({ ko: '추가 입력', en: 'More inputs' })}</span>
                  <Button type="button" variant="ghost" size="xs" onClick={() => resetCustomValues(popoverFields.map((field) => field.id))}>
                    <RotateCcw aria-hidden />
                    {t({ ko: '초기화', en: 'Reset' })}
                  </Button>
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
          <div className="flex min-w-0 flex-1 items-center gap-1">
            {chip}
            {fix}
          </div>
          <IconButton type="submit" size="icon-sm" label={t({ ko: '{count}개 생성', en: 'Generate {count}' }, { count: Number.isInteger(count) && count > 0 ? count : 0 })} disabled={!runnable || !valid || busy !== null}>
            <Wand />
          </IconButton>
        </div>
      </Panel>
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

function StatusChip({ tone = 'idle', icon, children }: { tone?: 'idle' | 'warn' | 'bad'; icon?: ReactNode; children: ReactNode }) {
  return (
    <Chip tone="muted" className="h-6 shrink">
      {icon ?? <span className={cn('size-1.5 shrink-0 rounded-full', tone === 'bad' ? 'bg-destructive' : tone === 'warn' ? 'bg-warning' : 'bg-muted-foreground/50')} aria-hidden />}
      <span className="truncate">{children}</span>
    </Chip>
  )
}

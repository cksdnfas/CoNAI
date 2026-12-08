import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { WORKFLOW_FIELD_ROLE_TYPES } from '@conai/shared'
import { useNavigate } from 'react-router-dom'
import { Check, CircleAlert, ExternalLink, FileOutput, Keyboard, Plus, RotateCcw, Workflow } from 'lucide-react'
import { TextTabs, type TextTabItem } from '@/components/common/text-tabs'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { EditorFooter } from '@/components/ui/editor-footer'
import { IconButton } from '@/components/ui/icon-button'
import { Modal } from '@/components/ui/modal'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { Select } from '@/components/ui/select'
import { SettingRow } from '@/components/ui/setting-row'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import {
  AUDIO_QUERY_KEY,
  addDefaultAudioWorkflow,
  getAudioExportSettings,
  listAudioWorkflows,
  saveAudioExportSettings,
  saveAudioWorkflowBinding,
  type AudioExportOptions,
  type AudioWorkflowCompat,
  type AudioWorkflowRole,
} from '@/lib/api-audio'
import { getErrorMessage } from '@/lib/error-message'
import { formatWorkflowFieldLabel } from '@/features/image-generation/components/workflow-field-disclosure-card'
import { audioCustomFields, isInlineAudioField } from './audio-generate-bar'
import {
  AUDIO_SHORTCUT_ACTIONS,
  DEFAULT_AUDIO_SHORTCUTS,
  isValidShortcutKey,
  normalizeShortcutKey,
  saveAudioShortcuts,
  shortcutLabel,
  useAudioShortcuts,
  type AudioShortcutAction,
} from './audio-shortcuts'

export type AudioSettingsTab = 'workflows' | 'export' | 'shortcuts'

/** `focusWorkflowId` opens the workflow tab on that workflow (the generate bar's settings key). */
export function AudioSettingsDialog({ open, onClose, canManage, focusWorkflowId = null }: { open: boolean; onClose: () => void; canManage: boolean; focusWorkflowId?: number | null }) {
  const { t } = useI18n()
  const [tab, setTab] = useState<AudioSettingsTab>(canManage ? 'workflows' : 'shortcuts')
  useEffect(() => {
    if (open && focusWorkflowId !== null && canManage) setTab('workflows')
  }, [open, focusWorkflowId, canManage])
  const tabs: Array<TextTabItem<AudioSettingsTab>> = [
    ...(canManage ? [{ value: 'workflows' as const, label: t({ ko: '워크플로', en: 'Workflows' }), icon: Workflow }, { value: 'export' as const, label: t({ ko: '내보내기', en: 'Export' }), icon: FileOutput }] : []),
    { value: 'shortcuts', label: t({ ko: '단축키', en: 'Shortcuts' }), icon: Keyboard },
  ]
  // Each tab saves its own thing (a workflow's roles, the export settings, shortcuts as they change), so each ends in its
  // own footer; it sits at the dialog's end like every editor footer.
  return (
    <Modal open={open} title={t({ ko: '오디오 설정', en: 'Audio settings' })} onClose={onClose} size="md">
      <TextTabs value={tab} items={tabs} onChange={setTab} className="mb-4" />
      {tab === 'workflows' ? <WorkflowTab key={focusWorkflowId ?? 'all'} focusWorkflowId={focusWorkflowId} /> : tab === 'export' ? <ExportTab /> : <ShortcutTab />}
    </Modal>
  )
}

/* ------------------------------------------------------------------------------------------------ workflows */

const ROLES: AudioWorkflowRole[] = ['prompt', 'seconds', 'seed']
const ROLE_TYPES: Record<AudioWorkflowRole, readonly string[]> = { prompt: WORKFLOW_FIELD_ROLE_TYPES.positive, seconds: WORKFLOW_FIELD_ROLE_TYPES.duration, seed: WORKFLOW_FIELD_ROLE_TYPES.seed }

function WorkflowTab({ focusWorkflowId }: { focusWorkflowId: number | null }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const workflows = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'workflows'], queryFn: listAudioWorkflows })
  const [workflowId, setWorkflowId] = useState<number | null>(focusWorkflowId)
  // '' = none (seconds / seed are optional).
  const [roles, setRoles] = useState<Record<AudioWorkflowRole, string>>({ prompt: '', seconds: '', seed: '' })
  const [isDefault, setIsDefault] = useState(false)
  const [compat, setCompat] = useState<AudioWorkflowCompat | null>(null)
  const [busy, setBusy] = useState(false)

  const list = useMemo(() => workflows.data ?? [], [workflows.data])
  useEffect(() => {
    if (list.length === 0) return
    setWorkflowId((current) => (current !== null && list.some((entry) => entry.id === current) ? current : (list.find((entry) => entry.is_default) ?? list[0]).id))
  }, [list])
  const workflow = list.find((entry) => entry.id === workflowId) ?? null
  useEffect(() => {
    if (!workflow) return
    setRoles({ prompt: workflow.roles.prompt ?? '', seconds: workflow.roles.seconds ?? '', seed: workflow.roles.seed ?? '' })
    setIsDefault(workflow.is_default)
    setCompat(workflow.compat)
  }, [workflow])

  const roleLabel: Record<AudioWorkflowRole, string> = { prompt: t({ ko: '대표 프롬프트', en: 'Representative prompt' }), seconds: t({ ko: '길이(초)', en: 'Length (s)' }), seed: t({ ko: '시드', en: 'Seed' }) }
  const picked = Object.values(roles).filter(Boolean)
  const complete = Boolean(roles.prompt) && new Set(picked).size === picked.length
  const customFields = workflow ? audioCustomFields(workflow.fields, { prompt: roles.prompt || null, seconds: roles.seconds || null, seed: roles.seed || null }) : []
  const placement = (field: (typeof customFields)[number]) => isInlineAudioField(field) ? t({ ko: '인라인', en: 'inline' })
    : field.type === 'audio' ? t({ ko: '칩', en: 'chip' })
    : field.type === 'textarea' ? t({ ko: '접힘', en: 'collapsed' })
    : t({ ko: '팝오버', en: 'popover' })
  const fail = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })

  const save = async () => {
    if (!workflow || !complete) return
    setBusy(true)
    try {
      const saved = await saveAudioWorkflowBinding(workflow.id, { prompt_field_id: roles.prompt, seconds_field_id: roles.seconds || null, seed_field_id: roles.seed || null, is_default: isDefault })
      setCompat(saved.compat)
      // The roles live on the workflow's marked fields, so the generation side's copy is stale too.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'workflows'] }),
        queryClient.invalidateQueries({ queryKey: ['image-generation-workflows'] }),
      ])
      showSnackbar({ message: t({ ko: '저장했어.', en: 'Saved.' }) })
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
    }
  }
  const addDefault = async () => {
    setBusy(true)
    try {
      const created = await addDefaultAudioWorkflow() as { id?: number } | null
      await queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'workflows'] })
      if (typeof created?.id === 'number') setWorkflowId(created.id)
    } catch (error) {
      fail(error)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Select variant="settings" className="flex-1" aria-label={t({ ko: '워크플로', en: 'Workflow' })} value={workflowId ?? ''} disabled={list.length === 0} onChange={(event) => setWorkflowId(Number(event.target.value))}>
          {list.length === 0 ? <option value="">{t({ ko: '오디오 워크플로 없음', en: 'No audio workflow' })}</option> : null}
          {list.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.usable ? '' : ` · ${t({ ko: '사용 불가', en: 'unusable' })}`}</option>)}
        </Select>
        <IconButton variant="secondary" label={t({ ko: '생성 화면에서 편집', en: 'Edit in Generation' })} disabled={!workflow} onClick={() => workflow && navigate(`/generation?tab=comfyui&workflow=${workflow.id}`)}><ExternalLink /></IconButton>
        <IconButton variant="secondary" label={t({ ko: '기본 Stable Audio 3 추가', en: 'Add default Stable Audio 3' })} disabled={busy} onClick={() => void addDefault()}><Plus /></IconButton>
      </div>
      {workflow ? (
        <>
          {!workflow.usable && workflow.unusable_reason ? (
            <p className="flex items-center gap-1.5 text-sm text-destructive"><CircleAlert className="size-4 shrink-0" />{workflow.unusable_reason}</p>
          ) : null}
          <div className="border-y border-line">
            {ROLES.map((role) => {
              const auto = workflow.role_sources[role] === 'auto' && roles[role] !== '' && roles[role] === workflow.roles[role]
              return (
                <SettingRow key={role} label={roleLabel[role]}>
                  <div className="flex items-center gap-2">
                    {auto ? <Badge variant="success" size="sm">{t({ ko: '자동', en: 'Auto' })}</Badge> : null}
                    <Select variant="settings" className="w-52" aria-label={roleLabel[role]} value={roles[role]} onChange={(event) => setRoles((current) => ({ ...current, [role]: event.target.value }))}>
                      <option value="">{role === 'prompt' ? '—' : t({ ko: '없음', en: 'None' })}</option>
                      {workflow.fields.filter((field) => ROLE_TYPES[role].includes(field.type)).map((field) => <option key={field.id} value={field.id}>{field.label || field.id}{field.node_class_type ? ` · ${field.node_class_type}` : ''}</option>)}
                    </Select>
                  </div>
                </SettingRow>
              )
            })}
            {customFields.length > 0 ? (
              <SettingRow label={t({ ko: '추가 커스텀 필드', en: 'Custom fields' })}>
                <div className="flex flex-wrap justify-end gap-1">
                  {customFields.map((field) => (
                    <Chip key={field.id} tone="muted" size="sm">{`${formatWorkflowFieldLabel(field)} · ${placement(field)}`}</Chip>
                  ))}
                </div>
              </SettingRow>
            ) : null}
            <SettingsSwitchRow label={t({ ko: '기본 워크플로', en: 'Default workflow' })} checked={isDefault} onCheckedChange={setIsDefault} />
          </div>
          <CompatLine compat={compat} />
        </>
      ) : null}
    </div>
    {workflow ? <EditorFooter onSave={() => void save()} canSave={complete} saving={busy} /> : null}
    </>
  )
}

export function CompatLine({ compat }: { compat: AudioWorkflowCompat | null }) {
  const { t } = useI18n()
  if (!compat) return null
  const ok = compat.servers.filter((server) => server.status === 'ok').map((server) => server.server_name)
  const bad = compat.servers.filter((server) => server.status !== 'ok')
  return (
    <div className="space-y-1 text-sm">
      {ok.length > 0 ? (
        <p className="flex items-center gap-1.5 text-success">
          <Check className="size-4 shrink-0" />
          {t({ ko: '{servers} 호환', en: '{servers} compatible' }, { servers: ok.join(', ') })}
          {compat.seconds_max !== null ? ` · ${t({ ko: '최대 길이 {max}초', en: 'max {max} s' }, { max: compat.seconds_max })}` : ''}
        </p>
      ) : null}
      {[...bad.map((server) => `${server.server_name}: ${server.status === 'unreachable' ? t({ ko: '연결 안 됨', en: 'unreachable' }) : server.issues.join(', ')}`), ...compat.issues].map((line) => (
        <p key={line} className="flex items-center gap-1.5 text-destructive"><CircleAlert className="size-4 shrink-0" />{line}</p>
      ))}
    </div>
  )
}

/* ------------------------------------------------------------------------------------------------ export */

function ExportTab() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const settings = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'export-settings'], queryFn: getAudioExportSettings })
  const [draft, setDraft] = useState<AudioExportOptions | null>(null)
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (settings.data) setDraft(settings.data) }, [settings.data])
  if (!draft) return null
  const set = <K extends keyof AudioExportOptions>(key: K, value: AudioExportOptions[K]) => setDraft({ ...draft, [key]: value })
  const num = (key: 'quality' | 'target_lufs' | 'peak_db' | 'loudness_range' | 'sample_rate' | 'channels', label: string, step: string) => (
    <SettingRow label={label}>
      <NumberStepperInput variant="settings" className="w-36" step={step} value={draft[key]} aria-label={label} onValueCommit={(value) => set(key, Number(value))} />
    </SettingRow>
  )
  const dirty = JSON.stringify(draft) !== JSON.stringify(settings.data)

  const save = async () => {
    setBusy(true)
    try {
      const saved = await saveAudioExportSettings(draft)
      queryClient.setQueryData([AUDIO_QUERY_KEY, 'export-settings'], saved)
      showSnackbar({ message: t({ ko: '저장했어.', en: 'Saved.' }) })
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div className="border-y border-line">
        <SettingRow label={t({ ko: '형식', en: 'Format' })}>
          <Select variant="settings" className="w-36" aria-label={t({ ko: '형식', en: 'Format' })} value={draft.format} onChange={(event) => set('format', event.target.value as AudioExportOptions['format'])}>
            <option value="wav">WAV</option>
            <option value="ogg">OGG Vorbis</option>
          </Select>
        </SettingRow>
        {draft.format === 'ogg' ? num('quality', t({ ko: 'OGG 품질', en: 'OGG quality' }), '1') : null}
        {num('sample_rate', t({ ko: '샘플레이트', en: 'Sample rate' }), '1')}
        {num('channels', t({ ko: '채널', en: 'Channels' }), '1')}
        <SettingsSwitchRow label={t({ ko: '앞뒤 무음 제거', en: 'Trim leading and trailing silence' })} info={t({ ko: '파일 앞뒤의 무음만 제거해. 소리 사이의 쉼은 유지해.', en: 'Trims silence at the start and end of each file, preserving pauses between sounds.' })} checked={draft.trim_silence} onCheckedChange={(checked) => set('trim_silence', checked)} />
        <SettingsSwitchRow label={t({ ko: '음량 맞추기', en: 'Normalize loudness' })} checked={draft.normalize} onCheckedChange={(checked) => set('normalize', checked)} />
        {draft.normalize ? (
          <>
            {num('target_lufs', 'LUFS', '0.5')}
            {num('peak_db', t({ ko: '피크(dB)', en: 'Peak (dB)' }), '0.1')}
            {num('loudness_range', 'LRA', '0.5')}
          </>
        ) : null}
      </div>
      <EditorFooter onSave={() => void save()} canSave={dirty} saving={busy} />
    </>
  )
}

/* ------------------------------------------------------------------------------------------------ shortcuts */

function ShortcutTab() {
  const { t } = useI18n()
  const shortcuts = useAudioShortcuts()
  const [capturing, setCapturing] = useState<AudioShortcutAction | null>(null)
  const [error, setError] = useState<string | null>(null)
  const labels: Record<AudioShortcutAction, string> = {
    next: t({ ko: '다음 후보', en: 'Next take' }),
    previous: t({ ko: '이전 후보', en: 'Previous take' }),
    play: t({ ko: '재생 / 정지', en: 'Play / stop' }),
    select: t({ ko: '채택', en: 'Adopt' }),
    reject: t({ ko: '보류', en: 'Reject' }),
    pending: t({ ko: '미검수', en: 'Unreviewed' }),
  }

  const capture = (action: AudioShortcutAction, event: KeyboardEvent) => {
    if (event.key === 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    if (event.key === 'Escape') {
      setCapturing(null)
      return
    }
    const key = normalizeShortcutKey(event.key)
    if (!isValidShortcutKey(key)) {
      setError(t({ ko: '글자, 숫자, 방향키, Space만 쓸 수 있어.', en: 'Use a letter, digit, arrow or Space.' }))
      return
    }
    const clash = AUDIO_SHORTCUT_ACTIONS.find((other) => other !== action && shortcuts[other] === key)
    if (clash) {
      setError(t({ ko: '{key}는 이미 "{action}"에 쓰고 있어.', en: '{key} is already used for "{action}".' }, { key: shortcutLabel(key), action: labels[clash] }))
      return
    }
    setError(null)
    setCapturing(null)
    saveAudioShortcuts({ ...shortcuts, [action]: key })
  }

  return (
    <div className="space-y-3">
      <ul className="divide-y divide-line">
        {AUDIO_SHORTCUT_ACTIONS.map((action) => (
          <li key={action} className="flex items-center gap-3 py-2">
            <span className="flex-1 text-sm">{labels[action]}</span>
            <Button
              variant={capturing === action ? 'secondary' : 'ghost'}
              size="xs"
              aria-label={t({ ko: '{action} 키 바꾸기', en: 'Change key for {action}' }, { action: labels[action] })}
              onClick={() => { setError(null); setCapturing(action) }}
              onBlur={() => setCapturing((current) => (current === action ? null : current))}
              onKeyDown={(event) => { if (capturing === action) capture(action, event) }}
              data-pressed={capturing === action ? 'true' : undefined}
              className="min-w-16"
            >
              <span className="font-mono">{capturing === action ? '…' : shortcutLabel(shortcuts[action])}</span>
            </Button>
          </li>
        ))}
      </ul>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <EditorFooter>
        <IconButton size="icon-sm" variant="ghost" label={t({ ko: '기본값으로', en: 'Reset to defaults' })} onClick={() => { setError(null); saveAudioShortcuts(DEFAULT_AUDIO_SHORTCUTS) }}><RotateCcw /></IconButton>
      </EditorFooter>
    </div>
  )
}


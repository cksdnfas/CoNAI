import { isAudioOrderFieldType } from '@conai/shared'
import { buildWorkflowPromptData } from '@/features/image-generation/image-generation-drafts'
import { findWorkflowFieldChoice } from '@/features/image-generation/workflow-field-choices'
import type { useI18n } from '@/i18n'
import type { AudioOrderInput, AudioOrderInputValue, AudioWorkflowField, AudioWorkflowRole, AudioWorkflowSummary } from '@/lib/api-audio'
import type { WorkflowMarkedField } from '@/lib/api-image-generation-types'

export interface GenerationPrefs { seconds: string; count: string; seed: string }
export interface GenerationRoute { workflowId: number | null; route: string }
export interface AudioGenerationSettings extends GenerationPrefs, GenerationRoute {
  values: Record<number, Record<string, string>>
}

type Translate = ReturnType<typeof useI18n>['t']
const prefix = 'conai:audio:generate'
export const audioSettingsKey = (owner: string, groupId: string) => `${prefix}:${owner}:group:${groupId}`

function readPrefs(key: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? 'null')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

function stringValues(value: unknown): Record<string, string> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : {}
}

/** Only the old browser defaults are shared. All new preferences belong to this account and effect. */
export function loadAudioSettings(owner: string, groupId: string): AudioGenerationSettings {
  const saved = readPrefs(audioSettingsKey(owner, groupId))
  const route = saved ?? readPrefs(prefix)
  const params = saved ?? readPrefs(`${prefix}:parameters`) ?? readPrefs(`${prefix}:${groupId}`)
  const values: AudioGenerationSettings['values'] = {}
  if (saved?.values && typeof saved.values === 'object') {
    for (const [id, fields] of Object.entries(saved.values)) {
      if (Number.isSafeInteger(Number(id))) values[Number(id)] = stringValues(fields)
    }
  }
  return {
    workflowId: typeof route?.workflowId === 'number' && Number.isSafeInteger(route.workflowId) ? route.workflowId : null,
    route: typeof route?.route === 'string' ? route.route : '',
    seconds: typeof params?.seconds === 'string' ? params.seconds : '',
    count: typeof params?.count === 'string' ? params.count : '4',
    seed: typeof params?.seed === 'string' ? params.seed : '',
    values,
  }
}

export function saveAudioSettings(key: string, settings: AudioGenerationSettings) {
  try {
    window.localStorage.setItem(key, JSON.stringify(settings))
    return true
  } catch {
    return false
  }
}

export function workflowValues(settings: AudioGenerationSettings, workflowId: number) {
  return settings.values[workflowId] ?? stringValues(readPrefs(`${prefix}:wf:${workflowId}`))
}

export const isTextField = (field: Pick<WorkflowMarkedField, 'type'>) => field.type === 'text' || field.type === 'textarea'
export const defaultText = (field: Pick<WorkflowMarkedField, 'default_value'>) =>
  field.default_value === undefined || field.default_value === null || typeof field.default_value === 'object' ? '' : String(field.default_value)

export function audioCustomFields(fields: AudioWorkflowField[], roles: Record<AudioWorkflowRole, string | null>): WorkflowMarkedField[] {
  const roleIds = new Set(Object.values(roles))
  return fields
    .filter((field) => isAudioOrderFieldType(field.type) && !roleIds.has(field.id))
    .map(({ json_path: jsonPath, node_class_type: classType, ...field }) => ({ ...field, jsonPath, node_class_type: classType ?? undefined }))
}

export function selectedWorkflow(usable: AudioWorkflowSummary[], workflowId: number | null) {
  // A retired selection needs a new explicit choice, especially before a batch charge.
  if (workflowId !== null) return usable.find((entry) => entry.id === workflowId) ?? null
  return usable.find((entry) => entry.is_default) ?? usable[0] ?? null
}

function customFieldIssues(fields: WorkflowMarkedField[], values: Record<string, string>, t: Translate) {
  const issues: Record<string, string> = {}
  for (const field of fields) {
    const value = (values[field.id] ?? '').trim()
    if (!value) {
      if (field.required) issues[field.id] = t({ ko: '필수 입력이야.', en: 'Required.' })
      continue
    }
    if (field.type === 'select' && field.options?.length && !findWorkflowFieldChoice(field.options, value)) {
      issues[field.id] = t({ ko: '선택지를 다시 골라 줘.', en: 'Choose an available option.' })
    }
    if (field.type !== 'number') continue
    const number = Number(value)
    if (!Number.isFinite(number)) issues[field.id] = t({ ko: '숫자를 넣어줘.', en: 'Enter a number.' })
    else if (typeof field.min === 'number' && number < field.min) issues[field.id] = t({ ko: '{min} 이상이어야 해.', en: 'Must be at least {min}.' }, { min: field.min })
    else if (typeof field.max === 'number' && number > field.max) issues[field.id] = t({ ko: '{max} 이하여야 해.', en: 'Must be at most {max}.' }, { max: field.max })
  }
  return issues
}

/** Shared by the composer, assistant and selected effects. The server still validates current workflow and server limits. */
export function prepareAudioOrder(
  groupId: string, prompt: string, settings: AudioGenerationSettings, workflow: AudioWorkflowSummary | null,
  fields: WorkflowMarkedField[], values: Record<string, string>, t: Translate,
) {
  const compat = workflow?.compat
  const route = settings.route
  const routeServerId = route.startsWith('server:') ? Number(route.slice(7)) : null
  const serverTag = route.startsWith('tag:') ? route.slice(4).trim() : null
  const invalidRoute = route !== '' && !serverTag && (routeServerId === null || !Number.isSafeInteger(routeServerId) || routeServerId < 1)
  const scoped = compat ? (routeServerId !== null ? compat.servers.filter((s) => s.server_id === routeServerId) : compat.servers) : []
  const okServers = scoped.filter((s) => s.status === 'ok').length
  const blocked = scoped.length > 0 && scoped.every((s) => s.status === 'incompatible')
  const secondsField = workflow?.roles.seconds ? workflow.fields.find((field) => field.id === workflow.roles.seconds) ?? null : null
  const secondsText = settings.seconds.trim() || (typeof secondsField?.default_value === 'number' ? String(secondsField.default_value) : '3')
  const secondsMin = Math.max(0.1, secondsField?.min ?? 0.1)
  const limits = [secondsField?.max, compat?.seconds_max].filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
  const secondsMax = secondsField && limits.length ? Math.min(...limits) : null
  const seconds = Number(secondsText)
  const count = Number(settings.count)
  const secondsInvalid = secondsField !== null && (!Number.isFinite(seconds) || seconds < secondsMin || (secondsMax !== null && seconds > secondsMax))
  const hasSeed = Boolean(workflow?.roles.seed)
  const seed = settings.seed.trim() ? Number(settings.seed) : null
  const seedField = workflow?.fields.find((field) => field.id === workflow.roles.seed)
  const seedMax = Math.min(compat?.seed_max ?? Number.MAX_SAFE_INTEGER, seedField?.max ?? Number.MAX_SAFE_INTEGER)
  const seedInvalid = hasSeed && seed !== null && (!/^\d+$/.test(settings.seed.trim()) || !Number.isSafeInteger(seed) || seed > seedMax - (count - 1))
  const text = prompt.trim()
  const issues = customFieldIssues(fields, values, t)
  const first = fields.find((field) => issues[field.id])
  const problem = !workflow ? t({ ko: '워크플로를 골라 줘.', en: 'Select an available workflow.' })
    : !text ? t({ ko: '대표 프롬프트를 입력해 줘.', en: 'Enter a prompt.' })
    : invalidRoute ? t({ ko: '서버를 다시 골라 줘.', en: 'Choose the server again.' })
    : blocked ? t({ ko: '서버가 워크플로와 호환되지 않아.', en: 'Incompatible server.' })
    : secondsInvalid ? t({ ko: '오디오 길이를 확인해 줘.', en: 'Check the duration.' })
    : !Number.isInteger(count) || count < 1 || count > 50 ? t({ ko: '개수는 1~50 사이의 정수야.', en: 'Use a count from 1 to 50.' })
    : seedInvalid ? t({ ko: '시드와 개수를 확인해 줘.', en: 'Check the seed and count.' })
    : first ? `${first.label || first.id} · ${issues[first.id]}` : null
  const inputs = (problem ? {} : buildWorkflowPromptData(fields.filter((field) => field.type !== 'audio'), values)) as Record<string, AudioOrderInputValue>
  for (const field of fields) if (field.type === 'audio' && values[field.id]) inputs[field.id] = { audio_candidate_id: values[field.id] }
  const input: Omit<AudioOrderInput, 'request_key'> | null = !problem && workflow ? {
    group_id: groupId, workflow_id: workflow.id, text, count,
    ...(secondsField ? { seconds } : {}),
    ...(hasSeed ? { seed } : {}),
    ...(Object.keys(inputs).length ? { inputs } : {}),
    server_id: routeServerId,
    server_tag: serverTag,
  } : null
  return { input, problem, issues, secondsField, secondsText, secondsMin, secondsMax, secondsInvalid, seedInvalid, hasSeed, count, scoped, okServers, blocked }
}

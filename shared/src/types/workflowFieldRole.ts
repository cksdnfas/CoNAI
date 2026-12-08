/**
 * Workflow field roles: what a marked field means to the features that fill it (prompt, seed, duration, reference
 * media). One source for the backend save checks, the audio tab, seed rolling, chat presets, MCP and the editor.
 * A field without a role is inferred by each feature; 'custom' keeps it out of every inference and of seed rolling.
 */

export type WorkflowMarkedFieldType = 'text' | 'number' | 'select' | 'textarea' | 'image' | 'audio' | 'video' | 'node'

export type WorkflowFieldRole =
  | 'positive'
  | 'negative'
  | 'lyrics'
  | 'seed'
  | 'duration'
  | 'reference_image'
  | 'video_input'
  | 'reference_audio'
  | 'custom'

const ALL_FIELD_TYPES: readonly WorkflowMarkedFieldType[] = ['text', 'number', 'select', 'textarea', 'image', 'audio', 'video', 'node']

export const WORKFLOW_FIELD_ROLE_TYPES: Readonly<Record<WorkflowFieldRole, readonly WorkflowMarkedFieldType[]>> = {
  positive: ['text', 'textarea'],
  negative: ['text', 'textarea'],
  lyrics: ['text', 'textarea'],
  seed: ['number'],
  duration: ['number'],
  reference_image: ['image'],
  video_input: ['image', 'video'],
  reference_audio: ['audio'],
  custom: ALL_FIELD_TYPES,
}

export const WORKFLOW_FIELD_ROLES = Object.keys(WORKFLOW_FIELD_ROLE_TYPES) as readonly WorkflowFieldRole[]

/** Roles at most one field of a workflow may carry. */
export const UNIQUE_WORKFLOW_FIELD_ROLES: ReadonlySet<WorkflowFieldRole> = new Set<WorkflowFieldRole>(['positive', 'duration'])

export function isWorkflowFieldRole(value: unknown): value is WorkflowFieldRole {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(WORKFLOW_FIELD_ROLE_TYPES, value)
}

/** The roles a field of this type may carry ('custom' always). */
export function workflowFieldRolesForType(type: unknown): WorkflowFieldRole[] {
  return WORKFLOW_FIELD_ROLES.filter((role) => (WORKFLOW_FIELD_ROLE_TYPES[role] as readonly unknown[]).includes(type))
}

/** Field types an audio order can fill (custom inputs and roles); media other than audio and node fields run from the generation tab. */
export const AUDIO_ORDER_FIELD_TYPES: readonly WorkflowMarkedFieldType[] = ['text', 'textarea', 'number', 'select', 'audio']

export function isAudioOrderFieldType(type: unknown): boolean {
  return (AUDIO_ORDER_FIELD_TYPES as readonly unknown[]).includes(type)
}

const LEGACY_AUDIO_ROLES: Readonly<Record<string, WorkflowFieldRole>> = { prompt: 'positive', seconds: 'duration', seed: 'seed', custom: 'custom' }

/**
 * A marked field with the former audio-tab `audio_role` moved to `role` (prompt → positive, seconds → duration,
 * seed → seed, custom → custom; an existing `role` wins) and the old key dropped. A null role is dropped too.
 */
export function normalizeLegacyWorkflowFieldRole<T>(rawField: T): T {
  if (!rawField || typeof rawField !== 'object' || Array.isArray(rawField)) return rawField
  const { audio_role: legacy, ...field } = rawField as Record<string, unknown>
  if (field.role === null) delete field.role
  if (field.role === undefined && typeof legacy === 'string' && LEGACY_AUDIO_ROLES[legacy]) field.role = LEGACY_AUDIO_ROLES[legacy]
  return field as T
}

/** normalizeLegacyWorkflowFieldRole over a marked-field list; anything else is returned as it is (the save check reports it). */
export function normalizeLegacyWorkflowFieldRoles<T>(markedFields: T): T {
  return (Array.isArray(markedFields) ? markedFields.map(normalizeLegacyWorkflowFieldRole) : markedFields) as T
}

/** Save check of marked-field roles: known values, no feature role on hidden fields, matching types, unique roles once. */
export function validateWorkflowFieldRoles(markedFields: unknown): string | null {
  if (!Array.isArray(markedFields)) return null
  const taken = new Map<WorkflowFieldRole, string>()
  for (const candidate of markedFields) {
    if (!candidate || typeof candidate !== 'object') continue
    const field = candidate as { id?: unknown; type?: unknown; hidden?: unknown; role?: unknown }
    const role = field.role
    if (role === undefined || role === null) continue
    if (!isWorkflowFieldRole(role)) return `필드 ${String(field.id)}: role은 ${WORKFLOW_FIELD_ROLES.join(', ')} 중 하나여야 해.`
    if (role === 'custom') continue
    if (field.hidden === true) return `필드 ${String(field.id)}: 숨긴 필드에는 ${role} 역할을 줄 수 없어.`
    const types = WORKFLOW_FIELD_ROLE_TYPES[role]
    if (!(types as readonly unknown[]).includes(field.type)) return `필드 ${String(field.id)}: ${role} 역할은 ${types.join('/')} 필드만 가능해 (지금: ${String(field.type)}).`
    if (!UNIQUE_WORKFLOW_FIELD_ROLES.has(role)) continue
    const other = taken.get(role)
    if (other !== undefined) return `${role} 역할이 ${other}, ${String(field.id)} 두 필드에 있어. 하나만 골라줘.`
    taken.set(role, String(field.id))
  }
  return null
}

const COMFY_SEED_PATH = /\.inputs\.(noise_)?seed$/

/**
 * A number field CoNAI treats as a ComfyUI seed (rolled when empty or negative): role 'seed', or no role and a
 * `seed` / `noise_seed` input. Any other explicit role ('custom', 'duration', ...) is never a seed.
 */
export function isComfySeedField(field: { type?: unknown; role?: unknown; jsonPath?: unknown }): boolean {
  if (field.type !== 'number') return false
  if (field.role === 'seed') return true
  if (field.role !== undefined && field.role !== null) return false
  return typeof field.jsonPath === 'string' && COMFY_SEED_PATH.test(field.jsonPath)
}

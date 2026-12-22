import { readBlobAsDataUrl } from '@/lib/file-data-url'
import { applyMiniMaxDirectorResolutionBounds } from '@conai/shared'
import type { WorkflowMarkedField } from '@/lib/api-image-generation-types'
import { deleteWorkflowInputAsset, WORKFLOW_INPUT_ASSET_REF_KIND, type WorkflowInputAssetRef } from '@/lib/api-workflow-input-assets'
import type { NAIFormDraft, SelectedImageDraft, WorkflowFieldDraftValue, WorkflowNodeDraftValue, WorkflowTextDraftSegments } from './image-generation-shared'
import { DEFAULT_NAI_FORM, EMPTY_NAI_CHARACTER_PROMPT } from './image-generation-shared'
import {
  getMiniMaxH3DirectorAssets,
  isMiniMaxH3DirectorInputLink,
  MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS,
  MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS,
  validateMiniMaxH3DirectorNodeValue,
  type MiniMaxH3DirectorIssue,
  type MiniMaxH3DirectorValidationOptions,
} from './components/minimax-h3-director-dasiwa-utils'
import { getSnapRefSimpleAssets } from './components/snapref-simple-utils'

const NAI_FORM_DRAFT_STORAGE_KEY = 'conai:image-generation:nai-form-draft:v1'
const COMFY_WORKFLOW_DRAFT_STORAGE_KEY_PREFIX = 'conai:image-generation:comfy:workflow-draft:v1:'

type PersistedNaiFormDraft = {
  selectedCharacterIndex: number | null
  form: NAIFormDraft
}

function readLocalStorageJson<T>(key: string): T | null {
  if (typeof window === 'undefined') {
    return null
  }

  try {
    const rawValue = window.localStorage.getItem(key)
    if (!rawValue) {
      return null
    }

    return JSON.parse(rawValue) as T
  } catch {
    return null
  }
}

function writeLocalStorageJson(key: string, value: unknown) {
  if (typeof window === 'undefined') {
    return
  }

  try {
    window.localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Ignore quota/private-mode persistence failures.
  }
}

function removeLocalStorageValue(key: string) {
  if (typeof window === 'undefined') {
    return
  }

  try {
    window.localStorage.removeItem(key)
  } catch {
    // Ignore storage cleanup failures.
  }
}

function normalizePersistedNaiFormDraft(value: Partial<NAIFormDraft> | null | undefined): NAIFormDraft {
  const rawCharacters = Array.isArray(value?.characters) ? value.characters : []

  return {
    ...DEFAULT_NAI_FORM,
    ...value,
    characters: rawCharacters.map((character) => ({
      ...EMPTY_NAI_CHARACTER_PROMPT,
      ...character,
    })),
    // Vibe/reference images are too heavy for localStorage, and a row restored without its image
    // looks applied but is dropped from the request. Don't bring them back at all.
    vibes: [],
    characterReferences: [],
    sourceImage: undefined,
    maskImage: undefined,
  }
}

function buildPersistableNaiFormDraft(form: NAIFormDraft): NAIFormDraft {
  return {
    ...form,
    vibes: [],
    characterReferences: [],
    sourceImage: undefined,
    maskImage: undefined,
  }
}

/** Restore the last persisted NAI editor draft, excluding heavy image payloads. */
export function loadPersistedNaiFormDraft(owner: string): PersistedNaiFormDraft {
  const rawValue = readLocalStorageJson<Partial<PersistedNaiFormDraft>>(`${NAI_FORM_DRAFT_STORAGE_KEY}:${owner}`)
  const selectedCharacterIndex = typeof rawValue?.selectedCharacterIndex === 'number' ? rawValue.selectedCharacterIndex : null

  return {
    selectedCharacterIndex,
    form: normalizePersistedNaiFormDraft(rawValue?.form),
  }
}

/** Persist the current NAI editor draft while omitting image payloads that would bloat storage. */
export function persistNaiFormDraft(owner: string, form: NAIFormDraft, selectedCharacterIndex: number | null) {
  writeLocalStorageJson(`${NAI_FORM_DRAFT_STORAGE_KEY}:${owner}`, {
    selectedCharacterIndex,
    form: buildPersistableNaiFormDraft(form),
  } satisfies PersistedNaiFormDraft)
}

function buildComfyWorkflowDraftStorageKey(owner: string, workflowId: number) {
  return `${COMFY_WORKFLOW_DRAFT_STORAGE_KEY_PREFIX}${workflowId}:${owner}`
}

/** Check whether one stored draft value is a string-array textarea payload. */
function isWorkflowTextDraftSegments(value: unknown): value is WorkflowTextDraftSegments {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/** Keep at least one visible textarea segment even when the stored value is empty. */
function normalizeWorkflowTextDraftSegments(value: unknown): WorkflowTextDraftSegments {
  if (isWorkflowTextDraftSegments(value)) {
    return value.length > 0 ? value : ['']
  }

  if (typeof value === 'string') {
    return [value]
  }

  return ['']
}

export function isSelectedImageDraft(value: unknown): value is SelectedImageDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }

  const record = value as Record<string, unknown>
  return typeof record.fileName === 'string' && typeof record.dataUrl === 'string'
}

/** An uploaded audio/video field value (a reference into the workflow input store). */
function isWorkflowInputAssetDraftValue(value: unknown): value is WorkflowInputAssetRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.__ref === WORKFLOW_INPUT_ASSET_REF_KIND && typeof record.id === 'string' && typeof record.fileName === 'string'
}

function isWorkflowNodeDraftValue(value: unknown): value is WorkflowNodeDraftValue {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !isSelectedImageDraft(value)
}

function cloneWorkflowNodeDraftValue(value: WorkflowNodeDraftValue): WorkflowNodeDraftValue {
  return JSON.parse(JSON.stringify(value)) as WorkflowNodeDraftValue
}

/** Normalize one prompt segment before comma-joining it for API submission. */
function normalizeWorkflowPromptSegment(value: string) {
  return value
    .trim()
    .replace(/^[,\s]+/, '')
    .replace(/[,\s]+$/, '')
    .trim()
}

/** Join textarea segments into one API-safe comma-separated prompt string. */
export function joinWorkflowPromptSegments(segments: WorkflowTextDraftSegments) {
  return segments
    .map(normalizeWorkflowPromptSegment)
    .filter((segment) => segment.length > 0)
    .join(', ')
}

/** Restore one persisted draft value in the shape expected by the current field type. */
function normalizeWorkflowDraftValue(field: WorkflowMarkedField, value: unknown): WorkflowFieldDraftValue {
  if (field.type === 'textarea') {
    return normalizeWorkflowTextDraftSegments(value)
  }

  if (field.type === 'node') {
    return isWorkflowNodeDraftValue(value) ? cloneWorkflowNodeDraftValue(value) : {}
  }

  if (field.type === 'image') {
    return isSelectedImageDraft(value) ? value : ''
  }

  // The workflow's own file name (default_value) is not a draft value: an empty field runs with it.
  if (field.type === 'audio' || field.type === 'video') {
    return isWorkflowInputAssetDraftValue(value) ? { ...value } : ''
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }

  return ''
}

/** Restore one persisted Comfy workflow draft, limited to text/select/number fields. */
export function loadPersistedComfyWorkflowDraft(owner: string, workflowId: number, fields?: WorkflowMarkedField[]): Record<string, WorkflowFieldDraftValue> {
  const rawValue = readLocalStorageJson<Record<string, unknown>>(buildComfyWorkflowDraftStorageKey(owner, workflowId))
  if (!rawValue) {
    return {}
  }

  const persistedEntries = Object.entries(rawValue)
    .filter(([, value]) => typeof value === 'string' || isWorkflowTextDraftSegments(value) || isWorkflowNodeDraftValue(value))

  if (!fields) {
    return Object.fromEntries(persistedEntries) as Record<string, WorkflowFieldDraftValue>
  }

  const fieldMap = new Map(fields.map((field) => [field.id, field]))
  return Object.fromEntries(
    persistedEntries.flatMap(([fieldId, value]) => {
      const field = fieldMap.get(fieldId)
      return field ? [[fieldId, normalizeWorkflowDraftValue(field, value)]] : []
    }),
  ) as Record<string, WorkflowFieldDraftValue>
}

/** Persist one Comfy workflow draft, skipping image payload fields. */
export function persistComfyWorkflowDraft(owner: string, workflowId: number, draft: Record<string, WorkflowFieldDraftValue>) {
  const persistableDraft = Object.fromEntries(
    Object.entries(draft).filter(([, value]) => typeof value === 'string' || isWorkflowTextDraftSegments(value) || isWorkflowNodeDraftValue(value)),
  )

  writeLocalStorageJson(buildComfyWorkflowDraftStorageKey(owner, workflowId), persistableDraft)
}

/** Remove one persisted Comfy workflow draft, usually after an explicit reset. */
export function clearPersistedComfyWorkflowDraft(owner: string, workflowId: number) {
  removeLocalStorageValue(buildComfyWorkflowDraftStorageKey(owner, workflowId))
}

/** Build the initial draft object for workflow marked fields. */
export function buildWorkflowDraft(fields: WorkflowMarkedField[]) {
  return fields.reduce<Record<string, WorkflowFieldDraftValue>>((draft, field) => {
    draft[field.id] = normalizeWorkflowDraftValue(field, field.default_value)
    return draft
  }, {})
}

/** Read a local file into a data URL for API transport. */
export function readFileAsDataUrl(file: Blob) {
  return readBlobAsDataUrl(file, 'Failed to read file as data URL')
}

/** Infer one mime type from a data URL so workflow previews can classify media correctly. */
function inferMimeTypeFromDataUrl(dataUrl: string) {
  const match = /^data:([^;,]+)[;,]/i.exec(dataUrl)
  return match?.[1] ?? undefined
}

/** Build one selected-image draft by fetching an existing image URL. */
export async function buildSelectedImageDraftFromUrl(url: string, fileName?: string): Promise<SelectedImageDraft> {
  const response = await fetch(url, {
    credentials: 'include',
  })
  if (!response.ok) {
    throw new Error(`Failed to fetch image: ${response.status}`)
  }

  const blob = await response.blob()
  const resolvedFileName = fileName || url.split('/').pop() || 'selected-image'
  const dataUrl = await readFileAsDataUrl(blob)

  return {
    fileName: resolvedFileName,
    dataUrl,
    mimeType: blob.type || inferMimeTypeFromDataUrl(dataUrl),
  }
}

/** Build one selected-image draft directly from a prepared data URL payload. */
export function buildSelectedImageDraftFromDataUrl(dataUrl: string, fileName = 'edited-image.png'): SelectedImageDraft {
  return {
    fileName,
    dataUrl,
    mimeType: inferMimeTypeFromDataUrl(dataUrl),
  }
}

/** Check whether a workflow field draft has a usable value. */
export function hasWorkflowFieldValue(value: WorkflowFieldDraftValue | undefined) {
  if (!value) {
    return false
  }

  if (Array.isArray(value)) {
    return joinWorkflowPromptSegments(value).length > 0
  }

  if (typeof value === 'string') {
    return value.trim().length > 0
  }

  if (isSelectedImageDraft(value)) {
    return value.dataUrl.trim().length > 0
  }

  return Object.keys(value).length > 0
}

/** Check whether one populated number draft can be submitted as a finite number. */
export function isValidWorkflowNumberDraftValue(value: WorkflowFieldDraftValue | undefined) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false
  }

  return Number.isFinite(Number(value))
}

/** Mark private Director, SnapRef and audio/video field assets for delayed deletion after a draft is discarded. */
export async function deleteComfyWorkflowDraftInputAssets(draft: Record<string, WorkflowFieldDraftValue>) {
  const assetIds = new Set<string>()
  for (const value of Object.values(draft)) {
    if (isWorkflowInputAssetDraftValue(value)) {
      assetIds.add(value.id)
      continue
    }
    if (!isWorkflowNodeDraftValue(value)) {
      continue
    }
    for (const asset of [...Object.values(getMiniMaxH3DirectorAssets(value)), ...getSnapRefSimpleAssets(value)]) {
      assetIds.add(asset.id)
    }
  }

  await Promise.allSettled(Array.from(assetIds, (assetId) => deleteWorkflowInputAsset(assetId)))
}

export type WorkflowNodeDraftIssue = {
  field: WorkflowMarkedField
  issue: MiniMaxH3DirectorIssue
}

/** Collect composite node-editor validation issues before queue registration. */
export function collectWorkflowNodeDraftIssues(
  fields: WorkflowMarkedField[],
  draft: Record<string, WorkflowFieldDraftValue>,
  directorOptions?: MiniMaxH3DirectorValidationOptions,
): WorkflowNodeDraftIssue[] {
  return fields.flatMap((field) => {
    if (field.type !== 'node' || field.node_editor !== 'minimax_h3_director_dasiwa') {
      return []
    }

    const value = draft[field.id]
    return isWorkflowNodeDraftValue(value)
      ? validateMiniMaxH3DirectorNodeValue(value, directorOptions).map((issue) => ({ field, issue }))
      : [{
          field,
          issue: {
            code: 'missing-node-value',
            ko: 'MiniMax H3 Director 입력을 확인해줘.',
            en: 'Check the MiniMax H3 Director input.',
          },
        }]
  })
}

/** Parse and clamp one workflow number without aligning it to the configured step. */
export function normalizeWorkflowNumberPromptValue(field: WorkflowMarkedField, value: string) {
  const numericValue = Number(value)
  if (!Number.isFinite(numericValue)) {
    throw new Error(`Invalid numeric workflow field: ${field.id}`)
  }

  let normalizedValue = numericValue
  if (typeof field.min === 'number' && Number.isFinite(field.min)) {
    normalizedValue = Math.max(field.min, normalizedValue)
  }
  if (typeof field.max === 'number' && Number.isFinite(field.max)) {
    normalizedValue = Math.min(field.max, normalizedValue)
  }

  return normalizedValue
}

/** Clamp configured MiniMax composite numeric inputs without changing Comfy links. */
function normalizeWorkflowNodePromptValue(field: WorkflowMarkedField, value: WorkflowNodeDraftValue) {
  const normalizedValue = cloneWorkflowNodeDraftValue(value)
  if (field.node_editor !== 'minimax_h3_director_dasiwa') {
    return normalizedValue
  }

  for (const fieldKey of ['width', 'height', 'duration'] as const) {
    const bounds = field.node_numeric_bounds?.[fieldKey]
    const rawValue = normalizedValue[fieldKey]
    const hasIntrinsicBounds = fieldKey === 'duration'
    if ((!bounds || (bounds.min === undefined && bounds.max === undefined)) && !hasIntrinsicBounds) {
      continue
    }
    if (rawValue === undefined || isMiniMaxH3DirectorInputLink(rawValue)) {
      continue
    }

    const numericValue = Number(rawValue)
    if (!Number.isFinite(numericValue)) {
      throw new Error(`Invalid numeric workflow node field: ${field.id}.${fieldKey}`)
    }

    let nextValue = numericValue
    const configuredMin = typeof bounds?.min === 'number' && Number.isFinite(bounds.min) ? bounds.min : undefined
    const configuredMax = typeof bounds?.max === 'number' && Number.isFinite(bounds.max) ? bounds.max : undefined
    const effectiveMin = fieldKey === 'duration'
      ? Math.max(MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS, configuredMin ?? MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS)
      : configuredMin
    const effectiveMax = fieldKey === 'duration'
      ? Math.min(MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS, configuredMax ?? MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS)
      : configuredMax
    if (effectiveMin !== undefined) {
      nextValue = Math.max(effectiveMin, nextValue)
    }
    if (effectiveMax !== undefined) {
      nextValue = Math.min(effectiveMax, nextValue)
    }
    normalizedValue[fieldKey] = nextValue
  }

  return applyMiniMaxDirectorResolutionBounds(normalizedValue, field.node_numeric_bounds)
}

/** Convert workflow field input strings into the payload expected by the backend. */
export function buildWorkflowPromptData(fields: WorkflowMarkedField[], draft: Record<string, WorkflowFieldDraftValue>) {
  return fields.reduce<Record<string, unknown>>((payload, field) => {
    const value = draft[field.id]

    if (!hasWorkflowFieldValue(value)) {
      return payload
    }

    if (Array.isArray(value)) {
      const joinedValue = joinWorkflowPromptSegments(value)
      if (joinedValue.length > 0) {
        payload[field.id] = joinedValue
      }
      return payload
    }

    if (field.type === 'audio' || field.type === 'video') {
      if (isWorkflowInputAssetDraftValue(value)) payload[field.id] = value
      return payload
    }

    if (typeof value !== 'string') {
      payload[field.id] = isWorkflowNodeDraftValue(value) ? normalizeWorkflowNodePromptValue(field, value) : value
      return payload
    }

    if (field.type === 'number') {
      payload[field.id] = normalizeWorkflowNumberPromptValue(field, value)
      return payload
    }

    payload[field.id] = value.trim()
    return payload
  }, {})
}

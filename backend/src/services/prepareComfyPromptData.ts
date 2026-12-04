import fs from 'fs'
import path from 'path'
import {
  collapseMiniMaxH3DirectorPrompt,
  findSnapRefSimpleValueIssues,
  SNAPREF_SIMPLE_MAX_REFERENCES,
  SNAPREF_SIMPLE_NODE_EDITOR,
  snapRefSimpleReferenceKey,
} from '@conai/shared'
import { resolveUploadsPath } from '../config/runtimePaths'
import { isWorkflowMediaFieldType, type MarkedField } from '../types/workflow'
import { normalizeBase64ImageData } from '../utils/base64ImageData'
import type { ComfyUIService } from './comfyuiService'
import { ImageUploadService } from './imageUploadService'
import { MEDIA_HASH_PATTERN } from './codex-chat/chatMediaLinks'
import { getTrustedGraphMedia } from './graph-workflow-executor/trustedGraphMedia'
import { isQueueInputRef, resolveQueueInputFilePath } from './generation-queue/queueInputStore'
import {
  isWorkflowInputAssetRef,
  resolveWorkflowInputAssetFilePath,
} from './workflowInputAssetStore'

interface WorkflowImageFieldPayload {
  fileName?: string
  dataUrl?: string
  storagePath?: string
  originalPath?: string
  original_file_path?: string
  filePath?: string
  path?: string
  file_path?: string
  mimeType?: string
  composite_hash?: string
}

type ComfyMediaUploadInput = {
  fileName?: string
  buffer?: Buffer
  filePath?: string
  mimeType?: string
}

function parseBase64UploadData(value: string | undefined) {
  if (!value || typeof value !== 'string') return null
  const dataUrlMatch = value.match(/^data:([^;,]+);base64,([\s\S]+)$/i)
  if (dataUrlMatch) {
    return { base64: dataUrlMatch[2], mimeType: dataUrlMatch[1] }
  }
  const base64 = normalizeBase64ImageData(value)
  return base64 ? { base64, mimeType: undefined } : null
}

function sanitizeUploadSegment(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_') || 'image'
}

const MEDIA_MIME_EXTENSIONS: Record<string, string> = {
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav', 'audio/flac': '.flac', 'audio/x-flac': '.flac',
  'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/webm': '.weba',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/x-msvideo': '.avi',
}

/** The extension an audio/video upload gets when its file name has none: by MIME type, else the field type's usual one. */
function mediaFallbackExtension(fieldType: 'audio' | 'video', mimeType: string | undefined) {
  return MEDIA_MIME_EXTENSIONS[(mimeType ?? '').split(';')[0].trim().toLowerCase()] ?? (fieldType === 'audio' ? '.wav' : '.mp4')
}

function buildComfyImageUploadName(fileName: string | undefined, fallbackBase: string, fallbackExt = '.png') {
  const sourceName = (fileName || `${fallbackBase}${fallbackExt}`).trim()
  const ext = path.extname(sourceName) || fallbackExt
  const baseName = path.basename(sourceName, ext).replace(/[^a-zA-Z0-9_-]/g, '_') || fallbackBase
  return `${baseName}_${Date.now()}${ext}`
}

const MEDIA_PATH_KEYS = ['storagePath', 'originalPath', 'original_file_path', 'filePath', 'file_path', 'path'] as const

export class ComfyInputValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ComfyInputValidationError'
  }
}

function validateMediaValue(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const payload = value as Record<string, unknown>
  if (MEDIA_PATH_KEYS.some((key) => typeof payload[key] === 'string' && (payload[key] as string).trim())) {
    throw new ComfyInputValidationError('서버 파일 경로는 워크플로 입력으로 사용할 수 없어. 이미지 해시나 업로드를 사용해줘.')
  }
  if (payload.composite_hash !== undefined && payload.composite_hash !== null && payload.composite_hash !== '') {
    if (typeof payload.composite_hash !== 'string' || !MEDIA_HASH_PATTERN.test(payload.composite_hash)) {
      throw new ComfyInputValidationError('이미지 해시가 올바르지 않아.')
    }
    return true
  }
  return false
}

type ComfyPromptFieldLike = { id: string; label?: string; type?: string; node_editor?: string; default_value?: unknown }

/** A SnapRef picture CoNAI uploads first; any other string is a ComfyUI input file name (or "none"), an array a link. */
function isSnapRefUploadValue(value: unknown) {
  return isRecord(value) || (typeof value === 'string' && /^data:/i.test(value))
}

/** Whether getComfyMediaUploadInput resolves a SnapRef picture object to image bytes; any other object would only fail mid-run. */
function isUploadableSnapRefPicture(value: Record<string, unknown>) {
  return Boolean(getTrustedGraphMedia(value)) || isQueueInputRef(value) || isWorkflowInputAssetRef(value)
    || (typeof value.composite_hash === 'string' && value.composite_hash !== '')
    || (typeof value.dataUrl === 'string' && value.dataUrl.trim() !== '')
}

/** Check a supplied SnapRef value as the run will use it: the workflow's saved inputs with the value over them. */
function resolveSnapRefSimpleValue(field: ComfyPromptFieldLike, value: unknown): Record<string, unknown> {
  const label = field.label || field.id
  if (!isRecord(value)) {
    throw new ComfyInputValidationError(`${label}: a SnapRef value must be an object of node inputs (adapter, mode, fidelity, reference, strength, reference_2 … reference_8, strength_2 … strength_8)`)
  }
  const effective = { ...(isRecord(field.default_value) ? field.default_value : {}), ...value }
  const issues = findSnapRefSimpleValueIssues(effective)
  if (issues.length > 0) throw new ComfyInputValidationError(`${label}: ${issues.join('; ')}`)
  return effective
}

const readRecord = (value: unknown) => (isRecord(value) ? value : {})

/** Validate every uploadable field before any upload; return whether the caller brings in a library image. One the workflow itself stores is its maker's. */
export function validateComfyPromptData(
  markedFields: ComfyPromptFieldLike[],
  promptData: Record<string, unknown>,
): boolean {
  let usesLibrary = false
  const check = (value: unknown, stored: unknown) => {
    if (validateMediaValue(value) && readRecord(value).composite_hash !== readRecord(stored).composite_hash) usesLibrary = true
  }
  for (const field of markedFields) {
    const value = promptData[field.id]
    if (field.type === 'image' || isWorkflowMediaFieldType(field.type)) {
      check(value, field.default_value)
    } else if (field.type === 'node' && field.node_editor === MINIMAX_H3_DIRECTOR_EDITOR && isRecord(value)) {
      const meta = value[MINIMAX_H3_DIRECTOR_META_KEY]
      if (isRecord(meta) && isRecord(meta.assets)) {
        const storedAssets = readRecord(readRecord(readRecord(field.default_value)[MINIMAX_H3_DIRECTOR_META_KEY]).assets)
        for (const [key, asset] of Object.entries(meta.assets)) check(asset, storedAssets[key])
      }
    } else if (field.type === 'node' && field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR && value !== undefined) {
      const effective = resolveSnapRefSimpleValue(field, value)
      for (let slot = 1; slot <= SNAPREF_SIMPLE_MAX_REFERENCES; slot++) {
        const key = snapRefSimpleReferenceKey(slot)
        check(effective[key], readRecord(field.default_value)[key])
        if (isRecord(effective[key]) && !isUploadableSnapRefPicture(effective[key])) {
          throw new ComfyInputValidationError(`${field.label || field.id}: ${key} is not a usable picture. Give { composite_hash } of a CoNAI library image, { fileName, dataUrl } with a data:image/...;base64 URL, an uploaded workflow input, or a file name in the ComfyUI server input folder`)
        }
      }
    }
  }
  return usesLibrary
}

export function getComfyMediaUploadInput(value: unknown): ComfyMediaUploadInput | null {
  if (!value) {
    return null
  }

  validateMediaValue(value)

  const trustedGraphMedia = getTrustedGraphMedia(value)
  if (trustedGraphMedia) return trustedGraphMedia

  // PAYLOAD-3: an enqueue-time stored input. Resolving to a path also means the upload streams
  // from disk instead of holding a decoded multi-MB buffer in memory.
  if (isQueueInputRef(value)) {
    const storedPath = resolveQueueInputFilePath(value)
    if (!storedPath) {
      throw new ComfyInputValidationError(`Stored queue image input ${value.sha256} is no longer available on disk`)
    }

    return {
      fileName: value.fileName || `${value.sha256}.png`,
      filePath: storedPath,
      mimeType: value.mimeType,
    }
  }

  if (isWorkflowInputAssetRef(value)) {
    const storedPath = resolveWorkflowInputAssetFilePath(value)
    if (!storedPath) {
      throw new ComfyInputValidationError(`Workflow input asset ${value.id} is no longer available on disk`)
    }

    return {
      fileName: value.fileName,
      filePath: storedPath,
      mimeType: value.mimeType,
    }
  }

  if (typeof value === 'object') {
    const payload = value as WorkflowImageFieldPayload
    if (payload.composite_hash) {
      const storedPath = ImageUploadService.getActiveFilePath(payload.composite_hash)
      const filePath = storedPath ? resolveUploadsPath(storedPath) : null
      if (!filePath || !fs.existsSync(filePath)) throw new ComfyInputValidationError('라이브러리에서 이미지를 찾을 수 없어.')
      return { fileName: path.basename(filePath), filePath, mimeType: payload.mimeType }
    }

    if (typeof payload.dataUrl !== 'string' || payload.dataUrl.trim().length === 0) {
      return null
    }

    const parsedData = parseBase64UploadData(payload.dataUrl)
    if (!parsedData) {
      return null
    }

    return {
      fileName: payload.fileName,
      buffer: Buffer.from(parsedData.base64, 'base64'),
      mimeType: payload.mimeType || parsedData.mimeType,
    }
  }

  if (typeof value === 'string') {
    const parsedData = parseBase64UploadData(value)
    if (!parsedData) {
      return null
    }

    return {
      fileName: undefined,
      buffer: Buffer.from(parsedData.base64, 'base64'),
      mimeType: parsedData.mimeType,
    }
  }

  return null
}

const MINIMAX_H3_DIRECTOR_EDITOR = 'minimax_h3_director_dasiwa'
const MINIMAX_H3_DIRECTOR_META_KEY = '__conai_minimax_h3_director'
const MINIMAX_H3_DIRECTOR_MODES = new Set(['T2VA', 'I2VA', 'FL2VA', 'L2VA', 'REF2VA', 'Image Inpaint'])

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isComfyInputLink(value: unknown) {
  return Array.isArray(value)
    && value.length >= 2
    && (typeof value[0] === 'string' || typeof value[0] === 'number')
    && typeof value[1] === 'number'
    && Number.isInteger(value[1])
}

function parseMiniMaxBuilderState(value: unknown) {
  if (isRecord(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function createMiniMaxBuilderState(mode: string, duration: number) {
  return {
    version: mode === 'REF2VA' ? 2 : 1,
    mode,
    duration,
    prompt_mode: 'simple',
    simple_prompt: '',
    imd: '',
    soundscape: '',
    music: '',
    ref: {
      subject_definitions: '',
      summary: '',
      retention_analysis: '',
      detailed_description: '',
      soundscape: '',
      music: '',
      ...(mode === 'REF2VA' ? {} : {
        subject_defs: [],
        summary_types: ['reference generation'],
        summary_text: '',
        retention: [],
        style_line: '',
        detail: '',
      }),
    },
  }
}

function hasMiniMaxBuilderContent(builder: Record<string, any>) {
  if (typeof builder.simple_prompt === 'string' && builder.simple_prompt.trim()) return true
  if (typeof builder.imd === 'string' && builder.imd.trim()) return true
  if (typeof builder.soundscape === 'string' && builder.soundscape.trim()) return true
  if (typeof builder.music === 'string' && builder.music.trim()) return true
  const ref = isRecord(builder.ref) ? builder.ref : {}
  return ['subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'soundscape', 'music']
    .some((key) => typeof ref[key] === 'string' && ref[key].trim())
    || (Array.isArray(ref.subject_defs) && ref.subject_defs.length > 0)
    || (Array.isArray(ref.retention) && ref.retention.length > 0)
}

function normalizeMiniMaxBuilderState(value: Record<string, any>, timeline: Record<string, any>) {
  const mode = typeof value.mode === 'string' && MINIMAX_H3_DIRECTOR_MODES.has(value.mode) ? value.mode : 'FL2VA'
  const duration = Number.isFinite(Number(value.duration)) ? Number(value.duration) : 5
  const source = parseMiniMaxBuilderState(value.builder_state)
    ?? parseMiniMaxBuilderState(timeline.builder_state)
    ?? {}
  const defaults = createMiniMaxBuilderState(mode, duration)
  const sourceRef = isRecord(source.ref) ? source.ref : {}
  const builder = {
    ...defaults,
    ...source,
    version: mode === 'REF2VA' ? 2 : 1,
    mode,
    duration,
    prompt_mode: source.prompt_mode === 'simple' || source.prompt_mode === 'structured' ? source.prompt_mode : 'structured',
    simple_prompt: typeof source.simple_prompt === 'string' ? source.simple_prompt : '',
    imd: typeof source.imd === 'string' ? source.imd : '',
    soundscape: typeof source.soundscape === 'string' ? source.soundscape : '',
    music: typeof source.music === 'string' ? source.music : '',
    ref: {
      ...defaults.ref,
      ...sourceRef,
      subject_definitions: typeof sourceRef.subject_definitions === 'string' ? sourceRef.subject_definitions : '',
      summary: typeof sourceRef.summary === 'string' ? sourceRef.summary : '',
      retention_analysis: typeof sourceRef.retention_analysis === 'string' ? sourceRef.retention_analysis : '',
      detailed_description: typeof sourceRef.detailed_description === 'string' ? sourceRef.detailed_description : '',
      soundscape: typeof sourceRef.soundscape === 'string' ? sourceRef.soundscape : '',
      music: typeof sourceRef.music === 'string' ? sourceRef.music : '',
    },
  }

  if (!builder.ref.subject_definitions.trim() && Array.isArray(builder.ref.subject_defs)) {
    builder.ref.subject_definitions = builder.ref.subject_defs
      .flatMap((definition: unknown) => isRecord(definition) && typeof definition.text === 'string' ? [definition.text.trim()] : [])
      .filter(Boolean)
      .join('\n')
  }
  if (!builder.ref.summary.trim() && typeof builder.ref.summary_text === 'string' && builder.ref.summary_text.trim()) {
    const types = Array.isArray(builder.ref.summary_types)
      ? builder.ref.summary_types.filter((type: unknown): type is string => typeof type === 'string' && type.trim().length > 0)
      : []
    builder.ref.summary = `[${types.join(' + ') || 'reference generation'}] ${builder.ref.summary_text.trim()}`
  }
  if (!builder.ref.retention_analysis.trim() && Array.isArray(builder.ref.retention)) {
    builder.ref.retention_analysis = builder.ref.retention
      .flatMap((entry: unknown) => {
        if (!isRecord(entry)) return []
        const label = typeof entry.label === 'string' ? entry.label.trim() : ''
        const marker = typeof entry.marker === 'string' ? entry.marker.trim() : ''
        if (!label || !marker) return []
        const context = typeof entry.context === 'string' ? entry.context.trim() : ''
        const note = typeof entry.note === 'string' ? entry.note.trim() : ''
        return [`${label}${context ? ` (${context})` : ''}: ${marker} - ${note}`]
      })
      .join('\n')
  }
  if (!builder.ref.detailed_description.trim()) {
    builder.ref.detailed_description = [builder.ref.style_line, builder.ref.detail]
      .filter((part: unknown): part is string => typeof part === 'string' && part.trim().length > 0)
      .map((part: string) => part.trim())
      .join('\n')
  }

  const assembledLegacyPrompt = [
    typeof value.prompt === 'string' ? value.prompt.trim() : '',
    ...(Array.isArray(timeline.prompt_blocks)
      ? timeline.prompt_blocks
          .filter((block: unknown) => isRecord(block) && block.enabled !== false && typeof block.text === 'string' && block.text.trim())
          .sort((left: Record<string, any>, right: Record<string, any>) => Number(left.start ?? 0) - Number(right.start ?? 0) || Number(left.order ?? 0) - Number(right.order ?? 0))
          .map((block: Record<string, any>) => block.text.trim())
      : []),
  ].filter(Boolean).join('\n')
  const legacyPrompt = [timeline.resolved_prompt, timeline.full_prompt, assembledLegacyPrompt]
    .find((candidate) => typeof candidate === 'string' && candidate.trim())
  // A stored `simple_prompt`, even an empty one, is the user's text; only a builder that never had one adopts the node prompt.
  if (typeof source.simple_prompt !== 'string' && typeof legacyPrompt === 'string' && legacyPrompt.trim() && !hasMiniMaxBuilderContent(builder)) {
    builder.prompt_mode = 'simple'
    builder.simple_prompt = legacyPrompt.trim()
  }
  return collapseMiniMaxH3DirectorPrompt(builder)
}

export function getMiniMaxDirectorActiveItems(mode: unknown, timeline: Record<string, any>) {
  const items = Array.isArray(timeline.items) ? timeline.items : []
  const ordered = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => isRecord(item) && item.enabled !== false)
    .sort((left, right) => Number(left.item.order ?? left.index) - Number(right.item.order ?? right.index))

  if (mode === 'REF2VA' || isComfyInputLink(mode)) {
    return ordered.map(({ item }) => item)
  }
  if (mode === 'T2VA') {
    return []
  }
  if (mode === 'Image Inpaint') {
    return ordered
      .filter(({ item }) => item.type === 'image')
      .slice(0, 1)
      .map(({ item }) => item)
  }
  const hasClosingFrame = ordered.some(({ item, index }) => item.type === 'image' && Number(item.slot ?? index) === 1)
  const frameSlots = mode === 'I2VA' ? [0] : mode === 'L2VA' ? [hasClosingFrame ? 1 : 0] : [0, 1]
  return ordered
    .filter(({ item, index }) => item.type === 'image' && frameSlots.includes(Number(item.slot ?? index)))
    .sort((left, right) => Number(left.item.slot ?? left.index) - Number(right.item.slot ?? right.index))
    .slice(0, frameSlots.length)
    .map(({ item }) => item)
}

/** Upload Director draft assets and return plain MiniMax node inputs for workflow substitution. */
async function prepareMiniMaxDirectorNodeValue(
  comfyService: ComfyUIService,
  fieldId: string,
  value: unknown,
): Promise<unknown> {
  if (!isRecord(value)) {
    return value
  }

  const metadata = isRecord(value[MINIMAX_H3_DIRECTOR_META_KEY]) ? value[MINIMAX_H3_DIRECTOR_META_KEY] : null
  if (isComfyInputLink(value.timeline_data)) {
    const preparedValue = { ...value }
    if (!isComfyInputLink(value.builder_state)) {
      const builderState = normalizeMiniMaxBuilderState(value, { version: 1, items: [], prompt_blocks: [] })
      preparedValue.builder_state = JSON.stringify(builderState)
      if (!isComfyInputLink(value.prompt)) preparedValue.prompt = builderState.simple_prompt.trim()
    }
    delete preparedValue[MINIMAX_H3_DIRECTOR_META_KEY]
    return preparedValue
  }

  const assets = metadata && isRecord(metadata.assets) ? metadata.assets : {}
  let timeline: Record<string, any>
  try {
    const parsed = JSON.parse(typeof value.timeline_data === 'string' ? value.timeline_data : '{}')
    timeline = isRecord(parsed) ? parsed : { version: 1, items: [], prompt_blocks: [] }
  } catch {
    throw new Error(`MiniMax H3 Director field ${fieldId} has invalid timeline_data JSON`)
  }

  const nextItems = Array.isArray(timeline.items)
    ? timeline.items.map((item: unknown) => isRecord(item) ? { ...item } : item)
    : []
  if (value.mode === 'Image Inpaint') {
    const enabledItems = nextItems.filter((item): item is Record<string, any> => isRecord(item) && item.enabled !== false)
    if (enabledItems.some((item) => item.type !== 'image')) {
      throw new Error(`MiniMax H3 Director field ${fieldId} Image Inpaint does not support video or audio references`)
    }
    if (enabledItems.length !== 1) {
      throw new Error(`MiniMax H3 Director field ${fieldId} Image Inpaint requires exactly one enabled image`)
    }
  }
  const builderState = normalizeMiniMaxBuilderState(value, timeline)
  // Outside REF2VA the node renders its `prompt` input, and it restores an empty builder from the timeline's
  // prompt copies; both therefore follow the one prompt text.
  const promptText = builderState.simple_prompt.trim()
  const nextTimeline: Record<string, any> = { ...timeline, version: 1, items: nextItems, builder_state: builderState, resolved_prompt: promptText }
  delete nextTimeline.full_prompt
  const activeItemIds = new Set(getMiniMaxDirectorActiveItems(value.mode, nextTimeline).map((item) => String(item.id ?? '')))

  for (const item of nextItems) {
    if (!isRecord(item) || !activeItemIds.has(String(item.id ?? ''))) {
      continue
    }

    const uploadInput = getComfyMediaUploadInput(assets[String(item.id ?? '')])
    if (!uploadInput) {
      continue
    }

    const uploadName = buildComfyImageUploadName(uploadInput.fileName, `${sanitizeUploadSegment(fieldId)}_${sanitizeUploadSegment(String(item.id ?? 'media'))}`)
    const fileStream = uploadInput.filePath ? fs.createReadStream(uploadInput.filePath) : null
    const mediaInput = fileStream ?? uploadInput.buffer
    if (!mediaInput) {
      continue
    }

    try {
      item.value = await comfyService.uploadInputImage(uploadName, mediaInput, { contentType: uploadInput.mimeType })
    } finally {
      fileStream?.destroy()
    }
  }

  const preparedValue: Record<string, any> = {
    ...value,
    timeline_data: JSON.stringify(nextTimeline),
    builder_state: isComfyInputLink(value.builder_state) ? value.builder_state : JSON.stringify(builderState),
  }
  if (!isComfyInputLink(value.prompt) && !isComfyInputLink(value.builder_state)) preparedValue.prompt = promptText
  delete preparedValue[MINIMAX_H3_DIRECTOR_META_KEY]
  return preparedValue
}

/** Upload one resolved media input to the ComfyUI input folder; null when it carries no bytes. */
async function uploadComfyMediaInput(comfyService: ComfyUIService, uploadInput: ComfyMediaUploadInput, fallbackBase: string, fallbackExt?: string) {
  const uploadName = buildComfyImageUploadName(uploadInput.fileName, fallbackBase, fallbackExt)
  // 업로드가 실패하면 소비되지 않은 스트림이 파일을 계속 열어 둬서,
  // Windows에서 해당 이미지 삭제가 EBUSY로 막힌다. 항상 닫는다.
  const fileStream = uploadInput.filePath ? fs.createReadStream(uploadInput.filePath) : null
  const imageInput = fileStream ?? uploadInput.buffer

  if (!imageInput) {
    return null
  }

  try {
    return await comfyService.uploadInputImage(uploadName, imageInput, { contentType: uploadInput.mimeType })
  } finally {
    fileStream?.destroy()
  }
}

/** Upload SnapRef pictures given as images so every used slot holds a ComfyUI input file name. */
async function prepareSnapRefSimpleNodeValue(
  comfyService: ComfyUIService,
  field: MarkedField,
  value: Record<string, unknown>,
  fallbackBase: string,
) {
  const preparedValue = { ...value }
  for (let slot = 1; slot <= SNAPREF_SIMPLE_MAX_REFERENCES; slot++) {
    const key = snapRefSimpleReferenceKey(slot)
    if (!isSnapRefUploadValue(preparedValue[key])) {
      continue
    }

    const uploadInput = getComfyMediaUploadInput(preparedValue[key])
    const uploadedName = uploadInput ? await uploadComfyMediaInput(comfyService, uploadInput, `${fallbackBase}_${key}`) : null
    if (uploadedName === null) {
      throw new ComfyInputValidationError(`${field.label || field.id}: ${key} is not a readable image; use a library composite_hash, an uploaded image or a ComfyUI input file name`)
    }
    preparedValue[key] = uploadedName
  }
  return preparedValue
}

/** Upload image-, audio- and video-marked prompt fields to ComfyUI and replace them with stored input filenames. */
export async function prepareComfyPromptData(
  comfyService: ComfyUIService,
  markedFields: MarkedField[],
  promptData: Record<string, any>,
  options: { uploadNameBase?: string } = {},
): Promise<Record<string, any>> {
  validateComfyPromptData(markedFields, promptData)
  const preparedPromptData = { ...promptData }

  for (const field of markedFields) {
    if (field.type === 'node' && field.node_editor === MINIMAX_H3_DIRECTOR_EDITOR) {
      preparedPromptData[field.id] = await prepareMiniMaxDirectorNodeValue(comfyService, field.id, preparedPromptData[field.id])
      continue
    }

    const fallbackBase = options.uploadNameBase
      ? `${sanitizeUploadSegment(options.uploadNameBase)}_${sanitizeUploadSegment(field.id)}`
      : sanitizeUploadSegment(field.id)

    if (field.type === 'node' && field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR) {
      // validateComfyPromptData above already required a supplied value to be an object.
      if (isRecord(preparedPromptData[field.id])) {
        preparedPromptData[field.id] = await prepareSnapRefSimpleNodeValue(comfyService, field, preparedPromptData[field.id], fallbackBase)
      }
      continue
    }

    const mediaType = isWorkflowMediaFieldType(field.type) ? field.type : null
    if (field.type !== 'image' && !mediaType) {
      continue
    }

    const fieldValue = preparedPromptData[field.id]
    // An audio/video string is a file name in the ComfyUI input folder unless it is a data URL (raw base64 is image-only).
    if (mediaType && typeof fieldValue === 'string' && !/^data:/i.test(fieldValue)) {
      continue
    }

    const uploadInput = getComfyMediaUploadInput(fieldValue)
    // A data URL stored at enqueue time has no name of its own; the stand-in `<sha>.png` would mislabel audio/video.
    if (uploadInput && mediaType && isQueueInputRef(fieldValue) && !fieldValue.fileName) {
      uploadInput.fileName = undefined
    }
    if (!uploadInput) {
      if (mediaType && isRecord(fieldValue)) {
        throw new ComfyInputValidationError(`${field.label || field.id}: not a usable ${mediaType} input. Give an uploaded workflow input, { composite_hash } of a library file, { fileName, dataUrl } or a file name in the ComfyUI input folder`)
      }
      continue
    }

    const uploadedName = await uploadComfyMediaInput(comfyService, uploadInput, fallbackBase, mediaType ? mediaFallbackExtension(mediaType, uploadInput.mimeType) : undefined)
    if (uploadedName !== null) {
      preparedPromptData[field.id] = uploadedName
    }
  }

  return preparedPromptData
}

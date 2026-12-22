import {
  buildMiniMaxH3DirectorSectionedPrompt,
  collapseMiniMaxH3DirectorPrompt,
  findUnresolvedMiniMaxH3RefModSlots,
  normalizeMiniMaxH3RefModRows,
  resolveMiniMaxDirectorCanvas,
  validateMiniMaxH3RefModRows,
  MINIMAX_H3_DIRECTOR_RESOLUTION_PRESETS,
  type MiniMaxH3RefModIssue,
} from '@conai/shared'
import {
  buildWorkflowInputAssetUrl,
  WORKFLOW_INPUT_ASSET_REF_KIND,
  type WorkflowInputAssetRef,
} from '@/lib/api-workflow-input-assets'
import { buildApiUrl } from '@/lib/api-url'
import { isRefModEntryFileRef, refModEntryFileUrl, type RefModEntryFileRef } from '@/lib/api-refmod-entries'
import { hasMiniMaxDirectorAudio, sortMiniMaxDirectorMedia } from './minimax-h3-director-media'
import {
  MINIMAX_H3_DIRECTOR_META_KEY,
  MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS,
  MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS,
  MINIMAX_H3_DIRECTOR_FRAME_RATE_MIN,
  MINIMAX_H3_DIRECTOR_FRAME_RATE_MAX,
  MINIMAX_H3_DIRECTOR_ASPECT_OPTIONS,
  MINIMAX_H3_DIRECTOR_INPUT_SCALING_OPTIONS,
  MINIMAX_H3_DIRECTOR_MODES,
} from './minimax-h3-director-dasiwa-types'
import type {
  MiniMaxH3DirectorMode,
  MiniMaxH3DirectorAspect,
  MiniMaxH3DirectorResolutionPreset,
  MiniMaxH3DirectorInputScaling,
  MiniMaxH3DirectorMediaType,
  MiniMaxH3DirectorInputLink,
  MiniMaxH3DirectorTimelineItem,
  MiniMaxH3DirectorResolutionState,
  MiniMaxH3DirectorPostprocessState,
  MiniMaxH3DirectorTimeline,
  MiniMaxH3DirectorBuilderRefState,
  MiniMaxH3DirectorBuilderState,
  MiniMaxH3DirectorIssue,
} from './minimax-h3-director-dasiwa-types'

export * from './minimax-h3-director-dasiwa-types'

const DEFAULT_TIMELINE: MiniMaxH3DirectorTimeline = {
  version: 1,
  items: [],
  prompt_blocks: [],
}

const DEFAULT_REF_BUILDER_STATE: MiniMaxH3DirectorBuilderRefState = {
  subject_definitions: '',
  summary: '',
  retention_analysis: '',
  detailed_description: '',
  soundscape: '',
  music: '',
}

const IMAGE_EXTENSIONS = new Set(['avif', 'bmp', 'gif', 'heic', 'heif', 'jpeg', 'jpg', 'jxl', 'png', 'tif', 'tiff', 'webp'])
const VIDEO_EXTENSIONS = new Set(['3gp', 'avi', 'flv', 'm2ts', 'm4v', 'mkv', 'mov', 'mp4', 'mpeg', 'mpg', 'mts', 'ts', 'webm', 'wmv'])
const AUDIO_EXTENSIONS = new Set(['aac', 'aif', 'aiff', 'alac', 'amr', 'ape', 'caf', 'flac', 'm4a', 'mka', 'mp3', 'oga', 'ogg', 'opus', 'wav', 'weba', 'wma'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Match the ordinary Comfy API-workflow input link shape. */
export function isMiniMaxH3DirectorInputLink(value: unknown): value is MiniMaxH3DirectorInputLink {
  return Array.isArray(value)
    && value.length >= 2
    && (typeof value[0] === 'string' || typeof value[0] === 'number')
    && typeof value[1] === 'number'
    && Number.isInteger(value[1])
}

function asFiniteNumber(value: unknown, fallback: number) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : fallback
}

function isMiniMaxAspect(value: unknown): value is MiniMaxH3DirectorAspect {
  return typeof value === 'string' && MINIMAX_H3_DIRECTOR_ASPECT_OPTIONS.some(([candidate]) => candidate === value)
}

function isMiniMaxResolutionPreset(value: unknown): value is MiniMaxH3DirectorResolutionPreset {
  return value === 'auto'
    || value === 'custom'
    || (typeof value === 'string' && Object.prototype.hasOwnProperty.call(MINIMAX_H3_DIRECTOR_RESOLUTION_PRESETS, value))
}

function isMiniMaxInputScaling(value: unknown): value is MiniMaxH3DirectorInputScaling {
  return typeof value === 'string' && MINIMAX_H3_DIRECTOR_INPUT_SCALING_OPTIONS.includes(value as MiniMaxH3DirectorInputScaling)
}

export function normalizeMiniMaxH3DirectorResolution(value: unknown): MiniMaxH3DirectorResolutionState {
  const source = isRecord(value) ? value : {}
  return {
    aspect: isMiniMaxAspect(source.aspect) ? source.aspect : DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.aspect,
    resolution: isMiniMaxResolutionPreset(source.resolution) ? source.resolution : DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.resolution,
    input_scaling: isMiniMaxInputScaling(source.input_scaling) ? source.input_scaling : DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.input_scaling,
    custom_aspect_w: Math.max(1, asFiniteNumber(source.custom_aspect_w, DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.custom_aspect_w)),
    custom_aspect_h: Math.max(1, asFiniteNumber(source.custom_aspect_h, DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.custom_aspect_h)),
    custom_mode: source.custom_mode === 'fixed' ? 'fixed' : 'mp',
    custom_mp: Math.max(0.01, asFiniteNumber(source.custom_mp, DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.custom_mp)),
    custom_width: Math.max(16, asFiniteNumber(source.custom_width, DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.custom_width)),
    custom_height: Math.max(16, asFiniteNumber(source.custom_height, DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION.custom_height)),
  }
}

export function normalizeMiniMaxH3DirectorPostprocess(value: unknown): MiniMaxH3DirectorPostprocessState {
  const source = isRecord(value) ? value : {}
  const simple = isRecord(source.simple) ? source.simple : {}
  const model = isRecord(source.model) ? source.model : {}
  const rtx = isRecord(source.rtx) ? source.rtx : {}
  const quality = (candidate: unknown) => candidate === 'Low' || candidate === 'Medium' || candidate === 'High' || candidate === 'Ultra' ? candidate : 'Ultra'
  return {
    simple: { enabled: simple.enabled === true },
    model: {
      enabled: model.enabled === true,
      model_name: typeof model.model_name === 'string' && model.model_name.trim()
        ? model.model_name
        : DEFAULT_MINIMAX_H3_DIRECTOR_POSTPROCESS.model.model_name,
    },
    rtx: {
      enabled: rtx.enabled === true,
      denoise: rtx.denoise !== false,
      denoise_quality: quality(rtx.denoise_quality),
      deblur: rtx.deblur !== false,
      deblur_quality: quality(rtx.deblur_quality),
      upscale: rtx.upscale === 'Off' || rtx.upscale === 'High Bitrate' ? rtx.upscale : 'VSR',
      upscale_quality: quality(rtx.upscale_quality),
      resize_type: rtx.resize_type === 'Keep Ratio' || rtx.resize_type === 'Manual' || rtx.resize_type === 'Preset Ratio' || rtx.resize_type === 'Same Size' ? rtx.resize_type : 'Scale',
      scale: Math.min(4, Math.max(1, asFiniteNumber(rtx.scale, DEFAULT_MINIMAX_H3_DIRECTOR_POSTPROCESS.rtx.scale))),
      megapixels: Math.min(64, Math.max(0.01, asFiniteNumber(rtx.megapixels, DEFAULT_MINIMAX_H3_DIRECTOR_POSTPROCESS.rtx.megapixels))),
      width: Math.min(8192, Math.max(64, asFiniteNumber(rtx.width, DEFAULT_MINIMAX_H3_DIRECTOR_POSTPROCESS.rtx.width))),
      height: Math.min(8192, Math.max(64, asFiniteNumber(rtx.height, DEFAULT_MINIMAX_H3_DIRECTOR_POSTPROCESS.rtx.height))),
      divisible_by: rtx.divisible_by === '8' || rtx.divisible_by === '16' || rtx.divisible_by === '64' || rtx.divisible_by === '128' ? rtx.divisible_by : '32',
      ratio_preset: rtx.ratio_preset === '1:1' || rtx.ratio_preset === '4:3' || rtx.ratio_preset === '3:2' || rtx.ratio_preset === '21:9' ? rtx.ratio_preset : '16:9',
      resize_method: rtx.resize_method === 'Letterbox (Fit)' ? 'Letterbox (Fit)' : 'Center Crop (Fill)',
      device_id: Math.min(8, Math.max(0, Math.trunc(asFiniteNumber(rtx.device_id, DEFAULT_MINIMAX_H3_DIRECTOR_POSTPROCESS.rtx.device_id)))),
      empty_cache: rtx.empty_cache === true,
      use_mmap: rtx.use_mmap === true,
      auto_unload_models: rtx.auto_unload_models !== false,
    },
  }
}

/** Resolve the Director canvas with the shared frontend/backend resolution contract. */
export function resolveMiniMaxH3DirectorCanvas(
  timeline: MiniMaxH3DirectorTimeline,
  resolutionValue: unknown = timeline.resolution,
): [number, number] {
  return resolveMiniMaxDirectorCanvas(timeline.items, normalizeMiniMaxH3DirectorResolution(resolutionValue))
}

/** Reduce intrinsic media dimensions to a readable width:height ratio. */
export function formatMiniMaxH3DirectorAspectRatio(width: number, height: number) {
  const normalizedWidth = Math.round(width)
  const normalizedHeight = Math.round(height)
  if (!Number.isFinite(normalizedWidth) || !Number.isFinite(normalizedHeight) || normalizedWidth <= 0 || normalizedHeight <= 0) {
    return null
  }

  let left = normalizedWidth
  let right = normalizedHeight
  while (right !== 0) {
    const remainder = left % right
    left = right
    right = remainder
  }

  return `${normalizedWidth / left}:${normalizedHeight / left}`
}

function asString(value: unknown) {
  return typeof value === 'string' ? value : ''
}

function isMiniMaxH3DirectorMode(value: unknown): value is MiniMaxH3DirectorMode {
  return typeof value === 'string' && MINIMAX_H3_DIRECTOR_MODES.includes(value as MiniMaxH3DirectorMode)
}

function parseBuilderStateRecord(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) {
    return value
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    return null
  }
  try {
    const parsed = JSON.parse(value) as unknown
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Return a fresh DaSiWa-compatible prompt-builder state. */
export function createMiniMaxH3DirectorBuilderState(
  mode: MiniMaxH3DirectorMode = 'FL2VA',
  duration = 5,
): MiniMaxH3DirectorBuilderState {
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
      ...structuredClone(DEFAULT_REF_BUILDER_STATE),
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

function buildLegacyPrompt(prompt: unknown, timeline: MiniMaxH3DirectorTimeline) {
  const assembled = [
    typeof prompt === 'string' ? prompt.trim() : '',
    ...timeline.prompt_blocks
      .filter((block) => block.enabled !== false && block.text.trim().length > 0)
      .sort((left, right) => left.start - right.start || left.order - right.order)
      .map((block) => block.text.trim()),
  ].filter(Boolean).join('\n')
  for (const candidate of [timeline.resolved_prompt, timeline.full_prompt, assembled]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate.trim()
  }
  return ''
}

export const DEFAULT_MINIMAX_H3_DIRECTOR_RESOLUTION: MiniMaxH3DirectorResolutionState = {
  aspect: 'auto',
  resolution: 'auto',
  input_scaling: 'Auto',
  custom_aspect_w: 16,
  custom_aspect_h: 9,
  custom_mode: 'mp',
  custom_mp: 1,
  custom_width: 1344,
  custom_height: 768,
}

export const DEFAULT_MINIMAX_H3_DIRECTOR_POSTPROCESS: MiniMaxH3DirectorPostprocessState = {
  simple: { enabled: false },
  model: { enabled: false, model_name: '2x-AnimeSharpV4_RCAN.safetensors' },
  rtx: {
    enabled: false,
    denoise: true,
    denoise_quality: 'Ultra',
    deblur: true,
    deblur_quality: 'Ultra',
    upscale: 'VSR',
    upscale_quality: 'Ultra',
    resize_type: 'Scale',
    scale: 2,
    megapixels: 2,
    width: 1920,
    height: 1080,
    divisible_by: '32',
    ratio_preset: '16:9',
    resize_method: 'Center Crop (Fill)',
    device_id: 0,
    empty_cache: false,
    use_mmap: false,
    auto_unload_models: true,
  },
}

export function hasMiniMaxH3DirectorBuilderContent(state: MiniMaxH3DirectorBuilderState) {
  return state.simple_prompt.trim().length > 0
}

/**
 * Read builder state using the node input first, then the timeline copy, then a
 * lossless legacy-prompt conversion. Unknown future keys are retained. The prompt
 * always comes back as one `simple_prompt`; older per-section fields are folded into it.
 */
export function normalizeMiniMaxH3DirectorBuilderState(
  value: unknown,
  timeline: MiniMaxH3DirectorTimeline,
  mode: MiniMaxH3DirectorMode,
  duration: number,
  legacyPrompt: unknown = '',
): MiniMaxH3DirectorBuilderState {
  const source = parseBuilderStateRecord(value)
    ?? parseBuilderStateRecord(timeline.builder_state)
    ?? {}
  const sourceRef = isRecord(source.ref) ? source.ref : {}
  const defaults = createMiniMaxH3DirectorBuilderState(mode, duration)
  const normalized: MiniMaxH3DirectorBuilderState = {
    ...defaults,
    ...source,
    version: mode === 'REF2VA' ? 2 : 1,
    mode,
    duration,
    prompt_mode: source.prompt_mode === 'simple' || source.prompt_mode === 'structured' ? source.prompt_mode : 'structured',
    simple_prompt: asString(source.simple_prompt),
    imd: asString(source.imd),
    soundscape: asString(source.soundscape),
    music: typeof source.music === 'string' ? source.music : '',
    ref: {
      ...defaults.ref,
      ...sourceRef,
      subject_definitions: asString(sourceRef.subject_definitions),
      summary: asString(sourceRef.summary),
      retention_analysis: asString(sourceRef.retention_analysis),
      detailed_description: asString(sourceRef.detailed_description),
      soundscape: asString(sourceRef.soundscape),
      music: typeof sourceRef.music === 'string' ? sourceRef.music : '',
    },
  }

  if (!normalized.ref.subject_definitions.trim() && Array.isArray(normalized.ref.subject_defs)) {
    normalized.ref.subject_definitions = normalized.ref.subject_defs
      .flatMap((definition) => isRecord(definition) && typeof definition.text === 'string' ? [definition.text.trim()] : [])
      .filter(Boolean)
      .join('\n')
  }
  if (!normalized.ref.summary.trim() && typeof normalized.ref.summary_text === 'string' && normalized.ref.summary_text.trim()) {
    const types = Array.isArray(normalized.ref.summary_types)
      ? normalized.ref.summary_types.filter((type): type is string => typeof type === 'string' && type.trim().length > 0)
      : []
    normalized.ref.summary = `[${types.join(' + ') || 'reference generation'}] ${normalized.ref.summary_text.trim()}`
  }
  if (!normalized.ref.retention_analysis.trim() && Array.isArray(normalized.ref.retention)) {
    normalized.ref.retention_analysis = normalized.ref.retention
      .flatMap((entry) => {
        if (!isRecord(entry)) return []
        const label = asString(entry.label).trim()
        const marker = asString(entry.marker).trim()
        if (!label || !marker) return []
        const context = asString(entry.context).trim()
        const note = asString(entry.note).trim()
        return [`${label}${context ? ` (${context})` : ''}: ${marker} - ${note}`]
      })
      .join('\n')
  }
  if (!normalized.ref.detailed_description.trim()) {
    normalized.ref.detailed_description = [normalized.ref.style_line, normalized.ref.detail]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .map((part) => part.trim())
      .join('\n')
  }

  const collapsed = collapseMiniMaxH3DirectorPrompt(normalized)
  // A stored `simple_prompt`, even an empty one, is the user's text; only a builder that never had one adopts the node prompt.
  if (typeof source.simple_prompt === 'string' || hasMiniMaxH3DirectorBuilderContent(collapsed)) return collapsed
  const legacy = buildLegacyPrompt(legacyPrompt, timeline)
  return legacy ? { ...collapsed, simple_prompt: legacy } : collapsed
}

/** The prompt text sent to the Director. */
export function buildMiniMaxH3DirectorPrompt(state: MiniMaxH3DirectorBuilderState) {
  return state.simple_prompt.trim()
}

/**
 * The section headings DaSiWa's "Insert Prompt Structure" inserts for this mode. In REF2VA the
 * labels and summary are prefilled from the references the Director will actually consume.
 */
export function buildMiniMaxH3DirectorPromptTemplate(
  state: MiniMaxH3DirectorBuilderState,
  items: MiniMaxH3DirectorTimelineItem[],
) {
  const blank = createMiniMaxH3DirectorBuilderState(state.mode, state.duration)
  return buildMiniMaxH3DirectorSectionedPrompt(
    state.mode === 'REF2VA' && items.some((item) => item.enabled !== false) ? prefillMiniMaxH3DirectorRefBuilder(blank, items) : blank,
  )
}

/** Prefill REF2VA labels from the actual streams that the Director will consume. */
function prefillMiniMaxH3DirectorRefBuilder(
  state: MiniMaxH3DirectorBuilderState,
  items: MiniMaxH3DirectorTimelineItem[],
): MiniMaxH3DirectorBuilderState {
  const ordered = sortMiniMaxDirectorMedia(items.filter((item) => item.enabled !== false))
  const pictures = ordered.filter((item) => item.type === 'image')
  const videos = ordered.filter((item) => item.type === 'video' && item.media_mode !== 'audio')
  const audios = ordered.filter(hasMiniMaxDirectorAudio)
  const definitions = [
    ...pictures.map((_, index) => `<Picture ${index + 1}> is the opening-frame anchor.`),
    ...videos.map((_, index) => `<Video ${index + 1}> provides the camera path and pacing structure.`),
    ...audios.map((_, index) => `<Audio ${index + 1}> is the voice-timbre and audio reference.`),
  ]
  const refs = [
    ...pictures.map((_, index) => `<Picture ${index + 1}>`),
    ...videos.map((_, index) => `<Video ${index + 1}>`),
    ...audios.map((_, index) => `<Audio ${index + 1}>`),
  ]
  const taskTypes = [
    pictures.length > 0 ? 'reference generation' : '',
    videos.length > 0 ? 'video editing' : '',
    audios.length > 0 ? 'audio reference' : '',
  ].filter(Boolean)
  return {
    ...state,
    ref: {
      ...state.ref,
      subject_definitions: definitions.join('\n'),
      summary: `${taskTypes.length > 0 ? `[${taskTypes.join(' + ')}] ` : ''}Use ${refs.join(', ')}.`,
    },
  }
}

function isTimelineItem(value: unknown): value is MiniMaxH3DirectorTimelineItem {
  if (!isRecord(value)) {
    return false
  }

  return typeof value.id === 'string'
    && (value.type === 'image' || value.type === 'video' || value.type === 'audio')
    && typeof value.value === 'string'
}

export function isWorkflowInputAssetRef(value: unknown): value is WorkflowInputAssetRef {
  return isRecord(value)
    && value.__ref === WORKFLOW_INPUT_ASSET_REF_KIND
    && typeof value.id === 'string'
    && typeof value.fileName === 'string'
    && typeof value.bytes === 'number'
}

/** Parse one DaSiWa timeline_data string while preserving unknown compatible fields. */
export function parseMiniMaxH3DirectorTimeline(value: unknown): { timeline: MiniMaxH3DirectorTimeline; error: string | null } {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { timeline: structuredClone(DEFAULT_TIMELINE), error: null }
  }

  try {
    const parsed = JSON.parse(value) as unknown
    if (!isRecord(parsed)) {
      return { timeline: structuredClone(DEFAULT_TIMELINE), error: 'timeline_data must contain an object' }
    }

    const items = Array.isArray(parsed.items)
      ? parsed.items.filter(isTimelineItem).map((item, index) => ({
          ...item,
          enabled: item.enabled !== false,
          order: asFiniteNumber(item.order, index),
          slot: asFiniteNumber(item.slot, index),
          start: asFiniteNumber(item.start, 0),
          duration: asFiniteNumber(item.duration, item.type === 'image' ? 1 : 2),
        }))
      : []
    const promptBlocks = Array.isArray(parsed.prompt_blocks)
      ? parsed.prompt_blocks.filter(isRecord).map((block, index) => ({
          id: typeof block.id === 'string' ? block.id : `block-${index}`,
          text: typeof block.text === 'string' ? block.text : '',
          enabled: block.enabled !== false,
          start: asFiniteNumber(block.start, 0),
          duration: asFiniteNumber(block.duration, 1),
          order: asFiniteNumber(block.order, index),
        }))
      : []

    const { builder_state: rawBuilderState, refmods: rawRefmods, ...timelineSource } = parsed
    const resolution = normalizeMiniMaxH3DirectorResolution(parsed.resolution)
    const postprocess = normalizeMiniMaxH3DirectorPostprocess(parsed.postprocess)
    return {
      timeline: {
        ...timelineSource,
        version: 1,
        items,
        prompt_blocks: promptBlocks,
        resolution,
        postprocess,
        ...(Array.isArray(rawRefmods) ? { refmods: normalizeMiniMaxH3RefModRows(rawRefmods) } : {}),
        ...(isRecord(rawBuilderState) ? { builder_state: rawBuilderState } : {}),
      },
      error: null,
    }
  } catch (error) {
    return {
      timeline: structuredClone(DEFAULT_TIMELINE),
      error: error instanceof Error ? error.message : 'Invalid timeline_data JSON',
    }
  }
}

/** Read the CoNAI-only asset references attached to one Director node draft. */
export function getMiniMaxH3DirectorAssets(value: unknown) {
  if (!isRecord(value) || !isRecord(value[MINIMAX_H3_DIRECTOR_META_KEY])) {
    return {}
  }

  const rawAssets = (value[MINIMAX_H3_DIRECTOR_META_KEY] as Record<string, unknown>).assets
  if (!isRecord(rawAssets)) {
    return {}
  }

  return Object.fromEntries(Object.entries(rawAssets).filter((entry): entry is [string, WorkflowInputAssetRef] => isWorkflowInputAssetRef(entry[1])))
}

/**
 * A Director asset: a workflow input upload, or one of a RefMod entry's own source copies (only inside the RefMod entry
 * editor; it never enters a run).
 */
export type MiniMaxH3DirectorAssetRef = WorkflowInputAssetRef | RefModEntryFileRef | LibraryMediaAssetRef

/**
 * A CoNAI library image or video by hash: how Video Canvas and MCP runs attach media, so a record loaded from history
 * carries it. Shown from the library and sent as it is (the server uploads it for the run); never deleted here.
 */
export type LibraryMediaAssetRef = { composite_hash: string; id?: undefined; fileName?: undefined }

export function isLibraryMediaAssetRef(value: unknown): value is LibraryMediaAssetRef {
  return isRecord(value) && value.__ref === undefined && typeof value.composite_hash === 'string' && value.composite_hash !== ''
}

/** Every asset of a Director draft, RefMod entry files included: edits keep them; deletions go to input uploads only. */
export function getMiniMaxH3DirectorAssetRefs(value: unknown): Record<string, MiniMaxH3DirectorAssetRef> {
  if (!isRecord(value) || !isRecord(value[MINIMAX_H3_DIRECTOR_META_KEY])) {
    return {}
  }

  const rawAssets = (value[MINIMAX_H3_DIRECTOR_META_KEY] as Record<string, unknown>).assets
  if (!isRecord(rawAssets)) {
    return {}
  }

  return Object.fromEntries(Object.entries(rawAssets).filter((entry): entry is [string, MiniMaxH3DirectorAssetRef] => isWorkflowInputAssetRef(entry[1]) || isRefModEntryFileRef(entry[1]) || isLibraryMediaAssetRef(entry[1])))
}

/** The media URL of a Director asset of either kind. */
export function buildMiniMaxH3DirectorAssetUrl(asset: MiniMaxH3DirectorAssetRef) {
  if (isLibraryMediaAssetRef(asset)) return buildApiUrl(`/api/images/${asset.composite_hash}/file`)
  return isRefModEntryFileRef(asset) ? refModEntryFileUrl(asset.entryId, asset.id) : buildWorkflowInputAssetUrl(asset)
}

/** Normalize visible Director inputs without discarding model links or unknown workflow values. */
export function normalizeMiniMaxH3DirectorNodeValue(value: unknown): Record<string, unknown> & {
  mode: MiniMaxH3DirectorMode | MiniMaxH3DirectorInputLink
  prompt: string | MiniMaxH3DirectorInputLink
  width: number | MiniMaxH3DirectorInputLink
  height: number | MiniMaxH3DirectorInputLink
  duration: number | MiniMaxH3DirectorInputLink
  frame_rate: number | MiniMaxH3DirectorInputLink
  ref_image_size: 'match' | 'max' | MiniMaxH3DirectorInputLink
  timeline_data: string | MiniMaxH3DirectorInputLink
  builder_state: string | MiniMaxH3DirectorInputLink
} {
  const source = isRecord(value) ? value : {}
  return {
    ...source,
    mode: isMiniMaxH3DirectorInputLink(source.mode) ? source.mode : isMiniMaxH3DirectorMode(source.mode) ? source.mode : 'FL2VA',
    prompt: isMiniMaxH3DirectorInputLink(source.prompt) ? source.prompt : typeof source.prompt === 'string' ? source.prompt : '',
    width: isMiniMaxH3DirectorInputLink(source.width) ? source.width : asFiniteNumber(source.width, 1344),
    height: isMiniMaxH3DirectorInputLink(source.height) ? source.height : asFiniteNumber(source.height, 768),
    duration: isMiniMaxH3DirectorInputLink(source.duration) ? source.duration : asFiniteNumber(source.duration, 5),
    frame_rate: isMiniMaxH3DirectorInputLink(source.frame_rate) ? source.frame_rate : asFiniteNumber(source.frame_rate, 24),
    ref_image_size: isMiniMaxH3DirectorInputLink(source.ref_image_size) ? source.ref_image_size : source.ref_image_size === 'max' ? 'max' : 'match',
    timeline_data: isMiniMaxH3DirectorInputLink(source.timeline_data)
      ? source.timeline_data
      : typeof source.timeline_data === 'string'
        ? source.timeline_data
        : JSON.stringify(DEFAULT_TIMELINE),
    builder_state: isMiniMaxH3DirectorInputLink(source.builder_state)
      ? source.builder_state
      : typeof source.builder_state === 'string'
        ? source.builder_state
        : '',
  }
}

/** Rebuild attached prompt blocks in the exact order consumed by the DaSiWa node. */
export function syncMiniMaxH3DirectorPromptBlocks(timeline: MiniMaxH3DirectorTimeline): MiniMaxH3DirectorTimeline {
  const items = timeline.items.map((item, index) => ({ ...item, order: index }))
  const promptBlocks = items
    .filter((item) => String(item.prompt ?? '').trim().length > 0)
    .map((item, index) => ({
      id: `attached-${item.id}`,
      text: String(item.prompt).trim(),
      enabled: item.enabled !== false,
      start: asFiniteNumber(item.start, 0),
      duration: asFiniteNumber(item.duration, 1),
      order: index,
    }))

  return {
    ...timeline,
    version: 1,
    items,
    prompt_blocks: promptBlocks,
  }
}

/** Build a new Director node value while retaining original MODEL links and unknown inputs. */
export function buildMiniMaxH3DirectorNodeValue(
  currentValue: unknown,
  inputPatch: Record<string, unknown>,
  timeline?: MiniMaxH3DirectorTimeline,
  assets?: Record<string, MiniMaxH3DirectorAssetRef>,
  builderState?: MiniMaxH3DirectorBuilderState,
): Record<string, unknown> {
  const current = normalizeMiniMaxH3DirectorNodeValue(currentValue)
  const currentMeta = isRecord(current[MINIMAX_H3_DIRECTOR_META_KEY]) ? current[MINIMAX_H3_DIRECTOR_META_KEY] : {}
  const nextModeValue = inputPatch.mode ?? current.mode
  const nextMode = isMiniMaxH3DirectorMode(nextModeValue)
    ? nextModeValue
    : builderState?.mode ?? 'FL2VA'
  const nextDurationValue = inputPatch.duration ?? current.duration
  const nextDuration = isMiniMaxH3DirectorInputLink(nextDurationValue)
    ? builderState?.duration ?? 5
    : asFiniteNumber(nextDurationValue, 5)
  const currentTimeline = isMiniMaxH3DirectorInputLink(current.timeline_data)
    ? structuredClone(DEFAULT_TIMELINE)
    : parseMiniMaxH3DirectorTimeline(current.timeline_data).timeline
  const nextTimeline = timeline ? syncMiniMaxH3DirectorPromptBlocks(timeline) : currentTimeline
  const nextPrompt = inputPatch.prompt ?? current.prompt
  const normalizedBuilder = normalizeMiniMaxH3DirectorBuilderState(
    builderState
      ?? ('builder_state' in inputPatch ? inputPatch.builder_state : null)
      ?? (isMiniMaxH3DirectorInputLink(current.builder_state) ? null : current.builder_state),
    nextTimeline,
    nextMode,
    nextDuration,
    isMiniMaxH3DirectorInputLink(nextPrompt) ? '' : nextPrompt,
  )
  const timelineData = isMiniMaxH3DirectorInputLink(current.timeline_data) && !timeline
    ? current.timeline_data
    : JSON.stringify({ ...nextTimeline, builder_state: normalizedBuilder })
  const builderStateValue = isMiniMaxH3DirectorInputLink(current.builder_state) && !builderState && !('builder_state' in inputPatch)
    ? current.builder_state
    : JSON.stringify(normalizedBuilder)
  const promptValue = isMiniMaxH3DirectorInputLink(nextPrompt)
    ? nextPrompt
    : buildMiniMaxH3DirectorPrompt(normalizedBuilder)
  const canvasPatch = timeline && nextTimeline.resolution
    ? (() => {
        const [width, height] = resolveMiniMaxH3DirectorCanvas(nextTimeline)
        return { width, height }
      })()
    : {}

  return {
    ...current,
    ...canvasPatch,
    ...inputPatch,
    prompt: promptValue,
    timeline_data: timelineData,
    builder_state: builderStateValue,
    [MINIMAX_H3_DIRECTOR_META_KEY]: {
      ...currentMeta,
      assets: assets ?? getMiniMaxH3DirectorAssetRefs(current),
    },
  }
}

/** Return items that the DaSiWa backend will consume for the selected mode. */
export function getMiniMaxH3DirectorActiveItems(value: unknown) {
  const nodeValue = normalizeMiniMaxH3DirectorNodeValue(value)
  if (isMiniMaxH3DirectorInputLink(nodeValue.timeline_data)) {
    return []
  }
  const items = parseMiniMaxH3DirectorTimeline(nodeValue.timeline_data).timeline.items
    .filter((item) => item.enabled !== false)
    .sort((left, right) => left.order - right.order)

  if (isMiniMaxH3DirectorInputLink(nodeValue.mode) || nodeValue.mode === 'REF2VA') {
    return items
  }
  if (nodeValue.mode === 'T2VA') {
    return []
  }
  if (nodeValue.mode === 'Image Inpaint') {
    return items.filter((item) => item.type === 'image').slice(0, 1)
  }
  const hasClosingFrame = items.some((item) => item.type === 'image' && item.slot === 1)
  const frameSlots = nodeValue.mode === 'I2VA' ? [0] : nodeValue.mode === 'L2VA' ? [hasClosingFrame ? 1 : 0] : [0, 1]
  return items
    .filter((item) => item.type === 'image' && frameSlots.includes(item.slot))
    .sort((left, right) => left.slot - right.slot)
    .slice(0, frameSlots.length)
}

function getSelectedDuration(item: MiniMaxH3DirectorTimelineItem) {
  if (item.type === 'image') {
    return 0
  }

  const trimStart = asFiniteNumber(item.trim_start, 0)
  const trimEnd = item.trim_end == null ? asFiniteNumber(item.source_duration, item.duration) : asFiniteNumber(item.trim_end, item.duration)
  return trimEnd - trimStart
}

function toRefModIssue(issue: MiniMaxH3RefModIssue): MiniMaxH3DirectorIssue {
  switch (issue.code) {
    case 'too-many-rows':
      return { code: 'refmod-too-many-rows', field: 'timeline', ko: `RefMod는 최대 ${issue.max}개까지 사용할 수 있어.`, en: `At most ${issue.max} RefMods can be used.` }
    case 'invalid-slot':
      return { code: `refmod-invalid-slot-${String(issue.slot)}`, field: 'timeline', ko: 'RefMod 슬롯은 1~8 정수여야 해.', en: 'RefMod slots must be integers from 1 to 8.' }
    case 'duplicate-slot':
      return { code: `refmod-duplicate-slot-${issue.slot}`, field: 'timeline', ko: `RefMod ${issue.slot} 슬롯이 중복됐어.`, en: `RefMod slot ${issue.slot} is used more than once.` }
    case 'missing-name':
      return { code: `refmod-missing-name-${issue.slot}`, field: 'timeline', ko: `RefMod ${issue.slot}에 사용할 RefMod를 골라줘.`, en: `Choose a RefMod for slot ${issue.slot}.` }
    case 'invalid-strength':
      return { code: `refmod-invalid-strength-${issue.slot}`, field: 'timeline', ko: `RefMod ${issue.slot} 강도는 0~1 범위여야 해.`, en: `RefMod ${issue.slot} strength must be from 0 to 1.` }
  }
}

export type MiniMaxH3DirectorValidationOptions = {
  /** The workflow only saves a RefMod (DaSiWa export node), so the Director runs without a connected model. */
  refModExportOnly?: boolean
}

/** Validate Director inputs against the current DaSiWa Director contract. */
export function validateMiniMaxH3DirectorNodeValue(value: unknown, options: MiniMaxH3DirectorValidationOptions = {}): MiniMaxH3DirectorIssue[] {
  const nodeValue = normalizeMiniMaxH3DirectorNodeValue(value)
  const issues: MiniMaxH3DirectorIssue[] = []
  const timelineLinked = isMiniMaxH3DirectorInputLink(nodeValue.timeline_data)

  if (!isMiniMaxH3DirectorInputLink(nodeValue.duration) && (
    !Number.isInteger(nodeValue.duration)
    || nodeValue.duration < MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS
    || nodeValue.duration > MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS
  )) {
    issues.push({ code: 'duration-range', field: 'duration', ko: '영상 길이는 1~60초 정수여야 해.', en: 'Duration must be an integer from 1 to 60 seconds.' })
  }

  if (!isMiniMaxH3DirectorInputLink(nodeValue.frame_rate) && (
    nodeValue.frame_rate < MINIMAX_H3_DIRECTOR_FRAME_RATE_MIN
    || nodeValue.frame_rate > MINIMAX_H3_DIRECTOR_FRAME_RATE_MAX
  )) {
    issues.push({ code: 'frame-rate-range', field: 'frame_rate', ko: '프레임 레이트는 0.1~240 범위여야 해.', en: 'Frame rate must be from 0.1 to 240.' })
  }

  const staticMode = isMiniMaxH3DirectorInputLink(nodeValue.mode) ? null : nodeValue.mode
  const selectedModelInput = staticMode === 'REF2VA' ? nodeValue.ref2va_model : staticMode ? nodeValue.fl2va_model : null
  if (staticMode && !options.refModExportOnly && !isMiniMaxH3DirectorInputLink(selectedModelInput)) {
    issues.push({
      code: 'selected-model-connection',
      ko: `워크플로 수정 필요: ${nodeValue.mode} 모델 연결이 없어.`,
      en: `Workflow update required: the ${nodeValue.mode} model is not connected.`,
    })
  }

  if (timelineLinked) {
    return issues
  }

  const parsedTimeline = parseMiniMaxH3DirectorTimeline(nodeValue.timeline_data)
  if (parsedTimeline.error) {
    issues.push({ code: 'timeline-json', field: 'timeline', ko: '타임라인 데이터가 올바른 JSON이 아니야.', en: 'Timeline data is not valid JSON.' })
    return issues
  }

  const activeItems = getMiniMaxH3DirectorActiveItems(nodeValue)
  for (const item of activeItems) {
    if (!item.value.trim()) {
      issues.push({ code: 'missing-value', itemId: item.id, ko: '참조 미디어 파일이 비어 있어.', en: 'A reference media file is missing.' })
    }
  }

  if (staticMode && !isMiniMaxH3DirectorInputLink(nodeValue.builder_state)) {
    const builderRaw = nodeValue.builder_state.trim()
    let builder: unknown = parsedTimeline.timeline.builder_state
    if (builderRaw) {
      try {
        builder = JSON.parse(builderRaw)
        if (!isRecord(builder)) throw new Error('builder_state must contain an object')
      } catch {
        builder = null
        issues.push({ code: 'builder-json', field: 'prompt', ko: '프롬프트 빌더 데이터가 올바른 JSON이 아니야.', en: 'Prompt builder data is not valid JSON.' })
      }
    }
    const unresolvedRefModSlots = findUnresolvedMiniMaxH3RefModSlots({
      mode: staticMode,
      prompt: nodeValue.prompt,
      builder,
      continuity: parsedTimeline.timeline.continuity,
      refmods: parsedTimeline.timeline.refmods ?? [],
    })
    for (const slot of unresolvedRefModSlots) {
      issues.push({
        code: `refmod-unresolved-tag-${slot}`,
        field: 'prompt',
        ko: `프롬프트에 <RefMod ${slot}> 태그가 있는데 활성 RefMod ${slot}이 없어. RefMod를 고르거나 태그를 지워줘.`,
        en: `The prompt uses <RefMod ${slot}> but no active RefMod is in slot ${slot}. Select one or remove the tag.`,
      })
    }
  }

  if (staticMode === 'Image Inpaint') {
    const enabledItems = parsedTimeline.timeline.items.filter((item) => item.enabled !== false)
    const imageItems = enabledItems.filter((item) => item.type === 'image')
    if (imageItems.length !== 1) {
      issues.push({ code: 'inpaint-image-count', field: 'timeline', ko: 'Image Inpaint에는 활성 이미지가 정확히 1개 필요해.', en: 'Image Inpaint requires exactly one enabled image.' })
    }
    for (const item of enabledItems.filter((item) => item.type !== 'image')) {
      issues.push({ code: 'inpaint-media-type', itemId: item.id, ko: 'Image Inpaint에서는 영상·오디오 참조를 사용할 수 없어.', en: 'Image Inpaint does not support video or audio references.' })
    }
    return issues
  }

  if (staticMode === null || staticMode !== 'REF2VA') {
    return issues
  }

  issues.push(...validateMiniMaxH3RefModRows(parsedTimeline.timeline.refmods ?? []).map(toRefModIssue))

  const imageItems = activeItems.filter((item) => item.type === 'image')
  const videoItems = activeItems.filter((item) => item.type === 'video')
  const audioItems = activeItems.filter((item) => item.type === 'audio')
  const visualVideos = videoItems.filter((item) => item.media_mode !== 'audio')
  const embeddedAudioVideos = videoItems.filter(hasMiniMaxDirectorAudio)
  const audioReferenceCount = audioItems.length + embeddedAudioVideos.length
  const visualReferenceCount = imageItems.length + visualVideos.length

  if (imageItems.length > 9) {
    issues.push({ code: 'image-count', ko: 'REF2VA 이미지는 최대 9개까지 사용할 수 있어.', en: 'REF2VA supports at most nine images.' })
  }
  if (visualVideos.length > 3) {
    issues.push({ code: 'video-count', ko: 'REF2VA 영상 참조는 최대 3개까지 사용할 수 있어.', en: 'REF2VA supports at most three video references.' })
  }
  if (audioReferenceCount > 3) {
    issues.push({ code: 'audio-count', ko: 'REF2VA 오디오 참조는 최대 3개까지 사용할 수 있어.', en: 'REF2VA supports at most three audio references.' })
  }
  if (imageItems.length + visualVideos.length + audioReferenceCount > 12) {
    issues.push({ code: 'reference-count', ko: 'REF2VA 참조는 합계 12개를 넘을 수 없어.', en: 'REF2VA supports at most 12 references in total.' })
  }
  if (audioReferenceCount > 0 && visualReferenceCount === 0) {
    issues.push({ code: 'audio-needs-visual', ko: '오디오 참조에는 이미지 또는 영상 참조가 하나 이상 필요해.', en: 'Audio references require at least one image or visual video reference.' })
  }

  let videoDurationTotal = 0
  let audioDurationTotal = 0
  for (const item of [...videoItems, ...audioItems]) {
    const selectedDuration = getSelectedDuration(item)
    if (selectedDuration < 2 || selectedDuration > 15) {
      issues.push({ code: 'media-duration', itemId: item.id, ko: '영상·오디오 참조 구간은 2~15초여야 해.', en: 'Video and audio reference ranges must be from 2 to 15 seconds.' })
    }
    if (item.type === 'video' && item.media_mode !== 'audio') {
      videoDurationTotal += selectedDuration
    }
    if (hasMiniMaxDirectorAudio(item)) {
      audioDurationTotal += selectedDuration
    }
  }
  if (videoDurationTotal > 15) {
    issues.push({ code: 'video-duration-total', ko: '영상 참조 구간 합계는 15초를 넘을 수 없어.', en: 'Total video reference duration cannot exceed 15 seconds.' })
  }
  if (audioDurationTotal > 15) {
    issues.push({ code: 'audio-duration-total', ko: '오디오 참조 구간 합계는 15초를 넘을 수 없어.', en: 'Total audio reference duration cannot exceed 15 seconds.' })
  }

  return issues
}

/** Infer the Director reference type from browser MIME metadata and filename. */
export function inferMiniMaxH3DirectorMediaType(file: Pick<File, 'name' | 'type'>): MiniMaxH3DirectorMediaType | null {
  if (file.type.startsWith('image/')) return 'image'
  if (file.type.startsWith('video/')) return 'video'
  if (file.type.startsWith('audio/')) return 'audio'
  const extension = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (IMAGE_EXTENSIONS.has(extension)) return 'image'
  if (VIDEO_EXTENSIONS.has(extension)) return 'video'
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio'
  return null
}

/** Allocate a collision-resistant timeline item id without exposing local paths. */
export function createMiniMaxH3DirectorItemId(type: MiniMaxH3DirectorMediaType) {
  const suffix = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `${type}-${suffix}`
}

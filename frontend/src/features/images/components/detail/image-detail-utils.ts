import type { ImageRecord } from '@/types/image'
import type { TranslationInput } from '@/i18n'
import type { SimilaritySettings } from '@conai/shared'
import { formatPromptTagCopyText, parseTaglistTokens } from '@/components/common/tag-result-utils'
import { buildImageDownloadUrl } from '@/lib/api-images'
import { getImageListMediaKind, getImageListPreviewUrl } from '@/features/images/components/image-list/image-list-utils'
import { parseServerDate } from '@/lib/server-time'

export function getDownloadName(path?: string | null, compositeHash?: string | null) {
  if (path) {
    const normalized = path.replace(/\\/g, '/')
    const name = normalized.split('/').at(-1)
    if (name) return name
  }

  return compositeHash ? `${compositeHash}.png` : 'image'
}

const AI_TOOL_LABELS: Record<string, string> = { openai: 'OpenAI Image API', gemini: 'Gemini Image API', codex: 'Codex' }

/** The tool that made an image, readable (`openai` → OpenAI Image API, others as stored); null when unknown. */
export function formatImageAiTool(tool?: string | null) {
  const value = tool?.trim()
  if (!value || value.toLowerCase() === 'unknown') return null
  return AI_TOOL_LABELS[value.toLowerCase()] ?? value
}

/** File format from the MIME type (`image/png` → PNG), else from the file extension. */
export function formatImageFileFormat(mimeType?: string | null, path?: string | null) {
  const format = mimeType?.split('/')[1]?.split(/[;+]/)[0] || (path ? /\.([a-z0-9]+)$/i.exec(path)?.[1] : undefined)
  return format ? format.toUpperCase() : null
}

/** Parse a server timestamp; SQLite `YYYY-MM-DD HH:MM:SS` values are UTC without a zone suffix. */
export function parseImageTimestamp(value?: string | null) {
  if (!value) return null
  const date = parseServerDate(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export type ImageDetailRenderMode = 'thumbnail' | 'original'

export const IMAGE_DETAIL_RENDER_MODE_STORAGE_KEY = 'conai:image-detail:render-mode'

export function loadImageDetailRenderMode(): ImageDetailRenderMode {
  if (typeof window === 'undefined') {
    return 'thumbnail'
  }

  return window.localStorage.getItem(IMAGE_DETAIL_RENDER_MODE_STORAGE_KEY) === 'original' ? 'original' : 'thumbnail'
}

export function persistImageDetailRenderMode(mode: ImageDetailRenderMode) {
  if (typeof window === 'undefined') {
    return
  }

  window.localStorage.setItem(IMAGE_DETAIL_RENDER_MODE_STORAGE_KEY, mode)
}

export function getNextImageDetailRenderMode(mode: ImageDetailRenderMode): ImageDetailRenderMode {
  return mode === 'original' ? 'thumbnail' : 'original'
}

export function canToggleImageDetailRenderMode(image?: ImageRecord | null) {
  if (!image) {
    return false
  }

  if (getImageListMediaKind(image) !== 'image') {
    return false
  }

  return Boolean(image.thumbnail_url && image.image_url && image.thumbnail_url !== image.image_url)
}

/** Build the in-app render URL for the main detail media view. Still images can honor thumbnail/original mode, while GIF/video ignore it. */
export function getImageDetailRenderUrl(image?: ImageRecord | null, preferredMode: ImageDetailRenderMode = 'thumbnail') {
  if (!image) {
    return null
  }

  if (getImageListMediaKind(image) !== 'image') {
    return getImageListPreviewUrl(image)
  }

  if (preferredMode === 'original') {
    return image.image_url || image.thumbnail_url || null
  }

  return image.thumbnail_url || image.image_url || null
}

/** Build the original-file download URL for the detail header actions. */
export function getImageDetailDownloadUrl(image?: ImageRecord | null) {
  if (!image) {
    return null
  }

  if (image.generation_history_id && image.detail_url) {
    return image.image_url || image.thumbnail_url || null
  }

  if (image.composite_hash) {
    return buildImageDownloadUrl(image.composite_hash, 'original')
  }

  return image.image_url || image.thumbnail_url || null
}

export const SIMILARITY_RESULT_ROW_MIN = 1
export const SIMILARITY_RESULT_ROW_MAX = 12
export const SIMILARITY_RESULT_ROW_DEFAULT = 2

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export function normalizeSimilarityResultRows(value?: number | null) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return SIMILARITY_RESULT_ROW_DEFAULT
  }

  const rounded = Math.round(value)
  if (rounded === 24 || rounded === 60) {
    return SIMILARITY_RESULT_ROW_DEFAULT
  }

  return clamp(rounded, SIMILARITY_RESULT_ROW_MIN, SIMILARITY_RESULT_ROW_MAX)
}

export function resolveSimilarityResultLimit(rowCount: number | null | undefined, columnCount: number) {
  return normalizeSimilarityResultRows(rowCount) * clamp(Math.round(columnCount), 1, 6)
}

export function getValidImageRecords(images: ImageRecord[]) {
  return images.filter((image) => typeof image.composite_hash === 'string' && image.composite_hash.length > 0)
}

export interface SimilaritySettingsDraft {
  detailSimilarThreshold: number
  detailSimilarLimit: number
  detailSimilarIncludeColorSimilarity: boolean
  detailSimilarWeights: SimilaritySettings['detailSimilarWeights']
  detailSimilarThresholds: SimilaritySettings['detailSimilarThresholds']
  detailSimilarUseMetadataFilter: boolean
  detailSimilarSortBy: SimilaritySettings['detailSimilarSortBy']
  detailSimilarSortOrder: SimilaritySettings['detailSimilarSortOrder']
}

export interface PromptSimilaritySettingsDraft {
  resultLimit: number
  combinedThreshold: number
  weights: {
    positive: number
    negative: number
    auto: number
  }
  fieldThresholds: {
    positive: number
    negative: number
    auto: number
  }
}

export interface ImageGenerationParamItem {
  id: string
  label: string
  value: string
}

function getSortedTagEntries(scores?: Record<string, number> | null) {
  return Object.entries(scores ?? {}).sort(([, left], [, right]) => right - left)
}

function formatMetadataScalar(value?: string | number | null) {
  if (value === null || value === undefined || value === '') {
    return null
  }

  return String(value)
}

/** Build generation-parameter display items from one image record. */
export function getImageGenerationParamItems(image: ImageRecord, t: (input: TranslationInput) => string): ImageGenerationParamItem[] {
  const generationParams = image.ai_metadata?.generation_params

  return [
    { id: 'steps', label: t({ ko: '스텝', en: 'Steps' }), value: formatMetadataScalar(generationParams?.steps) },
    { id: 'cfg-scale', label: t({ ko: 'CFG 스케일', en: 'CFG scale' }), value: formatMetadataScalar(generationParams?.cfg_scale) },
    { id: 'sampler', label: t({ ko: '샘플러', en: 'Sampler' }), value: formatMetadataScalar(generationParams?.sampler) },
    { id: 'seed', label: t({ ko: '시드', en: 'Seed' }), value: formatMetadataScalar(generationParams?.seed) },
    { id: 'scheduler', label: t({ ko: '스케줄러', en: 'Scheduler' }), value: formatMetadataScalar(generationParams?.scheduler) },
  ]
    .filter((item): item is ImageGenerationParamItem => Boolean(item.value))
    .map((item) => ({ ...item, value: item.value as string }))
}

function getLegacyAutoTagTaglist(autoTags?: ImageRecord['auto_tags'] | null) {
  const value = (autoTags as Record<string, unknown> | null | undefined)?.taglist
  return typeof value === 'string' ? value : null
}

function getDisplayTags(taglist: string | null | undefined, fallbackEntries: Array<[string, number]>) {
  const parsedTags = parseTaglistTokens(taglist ?? undefined)
  return parsedTags.length > 0 ? parsedTags : fallbackEntries.map(([tag]) => tag)
}

/** Build extracted auto prompt content for the detail metadata card. */
export function getImageAutoPromptContent(image: ImageRecord) {
  const tagger = image.auto_tags?.tagger
  const ratingEntries = getSortedTagEntries(tagger?.rating ?? image.auto_tags?.rating)
  const characterEntries = getSortedTagEntries(tagger?.character ?? image.auto_tags?.character)
  const generalEntries = getSortedTagEntries(tagger?.general ?? image.auto_tags?.general)
  const generalTags = getDisplayTags(tagger?.taglist ?? getLegacyAutoTagTaglist(image.auto_tags), generalEntries)

  if (ratingEntries.length === 0 && characterEntries.length === 0 && generalEntries.length === 0) {
    return null
  }

  return {
    ratingEntries,
    characterEntries,
    generalTags,
    generalEntries,
  }
}

/** Build comma-separated auto prompt text so it can be pasted into generation inputs. */
export function getImageAutoPromptCopyText(image: ImageRecord) {
  const autoPromptContent = getImageAutoPromptContent(image)

  if (!autoPromptContent) {
    return ''
  }

  return formatPromptTagCopyText(autoPromptContent.generalTags)
}

/** Build extracted artist prompt tag data for the detail metadata card. */
export function getImageArtistPromptSection(image: ImageRecord) {
  const kaloscopeArtists = image.auto_tags?.kaloscope?.artists ?? image.auto_tags?.kaloscope?.artist
  const entries = getSortedTagEntries(kaloscopeArtists)

  if (entries.length === 0) {
    return null
  }

  return {
    tags: getDisplayTags(image.auto_tags?.kaloscope?.taglist, entries),
    entries,
  }
}

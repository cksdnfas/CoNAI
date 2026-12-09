import sharp from 'sharp'
import {
  GEMINI_SHUTDOWN_IMAGE_MODEL_IDS,
  IMAGE_API_DEFAULT_MODELS,
  canonicalizeGeminiImageModelId,
  getGeminiImageModelCapabilities,
  isGeminiImageModelVariant,
  type ImageApiProvider,
} from '@conai/shared'
import { decodeCodexImage } from '../codexImageInputs'
import { getImageApiKey, imageApiBaseUrl } from './imageApiKeys'
import { validateImageApiMediaInputs, type ImageApiGenerationRequest } from './imageApiRequest'

/** 4K/8K, high thinking, and multi-layer splits can take several minutes; docs recommend >= 300s. */
const REQUEST_TIMEOUT_MS = 8 * 60 * 1000
const LIST_TIMEOUT_MS = 15 * 1000
/** Gemini REST examples pin this revision; the request shape below follows it. */
const GEMINI_API_REVISION = '2026-05-20'

export type ImageApiOutputImage = {
  buffer: Buffer
  mimeType: string
}

export type ImageApiGroundingSource = {
  title?: string
  url: string
}

export type ImageApiGroundingMetadata = {
  queries: string[]
  sources: ImageApiGroundingSource[]
}

export type ImageApiResult = {
  /** Primary raster image (first output, or flattened PNG preview for `svg_layering`). */
  buffer: Buffer
  mimeType: string
  /** All raster images returned by the provider in output order (1 for standard gen, 3-6 for layer_decomposition, 1-14 for upscale). */
  images: ImageApiOutputImage[]
  /** Optional editable SVG markup returned alongside the PNG preview in `svg_layering`. */
  svg?: { buffer: Buffer; mimeType: 'image/svg+xml' }
  model: string
  /** Provider usage block as returned (token counts), kept in metadata for cost review. */
  usage?: unknown
  /** Text the model returned beside the image (Gemini) or its revised prompt (OpenAI), if any. */
  text?: string
  /** Sanitized Google Search grounding queries and citation URLs (http/https only). */
  grounding?: ImageApiGroundingMetadata
}

function sanitizeHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 2048) return null
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null
  } catch {
    return null
  }
}

function sanitizeGroundingText(value: unknown, maxLength = 200): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.replace(/\s+/g, ' ').trim()
  return trimmed ? trimmed.slice(0, maxLength) : undefined
}

/** Extracts deduplicated queries and safe http(s) citation URLs from Gemini Interactions API steps. */
export function extractGeminiGrounding(steps: unknown): ImageApiGroundingMetadata | undefined {
  if (!Array.isArray(steps)) return undefined
  const queries: string[] = []
  const seenQueries = new Set<string>()
  const sources: ImageApiGroundingSource[] = []
  const seenUrls = new Set<string>()

  const pushQuery = (value: unknown) => {
    const text = sanitizeGroundingText(value)
    if (!text || seenQueries.has(text) || queries.length >= 16) return
    seenQueries.add(text)
    queries.push(text)
  }
  const pushSource = (urlValue: unknown, titleValue?: unknown) => {
    const url = sanitizeHttpUrl(urlValue)
    if (!url || seenUrls.has(url) || sources.length >= 20) return
    seenUrls.add(url)
    const title = sanitizeGroundingText(titleValue)
    sources.push(title ? { title, url } : { url })
  }

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue
    const record = step as Record<string, unknown>
    if (record.type === 'google_search_call') {
      const args = record.arguments && typeof record.arguments === 'object' ? record.arguments as Record<string, unknown> : null
      for (const candidate of [record.queries, args?.queries]) {
        if (Array.isArray(candidate)) candidate.forEach(pushQuery)
      }
      pushQuery(record.query)
      pushQuery(args?.query)
    } else if (record.type === 'google_search_result') {
      for (const list of [record.result, record.results]) {
        if (!Array.isArray(list)) continue
        for (const item of list) {
          if (!item || typeof item !== 'object') continue
          const entry = item as Record<string, unknown>
          pushSource(entry.url ?? entry.uri, entry.title ?? entry.domain)
        }
      }
    } else if (record.type === 'model_output' && Array.isArray(record.content)) {
      for (const block of record.content) {
        if (!block || typeof block !== 'object') continue
        const annotations = (block as Record<string, unknown>).annotations
        if (!Array.isArray(annotations)) continue
        for (const annotation of annotations) {
          if (!annotation || typeof annotation !== 'object') continue
          const entry = annotation as Record<string, unknown>
          if (entry.type === 'url_citation' || typeof entry.url === 'string' || typeof entry.uri === 'string') {
            pushSource(entry.url ?? entry.uri, entry.title)
          }
        }
      }
    }
  }

  return queries.length > 0 || sources.length > 0 ? { queries, sources } : undefined
}

/** Reads and re-sanitizes stored `image_api_grounding` from a generation history metadata JSON string. */
export function parseImageApiGroundingMetadata(rawMetadata: string | null | undefined): ImageApiGroundingMetadata | undefined {
  if (!rawMetadata) return undefined
  try {
    const parsed = JSON.parse(rawMetadata) as Record<string, unknown> | null
    const raw = parsed && typeof parsed === 'object' ? parsed.image_api_grounding : null
    if (!raw || typeof raw !== 'object') return undefined
    const record = raw as Record<string, unknown>
    const queries = Array.isArray(record.queries)
      ? [...new Set(record.queries.map((item) => sanitizeGroundingText(item)).filter((item): item is string => Boolean(item)))].slice(0, 16)
      : []
    const seenUrls = new Set<string>()
    const sources: ImageApiGroundingSource[] = []
    if (Array.isArray(record.sources)) {
      for (const item of record.sources) {
        if (!item || typeof item !== 'object') continue
        const entry = item as Record<string, unknown>
        const url = sanitizeHttpUrl(entry.url)
        if (!url || seenUrls.has(url) || sources.length >= 20) continue
        seenUrls.add(url)
        const title = sanitizeGroundingText(entry.title)
        sources.push(title ? { title, url } : { url })
      }
    }
    return queries.length > 0 || sources.length > 0 ? { queries, sources } : undefined
  } catch {
    return undefined
  }
}

/** A failure the provider answered with: never auto-retried, since a resend may be billed again. */
export class ImageApiProviderError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message)
    this.name = 'ImageApiProviderError'
  }
}

function requireKey(provider: ImageApiProvider) {
  const key = getImageApiKey(provider)
  if (!key) throw new ImageApiProviderError(`${provider === 'openai' ? 'OpenAI' : 'Gemini'} API 키가 설정돼 있지 않아.`, 401, 'missing_key')
  return key
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readJson(response: Response, provider: ImageApiProvider): Promise<any> {
  const text = await response.text()
  let body: any = null
  try { body = text ? JSON.parse(text) : null } catch { body = null }
  if (!response.ok) {
    const error = body?.error
    const message = typeof error?.message === 'string' ? error.message : text.slice(0, 500) || response.statusText
    const code = typeof error?.code === 'string' ? error.code : typeof error?.status === 'string' ? error.status : null
    throw new ImageApiProviderError(`${provider === 'openai' ? 'OpenAI' : 'Gemini'} ${response.status}${code ? ` ${code}` : ''}: ${message}`, response.status, code)
  }
  if (!body || typeof body !== 'object') throw new ImageApiProviderError(`${provider} returned a non-JSON response`, response.status, null)
  return body
}

const OPENAI_MIME: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' }
const GEMINI_MIME: Record<string, string> = { png: 'image/png', jpeg: 'image/jpeg' }

async function generateOpenAi(request: ImageApiGenerationRequest, model: string, signal?: AbortSignal): Promise<ImageApiResult> {
  const key = requireKey('openai')
  const references = request.references ?? []
  const body: Record<string, unknown> = {
    model,
    prompt: request.prompt,
    n: 1,
    ...(request.size ? { size: request.size } : {}),
    ...(request.quality ? { quality: request.quality } : {}),
    ...(request.background ? { background: request.background } : {}),
    ...(request.output_format ? { output_format: request.output_format } : {}),
    // The edits endpoint takes the reference images; `image_url` accepts a base64 data URL.
    ...(references.length > 0 ? { images: references.map((reference) => ({ image_url: reference.data_url })) } : {}),
  }
  const response = await fetch(`${imageApiBaseUrl('openai')}/images/${references.length > 0 ? 'edits' : 'generations'}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: timeoutSignal(signal, REQUEST_TIMEOUT_MS),
  })
  const json = await readJson(response, 'openai')
  const image = Array.isArray(json.data) ? json.data.find((entry: any) => typeof entry?.b64_json === 'string') : null
  if (!image) throw new ImageApiProviderError('OpenAI returned no image', response.status, 'no_image')
  const format = typeof json.output_format === 'string' ? json.output_format : request.output_format ?? 'png'
  const buffer = Buffer.from(image.b64_json, 'base64')
  const mimeType = OPENAI_MIME[format] ?? 'image/png'
  return {
    buffer,
    mimeType,
    images: [{ buffer, mimeType }],
    model,
    usage: json.usage,
    text: typeof image.revised_prompt === 'string' ? image.revised_prompt : undefined,
  }
}

function encodeGeminiReferencePart(dataUrl: string, referenceType?: 'base_image' | 'mask') {
  const decoded = decodeCodexImage(dataUrl)
  return {
    type: 'image',
    mime_type: `image/${decoded.format}`,
    data: decoded.buffer.toString('base64'),
    ...(referenceType ? { annotations: [{ type: 'image_metadata', reference_type: referenceType }] } : {}),
  }
}

async function generateGemini(request: ImageApiGenerationRequest, model: string, signal?: AbortSignal): Promise<ImageApiResult> {
  const key = requireKey('gemini')
  try {
    await validateImageApiMediaInputs(request)
  } catch (error) {
    // Reject bad pixel inputs as 400 before hitting the paid API so the queue does not flag them as possibly billed.
    throw new ImageApiProviderError(error instanceof Error ? error.message : 'Invalid Gemini image input', 400, 'invalid_argument')
  }

  const task = request.task ?? 'generate'
  const caps = getGeminiImageModelCapabilities(model)
  const referenceParts = (request.references ?? []).map((reference) => encodeGeminiReferencePart(reference.data_url))

  let input: Array<Record<string, unknown>>
  if (task === 'upscale') {
    input = referenceParts
  } else if (task === 'mask_edit' && request.image && request.mask) {
    input = [
      encodeGeminiReferencePart(request.image, 'base_image'),
      encodeGeminiReferencePart(request.mask, 'mask'),
      ...referenceParts,
      { type: 'text', text: request.prompt },
    ]
  } else if (task === 'layer_decomposition') {
    input = [...referenceParts, { type: 'text', text: request.prompt }]
  } else {
    input = [{ type: 'text', text: request.prompt }, ...referenceParts]
  }

  const requestedMime = request.output_format ? GEMINI_MIME[request.output_format] : undefined
  const responseFormat: Record<string, unknown> = { type: 'image' }
  if (task !== 'upscale' && task !== 'mask_edit' && request.aspect_ratio) {
    responseFormat.aspect_ratio = request.aspect_ratio
  }
  if (request.image_size) {
    responseFormat.image_size = request.image_size
  } else if (task === 'upscale') {
    responseFormat.image_size = '2K'
  }
  if (task !== 'upscale' && task !== 'svg_layering' && task !== 'layer_decomposition' && caps.supportsBackground && request.background) {
    responseFormat.background = request.background
  }
  if (task === 'layer_decomposition' || task === 'mask_edit') {
    responseFormat.mime_type = 'image/png'
  } else if (task !== 'svg_layering' && requestedMime) {
    responseFormat.mime_type = requestedMime
  }

  const generationConfig: Record<string, unknown> = {}
  if (task === 'upscale') {
    generationConfig.image_config = { task: 'upscale' }
  } else if (task === 'svg_layering') {
    generationConfig.image_config = { task: 'svg_layering' }
  }
  if (task !== 'upscale' && request.thinking_level) {
    generationConfig.thinking_level = request.thinking_level
  }

  const tools = task !== 'upscale' && request.google_search === 'web'
    ? [{ type: 'google_search' }]
    : task !== 'upscale' && request.google_search === 'web_and_image'
      ? [{ type: 'google_search', search_types: ['web_search', 'image_search'] }]
      : undefined

  const body: Record<string, unknown> = {
    model,
    input,
    ...(tools ? { tools } : {}),
    ...(task === 'mask_edit' || task === 'svg_layering' ? { response_modalities: ['text', 'image'] } : {}),
    ...(Object.keys(generationConfig).length > 0 ? { generation_config: generationConfig } : {}),
    response_format: responseFormat,
  }

  const response = await fetch(`${imageApiBaseUrl('gemini')}/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json', 'Api-Revision': GEMINI_API_REVISION },
    body: JSON.stringify(body),
    signal: timeoutSignal(signal, REQUEST_TIMEOUT_MS),
  })
  const json = await readJson(response, 'gemini')
  if (json.status && json.status !== 'completed') {
    const error = Array.isArray(json.errors) ? json.errors[0] : null
    throw new ImageApiProviderError(`Gemini ${json.status}${error?.code ? ` ${error.code}` : ''}: ${error?.message ?? 'no image'}`, response.status, error?.code ?? json.status)
  }
  // Images and text sit in model_output steps; thought steps may carry interim images, so only model_output counts.
  const blocks = (Array.isArray(json.steps) ? json.steps : [])
    .filter((step: any) => step?.type === 'model_output')
    .flatMap((step: any) => Array.isArray(step.content) ? step.content : [])
  const imageBlocks = blocks.filter((block: any) => block?.type === 'image' && typeof block.data === 'string')

  let svg: { buffer: Buffer; mimeType: 'image/svg+xml' } | undefined
  const rasterImages: ImageApiOutputImage[] = []
  for (const block of imageBlocks) {
    const mimeType = typeof block.mime_type === 'string' && block.mime_type.trim() ? block.mime_type.trim() : 'image/png'
    const buffer = Buffer.from(block.data, 'base64')
    if (mimeType.toLowerCase().includes('svg')) {
      svg = { buffer, mimeType: 'image/svg+xml' }
    } else {
      rasterImages.push({ buffer, mimeType })
    }
  }

  if (rasterImages.length === 0 && svg) {
    // Defensive fallback if svg_layering returns SVG without a flattened PNG preview.
    const fallbackPng = await sharp(svg.buffer).png().toBuffer()
    rasterImages.push({ buffer: fallbackPng, mimeType: 'image/png' })
  }
  if (rasterImages.length === 0) throw new ImageApiProviderError('Gemini returned no image', response.status, 'no_image')

  const text = blocks.filter((block: any) => block?.type === 'text' && typeof block.text === 'string').map((block: any) => block.text).join('\n').trim()
  const grounding = extractGeminiGrounding(json.steps)
  return {
    buffer: rasterImages[0].buffer,
    mimeType: rasterImages[0].mimeType,
    images: rasterImages,
    ...(svg ? { svg } : {}),
    model,
    usage: json.usage,
    text: text || undefined,
    ...(grounding ? { grounding } : {}),
  }
}

export function resolveImageApiModel(request: Pick<ImageApiGenerationRequest, 'provider' | 'model'>) {
  return request.model?.trim() || IMAGE_API_DEFAULT_MODELS[request.provider][0].id
}

export function generateImageApiImage(request: ImageApiGenerationRequest, signal?: AbortSignal) {
  const model = resolveImageApiModel(request)
  return request.provider === 'openai' ? generateOpenAi(request, model, signal) : generateGemini(request, model, signal)
}

/** `listed`: present in the account's model list (absent when no list was read). */
export type ImageApiModelOption = { id: string; label: string; listed?: boolean }

function normalizeModelLabel(label: string): string {
  return label.trim().toLowerCase()
}

function mergeImageApiModelOptions(
  provider: ImageApiProvider,
  known: ReadonlyArray<ImageApiModelOption>,
  listed: ReadonlyArray<ImageApiModelOption>,
): ImageApiModelOption[] {
  const knownIds = new Set(known.map((model) => model.id))
  const listedIds = new Set(listed.map((model) => model.id))
  const activeCanonicalIds = new Set<string>(knownIds)
  const activeCanonicalLabels = new Set<string>(known.map((model) => normalizeModelLabel(model.label)))

  if (provider === 'gemini') {
    for (const model of listed) {
      if (!isGeminiImageModelVariant(model.id)) {
        activeCanonicalIds.add(model.id)
        activeCanonicalLabels.add(normalizeModelLabel(model.label))
      }
    }
  }

  const seenIds = new Set<string>(knownIds)
  const extras: ImageApiModelOption[] = []
  for (const model of listed) {
    if (seenIds.has(model.id)) continue
    if (provider === 'gemini') {
      if (GEMINI_SHUTDOWN_IMAGE_MODEL_IDS.has(model.id)) continue
      if (isGeminiImageModelVariant(model.id)) {
        const canonicalId = canonicalizeGeminiImageModelId(model.id)
        if (activeCanonicalIds.has(canonicalId) || activeCanonicalLabels.has(normalizeModelLabel(model.label))) {
          continue
        }
      }
    }
    seenIds.add(model.id)
    extras.push(model)
  }

  // A known model the account does not list is kept: the list may hide preview ids.
  const merged = [...known, ...extras].map((model) => ({ ...model, listed: listedIds.has(model.id) }))
  const labelCounts = new Map<string, number>()
  for (const model of merged) {
    const key = normalizeModelLabel(model.label)
    labelCounts.set(key, (labelCounts.get(key) ?? 0) + 1)
  }
  return merged.map((model) => {
    const collides = (labelCounts.get(normalizeModelLabel(model.label)) ?? 0) > 1
    if (!collides || knownIds.has(model.id) || model.label === model.id) return model
    return { ...model, label: `${model.label} (${model.id})` }
  })
}

/** The account's image models from the provider's model list. Also serves as the key check (401 throws). */
export async function listImageApiModels(provider: ImageApiProvider, apiKey = requireKey(provider)): Promise<ImageApiModelOption[]> {
  const known = new Map(IMAGE_API_DEFAULT_MODELS[provider].map((model) => [model.id, model.label]))
  if (provider === 'openai') {
    const response = await fetch(`${imageApiBaseUrl('openai')}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    })
    const json = await readJson(response, 'openai')
    const now = Date.now()
    const seen = new Set<string>()
    const models: ImageApiModelOption[] = []
    for (const model of Array.isArray(json.data) ? json.data : []) {
      const id = typeof model?.id === 'string' ? model.id.trim() : ''
      if (!id || seen.has(id) || !id.startsWith('gpt-image')) continue
      if (model.shutdown_date && Date.parse(model.shutdown_date) <= now) continue
      seen.add(id)
      models.push({ id, label: known.get(id) ?? id })
    }
    return models
  }
  const seen = new Set<string>()
  const models: ImageApiModelOption[] = []
  let pageToken = ''
  for (let page = 0; page < 5; page++) {
    const response = await fetch(`${imageApiBaseUrl('gemini')}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    })
    const json = await readJson(response, 'gemini')
    for (const model of Array.isArray(json.models) ? json.models : []) {
      const id = typeof model?.name === 'string' ? model.name.replace(/^models\//, '').trim() : ''
      if (!id || seen.has(id)) continue
      if ((id.includes('image') || id.includes('nano-banana')) && !id.startsWith('imagen') && !GEMINI_SHUTDOWN_IMAGE_MODEL_IDS.has(id)) {
        seen.add(id)
        const displayName = typeof model.displayName === 'string' && model.displayName.trim() ? model.displayName.trim() : id
        models.push({ id, label: known.get(id) ?? displayName })
      }
    }
    pageToken = typeof json.nextPageToken === 'string' ? json.nextPageToken : ''
    if (!pageToken) break
  }
  return models
}

const MODEL_OPTIONS_TTL_MS = 10 * 60 * 1000
const modelOptionsCache = new Map<ImageApiProvider, { value: ImageApiModelOption[]; expiresAt: number }>()

/** Known models first (default first), then any other image model the account lists. Falls back to the known list. */
export async function getImageApiModelOptions(provider: ImageApiProvider): Promise<ImageApiModelOption[]> {
  const cached = modelOptionsCache.get(provider)
  if (cached && cached.expiresAt > Date.now()) return cached.value
  const known = IMAGE_API_DEFAULT_MODELS[provider].map((model) => ({ ...model }))
  if (!getImageApiKey(provider)) return known
  try {
    const listed = await listImageApiModels(provider)
    const value = mergeImageApiModelOptions(provider, known, listed)
    modelOptionsCache.set(provider, { value, expiresAt: Date.now() + MODEL_OPTIONS_TTL_MS })
    return value
  } catch (error) {
    console.warn(`[ImageApi] ${provider} model list failed:`, error instanceof Error ? error.message : error)
    return known
  }
}

export function invalidateImageApiModelOptions(provider: ImageApiProvider) {
  modelOptionsCache.delete(provider)
}

import { IMAGE_API_DEFAULT_MODELS, type ImageApiProvider } from '@conai/shared'
import { decodeCodexImage } from '../codexImageInputs'
import { getImageApiKey, imageApiBaseUrl } from './imageApiKeys'
import type { ImageApiGenerationRequest } from './imageApiRequest'

const REQUEST_TIMEOUT_MS = 5 * 60 * 1000
const LIST_TIMEOUT_MS = 15 * 1000
/** Gemini REST examples pin this revision; the request shape below follows it. */
const GEMINI_API_REVISION = '2026-05-20'

export type ImageApiResult = {
  buffer: Buffer
  mimeType: string
  model: string
  /** Provider usage block as returned (token counts), kept in metadata for cost review. */
  usage?: unknown
  /** Text the model returned beside the image (Gemini) or its revised prompt (OpenAI), if any. */
  text?: string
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
  return {
    buffer: Buffer.from(image.b64_json, 'base64'),
    mimeType: OPENAI_MIME[format] ?? 'image/png',
    model,
    usage: json.usage,
    text: typeof image.revised_prompt === 'string' ? image.revised_prompt : undefined,
  }
}

async function generateGemini(request: ImageApiGenerationRequest, model: string, signal?: AbortSignal): Promise<ImageApiResult> {
  const key = requireKey('gemini')
  const input = [
    { type: 'text', text: request.prompt },
    ...(request.references ?? []).map((reference) => {
      const decoded = decodeCodexImage(reference.data_url)
      return { type: 'image', mime_type: `image/${decoded.format}`, data: decoded.buffer.toString('base64') }
    }),
  ]
  const responseFormat: Record<string, unknown> = {
    type: 'image',
    ...(request.aspect_ratio ? { aspect_ratio: request.aspect_ratio } : {}),
    ...(request.image_size ? { image_size: request.image_size } : {}),
  }
  const response = await fetch(`${imageApiBaseUrl('gemini')}/interactions`, {
    method: 'POST',
    headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json', 'Api-Revision': GEMINI_API_REVISION },
    body: JSON.stringify({ model, input, response_format: responseFormat }),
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
  const images = blocks.filter((block: any) => block?.type === 'image' && typeof block.data === 'string')
  const image = images[images.length - 1]
  if (!image) throw new ImageApiProviderError('Gemini returned no image', response.status, 'no_image')
  const text = blocks.filter((block: any) => block?.type === 'text' && typeof block.text === 'string').map((block: any) => block.text).join('\n').trim()
  return {
    buffer: Buffer.from(image.data, 'base64'),
    mimeType: typeof image.mime_type === 'string' ? image.mime_type : 'image/png',
    model,
    usage: json.usage,
    text: text || undefined,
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
    return (Array.isArray(json.data) ? json.data : [])
      .filter((model: any) => typeof model?.id === 'string' && model.id.startsWith('gpt-image')
        && !(model.shutdown_date && Date.parse(model.shutdown_date) <= now))
      .map((model: any) => ({ id: model.id, label: known.get(model.id) ?? model.id }))
  }
  const models: ImageApiModelOption[] = []
  let pageToken = ''
  for (let page = 0; page < 5; page++) {
    const response = await fetch(`${imageApiBaseUrl('gemini')}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, {
      headers: { 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    })
    const json = await readJson(response, 'gemini')
    for (const model of Array.isArray(json.models) ? json.models : []) {
      const id = typeof model?.name === 'string' ? model.name.replace(/^models\//, '') : ''
      if (id.includes('image') && !id.startsWith('imagen')) models.push({ id, label: known.get(id) ?? (typeof model.displayName === 'string' ? model.displayName : id) })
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
    const listedIds = new Set(listed.map((model) => model.id))
    // A known model the account does not list is kept: the list may hide preview ids.
    const value = [...known, ...listed.filter((model) => !known.some((entry) => entry.id === model.id))]
      .map((model) => ({ ...model, listed: listedIds.has(model.id) }))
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

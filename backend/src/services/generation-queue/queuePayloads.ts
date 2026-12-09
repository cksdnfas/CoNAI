import { WildcardService, type WildcardPromptKind } from '../wildcardService'
import { stripPromptPresetComments } from '../../utils/promptComments'
import type { GeneratedImageSaveOptions } from '../../utils/fileSaver'
import type { AIMetadata } from '../metadata/types'
import type { NAIMetadataInputParams } from '../../utils/nai/metadata'
import type { GenerationQueueJobRecord } from '../../types/generationQueue'
import type { CodexGenerationPayload } from '../codexGenerationExecutor'
import { hydrateQueueInputDataUrls } from './queueInputStore'
import { codexGenerationRequestSchema } from '../codexGenerationOptions'
import crypto from 'crypto'
import { parseImageApiGenerationRequest, type ImageApiGenerationRequest } from '../imageApi/imageApiRequest'
import { decodeCodexImage } from '../codexImageInputs'

export function parseStoredRequestPayload(record: GenerationQueueJobRecord) {
  try {
    const parsed = JSON.parse(record.request_payload) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Stored request payload must be an object')
    }

    return parsed as Record<string, unknown>
  } catch (error) {
    throw new Error(`Queue job ${record.id} has invalid request_payload: ${error instanceof Error ? error.message : 'unknown parse error'}`)
  }
}

export function resolveFailureMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Unknown queue execution error'
}

export function parseComfyQueuePayload(record: GenerationQueueJobRecord) {
  const payload = parseStoredRequestPayload(record)
  const promptData = payload.prompt_data
  if (!promptData || typeof promptData !== 'object' || Array.isArray(promptData)) {
    throw new Error(`Queue job ${record.id} is missing object request_payload.prompt_data for ComfyUI execution`)
  }

  const imageSaveOptions = payload.imageSaveOptions
  if (imageSaveOptions !== undefined && (!imageSaveOptions || typeof imageSaveOptions !== 'object' || Array.isArray(imageSaveOptions))) {
    throw new Error(`Queue job ${record.id} has invalid request_payload.imageSaveOptions`)
  }

  return {
    promptData: promptData as Record<string, any>,
    imageSaveOptions: imageSaveOptions as GeneratedImageSaveOptions | undefined,
    mcpImageGrant: payload.__conaiMcpImageGrant,
  }
}

export function parseNaiQueuePayload(record: GenerationQueueJobRecord) {
  const payload = parseStoredRequestPayload(record)
  return payload as unknown as NAIMetadataInputParams & { imageSaveOptions?: GeneratedImageSaveOptions }
}

function parseCodexWildcardText(value: unknown, promptKind: WildcardPromptKind = 'positive') {
  if (typeof value !== 'string') {
    return undefined
  }

  const trimmed = value.trim()
  if (!trimmed) {
    return undefined
  }

  return stripPromptPresetComments(WildcardService.parseWildcards(trimmed, 'codex', promptKind))
}

export function parseCodexQueuePayload(record: GenerationQueueJobRecord) {
  // Image inputs may be stored references (enqueue, or the startup backfill rewriting older rows); Codex reads strings.
  const payload = hydrateQueueInputDataUrls(parseStoredRequestPayload(record))
  const prompt = parseCodexWildcardText(payload.prompt)
  if (!prompt) {
    throw new Error(`Queue job ${record.id} is missing string request_payload.prompt for Codex execution`)
  }

  const imageSaveOptions = payload.imageSaveOptions
  if (imageSaveOptions !== undefined && (!imageSaveOptions || typeof imageSaveOptions !== 'object' || Array.isArray(imageSaveOptions))) {
    throw new Error(`Queue job ${record.id} has invalid request_payload.imageSaveOptions`)
  }

  const rawCountSource = payload.count ?? payload.n
  const rawCount = typeof rawCountSource === 'number' ? rawCountSource : Number(rawCountSource)
  const count = Number.isInteger(rawCount) ? Math.max(1, Math.min(rawCount, 4)) : 1
  const operation: CodexGenerationPayload['operation'] = payload.operation === 'edit' || payload.operation === 'infill' ? payload.operation : 'generate'
  const background: CodexGenerationPayload['background'] = payload.background === 'transparent' || payload.background === 'opaque' ? payload.background : 'auto'
  const outputFormat: CodexGenerationPayload['output_format'] = payload.output_format === 'jpeg' || payload.output_format === 'webp' ? payload.output_format : 'png'

  return {
    prompt,
    model: typeof payload.model === 'string' && payload.model.trim().length > 0 ? payload.model.trim() : undefined,
    negative_prompt: parseCodexWildcardText(payload.negative_prompt, 'negative'),
    size: typeof payload.size === 'string' && payload.size.trim().length > 0 ? payload.size.trim() : undefined,
    quality: typeof payload.quality === 'string' && payload.quality.trim().length > 0 ? payload.quality.trim() : undefined,
    background,
    output_format: outputFormat,
    count,
    operation,
    image: typeof payload.image === 'string' && payload.image.trim().length > 0 ? payload.image : undefined,
    mask: typeof payload.mask === 'string' && payload.mask.trim().length > 0 ? payload.mask : undefined,
    references: codexGenerationRequestSchema.shape.references.parse(payload.references),
    preserve: codexGenerationRequestSchema.shape.preserve.parse(payload.preserve),
    attachment_descriptors: payload.attachment_descriptors as CodexGenerationPayload['attachment_descriptors'],
    imageSaveOptions: imageSaveOptions as GeneratedImageSaveOptions | undefined,
  }
}

export function buildCodexMetadataPatch(payload: CodexGenerationPayload, outputIndex: number, totalCount: number, _lastMessage: string | null, actual?: { width: number; height: number }): Partial<AIMetadata> {
  const sizeMatch = typeof payload.size === 'string' ? /^(\d{1,5})x(\d{1,5})$/i.exec(payload.size.trim()) : null
  const width = sizeMatch ? Number(sizeMatch[1]) : undefined
  const height = sizeMatch ? Number(sizeMatch[2]) : undefined

  return {
    ai_tool: 'codex',
    software: 'Codex CLI',
    model: payload.model || 'codex',
    prompt: payload.prompt,
    positive_prompt: payload.prompt,
    negative_prompt: payload.negative_prompt,
    width: actual?.width,
    height: actual?.height,
    codex_requested_size: payload.size,
    codex_requested_width: width,
    codex_requested_height: height,
    codex_actual_width: actual?.width,
    codex_actual_height: actual?.height,
    codex_size_mismatch: actual && width && height ? width !== actual.width || height !== actual.height : undefined,
    codex_attachments: payload.attachment_descriptors,
    codex_preserve: payload.preserve,
    batch_size: totalCount,
    batch_index: outputIndex,
    codex_operation: payload.operation ?? 'generate',
    codex_quality: payload.quality,
    codex_background: payload.background,
    codex_output_format: payload.output_format,
  }
}

export function parseImageApiQueuePayload(record: GenerationQueueJobRecord) {
  const payload = hydrateQueueInputDataUrls(parseStoredRequestPayload(record))
  // Paid image APIs take natural-language prompts verbatim: never run Danbooru wildcard/weight/comment parsing.
  const prompt = typeof payload.prompt === 'string' ? payload.prompt.replace(/\u001E/g, '\n').trim() : ''
  const isGeminiUpscale = payload.provider === 'gemini' && payload.task === 'upscale'
  if (!prompt && !isGeminiUpscale) {
    throw new Error(`Queue job ${record.id} is missing string request_payload.prompt for image API execution`)
  }
  return parseImageApiGenerationRequest({ ...payload, prompt }) as ImageApiGenerationRequest & { imageSaveOptions?: GeneratedImageSaveOptions }
}

/**
 * The sent references for the history row (`image_api_references`), so they stay traceable once the request payload is
 * pruned: label, the library image each came from (already checked to exist) and the SHA-256 of the bytes sent.
 */
export function describeImageApiReferences(request: ImageApiGenerationRequest) {
  const base = request.image
    ? [{
      label: 'Base image',
      ...(request.image_source_composite_hash ? { source_composite_hash: request.image_source_composite_hash } : {}),
      sha256: crypto.createHash('sha256').update(decodeCodexImage(request.image).buffer).digest('hex'),
    }]
    : []
  return [
    ...base,
    ...(request.references ?? []).map((reference) => ({
      ...(reference.label ? { label: reference.label } : {}),
      ...(reference.source_composite_hash ? { source_composite_hash: reference.source_composite_hash } : {}),
      sha256: crypto.createHash('sha256').update(decodeCodexImage(reference.data_url).buffer).digest('hex'),
    })),
  ]
}

export function buildImageApiMetadataPatch(
  request: ImageApiGenerationRequest,
  result: { model: string; text?: string },
  actual: { width?: number; height?: number },
  output?: { index?: number; total?: number },
): Partial<AIMetadata> {
  return {
    ai_tool: request.provider,
    software: request.provider === 'openai' ? 'OpenAI Images API' : 'Gemini API',
    model: result.model,
    prompt: request.prompt,
    positive_prompt: request.prompt,
    width: actual.width,
    height: actual.height,
    image_api_provider: request.provider,
    image_api_task: request.task,
    image_api_reference_count: (request.references?.length ?? 0) + (request.image ? 1 : 0),
    image_api_size: request.size,
    image_api_quality: request.quality,
    image_api_background: request.background,
    image_api_output_format: request.output_format,
    image_api_aspect_ratio: request.aspect_ratio,
    image_api_image_size: request.image_size,
    image_api_thinking_level: request.thinking_level,
    image_api_google_search: request.google_search,
    ...(output && output.total && output.total > 1 ? { image_api_layer_index: output.index, image_api_output_count: output.total } : {}),
    image_api_text: result.text,
  }
}

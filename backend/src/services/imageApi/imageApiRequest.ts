import sharp, { type Metadata } from 'sharp'
import { z } from 'zod'
import {
  GEMINI_GOOGLE_SEARCH_MODES,
  GEMINI_IMAGE_ASPECT_RATIOS,
  GEMINI_IMAGE_SIZES,
  GEMINI_IMAGE_TASKS,
  GEMINI_THINKING_LEVELS,
  GEMINI_UPSCALE_SIZES,
  IMAGE_API_MAX_REFERENCES,
  IMAGE_API_OUTPUT_FORMATS,
  IMAGE_API_PROVIDERS,
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_QUALITIES,
  getGeminiImageModelCapabilities,
  isValidOpenAiImageSize,
  resolveGeminiImageModelId,
} from '@conai/shared'
import { decodeCodexImage } from '../codexImageInputs'
import { rawImageSaveFileName } from '../codexGenerationOptions'
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel'
import { MEDIA_HASH_PATTERN } from '../codex-chat/chatMediaLinks'

const MAX_TOTAL_REFERENCE_BYTES = 40 * 1024 * 1024
const UPSCALE_MAX_SIDE = 16_384
const UPSCALE_MIN_SIDE = 16
const UPSCALE_MAX_PIXELS = 8192 * 8192
const UPSCALE_8K_MIN_PATCHES = 2048
const UPSCALE_8K_MIN_LONG_SIDE = 4096
const MAX_ASPECT_RATIO = 8

/** Request contract shared by the UI queue API, MCP, chat and graph nodes. */
export const imageApiGenerationRequestSchema = z.object({
  provider: z.enum(IMAGE_API_PROVIDERS).describe('openai: OpenAI Images (gpt-image). gemini: Google Gemini image (Nano Banana).'),
  model: z.string().trim().max(200).regex(/^$|^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/).optional()
    .describe('Provider model id. Omit to use the provider default (see get_image_api_generation_options).'),
  task: z.enum(GEMINI_IMAGE_TASKS).optional()
    .describe('Gemini Nano Banana 3 task: generate (default), upscale (image-only 2K/4K/8K), mask_edit (hard binary PNG mask), layer_decomposition (3-6 RGBA PNG layers), svg_layering (editable SVG + PNG preview).'),
  prompt: z.string().trim().max(32000).optional()
    .describe('Natural-language image prompt; required except for Gemini task="upscale" (which must omit prompt).'),
  image: z.string().optional()
    .describe('Gemini mask_edit base image as a PNG/JPEG/WebP base64 data URL (10 MiB max).'),
  image_source_composite_hash: z.string().regex(MEDIA_HASH_PATTERN).optional()
    .describe('Library image `image` was taken from, kept on history for tracing.'),
  mask: z.string().optional()
    .describe('Gemini mask_edit binary PNG mask matching the EXIF-oriented dimensions of `image`. White (>127) edits; black (<=127) stays preserved.'),
  references: z.array(z.object({
    label: z.string().max(128).optional(),
    data_url: z.string(),
    source_composite_hash: z.string().regex(MEDIA_HASH_PATTERN).optional()
      .describe('Library image this reference was taken from, kept on the history for tracing. Never read: data_url is what is sent.'),
  })).max(16).optional()
    .describe('Reference/edit/upscale/decomposition images as PNG/JPEG/WebP base64 data URLs, 10 MiB each. OpenAI: up to 16 (switches to edits). Gemini: up to 14 total images (including image/mask).'),
  size: z.string().trim().optional().describe('OpenAI only: auto, 1024x1024, 1536x1024, 1024x1536, or WIDTHxHEIGHT (multiples of 16, max 3840x2160, aspect 1:3..3:1).'),
  quality: z.enum(OPENAI_IMAGE_QUALITIES).optional().describe('OpenAI only.'),
  background: z.enum(OPENAI_IMAGE_BACKGROUNDS).optional()
    .describe('OpenAI & Gemini Nano Banana 3: auto, opaque, or transparent (transparent needs png/webp on OpenAI, png on Gemini).'),
  output_format: z.enum(IMAGE_API_OUTPUT_FORMATS).optional()
    .describe('OpenAI: png, jpeg, webp. Gemini: auto, png, jpeg (transparent/mask_edit/layer_decomposition require png).'),
  aspect_ratio: z.enum(GEMINI_IMAGE_ASPECT_RATIOS).optional()
    .describe('Gemini only: standard 10 ratios plus 1:4, 4:1, 1:8, 8:1 on Nano Banana 3 / 2.1 / 2 / 2 Lite. Omit for upscale and mask_edit.'),
  image_size: z.enum(GEMINI_IMAGE_SIZES).optional()
    .describe('Gemini only: output resolution tier (uppercase K). 0.5K only on gemini-3.1-flash-image; 8K only on gemini-nano-banana-3; upscale accepts 2K/4K/8K.'),
  thinking_level: z.enum(GEMINI_THINKING_LEVELS).optional()
    .describe('Gemini only: minimal, medium, high (model-dependent; ignored on upscale).'),
  google_search: z.enum(GEMINI_GOOGLE_SEARCH_MODES).optional()
    .describe('Gemini only: off (default), web (Google Web Search), or web_and_image (Web + Image Search on Nano Banana 3 / 2.1 / 3.1 Flash). Not supported on 3.1 Flash Lite, 2.5 Flash, or task="upscale".'),
  imageSaveOptions: z.object({
    format: z.enum(['original', 'png', 'jpeg', 'webp']).optional(),
    quality: z.number().min(1).max(100).optional(),
    resizeEnabled: z.boolean().optional(),
    maxPixels: z.number().int().positive().optional().describe('Total pixel budget (width × height) when resizeEnabled.'),
  }).optional().describe('Post-generation save settings, identical to the UI queue payload.'),
}).loose()

export type ImageApiGenerationRequest = z.infer<typeof imageApiGenerationRequestSchema> & {
  prompt: string
}

/** Parses and checks a request against its provider and model limits; options of the other provider are dropped. */
export function parseImageApiGenerationRequest(value: unknown): ImageApiGenerationRequest {
  const parsed = imageApiGenerationRequestSchema.parse(value)
  // The stored-file name typed on the screen is read beside the published schema, as for Codex.
  const fileName = rawImageSaveFileName(value)
  const request = fileName ? { ...parsed, imageSaveOptions: { ...parsed.imageSaveOptions, fileName } } : parsed
  const references = (request.references ?? []).map((reference) => ({ ...reference }))
  // A source hash is trace metadata only, never a way to the file; one the library does not hold is dropped.
  for (const reference of references) {
    if (reference.source_composite_hash && !MediaMetadataModel.findByHash(reference.source_composite_hash)) {
      delete reference.source_composite_hash
    }
  }
  const imageSourceHash = request.image_source_composite_hash && MediaMetadataModel.findByHash(request.image_source_composite_hash)
    ? request.image_source_composite_hash
    : undefined

  if (request.provider === 'openai') {
    const prompt = request.prompt?.trim() ?? ''
    if (!prompt) throw new Error('Prompt is required')
    const cap = IMAGE_API_MAX_REFERENCES.openai
    if (references.length > cap) throw new Error(`openai accepts at most ${cap} reference images`)
    let totalBytes = 0
    for (const reference of references) totalBytes += decodeCodexImage(reference.data_url).buffer.length
    if (totalBytes > MAX_TOTAL_REFERENCE_BYTES) throw new Error('Reference images exceed 40 MiB in total')
    if (request.size && !isValidOpenAiImageSize(request.size)) throw new Error(`Invalid OpenAI image size: ${request.size}`)
    if (request.output_format === 'auto') throw new Error('OpenAI output_format must be png, jpeg, or webp')
    if (request.background === 'transparent' && request.output_format === 'jpeg') {
      throw new Error('A transparent background needs png or webp output')
    }
    const {
      aspect_ratio: _aspectRatio,
      image_size: _imageSize,
      thinking_level: _thinkingLevel,
      google_search: _googleSearch,
      task: _task,
      image: _image,
      image_source_composite_hash: _imageSourceHash,
      mask: _mask,
      ...openai
    } = request
    return {
      ...openai,
      prompt,
      ...(references.length > 0 ? { references } : {}),
    }
  }

  const modelId = resolveGeminiImageModelId(request.model)
  const caps = getGeminiImageModelCapabilities(modelId)
  const task = request.task ?? 'generate'
  if (task !== 'generate' && !caps.supportsSpecialTasks) {
    throw new Error(`Gemini task "${task}" requires gemini-nano-banana-3`)
  }

  const prompt = request.prompt?.trim() ?? ''
  if (task === 'upscale') {
    if (prompt) throw new Error('Gemini upscale accepts image inputs only (no text prompt)')
  } else if (!prompt) {
    throw new Error('Prompt is required')
  }

  const baseImage = request.image?.trim() || undefined
  const maskImage = request.mask?.trim() || undefined
  if (task === 'mask_edit') {
    if (!baseImage || !maskImage) throw new Error('Gemini mask_edit requires both image and mask')
  } else if (maskImage) {
    throw new Error('mask requires task "mask_edit" on gemini-nano-banana-3')
  }

  if (task === 'upscale' && references.length === 0) {
    throw new Error('Gemini upscale requires at least 1 reference image')
  }
  if (task === 'layer_decomposition' && references.length === 0) {
    throw new Error('Gemini layer_decomposition requires at least 1 reference image')
  }

  const imageSlotCount = references.length + (task === 'mask_edit' ? 2 : 0)
  const cap = IMAGE_API_MAX_REFERENCES.gemini
  if (imageSlotCount > cap) throw new Error(`gemini accepts at most ${cap} reference images`)

  let totalBytes = 0
  if (task === 'mask_edit' && baseImage && maskImage) {
    totalBytes += decodeCodexImage(baseImage).buffer.length
    const decodedMask = decodeCodexImage(maskImage)
    if (decodedMask.format !== 'png') throw new Error('Gemini mask_edit mask must be a PNG image')
    totalBytes += decodedMask.buffer.length
  }
  for (const reference of references) totalBytes += decodeCodexImage(reference.data_url).buffer.length
  if (totalBytes > MAX_TOTAL_REFERENCE_BYTES) throw new Error('Reference images exceed 40 MiB in total')

  if (task === 'upscale' && request.aspect_ratio) {
    throw new Error('aspect_ratio cannot be set for Gemini upscale (input aspect ratio is preserved)')
  }
  const aspectRatio = task === 'upscale' || task === 'mask_edit' ? undefined : request.aspect_ratio
  if (aspectRatio && !(caps.aspectRatios as readonly string[]).includes(aspectRatio)) {
    throw new Error(`Model ${modelId} does not support aspect_ratio ${aspectRatio}`)
  }

  let imageSize = request.image_size
  if (task === 'upscale') {
    imageSize = imageSize ?? '2K'
    if (!(GEMINI_UPSCALE_SIZES as readonly string[]).includes(imageSize)) {
      throw new Error(`Gemini upscale supports ${GEMINI_UPSCALE_SIZES.join(', ')} image_size`)
    }
  } else if (imageSize && !(caps.sizes as readonly string[]).includes(imageSize)) {
    throw new Error(`Model ${modelId} does not support image_size ${imageSize}`)
  }

  let background = request.background
  if (background === 'auto' && (!caps.supportsBackground || task === 'upscale' || task === 'svg_layering' || task === 'layer_decomposition')) {
    background = undefined
  }
  if (background) {
    if (!caps.supportsBackground) {
      throw new Error(`Model ${modelId} does not support background (requires gemini-nano-banana-3)`)
    }
    if (task === 'upscale' || task === 'svg_layering') {
      throw new Error(`background is not supported for Gemini ${task}`)
    }
    if (task === 'layer_decomposition' && background === 'transparent') {
      throw new Error('Gemini layer_decomposition cannot use background "transparent" (Layer 0 must remain opaque)')
    }
  }

  let outputFormat = request.output_format
  if (outputFormat === 'webp') {
    throw new Error('Gemini supports auto, png, or jpeg output_format (not webp)')
  }
  if (task === 'svg_layering') {
    outputFormat = undefined
  } else if (outputFormat === 'jpeg') {
    if (background === 'transparent') throw new Error('A transparent background requires png output')
    if (task === 'layer_decomposition') throw new Error('Gemini layer_decomposition requires png output')
    if (task === 'mask_edit') throw new Error('Gemini mask_edit requires png output')
  }
  if (outputFormat === 'auto') outputFormat = undefined

  const thinkingLevel = task === 'upscale' ? undefined : request.thinking_level
  if (thinkingLevel && !(caps.thinkingLevels as readonly string[]).includes(thinkingLevel)) {
    throw new Error(`Model ${modelId} does not support thinking_level ${thinkingLevel}`)
  }

  const googleSearch = request.google_search && request.google_search !== 'off' ? request.google_search : undefined
  if (googleSearch) {
    if (task === 'upscale') {
      throw new Error('Google Search grounding is not supported for Gemini upscale')
    }
    if (!(caps.googleSearchModes as readonly string[]).includes(googleSearch)) {
      throw new Error(`Model ${modelId} does not support google_search ${googleSearch}`)
    }
  }

  const {
    size: _size,
    quality: _quality,
    background: _background,
    output_format: _outputFormat,
    aspect_ratio: _aspectRatio,
    image_size: _imageSize,
    thinking_level: _thinkingLevel,
    google_search: _googleSearch,
    task: _task,
    image: _image,
    image_source_composite_hash: _imageSourceHash,
    mask: _mask,
    ...gemini
  } = request

  return {
    ...gemini,
    prompt,
    ...(task !== 'generate' ? { task } : {}),
    ...(task === 'mask_edit' && baseImage ? { image: baseImage } : {}),
    ...(task === 'mask_edit' && imageSourceHash ? { image_source_composite_hash: imageSourceHash } : {}),
    ...(task === 'mask_edit' && maskImage ? { mask: maskImage } : {}),
    ...(references.length > 0 ? { references } : {}),
    ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
    ...(imageSize ? { image_size: imageSize } : {}),
    ...(background ? { background } : {}),
    ...(outputFormat ? { output_format: outputFormat } : {}),
    ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
    ...(googleSearch ? { google_search: googleSearch } : {}),
  }
}

/** Oriented pixel width/height after EXIF transposition (orientations 5-8 swap axes). */
function orientedDimensions(metadata: Metadata): { width: number; height: number } {
  const rawWidth = metadata.width ?? 0
  const rawHeight = metadata.height ?? 0
  const rotated = typeof metadata.orientation === 'number' && metadata.orientation >= 5 && metadata.orientation <= 8
  return rotated ? { width: rawHeight, height: rawWidth } : { width: rawWidth, height: rawHeight }
}

/**
 * Pixel-level validation for Gemini Nano Banana 3 special modes (`mask_edit` and `upscale`).
 * Called at enqueue boundaries and right before hitting the paid API so invalid inputs fail cleanly with 400.
 */
export async function validateImageApiMediaInputs(request: ImageApiGenerationRequest): Promise<void> {
  if (request.provider !== 'gemini') return
  const task = request.task ?? 'generate'

  if (task === 'mask_edit') {
    if (!request.image || !request.mask) throw new Error('Gemini mask_edit requires both image and mask')
    const baseDecoded = decodeCodexImage(request.image)
    const maskDecoded = decodeCodexImage(request.mask)
    if (maskDecoded.format !== 'png') throw new Error('Gemini mask_edit mask must be a PNG image')

    const baseMeta = await sharp(baseDecoded.buffer, { limitInputPixels: UPSCALE_MAX_PIXELS }).metadata()
    const baseSize = orientedDimensions(baseMeta)
    if (!baseSize.width || !baseSize.height) throw new Error('Invalid base image dimensions for Gemini mask_edit')
    const baseAspect = Math.max(baseSize.width, baseSize.height) / Math.min(baseSize.width, baseSize.height)
    if (baseAspect > MAX_ASPECT_RATIO) throw new Error('Gemini mask_edit base image aspect ratio must be at most 8:1')

    const maskSharp = sharp(maskDecoded.buffer, { limitInputPixels: UPSCALE_MAX_PIXELS })
    const maskMeta = await maskSharp.metadata()
    if (maskMeta.format !== 'png') throw new Error('Gemini mask_edit mask must be a lossless PNG image')
    const maskSize = orientedDimensions(maskMeta)
    if (maskSize.width !== baseSize.width || maskSize.height !== baseSize.height) {
      throw new Error(`Gemini mask dimensions (${maskSize.width}x${maskSize.height}) must match base image (${baseSize.width}x${baseSize.height})`)
    }
    const rawMask = await maskSharp.removeAlpha().greyscale().raw().toBuffer()
    let hasWhite = false
    for (let index = 0; index < rawMask.length; index += 1) {
      if (rawMask[index] > 127) {
        hasWhite = true
        break
      }
    }
    if (!hasWhite) {
      throw new Error('Gemini mask_edit mask must contain at least one white (>127) editable pixel')
    }
    return
  }

  if (task === 'upscale') {
    const references = request.references ?? []
    if (references.length === 0) throw new Error('Gemini upscale requires at least 1 reference image')
    const targetSize = request.image_size ?? '2K'
    for (const [index, reference] of references.entries()) {
      const decoded = decodeCodexImage(reference.data_url)
      const meta = await sharp(decoded.buffer, { limitInputPixels: UPSCALE_MAX_PIXELS }).metadata()
      const { width, height } = orientedDimensions(meta)
      if (width < UPSCALE_MIN_SIDE || height < UPSCALE_MIN_SIDE || width > UPSCALE_MAX_SIDE || height > UPSCALE_MAX_SIDE) {
        throw new Error(`Upscale input ${index + 1} (${width}x${height}) must have each side between ${UPSCALE_MIN_SIDE}px and ${UPSCALE_MAX_SIDE}px`)
      }
      if (width * height > UPSCALE_MAX_PIXELS) {
        throw new Error(`Upscale input ${index + 1} (${width}x${height}) exceeds 8192x8192 pixel limit`)
      }
      if (Math.max(width, height) / Math.min(width, height) > MAX_ASPECT_RATIO) {
        throw new Error(`Upscale input ${index + 1} aspect ratio must be between 1:8 and 8:1`)
      }
      if (targetSize === '8K') {
        const patches = Math.ceil(width / 32) * Math.ceil(height / 32)
        if (patches <= UPSCALE_8K_MIN_PATCHES && Math.max(width, height) < UPSCALE_8K_MIN_LONG_SIDE) {
          throw new Error('8K upscale requires at least a 2K-tier input (>2048 32x32 patches or long side >= 4096px). Upscale to 2K first, then to 8K.')
        }
      }
    }
  }
}

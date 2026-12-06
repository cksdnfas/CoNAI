import { z } from 'zod'
import {
  GEMINI_IMAGE_ASPECT_RATIOS,
  GEMINI_IMAGE_SIZES,
  IMAGE_API_MAX_REFERENCES,
  IMAGE_API_PROVIDERS,
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_OUTPUT_FORMATS,
  OPENAI_IMAGE_QUALITIES,
  isValidOpenAiImageSize,
} from '@conai/shared'
import { decodeCodexImage } from '../codexImageInputs'
import { rawImageSaveFileName } from '../codexGenerationOptions'
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel'
import { MEDIA_HASH_PATTERN } from '../codex-chat/chatMediaLinks'

const MAX_TOTAL_REFERENCE_BYTES = 40 * 1024 * 1024

/** Request contract shared by the UI queue API, MCP, chat and graph nodes. One job makes one image. */
export const imageApiGenerationRequestSchema = z.object({
  provider: z.enum(IMAGE_API_PROVIDERS).describe('openai: OpenAI Images (gpt-image). gemini: Google Gemini image (Nano Banana).'),
  model: z.string().trim().max(200).regex(/^$|^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/).optional()
    .describe('Provider model id. Omit to use the provider default (see get_image_api_generation_options).'),
  prompt: z.string().trim().min(1).max(32000).describe('Natural-language image prompt; saved with the result.'),
  references: z.array(z.object({
    label: z.string().max(128).optional(),
    data_url: z.string(),
    source_composite_hash: z.string().regex(MEDIA_HASH_PATTERN).optional()
      .describe('Library image this reference was taken from, kept on the history for tracing. Never read: data_url is what is sent.'),
  })).max(16).optional()
    .describe('Reference/edit images as PNG/JPEG/WebP base64 data URLs, 10 MiB each. OpenAI: up to 16 (switches to the edits endpoint). Gemini: up to 14.'),
  size: z.string().trim().optional().describe('OpenAI only: auto, 1024x1024, 1536x1024, 1024x1536, or WIDTHxHEIGHT (multiples of 16, max 3840x2160, aspect 1:3..3:1).'),
  quality: z.enum(OPENAI_IMAGE_QUALITIES).optional().describe('OpenAI only.'),
  background: z.enum(OPENAI_IMAGE_BACKGROUNDS).optional().describe('OpenAI only. transparent needs png or webp output.'),
  output_format: z.enum(OPENAI_IMAGE_OUTPUT_FORMATS).optional().describe('OpenAI only.'),
  aspect_ratio: z.enum(GEMINI_IMAGE_ASPECT_RATIOS).optional().describe('Gemini only.'),
  image_size: z.enum(GEMINI_IMAGE_SIZES).optional().describe('Gemini only: output resolution tier (uppercase K).'),
  imageSaveOptions: z.object({
    format: z.enum(['original', 'png', 'jpeg', 'webp']).optional(),
    quality: z.number().min(1).max(100).optional(),
    resizeEnabled: z.boolean().optional(),
    maxPixels: z.number().int().positive().optional().describe('Total pixel budget (width × height) when resizeEnabled.'),
  }).optional().describe('Post-generation save settings, identical to the UI queue payload.'),
}).loose()

export type ImageApiGenerationRequest = z.infer<typeof imageApiGenerationRequestSchema>

/** Parses and checks a request against its provider's limits; options of the other provider are dropped. */
export function parseImageApiGenerationRequest(value: unknown): ImageApiGenerationRequest {
  const parsed = imageApiGenerationRequestSchema.parse(value)
  // The stored-file name typed on the screen is read beside the published schema, as for Codex.
  const fileName = rawImageSaveFileName(value)
  const request = fileName ? { ...parsed, imageSaveOptions: { ...parsed.imageSaveOptions, fileName } } : parsed
  const references = request.references ?? []
  // A source hash is trace metadata only, never a way to the file; one the library does not hold is dropped.
  for (const reference of references) {
    if (reference.source_composite_hash && !MediaMetadataModel.findByHash(reference.source_composite_hash)) delete reference.source_composite_hash
  }
  const cap = IMAGE_API_MAX_REFERENCES[request.provider]
  if (references.length > cap) throw new Error(`${request.provider} accepts at most ${cap} reference images`)
  let totalBytes = 0
  for (const reference of references) totalBytes += decodeCodexImage(reference.data_url).buffer.length
  if (totalBytes > MAX_TOTAL_REFERENCE_BYTES) throw new Error('Reference images exceed 40 MiB in total')

  if (request.provider === 'openai') {
    if (request.size && !isValidOpenAiImageSize(request.size)) throw new Error(`Invalid OpenAI image size: ${request.size}`)
    if (request.background === 'transparent' && request.output_format === 'jpeg') throw new Error('A transparent background needs png or webp output')
    const { aspect_ratio: _aspectRatio, image_size: _imageSize, ...openai } = request
    return openai
  }
  const { size: _size, quality: _quality, background: _background, output_format: _outputFormat, ...gemini } = request
  return gemini
}

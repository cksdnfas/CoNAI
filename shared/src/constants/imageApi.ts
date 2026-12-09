/**
 * Paid image APIs behind the `image_api` generation engine: OpenAI Images and Google Gemini (Nano Banana).
 * Option lists follow the providers' docs as read on 2026-12-09; the live model list (GET /models) may add more ids.
 * Standard jobs make one billed image each, so the UI count becomes separate queue jobs; Nano Banana 3 multi-layer,
 * multi-image upscale, and layered SVG modes can return multiple outputs from a single request.
 */

export const IMAGE_API_PROVIDERS = ['openai', 'gemini'] as const
export type ImageApiProvider = typeof IMAGE_API_PROVIDERS[number]

export const IMAGE_API_PROVIDER_LABELS: Record<ImageApiProvider, string> = {
  openai: 'OpenAI',
  gemini: 'Nano Banana',
}

/** Known image models, default first. gpt-image-1.x and dall-e are shut down or shutting down (2026-12-01). */
export const IMAGE_API_DEFAULT_MODELS: Record<ImageApiProvider, ReadonlyArray<{ id: string; label: string }>> = {
  openai: [
    { id: 'gpt-image-2.6-sunburst', label: 'GPT Image 2.6 Sunburst' },
    { id: 'gpt-image-2.6-flare', label: 'GPT Image 2.6 Flare' },
    { id: 'gpt-image-2.5-sunburst', label: 'GPT Image 2.5 Sunburst' },
    { id: 'gpt-image-2.5-flare', label: 'GPT Image 2.5 Flare' },
  ],
  gemini: [
    { id: 'gemini-nano-banana-3', label: 'Nano Banana 3' },
    { id: 'gemini-nano-banana-2.1', label: 'Nano Banana 2.1' },
    { id: 'gemini-3.1-flash-image', label: 'Nano Banana 2' },
    { id: 'gemini-3.1-flash-lite-image', label: 'Nano Banana 2 Lite' },
    { id: 'gemini-3-pro-image', label: 'Nano Banana Pro' },
  ],
}

/** Most reference images one request may carry (OpenAI edits: 16, Gemini: 14). */
export const IMAGE_API_MAX_REFERENCES: Record<ImageApiProvider, number> = { openai: 16, gemini: 14 }

export const OPENAI_IMAGE_QUALITIES = ['auto', 'low', 'medium', 'high'] as const
export const OPENAI_IMAGE_BACKGROUNDS = ['auto', 'opaque', 'transparent'] as const
export const OPENAI_IMAGE_OUTPUT_FORMATS = ['png', 'jpeg', 'webp'] as const
/** `auto` or WIDTHxHEIGHT: edges divisible by 16, at most 3840x2160, aspect between 1:3 and 3:1. */
export const OPENAI_IMAGE_PRESET_SIZES = ['auto', '1024x1024', '1536x1024', '1024x1536'] as const

export const GEMINI_STANDARD_ASPECT_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'] as const
export const GEMINI_IMAGE_ASPECT_RATIOS = ['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9'] as const
/** Uppercase K is required by the API. 0.5K exists only on gemini-3.1-flash-image; 8K exists only on gemini-nano-banana-3. */
export const GEMINI_IMAGE_SIZES = ['0.5K', '1K', '2K', '4K', '8K'] as const
export const GEMINI_UPSCALE_SIZES = ['2K', '4K', '8K'] as const
export const GEMINI_IMAGE_BACKGROUNDS = ['auto', 'opaque', 'transparent'] as const
export const GEMINI_IMAGE_OUTPUT_FORMATS = ['auto', 'png', 'jpeg'] as const
export const GEMINI_THINKING_LEVELS = ['minimal', 'medium', 'high'] as const
export const GEMINI_GOOGLE_SEARCH_MODES = ['off', 'web', 'web_and_image'] as const
export const GEMINI_IMAGE_TASKS = ['generate', 'upscale', 'mask_edit', 'layer_decomposition', 'svg_layering'] as const
export const IMAGE_API_OUTPUT_FORMATS = ['auto', 'png', 'jpeg', 'webp'] as const

export type OpenAiImageQuality = typeof OPENAI_IMAGE_QUALITIES[number]
export type OpenAiImageBackground = typeof OPENAI_IMAGE_BACKGROUNDS[number]
export type OpenAiImageOutputFormat = typeof OPENAI_IMAGE_OUTPUT_FORMATS[number]
export type GeminiImageAspectRatio = typeof GEMINI_IMAGE_ASPECT_RATIOS[number]
export type GeminiImageSize = typeof GEMINI_IMAGE_SIZES[number]
export type GeminiUpscaleSize = typeof GEMINI_UPSCALE_SIZES[number]
export type GeminiImageBackground = typeof GEMINI_IMAGE_BACKGROUNDS[number]
export type GeminiImageOutputFormat = typeof GEMINI_IMAGE_OUTPUT_FORMATS[number]
export type GeminiThinkingLevel = typeof GEMINI_THINKING_LEVELS[number]
export type GeminiGoogleSearchMode = typeof GEMINI_GOOGLE_SEARCH_MODES[number]
export type GeminiImageTask = typeof GEMINI_IMAGE_TASKS[number]
export type ImageApiOutputFormat = typeof IMAGE_API_OUTPUT_FORMATS[number]

export type GeminiImageModelCapabilities = {
  readonly aspectRatios: readonly GeminiImageAspectRatio[]
  readonly sizes: readonly GeminiImageSize[]
  readonly thinkingLevels: readonly GeminiThinkingLevel[]
  readonly defaultThinkingLevel: GeminiThinkingLevel | null
  readonly googleSearchModes: readonly GeminiGoogleSearchMode[]
  readonly supportsBackground: boolean
  readonly supportsOutputFormat: boolean
  readonly supportsSpecialTasks: boolean
}

const GEMINI_NANO_BANANA_3_CAPABILITIES: GeminiImageModelCapabilities = {
  aspectRatios: GEMINI_IMAGE_ASPECT_RATIOS,
  sizes: ['1K', '2K', '4K', '8K'],
  thinkingLevels: ['minimal', 'medium', 'high'],
  defaultThinkingLevel: 'medium',
  googleSearchModes: ['off', 'web', 'web_and_image'],
  supportsBackground: true,
  supportsOutputFormat: true,
  supportsSpecialTasks: true,
}

const GEMINI_FALLBACK_CAPABILITIES: GeminiImageModelCapabilities = {
  aspectRatios: GEMINI_IMAGE_ASPECT_RATIOS,
  sizes: ['1K', '2K', '4K'],
  thinkingLevels: ['minimal', 'medium', 'high'],
  defaultThinkingLevel: null,
  googleSearchModes: [],
  supportsBackground: false,
  supportsOutputFormat: true,
  supportsSpecialTasks: false,
}

const GEMINI_MODEL_CAPABILITIES: Record<string, GeminiImageModelCapabilities> = {
  'gemini-nano-banana-3': GEMINI_NANO_BANANA_3_CAPABILITIES,
  'gemini-nano-banana-2.1': {
    aspectRatios: GEMINI_IMAGE_ASPECT_RATIOS,
    sizes: ['1K', '2K', '4K'],
    thinkingLevels: ['minimal', 'medium', 'high'],
    defaultThinkingLevel: 'medium',
    googleSearchModes: ['off', 'web', 'web_and_image'],
    supportsBackground: false,
    supportsOutputFormat: true,
    supportsSpecialTasks: false,
  },
  'gemini-3.1-flash-image': {
    aspectRatios: GEMINI_IMAGE_ASPECT_RATIOS,
    sizes: ['0.5K', '1K', '2K', '4K'],
    thinkingLevels: ['minimal', 'high'],
    defaultThinkingLevel: 'minimal',
    googleSearchModes: ['off', 'web', 'web_and_image'],
    supportsBackground: false,
    supportsOutputFormat: true,
    supportsSpecialTasks: false,
  },
  'gemini-3.1-flash-lite-image': {
    aspectRatios: GEMINI_IMAGE_ASPECT_RATIOS,
    sizes: ['1K'],
    thinkingLevels: ['minimal', 'high'],
    defaultThinkingLevel: 'minimal',
    googleSearchModes: [],
    supportsBackground: false,
    supportsOutputFormat: true,
    supportsSpecialTasks: false,
  },
  'gemini-3-pro-image': {
    aspectRatios: GEMINI_STANDARD_ASPECT_RATIOS,
    sizes: ['1K', '2K', '4K'],
    thinkingLevels: [],
    defaultThinkingLevel: null,
    googleSearchModes: ['off', 'web'],
    supportsBackground: false,
    supportsOutputFormat: true,
    supportsSpecialTasks: false,
  },
  'gemini-2.5-flash-image': {
    aspectRatios: GEMINI_STANDARD_ASPECT_RATIOS,
    sizes: ['1K'],
    thinkingLevels: [],
    defaultThinkingLevel: null,
    googleSearchModes: [],
    supportsBackground: false,
    supportsOutputFormat: true,
    supportsSpecialTasks: false,
  },
}

/** Explicit cross-named Gemini image model aliases mapped to their canonical stable model id. */
const GEMINI_IMAGE_MODEL_ALIASES: Record<string, string> = {
  'nano-banana-pro-preview': 'gemini-3-pro-image',
}

/**
 * Gemini image models past Google's documented shutdown date (checked 2026-12-09) that GET /v1beta/models may still
 * return as legacy/alias entries alongside the active GA ids.
 */
export const GEMINI_SHUTDOWN_IMAGE_MODEL_IDS: ReadonlySet<string> = new Set([
  'gemini-2.0-flash-preview-image-generation',
  'gemini-2.5-flash-image-preview',
  'gemini-3-pro-image-preview',
  'gemini-3.1-flash-image-preview',
  'nano-banana-pro-preview',
])

const GEMINI_VARIANT_SUFFIX_PATTERN = /-(?:preview(?:-\d{2,4}(?:-\d{2,4})*)?|exp(?:-\d{2,4}(?:-\d{2,4})*)?|latest|\d{3})$/i

/** Whether a Gemini model id is a preview, experimental, latest, or numeric-revision alias rather than a canonical id. */
export function isGeminiImageModelVariant(id: string): boolean {
  const trimmed = id.trim()
  return Boolean(GEMINI_IMAGE_MODEL_ALIASES[trimmed]) || GEMINI_VARIANT_SUFFIX_PATTERN.test(trimmed)
}

/** Maps a Gemini preview/alias model id to its canonical base id (e.g. `nano-banana-pro-preview` -> `gemini-3-pro-image`). */
export function canonicalizeGeminiImageModelId(id: string): string {
  const trimmed = id.trim()
  const aliased = GEMINI_IMAGE_MODEL_ALIASES[trimmed]
  if (aliased) return aliased
  return trimmed.replace(GEMINI_VARIANT_SUFFIX_PATTERN, '')
}

/** Resolve an optional Gemini model id to the concrete model sent to the API (empty uses the default). */
export function resolveGeminiImageModelId(model?: string | null): string {
  return model?.trim() || IMAGE_API_DEFAULT_MODELS.gemini[0].id
}

/** Authoritative per-model capabilities for Gemini image models, shared across validation, API calls and UI. */
export function getGeminiImageModelCapabilities(model?: string | null): GeminiImageModelCapabilities {
  const id = canonicalizeGeminiImageModelId(resolveGeminiImageModelId(model))
  const exact = GEMINI_MODEL_CAPABILITIES[id]
  if (exact) return exact
  const prefixMatch = Object.entries(GEMINI_MODEL_CAPABILITIES).find(([key]) => id.startsWith(`${key}-`))
  if (prefixMatch) return prefixMatch[1]
  if (id.startsWith('gemini-nano-banana-')) return GEMINI_NANO_BANANA_3_CAPABILITIES
  return GEMINI_FALLBACK_CAPABILITIES
}

/** Checks an OpenAI WIDTHxHEIGHT against the documented limits; `auto` and preset sizes pass. */
export function isValidOpenAiImageSize(size: string): boolean {
  if ((OPENAI_IMAGE_PRESET_SIZES as readonly string[]).includes(size)) return true
  const match = /^(\d{2,4})x(\d{2,4})$/.exec(size)
  if (!match) return false
  const width = Number(match[1])
  const height = Number(match[2])
  const long = Math.max(width, height)
  const short = Math.min(width, height)
  return width % 16 === 0 && height % 16 === 0 && long <= 3840 && short <= 2160 && short > 0 && long / short <= 3
}

/** OpenAI ratio choices for the size picker; `auto` lets the model pick. */
export const OPENAI_IMAGE_RATIOS = ['auto', '1:1', '3:2', '2:3', '4:3', '3:4', '16:9', '9:16'] as const
/** Long-edge tiers; 1.5K covers OpenAI's 1536x1024 / 1024x1536 presets, 4K is capped by 3840x2160. */
export const OPENAI_IMAGE_TIERS = ['1K', '1.5K', '2K', '4K'] as const
const OPENAI_TIER_LONG_EDGE: Record<typeof OPENAI_IMAGE_TIERS[number], number> = { '1K': 1024, '1.5K': 1536, '2K': 2048, '4K': 3840 }

/** WIDTHxHEIGHT for a ratio and tier inside OpenAI's limits (multiples of 16, long ≤ 3840, short ≤ 2160); `auto` stays `auto`. */
export function resolveOpenAiImageSize(ratio: string, tier: string): string {
  const match = /^(\d+):(\d+)$/.exec(ratio)
  const longEdge = OPENAI_TIER_LONG_EDGE[tier as typeof OPENAI_IMAGE_TIERS[number]]
  if (!match || !longEdge) return 'auto'
  const rw = Number(match[1])
  const rh = Number(match[2])
  const scale = Math.min(longEdge / Math.max(rw, rh), 2160 / Math.min(rw, rh))
  const snap = (value: number) => Math.max(16, Math.floor(value / 16) * 16)
  return `${snap(rw * scale)}x${snap(rh * scale)}`
}

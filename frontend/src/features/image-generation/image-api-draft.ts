import {
  GEMINI_GOOGLE_SEARCH_MODES,
  GEMINI_IMAGE_ASPECT_RATIOS,
  GEMINI_IMAGE_BACKGROUNDS,
  GEMINI_IMAGE_OUTPUT_FORMATS,
  GEMINI_IMAGE_SIZES,
  GEMINI_IMAGE_TASKS,
  GEMINI_THINKING_LEVELS,
  GEMINI_UPSCALE_SIZES,
  IMAGE_API_MAX_REFERENCES,
  IMAGE_API_PROVIDERS,
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_OUTPUT_FORMATS,
  OPENAI_IMAGE_QUALITIES,
  OPENAI_IMAGE_RATIOS,
  OPENAI_IMAGE_TIERS,
  getGeminiImageModelCapabilities,
  isValidOpenAiImageSize,
  resolveOpenAiImageSize,
  type GeminiGoogleSearchMode,
  type GeminiImageAspectRatio,
  type GeminiImageBackground,
  type GeminiImageModelCapabilities,
  type GeminiImageOutputFormat,
  type GeminiImageSize,
  type GeminiImageTask,
  type GeminiThinkingLevel,
  type ImageApiProvider,
} from '@conai/shared'
import type { SelectedImageDraft } from './image-generation-shared'

export const OPENAI_IMAGE_RATIO_OPTIONS = [...OPENAI_IMAGE_RATIOS, 'custom'] as const
const GEMINI_THINKING_OPTIONS = ['', ...GEMINI_THINKING_LEVELS] as const

/** One form for both providers; each keeps its own model and options so switching back restores them. */
export type ImageApiFormDraft = {
  provider: ImageApiProvider
  models: Record<ImageApiProvider, string>
  prompt: string
  count: string
  openaiRatio: string
  openaiTier: string
  openaiCustomSize: string
  openaiQuality: string
  openaiBackground: string
  openaiOutputFormat: string
  geminiTask: GeminiImageTask
  geminiAspectRatio: string
  geminiImageSize: string
  geminiBackground: GeminiImageBackground
  geminiOutputFormat: GeminiImageOutputFormat
  geminiThinkingLevel: '' | GeminiThinkingLevel
  geminiGoogleSearch: GeminiGoogleSearchMode
  /** Hard mask editing source image (`null` = slot waiting to be reattached or restored from library). */
  geminiBaseImage?: SelectedImageDraft | null
  /** Hard mask editing binary PNG mask (`null` = slot waiting to be reattached). */
  geminiMaskImage?: SelectedImageDraft | null
  /** `null` = a slot whose image must be attached again, or is still loading back from the library (images are not kept in the saved draft). */
  references: Array<SelectedImageDraft | null>
}

export const IMAGE_API_COUNT_MAX = 4

export const DEFAULT_IMAGE_API_FORM: ImageApiFormDraft = {
  provider: 'openai',
  models: { openai: '', gemini: '' },
  prompt: '',
  count: '1',
  openaiRatio: 'auto',
  openaiTier: '1K',
  openaiCustomSize: '',
  openaiQuality: 'auto',
  openaiBackground: 'auto',
  openaiOutputFormat: 'png',
  geminiTask: 'generate',
  geminiAspectRatio: '1:1',
  geminiImageSize: '1K',
  geminiBackground: 'auto',
  geminiOutputFormat: 'auto',
  geminiThinkingLevel: '',
  geminiGoogleSearch: 'off',
  geminiBaseImage: undefined,
  geminiMaskImage: undefined,
  references: [],
}

export type ResolvedGeminiDraftOptions = {
  caps: GeminiImageModelCapabilities
  task: GeminiImageTask
  aspectRatios: readonly GeminiImageAspectRatio[]
  aspectRatio: GeminiImageAspectRatio
  usesAspectRatio: boolean
  sizes: readonly GeminiImageSize[]
  imageSize: GeminiImageSize
  supportsBackground: boolean
  background: GeminiImageBackground
  usesOutputFormat: boolean
  outputFormats: readonly GeminiImageOutputFormat[]
  outputFormat: GeminiImageOutputFormat
  thinkingLevels: readonly GeminiThinkingLevel[]
  thinkingLevel: '' | GeminiThinkingLevel
  googleSearchModes: readonly GeminiGoogleSearchMode[]
  googleSearch: GeminiGoogleSearchMode
  requiresPrompt: boolean
  requiresReference: boolean
  requiresBaseMask: boolean
}

/** Single source of truth for effective Gemini options given the selected model and task. */
export function resolveGeminiDraftOptions(
  form: Pick<ImageApiFormDraft, 'models' | 'geminiTask' | 'geminiAspectRatio' | 'geminiImageSize' | 'geminiBackground' | 'geminiOutputFormat' | 'geminiThinkingLevel' | 'geminiGoogleSearch'>,
): ResolvedGeminiDraftOptions {
  const caps = getGeminiImageModelCapabilities(form.models.gemini)
  const task: GeminiImageTask = caps.supportsSpecialTasks ? form.geminiTask : 'generate'
  const usesAspectRatio = task !== 'upscale' && task !== 'mask_edit'
  const aspectRatios = caps.aspectRatios
  const aspectRatio: GeminiImageAspectRatio = (aspectRatios as readonly string[]).includes(form.geminiAspectRatio)
    ? form.geminiAspectRatio as GeminiImageAspectRatio
    : '1:1'

  const sizes: readonly GeminiImageSize[] = task === 'upscale' ? GEMINI_UPSCALE_SIZES : caps.sizes
  const fallbackSize: GeminiImageSize = task === 'upscale' ? '2K' : ((sizes as readonly string[]).includes('1K') ? '1K' : sizes[0])
  const imageSize: GeminiImageSize = (sizes as readonly string[]).includes(form.geminiImageSize)
    ? form.geminiImageSize as GeminiImageSize
    : fallbackSize

  const supportsBackground = caps.supportsBackground && task !== 'upscale' && task !== 'svg_layering' && task !== 'layer_decomposition'
  const background: GeminiImageBackground = supportsBackground ? form.geminiBackground : 'auto'

  const usesOutputFormat = task !== 'svg_layering'
  const forcePng = background === 'transparent' || task === 'layer_decomposition' || task === 'mask_edit'
  const outputFormats: readonly GeminiImageOutputFormat[] = forcePng
    ? ['auto', 'png']
    : GEMINI_IMAGE_OUTPUT_FORMATS
  const outputFormat: GeminiImageOutputFormat = (outputFormats as readonly string[]).includes(form.geminiOutputFormat)
    ? form.geminiOutputFormat
    : (forcePng ? 'png' : 'auto')

  const thinkingLevels = task === 'upscale' ? [] : caps.thinkingLevels
  const thinkingLevel: '' | GeminiThinkingLevel = form.geminiThinkingLevel && (thinkingLevels as readonly string[]).includes(form.geminiThinkingLevel)
    ? form.geminiThinkingLevel
    : ''

  const googleSearchModes = task === 'upscale' ? [] : caps.googleSearchModes
  const googleSearch: GeminiGoogleSearchMode = (googleSearchModes as readonly string[]).includes(form.geminiGoogleSearch)
    ? form.geminiGoogleSearch
    : 'off'

  return {
    caps,
    task,
    aspectRatios,
    aspectRatio,
    usesAspectRatio,
    sizes,
    imageSize,
    supportsBackground,
    background,
    usesOutputFormat,
    outputFormats,
    outputFormat,
    thinkingLevels,
    thinkingLevel,
    googleSearchModes,
    googleSearch,
    requiresPrompt: task !== 'upscale',
    requiresReference: task === 'upscale' || task === 'layer_decomposition',
    requiresBaseMask: task === 'mask_edit',
  }
}

export function resolveImageApiDraftSize(form: Pick<ImageApiFormDraft, 'openaiRatio' | 'openaiTier' | 'openaiCustomSize'>): string {
  if (form.openaiRatio === 'custom') return form.openaiCustomSize.trim()
  return resolveOpenAiImageSize(form.openaiRatio, form.openaiTier)
}

export function isOpenAiDraftSizeValid(form: Pick<ImageApiFormDraft, 'provider' | 'openaiRatio' | 'openaiCustomSize'>): boolean {
  return form.provider !== 'openai' || form.openaiRatio !== 'custom' || isValidOpenAiImageSize(form.openaiCustomSize.trim())
}

const pick = <T extends string>(value: unknown, options: readonly T[], fallback: T): T => (
  typeof value === 'string' && (options as readonly string[]).includes(value) ? value as T : fallback
)

const isSelectedImageDraft = (value: unknown): value is SelectedImageDraft => (
  Boolean(value) && typeof value === 'object' && typeof (value as SelectedImageDraft).dataUrl === 'string'
)

/** Restores a saved or history draft; unknown values fall back to the defaults. */
export function normalizeImageApiForm(value: Partial<Record<keyof ImageApiFormDraft, unknown>>, base = DEFAULT_IMAGE_API_FORM): ImageApiFormDraft {
  const models = value.models && typeof value.models === 'object' ? value.models as Record<string, unknown> : {}
  const count = Number(value.count)
  return {
    provider: pick(value.provider, IMAGE_API_PROVIDERS, base.provider),
    models: {
      openai: typeof models.openai === 'string' ? models.openai : base.models.openai,
      gemini: typeof models.gemini === 'string' ? models.gemini : base.models.gemini,
    },
    prompt: typeof value.prompt === 'string' ? value.prompt : base.prompt,
    count: Number.isInteger(count) ? String(Math.min(IMAGE_API_COUNT_MAX, Math.max(1, count))) : base.count,
    openaiRatio: pick(value.openaiRatio, OPENAI_IMAGE_RATIO_OPTIONS, base.openaiRatio as typeof OPENAI_IMAGE_RATIO_OPTIONS[number]),
    openaiTier: pick(value.openaiTier, OPENAI_IMAGE_TIERS, base.openaiTier as typeof OPENAI_IMAGE_TIERS[number]),
    openaiCustomSize: typeof value.openaiCustomSize === 'string' ? value.openaiCustomSize : base.openaiCustomSize,
    openaiQuality: pick(value.openaiQuality, OPENAI_IMAGE_QUALITIES, base.openaiQuality as typeof OPENAI_IMAGE_QUALITIES[number]),
    openaiBackground: pick(value.openaiBackground, OPENAI_IMAGE_BACKGROUNDS, base.openaiBackground as typeof OPENAI_IMAGE_BACKGROUNDS[number]),
    openaiOutputFormat: pick(value.openaiOutputFormat, OPENAI_IMAGE_OUTPUT_FORMATS, base.openaiOutputFormat as typeof OPENAI_IMAGE_OUTPUT_FORMATS[number]),
    geminiTask: pick(value.geminiTask, GEMINI_IMAGE_TASKS, base.geminiTask),
    geminiAspectRatio: pick(value.geminiAspectRatio, GEMINI_IMAGE_ASPECT_RATIOS, base.geminiAspectRatio as GeminiImageAspectRatio),
    geminiImageSize: pick(value.geminiImageSize, GEMINI_IMAGE_SIZES, base.geminiImageSize as GeminiImageSize),
    geminiBackground: pick(value.geminiBackground, GEMINI_IMAGE_BACKGROUNDS, base.geminiBackground),
    geminiOutputFormat: pick(value.geminiOutputFormat, GEMINI_IMAGE_OUTPUT_FORMATS, base.geminiOutputFormat),
    geminiThinkingLevel: pick(value.geminiThinkingLevel, GEMINI_THINKING_OPTIONS, base.geminiThinkingLevel),
    geminiGoogleSearch: pick(value.geminiGoogleSearch, GEMINI_GOOGLE_SEARCH_MODES, base.geminiGoogleSearch),
    geminiBaseImage: value.geminiBaseImage === undefined
      ? base.geminiBaseImage
      : value.geminiBaseImage === null
        ? null
        : isSelectedImageDraft(value.geminiBaseImage) ? value.geminiBaseImage : null,
    geminiMaskImage: value.geminiMaskImage === undefined
      ? base.geminiMaskImage
      : value.geminiMaskImage === null
        ? null
        : isSelectedImageDraft(value.geminiMaskImage) ? value.geminiMaskImage : null,
    references: Array.isArray(value.references) ? value.references.map((reference) => (
      isSelectedImageDraft(reference) ? reference : null
    )) : base.references,
  }
}

/** The queue request for the form; one job per image request, so `count` becomes the enqueue count. */
export function buildImageApiPayload(form: ImageApiFormDraft, prompt: string) {
  const references = form.references.filter((reference): reference is SelectedImageDraft => Boolean(reference))
    .map((reference) => {
      // The library image it came from rides along for the history (the server keeps it only when the library has it).
      const source = reference.compositeHash ?? reference.sourceCompositeHash
      return { data_url: reference.dataUrl, label: reference.fileName.slice(0, 128) || undefined, ...(source ? { source_composite_hash: source } : {}) }
    })
  const common = {
    provider: form.provider,
    model: form.models[form.provider].trim() || undefined,
    ...(references.length > 0 ? { references } : {}),
  }
  if (form.provider === 'openai') {
    return {
      ...common,
      prompt,
      size: resolveImageApiDraftSize(form),
      quality: form.openaiQuality,
      background: form.openaiBackground,
      output_format: form.openaiOutputFormat,
    }
  }
  const resolved = resolveGeminiDraftOptions(form)
  const baseImage = resolved.requiresBaseMask && form.geminiBaseImage ? form.geminiBaseImage : undefined
  const baseSource = baseImage ? (baseImage.compositeHash ?? baseImage.sourceCompositeHash) : undefined
  const maskImage = resolved.requiresBaseMask && form.geminiMaskImage ? form.geminiMaskImage : undefined
  return {
    ...common,
    ...(resolved.requiresPrompt ? { prompt } : {}),
    ...(resolved.task !== 'generate' ? { task: resolved.task } : {}),
    ...(baseImage ? { image: baseImage.dataUrl, ...(baseSource ? { image_source_composite_hash: baseSource } : {}) } : {}),
    ...(maskImage ? { mask: maskImage.dataUrl } : {}),
    ...(resolved.usesAspectRatio ? { aspect_ratio: resolved.aspectRatio } : {}),
    image_size: resolved.imageSize,
    ...(resolved.supportsBackground && resolved.background !== 'auto' ? { background: resolved.background } : {}),
    ...(resolved.usesOutputFormat && resolved.outputFormat !== 'auto' ? { output_format: resolved.outputFormat } : {}),
    ...(resolved.thinkingLevel ? { thinking_level: resolved.thinkingLevel } : {}),
    ...(resolved.googleSearch !== 'off' ? { google_search: resolved.googleSearch } : {}),
  }
}

/** A library image to load back into a reference slot (saved drafts and history requests keep no image bytes). */
export type ImageApiReferenceStub = { sourceCompositeHash: string; fileName: string }

const toReferenceStub = (hash: unknown, name: unknown): ImageApiReferenceStub | null => (
  typeof hash === 'string' && hash ? { sourceCompositeHash: hash, fileName: typeof name === 'string' && name ? name : 'reference' } : null
)
const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {})

/** What the saved draft keeps of each slot: its library image (a local upload or an empty slot keeps nothing). */
export function imageApiReferenceStubs(references: ImageApiFormDraft['references']) {
  return references.map((reference) => toReferenceStub(reference?.compositeHash ?? reference?.sourceCompositeHash, reference?.fileName))
}

/** What the saved draft keeps for the mask-edit base image slot. */
export function imageApiBaseImageStub(baseImage: ImageApiFormDraft['geminiBaseImage']): ImageApiReferenceStub | null {
  return toReferenceStub(baseImage?.compositeHash ?? baseImage?.sourceCompositeHash, baseImage?.fileName)
}

/** The slots of a saved draft, read before normalizing (which empties every slot without an image). */
export function readImageApiReferenceStubs(saved: unknown) {
  const references = asRecord(saved).references
  return Array.isArray(references) ? references.map((reference) => toReferenceStub(asRecord(reference).sourceCompositeHash, asRecord(reference).fileName)) : []
}

export function readImageApiBaseImageStub(saved: unknown): ImageApiReferenceStub | null {
  const base = asRecord(asRecord(saved).geminiBaseImage)
  return toReferenceStub(base.sourceCompositeHash, base.fileName)
}

/** The library image each reference of a stored request (history "load settings") came from, in slot order. */
export function imageApiReferenceSources(payload: Record<string, unknown>) {
  return Array.isArray(payload.references)
    ? payload.references.map((reference) => toReferenceStub(asRecord(reference).source_composite_hash, asRecord(reference).label))
    : []
}

export function imageApiBaseImageSource(payload: Record<string, unknown>): ImageApiReferenceStub | null {
  return toReferenceStub(payload.image_source_composite_hash, 'base-image')
}

/** A stored request (history "load settings") back into the form; its references come back as empty slots to fill again. */
export function imageApiFormFromPayload(payload: Record<string, unknown>, current: ImageApiFormDraft): ImageApiFormDraft {
  const provider = pick(payload.provider, IMAGE_API_PROVIDERS, current.provider)
  const size = typeof payload.size === 'string' ? payload.size.trim() : ''
  const sized = provider === 'openai' && size && size !== 'auto'
    ? OPENAI_IMAGE_RATIOS.flatMap((ratio) => OPENAI_IMAGE_TIERS.map((tier) => ({ ratio, tier }))).find(({ ratio, tier }) => resolveOpenAiImageSize(ratio, tier) === size)
    : null
  const customSize = provider === 'openai' && !sized && size !== '' && size !== 'auto' && isValidOpenAiImageSize(size) ? size : ''
  const geminiTask = provider === 'gemini' ? pick(payload.task, GEMINI_IMAGE_TASKS, 'generate') : current.geminiTask
  return normalizeImageApiForm({
    ...current,
    provider,
    models: { ...current.models, [provider]: typeof payload.model === 'string' ? payload.model : '' },
    prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
    openaiRatio: provider === 'openai' ? (sized?.ratio ?? (customSize ? 'custom' : 'auto')) : current.openaiRatio,
    openaiTier: sized?.tier ?? current.openaiTier,
    openaiCustomSize: provider === 'openai' ? customSize : current.openaiCustomSize,
    openaiQuality: payload.quality ?? current.openaiQuality,
    openaiBackground: provider === 'openai' ? (payload.background ?? current.openaiBackground) : current.openaiBackground,
    openaiOutputFormat: provider === 'openai' ? (payload.output_format ?? current.openaiOutputFormat) : current.openaiOutputFormat,
    geminiTask,
    geminiAspectRatio: payload.aspect_ratio ?? current.geminiAspectRatio,
    geminiImageSize: payload.image_size ?? current.geminiImageSize,
    geminiBackground: provider === 'gemini' ? (payload.background ?? 'auto') : current.geminiBackground,
    geminiOutputFormat: provider === 'gemini' ? (payload.output_format ?? 'auto') : current.geminiOutputFormat,
    geminiThinkingLevel: provider === 'gemini' ? (payload.thinking_level ?? '') : current.geminiThinkingLevel,
    geminiGoogleSearch: provider === 'gemini' ? (payload.google_search ?? 'off') : current.geminiGoogleSearch,
    geminiBaseImage: provider === 'gemini' && geminiTask === 'mask_edit' ? null : undefined,
    geminiMaskImage: provider === 'gemini' && geminiTask === 'mask_edit' ? null : undefined,
    references: Array.isArray(payload.references) ? payload.references.map(() => null) : [],
  }, current)
}

/** The fixed output options a chat preset keeps (the request fields other than provider, model, prompt and references). */
export function imageApiPresetOptions(form: ImageApiFormDraft): Record<string, string> {
  const request: Record<string, unknown> = buildImageApiPayload({ ...form, geminiBaseImage: undefined, geminiMaskImage: undefined, references: [] }, '')
  return Object.fromEntries(Object.entries(request).filter((entry): entry is [string, string] => !['provider', 'model', 'prompt', 'image', 'mask', 'image_source_composite_hash'].includes(entry[0]) && typeof entry[1] === 'string'))
}

/** A chat preset's provider, model and options shown as the panel form. */
export function imageApiFormFromPreset(config: { provider: ImageApiProvider; model: string; options: Record<string, string> }): ImageApiFormDraft {
  return imageApiFormFromPayload({ ...config.options, provider: config.provider, model: config.model }, DEFAULT_IMAGE_API_FORM)
}

export function imageApiReferenceCapacity(form: Pick<ImageApiFormDraft, 'provider' | 'models' | 'geminiTask' | 'geminiAspectRatio' | 'geminiImageSize' | 'geminiBackground' | 'geminiOutputFormat' | 'geminiThinkingLevel' | 'geminiGoogleSearch'>) {
  if (form.provider === 'gemini' && resolveGeminiDraftOptions(form).requiresBaseMask) {
    return IMAGE_API_MAX_REFERENCES.gemini - 2
  }
  return IMAGE_API_MAX_REFERENCES[form.provider]
}

/** The picture slots that can take an image now. */
export function imageApiImageTargets(form: ImageApiFormDraft) {
  return [
    ...(form.provider === 'gemini' && resolveGeminiDraftOptions(form).requiresBaseMask ? ['base_image', 'mask'] : []),
    ...(form.references.length < imageApiReferenceCapacity(form) ? ['reference:new'] : []),
    ...form.references.map((_, index) => `reference:${index}`),
  ]
}

/** Fill one picture slot, or clear it without an image; throws when the slot or the reference limit refuses it. */
export function placeImageApiImage(form: ImageApiFormDraft, target: string, image: SelectedImageDraft | undefined, t: (text: { ko: string; en: string }, params?: Record<string, number>) => string): ImageApiFormDraft {
  const next = { ...form, references: [...form.references] }
  if (target === 'base_image') {
    next.geminiBaseImage = image
    if (!image) next.geminiMaskImage = undefined
  } else if (target === 'mask') {
    next.geminiMaskImage = image
  } else if (target === 'reference:new') {
    if (!image) throw new Error(t({ ko: '참조로 넣을 이미지가 없어.', en: 'No image to add as a reference.' }))
    next.references.push(image)
  } else {
    const index = Number(target.split(':')[1])
    if (!(index in next.references)) throw new Error(t({ ko: '참조 칸을 찾지 못했어.', en: 'Reference slot not found' }))
    if (image) next.references[index] = image
    else next.references.splice(index, 1)
  }
  if (next.references.length > imageApiReferenceCapacity(next)) throw new Error(t({ ko: '참조 이미지는 {count}장까지야.', en: 'At most {count} reference images.' }, { count: imageApiReferenceCapacity(next) }))
  return next
}

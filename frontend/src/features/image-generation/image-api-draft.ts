import {
  GEMINI_IMAGE_ASPECT_RATIOS,
  GEMINI_IMAGE_SIZES,
  IMAGE_API_MAX_REFERENCES,
  IMAGE_API_PROVIDERS,
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_OUTPUT_FORMATS,
  OPENAI_IMAGE_QUALITIES,
  OPENAI_IMAGE_RATIOS,
  OPENAI_IMAGE_TIERS,
  isValidOpenAiImageSize,
  resolveOpenAiImageSize,
  type ImageApiProvider,
} from '@conai/shared'
import type { SelectedImageDraft } from './image-generation-shared'

export const OPENAI_IMAGE_RATIO_OPTIONS = [...OPENAI_IMAGE_RATIOS, 'custom'] as const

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
  geminiAspectRatio: string
  geminiImageSize: string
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
  geminiAspectRatio: '1:1',
  geminiImageSize: '1K',
  references: [],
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
    geminiAspectRatio: pick(value.geminiAspectRatio, GEMINI_IMAGE_ASPECT_RATIOS, base.geminiAspectRatio as typeof GEMINI_IMAGE_ASPECT_RATIOS[number]),
    geminiImageSize: pick(value.geminiImageSize, GEMINI_IMAGE_SIZES, base.geminiImageSize as typeof GEMINI_IMAGE_SIZES[number]),
    references: Array.isArray(value.references) ? value.references.map((reference) => (
      reference && typeof reference === 'object' && typeof (reference as SelectedImageDraft).dataUrl === 'string' ? reference as SelectedImageDraft : null
    )) : base.references,
  }
}

/** The queue request for the form; one job per image, so `count` becomes the enqueue count. */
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
    prompt,
    ...(references.length > 0 ? { references } : {}),
  }
  if (form.provider === 'openai') {
    return {
      ...common,
      size: resolveImageApiDraftSize(form),
      quality: form.openaiQuality,
      background: form.openaiBackground,
      output_format: form.openaiOutputFormat,
    }
  }
  return { ...common, aspect_ratio: form.geminiAspectRatio, image_size: form.geminiImageSize }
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

/** The slots of a saved draft, read before normalizing (which empties every slot without an image). */
export function readImageApiReferenceStubs(saved: unknown) {
  const references = asRecord(saved).references
  return Array.isArray(references) ? references.map((reference) => toReferenceStub(asRecord(reference).sourceCompositeHash, asRecord(reference).fileName)) : []
}

/** The library image each reference of a stored request (history "load settings") came from, in slot order. */
export function imageApiReferenceSources(payload: Record<string, unknown>) {
  return Array.isArray(payload.references)
    ? payload.references.map((reference) => toReferenceStub(asRecord(reference).source_composite_hash, asRecord(reference).label))
    : []
}

/** A stored request (history "load settings") back into the form; its references come back as empty slots to fill again. */
export function imageApiFormFromPayload(payload: Record<string, unknown>, current: ImageApiFormDraft): ImageApiFormDraft {
  const provider = pick(payload.provider, IMAGE_API_PROVIDERS, current.provider)
  const size = typeof payload.size === 'string' ? payload.size.trim() : ''
  const sized = provider === 'openai' && size && size !== 'auto'
    ? OPENAI_IMAGE_RATIOS.flatMap((ratio) => OPENAI_IMAGE_TIERS.map((tier) => ({ ratio, tier }))).find(({ ratio, tier }) => resolveOpenAiImageSize(ratio, tier) === size)
    : null
  const customSize = provider === 'openai' && !sized && size !== '' && size !== 'auto' && isValidOpenAiImageSize(size) ? size : ''
  return normalizeImageApiForm({
    ...current,
    provider,
    models: { ...current.models, [provider]: typeof payload.model === 'string' ? payload.model : '' },
    prompt: typeof payload.prompt === 'string' ? payload.prompt : '',
    openaiRatio: provider === 'openai' ? (sized?.ratio ?? (customSize ? 'custom' : 'auto')) : current.openaiRatio,
    openaiTier: sized?.tier ?? current.openaiTier,
    openaiCustomSize: provider === 'openai' ? customSize : current.openaiCustomSize,
    openaiQuality: payload.quality ?? current.openaiQuality,
    openaiBackground: payload.background ?? current.openaiBackground,
    openaiOutputFormat: payload.output_format ?? current.openaiOutputFormat,
    geminiAspectRatio: payload.aspect_ratio ?? current.geminiAspectRatio,
    geminiImageSize: payload.image_size ?? current.geminiImageSize,
    references: Array.isArray(payload.references) ? payload.references.map(() => null) : [],
  }, current)
}

/** The fixed output options a chat preset keeps (the request fields other than provider, model, prompt and references). */
export function imageApiPresetOptions(form: ImageApiFormDraft): Record<string, string> {
  const request: Record<string, unknown> = buildImageApiPayload({ ...form, references: [] }, '')
  return Object.fromEntries(Object.entries(request).filter((entry): entry is [string, string] => !['provider', 'model', 'prompt'].includes(entry[0]) && typeof entry[1] === 'string'))
}

/** A chat preset's provider, model and options shown as the panel form. */
export function imageApiFormFromPreset(config: { provider: ImageApiProvider; model: string; options: Record<string, string> }): ImageApiFormDraft {
  return imageApiFormFromPayload({ ...config.options, provider: config.provider, model: config.model }, DEFAULT_IMAGE_API_FORM)
}

export function imageApiReferenceCapacity(form: Pick<ImageApiFormDraft, 'provider'>) {
  return IMAGE_API_MAX_REFERENCES[form.provider]
}

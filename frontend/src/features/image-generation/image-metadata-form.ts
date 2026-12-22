import { getNaiFixedModelSettings } from '@conai/shared'
import { getImageExtractedPromptSummary, getRawCharacterPrompts, getRawNegativePrompt, getRawPositivePrompt } from '@/lib/image-extracted-prompts'
import type { ImageRecord } from '@/types/image'
import {
  NAI_SAMPLER_OPTIONS,
  NAI_SCHEDULER_OPTIONS,
  normalizeNaiCharacterPromptDrafts,
  supportsNaiCharacterPrompts,
  type NAICharacterPromptDraft,
  type NAIFormDraft,
} from './image-generation-shared'

/**
 * The prompt texts a picture brings to a form, null where it has none. `inlineCharacters`: the form has no character
 * rows, so character prompts join the prompt instead of being lost.
 */
export function generationTextFromImage(image: ImageRecord, { nai, inlineCharacters }: { nai: boolean; inlineCharacters: boolean }): { positive: string | null; negative: string | null } {
  const shown = getImageExtractedPromptSummary(image)
  // The shown text of a NovelAI picture was converted to ComfyUI weights; its own syntax is in the raw parameters.
  const raw = nai ? image.ai_metadata?.raw_nai_parameters : null
  const rawCharacters = getRawCharacterPrompts(raw)
  // The viewer lists a NovelAI picture's characters in its own syntax; this one is converted like the shown prompt.
  const shownCharacters = image.ai_metadata?.prompts?.character_prompt_text?.trim()
  const characters = !inlineCharacters ? [] : rawCharacters.length > 0 ? rawCharacters : shownCharacters ? [shownCharacters] : shown.characterPrompts
  return {
    positive: [getRawPositivePrompt(raw) ?? shown.positivePrompt, ...characters].filter(Boolean).join(', ') || null,
    negative: getRawNegativePrompt(raw) ?? shown.negativePrompt,
  }
}

/** A number out of a picture's metadata as form text; undefined outside the range the form takes. */
function numberText(value: unknown, min: number, max: number) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value
  return typeof number === 'number' && number >= min && number <= max ? String(number) : undefined
}

/** A size on NovelAI's 64px grid: the picture's own, or its ratio fitted into 1024×1024 pixels. */
function naiSizePatch(width: unknown, height: unknown, fit: boolean): Partial<NAIFormDraft> {
  if (typeof width !== 'number' || typeof height !== 'number' || !(width > 0 && height > 0)) return {}
  const scale = Math.sqrt(1024 * 1024 / (width * height))
  // The addend keeps an exact multiple of 64 from falling one step short.
  const side = (value: number) => String(64 * Math.max(1, fit ? Math.floor(value * scale / 64 + 1e-6) : Math.round(value / 64)))
  return { width: side(width), height: side(height) }
}

/**
 * The settings a picture brings to the NAI form, null when it has none; the model never changes. Without NovelAI
 * parameters only the size means anything. `patch.characterPositionAiChoice` belongs to `characters`: leave it out when
 * they are added to rows the form already has.
 */
export function naiSettingsFromImage(image: ImageRecord, form: Pick<NAIFormDraft, 'model'>): { patch: Partial<NAIFormDraft>; characters: NAICharacterPromptDraft[] } | null {
  const raw = image.ai_metadata?.raw_nai_parameters
  const patch = raw ? naiSizePatch(raw.width, raw.height, false) : naiSizePatch(image.width, image.height, true)
  let characters: NAICharacterPromptDraft[] = []

  if (raw) {
    const steps = numberText(raw.steps, 1, 100)
    const scale = numberText(raw.scale, 1, 20)
    const seed = numberText(raw.seed, 0, 4294967288)
    const sampler = NAI_SAMPLER_OPTIONS.find((option) => option.value === raw.sampler)
    const scheduler = NAI_SCHEDULER_OPTIONS.find((option) => option.value === raw.noise_schedule)
    if (!getNaiFixedModelSettings(form.model)) {
      if (steps) patch.steps = steps
      if (sampler) patch.sampler = sampler.value
    }
    if (scale) patch.scale = scale
    if (seed) patch.seed = seed
    if (scheduler) patch.scheduler = scheduler.value
    if (raw.variety_plus !== undefined || raw.skip_cfg_above_sigma !== undefined) {
      patch.varietyPlus = raw.variety_plus === true || typeof raw.skip_cfg_above_sigma === 'number'
    }

    const captions = raw.v4_prompt?.caption?.char_captions
    const negatives = raw.v4_negative_prompt?.caption?.char_captions
    if (supportsNaiCharacterPrompts(form.model) && Array.isArray(captions)) {
      characters = normalizeNaiCharacterPromptDrafts(captions.flatMap((item, index) => {
        const prompt = item?.char_caption
        const uc = negatives?.[index]?.char_caption
        const center = item?.centers?.[0]
        return typeof prompt === 'string' && prompt.trim()
          ? [{ prompt: prompt.trim(), uc: typeof uc === 'string' ? uc.trim() : '', centerX: String(center?.x ?? 0.5), centerY: String(center?.y ?? 0.5) }]
          : []
      }))
      if (characters.length > 0) patch.characterPositionAiChoice = !raw.v4_prompt?.use_coords
    }
  }

  return Object.keys(patch).length > 0 ? { patch, characters } : null
}

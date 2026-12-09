import type { Dispatch, SetStateAction } from 'react'
import {
  GEMINI_IMAGE_BACKGROUNDS,
  GEMINI_IMAGE_TASKS,
  IMAGE_API_PROVIDERS,
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_OUTPUT_FORMATS,
  OPENAI_IMAGE_QUALITIES,
  OPENAI_IMAGE_TIERS,
  isValidOpenAiImageSize,
  type ChatPageField,
  type ChatPageValue,
} from '@conai/shared'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { useChatPageMedia } from '@/features/codex-chat/use-chat-page-media'
import { useChatDraftTransaction } from '@/features/codex-chat/use-chat-draft-transaction'
import { pageChoice, pageFreeText } from '@/features/codex-chat/page-action-helpers'
import { IMAGE_GENERATION_TARGET_GROUP_KEY, useGenerationTargetGroupPath } from '@/features/groups/generation-target-group-store'
import type { GenerationHistoryRecord } from '@/lib/api-image-generation-types'
import { useI18n } from '@/i18n'
import { getImageDraftRevision } from '../image-generation-shared'
import {
  IMAGE_API_COUNT_MAX,
  OPENAI_IMAGE_RATIO_OPTIONS,
  imageApiReferenceCapacity,
  normalizeImageApiForm,
  resolveGeminiDraftOptions,
  resolveImageApiDraftSize,
  type ImageApiFormDraft,
} from '../image-api-draft'
import { useChatArtStyleInsertion } from './use-chat-art-style-insertion'
import { useChatCharacterSettingInsertion } from './use-chat-character-setting-insertion'
import { useChatPresetInsertion } from './use-chat-preset-insertion'
import { useGenerationChatRuns } from './use-generation-chat-runs'
import { useLosslessPngChatField } from './use-generation-image-save-options'

/** Page link for the image API tab: the chat sees and fills the same fields the screen shows for the chosen provider. */
export function useImageApiChatPage(form: ImageApiFormDraft, setForm: Dispatch<SetStateAction<ImageApiFormDraft>>, models: Array<{ id: string }>, records: GenerationHistoryRecord[], generate: () => Promise<boolean>, historyForm: (payload: Record<string, unknown>) => ImageApiFormDraft) {
  const { t } = useI18n()
  const runs = useGenerationChatRuns('imageapi.generate', 'image_api', records, generate)
  const { requestPath: targetGroup } = useGenerationTargetGroupPath(IMAGE_GENERATION_TARGET_GROUP_KEY)
  const openai = form.provider === 'openai'
  const gemini = openai ? null : resolveGeminiDraftOptions(form)
  const capacity = imageApiReferenceCapacity(form)
  const mediaTargets = [
    ...(gemini?.requiresBaseMask ? ['base_image', 'mask'] : []),
    ...(form.references.length < capacity ? ['reference:new'] : []),
    ...form.references.map((_, index) => `reference:${index}`),
  ]
  const media = useChatPageMedia(mediaTargets)
  const presets = useChatPresetInsertion(['prompt'])
  const characterSettings = useChatCharacterSettingInsertion()
  const artStyles = useChatArtStyleInsertion()
  const commit = useChatDraftTransaction(form, setForm)
  const lossless = useLosslessPngChatField()

  const providerFields: ChatPageField[] = openai ? [
    { id: 'openaiRatio', label: t({ ko: '비율 (auto = 모델이 고름, custom = 직접 입력)', en: 'Aspect ratio (auto = model picks, custom = custom size)' }), type: 'select', value: form.openaiRatio, options: [...OPENAI_IMAGE_RATIO_OPTIONS] },
    { id: 'openaiTier', label: t({ ko: '해상도 등급', en: 'Resolution tier' }), type: 'select', value: form.openaiTier, options: [...OPENAI_IMAGE_TIERS] },
    { id: 'openaiCustomSize', label: t({ ko: '직접 입력 크기 (WIDTHxHEIGHT, 비율 custom일 때)', en: 'Custom size (WIDTHxHEIGHT when ratio is custom)' }), type: 'text', value: form.openaiCustomSize },
    { id: 'openaiQuality', label: t({ ko: '품질', en: 'Quality' }), type: 'select', value: form.openaiQuality, options: [...OPENAI_IMAGE_QUALITIES] },
    { id: 'openaiBackground', label: t({ ko: '배경 (transparent는 png/webp만)', en: 'Background (transparent needs png/webp)' }), type: 'select', value: form.openaiBackground, options: [...OPENAI_IMAGE_BACKGROUNDS] },
    { id: 'openaiOutputFormat', label: t({ ko: '형식', en: 'Format' }), type: 'select', value: form.openaiOutputFormat, options: [...OPENAI_IMAGE_OUTPUT_FORMATS] },
  ] : [
    ...(gemini!.caps.supportsSpecialTasks ? [{ id: 'geminiTask', label: t({ ko: '작업 모드 (Nano Banana 3)', en: 'Task (Nano Banana 3)' }), type: 'select' as const, value: gemini!.task, options: [...GEMINI_IMAGE_TASKS] }] : []),
    ...(gemini!.usesAspectRatio ? [{ id: 'geminiAspectRatio', label: t({ ko: '비율', en: 'Aspect ratio' }), type: 'select' as const, value: gemini!.aspectRatio, options: [...gemini!.aspectRatios] }] : []),
    { id: 'geminiImageSize', label: t({ ko: '해상도 (0.5K=3.1 Flash, 8K=Nano Banana 3)', en: 'Resolution (0.5K=3.1 Flash, 8K=Nano Banana 3)' }), type: 'select', value: gemini!.imageSize, options: [...gemini!.sizes] },
    ...(gemini!.supportsBackground ? [{ id: 'geminiBackground', label: t({ ko: '배경 (Nano Banana 3)', en: 'Background (Nano Banana 3)' }), type: 'select' as const, value: gemini!.background, options: [...GEMINI_IMAGE_BACKGROUNDS] }] : []),
    ...(gemini!.usesOutputFormat ? [{ id: 'geminiOutputFormat', label: t({ ko: '형식', en: 'Format' }), type: 'select' as const, value: gemini!.outputFormat, options: [...gemini!.outputFormats] }] : []),
    ...(gemini!.thinkingLevels.length > 0 ? [{ id: 'geminiThinkingLevel', label: t({ ko: 'Thinking 강도 (빈 값은 모델 기본)', en: 'Thinking level (empty = model default)' }), type: 'select' as const, value: gemini!.thinkingLevel, options: ['', ...gemini!.thinkingLevels] }] : []),
    ...(gemini!.googleSearchModes.length > 0 ? [{ id: 'geminiGoogleSearch', label: t({ ko: 'Google 검색 그라운딩 (off · web · web_and_image)', en: 'Google Search grounding (off · web · web_and_image)' }), type: 'select' as const, value: gemini!.googleSearch, options: [...gemini!.googleSearchModes] }] : []),
  ]

  useChatPageRegistration({
    kind: 'image_api', title: t({ ko: '이미지 API 생성', en: 'Image API generation' }), resourceId: 'image_api', localRevision: getImageDraftRevision(form),
    fields: [
      { id: 'provider', label: t({ ko: '공급자 (openai · gemini=나노바나나)', en: 'Provider (openai · gemini = Nano Banana)' }), type: 'select', value: form.provider, options: [...IMAGE_API_PROVIDERS] },
      { id: 'model', label: t({ ko: '모델 (빈 값은 기본 모델)', en: 'Model (empty means default)' }), type: 'select', value: form.models[form.provider], options: [...new Set(['', form.models[form.provider], ...models.map((item) => item.id)])].slice(0, 100) },
      ...(gemini?.requiresPrompt === false ? [] : [{ id: 'prompt', label: t({ ko: '프롬프트 (자연어)', en: 'Prompt (natural language)' }), type: 'text' as const, value: form.prompt }]),
      { id: 'count', label: t({ ko: '생성 개수 (장마다 과금)', en: 'Image count (each image is billed)' }), type: 'number', value: form.count, min: 1, max: IMAGE_API_COUNT_MAX, integer: true },
      ...providerFields,
      { id: 'referenceCount', label: t({ ko: '참조 칸 수 (빈 칸은 다시 첨부)', en: 'Reference slots (reattach empty slots)' }), type: 'number', value: form.references.length, min: 0, max: capacity, integer: true },
      ...lossless.fields,
    ],
    actions: [...runs.actions, ...media.actions, ...presets.actions, ...characterSettings.actions({
      target: pageChoice(['prompt']),
      ...(characterSettings.canReference ? { includeReference: { type: 'boolean' as const } } : {}),
    }, ['target'], 'target prompt = the prompt. includeReference adds the setting reference image as a new reference.'), ...artStyles.actions({}, [], 'Positive goes to prompt. Images become references.', artStyles.canImages)],
    data: {
      recentRuns: runs.recentRuns, generating: runs.generating, media: media.candidates, presets: presets.candidates,
      limits: `${capacity} reference images (${form.provider}${gemini ? `/${gemini.task}` : ''}); 10 MiB each. Count queues that many jobs; Nano Banana 3 layer_decomposition/upscale/svg_layering can return multiple outputs per job.`,
      selected: {
        targetGroup: targetGroup ?? '',
        provider: form.provider,
        model: form.models[form.provider] || 'default',
        ...(gemini ? { task: gemini.task, background: gemini.background, thinkingLevel: gemini.thinkingLevel || 'default', googleSearch: gemini.googleSearch } : {}),
        prompt: pageFreeText(form.prompt.slice(0, 240)),
        size: openai ? resolveImageApiDraftSize(form) : `${gemini!.usesAspectRatio ? `${gemini!.aspectRatio} ` : ''}${gemini!.imageSize}`,
        count: form.count,
        ...(gemini?.requiresBaseMask ? { baseImage: form.geminiBaseImage?.fileName ?? '', maskImage: form.geminiMaskImage?.fileName ?? '' } : {}),
        references: form.references.map((reference) => reference?.fileName ?? ''),
      },
    },
    apply: (patch) => {
      const { rest, commit: commitLossless } = lossless.take(patch)
      setForm(applyImageApiPatch(form, rest, t))
      commitLossless()
    },
    applyAction: async (id, args, assertCurrent) => {
      if (id === 'generation.history_load') return commit(historyForm(await runs.loadHistory(args, assertCurrent)))
      if (await runs.apply(id, args, assertCurrent)) return
      const next = { ...form, references: [...form.references] }
      const target = String(args.fieldId)
      if (id === 'preset.insert') next.prompt = presets.value(args, form.prompt)
      else if (id === 'character_setting.insert') {
        const loaded = await characterSettings.load(args, characterSettings.referenceMode(args.includeReference, characterSettings.canReference))
        assertCurrent()
        next.prompt = characterSettings.text(args, form.prompt, loaded.appearance)
        if (loaded.reference) next.references.push(loaded.reference)
      } else if (id === 'art_style.insert') {
        const loaded = await artStyles.load(args)
        assertCurrent()
        next.prompt = artStyles.append(form.prompt, loaded.positive)
        next.references.push(...loaded.references)
      } else if (id === 'media.clear' || id === 'media.attach') {
        const image = id === 'media.attach' ? await (await media.load(args)).toImage() : undefined
        assertCurrent()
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
      } else throw new Error(t({ ko: '등록되지 않은 이미지 API 입력 작업이야.', en: 'This image API input action is not registered.' }))
      if (next.references.length > imageApiReferenceCapacity(next)) throw new Error(t({ ko: '참조 이미지는 {count}장까지야.', en: 'At most {count} reference images.' }, { count: imageApiReferenceCapacity(next) }))
      assertCurrent()
      return commit(next)
    },
  })
}

function applyImageApiPatch(current: ImageApiFormDraft, patch: Record<string, ChatPageValue>, t: (text: { ko: string; en: string }) => string): ImageApiFormDraft {
  const { model, referenceCount, ...rest } = patch
  const adjusted: Record<string, unknown> = { ...rest }
  if (typeof adjusted.openaiCustomSize === 'string' && adjusted.openaiCustomSize.trim() && adjusted.openaiRatio === undefined) {
    adjusted.openaiRatio = 'custom'
  }
  if (typeof adjusted.openaiRatio === 'string' && adjusted.openaiRatio !== 'custom' && adjusted.openaiCustomSize === undefined) {
    adjusted.openaiCustomSize = ''
  }
  const next = normalizeImageApiForm({ ...current, ...adjusted }, current)
  if (next.provider === 'openai' && next.openaiRatio === 'custom' && !isValidOpenAiImageSize(next.openaiCustomSize.trim())) {
    throw new Error(t({ ko: '직접 입력 크기가 올바르지 않아. 16의 배수 WIDTHxHEIGHT(최대 3840x2160)로 적어줘.', en: 'Invalid custom size. Use multiples of 16 WIDTHxHEIGHT (up to 3840x2160).' }))
  }
  if (typeof model === 'string') next.models = { ...next.models, [next.provider]: model }
  if (referenceCount !== undefined) {
    const count = Number(referenceCount)
    if (!Number.isInteger(count)) throw new Error(t({ ko: '참조 칸 수는 정수여야 해.', en: 'Reference count must be an integer' }))
    next.references = Array.from({ length: Math.max(0, Math.min(imageApiReferenceCapacity(next), count)) }, (_, index) => next.references[index] ?? null)
  }
  return next
}

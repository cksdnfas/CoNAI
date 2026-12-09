import {
  GEMINI_IMAGE_BACKGROUNDS,
  GEMINI_IMAGE_TASKS,
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_OUTPUT_FORMATS,
  OPENAI_IMAGE_QUALITIES,
  OPENAI_IMAGE_RATIOS,
  OPENAI_IMAGE_TIERS,
  resolveOpenAiImageSize,
  type GeminiGoogleSearchMode,
  type GeminiImageBackground,
  type GeminiImageOutputFormat,
  type GeminiImageTask,
  type GeminiThinkingLevel,
} from '@conai/shared'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { useI18n } from '@/i18n'
import { isOpenAiDraftSizeValid, resolveGeminiDraftOptions, type ImageApiFormDraft } from '../image-api-draft'
import { ResolutionPicker } from './resolution-picker'

const options = (values: readonly string[]) => values.map((value) => ({ value, label: value }))

const PRESET_GEMINI_TASKS: readonly GeminiImageTask[] = ['generate', 'svg_layering']

/** The output options of the chosen provider (generation panel and chat preset editor). */
export function ImageApiOutputFields({
  form,
  onChange,
  presetMode = false,
}: {
  form: ImageApiFormDraft
  onChange: (next: Partial<ImageApiFormDraft>) => void
  presetMode?: boolean
}) {
  const { t } = useI18n()
  const auto = t({ ko: '자동', en: 'Auto' })
  const qualityLabels: Record<typeof OPENAI_IMAGE_QUALITIES[number], string> = { auto, low: t({ ko: '낮음', en: 'Low' }), medium: t({ ko: '보통', en: 'Medium' }), high: t({ ko: '높음', en: 'High' }) }
  const backgroundLabels: Record<typeof OPENAI_IMAGE_BACKGROUNDS[number], string> = { auto, opaque: t({ ko: '불투명', en: 'Opaque' }), transparent: t({ ko: '투명', en: 'Transparent' }) }
  const formatLabels: Record<typeof OPENAI_IMAGE_OUTPUT_FORMATS[number], string> = { png: 'PNG', jpeg: 'JPEG', webp: 'WebP' }

  if (form.provider === 'gemini') {
    const resolved = resolveGeminiDraftOptions(form)
    const taskLabels: Record<GeminiImageTask, string> = {
      generate: t({ ko: '생성 / 편집', en: 'Generate / Edit' }),
      upscale: t({ ko: '직접 업스케일', en: 'Direct upscale' }),
      mask_edit: t({ ko: '하드 마스크 편집', en: 'Hard mask edit' }),
      layer_decomposition: t({ ko: '레이어 분해', en: 'Layer decomposition' }),
      svg_layering: t({ ko: '레이어드 SVG', en: 'Layered SVG' }),
    }
    const thinkingLabels: Record<GeminiThinkingLevel, string> = {
      minimal: t({ ko: '최소 (minimal)', en: 'Minimal' }),
      medium: t({ ko: '보통 (medium)', en: 'Medium' }),
      high: t({ ko: '높음 (high)', en: 'High' }),
    }
    const googleSearchLabels: Record<GeminiGoogleSearchMode, string> = {
      off: t({ ko: '끄기', en: 'Off' }),
      web: t({ ko: '웹 검색', en: 'Web search' }),
      web_and_image: t({ ko: '웹 + 이미지 검색', en: 'Web + image search' }),
    }
    const googleSearchInfo = resolved.googleSearch !== 'off'
      ? t({ ko: '실시간 Google 검색 결과를 반영해 생성해 (월 무료 할당 후 검색 요청당 추가 과금).', en: 'Uses live Google Search grounding (billed per search query after monthly free quota).' })
      : undefined
    const geminiFormatLabels: Record<GeminiImageOutputFormat, string> = { auto, png: 'PNG', jpeg: 'JPEG' }
    const taskChoices = presetMode ? PRESET_GEMINI_TASKS : GEMINI_IMAGE_TASKS
    const activeTask = taskChoices.includes(resolved.task) ? resolved.task : 'generate'
    const sizeInfo = resolved.task === 'upscale' && resolved.imageSize === '8K'
      ? t({ ko: '8K 업스케일은 2K 이상 입력이 필요해 (약 $0.34/장).', en: '8K upscale requires >=2K input (~$0.34/image).' })
      : resolved.imageSize === '8K'
        ? t({ ko: '8K 출력 (~67MP, 약 $0.34/장).', en: '8K output (~67MP, ~$0.34/image).' })
        : undefined

    const handleTaskChange = (nextTask: GeminiImageTask) => {
      const patch: Partial<ImageApiFormDraft> = { geminiTask: nextTask }
      if (nextTask === 'upscale' && !(['2K', '4K', '8K'] as const).includes(form.geminiImageSize as '2K' | '4K' | '8K')) {
        patch.geminiImageSize = '2K'
      }
      if (nextTask === 'layer_decomposition') {
        patch.geminiBackground = 'auto'
        patch.geminiOutputFormat = 'png'
        if (!form.geminiThinkingLevel) patch.geminiThinkingLevel = 'high'
      }
      if (nextTask === 'mask_edit' && form.geminiOutputFormat === 'jpeg') {
        patch.geminiOutputFormat = 'png'
      }
      onChange(patch)
    }

    return (
      <div className="grid gap-4 @sm:grid-cols-2">
        {resolved.caps.supportsSpecialTasks ? (
          <Field label={t({ ko: '작업 모드', en: 'Task' })} className="@sm:col-span-2">
            <Select aria-label={t({ ko: '작업 모드', en: 'Task' })} value={activeTask} onChange={(event) => handleTaskChange(event.target.value as GeminiImageTask)}>
              {taskChoices.map((value) => <option key={value} value={value}>{taskLabels[value]}</option>)}
            </Select>
          </Field>
        ) : null}

        {resolved.usesAspectRatio ? (
          <ResolutionPicker
            mode="ratio"
            ratio={resolved.aspectRatio}
            ratios={options(resolved.aspectRatios)}
            onRatioChange={(value) => onChange({ geminiAspectRatio: value })}
            tier={resolved.imageSize}
            tiers={options(resolved.sizes)}
            tierHint={sizeInfo}
            onTierChange={(value) => onChange({ geminiImageSize: value })}
          />
        ) : (
          <Field label={t({ ko: '해상도', en: 'Resolution' })} info={sizeInfo}>
            <Select aria-label={t({ ko: '해상도', en: 'Resolution' })} value={resolved.imageSize} onChange={(event) => onChange({ geminiImageSize: event.target.value })}>
              {resolved.sizes.map((value) => <option key={value} value={value}>{value}</option>)}
            </Select>
          </Field>
        )}

        {resolved.supportsBackground ? (
          <Field label={t({ ko: '배경', en: 'Background' })}>
            <Select
              aria-label={t({ ko: '배경', en: 'Background' })}
              value={resolved.background}
              onChange={(event) => {
                const nextBackground = event.target.value as GeminiImageBackground
                onChange({
                  geminiBackground: nextBackground,
                  ...(nextBackground === 'transparent' && form.geminiOutputFormat === 'jpeg' ? { geminiOutputFormat: 'png' } : {}),
                })
              }}
            >
              {GEMINI_IMAGE_BACKGROUNDS.map((value) => <option key={value} value={value}>{backgroundLabels[value]}</option>)}
            </Select>
          </Field>
        ) : null}

        {resolved.usesOutputFormat ? (
          <Field label={t({ ko: '형식', en: 'Format' })}>
            <Select
              aria-label={t({ ko: '형식', en: 'Format' })}
              value={resolved.outputFormat}
              onChange={(event) => onChange({ geminiOutputFormat: event.target.value as GeminiImageOutputFormat })}
            >
              {resolved.outputFormats.map((value) => <option key={value} value={value}>{geminiFormatLabels[value]}</option>)}
            </Select>
          </Field>
        ) : null}

        {resolved.thinkingLevels.length > 0 ? (
          <Field label={t({ ko: 'Thinking 강도', en: 'Thinking level' })}>
            <Select
              aria-label={t({ ko: 'Thinking 강도', en: 'Thinking level' })}
              value={resolved.thinkingLevel}
              onChange={(event) => onChange({ geminiThinkingLevel: event.target.value as '' | GeminiThinkingLevel })}
            >
              <option value="">
                {resolved.caps.defaultThinkingLevel
                  ? t({ ko: '모델 기본 ({level})', en: 'Model default ({level})' }, { level: resolved.caps.defaultThinkingLevel })
                  : t({ ko: '모델 기본', en: 'Model default' })}
              </option>
              {resolved.thinkingLevels.map((value) => <option key={value} value={value}>{thinkingLabels[value]}</option>)}
            </Select>
          </Field>
        ) : null}

        {resolved.googleSearchModes.length > 0 ? (
          <Field label={t({ ko: 'Google 검색', en: 'Google Search' })} info={googleSearchInfo}>
            <Select
              aria-label={t({ ko: 'Google 검색', en: 'Google Search' })}
              value={resolved.googleSearch}
              onChange={(event) => onChange({ geminiGoogleSearch: event.target.value as GeminiGoogleSearchMode })}
            >
              {resolved.googleSearchModes.map((value) => <option key={value} value={value}>{googleSearchLabels[value]}</option>)}
            </Select>
          </Field>
        ) : null}
      </div>
    )
  }

  const ratioOptions = [
    ...OPENAI_IMAGE_RATIOS.map((value) => ({ value, label: value === 'auto' ? auto : value })),
    { value: 'custom', label: t({ ko: '직접 입력', en: 'Custom' }) },
  ]
  const tierOptions = OPENAI_IMAGE_TIERS.map((tier) => ({
    value: tier,
    label: form.openaiRatio === 'auto' ? tier : `${tier} (${resolveOpenAiImageSize(form.openaiRatio, tier)})`,
  }))
  const handleRatioChange = (value: string) => {
    if (value === 'custom') {
      const resolved = resolveOpenAiImageSize(form.openaiRatio, form.openaiTier)
      onChange({ openaiRatio: 'custom', openaiCustomSize: form.openaiCustomSize || (resolved === 'auto' ? '1024x1024' : resolved) })
      return
    }
    onChange({ openaiRatio: value, openaiCustomSize: '' })
  }
  return (
    <div className="grid gap-4 @sm:grid-cols-2">
      {form.openaiRatio === 'custom' ? (
        <>
          <Field label={t({ ko: '비율', en: 'Aspect Ratio' })}>
            <Select aria-label={t({ ko: '비율', en: 'Aspect Ratio' })} value={form.openaiRatio} onChange={(event) => handleRatioChange(event.target.value)}>
              {ratioOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </Field>
          <Field
            label={t({ ko: '크기 (가로x세로)', en: 'Size (WxH)' })}
            info={t({ ko: '16의 배수, 최대 3840x2160, 비율 1:3~3:1', en: 'Multiples of 16, up to 3840x2160, ratio 1:3–3:1' })}
          >
            <Input
              mono
              value={form.openaiCustomSize}
              placeholder="1536x1024"
              aria-label={t({ ko: '직접 입력 크기', en: 'Custom size' })}
              aria-invalid={!isOpenAiDraftSizeValid(form) || undefined}
              onChange={(event) => onChange({ openaiCustomSize: event.target.value })}
            />
          </Field>
        </>
      ) : (
        <ResolutionPicker
          mode="ratio"
          ratio={form.openaiRatio}
          ratios={ratioOptions}
          onRatioChange={handleRatioChange}
          tier={form.openaiTier}
          tiers={tierOptions}
          tierHint={resolveOpenAiImageSize(form.openaiRatio, form.openaiTier)}
          tierDisabled={form.openaiRatio === 'auto'}
          onTierChange={(value) => onChange({ openaiTier: value })}
        />
      )}
      <Field label={t({ ko: '품질', en: 'Quality' })}>
        <Select aria-label={t({ ko: '품질', en: 'Quality' })} value={form.openaiQuality} onChange={(event) => onChange({ openaiQuality: event.target.value })}>
          {OPENAI_IMAGE_QUALITIES.map((value) => <option key={value} value={value}>{qualityLabels[value]}</option>)}
        </Select>
      </Field>
      <Field label={t({ ko: '배경', en: 'Background' })}>
        <Select aria-label={t({ ko: '배경', en: 'Background' })} value={form.openaiBackground} onChange={(event) => onChange({ openaiBackground: event.target.value, ...(event.target.value === 'transparent' && form.openaiOutputFormat === 'jpeg' ? { openaiOutputFormat: 'png' } : {}) })}>
          {OPENAI_IMAGE_BACKGROUNDS.map((value) => <option key={value} value={value}>{backgroundLabels[value]}</option>)}
        </Select>
      </Field>
      <Field label={t({ ko: '형식', en: 'Format' })}>
        <Select aria-label={t({ ko: '형식', en: 'Format' })} value={form.openaiOutputFormat} onChange={(event) => onChange({ openaiOutputFormat: event.target.value })}>
          {OPENAI_IMAGE_OUTPUT_FORMATS.filter((value) => form.openaiBackground !== 'transparent' || value !== 'jpeg').map((value) => <option key={value} value={value}>{formatLabels[value]}</option>)}
        </Select>
      </Field>
    </div>
  )
}

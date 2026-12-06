import {
  GEMINI_IMAGE_ASPECT_RATIOS,
  GEMINI_IMAGE_SIZES,
  OPENAI_IMAGE_BACKGROUNDS,
  OPENAI_IMAGE_OUTPUT_FORMATS,
  OPENAI_IMAGE_QUALITIES,
  OPENAI_IMAGE_RATIOS,
  OPENAI_IMAGE_TIERS,
  resolveOpenAiImageSize,
} from '@conai/shared'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { useI18n } from '@/i18n'
import { isOpenAiDraftSizeValid, type ImageApiFormDraft } from '../image-api-draft'
import { ResolutionPicker } from './resolution-picker'

const options = (values: readonly string[]) => values.map((value) => ({ value, label: value }))

/** The output options of the chosen provider (generation panel and chat preset editor). */
export function ImageApiOutputFields({ form, onChange }: { form: ImageApiFormDraft; onChange: (next: Partial<ImageApiFormDraft>) => void }) {
  const { t } = useI18n()
  const auto = t({ ko: '자동', en: 'Auto' })
  const qualityLabels: Record<typeof OPENAI_IMAGE_QUALITIES[number], string> = { auto, low: t({ ko: '낮음', en: 'Low' }), medium: t({ ko: '보통', en: 'Medium' }), high: t({ ko: '높음', en: 'High' }) }
  const backgroundLabels: Record<typeof OPENAI_IMAGE_BACKGROUNDS[number], string> = { auto, opaque: t({ ko: '불투명', en: 'Opaque' }), transparent: t({ ko: '투명', en: 'Transparent' }) }
  const formatLabels: Record<typeof OPENAI_IMAGE_OUTPUT_FORMATS[number], string> = { png: 'PNG', jpeg: 'JPEG', webp: 'WebP' }
  if (form.provider === 'gemini') {
    const geminiSizes: readonly string[] = form.models.gemini === 'gemini-3.1-flash-image' ? GEMINI_IMAGE_SIZES : GEMINI_IMAGE_SIZES.filter((size) => size !== '0.5K')
    return (
      <div className="grid gap-4 @sm:grid-cols-2">
        <ResolutionPicker
          mode="ratio"
          ratio={form.geminiAspectRatio}
          ratios={options(GEMINI_IMAGE_ASPECT_RATIOS)}
          onRatioChange={(value) => onChange({ geminiAspectRatio: value })}
          tier={geminiSizes.includes(form.geminiImageSize) ? form.geminiImageSize : '1K'}
          tiers={options(geminiSizes)}
          onTierChange={(value) => onChange({ geminiImageSize: value })}
        />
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

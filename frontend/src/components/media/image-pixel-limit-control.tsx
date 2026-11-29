import { useState } from 'react'
import { formatMegapixels, IMAGE_SAVE_MAX_PIXELS_LIMITS, IMAGE_SAVE_PIXEL_PRESETS } from '@conai/shared'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { Select } from '@/components/ui/select'
import { useI18n } from '@/i18n'

const MP = 1_000_000

/** Saved-image pixel budget: a preset dropdown (MP · screen class) or a custom value in MP. */
export function ImagePixelLimitControl({ value, onChange, disabled, ariaLabel }: {
  value: number
  onChange: (maxPixels: number) => void
  disabled?: boolean
  ariaLabel: string
}) {
  const { t } = useI18n()
  const isPreset = IMAGE_SAVE_PIXEL_PRESETS.some((preset) => preset.pixels === value)
  const [customPicked, setCustomPicked] = useState(false)
  const custom = customPicked || !isPreset

  return (
    <div className="flex w-full gap-2">
      <Select
        variant="settings"
        className="min-w-0 flex-1"
        aria-label={ariaLabel}
        disabled={disabled}
        value={custom ? 'custom' : String(value)}
        onChange={(event) => {
          const next = event.target.value
          setCustomPicked(next === 'custom')
          if (next !== 'custom') onChange(Number(next))
        }}
      >
        {IMAGE_SAVE_PIXEL_PRESETS.map((preset) => (
          <option key={preset.pixels} value={preset.pixels}>{formatMegapixels(preset.pixels)} · {preset.label}</option>
        ))}
        <option value="custom">{t({ ko: '직접 입력', en: 'Custom' })}</option>
      </Select>
      {custom ? (
        <NumberStepperInput
          className="w-36 shrink-0"
          variant="settings"
          aria-label={t({ ko: '최대 화소 수 (MP)', en: 'Max pixel count (MP)' })}
          title="MP"
          min={IMAGE_SAVE_MAX_PIXELS_LIMITS.min / MP}
          max={IMAGE_SAVE_MAX_PIXELS_LIMITS.max / MP}
          step={0.1}
          precision={1}
          disabled={disabled}
          value={Math.round(value / (MP / 10)) / 10}
          onValueCommit={(next) => onChange(Math.round((Number(next) || IMAGE_SAVE_MAX_PIXELS_LIMITS.min / MP) * MP))}
        />
      ) : null}
    </div>
  )
}

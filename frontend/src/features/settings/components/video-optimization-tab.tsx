import { Select } from '@/components/ui/select'
import { RowGroup } from '@/components/ui/row-group'
import { SettingRow } from '@/components/ui/setting-row'
import { useI18n } from '@/i18n'
import type { VideoOptimizationSettings } from '@conai/shared'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { SectionDirtyBadge } from './settings-section-status'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { FieldInfo } from '@/components/ui/field'
import { VIDEO_OPTIMIZATION_PRESETS } from '../video-optimization-presets'
import { ChatFilledLabel } from './settings-filled-label'
import { SettingsRowsSkeleton } from './settings-rows'

/** Select value shown when CRF/audio no longer match any preset; never sent to the server. */
const CUSTOM_PRESET_VALUE = 'custom'

interface VideoOptimizationTabProps {
  videoOptimizationDraft: VideoOptimizationSettings | null
  onPatchVideoOptimization: (patch: Partial<VideoOptimizationSettings>) => void
  hasChanges: boolean
}

/** Render H.264 MP4 optimization defaults for upload, generated-output, and backup video flows. */
export function VideoOptimizationTab({
  videoOptimizationDraft,
  onPatchVideoOptimization,
  hasChanges,
}: VideoOptimizationTabProps) {
  const { t } = useI18n()
  const isEnabled = videoOptimizationDraft?.enabled === true
  // Editing CRF/audio by hand leaves the named preset behind, so show "Custom" instead of a stale name.
  const matchedPreset = videoOptimizationDraft
    ? VIDEO_OPTIMIZATION_PRESETS.find((preset) => preset.crf === videoOptimizationDraft.crf && preset.audioBitrateKbps === videoOptimizationDraft.audioBitrateKbps)
    : undefined

  const presetLabel = t({ ko: '프리셋', en: 'Preset' })
  const audioLabel = t({ ko: '오디오 비트레이트(kbps)', en: 'Audio bitrate (kbps)' })
  const crfLabel = t({ ko: '화질 (CRF)', en: 'Quality (CRF)' })

  return (
    <RowGroup
      data-settings-group="video-optimization"
      className="scroll-mt-36"
      heading={<>{t({ ko: '영상 저장', en: 'Video saving' })} <FieldInfo>{t({
        ko: '업로드하거나 생성한 영상은 원본을 보존하고 백그라운드에서 H.264 MP4 재생본을 만들어. 백업에서 가져오는 영상만 저장할 때 변환해.',
        en: 'CoNAI keeps the originals of uploaded and generated videos and creates H.264 MP4 playback copies in the background. Only videos imported from backups are converted on save.',
      })}</FieldInfo></>}
      actions={<SectionDirtyBadge dirty={hasChanges} />}
    >
      {videoOptimizationDraft ? (
        <>
          <SettingsSwitchRow
            checked={videoOptimizationDraft.enabled}
            onCheckedChange={(checked) => onPatchVideoOptimization({ enabled: checked })}
            label={<ChatFilledLabel fieldId="videoOptimization.enabled">{t({ ko: '비디오 최적화 사용', en: 'Enable video optimization' })}</ChatFilledLabel>}
          />

          <SettingRow label={<ChatFilledLabel fieldId="videoOptimization.preset">{presetLabel}</ChatFilledLabel>} controlWidth="standard">
            <Select
              variant="settings"
              aria-label={presetLabel}
              value={matchedPreset?.value ?? CUSTOM_PRESET_VALUE}
              disabled={!isEnabled}
              onChange={(event) => {
                const nextPreset = VIDEO_OPTIMIZATION_PRESETS.find((preset) => preset.value === event.target.value)
                if (!nextPreset) return
                onPatchVideoOptimization({
                  preset: nextPreset.value,
                  crf: nextPreset.crf,
                  audioBitrateKbps: nextPreset.audioBitrateKbps,
                })
              }}
            >
              {VIDEO_OPTIMIZATION_PRESETS.map((preset) => (
                <option key={preset.value} value={preset.value}>{t(preset.label)}</option>
              ))}
              {matchedPreset ? null : <option value={CUSTOM_PRESET_VALUE} disabled>{t({ ko: '사용자 지정', en: 'Custom' })}</option>}
            </Select>
          </SettingRow>

          <SettingRow label={<ChatFilledLabel fieldId="videoOptimization.audioBitrateKbps">{audioLabel}</ChatFilledLabel>} controlWidth="standard">
            <NumberStepperInput
              disabled={!isEnabled}
              min={32}
              max={320}
              variant="settings"
              aria-label={audioLabel}
              value={videoOptimizationDraft.audioBitrateKbps}
              onValueCommit={(nextValue) => onPatchVideoOptimization({ audioBitrateKbps: Number(nextValue) || 32 })}
            />
          </SettingRow>

          <SettingRow label={<ChatFilledLabel fieldId="videoOptimization.crf">{crfLabel}</ChatFilledLabel>} controlWidth="standard">
            <NumberStepperInput
              disabled={!isEnabled}
              min={18}
              max={40}
              variant="settings"
              aria-label={crfLabel}
              value={videoOptimizationDraft.crf}
              onValueCommit={(nextValue) => onPatchVideoOptimization({ crf: Number(nextValue) || 18 })}
            />
          </SettingRow>

          <SettingsSwitchRow
            checked={videoOptimizationDraft.applyToUpload}
            disabled={!isEnabled}
            onCheckedChange={(checked) => onPatchVideoOptimization({ applyToUpload: checked })}
            label={<ChatFilledLabel fieldId="videoOptimization.applyToUpload">{t({ ko: '업로드 비디오에 적용', en: 'Apply to uploaded videos' })}</ChatFilledLabel>}
          />
          <SettingsSwitchRow
            checked={videoOptimizationDraft.applyToGeneratedOutputs}
            disabled={!isEnabled}
            onCheckedChange={(checked) => onPatchVideoOptimization({ applyToGeneratedOutputs: checked })}
            label={<ChatFilledLabel fieldId="videoOptimization.applyToGeneratedOutputs">{t({ ko: '생성 결과 비디오에 적용', en: 'Apply to generated output videos' })}</ChatFilledLabel>}
          />
          <SettingsSwitchRow
            checked={videoOptimizationDraft.applyToBackupImports}
            disabled={!isEnabled}
            onCheckedChange={(checked) => onPatchVideoOptimization({ applyToBackupImports: checked })}
            label={<ChatFilledLabel fieldId="videoOptimization.applyToBackupImports">{t({ ko: '백업 유입 비디오에 적용', en: 'Apply to backup-imported videos' })}</ChatFilledLabel>}
          />
        </>
      ) : (
        <SettingsRowsSkeleton rows={4} />
      )}
    </RowGroup>
  )
}

import type { ReactNode } from 'react'
import { Badge } from '@/components/ui/badge'
import { Inset } from '@/components/ui/inset'
import { RowGroup } from '@/components/ui/row-group'
import { Select } from '@/components/ui/select'
import { SettingRow } from '@/components/ui/setting-row'
import { Text } from '@/components/ui/text'
import type { TaggerModel, TaggerModelGroup, TaggerModelInfo, TaggerSettings } from '@conai/shared'
import { useI18n } from '@/i18n'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { ChatFilledLabel } from './settings-filled-label'
import { SettingsRowsSkeleton } from './settings-rows'

const MODEL_GROUPS: { id: TaggerModelGroup; label: { ko: string; en: string } }[] = [
  { id: 'haruka', label: { ko: 'Haruka (최신 · 기본)', en: 'Haruka (Latest · Default)' } },
  { id: 'pixai', label: { ko: 'PixAI (GPU 전용)', en: 'PixAI (GPU only)' } },
  { id: 'wd-v3', label: { ko: 'WD v3 (SmilingWolf · 2024)', en: 'WD v3 (SmilingWolf · 2024)' } },
]

const WD_V3_NOTE = { ko: '2024년 WD v3 경량 모델, CPU에서도 빠름 · 일반·캐릭터·등급 태그', en: 'Light 2024 WD v3 model, fast on CPU · general, character and rating tags' }

const MODEL_NOTES: Partial<Record<TaggerModel, { ko: string; en: string }>> = {
  haruka: { ko: 'CPU(8스레드) 약 0.4–0.5초 · GPU 약 30ms · 일반·캐릭터·작품·작가 태그', en: 'CPU (8 threads) ~0.4–0.5 s · GPU ~30 ms · general, character, series and artist tags' },
  'pixai-v1': { ko: '1008px 고해상도 · 작품·작가·메타 태그 · 자체 기준값 사용(아래 일반/캐릭터 기준값 미적용)', en: '1008px input · series, artist and meta tags · uses its own thresholds (the two below do not apply)' },
  vit: WD_V3_NOTE,
  swinv2: WD_V3_NOTE,
  convnext: WD_V3_NOTE,
}

interface TaggerSettingsCardProps {
  heading: ReactNode
  actions?: ReactNode
  taggerDraft: TaggerSettings | null
  taggerModels: TaggerModelInfo[]
  onPatchTagger: (patch: Partial<TaggerSettings>) => void
}

export function TaggerSettingsCard({
  heading,
  actions,
  taggerDraft,
  taggerModels,
  onPatchTagger,
}: TaggerSettingsCardProps) {
  const { t } = useI18n()
  const isEnabled = taggerDraft?.enabled === true
  const selectedModel = taggerModels.find((model) => model.name === taggerDraft?.model)
  const thresholdsDisabled = selectedModel?.supportsThresholdSliders === false
  const selectedNote = selectedModel ? MODEL_NOTES[selectedModel.name] : undefined
  const optionSuffix = (model: TaggerModelInfo) => {
    if (model.requiresGpu) return model.available === false ? t({ ko: ' · GPU 필요', en: ' · needs a GPU' }) : ' · GPU'
    return model.recommended ? t({ ko: ' · 기본', en: ' · Default' }) : ''
  }
  const selectModel = (name: TaggerModel) => {
    const needsGpu = taggerModels.some((model) => model.name === name && model.requiresGpu)
    onPatchTagger(needsGpu && taggerDraft?.device === 'cpu' ? { model: name, device: 'auto' } : { model: name })
  }
  const labels = {
    model: t({ ko: '모델', en: 'Model' }),
    device: t({ ko: '실행 장치', en: 'Device' }),
    general: t({ ko: '일반 태그 기준값', en: 'General tag threshold' }),
    character: t({ ko: '캐릭터 기준값', en: 'Character threshold' }),
    unload: t({ ko: '자동 언로드(분)', en: 'Auto unload (minutes)' }),
  }

  return (
    <RowGroup heading={heading} actions={actions}>
      {taggerDraft ? (
        <>
          <SettingsSwitchRow
            checked={taggerDraft.enabled}
            onCheckedChange={(checked) => onPatchTagger({ enabled: checked })}
            label={<ChatFilledLabel fieldId="tagger.enabled">{t({ ko: '태거 활성화', en: 'Enable tagger' })}</ChatFilledLabel>}
          />

          <SettingsSwitchRow
            checked={taggerDraft.autoTagOnUpload}
            disabled={!isEnabled}
            onCheckedChange={(checked) => onPatchTagger({ autoTagOnUpload: checked })}
            label={<ChatFilledLabel fieldId="tagger.autoTagOnUpload">{t({ ko: '업로드 시 자동 태깅', en: 'Auto tag on upload' })}</ChatFilledLabel>}
          />

          <SettingRow label={<ChatFilledLabel fieldId="tagger.model">{labels.model}</ChatFilledLabel>} controlWidth="standard">
            <Select variant="settings" aria-label={labels.model} value={taggerDraft.model} disabled={!isEnabled} onChange={(event) => selectModel(event.target.value as TaggerModel)}>
              {MODEL_GROUPS.map((group) => {
                const models = taggerModels.filter((model) => model.group === group.id)
                return models.length > 0 ? (
                  <optgroup key={group.id} label={t(group.label)}>
                    {models.map((model) => (
                      <option key={model.name} value={model.name} disabled={model.available === false && model.name !== taggerDraft.model}>
                        {`${model.label} (${model.trainingCutoff})${optionSuffix(model)}`}
                      </option>
                    ))}
                  </optgroup>
                ) : null
              })}
            </Select>
          </SettingRow>

          {selectedModel ? (
            <div className="border-b border-line pb-3 pt-1">
              <Inset padding="sm" className="space-y-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {selectedModel.recommended ? <Badge size="sm" variant="default" casing="sentence">{t({ ko: '기본 권장', en: 'Default' })}</Badge> : null}
                  {selectedModel.requiresGpu ? (
                    <Badge size="sm" variant={selectedModel.available === false ? 'destructive' : 'warning'} casing="sentence">
                      {selectedModel.available === false
                        ? t({ ko: 'CUDA GPU 필요 (현재 불가)', en: 'CUDA GPU required (unavailable)' })
                        : t({ ko: 'CUDA GPU 전용 · CPU 불가', en: 'CUDA GPU only · No CPU' })}
                    </Badge>
                  ) : (
                    <Badge size="sm" variant="info" casing="sentence">{t({ ko: 'CPU · GPU 지원', en: 'CPU & GPU' })}</Badge>
                  )}
                  <Badge size="sm" variant="secondary" casing="sentence">{t({ ko: `학습 컷오프 ${selectedModel.trainingCutoff}`, en: `Cutoff ${selectedModel.trainingCutoff}` })}</Badge>
                  <Badge size="sm" variant="secondary" casing="sentence">{t({ ko: `${selectedModel.tagCount.toLocaleString()} 태그`, en: `${selectedModel.tagCount.toLocaleString()} tags` })}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <Text as="span" variant="caption" mono>{`GPU VRAM ${selectedModel.vramEstimate}`}</Text>
                  {selectedModel.ramEstimate ? (
                    <Text as="span" variant="caption" mono>{t({ ko: `시스템 RAM ${selectedModel.ramEstimate}`, en: `System RAM ${selectedModel.ramEstimate}` })}</Text>
                  ) : (
                    <Text as="span" variant="caption" tone="warning">{t({ ko: 'CPU 실행 불가 (1008px)', en: 'Unsupported on CPU (1008px)' })}</Text>
                  )}
                  <Text as="span" variant="caption" mono>{t({ ko: `다운로드 ${selectedModel.downloadSize}`, en: `Download ${selectedModel.downloadSize}` })}</Text>
                </div>
                <Text variant="caption" tone="muted">{selectedNote ? t(selectedNote) : selectedModel.description}</Text>
              </Inset>
            </div>
          ) : null}

          <SettingRow label={<ChatFilledLabel fieldId="tagger.device">{labels.device}</ChatFilledLabel>} controlWidth="standard">
            <Select variant="settings" aria-label={labels.device} value={taggerDraft.device} disabled={!isEnabled} onChange={(event) => onPatchTagger({ device: event.target.value as TaggerSettings['device'] })}>
              <option value="auto">{t({ ko: '자동 (GPU 우선)', en: 'Auto (GPU if available)' })}</option>
              <option value="cpu" disabled={taggerModels.some((model) => model.name === taggerDraft.model && model.requiresGpu)}>{t({ ko: 'CPU (느림, GPU 불필요)', en: 'CPU (slower, no GPU needed)' })}</option>
              <option value="cuda">{t({ ko: 'GPU (NVIDIA CUDA)', en: 'GPU (NVIDIA CUDA)' })}</option>
            </Select>
          </SettingRow>

          <SettingRow label={<ChatFilledLabel fieldId="tagger.generalThreshold">{labels.general}</ChatFilledLabel>} controlWidth="standard">
            <NumberStepperInput min={0} max={1} step={0.01} variant="settings" aria-label={labels.general} disabled={!isEnabled || thresholdsDisabled} value={taggerDraft.generalThreshold} onValueCommit={(nextValue) => onPatchTagger({ generalThreshold: Number(nextValue) || 0 })} />
          </SettingRow>

          <SettingRow label={<ChatFilledLabel fieldId="tagger.characterThreshold">{labels.character}</ChatFilledLabel>} controlWidth="standard">
            <NumberStepperInput min={0} max={1} step={0.01} variant="settings" aria-label={labels.character} disabled={!isEnabled || thresholdsDisabled} value={taggerDraft.characterThreshold} onValueCommit={(nextValue) => onPatchTagger({ characterThreshold: Number(nextValue) || 0 })} />
          </SettingRow>

          <SettingsSwitchRow
            checked={taggerDraft.keepModelLoaded}
            disabled={!isEnabled}
            onCheckedChange={(checked) => onPatchTagger({ keepModelLoaded: checked })}
            label={<ChatFilledLabel fieldId="tagger.keepModelLoaded">{t({ ko: '모델 메모리 유지', en: 'Keep model in memory' })}</ChatFilledLabel>}
          />

          <SettingRow label={<ChatFilledLabel fieldId="tagger.autoUnloadMinutes">{labels.unload}</ChatFilledLabel>} controlWidth="standard">
            <NumberStepperInput min={1} variant="settings" aria-label={labels.unload} disabled={!isEnabled || taggerDraft.keepModelLoaded} value={taggerDraft.autoUnloadMinutes} onValueCommit={(nextValue) => onPatchTagger({ autoUnloadMinutes: Number(nextValue) || 1 })} />
          </SettingRow>
        </>
      ) : (
        <SettingsRowsSkeleton rows={4} />
      )}
    </RowGroup>
  )
}

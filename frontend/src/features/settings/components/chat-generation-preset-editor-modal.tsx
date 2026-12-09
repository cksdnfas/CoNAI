import { useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, Download, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Chip, ToggleChip } from '@/components/ui/chip'
import { EditorFooter } from '@/components/ui/editor-footer'
import { Field, FieldInfo } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Modal, ModalBody } from '@/components/ui/modal'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { Select } from '@/components/ui/select'
import { SettingRow } from '@/components/ui/setting-row'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { Textarea } from '@/components/ui/textarea'
import {
  getNaiFixedFieldsError,
  getNaiFixedNegativeHint,
  getNaiVibesUnsupportedMessage,
  NAI_FIXED_MODEL_FIELD_HINT,
  NAI_MODEL_OPTIONS,
  NAI_RESOLUTION_PRESETS,
  NAI_SAMPLER_OPTIONS,
  NAI_SCHEDULER_OPTIONS,
  supportsNaiVibes,
} from '@/features/image-generation/image-generation-shared'
import { useI18n } from '@/i18n'
import {
  CHAT_ADMIN_PROFILES_QUERY_KEY,
  CHAT_GENERATION_PRESETS_QUERY_KEY,
  createChatGenerationPreset,
  updateChatGenerationPreset,
  type ChatCodexPresetConfig,
  type ChatComfyPresetConfig,
  type ChatGenerationPreset,
  type ChatGraphPresetConfig,
  type ChatGenerationPresetKind,
  type ChatGenerationPresetInput,
  type ChatImageApiPresetConfig,
  type ChatNaiPresetConfig,
} from '@/lib/api-codex-chat'
import { getImageApiModels } from '@/lib/api-image-api'
import { SegmentedTabBar } from '@/components/common/segmented-tab-bar'
import { ImageApiOutputFields } from '@/features/image-generation/components/image-api-output-fields'
import { DEFAULT_IMAGE_API_FORM, imageApiFormFromPreset, imageApiPresetOptions, type ImageApiFormDraft } from '@/features/image-generation/image-api-draft'
import { getGenerationCustomDropdownLists, getGenerationWorkflows } from '@/lib/api-image-generation-workflows'
import { getGraphWorkflow, getGraphWorkflows } from '@/lib/api-module-graph'
import type { GraphWorkflowExposedInput } from '@/lib/api-module-graph-types'
import { getCodexGenerationModels } from '@/lib/api-image-generation-queue'
import { CodexModelSelect } from '@/features/image-generation/components/codex-model-select'
import { CODEX_ASPECT_RATIO_OPTIONS, CODEX_RESOLUTION_OPTIONS, isSizedCodexAspectRatioOption, resolveCodexSize } from '@/features/image-generation/codex-size'
import type { WorkflowMarkedField } from '@/lib/api-image-generation-types'
import { TYPED_FIELD_RANDOM_OPTION_VALUE } from '@/features/shared-fields/typed-field-input'
import { isHiddenWorkflowField } from '@/features/image-generation/workflow-field-choices'
import { useChatResourceEditor } from './use-chat-resource-editor'
import { EditorGroup } from '@/components/ui/editor-group'
import { EmptyState } from '@/components/ui/empty-state'
import { Text } from '@/components/ui/text'
import { downloadChatGenerationPresetFile } from './chat-generation-preset-file'
import { useChatResourceDelete } from './use-chat-resource-actions'
import { EMPTY_PROMPTING, PresetPromptingFields, promptingInputOf } from './chat-generation-preset-prompting'
import { CHAT_DOCK_INSET, useSettingsEditorChatPage } from './use-settings-editor-chat-page'
import { ChatFilledLabel } from '@/features/codex-chat/chat-page-context'
import { getNaiFixedModelSettings, getNaiUcPresetText, IMAGE_API_PROVIDER_LABELS, IMAGE_API_PROVIDERS, isValidOpenAiImageSize, type ChatPageField, type ChatPageValue, type ImageApiProvider } from '@conai/shared'

export const EMPTY_NAI_PRESET: ChatNaiPresetConfig = {
  model: 'nai-diffusion-4-5-curated',
  sampler: 'k_euler_ancestral',
  noiseSchedule: 'karras',
  steps: 28,
  scale: 5,
  varietyPlus: false,
  transparentBackground: false,
  promptPrefix: '',
  promptSuffix: '',
  negativePrompt: '',
  sizes: [{ label: 'Portrait 832×1216', width: 832, height: 1216 }],
  characters: [],
  useCoords: false,
  vibes: [],
  characterRefs: [],
}

export const EMPTY_CODEX_PRESET: ChatCodexPresetConfig = {
  model: '',
  promptPrefix: '',
  promptSuffix: '',
  negativePrompt: '',
  sizes: [{ label: '1:1', width: 1024, height: 1024 }],
  characterReference: 'none',
}

export const EMPTY_IMAGE_API_PRESET: ChatImageApiPresetConfig = {
  provider: 'openai',
  model: '',
  promptPrefix: '',
  promptSuffix: '',
  options: imageApiPresetOptions(DEFAULT_IMAGE_API_FORM),
  characterReference: 'none',
}

const PRESET_KIND_OPTIONS: Array<{ value: ChatGenerationPresetKind; label: string }> = [
  { value: 'nai', label: 'NovelAI' },
  { value: 'comfyui', label: 'ComfyUI' },
  { value: 'codex', label: 'Codex' },
  { value: 'image_api', label: '이미지 API' },
  { value: 'graph', label: '모듈 그래프' },
]

const EMPTY_GRAPH_PRESET: ChatGraphPresetConfig = { workflowId: 0, fixedInputs: {}, exposedInputIds: [] }

function emptyDraft(kind: ChatGenerationPresetKind): ChatGenerationPresetInput {
  if (kind === 'nai') return { name: '', instruction: '', kind, nai: EMPTY_NAI_PRESET, comfyui: null, codex: null, prompting: EMPTY_PROMPTING }
  if (kind === 'codex') return { name: '', instruction: '', kind, nai: null, comfyui: null, codex: EMPTY_CODEX_PRESET, prompting: EMPTY_PROMPTING }
  if (kind === 'image_api') return { name: '', instruction: '', kind, nai: null, comfyui: null, codex: null, imageApi: EMPTY_IMAGE_API_PRESET, prompting: EMPTY_PROMPTING }
  if (kind === 'graph') return { name: '', instruction: '', kind, nai: null, comfyui: null, codex: null, graph: EMPTY_GRAPH_PRESET, prompting: EMPTY_PROMPTING }
  return { name: '', instruction: '', kind, nai: null, comfyui: { workflowId: 0, serverId: null, serverTag: null, fixedInputs: {}, exposedFieldIds: [] }, codex: null, prompting: EMPTY_PROMPTING }
}

const CODEX_SIZED_ASPECTS = CODEX_ASPECT_RATIO_OPTIONS.filter(isSizedCodexAspectRatioOption)

/** A Codex preset size: the aspect ratio is the label the model picks by, scaled to the preset's long edge. */
function codexSizeOf(aspect: string, resolution: string) {
  const [width, height] = (resolveCodexSize(aspect, resolution) ?? '1024x1024').split('x').map(Number)
  return { label: aspect, width, height }
}

/** The Codex setup: model, the fixed text around the scene, the sizes the model may pick, and the reference image. */
function CodexPresetFields({ config, onChange }: { config: ChatCodexPresetConfig; onChange: (config: ChatCodexPresetConfig) => void }) {
  const { t } = useI18n()
  const patch = (next: Partial<ChatCodexPresetConfig>) => onChange({ ...config, ...next })
  const modelsQuery = useQuery({ queryKey: ['codex-generation-models'], queryFn: getCodexGenerationModels, staleTime: 60_000, retry: false })
  const resolution = String(Math.max(...config.sizes.map((size) => Math.max(size.width, size.height)), 0) || 1024)
  const resolutionOptions = CODEX_RESOLUTION_OPTIONS.some((option) => option.value === resolution) ? CODEX_RESOLUTION_OPTIONS : [...CODEX_RESOLUTION_OPTIONS, { value: resolution, label: `${resolution}px` }]
  const sizeKey = (size: { width: number; height: number }) => `${size.width}x${size.height}`
  const toggleAspect = (aspect: string) => {
    const option = codexSizeOf(aspect, resolution)
    const index = config.sizes.findIndex((size) => size.label === aspect || sizeKey(size) === sizeKey(option))
    if (index >= 0) {
      if (config.sizes.length === 1) return
      patch({ sizes: config.sizes.filter((_, i) => i !== index) })
    } else {
      patch({ sizes: [...config.sizes, option] })
    }
  }
  // A size saved outside the aspect list (another long edge) stays listed so it can be removed.
  const custom = config.sizes.filter((size) => !CODEX_SIZED_ASPECTS.some((option) => option.value === size.label && sizeKey(size) === sizeKey(codexSizeOf(option.value, resolution))))

  return (
    <div className="space-y-4">
      <EditorGroup label={t({ ko: '생성 설정', en: 'Generation' })}>
        <div className="grid gap-3 md:grid-cols-2">
          <Field label={<ChatFilledLabel fieldId="model">{t({ ko: '모델', en: 'Model' })}</ChatFilledLabel>}>
            <CodexModelSelect variant="settings" value={config.model} models={modelsQuery.data?.data.models} onChange={(model) => patch({ model })} aria-label={t({ ko: 'Codex 모델', en: 'Codex model' })} />
          </Field>
          <Field label={t({ ko: '해상도 (긴 변)', en: 'Resolution (long edge)' })}>
            <Select variant="settings" value={resolution} onChange={(event) => patch({ sizes: config.sizes.map((size) => CODEX_SIZED_ASPECTS.some((option) => option.value === size.label) ? codexSizeOf(size.label, event.target.value) : size) })}>
              {resolutionOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </Field>
        </div>
        <div className="border-t border-line">
          <SettingsSwitchRow
            label={t({ ko: '기준 이미지 참고', en: 'Use the reference image' })}
            info={t({ ko: '프로필의 기준 이미지를 참고 이미지로 함께 보내.', en: "Sends the profile's reference image along as a visual reference." })}
            checked={config.characterReference === 'reference'}
            onCheckedChange={(checked) => patch({ characterReference: checked ? 'reference' : 'none' })}
          />
        </div>
      </EditorGroup>
      <EditorGroup label={t({ ko: '모델이 고를 수 있는 비율', en: 'Ratios the model may pick' })} info={t({ ko: '하나만 고르면 크기 필드가 모델에게 보이지 않아.', en: 'With one ratio picked, the model sees no size field.' })}>
        <div className="flex flex-wrap gap-1.5">
          {CODEX_SIZED_ASPECTS.map((option) => {
            const size = codexSizeOf(option.value, resolution)
            const pressed = config.sizes.some((entry) => entry.label === option.value || sizeKey(entry) === sizeKey(size))
            return <ToggleChip key={option.value} size="sm" pressed={pressed} disabled={pressed && config.sizes.length === 1} onClick={() => toggleAspect(option.value)}>{`${option.label} · ${size.width}×${size.height}`}</ToggleChip>
          })}
          {custom.filter((size) => !CODEX_SIZED_ASPECTS.some((option) => option.value === size.label)).map((size) => (
            <ToggleChip key={`custom-${size.label}`} size="sm" pressed disabled={config.sizes.length === 1} onClick={() => patch({ sizes: config.sizes.filter((entry) => entry !== size) })}>{`${size.label} · ${size.width}×${size.height}`}</ToggleChip>
          ))}
        </div>
      </EditorGroup>
      <EditorGroup label={t({ ko: '고정 프롬프트', en: 'Fixed prompt' })} info={t({ ko: '모델은 장면만 문장으로 써. 서버가 앞부분, 장면, 뒷부분 순서로 합쳐.', en: 'The model writes only the scene, in sentences; the server joins before, scene, after.' })}>
        <Field label={<ChatFilledLabel fieldId="promptPrefix">{t({ ko: '앞부분 (화풍·매체·표현)', en: 'Before the scene (style, medium, rendering)' })}</ChatFilledLabel>}>
          <Textarea variant="settings" rows={3} value={config.promptPrefix} onChange={(event) => patch({ promptPrefix: event.target.value })} />
        </Field>
        <Field label={<ChatFilledLabel fieldId="promptSuffix">{t({ ko: '뒷부분', en: 'After the scene' })}</ChatFilledLabel>}>
          <Textarea variant="settings" rows={2} value={config.promptSuffix} onChange={(event) => patch({ promptSuffix: event.target.value })} />
        </Field>
        <Field label={<ChatFilledLabel fieldId="negativePrompt">{t({ ko: '네거티브', en: 'Negative prompt' })}</ChatFilledLabel>}>
          <Textarea variant="settings" rows={2} value={config.negativePrompt} onChange={(event) => patch({ negativePrompt: event.target.value })} />
        </Field>
      </EditorGroup>
    </div>
  )
}

/** Provider switch for an image API preset; the other provider's options reset to its defaults. */
function switchImageApiProvider(config: ChatImageApiPresetConfig, provider: ImageApiProvider): ChatImageApiPresetConfig {
  return provider === config.provider ? config : { ...config, provider, model: '', options: imageApiPresetOptions({ ...DEFAULT_IMAGE_API_FORM, provider }) }
}

/** The image API setup: provider and model, the fixed output options, the text around the scene, and the reference image. */
function ImageApiPresetFields({ config, onChange }: { config: ChatImageApiPresetConfig; onChange: (config: ChatImageApiPresetConfig) => void }) {
  const { t } = useI18n()
  const [customSize, setCustomSize] = useState<string | null>(null)
  const patch = (next: Partial<ChatImageApiPresetConfig>) => onChange({ ...config, ...next })
  const baseForm = imageApiFormFromPreset(config)
  const form = config.provider === 'openai' && customSize !== null ? { ...baseForm, openaiRatio: 'custom', openaiCustomSize: customSize } : baseForm
  const patchForm = (next: Partial<ImageApiFormDraft>) => {
    const merged = { ...form, ...next }
    if (next.openaiRatio === 'custom' || next.openaiCustomSize !== undefined) {
      setCustomSize(merged.openaiCustomSize)
    } else if (next.openaiRatio !== undefined || next.openaiTier !== undefined) {
      setCustomSize(null)
    }
    patch({ options: imageApiPresetOptions(merged) })
  }
  const modelsQuery = useQuery({ queryKey: ['image-api-models', config.provider], queryFn: () => getImageApiModels(config.provider), staleTime: 60_000, retry: false })

  return (
    <div className="space-y-4">
      <EditorGroup label={t({ ko: '생성 설정', en: 'Generation' })}>
        <SegmentedTabBar
          size="sm"
          value={config.provider}
          ariaLabel={t({ ko: '이미지 API', en: 'Image API' })}
          items={IMAGE_API_PROVIDERS.map((value) => ({ value, label: IMAGE_API_PROVIDER_LABELS[value] }))}
          onChange={(value) => {
            setCustomSize(null)
            onChange(switchImageApiProvider(config, value as ImageApiProvider))
          }}
        />
        <Field label={<ChatFilledLabel fieldId="imageApiModel">{t({ ko: '모델', en: 'Model' })}</ChatFilledLabel>}>
          <CodexModelSelect
            variant="settings"
            value={config.model}
            models={modelsQuery.data?.data.map((model, index) => ({ ...model, isDefault: index === 0 }))}
            onChange={(model) => patch({ model })}
            aria-label={t({ ko: '{provider} 모델', en: '{provider} model' }, { provider: IMAGE_API_PROVIDER_LABELS[config.provider] })}
          />
        </Field>
        <div className="@container">
          <ImageApiOutputFields form={form} onChange={patchForm} presetMode />
        </div>
        <div className="border-t border-line">
          <SettingsSwitchRow
            label={t({ ko: '기준 이미지 참고', en: 'Use the reference image' })}
            info={t({ ko: '프로필의 기준 이미지를 참조 이미지로 함께 보내.', en: "Sends the profile's reference image along as a reference image." })}
            checked={config.characterReference === 'reference'}
            onCheckedChange={(checked) => patch({ characterReference: checked ? 'reference' : 'none' })}
          />
        </div>
      </EditorGroup>
      <EditorGroup label={t({ ko: '고정 프롬프트', en: 'Fixed prompt' })} info={t({ ko: '모델은 장면만 문장으로 써. 서버가 앞부분, 장면, 뒷부분 순서로 합쳐. 한 번에 한 장씩, 장마다 과금돼.', en: 'The model writes only the scene, in sentences; the server joins before, scene, after. One billed image per call.' })}>
        <Field label={<ChatFilledLabel fieldId="promptPrefix">{t({ ko: '앞부분 (화풍·매체·표현)', en: 'Before the scene (style, medium, rendering)' })}</ChatFilledLabel>}>
          <Textarea variant="settings" rows={3} value={config.promptPrefix} onChange={(event) => patch({ promptPrefix: event.target.value })} />
        </Field>
        <Field label={<ChatFilledLabel fieldId="promptSuffix">{t({ ko: '뒷부분', en: 'After the scene' })}</ChatFilledLabel>}>
          <Textarea variant="settings" rows={2} value={config.promptSuffix} onChange={(event) => patch({ promptSuffix: event.target.value })} />
        </Field>
      </EditorGroup>
    </div>
  )
}

function numberOrKeep(value: string, keep: number) {
  const number = Number(value)
  return value.trim() === '' || !Number.isFinite(number) ? keep : number
}

/** The fixed NAI setup: what the model never sees, plus the sizes it may choose from. */
function NaiPresetFields({ config, onChange }: { config: ChatNaiPresetConfig; onChange: (config: ChatNaiPresetConfig) => void }) {
  const { t } = useI18n()
  const patch = (next: Partial<ChatNaiPresetConfig>) => onChange({ ...config, ...next })
  // Sizes saved from the panel may be custom; they stay selectable next to the standard presets.
  const sizeOptions = [...NAI_RESOLUTION_PRESETS.map((preset) => ({ label: preset.label, width: preset.width, height: preset.height }))]
  for (const size of config.sizes) if (!sizeOptions.some((option) => option.width === size.width && option.height === size.height)) sizeOptions.push(size)
  const toggleSize = (option: { label: string; width: number; height: number }) => {
    const index = config.sizes.findIndex((size) => size.width === option.width && size.height === option.height)
    if (index >= 0) {
      if (config.sizes.length === 1) return
      patch({ sizes: config.sizes.filter((_, i) => i !== index) })
    } else {
      patch({ sizes: [...config.sizes, option] })
    }
  }
  const assetNote = [
    config.vibes.length > 0 ? t({ ko: '바이브 {count}개', en: '{count} vibes' }, { count: config.vibes.length }) : null,
    config.characterRefs.length > 0 ? t({ ko: '캐릭터 레퍼런스 {count}개', en: '{count} character references' }, { count: config.characterRefs.length }) : null,
    config.characters.length > 0 ? t({ ko: '고정 캐릭터 프롬프트 {count}개', en: '{count} fixed character prompts' }, { count: config.characters.length }) : null,
  ].filter(Boolean)
  // A model with fixed settings (V5 Full Medium) shows the values it uses; the stored ones stay for switching back.
  const fixedSettings = getNaiFixedModelSettings(config.model)
  const fixedInfo = fixedSettings ? t({ ko: '모델 고정', en: 'Fixed by model' }) : undefined

  return (
    <div className="space-y-4">
      <EditorGroup label={t({ ko: '생성 설정', en: 'Generation' })}>
        <div className="grid gap-3 md:grid-cols-2">
          <Field className="md:col-span-2" label={<ChatFilledLabel fieldId="model">{t({ ko: '모델', en: 'Model' })}</ChatFilledLabel>}>
            <Select variant="settings" value={config.model} onChange={(event) => patch({ model: event.target.value })}>
              {NAI_MODEL_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              {NAI_MODEL_OPTIONS.some((option) => option.value === config.model) ? null : <option value={config.model}>{config.model}</option>}
            </Select>
          </Field>
          <Field label={<ChatFilledLabel fieldId="sampler">{t({ ko: '샘플러', en: 'Sampler' })}</ChatFilledLabel>} info={fixedInfo}>
            <Select variant="settings" value={fixedSettings?.sampler ?? config.sampler} disabled={fixedSettings !== null} onChange={(event) => patch({ sampler: event.target.value })}>
              {NAI_SAMPLER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              {NAI_SAMPLER_OPTIONS.some((option) => option.value === config.sampler) ? null : <option value={config.sampler}>{config.sampler}</option>}
            </Select>
          </Field>
          <Field label={<ChatFilledLabel fieldId="noiseSchedule">{t({ ko: '스케줄러', en: 'Scheduler' })}</ChatFilledLabel>}>
            <Select variant="settings" value={config.noiseSchedule} onChange={(event) => patch({ noiseSchedule: event.target.value })}>
              {NAI_SCHEDULER_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </Select>
          </Field>
        </div>
        <div className="border-t border-line">
          <SettingRow label={<ChatFilledLabel fieldId="steps">{t({ ko: '스텝', en: 'Steps' })}</ChatFilledLabel>} info={fixedInfo}>
            <NumberStepperInput variant="settings" className="w-32" step={1} min={1} max={50} value={fixedSettings?.steps ?? config.steps} disabled={fixedSettings !== null} onValueCommit={(value) => patch({ steps: numberOrKeep(value, config.steps) })} aria-label={t({ ko: '스텝', en: 'Steps' })} />
          </SettingRow>
          <SettingRow label={<ChatFilledLabel fieldId="scale">{t({ ko: 'CFG', en: 'CFG scale' })}</ChatFilledLabel>}>
            <NumberStepperInput variant="settings" className="w-32" step={0.5} min={0} max={30} value={config.scale} onValueCommit={(value) => patch({ scale: numberOrKeep(value, config.scale) })} aria-label="CFG" />
          </SettingRow>
          <SettingsSwitchRow label="Variety+" checked={config.varietyPlus} onCheckedChange={(varietyPlus) => patch({ varietyPlus })} />
          <SettingsSwitchRow label={t({ ko: '투명 배경', en: 'Transparent background' })} checked={config.transparentBackground} onCheckedChange={(transparentBackground) => patch({ transparentBackground })} />
        </div>
      </EditorGroup>
      <EditorGroup label={t({ ko: '모델이 고를 수 있는 크기', en: 'Sizes the model may pick' })} info={t({ ko: '하나만 고르면 크기 필드가 모델에게 보이지 않아.', en: 'With one size picked, the model sees no size field.' })}>
        <div className="flex flex-wrap gap-1.5">
          {sizeOptions.map((option) => {
            const pressed = config.sizes.some((size) => size.width === option.width && size.height === option.height)
            return <ToggleChip key={`${option.width}x${option.height}`} size="sm" pressed={pressed} disabled={pressed && config.sizes.length === 1} onClick={() => toggleSize(option)}>{option.label}</ToggleChip>
          })}
        </div>
      </EditorGroup>
      <EditorGroup label={t({ ko: '고정 프롬프트', en: 'Fixed prompt' })} info={t({ ko: '모델은 상황 프롬프트만 써. 서버가 앞부분, 상황, 뒷부분 순서로 합쳐.', en: 'The model writes only the scene; the server joins before, scene, after.' })}>
        <Field label={<ChatFilledLabel fieldId="promptPrefix">{t({ ko: '앞부분 (퀄리티·작가·화풍)', en: 'Before the scene (quality, artist, style)' })}</ChatFilledLabel>}>
          <Textarea variant="settings" rows={3} value={config.promptPrefix} onChange={(event) => patch({ promptPrefix: event.target.value })} />
        </Field>
        <Field label={<ChatFilledLabel fieldId="promptSuffix">{t({ ko: '뒷부분', en: 'After the scene' })}</ChatFilledLabel>}>
          <Textarea variant="settings" rows={2} value={config.promptSuffix} onChange={(event) => patch({ promptSuffix: event.target.value })} />
        </Field>
        <Field label={<ChatFilledLabel fieldId="negativePrompt">{t({ ko: '네거티브', en: 'Negative prompt' })}</ChatFilledLabel>}>
          {fixedSettings ? (
            <>
              <Textarea variant="settings" rows={3} readOnly value={getNaiUcPresetText(config.model, fixedSettings.ucPreset) ?? ''} />
              <Text as="span" variant="caption">{getNaiFixedNegativeHint(t)}</Text>
            </>
          ) : (
            <Textarea variant="settings" rows={3} value={config.negativePrompt} onChange={(event) => patch({ negativePrompt: event.target.value })} />
          )}
        </Field>
      </EditorGroup>
      {assetNote.length > 0 ? (
        <EditorGroup label={t({ ko: '패널에서 가져온 자산', en: 'Assets from the panel' })}>
          <div className="flex items-center justify-between gap-3 text-sm">
            <span className="text-muted-foreground">{assetNote.join(' · ')}</span>
            <IconButton size="icon-sm" variant="ghost" onClick={() => patch({ vibes: [], characterRefs: [], characters: [] })} label={t({ ko: '자산 비우기', en: 'Clear assets' })}><Trash2 /></IconButton>
          </div>
          {!supportsNaiVibes(config.model) && config.vibes.length > 0 ? (
            <div className="flex items-center justify-between gap-3">
              <Text as="p" variant="caption" tone="warning">{getNaiVibesUnsupportedMessage(t)}</Text>
              {/* Clears only the vibes: V5 keeps the characters and the "Clear assets" button would drop them too. */}
              <Button size="xs" variant="secondary" onClick={() => patch({ vibes: [] })}>{t({ ko: '바이브만 지우기', en: 'Remove vibes only' })}</Button>
            </div>
          ) : null}
        </EditorGroup>
      ) : null}
    </div>
  )
}

/** The ComfyUI setup: one workflow, and per marked field whether the model fills it or a fixed value applies. */
function ComfyPresetFields({ config, onChange }: { config: ChatComfyPresetConfig; onChange: (config: ChatComfyPresetConfig) => void }) {
  const { t } = useI18n()
  const workflowsQuery = useQuery({ queryKey: ['generation-workflows', 'chat-generation-preset'], queryFn: () => getGenerationWorkflows(true), staleTime: 60_000 })
  const workflows = workflowsQuery.data ?? []
  const workflow = workflows.find((entry) => entry.id === config.workflowId) ?? null
  // Hidden fields are fixed values of the workflow: neither the model nor the preset fills them.
  const fields: WorkflowMarkedField[] = (workflow?.marked_fields ?? []).filter((field) => !isHiddenWorkflowField(field))
  const patch = (next: Partial<ChatComfyPresetConfig>) => onChange({ ...config, ...next })
  // A dropdown field takes its custom list's items, as the generation form and the chat tool do; its own options are the fallback.
  const dropdownListsQuery = useQuery({ queryKey: ['image-generation-custom-dropdown-lists'], queryFn: () => getGenerationCustomDropdownLists() })
  const optionsOf = (field: WorkflowMarkedField) => {
    const list = field.dropdown_list_name ? dropdownListsQuery.data?.find((entry) => entry.name === field.dropdown_list_name) : undefined
    const options = (list?.items ?? (field.type === 'select' ? field.options : undefined))?.filter((option) => option.trim() && option !== TYPED_FIELD_RANDOM_OPTION_VALUE)
    return options?.length ? options : null
  }

  const setExposed = (fieldId: string, exposed: boolean) => {
    patch({ exposedFieldIds: exposed ? [...new Set([...config.exposedFieldIds, fieldId])] : config.exposedFieldIds.filter((id) => id !== fieldId) })
  }
  const setFixed = (field: WorkflowMarkedField, raw: string) => {
    const fixedInputs = { ...config.fixedInputs }
    if (raw === '') delete fixedInputs[field.id]
    else fixedInputs[field.id] = field.type === 'number' ? Number(raw) : raw
    patch({ fixedInputs })
  }

  return (
    <div className="space-y-4">
      <EditorGroup label={t({ ko: '워크플로', en: 'Workflow' })}>
        <Select variant="settings" value={String(config.workflowId || '')} onChange={(event) => patch({ workflowId: Number(event.target.value) || 0, fixedInputs: {}, exposedFieldIds: [], referenceField: null, promptField: null })}>
          <option value="">{t({ ko: '워크플로 선택', en: 'Pick a workflow' })}</option>
          {workflows.map((entry) => <option key={entry.id} value={String(entry.id)}>{entry.name}</option>)}
        </Select>
        {workflowsQuery.isSuccess && config.workflowId && !workflow ? <p className="text-xs text-destructive">{t({ ko: '이 워크플로는 지금 목록에 없어 (삭제됐거나 비활성).', en: 'This workflow is not listed now (deleted or inactive).' })}</p> : null}
      </EditorGroup>
      {workflow ? (
        <EditorGroup label={t({ ko: '필드', en: 'Fields' })}>
          <div className="grid grid-cols-[auto_1fr_minmax(0,1.2fr)] items-center gap-x-3 gap-y-2 text-sm">
            <Text as="span" variant="overline">{t({ ko: '모델이 작성', en: 'Model fills' })}</Text>
            <Text as="span" variant="overline">{t({ ko: '필드', en: 'Field' })}</Text>
            <div className="flex items-center gap-1"><Text as="span" variant="overline">{t({ ko: '고정 값', en: 'Fixed value' })}</Text><FieldInfo>{t({ ko: '비우면 워크플로 기본값', en: 'Empty: the workflow default' })}</FieldInfo></div>
            {fields.map((field) => {
              const exposed = config.exposedFieldIds.includes(field.id)
              const fixed = config.fixedInputs[field.id]
              const editable = field.type === 'text' || field.type === 'textarea' || field.type === 'number' || field.type === 'select'
              const options = optionsOf(field)
              return [
                <div key={`${field.id}-x`} className="flex justify-center"><Checkbox checked={exposed} onCheckedChange={(checked) => setExposed(field.id, checked === true)} /></div>,
                <div key={`${field.id}-l`} className="min-w-0">
                  <div className="truncate">{field.label}{field.required ? <span className="text-destructive"> *</span> : null}</div>
                  <div className="truncate font-mono text-2xs text-muted-foreground">{field.id} · {field.type}</div>
                </div>,
                <div key={`${field.id}-v`} className="min-w-0">
                  {exposed ? (
                    <span className="text-xs text-muted-foreground">{t({ ko: '모델이 채움', en: 'Filled by the model' })}</span>
                  ) : options ? (
                    <Select variant="settings" value={typeof fixed === 'string' ? fixed : ''} onChange={(event) => setFixed(field, event.target.value)}>
                      <option value="">{t({ ko: '기본값', en: 'Default' })}</option>
                      {/* As in the generation form; only a select field has its random pick resolved when the job runs. */}
                      {field.type === 'select' ? <option value={TYPED_FIELD_RANDOM_OPTION_VALUE}>{t({ ko: '랜덤 선택', en: 'Random pick' })}</option> : null}
                      {/* A value typed before the list was offered stays visible, so a listed one can be picked in its place. */}
                      {typeof fixed === 'string' && fixed && fixed !== TYPED_FIELD_RANDOM_OPTION_VALUE && !options.includes(fixed) ? <option value={fixed}>{t({ ko: `${fixed} (목록에 없음)`, en: `${fixed} (not in the list)` })}</option> : null}
                      {options.map((option) => <option key={option} value={option}>{option}</option>)}
                    </Select>
                  ) : editable ? (
                    <Input variant="settings" className="h-9" type={field.type === 'number' ? 'number' : 'text'} value={fixed === undefined || fixed === null ? '' : String(fixed)} placeholder={field.default_value === undefined || field.default_value === null || typeof field.default_value === 'object' ? '' : String(field.default_value)} onChange={(event) => setFixed(field, event.target.value)} />
                  ) : (
                    <span className="text-xs text-muted-foreground">{fixed !== undefined ? t({ ko: '저장값', en: 'Saved' }) : t({ ko: '기본값', en: 'Default' })}</span>
                  )}
                </div>,
              ]
            })}
          </div>
          {fields.length === 0 ? <EmptyState size="compact" title={t({ ko: '이 워크플로에는 표시된 필드가 없어', en: 'This workflow has no marked fields' })} /> : null}
        </EditorGroup>
      ) : null}
      {workflow ? <ComfyAssetFieldPicks config={config} fields={fields} onChange={patch} /> : null}
    </div>
  )
}

/** Video and audio run inputs stay with the workflow: the chat model has no way to hand them over. */
const isModelFillable = (input: GraphWorkflowExposedInput) => input.data_type !== 'video' && input.data_type !== 'audio'

/** The module-graph setup: one workflow, and per run input whether the model fills it or a fixed value applies. */
function GraphPresetFields({ config, onChange }: { config: ChatGraphPresetConfig; onChange: (config: ChatGraphPresetConfig) => void }) {
  const { t } = useI18n()
  const workflowsQuery = useQuery({ queryKey: ['module-graph-workflows', 'chat-generation-preset'], queryFn: () => getGraphWorkflows(true), staleTime: 60_000 })
  const workflows = workflowsQuery.data ?? []
  const listed = workflows.some((entry) => entry.id === config.workflowId)
  const workflowQuery = useQuery({ queryKey: ['module-graph-workflow', config.workflowId, 'chat-generation-preset'], queryFn: () => getGraphWorkflow(config.workflowId), enabled: listed, staleTime: 60_000 })
  const inputs = listed ? workflowQuery.data?.graph.metadata?.exposed_inputs ?? [] : []
  const patch = (next: Partial<ChatGraphPresetConfig>) => onChange({ ...config, ...next })
  const queryClient = useQueryClient()
  const picked = useRef(config.workflowId)
  const pickWorkflow = async (workflowId: number) => {
    picked.current = workflowId
    onChange({ workflowId, fixedInputs: {}, exposedInputIds: [] })
    if (!workflowId) return
    const workflow = await queryClient.fetchQuery({ queryKey: ['module-graph-workflow', workflowId, 'chat-generation-preset'], queryFn: () => getGraphWorkflow(workflowId), staleTime: 60_000 }).catch(() => null)
    if (!workflow || picked.current !== workflowId) return
    // The model writes the text a workflow runs on unless the admin fixes it.
    const texts = (workflow.graph.metadata?.exposed_inputs ?? []).filter((input) => input.data_type === 'text' || input.data_type === 'prompt')
    onChange({ workflowId, fixedInputs: {}, exposedInputIds: texts.map((input) => input.id) })
  }
  const setExposed = (inputId: string, exposed: boolean) => {
    patch({ exposedInputIds: exposed ? [...new Set([...config.exposedInputIds, inputId])] : config.exposedInputIds.filter((id) => id !== inputId) })
  }
  const setFixed = (input: GraphWorkflowExposedInput, raw: string) => {
    const fixedInputs = { ...config.fixedInputs }
    if (raw === '') delete fixedInputs[input.id]
    else fixedInputs[input.id] = input.data_type === 'number' ? Number(raw) : input.data_type === 'boolean' ? raw === 'true' : raw
    patch({ fixedInputs })
  }

  return (
    <div className="space-y-4">
      <EditorGroup label={t({ ko: '워크플로', en: 'Workflow' })}>
        <Select variant="settings" value={String(config.workflowId || '')} onChange={(event) => void pickWorkflow(Number(event.target.value) || 0)}>
          <option value="">{t({ ko: '워크플로 선택', en: 'Pick a workflow' })}</option>
          {workflows.map((entry) => <option key={entry.id} value={String(entry.id)}>{entry.name}</option>)}
        </Select>
        {workflowsQuery.isSuccess && config.workflowId && !listed ? <p className="text-xs text-destructive">{t({ ko: '이 워크플로는 지금 목록에 없어 (삭제됐거나 비활성).', en: 'This workflow is not listed now (deleted or inactive).' })}</p> : null}
      </EditorGroup>
      {listed && workflowQuery.isSuccess ? (
        <EditorGroup label={t({ ko: '실행 입력', en: 'Run inputs' })}>
          <div className="grid grid-cols-[auto_1fr_minmax(0,1.2fr)] items-center gap-x-3 gap-y-2 text-sm">
            <Text as="span" variant="overline">{t({ ko: '모델이 작성', en: 'Model fills' })}</Text>
            <Text as="span" variant="overline">{t({ ko: '입력', en: 'Input' })}</Text>
            <div className="flex items-center gap-1"><Text as="span" variant="overline">{t({ ko: '고정 값', en: 'Fixed value' })}</Text><FieldInfo>{t({ ko: '비우면 워크플로 기본값', en: 'Empty: the workflow default' })}</FieldInfo></div>
            {inputs.map((input) => {
              const exposed = config.exposedInputIds.includes(input.id) && isModelFillable(input)
              const fixed = config.fixedInputs[input.id]
              const fallback = input.default_value === undefined || input.default_value === null || typeof input.default_value === 'object' ? '' : String(input.default_value)
              return [
                <div key={`${input.id}-x`} className="flex justify-center"><Checkbox checked={exposed} disabled={!isModelFillable(input)} onCheckedChange={(checked) => setExposed(input.id, checked === true)} /></div>,
                <div key={`${input.id}-l`} className="min-w-0">
                  <div className="truncate">{input.label || input.id}{input.required ? <span className="text-destructive"> *</span> : null}</div>
                  <div className="truncate font-mono text-2xs text-muted-foreground">{input.id} · {input.data_type}</div>
                </div>,
                <div key={`${input.id}-v`} className="min-w-0">
                  {exposed ? (
                    <span className="text-xs text-muted-foreground">{t({ ko: '모델이 채움', en: 'Filled by the model' })}</span>
                  ) : input.options?.length || input.data_type === 'boolean' ? (
                    <Select variant="settings" value={fixed === undefined ? '' : String(fixed)} onChange={(event) => setFixed(input, event.target.value)}>
                      <option value="">{fallback ? t({ ko: '기본값 · {value}', en: 'Default · {value}' }, { value: fallback }) : t({ ko: '기본값', en: 'Default' })}</option>
                      {(input.options?.length ? input.options : ['true', 'false']).map((option) => <option key={option} value={option}>{option}</option>)}
                    </Select>
                  ) : ['image', 'mask', 'video', 'audio'].includes(input.data_type) ? (
                    <span className="text-xs text-muted-foreground">{t({ ko: '기본값', en: 'Default' })}</span>
                  ) : (
                    <Input variant="settings" className="h-9" type={input.data_type === 'number' ? 'number' : 'text'} value={fixed === undefined ? '' : String(fixed)} placeholder={fallback} onChange={(event) => setFixed(input, event.target.value)} />
                  )}
                </div>,
              ]
            })}
          </div>
          {inputs.length === 0 ? <EmptyState size="compact" title={t({ ko: '이 워크플로에는 실행 입력이 없어', en: 'This workflow has no run inputs' })} /> : null}
        </EditorGroup>
      ) : null}
    </div>
  )
}

const isTextField = (field: WorkflowMarkedField) => field.type === 'text' || field.type === 'textarea'
const namedLikePrompt = (field: WorkflowMarkedField) => /positive|prompt|프롬프트|긍정/i.test(`${field.id} ${field.label}`) && !/negative|neg_|부정|undesired/i.test(`${field.id} ${field.label}`)

/**
 * Where character assets put the reference image and the slot prompt. Shown only when the workflow leaves it open
 * (several image fields, or no clear prompt field) or a choice is already saved; otherwise the server finds them.
 */
function ComfyAssetFieldPicks({ config, fields, onChange }: { config: ChatComfyPresetConfig; fields: WorkflowMarkedField[]; onChange: (next: Partial<ChatComfyPresetConfig>) => void }) {
  const { t } = useI18n()
  const images = fields.filter((field) => field.type === 'image')
  const texts = fields.filter(isTextField)
  const exposed = texts.filter((field) => config.exposedFieldIds.includes(field.id))
  const promptClear = [exposed, exposed.filter(namedLikePrompt), texts.filter(namedLikePrompt), texts].some((list) => list.length === 1)
  const askReference = images.length > 1 || Boolean(config.referenceField)
  const askPrompt = (texts.length > 1 && !promptClear) || Boolean(config.promptField)
  if (!askReference && !askPrompt) return null
  return (
    <EditorGroup label={t({ ko: '캐릭터 자산', en: 'Character assets' })}>
      <div className="grid gap-3 md:grid-cols-2">
        {askReference ? (
          <Field label={t({ ko: '기준 이미지 필드', en: 'Reference image field' })}>
            <Select variant="settings" value={config.referenceField ?? ''} onChange={(event) => onChange({ referenceField: event.target.value || null })}>
              <option value="">{images.length === 1 ? t({ ko: '자동 · {label}', en: 'Auto · {label}' }, { label: images[0].label }) : t({ ko: '없음 (외형 설명만)', en: 'None (appearance only)' })}</option>
              {images.map((field) => <option key={field.id} value={field.id}>{field.label}</option>)}
            </Select>
          </Field>
        ) : null}
        {askPrompt ? (
          <Field label={t({ ko: '프롬프트 필드', en: 'Prompt field' })}>
            <Select variant="settings" value={config.promptField ?? ''} onChange={(event) => onChange({ promptField: event.target.value || null })}>
              <option value="">{promptClear ? t({ ko: '자동', en: 'Auto' }) : t({ ko: '고르기', en: 'Choose' })}</option>
              {texts.map((field) => <option key={field.id} value={field.id}>{field.label}</option>)}
            </Select>
          </Field>
        ) : null}
      </div>
    </EditorGroup>
  )
}

/** Create or edit one generation preset. Saving reaches every profile that links it. */
type GenerationEditorProps = {
  open: boolean
  preset: ChatGenerationPreset | null
  onClose: () => void
  /** Copy the opened preset (only offered when editing an existing one). */
  onDuplicate?: (preset: ChatGenerationPreset) => void
  duplicating?: boolean
}

export function ChatGenerationPresetEditorModal(props: GenerationEditorProps) {
  return props.open ? <GenerationEditor key={props.preset?.id ?? 'new'} {...props} /> : null
}

function GenerationEditor({ open, preset: initial, onClose, onDuplicate, duplicating }: GenerationEditorProps) {
  const { t } = useI18n()
  const vibesProblem = (value: ChatGenerationPresetInput) => value.kind === 'nai' && value.nai && !supportsNaiVibes(value.nai.model) && value.nai.vibes.length > 0 ? getNaiVibesUnsupportedMessage(t) : null
  const { base: preset, draft, setDraft, dirty, saveMutation } = useChatResourceEditor({
    initial, draftOf: (row): ChatGenerationPresetInput => row ? { name: row.name, instruction: row.instruction, kind: row.kind, nai: row.nai, comfyui: row.comfyui, codex: row.codex, imageApi: row.imageApi ?? null, graph: row.graph ?? null, prompting: promptingInputOf(row.prompting) } : emptyDraft('nai'),
    write: (base, value) => {
      const problem = vibesProblem(value)
      if (problem) throw new Error(problem)
      return base ? updateChatGenerationPreset(base.id, value, base.revision) : createChatGenerationPreset(value)
    },
    refresh: [CHAT_GENERATION_PRESETS_QUERY_KEY, CHAT_ADMIN_PROFILES_QUERY_KEY], onClose,
  })
  const deleteMutation = useChatResourceDelete(onClose)

  const nameMissing = draft.name.trim().length === 0
  useGenerationPresetChatPage({ open, preset, draft, setDraft, dirty, save: () => saveMutation.mutateAsync() })
  const comfyIncomplete = (draft.kind === 'comfyui' && !(draft.comfyui?.workflowId)) || (draft.kind === 'graph' && !(draft.graph?.workflowId))
  const imageApiSizeInvalid = draft.kind === 'image_api' && draft.imageApi?.provider === 'openai' && typeof draft.imageApi.options.size === 'string' && !isValidOpenAiImageSize(draft.imageApi.options.size)
  const kindLabel = useMemo(() => Object.fromEntries(PRESET_KIND_OPTIONS.map((option) => [option.value, option.label])) as Record<ChatGenerationPresetKind, string>, [])
  const canSave = !nameMissing && !comfyIncomplete && !imageApiSizeInvalid && !saveMutation.isPending && (dirty || !preset)

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={preset ? t({ ko: '생성 프리셋 편집', en: 'Edit generation preset' }) : t({ ko: '생성 프리셋 추가', en: 'Add generation preset' })}
      size="lg"
      height="tall"
      sidePanelInset={CHAT_DOCK_INSET}
      dirty={dirty}
      onSave={canSave ? () => saveMutation.mutate() : undefined}
    >
      <ModalBody>
        <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto]">
          <Field label={<ChatFilledLabel fieldId="name">{t({ ko: '이름', en: 'Name' })}</ChatFilledLabel>}>
            <Input variant="settings" value={draft.name} maxLength={80} autoFocus onChange={(event) => setDraft(current => ({ ...current, name: event.target.value }))} />
          </Field>
          <Field label={<ChatFilledLabel fieldId="instruction">{t({ ko: '용도 (모델에게 보여줌)', en: 'Purpose (shown to the model)' })}</ChatFilledLabel>}>
            <Input variant="settings" value={draft.instruction} maxLength={400} onChange={(event) => setDraft(current => ({ ...current, instruction: event.target.value }))} />
          </Field>
          <Field label={t({ ko: '종류', en: 'Kind' })}>
            {preset ? (
              <div className="flex h-10 items-center"><Chip size="sm" tone="muted">{kindLabel[draft.kind]}</Chip></div>
            ) : (
              <Select variant="settings" value={draft.kind} onChange={(event) => setDraft(current => ({ ...emptyDraft(event.target.value as ChatGenerationPresetKind), name: current.name, instruction: current.instruction, prompting: current.prompting }))}>
                {PRESET_KIND_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </Select>
            )}
          </Field>
        </div>
        <PresetPromptingFields value={draft.prompting ?? EMPTY_PROMPTING} workflowRun={draft.kind === 'graph'} onChange={(prompting) => setDraft(current => ({ ...current, prompting }))} />
        {draft.kind === 'nai' ? <NaiPresetFields config={draft.nai ?? EMPTY_NAI_PRESET} onChange={(nai) => setDraft(current => ({ ...current, nai }))} /> : null}
        {draft.kind === 'comfyui' && draft.comfyui ? <ComfyPresetFields config={draft.comfyui} onChange={(comfyui) => setDraft(current => ({ ...current, comfyui }))} /> : null}
        {draft.kind === 'codex' ? <CodexPresetFields config={draft.codex ?? EMPTY_CODEX_PRESET} onChange={(codex) => setDraft(current => ({ ...current, codex }))} /> : null}
        {draft.kind === 'image_api' ? <ImageApiPresetFields key={preset?.id ?? 'new'} config={draft.imageApi ?? EMPTY_IMAGE_API_PRESET} onChange={(imageApi) => setDraft(current => ({ ...current, imageApi }))} /> : null}
        {draft.kind === 'graph' ? <GraphPresetFields config={draft.graph ?? EMPTY_GRAPH_PRESET} onChange={(graph) => setDraft(current => ({ ...current, graph }))} /> : null}
      </ModalBody>
      <EditorFooter
        onDelete={preset ? () => deleteMutation.mutate({ kind: 'generation', resource: preset }) : undefined}
        deleting={deleteMutation.isPending}
        onSave={() => saveMutation.mutate()}
        canSave={canSave}
        saving={saveMutation.isPending}
      >
        <IconButton size="icon-sm" variant="ghost" onClick={() => downloadChatGenerationPresetFile(draft)} disabled={nameMissing} label={t({ ko: 'JSON으로 내보내기', en: 'Export as JSON' })}>
          <Download />
        </IconButton>
        {preset && onDuplicate ? (
          <IconButton size="icon-sm" variant="ghost" onClick={() => onDuplicate(preset)} disabled={duplicating} label={t({ ko: '복제', en: 'Duplicate' })}>
            <Copy />
          </IconButton>
        ) : null}
      </EditorFooter>
    </Modal>
  )
}

/** NAI settings a connected chat may fill; the vibes, references and fixed characters stay with the panel import. */
const NAI_TEXT_KEYS = ['promptPrefix', 'promptSuffix', 'negativePrompt'] as const
/** Settings a model with fixed settings (V5 Full Medium) decides itself; the chat may read but not change them. */
const NAI_FIXED_MODEL_KEYS = ['steps', 'sampler', 'negativePrompt'] as const

/** Registers the open generation preset editor with a connected chat: it fills the draft, and asks to save with a card. */
function useGenerationPresetChatPage({ open, preset, draft, setDraft, dirty, save }: {
  open: boolean
  preset: ChatGenerationPreset | null
  draft: ChatGenerationPresetInput
  setDraft: (update: (current: ChatGenerationPresetInput) => ChatGenerationPresetInput) => void
  dirty: boolean
  save: () => Promise<unknown>
}) {
  const { t } = useI18n()
  const workflowsQuery = useQuery({ queryKey: ['generation-workflows', 'chat-generation-preset'], queryFn: () => getGenerationWorkflows(true), staleTime: 60_000, enabled: open && draft.kind === 'comfyui' })
  const graphWorkflowsQuery = useQuery({ queryKey: ['module-graph-workflows', 'chat-generation-preset'], queryFn: () => getGraphWorkflows(true), staleTime: 60_000, enabled: open && draft.kind === 'graph' })
  const nai = draft.nai
  const codex = draft.kind === 'codex' ? draft.codex ?? EMPTY_CODEX_PRESET : null
  const imageApi = draft.kind === 'image_api' ? draft.imageApi ?? EMPTY_IMAGE_API_PRESET : null
  const prompting = draft.prompting ?? EMPTY_PROMPTING
  // Fields show what the preset runs with: a model with fixed settings overrides steps, sampler and the negative.
  const fixedSettings = getNaiFixedModelSettings(nai?.model)
  const fixedField = fixedSettings ? { editable: false as const, hint: NAI_FIXED_MODEL_FIELD_HINT } : {}
  const fields: ChatPageField[] = [
    { id: 'name', label: t({ ko: '이름', en: 'Name' }), type: 'text', value: draft.name },
    { id: 'instruction', label: t({ ko: '용도 (모델에게 보여줌)', en: 'Purpose (shown to the model)' }), type: 'text', value: draft.instruction },
    ...(preset ? [] : [{ id: 'kind', label: t({ ko: '종류', en: 'Kind' }), type: 'select' as const, value: draft.kind, options: PRESET_KIND_OPTIONS.map((option) => option.value) }]),
    ...(draft.kind === 'graph' ? [] : [{ id: 'timing', label: t({ ko: '생성 시점 (inline: 대화 모델이 답변 중에 직접 작성, early: 장면만 받아 따로 작성해 바로 생성, after: 답변 끝난 뒤 따로 작성. 가이드 문서를 연결한 프리셋은 inline 불가)', en: 'When it is generated (inline: the chat model writes it while replying, early: written separately from a described scene and queued at once, after: written separately from the finished reply; inline is not available while a guide document is linked)' }), type: 'select' as const, value: prompting.timing, options: ['inline', 'early', 'after'] }]),
    { id: 'guide', label: t({ ko: '추가 지시 (몇 줄, 가이드 문서와 함께 전달)', en: 'Extra instructions (a few lines, sent with the guide document)' }), type: 'text', value: prompting.guide },
    { id: 'previousImages', label: t({ ko: '이전 이미지 참고 장수', en: 'Earlier pictures shown' }), type: 'number', value: prompting.previousImages, min: 0, max: 4, integer: true },
    ...(draft.kind === 'nai' && nai ? [
      { id: 'model', label: t({ ko: '모델', en: 'Model' }), type: 'select' as const, value: nai.model, options: [...new Set([...NAI_MODEL_OPTIONS.map((option) => option.value), nai.model])] },
      { id: 'sampler', label: t({ ko: '샘플러', en: 'Sampler' }), type: 'select' as const, value: fixedSettings?.sampler ?? nai.sampler, options: [...new Set([...NAI_SAMPLER_OPTIONS.map((option) => option.value), nai.sampler])], ...fixedField },
      { id: 'noiseSchedule', label: t({ ko: '스케줄러', en: 'Scheduler' }), type: 'select' as const, value: nai.noiseSchedule, options: [...new Set([...NAI_SCHEDULER_OPTIONS.map((option) => option.value), nai.noiseSchedule])] },
      { id: 'steps', label: t({ ko: '스텝', en: 'Steps' }), type: 'number' as const, value: fixedSettings?.steps ?? nai.steps, min: 1, max: 50, integer: true, ...fixedField },
      { id: 'scale', label: 'CFG', type: 'number' as const, value: nai.scale, min: 0, max: 30 },
      { id: 'varietyPlus', label: 'Variety+', type: 'boolean' as const, value: nai.varietyPlus },
      { id: 'transparentBackground', label: t({ ko: '투명 배경', en: 'Transparent background' }), type: 'boolean' as const, value: nai.transparentBackground },
      { id: 'promptPrefix', label: t({ ko: '고정 프롬프트 앞부분 (퀄리티·작가·화풍)', en: 'Fixed prompt before the scene (quality, artist, style)' }), type: 'text' as const, value: nai.promptPrefix },
      { id: 'promptSuffix', label: t({ ko: '고정 프롬프트 뒷부분', en: 'Fixed prompt after the scene' }), type: 'text' as const, value: nai.promptSuffix },
      { id: 'negativePrompt', label: t({ ko: '네거티브', en: 'Negative prompt' }), type: 'text' as const, value: fixedSettings ? getNaiUcPresetText(nai.model, fixedSettings.ucPreset) ?? '' : nai.negativePrompt, ...fixedField },
    ] : []),
    ...(draft.kind === 'codex' && codex ? [
      { id: 'codexModel', label: t({ ko: 'Codex 모델 ID (비우면 서버 기본값)', en: 'Codex model ID (empty: server default)' }), type: 'text' as const, value: codex.model },
      { id: 'promptPrefix', label: t({ ko: '고정 프롬프트 앞부분 (화풍·매체·표현)', en: 'Fixed prompt before the scene (style, medium, rendering)' }), type: 'text' as const, value: codex.promptPrefix },
      { id: 'promptSuffix', label: t({ ko: '고정 프롬프트 뒷부분', en: 'Fixed prompt after the scene' }), type: 'text' as const, value: codex.promptSuffix },
      { id: 'negativePrompt', label: t({ ko: '네거티브', en: 'Negative prompt' }), type: 'text' as const, value: codex.negativePrompt },
      { id: 'characterReference', label: t({ ko: '기준 이미지 참고', en: 'Use the reference image' }), type: 'boolean' as const, value: codex.characterReference === 'reference' },
    ] : []),
    ...(imageApi ? [
      { id: 'imageApiProvider', label: t({ ko: '공급자 (openai · gemini=나노바나나, 바꾸면 출력 옵션이 기본값으로)', en: 'Provider (openai · gemini = Nano Banana; switching resets the output options)' }), type: 'select' as const, value: imageApi.provider, options: [...IMAGE_API_PROVIDERS] },
      { id: 'imageApiModel', label: t({ ko: '모델 ID (비우면 공급자 기본값)', en: 'Model ID (empty: provider default)' }), type: 'text' as const, value: imageApi.model },
      { id: 'promptPrefix', label: t({ ko: '고정 프롬프트 앞부분 (화풍·매체·표현)', en: 'Fixed prompt before the scene (style, medium, rendering)' }), type: 'text' as const, value: imageApi.promptPrefix },
      { id: 'promptSuffix', label: t({ ko: '고정 프롬프트 뒷부분', en: 'Fixed prompt after the scene' }), type: 'text' as const, value: imageApi.promptSuffix },
      { id: 'characterReference', label: t({ ko: '기준 이미지 참고', en: 'Use the reference image' }), type: 'boolean' as const, value: imageApi.characterReference === 'reference' },
    ] : []),
    ...(draft.kind === 'graph' && graphWorkflowsQuery.data?.length ? [
      { id: 'graphWorkflowId', label: t({ ko: '모듈 그래프 워크플로', en: 'Module graph workflow' }), type: 'select' as const, value: draft.graph?.workflowId ? String(draft.graph.workflowId) : '', options: ['', ...graphWorkflowsQuery.data.map((entry) => String(entry.id))] },
    ] : []),
    ...(draft.kind === 'comfyui' && draft.comfyui && workflowsQuery.data?.length ? [
      { id: 'workflowId', label: t({ ko: 'ComfyUI 워크플로', en: 'ComfyUI workflow' }), type: 'select' as const, value: draft.comfyui.workflowId ? String(draft.comfyui.workflowId) : '', options: ['', ...workflowsQuery.data.map((entry) => String(entry.id))] },
    ] : []),
  ]
  useSettingsEditorChatPage({
    open, dirty, fields, localRevision: String(preset?.revision ?? 'new'),
    title: preset ? t({ ko: '생성 프리셋 편집 · {name}', en: 'Edit generation preset · {name}' }, { name: preset.name }) : t({ ko: '생성 프리셋 추가', en: 'Add generation preset' }),
    resourceId: `generation-preset:${preset?.id ?? 'new'}`,
    data: {
      sizes: (nai ?? codex)?.sizes.map((size) => size.label) ?? [],
      ...(imageApi ? { imageApiOptions: imageApi.options } : {}),
      workflows: (draft.kind === 'graph' ? graphWorkflowsQuery.data ?? [] : workflowsQuery.data ?? []).map((entry) => ({ id: String(entry.id), name: entry.name })),
      // The guide section (`path` ending in '/': a whole group) is picked in the editor; the chat only reads it.
      guideSkill: prompting.guideSkill,
      selected: { name: draft.name, kind: draft.kind, instruction: draft.instruction },
    },
    save,
    apply: (patch: Record<string, ChatPageValue>) => {
      // Checked before the update, also when this patch picks the model: such a model decides these settings.
      const targetFixedSettings = getNaiFixedModelSettings(patch.model !== undefined ? String(patch.model) : nai?.model)
      const lockedFields = targetFixedSettings ? NAI_FIXED_MODEL_KEYS.filter((key) => patch[key] !== undefined) : []
      if (targetFixedSettings && lockedFields.length > 0) throw new Error(getNaiFixedFieldsError(t, lockedFields, targetFixedSettings))
      setDraft((current) => {
        let next = { ...current }
        if (patch.kind !== undefined && !preset && patch.kind !== next.kind && PRESET_KIND_OPTIONS.some((option) => option.value === patch.kind)) next = { ...emptyDraft(patch.kind as ChatGenerationPresetKind), name: next.name, instruction: next.instruction, prompting: next.prompting }
        if (patch.name !== undefined) next.name = String(patch.name)
        if (patch.timing !== undefined || patch.guide !== undefined || patch.previousImages !== undefined) {
          const current = next.prompting ?? EMPTY_PROMPTING
          next.prompting = {
            ...current,
            ...(patch.timing !== undefined ? { timing: patch.timing === 'after' ? 'after' as const : 'inline' as const } : {}),
            ...(patch.guide !== undefined ? { guide: String(patch.guide) } : {}),
            ...(patch.previousImages !== undefined ? { previousImages: Math.min(4, Math.max(0, Math.round(Number(patch.previousImages)) || 0)) } : {}),
          }
        }
        if (patch.instruction !== undefined) next.instruction = String(patch.instruction)
        if (next.nai) {
          const naiPatch: Partial<ChatNaiPresetConfig> = {}
          for (const key of ['model', 'sampler', 'noiseSchedule', ...NAI_TEXT_KEYS] as const) if (patch[key] !== undefined) naiPatch[key] = String(patch[key])
          for (const key of ['steps', 'scale'] as const) if (patch[key] !== undefined) naiPatch[key] = Number(patch[key])
          for (const key of ['varietyPlus', 'transparentBackground'] as const) if (patch[key] !== undefined) naiPatch[key] = Boolean(patch[key])
          next = { ...next, nai: { ...next.nai, ...naiPatch } }
        }
        if (next.kind === 'codex') {
          const codexPatch: Partial<ChatCodexPresetConfig> = {}
          if (patch.codexModel !== undefined) codexPatch.model = String(patch.codexModel).trim()
          for (const key of NAI_TEXT_KEYS) if (patch[key] !== undefined) codexPatch[key] = String(patch[key])
          if (patch.characterReference !== undefined) codexPatch.characterReference = patch.characterReference ? 'reference' : 'none'
          next = { ...next, codex: { ...(next.codex ?? EMPTY_CODEX_PRESET), ...codexPatch } }
        }
        if (next.kind === 'image_api') {
          let config = next.imageApi ?? EMPTY_IMAGE_API_PRESET
          if (patch.imageApiProvider !== undefined && IMAGE_API_PROVIDERS.includes(patch.imageApiProvider as ImageApiProvider)) config = switchImageApiProvider(config, patch.imageApiProvider as ImageApiProvider)
          if (patch.imageApiModel !== undefined) config = { ...config, model: String(patch.imageApiModel).trim() }
          for (const key of ['promptPrefix', 'promptSuffix'] as const) if (patch[key] !== undefined) config = { ...config, [key]: String(patch[key]) }
          if (patch.characterReference !== undefined) config = { ...config, characterReference: patch.characterReference ? 'reference' : 'none' }
          next = { ...next, imageApi: config }
        }
        if (next.kind === 'graph' && patch.graphWorkflowId !== undefined) next = { ...next, graph: { workflowId: Number(patch.graphWorkflowId) || 0, fixedInputs: {}, exposedInputIds: [] } }
        if (next.comfyui && patch.workflowId !== undefined) next = { ...next, comfyui: { ...next.comfyui, workflowId: Number(patch.workflowId) || 0, fixedInputs: {}, exposedFieldIds: [], referenceField: null, promptField: null } }
        return next
      })
    },
  })
}

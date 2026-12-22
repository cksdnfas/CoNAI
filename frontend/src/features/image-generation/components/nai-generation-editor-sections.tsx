import { useId, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { Brush, Dices, Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { getNaiFixedModelSettings, getNaiQualityTags, getNaiUcPresetIds, getNaiUcPresetText, NAI_ENHANCE_AMOUNTS, type NaiEnhanceAmount, type NaiUcPresetId } from '@conai/shared'
import type { StoredNaiCharacterReferenceAsset, StoredNaiVibeAsset } from '@/lib/api-image-generation-types'
import { DisclosureButton } from '@/components/ui/disclosure-button'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { Select } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { SwitchLine } from '@/components/ui/switch-line'
import { Text } from '@/components/ui/text'
import { ToggleRow } from '@/components/ui/toggle-row'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import {
  getNaiEnhanceIssueLabel,
  getNaiFixedNegativeHint,
  NAI_ACTION_OPTIONS,
  NAI_ENHANCE_SETTINGS,
  NAI_MODEL_OPTIONS,
  NAI_RESOLUTION_PRESETS,
  NAI_SAMPLE_COUNT_MAX,
  NAI_SAMPLE_COUNT_MIN,
  NAI_SAMPLER_OPTIONS,
  NAI_SCHEDULER_OPTIONS,
  planNaiFormEnhance,
  resolveNaiFormEnhance,
  resolveNaiPromptPresets,
  resolveNaiSamplingSettings,
  supportsNaiTransparentBackground,
  supportsNaiVibes,
  type NAIFormDraft,
  type NaiCharacterReferencePatch,
  type NaiImageSize,
  type SelectedImageDraft,
} from '../image-generation-shared'
import { ImageAttachmentPickerButton } from './image-attachment-picker'
import { CharacterSettingLoadButton, type CharacterSettingLoadTarget } from './character-setting-load-button'
import { LibraryLoadRow } from './library-load-row'
import { appendPromptText } from './prompt-text-segment-helpers'
import { naiCharacterReferenceIdentity, type NaiCharacterReferencePlacement } from './use-nai-form-controller'
import { NaiCharacterPositionBoard } from './nai-character-position-board'
import { Section } from '@/components/ui/section'
import { NaiControllerInsetBlock, NaiPromptSection } from './nai-generation-panel-sections'
import { NaiCharacterReferencesEditor } from './nai-assets/nai-character-references-editor'
import { NaiVibesEditor } from './nai-assets/nai-vibes-editor'
import { NaiSelectedImageCard } from './nai-selected-image-card'
import { PromptToggleField } from './prompt-toggle-field'
import { ResolutionPicker, type DimensionBounds } from './resolution-picker'

/** The NAI form sections as separately placeable blocks. */
export type NaiEditorBlockNodes = Record<'filename' | 'prompt' | 'characters' | 'settings' | 'images' | 'references' | 'vibes', ReactNode>
/** The collapsible picture sections; the panel holds their open state, so a picture placed from outside is visible. */
export type NaiImageSection = 'images' | 'references' | 'vibes'

type NaiOptionChange = (patch: Partial<Pick<NAIFormDraft, 'qualityToggle' | 'ucPreset' | 'enhance'>>) => void

/** Render the main editable NAI form sections while the parent panel handles data wiring and modals. */
export function NaiGenerationEditorSections({
  naiForm,
  setNaiForm,
  sourceImageSize,
  handleNaiOptionChange,
  selectedCharacterIndex,
  setSelectedCharacterIndex,
  supportsCharacterPrompts,
  supportsCharacterReference,
  canUseCharacterPositions,
  useCharacterPositions,
  maxSampleCount = NAI_SAMPLE_COUNT_MAX,
  savedCharacterReferenceSearch,
  setSavedCharacterReferenceSearch,
  filteredSavedCharacterReferences,
  savedCharacterReferencesLoading,
  savedVibeSearch,
  setSavedVibeSearch,
  filteredSavedVibes,
  savedVibesLoading,
  naiConnected,
  encodingVibeIndex,
  handleNaiFieldChange,
  handleResolutionPresetChange,
  handleOpenImageEditor,
  handleNaiImageChange,
  handleAddCharacterPrompt,
  handleCharacterPromptChange,
  handleRemoveCharacterPrompt,
  handleAddCharacterReference,
  handleCharacterReferenceFieldChange,
  handleCharacterReferenceImageChange,
  handleLoadCharacterReference,
  handleRemoveCharacterReference,
  handleOpenCharacterReferenceSaveModal,
  handleLoadCharacterReferenceFromStore,
  handleOpenEditCharacterReferenceFromStore,
  handleDeleteCharacterReferenceFromStore,
  handleAddVibe,
  handleVibeFieldChange,
  handleVibeImageChange,
  handleRemoveVibe,
  handleOpenVibeSaveModal,
  handleLoadVibeFromStore,
  handleOpenEditVibeFromStore,
  handleDeleteVibeFromStore,
  actionSection,
  showActionSection,
  renderBlocks,
  fileNameField,
  openSections,
  onOpenSectionChange,
}: {
  naiForm: NAIFormDraft
  setNaiForm: Dispatch<SetStateAction<NAIFormDraft>>
  /** Natural size of the img2img source image (enhance plan); null while unknown. */
  sourceImageSize: NaiImageSize | null
  handleNaiOptionChange: NaiOptionChange
  selectedCharacterIndex: number | null
  setSelectedCharacterIndex: Dispatch<SetStateAction<number | null>>
  supportsCharacterPrompts: boolean
  supportsCharacterReference: boolean
  canUseCharacterPositions: boolean
  useCharacterPositions: boolean
  /** Upper bound for the samples input (resolution/balance limit from the cost estimate). */
  maxSampleCount?: number
  savedCharacterReferenceSearch: string
  setSavedCharacterReferenceSearch: Dispatch<SetStateAction<string>>
  filteredSavedCharacterReferences: StoredNaiCharacterReferenceAsset[]
  savedCharacterReferencesLoading: boolean
  savedVibeSearch: string
  setSavedVibeSearch: Dispatch<SetStateAction<string>>
  filteredSavedVibes: StoredNaiVibeAsset[]
  savedVibesLoading: boolean
  naiConnected: boolean
  encodingVibeIndex: number | null
  handleNaiFieldChange: (field: 'prompt' | 'negativePrompt' | 'model' | 'action' | 'sampler' | 'scheduler' | 'width' | 'height' | 'steps' | 'scale' | 'samples' | 'seed' | 'strength' | 'noise', value: string) => void
  handleResolutionPresetChange: (presetKey: string) => void
  handleOpenImageEditor: () => void
  handleNaiImageChange: (field: 'sourceImage' | 'maskImage', image?: SelectedImageDraft) => void
  /** Adds an empty character, or one with a loaded character setting's tags (and its reference, in one update). */
  handleAddCharacterPrompt: (prompt?: string, reference?: NaiCharacterReferencePlacement) => void
  handleCharacterPromptChange: (index: number, field: 'prompt' | 'uc' | 'centerX' | 'centerY', value: string) => void
  handleRemoveCharacterPrompt: (index: number) => void
  handleAddCharacterReference: (image: SelectedImageDraft) => void
  handleCharacterReferenceFieldChange: (index: number, patch: NaiCharacterReferencePatch) => void
  handleCharacterReferenceImageChange: (index: number, image?: SelectedImageDraft) => void
  /** A loaded character setting's reference: into the chosen reference row, or a new row. */
  handleLoadCharacterReference: (placement: NaiCharacterReferencePlacement) => void
  handleRemoveCharacterReference: (index: number) => void
  handleOpenCharacterReferenceSaveModal: (index: number) => void
  handleLoadCharacterReferenceFromStore: (assetId: string) => Promise<void>
  handleOpenEditCharacterReferenceFromStore: (assetId: string) => void
  handleDeleteCharacterReferenceFromStore: (assetId: string) => Promise<void>
  handleAddVibe: (image: SelectedImageDraft) => void
  handleVibeFieldChange: (index: number, field: 'strength' | 'informationExtracted', value: string) => void
  handleVibeImageChange: (index: number, image?: SelectedImageDraft) => void
  handleRemoveVibe: (index: number) => void
  handleOpenVibeSaveModal: (index: number) => void
  handleLoadVibeFromStore: (assetId: string) => Promise<void>
  handleOpenEditVibeFromStore: (assetId: string) => void
  handleDeleteVibeFromStore: (assetId: string) => Promise<void>
  actionSection: ReactNode
  showActionSection: boolean
  /** Hand the sections to a layout (block layout presets) instead of stacking them in the default order. */
  renderBlocks?: (blocks: NaiEditorBlockNodes) => ReactNode
  /** The layout's file name field: the load buttons share its line (the `filename` block); without it they top the prompt. */
  fileNameField?: ReactNode
  openSections: Record<NaiImageSection, boolean>
  onOpenSectionChange: (section: NaiImageSection, open: boolean) => void
}) {
  const { t } = useI18n()
  const hasCharacters = naiForm.characters.length > 0
  const enhance = resolveNaiFormEnhance(naiForm, sourceImageSize)
  // A model with fixed settings (V5 Full Medium) uses only its UC preset text; the typed negatives are not used.
  const fixedSettings = getNaiFixedModelSettings(naiForm.model)
  // "캐릭터 불러오기": a setting's reference can go into the character references when the model takes them. NAI
  // does not tie references to characters, so the row is always chosen: a new row (default) or one existing row.
  const characterReferenceTargets = supportsCharacterReference ? [
    { id: 'new', label: t({ ko: '새 참조로 추가', en: 'Add as a new reference' }) },
    ...naiForm.characterReferences.map((reference, index) => {
      const label = t({ ko: '참조 {index} 교체', en: 'Replace reference {index}' }, { index: index + 1 })
      // The choice follows the row itself, not its position (rows can move while the dialog is open).
      return { id: String(index), label: reference.image?.fileName ? `${label} · ${reference.image.fileName}` : label, identity: naiCharacterReferenceIdentity(reference) }
    }),
  ].map((target) => ({ ...target, multiple: true })) : []
  const toReferencePlacement = (target: CharacterSettingLoadTarget, image: SelectedImageDraft) => ({ replaces: target.identity ?? null, image })
  // A setting's further images (its gallery) each become a new reference row.
  const addCharacterReferenceRow = (image: SelectedImageDraft) => handleLoadCharacterReference({ replaces: null, image })
  /** The first image into the chosen row, the rest as new rows; an art style's images are style references. */
  const placeReferences = (target: CharacterSettingLoadTarget | null, [first, ...rest]: SelectedImageDraft[], type?: 'style') => {
    if (!target || !first) return
    handleLoadCharacterReference({ ...toReferencePlacement(target, first), type })
    rest.forEach((image) => handleLoadCharacterReference({ replaces: null, image, type }))
  }
  // The same targets the assistant's character insertion offers: the prompt, a character's prompt or a new character.
  const promptLabel = t('image-generation.components.prompt.toggle.field.positive')
  const textTargets: CharacterSettingLoadTarget[] = [
    { id: 'prompt', label: promptLabel },
    ...(supportsCharacterPrompts ? [
      ...naiForm.characters.map((_, index) => ({ id: `character:${index}`, label: `Character ${index + 1}` })),
      { id: 'newCharacter', label: t({ ko: '새 캐릭터 프롬프트로 추가', en: 'Add as a new character prompt' }) },
    ] : []),
  ]

  const loadRow = (
    <LibraryLoadRow
      leading={fileNameField}
      textTargets={textTargets}
      stylePositiveTargets={[{ id: 'prompt', label: promptLabel }]}
      styleNegativeTargets={fixedSettings ? [] : [{ id: 'negative', label: t('image-generation.components.prompt.toggle.field.negative') }]}
      referenceTargets={characterReferenceTargets}
      onCharacterLoad={({ appearance, textTargetId, references, referenceTarget }) => {
        if (textTargetId === 'newCharacter') {
          const [first, ...rest] = references
          handleAddCharacterPrompt(appearance, first && referenceTarget ? toReferencePlacement(referenceTarget, first) : undefined)
          rest.forEach(addCharacterReferenceRow)
          return
        }
        if (appearance && textTargetId === 'prompt') handleNaiFieldChange('prompt', appendPromptText(naiForm.prompt, appearance))
        else if (appearance && textTargetId?.startsWith('character:')) {
          const index = Number(textTargetId.slice('character:'.length))
          const character = naiForm.characters[index]
          if (character) handleCharacterPromptChange(index, 'prompt', appendPromptText(character.prompt, appearance))
        }
        placeReferences(referenceTarget, references)
      }}
      onStyleLoad={({ positive, negative, references, referenceTarget }) => {
        if (positive) handleNaiFieldChange('prompt', appendPromptText(naiForm.prompt, positive))
        if (negative) handleNaiFieldChange('negativePrompt', appendPromptText(naiForm.negativePrompt, negative))
        placeReferences(referenceTarget, references, 'style')
      }}
    />
  )

  const prompt = (
    <div className="min-w-0 space-y-3">
      {fileNameField ? null : loadRow}
      <NaiPromptSection
        prompt={naiForm.prompt}
        negativePrompt={naiForm.negativePrompt}
        onPromptChange={(value) => handleNaiFieldChange('prompt', value)}
        onNegativePromptChange={(value) => handleNaiFieldChange('negativePrompt', value)}
        negativeLock={fixedSettings ? {
          value: getNaiUcPresetText(naiForm.model, fixedSettings.ucPreset) ?? '',
          hint: getNaiFixedNegativeHint(t),
        } : undefined}
      />
      <NaiPromptPresetControls naiForm={naiForm} onChange={handleNaiOptionChange} />
    </div>
  )

  const characters = (
    <Section
      // Remount when the list goes empty <-> non-empty so it opens once characters exist (e.g. reused from history).
      key={hasCharacters ? 'nai-characters-present' : 'nai-characters-empty'}
      variant="settings"
      heading={t({ ko: '캐릭터 프롬프트', en: 'Character Prompt' })}
      collapsible
      defaultOpen={hasCharacters}
      actions={(
        <>
          <span className="px-1 text-xs tabular-nums text-muted-foreground">{naiForm.characters.length}</span>
          {supportsCharacterPrompts ? (
            <>
              <CharacterSettingLoadButton
                icon="add"
                label={t({ ko: '캐릭터 불러와서 추가', en: 'Add a character from the library' })}
                referenceTargets={characterReferenceTargets}
                onLoad={({ appearance, references: [first, ...rest], referenceTarget }) => {
                  handleAddCharacterPrompt(appearance, first && referenceTarget ? toReferencePlacement(referenceTarget, first) : undefined)
                  rest.forEach(addCharacterReferenceRow)
                }}
              />
              <IconButton
                size="icon-sm"
                variant="ghost"
                onClick={() => handleAddCharacterPrompt()}
                label={t('image-generation.components.nai.generation.editor.sections.add.character')}
              >
                <Plus className="h-4 w-4" />
              </IconButton>
            </>
          ) : (
            // A disabled button swallows hover, so the span carries the "why" tooltip.
            <Tip content={t('image-generation.components.nai.generation.editor.sections.character.prompt.is.not.available.for.the')}>
              <span className="inline-flex" tabIndex={0}>
                <IconButton
                  size="icon-sm"
                  variant="ghost"
                  disabled
                  tooltip={false}
                  label={t('image-generation.components.nai.generation.editor.sections.add.character')}
                >
                  <Plus className="h-4 w-4" />
                </IconButton>
              </span>
            </Tip>
          )}
        </>
      )}
    >
      {!supportsCharacterPrompts ? null : (
        <>
          <ToggleRow variant="detail" className="justify-between">
            <span className="font-medium">AI's Choice</span>
            <Switch
              checked={naiForm.characterPositionAiChoice}
              disabled={!canUseCharacterPositions}
              onCheckedChange={(checked) => setNaiForm((current) => ({
                ...current,
                characterPositionAiChoice: checked,
              }))}
            />
          </ToggleRow>

          {useCharacterPositions ? (
            <NaiControllerInsetBlock>
              <NaiCharacterPositionBoard
                characters={naiForm.characters.map((character, index) => ({
                  label: `Character ${index + 1}`,
                  centerX: character.centerX,
                  centerY: character.centerY,
                }))}
                selectedIndex={selectedCharacterIndex}
                onSelectIndex={setSelectedCharacterIndex}
                onPositionChange={(index, centerX, centerY) => {
                  handleCharacterPromptChange(index, 'centerX', centerX)
                  handleCharacterPromptChange(index, 'centerY', centerY)
                }}
              />
            </NaiControllerInsetBlock>
          ) : null}

          {hasCharacters ? (
            <div className="divide-y divide-line">
              {naiForm.characters.map((character, index) => (
                <div
                  key={`nai-character-${index}`}
                  data-selected={index === selectedCharacterIndex || undefined}
                  className="space-y-2 py-3 pl-3 transition-shadow data-[selected=true]:shadow-nav-active"
                  onClick={() => setSelectedCharacterIndex(index)}
                >
                  <div className="flex items-center justify-between gap-3">
                    <Text as="div" variant="label">Character {index + 1}</Text>
                    <IconButton
                      size="icon-sm"
                      variant="ghost"
                      label={t('image-generation.components.nai.common.remove')}
                      onClick={(event) => {
                        event.stopPropagation()
                        handleRemoveCharacterPrompt(index)
                      }}
                    >
                      <Trash2 />
                    </IconButton>
                  </div>

                  <PromptToggleField
                    compact
                    tool="nai"
                    ariaLabelPrefix={`Character ${index + 1}`}
                    positiveValue={character.prompt}
                    negativeValue={character.uc}
                    onPositiveChange={(value) => handleCharacterPromptChange(index, 'prompt', value)}
                    onNegativeChange={(value) => handleCharacterPromptChange(index, 'uc', value)}
                    negativeLock={fixedSettings ? {
                      value: '',
                      hint: t({ ko: '이 모델은 캐릭터 네거티브 프롬프트를 쓰지 않아.', en: 'This model does not use character negative prompts.' }),
                    } : undefined}
                  />
                </div>
              ))}
            </div>
          ) : null}
        </>
      )}
    </Section>
  )

  const settings = (
    <NaiSettingsSection
      naiForm={naiForm}
      setNaiForm={setNaiForm}
      enhance={enhance}
      maxSampleCount={maxSampleCount}
      handleNaiFieldChange={handleNaiFieldChange}
      handleResolutionPresetChange={handleResolutionPresetChange}
    />
  )

  const images = naiForm.action !== 'generate' ? (
      <Section variant="settings" heading={t({ ko: '이미지', en: 'Images' })} collapsible open={openSections.images} onOpenChange={(open) => onOpenSectionChange('images', open)} className="@container">
        <div className="space-y-4">
          <Field label={t({ ko: '원본 이미지', en: 'Source Image' })}>
            <div className="space-y-3">
              <div className="flex flex-wrap gap-2">
                <ImageAttachmentPickerButton
                  label={naiForm.sourceImage
                    ? t('image-generation.components.nai.generation.editor.sections.change.source.image')
                    : t('image-generation.components.nai.generation.editor.sections.select.source.image')}
                  modalTitle={t('image-generation.components.nai.generation.editor.sections.select.source.image')}
                  allowSaveDialog={false}
                  onSelect={(image) => handleNaiImageChange('sourceImage', image)}
                />
                {naiForm.sourceImage ? (
                  <>
                    <IconButton
                      variant="secondary"
                      onClick={handleOpenImageEditor}
                      label={naiForm.action === 'infill'
                        ? t('image-generation.components.nai.generation.editor.sections.edit.source.mask')
                        : t('image-generation.components.nai.generation.editor.sections.edit.source')}
                    >
                      <Brush />
                    </IconButton>
                    <IconButton
                      variant="destructive-ghost"
                      onClick={() => void handleNaiImageChange('sourceImage')}
                      label={t({ ko: '원본 이미지 제거', en: 'Remove source image' })}
                    >
                      <Trash2 />
                    </IconButton>
                  </>
                ) : null}
              </div>
              {naiForm.sourceImage ? <NaiSelectedImageCard image={naiForm.sourceImage} alt="NAI source" /> : null}
            </div>
          </Field>

          {naiForm.action === 'img2img' && naiForm.sourceImage ? (
            <NaiEnhanceField naiForm={naiForm} sourceImageSize={sourceImageSize} onChange={handleNaiOptionChange} />
          ) : null}

          {naiForm.action === 'infill' ? (
            <Field label={t({ ko: '마스크 이미지', en: 'Mask Image' })}>
              <div className="space-y-3">
                <div className="flex flex-wrap gap-2">
                  <ImageAttachmentPickerButton
                    label={naiForm.maskImage
                      ? t('image-generation.components.nai.generation.editor.sections.change.mask.image')
                      : t('image-generation.components.nai.generation.editor.sections.select.mask.image')}
                    modalTitle={t('image-generation.components.nai.generation.editor.sections.select.mask.image')}
                    allowSaveDialog={false}
                    onSelect={(image) => handleNaiImageChange('maskImage', image)}
                  />
                  {naiForm.maskImage ? (
                    <IconButton
                      variant="destructive-ghost"
                      onClick={() => void handleNaiImageChange('maskImage')}
                      label={t({ ko: '마스크 이미지 제거', en: 'Remove mask image' })}
                    >
                      <Trash2 />
                    </IconButton>
                  ) : null}
                </div>
                {naiForm.maskImage ? <NaiSelectedImageCard image={naiForm.maskImage} alt="NAI mask" /> : null}
              </div>
            </Field>
          ) : null}

          <NaiControllerInsetBlock className="space-y-4">
            <div className="grid gap-4 @sm:grid-cols-2">
              <Field label={t({ ko: '강도', en: 'Strength' })}>
                <NumberStepperInput aria-label={t({ ko: '강도', en: 'Strength' })} min={0} max={1} step={0.01} value={naiForm.strength} onValueCommit={(value) => handleNaiFieldChange('strength', value)} />
              </Field>
              <Field label={t({ ko: '노이즈', en: 'Noise' })}>
                <NumberStepperInput aria-label={t({ ko: '노이즈', en: 'Noise' })} min={0} max={1} step={0.01} value={naiForm.noise} onValueCommit={(nextValue) => handleNaiFieldChange('noise', nextValue)} />
              </Field>
            </div>

            {naiForm.action === 'infill' ? (
              <ToggleRow variant="detail" className="justify-between">
                <span className="font-medium">{t({ ko: '원본', en: 'Original' })}</span>
                <Switch checked={naiForm.addOriginalImage} onCheckedChange={(checked) => setNaiForm((current) => ({ ...current, addOriginalImage: checked }))} />
              </ToggleRow>
            ) : null}
          </NaiControllerInsetBlock>
        </div>
      </Section>
    ) : null

  const references = (
    <NaiCharacterReferencesEditor
      open={openSections.references}
      onOpenChange={(open) => onOpenSectionChange('references', open)}
      supportsCharacterReference={supportsCharacterReference}
      model={naiForm.model}
      references={naiForm.characterReferences}
      onAddImage={handleAddCharacterReference}
      onRemove={handleRemoveCharacterReference}
      onImageChange={handleCharacterReferenceImageChange}
      onFieldChange={handleCharacterReferenceFieldChange}
      onSave={handleOpenCharacterReferenceSaveModal}
      library={{
        assets: filteredSavedCharacterReferences,
        searchValue: savedCharacterReferenceSearch,
        isLoading: savedCharacterReferencesLoading,
        onSearchChange: setSavedCharacterReferenceSearch,
        onSelect: (asset) => void handleLoadCharacterReferenceFromStore(asset.id),
        onEdit: handleOpenEditCharacterReferenceFromStore,
        onDelete: (assetId) => void handleDeleteCharacterReferenceFromStore(assetId),
      }}
    />
  )

  const vibes = (
    <NaiVibesEditor
      vibes={naiForm.vibes}
      supportsVibes={supportsNaiVibes(naiForm.model)}
      open={openSections.vibes}
      onOpenChange={(open) => onOpenSectionChange('vibes', open)}
      encodesOnSubmit
      onAddImage={handleAddVibe}
      onRemove={handleRemoveVibe}
      onImageChange={handleVibeImageChange}
      onFieldChange={handleVibeFieldChange}
      save={{
        onSave: handleOpenVibeSaveModal,
        encodingIndex: encodingVibeIndex,
        unavailableReason: naiConnected ? undefined : t('image-generation.components.nai.vibes.section.saving.vibes.requires.novelai.login'),
      }}
      library={{
        assets: filteredSavedVibes,
        searchValue: savedVibeSearch,
        isLoading: savedVibesLoading,
        emptyMessage: naiConnected
          ? undefined
          : t('image-generation.components.nai.vibes.section.log.in.to.novelai.to.view.or'),
        onSearchChange: setSavedVibeSearch,
        onSelect: (asset) => void handleLoadVibeFromStore(asset.id),
        onEdit: handleOpenEditVibeFromStore,
        onDelete: (assetId) => void handleDeleteVibeFromStore(assetId),
      }}
    />
  )

  if (renderBlocks) {
    return renderBlocks({ filename: fileNameField ? loadRow : null, prompt, characters, settings, images, references, vibes })
  }

  return (
    <>
      {prompt}
      {characters}
      {settings}
      {images}
      {references}
      {vibes}
      {showActionSection ? actionSection : null}
    </>
  )
}

type NaiFieldName = Parameters<Parameters<typeof NaiGenerationEditorSections>[0]['handleNaiFieldChange']>[0]

/** NAI sizes snap to a 64px grid. */
const NAI_DIMENSION_BOUNDS: DimensionBounds = { min: 64, step: 64 }

const NAI_ADVANCED_OPEN_STORAGE_KEY = 'conai.nai-settings.advanced-open'
/** NovelAI accepts seeds up to 2^32 - 8; the backend rolls in the same range when the seed is blank. */
const NAI_SEED_MAX = 4294967288

function readAdvancedOpen() {
  try {
    return window.localStorage.getItem(NAI_ADVANCED_OPEN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function writeAdvancedOpen(isOpen: boolean) {
  try {
    window.localStorage.setItem(NAI_ADVANCED_OPEN_STORAGE_KEY, isOpen ? '1' : '0')
  } catch {
    // Storage can be unavailable (private mode, blocked site data); the toggle still works for this session.
  }
}

function rollNaiSeed() {
  return String(Math.floor(Math.random() * NAI_SEED_MAX))
}

const NAI_UC_PRESET_LABELS: Record<Exclude<NaiUcPresetId, 'none'>, string> = { heavy: 'Heavy', light: 'Light', human_focus: 'Human Focus' }
const NAI_ENHANCE_AMOUNT_LABELS: Record<NaiEnhanceAmount, string> = { '1x': '1x', '1.5x': '1.5x', max: 'Max' }

/** Quality tags switch and UC preset select under the prompt; disabled for models without presets (V3). */
function NaiPromptPresetControls({ naiForm, onChange }: { naiForm: NAIFormDraft, onChange: NaiOptionChange }) {
  const { t } = useI18n()
  const ucPresetSelectId = useId()
  const qualityTags = getNaiQualityTags(naiForm.model)
  const ucPresetIds = getNaiUcPresetIds(naiForm.model)
  const ucPresetFixed = getNaiFixedModelSettings(naiForm.model) !== null
  const presets = resolveNaiPromptPresets(naiForm)
  const ucPresetText = getNaiUcPresetText(naiForm.model, presets.ucPreset)
  const unsupportedHint = t({ ko: '이 모델은 품질 태그·UC 프리셋이 없어.', en: 'This model has no quality tags or UC presets.' })

  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
      <Tip content={qualityTags
        ? t({ ko: '프롬프트 뒤에 붙여: {tags}', en: 'Appended to the prompt: {tags}' }, { tags: qualityTags.replace(/^,\s*/, '') })
        : unsupportedHint}
      >
        <SwitchLine
          placement="start"
          label={t({ ko: '품질 태그', en: 'Quality tags' })}
          checked={presets.qualityToggle}
          disabled={!qualityTags}
          onCheckedChange={(checked) => onChange({ qualityToggle: checked })}
        />
      </Tip>
      {ucPresetIds.length > 1 ? <Tip content={ucPresetFixed
          ? t({ ko: '이 모델은 Heavy로 고정이야: {text}', en: 'This model always uses Heavy: {text}' }, { text: ucPresetText ?? '' })
          : ucPresetText
          ? t({ ko: '네거티브 프롬프트 앞에 붙여: {text}', en: 'Placed before the negative prompt: {text}' }, { text: ucPresetText })
          : t({ ko: '네거티브 프롬프트 앞에 붙일 NovelAI 기본 문구', en: 'NovelAI preset text placed before the negative prompt' })}
      >
        <div className="flex items-center gap-2 text-sm">
          <label htmlFor={ucPresetSelectId} className="shrink-0">{t({ ko: 'UC 프리셋', en: 'UC preset' })}</label>
          <Select
            id={ucPresetSelectId}
            className="w-auto"
            value={presets.ucPreset}
            disabled={ucPresetFixed}
            onChange={(event) => {
              const ucPreset = ucPresetIds.find((id) => id === event.target.value)
              if (ucPreset) onChange({ ucPreset })
            }}
          >
            {ucPresetIds.map((id) => (
              <option key={id} value={id}>{id === 'none' ? t({ ko: '없음', en: 'None' }) : NAI_UC_PRESET_LABELS[id]}</option>
            ))}
          </Select>
        </div>
      </Tip> : null}
    </div>
  )
}

/** Enhance amount for the img2img source: unavailable amounts are disabled with their reason, the hint previews the size. */
function NaiEnhanceField({ naiForm, sourceImageSize, onChange }: { naiForm: NAIFormDraft, sourceImageSize: NaiImageSize | null, onChange: NaiOptionChange }) {
  const { t } = useI18n()
  const active = resolveNaiFormEnhance(naiForm, sourceImageSize)
  const hint = active?.plan && sourceImageSize
    ? `${sourceImageSize.width}×${sourceImageSize.height} → ${active.plan.outputWidth}×${active.plan.outputHeight}`
    : active?.issue ? getNaiEnhanceIssueLabel(t, active.issue) : undefined

  return (
    <Field label={t({ ko: '인핸스', en: 'Enhance' })} info={hint}>
      <Select
        value={naiForm.enhance}
        onChange={(event) => {
          const enhance = NAI_ENHANCE_SETTINGS.find((setting) => setting === event.target.value)
          if (enhance) onChange({ enhance })
        }}
      >
        <option value="off">{t({ ko: '끔', en: 'Off' })}</option>
        {NAI_ENHANCE_AMOUNTS.map((amount) => {
          const { issue } = planNaiFormEnhance(naiForm, sourceImageSize, amount)
          return (
            <option key={amount} value={amount} disabled={Boolean(issue)}>
              {issue ? `${NAI_ENHANCE_AMOUNT_LABELS[amount]} · ${getNaiEnhanceIssueLabel(t, issue)}` : NAI_ENHANCE_AMOUNT_LABELS[amount]}
            </option>
          )
        })}
      </Select>
    </Field>
  )
}

/** Render the seed input with a "random each time" switch (blank seed) and a dice button that rolls a fixed seed. */
function NaiSeedField({ seed, onSeedChange }: { seed: string, onSeedChange: (value: string) => void }) {
  const { t } = useI18n()
  const labelId = useId()
  const isRandom = seed.trim().length === 0
  // Remember the last fixed seed so switching "random" off restores it instead of rolling a new one.
  const [lastFixedSeed, setLastFixedSeed] = useState<string | null>(isRandom ? null : seed)
  if (!isRandom && seed !== lastFixedSeed) {
    setLastFixedSeed(seed)
  }

  const seedLabel = t({ ko: '시드', en: 'Seed' })

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3">
        <span id={labelId} className="shrink-0 text-sm font-medium whitespace-nowrap text-foreground">{seedLabel}</span>
        <Tip content={t({ ko: '생성할 때마다 새 시드 쓰기', en: 'Use a new seed for every generation' })}>
          <Switch
            size="sm"
            aria-label={t({ ko: '매번 랜덤', en: 'Random each time' })}
            checked={isRandom}
            onCheckedChange={(checked) => onSeedChange(checked ? '' : (lastFixedSeed ?? rollNaiSeed()))}
          />
        </Tip>
      </div>
      <div className="flex items-stretch gap-2">
        <NumberStepperInput
          aria-labelledby={labelId}
          aria-label={seedLabel}
          min={0}
          max={NAI_SEED_MAX}
          allowEmpty
          disabled={isRandom}
          placeholder={t({ ko: '랜덤', en: 'Random' })}
          value={seed}
          onValueCommit={onSeedChange}
        />
        <IconButton
          variant="secondary"
          className="h-auto min-h-11 min-w-11 sm:min-h-9 sm:min-w-9"
          label={t({ ko: '새 시드 굴리기', en: 'Roll a new seed' })}
          onClick={() => onSeedChange(rollNaiSeed())}
        >
          <Dices className="h-4 w-4" />
        </IconButton>
      </div>
    </div>
  )
}

/** Render the NAI settings: model/size/steps/seed stay visible, sampler/scheduler/CFG/Variety+ sit in a remembered "Advanced" group. */
function NaiSettingsSection({
  naiForm,
  setNaiForm,
  enhance,
  maxSampleCount,
  handleNaiFieldChange,
  handleResolutionPresetChange,
}: {
  naiForm: NAIFormDraft
  setNaiForm: Dispatch<SetStateAction<NAIFormDraft>>
  /** Active enhance: the size follows its plan and is shown read-only. */
  enhance: ReturnType<typeof resolveNaiFormEnhance>
  maxSampleCount: number
  handleNaiFieldChange: (field: NaiFieldName, value: string) => void
  handleResolutionPresetChange: (presetKey: string) => void
}) {
  const { t } = useI18n()
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  const advancedRegionId = useId()
  const [isAdvancedOpen, setIsAdvancedOpen] = useState(readAdvancedOpen)
  const toggleAdvancedOpen = () => {
    const nextOpen = !isAdvancedOpen
    writeAdvancedOpen(nextOpen)
    setIsAdvancedOpen(nextOpen)
  }

  // A model with fixed settings shows its steps / sampler; the stored values stay for switching back.
  const samplingFixed = getNaiFixedModelSettings(naiForm.model) !== null
  const sampling = resolveNaiSamplingSettings(naiForm)
  const fixedHint = samplingFixed ? t({ ko: '모델 고정', en: 'Fixed by model' }) : undefined
  const schedulerLabel = NAI_SCHEDULER_OPTIONS.find((option) => option.value === naiForm.scheduler)?.label ?? naiForm.scheduler
  const advancedSummary = [schedulerLabel, `CFG ${naiForm.scale}`, naiForm.varietyPlus ? 'Variety+' : null]
    .filter(Boolean)
    .join(' · ')
  const modelLabel = NAI_MODEL_OPTIONS.find((option) => option.value === naiForm.model)?.label ?? naiForm.model
  const sizeLabel = enhance
    ? enhance.plan ? `${enhance.plan.width}×${enhance.plan.height}` : getNaiEnhanceIssueLabel(t, enhance.issue)
    : `${naiForm.width}×${naiForm.height}`
  const summary = t(
    { ko: '{model} · {size} · {steps}스텝 · 시드 {seed}', en: '{model} · {size} · {steps} steps · seed {seed}' },
    { model: modelLabel, size: sizeLabel, steps: sampling.steps, seed: naiForm.seed.trim() || t({ ko: '무작위', en: 'random' }) },
  )

  return (
    // The details float over the form instead of unfolding above the prompt and pushing it down.
    <Popover open={isSettingsOpen} onOpenChange={setIsSettingsOpen}>
      <PopoverAnchor asChild>
        <div className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{summary}</span>
          <PopoverTrigger asChild>
            <IconButton size="icon-sm" variant="ghost" label={t({ ko: '세부 설정', en: 'Details' })}>
              <SlidersHorizontal />
            </IconButton>
          </PopoverTrigger>
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="end"
        className="@container max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) space-y-5 overflow-y-auto"
      >
        <div className="grid gap-4 @md:grid-cols-4">
          <div className="@md:col-span-3">
            <Field label={t({ ko: '모델', en: 'Model' })}>
              <Select value={naiForm.model} onChange={(event) => handleNaiFieldChange('model', event.target.value)}>
                {NAI_MODEL_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Select>
            </Field>
          </div>

          <Field label={t({ ko: '생성 방식', en: 'Action' })}>
            <Select value={naiForm.action} onChange={(event) => handleNaiFieldChange('action', event.target.value)}>
              {NAI_ACTION_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{t(option.label)}</option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="grid gap-4 @sm:grid-cols-2 @3xl:grid-cols-4">
          {enhance ? (
            <Field label={t({ ko: '크기', en: 'Size' })} info={t({ ko: '인핸스가 원본으로 정해', en: 'Set by enhance' })}>
              <Input
                readOnly
                disabled
                value={enhance.plan ? `${enhance.plan.width}×${enhance.plan.height}` : getNaiEnhanceIssueLabel(t, enhance.issue)}
              />
            </Field>
          ) : (
            <ResolutionPicker
              mode="preset"
              preset={naiForm.resolutionPreset}
              presets={[
                ...NAI_RESOLUTION_PRESETS.map((preset) => ({ value: preset.key, label: preset.label })),
                { value: 'custom', label: t({ ko: '사용자 지정', en: 'Custom' }) },
              ]}
              onPresetChange={handleResolutionPresetChange}
              width={naiForm.width}
              height={naiForm.height}
              bounds={NAI_DIMENSION_BOUNDS}
              onWidthCommit={(nextValue) => handleNaiFieldChange('width', nextValue)}
              onHeightCommit={(nextValue) => handleNaiFieldChange('height', nextValue)}
            />
          )}

          <Field label={t({ ko: '스텝', en: 'Steps' })} info={fixedHint}>
            <NumberStepperInput aria-label={t({ ko: '스텝', en: 'Steps' })} min={1} max={100} value={sampling.steps} disabled={samplingFixed} onValueCommit={(nextValue) => handleNaiFieldChange('steps', nextValue)} />
          </Field>

          <Field label={t({ ko: '샘플러', en: 'Sampler' })} info={fixedHint}>
            <Select value={sampling.sampler} disabled={samplingFixed} onChange={(event) => handleNaiFieldChange('sampler', event.target.value)}>
              {NAI_SAMPLER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>{option.label}</option>
              ))}
            </Select>
          </Field>

          <Field label={t({ ko: '요청당 이미지', en: 'Images per request' })}>
            <NumberStepperInput aria-label={t({ ko: '요청당 이미지', en: 'Images per request' })} min={NAI_SAMPLE_COUNT_MIN} max={maxSampleCount} step={1} value={naiForm.samples} onValueCommit={(nextValue) => handleNaiFieldChange('samples', nextValue)} />
          </Field>

          <NaiSeedField seed={naiForm.seed} onSeedChange={(nextValue) => handleNaiFieldChange('seed', nextValue)} />

          {supportsNaiTransparentBackground(naiForm.model) ? (
            <SwitchLine
              className="self-end"
              label={t({ ko: '투명 배경', en: 'Transparent background' })}
              checked={naiForm.transparentBackground}
              onCheckedChange={(checked) => setNaiForm((current) => ({ ...current, transparentBackground: checked }))}
            />
          ) : null}
        </div>

        <div>
          <Tip content={isAdvancedOpen ? null : advancedSummary} side="top" align="start">
            <DisclosureButton open={isAdvancedOpen} aria-controls={advancedRegionId} onClick={toggleAdvancedOpen}>
              {t({ ko: '고급', en: 'Advanced' })}
            </DisclosureButton>
          </Tip>

          {isAdvancedOpen ? (
            <div id={advancedRegionId} className="mt-3 grid gap-4 @sm:grid-cols-2 @3xl:grid-cols-4">
              <Field label={t({ ko: '스케줄러', en: 'Scheduler' })}>
                <Select value={naiForm.scheduler} onChange={(event) => handleNaiFieldChange('scheduler', event.target.value)}>
                  {NAI_SCHEDULER_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </Select>
              </Field>

              <Field label="CFG Scale">
                <NumberStepperInput aria-label="CFG Scale" min={1} max={20} step={0.1} value={naiForm.scale} onValueCommit={(nextValue) => handleNaiFieldChange('scale', nextValue)} />
              </Field>

              <SwitchLine
                className="self-end"
                label="Variety+"
                checked={naiForm.varietyPlus}
                onCheckedChange={(checked) => setNaiForm((current) => ({ ...current, varietyPlus: checked }))}
              />
            </div>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  )
}

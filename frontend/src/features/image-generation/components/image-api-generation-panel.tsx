import { createPortal } from 'react-dom'
import { Fragment, Suspense, lazy, useCallback, useEffect, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, BookmarkPlus, KeyRound, X } from 'lucide-react'
import {
  IMAGE_API_PROVIDER_LABELS,
  IMAGE_API_PROVIDERS,
  type ImageApiProvider,
} from '@conai/shared'
import { SegmentedTabBar } from '@/components/common/segmented-tab-bar'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { IconButton } from '@/components/ui/icon-button'
import { Section } from '@/components/ui/section'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Text } from '@/components/ui/text'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { IMAGE_GENERATION_TARGET_GROUP_KEY, useGenerationTargetGroupPath } from '@/features/groups/generation-target-group-store'
import type { ImageEditorResult } from '@/features/image-editor/image-editor'
import { useI18n } from '@/i18n'
import { getImageApiModels, getImageApiStatus } from '@/lib/api-image-api'
import { createGenerationQueueJob } from '@/lib/api-image-generation-queue'
import { getImageViewerSettings } from '@/lib/api-settings'
import type { GenerationHistoryRecord } from '@/lib/api-image-generation-types'
import { readBlobAsDataUrl } from '@/lib/file-data-url'
import { cn } from '@/lib/utils'
import { useDebouncedPersist } from '@/lib/use-debounced-persist'
import { buildSelectedImageDraftFromDataUrl } from '../image-generation-drafts'
import { keepForm, readKeptForm } from '../generation-form-memory'
import { getErrorMessage, type SelectedImageDraft } from '../image-generation-shared'
import {
  DEFAULT_IMAGE_API_FORM,
  IMAGE_API_COUNT_MAX,
  buildImageApiPayload,
  imageApiBaseImageSource,
  imageApiBaseImageStub,
  imageApiFormFromPayload,
  imageApiImageTargets,
  imageApiPresetOptions,
  imageApiReferenceCapacity,
  imageApiReferenceSources,
  imageApiReferenceStubs,
  isOpenAiDraftSizeValid,
  normalizeImageApiForm,
  placeImageApiImage,
  readImageApiBaseImageStub,
  readImageApiReferenceStubs,
  resolveGeminiDraftOptions,
  type ImageApiFormDraft,
  type ImageApiReferenceStub,
} from '../image-api-draft'
import { confirmHistorySettingsOverwrite, getHistorySettingsLoadedMessage } from '../history-settings-mapping'
import { GenerationBlockLayout, StackedPluginBlocks } from '../layout/generation-block-layout'
import { useGenerationLayoutSurface } from '../layout/generation-layout-context'
import { stackedLayoutBlocks } from '../layout/generation-layout-ops'
import { CodexModelSelect } from './codex-model-select'
import { GenerateActionBar, GenerateActionBarIconButton, GenerateActionDock } from './generate-action-bar'
import { refreshGenerationQueueViews } from './generation-queue-actions'
import { GenerationCarryStrip } from './generation-carry-strip'
import { GenerationFileNameField } from './generation-file-name-field'
import { GenerationToolbarStatus, usePortalTargetById } from './generation-toolbar-status'
import { useToolbarStatusTarget } from './generation-phone-menu'
import { ImageApiKeyModal } from './image-api-key-modal'
import { ImageApiOutputFields } from './image-api-output-fields'
import { ChatGenerationPresetSaveModal } from '@/features/settings/components/chat-generation-preset-save-modal'
import { ImageAttachmentPickerButton, loadLibraryImageDraft } from './image-attachment-picker'
import { LibraryLoadRow } from './library-load-row'
import { NaiSelectedImageCard } from './nai-selected-image-card'
import { appendPromptText } from './prompt-text-segment-helpers'
import { TextSegmentSpreadsheetInput, joinTextSegmentSpreadsheetRows, normalizeTextSegmentSpreadsheetText } from './text-segment-spreadsheet-input'
import { useGenerationImageSaveOptions } from './use-generation-image-save-options'
import { useHistorySettingsLoad } from './use-history-settings-load'
import { useImageApiChatPage } from './use-image-api-chat-page'

const ImageEditor = lazy(() => import('@/features/image-editor/image-editor'))

type ImageApiGenerationPanelProps = {
  onHistoryRefresh: () => void
  historyRecords: GenerationHistoryRecord[]
  splitPaneScroll?: boolean
  compactActionBarContentTargetId?: string
  statusPortalTargetId?: string
  blockLayout?: { result: ReactNode }
}

type ImageApiEditorBlock = 'filename' | 'model' | 'prompt' | 'output' | 'images'

const DRAFT_STORAGE_KEY = 'conai:image-generation:image-api-form-draft:v1'

const EMPTY_SAVED_DRAFT = {
  form: DEFAULT_IMAGE_API_FORM,
  referenceStubs: [] as Array<ImageApiReferenceStub | null>,
  baseImageStub: null as ImageApiReferenceStub | null,
}

/** The saved form (image slots empty) and the library images to load back into those slots. */
function loadDraft(owner: string) {
  try {
    const raw = typeof window === 'undefined' ? null : window.localStorage.getItem(`${DRAFT_STORAGE_KEY}:${owner}`)
    const saved = raw ? JSON.parse(raw) : null
    return saved
      ? { form: normalizeImageApiForm(saved), referenceStubs: readImageApiReferenceStubs(saved), baseImageStub: readImageApiBaseImageStub(saved) }
      : EMPTY_SAVED_DRAFT
  } catch {
    return EMPTY_SAVED_DRAFT
  }
}

function persistDraft(owner: string, form: ImageApiFormDraft) {
  try {
    // Images stay out of storage: a library image keeps its hash to load back, an upload comes back empty to attach again.
    window.localStorage.setItem(
      `${DRAFT_STORAGE_KEY}:${owner}`,
      JSON.stringify({
        ...form,
        geminiBaseImage: form.geminiBaseImage !== undefined ? imageApiBaseImageStub(form.geminiBaseImage) : undefined,
        geminiMaskImage: form.geminiMaskImage !== undefined ? null : undefined,
        references: imageApiReferenceStubs(form.references),
      }),
    )
  } catch {
    // Ignore quota/private-mode persistence failures.
  }
}

/** OpenAI Images / Gemini (Nano Banana) generation: the Codex blocks, with the provider switch leading the form. */
export function ImageApiGenerationPanel({ onHistoryRefresh, historyRecords, splitPaneScroll = false, compactActionBarContentTargetId, statusPortalTargetId, blockLayout }: ImageApiGenerationPanelProps) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const authStatusQuery = useAuthStatusQuery()
  const { canEditImages } = useImagePermissions()
  const isAdmin = authStatusQuery.data?.isAdmin === true
  const draftOwner = resolveAccountDraftOwner(authStatusQuery.data)
  const keptFormKey = `image-api:${draftOwner}`
  const [savedDraft] = useState(() => {
    const kept = readKeptForm<ImageApiFormDraft>(keptFormKey)
    return kept ? { ...EMPTY_SAVED_DRAFT, form: kept } : loadDraft(draftOwner)
  })
  const [form, setForm] = useState<ImageApiFormDraft>(savedDraft.form)
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [keyModalOpen, setKeyModalOpen] = useState(false)
  const [isChatPresetModalOpen, setIsChatPresetModalOpen] = useState(false)
  const [isMaskEditorOpen, setIsMaskEditorOpen] = useState(false)
  useDebouncedPersist(draftOwner, form, persistDraft)
  useEffect(() => keepForm(keptFormKey, form), [keptFormKey, form])
  const { options: imageSaveOptions } = useGenerationImageSaveOptions()
  const { requestPath: targetGroupPath } = useGenerationTargetGroupPath(IMAGE_GENERATION_TARGET_GROUP_KEY)
  const provider = form.provider
  const geminiResolved = provider === 'gemini' ? resolveGeminiDraftOptions(form) : null
  const isUpscale = geminiResolved?.task === 'upscale'
  const isMaskEdit = geminiResolved?.requiresBaseMask === true
  const preserveReferencePixels = geminiResolved !== null && (geminiResolved.task === 'upscale' || geminiResolved.task === 'layer_decomposition')

  const statusQuery = useQuery({ queryKey: ['image-api-status'], queryFn: getImageApiStatus, retry: false })
  const configured = statusQuery.data?.data[provider]?.configured === true
  const modelsQuery = useQuery({ queryKey: ['image-api-models', provider, configured], queryFn: () => getImageApiModels(provider), staleTime: 60_000, retry: false })
  const models = modelsQuery.data?.data
  const refreshKeyState = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['image-api-status'] })
    void queryClient.invalidateQueries({ queryKey: ['image-api-models'] })
  }, [queryClient])

  const patch = useCallback((next: Partial<ImageApiFormDraft>) => setForm((current) => ({ ...current, ...next })), [])
  const setModel = (value: string) => setForm((current) => ({ ...current, models: { ...current.models, [current.provider]: value } }))
  const capacity = imageApiReferenceCapacity(form)
  const attachedReferences = form.references.filter(Boolean).length
  const referencesOverCapacity = form.references.length > capacity

  /** Loads library images back into the empty `slots` (all at once); a slot that fails stays empty to attach again. */
  const restoreReferences = useCallback(async (slots: ImageApiFormDraft['references'], stubs: Array<ImageApiReferenceStub | null>, preserveOriginal = false) => {
    if (!stubs.some(Boolean)) return slots
    const saveSettings = preserveOriginal
      ? undefined
      : await queryClient.ensureQueryData({ queryKey: ['image-viewer-settings'], queryFn: getImageViewerSettings })
        .then((settings) => settings.imageSave, () => undefined)
    const restored = await Promise.all(stubs.map((stub) => (
      stub ? loadLibraryImageDraft(stub.sourceCompositeHash, stub.fileName, { saveSettings, preserveOriginal }).catch(() => null) : null
    )))
    // Only into untouched slots: any reference edit during the load replaced the array, and that edit wins.
    setForm((current) => (current.references === slots ? { ...current, references: restored } : current))
    return restored
  }, [queryClient])

  const restoreBaseImage = useCallback(async (slot: ImageApiFormDraft['geminiBaseImage'], stub: ImageApiReferenceStub | null) => {
    if (!stub) return null
    const restored = await loadLibraryImageDraft(stub.sourceCompositeHash, stub.fileName, { preserveOriginal: true }).catch(() => null)
    setForm((current) => (current.geminiBaseImage === slot ? { ...current, geminiBaseImage: restored } : current))
    return restored
  }, [])

  useEffect(() => {
    const initialPreserve = savedDraft.form.provider === 'gemini' && (savedDraft.form.geminiTask === 'upscale' || savedDraft.form.geminiTask === 'layer_decomposition')
    void restoreReferences(savedDraft.form.references, savedDraft.referenceStubs, initialPreserve)
    if (savedDraft.baseImageStub) {
      void restoreBaseImage(savedDraft.form.geminiBaseImage, savedDraft.baseImageStub)
    }
  }, [restoreBaseImage, restoreReferences, savedDraft])

  useHistorySettingsLoad('image_api', (request) => {
    const next = imageApiFormFromPayload(request.payload, form)
    void (async () => {
      if ((form.prompt.trim() || attachedReferences > 0 || form.geminiBaseImage || form.geminiMaskImage) && !(await confirmHistorySettingsOverwrite(confirm, t))) return
      setForm(next)
      const nextPreserve = next.provider === 'gemini' && (next.geminiTask === 'upscale' || next.geminiTask === 'layer_decomposition')
      const restored = await restoreReferences(next.references, imageApiReferenceSources(request.payload), nextPreserve)
      const baseStub = next.provider === 'gemini' && next.geminiTask === 'mask_edit' ? imageApiBaseImageSource(request.payload) : null
      const restoredBase = baseStub ? await restoreBaseImage(next.geminiBaseImage, baseStub) : null
      const missingImage = restored.some((reference) => !reference) || (next.geminiTask === 'mask_edit' && (!restoredBase || !next.geminiMaskImage))
      showSnackbar({ message: getHistorySettingsLoadedMessage(t, request.historyId, missingImage), tone: 'info' })
    })()
  })

  const handleSaveMaskEditor = useCallback(async (result: ImageEditorResult) => {
    const sourceDataUrl = await readBlobAsDataUrl(result.source)
    const maskDataUrl = result.mask ? await readBlobAsDataUrl(result.mask) : undefined
    setForm((current) => ({
      ...current,
      geminiBaseImage: buildSelectedImageDraftFromDataUrl(sourceDataUrl, current.geminiBaseImage?.fileName ?? 'base-image.png'),
      geminiMaskImage: maskDataUrl
        ? buildSelectedImageDraftFromDataUrl(maskDataUrl, 'mask.png')
        : current.geminiMaskImage,
    }))
    setIsMaskEditorOpen(false)
  }, [])

  const handleGenerate = useCallback(async () => {
    if (isSubmitting) return false
    const prompt = normalizeTextSegmentSpreadsheetText(form.prompt).trim()
    if (!configured) {
      showSnackbar({ message: t({ ko: '{provider} API 키부터 넣어줘.', en: 'Add the {provider} API key first.' }, { provider: IMAGE_API_PROVIDER_LABELS[provider] }), tone: 'error' })
      return false
    }
    if (!isUpscale && !prompt) {
      showSnackbar({ message: t({ ko: '프롬프트를 먼저 넣어줘.', en: 'Enter a prompt first.' }), tone: 'error' })
      return false
    }
    if (isMaskEdit && (!form.geminiBaseImage || !form.geminiMaskImage)) {
      showSnackbar({ message: t({ ko: '하드 마스크 편집에는 원본 이미지와 PNG 마스크가 모두 필요해.', en: 'Hard mask editing requires both a base image and a PNG mask.' }), tone: 'error' })
      return false
    }
    if (geminiResolved?.requiresReference && attachedReferences === 0) {
      showSnackbar({ message: t({ ko: '입력 이미지를 최소 1장 첨부해줘.', en: 'Attach at least one input image.' }), tone: 'error' })
      return false
    }
    if (form.references.some((reference) => !reference) || referencesOverCapacity) {
      showSnackbar({ message: t({ ko: '참조 이미지를 다시 첨부하거나 빈 칸을 지워줘.', en: 'Reattach the reference images or remove the empty slots.' }), tone: 'error' })
      return false
    }
    if (!isOpenAiDraftSizeValid(form)) {
      showSnackbar({ message: t({ ko: 'OpenAI 크기는 16의 배수 WIDTHxHEIGHT(최대 3840x2160, 비율 1:3~3:1)로 적어줘.', en: 'Enter a valid OpenAI WIDTHxHEIGHT size (multiples of 16, up to 3840x2160, ratio 1:3–3:1).' }), tone: 'error' })
      return false
    }
    setIsSubmitting(true)
    try {
      const summary = isUpscale
        ? `${IMAGE_API_PROVIDER_LABELS[provider]} · Upscale ${geminiResolved?.imageSize ?? '2K'}`
        : `${IMAGE_API_PROVIDER_LABELS[provider]} · ${prompt.slice(0, 48)}`
      const response = await createGenerationQueueJob({
        service_type: 'image_api',
        requested_group_path: targetGroupPath,
        request_summary: summary,
        enqueue_count: Math.min(IMAGE_API_COUNT_MAX, Math.max(1, Number(form.count) || 1)),
        request_payload: { ...buildImageApiPayload(form, prompt), imageSaveOptions },
      })
      await refreshGenerationQueueViews(queryClient, onHistoryRefresh)
      showSnackbar({ message: response.message || t({ ko: '큐에 생성 작업을 넣었어.', en: 'Added the generation job to the queue.' }), tone: 'info' })
      return Boolean(response.record || response.enqueued_count)
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '이미지 생성 요청에 실패했어.', en: 'Failed to request the image.' })), tone: 'error' })
      return false
    } finally {
      setIsSubmitting(false)
    }
  }, [attachedReferences, configured, form, geminiResolved, imageSaveOptions, isMaskEdit, isSubmitting, isUpscale, onHistoryRefresh, provider, queryClient, referencesOverCapacity, showSnackbar, t, targetGroupPath])

  useImageApiChatPage(form, setForm, models ?? [], historyRecords, handleGenerate, (payload) => imageApiFormFromPayload(payload, form))

  const handleReset = useCallback(async () => {
    if (form.prompt.trim() || attachedReferences > 0 || form.geminiBaseImage || form.geminiMaskImage) {
      const confirmed = await confirm({
        title: t({ ko: '설정을 초기화할까?', en: 'Reset the settings?' }),
        description: t({ ko: '프롬프트와 참조·마스크 이미지가 지워져. 되돌릴 수 없어.', en: 'The prompt and reference/mask images will be cleared. This cannot be undone.' }),
        confirmLabel: t({ ko: '초기화', en: 'Reset' }),
        tone: 'destructive',
      })
      if (!confirmed) return
    }
    setForm({ ...DEFAULT_IMAGE_API_FORM, provider: form.provider, models: form.models })
  }, [attachedReferences, confirm, form.geminiBaseImage, form.geminiMaskImage, form.models, form.prompt, form.provider, t])

  const statusPortalTarget = useToolbarStatusTarget(statusPortalTargetId)
  const compactActionBarPortalTarget = usePortalTargetById(compactActionBarContentTargetId)
  const keyButton = isAdmin ? (
    <IconButton variant="ghost" size="icon-sm" onClick={() => setKeyModalOpen(true)} label={t({ ko: '{provider} API 키', en: '{provider} API key' }, { provider: IMAGE_API_PROVIDER_LABELS[provider] })}>
      <KeyRound />
    </IconButton>
  ) : null
  const toolbarStatus = (
    <GenerationToolbarStatus
      tone={statusQuery.isPending ? 'pending' : configured ? 'ready' : 'warning'}
      label={statusQuery.isPending ? t({ ko: '상태 확인 중…', en: 'Checking status…' }) : configured ? t({ ko: '사용 가능', en: 'Ready' }) : t({ ko: 'API 키 필요', en: 'API key needed' })}
    >
      {keyButton}
    </GenerationToolbarStatus>
  )

  const generateDisabled = !configured
    || (!isUpscale && form.prompt.trim().length === 0)
    || (isMaskEdit && (!form.geminiBaseImage || !form.geminiMaskImage))
    || (geminiResolved?.requiresReference === true && attachedReferences === 0)
    || form.references.some((reference) => !reference)
    || referencesOverCapacity
    || !isOpenAiDraftSizeValid(form)
  const repeat = { value: form.count, min: 1, max: IMAGE_API_COUNT_MAX, onChange: (value: string) => patch({ count: value }) }
  const presetForm = provider === 'gemini' && geminiResolved && geminiResolved.task !== 'generate' && geminiResolved.task !== 'svg_layering'
    ? { ...form, geminiTask: 'generate' as const }
    : form
  const presetOptions = imageApiPresetOptions(presetForm)
  const chatPresetAction = isAdmin ? (
    <GenerateActionBarIconButton label={t({ ko: '채팅 프리셋으로 저장', en: 'Save as chat preset' })} onClick={() => setIsChatPresetModalOpen(true)} disabled={isSubmitting}>
      <BookmarkPlus />
    </GenerateActionBarIconButton>
  ) : null
  const chatPresetModal = (
    <ChatGenerationPresetSaveModal
      open={isChatPresetModalOpen}
      build={async () => ({
        kind: 'image_api',
        nai: null,
        comfyui: null,
        codex: null,
        imageApi: { provider, model: form.models[provider].trim(), promptPrefix: normalizeTextSegmentSpreadsheetText(form.prompt).trim(), promptSuffix: '', options: presetOptions, characterReference: 'none' },
      })}
      summary={[IMAGE_API_PROVIDER_LABELS[provider], form.models[provider].trim() || t({ ko: '기본 모델', en: 'Default model' }), ...Object.values(presetOptions)].join(' · ')}
      onClose={() => setIsChatPresetModalOpen(false)}
    />
  )
  const actionBar = (variant: 'inline' | 'sticky') => (
    <GenerateActionBar
      variant={variant}
      generateLabel={isSubmitting ? t({ ko: '큐 등록 중…', en: 'Adding to queue…' }) : t({ ko: '생성', en: 'Generate' })}
      onGenerate={() => void handleGenerate()}
      generateDisabled={generateDisabled}
      isGenerating={isSubmitting}
      repeat={repeat}
      onReset={() => void handleReset()}
      secondaryActions={chatPresetAction}
      targetGroupStorageKey={IMAGE_GENERATION_TARGET_GROUP_KEY}
    />
  )

  const { preset: layoutPreset } = useGenerationLayoutSurface('image-api')
  const fileNameShown = !layoutPreset.hidden.includes('filename')
  const addReferences = (images: Array<NonNullable<ImageApiFormDraft['references'][number]>>) => setForm((current) => ({
    ...current,
    references: [...current.references, ...images].slice(0, imageApiReferenceCapacity(current)),
  }))
  const loadRow = (leading?: ReactNode) => (
    <LibraryLoadRow
      leading={leading}
      textTargets={isUpscale ? [] : [{ id: 'prompt', label: t('image-generation.components.prompt.toggle.field.positive') }]}
      referenceTargets={attachedReferences < capacity ? [{ id: 'references', label: t({ ko: '참조 이미지', en: 'Reference images' }), multiple: true }] : []}
      onCharacterLoad={({ appearance, references, referenceTarget }) => {
        if (appearance && !isUpscale) setForm((current) => ({ ...current, prompt: appendPromptText(current.prompt, appearance) }))
        if (referenceTarget) addReferences(references)
      }}
      onStyleLoad={({ positive, references, referenceTarget }) => {
        if (positive && !isUpscale) setForm((current) => ({ ...current, prompt: appendPromptText(current.prompt, positive) }))
        if (referenceTarget) addReferences(references)
      }}
    />
  )

  const providerTabs = (
    <SegmentedTabBar
      size="sm"
      value={provider}
      ariaLabel={t({ ko: '이미지 API', en: 'Image API' })}
      items={IMAGE_API_PROVIDERS.map((value) => ({ value, label: IMAGE_API_PROVIDER_LABELS[value] }))}
      onChange={(value) => patch({ provider: value as ImageApiProvider })}
    />
  )
  const imagesHeading = isUpscale
    ? t({ ko: '업스케일 입력 이미지', en: 'Images to upscale' })
    : geminiResolved?.task === 'layer_decomposition'
      ? t({ ko: '분해할 원본 이미지', en: 'Source image to decompose' })
      : isMaskEdit
        ? t({ ko: '원본 · 마스크 및 추가 참조', en: 'Base, mask & extra references' })
        : t({ ko: '참조 이미지', en: 'Reference images' })

  const editorBlocks: Record<ImageApiEditorBlock, ReactNode> = {
    // The provider switch leads the form, above the file name; with the file name hidden it leads the model block.
    filename: fileNameShown ? <div className="space-y-3">{providerTabs}{loadRow(<GenerationFileNameField losslessToggle />)}</div> : null,
    model: (
      <div className="space-y-3">
        {fileNameShown ? null : providerTabs}
        <CodexModelSelect
          value={form.models[provider]}
          onChange={setModel}
          models={models?.map((model, index) => ({ ...model, isDefault: index === 0 }))}
          aria-label={t({ ko: '{provider} 모델', en: '{provider} model' }, { provider: IMAGE_API_PROVIDER_LABELS[provider] })}
        />
      </div>
    ),
    prompt: (
      <div className="space-y-3">
        {fileNameShown ? null : loadRow()}
        {isUpscale ? (
          <Text variant="muted">{t({ ko: '직접 업스케일은 프롬프트 없이 입력 이미지만 보내. 비율은 원본 그대로 유지돼.', en: 'Direct upscale sends images only without a text prompt and preserves each input aspect ratio.' })}</Text>
        ) : (
          <TextSegmentSpreadsheetInput
            tool="codex"
            value={form.prompt}
            autocompletePromptType="positive"
            ariaLabel={t({ ko: '프롬프트', en: 'Prompt' })}
            onChange={(rows) => patch({ prompt: joinTextSegmentSpreadsheetRows(rows) })}
          />
        )}
      </div>
    ),
    output: (
      <Section variant="settings" heading={t({ ko: '출력', en: 'Output' })} className="@container">
        <ImageApiOutputFields form={form} onChange={patch} />
      </Section>
    ),
    images: (
      <Section variant="settings" heading={imagesHeading} className="@container">
        {isMaskEdit ? (
          <div className="grid gap-4 border-b border-line pb-4 @2xl:grid-cols-2">
            <div className="min-w-0 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <Text variant="label">{t({ ko: '원본 이미지', en: 'Base image' })}</Text>
                <div className="flex items-center gap-1">
                  <ImageAttachmentPickerButton
                    label={form.geminiBaseImage ? t({ ko: '원본 교체', en: 'Replace base image' }) : t({ ko: '원본 선택', en: 'Select base image' })}
                    preserveOriginal
                    onSelect={(image) => setForm((current) => ({ ...current, geminiBaseImage: image, geminiMaskImage: undefined }))}
                  />
                  {form.geminiBaseImage ? (
                    <IconButton
                      variant="destructive-ghost"
                      onClick={() => setForm((current) => ({ ...current, geminiBaseImage: undefined, geminiMaskImage: undefined }))}
                      label={t({ ko: '원본 제거', en: 'Remove base image' })}
                    >
                      <X />
                    </IconButton>
                  ) : null}
                </div>
              </div>
              {form.geminiBaseImage ? (
                <NaiSelectedImageCard image={form.geminiBaseImage} alt={form.geminiBaseImage.fileName} />
              ) : form.geminiBaseImage === null ? (
                <Text variant="muted">{t({ ko: '원본 이미지를 다시 첨부해야 해.', en: 'Base image reattachment required.' })}</Text>
              ) : null}
            </div>

            <div className="min-w-0 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <Text variant="label">{t({ ko: 'PNG 마스크', en: 'PNG mask' })}</Text>
                <div className="flex items-center gap-1">
                  <Button
                    variant="secondary"
                    size="compact"
                    disabled={!form.geminiBaseImage}
                    onClick={() => setIsMaskEditorOpen(true)}
                  >
                    {t({ ko: '마스크 그리기', en: 'Draw mask' })}
                  </Button>
                  <ImageAttachmentPickerButton
                    label={form.geminiMaskImage ? t({ ko: '마스크 교체', en: 'Replace mask' }) : t({ ko: '마스크 선택', en: 'Select mask' })}
                    preserveOriginal
                    disabled={!form.geminiBaseImage}
                    onSelect={(image) => patch({ geminiMaskImage: image })}
                  />
                  {form.geminiMaskImage ? (
                    <IconButton
                      variant="destructive-ghost"
                      onClick={() => patch({ geminiMaskImage: undefined })}
                      label={t({ ko: '마스크 제거', en: 'Remove mask' })}
                    >
                      <X />
                    </IconButton>
                  ) : null}
                </div>
              </div>
              {form.geminiMaskImage ? (
                <NaiSelectedImageCard image={form.geminiMaskImage} alt={form.geminiMaskImage.fileName} />
              ) : form.geminiMaskImage === null ? (
                <Text variant="muted">{t({ ko: '마스크 PNG를 다시 첨부하거나 그려줘.', en: 'Reattach or draw the PNG mask.' })}</Text>
              ) : null}
            </div>
          </div>
        ) : null}

        {form.references.map((reference, index) => (
          <div key={index} className="space-y-2 border-b border-line py-3">
            <div className="flex flex-wrap items-center gap-2">
              <Text variant="label" tone={index >= capacity ? 'destructive' : undefined}>{t({ ko: '참조 {index}', en: 'Reference {index}' }, { index: index + 1 })}</Text>
              <div className="ml-auto flex items-center gap-1">
                <ImageAttachmentPickerButton
                  label={reference ? t({ ko: '참조 교체', en: 'Replace reference' }) : t({ ko: '참조 다시 첨부', en: 'Attach reference' })}
                  preserveOriginal={preserveReferencePixels}
                  onSelect={(image) => image && setForm((current) => ({ ...current, references: current.references.map((item, position) => position === index ? image : item) }))}
                />
                {([-1, 1] as const).map((direction) => (
                  <IconButton key={direction} variant="ghost" label={direction < 0 ? t({ ko: '위로', en: 'Move up' }) : t({ ko: '아래로', en: 'Move down' })} disabled={index + direction < 0 || index + direction >= form.references.length} onClick={() => setForm((current) => {
                    const references = [...current.references]
                    ;[references[index], references[index + direction]] = [references[index + direction], references[index]]
                    return { ...current, references }
                  })}>{direction < 0 ? <ArrowUp /> : <ArrowDown />}</IconButton>
                ))}
                <IconButton variant="destructive-ghost" label={t({ ko: '참조 제거', en: 'Remove reference' })} onClick={() => setForm((current) => ({ ...current, references: current.references.filter((_, position) => position !== index) }))}><X /></IconButton>
              </div>
            </div>
            {reference ? <NaiSelectedImageCard image={reference} alt={reference.fileName} /> : <Text variant="muted">{t({ ko: '이미지를 다시 첨부해야 해.', en: 'Image reattachment required.' })}</Text>}
          </div>
        ))}
        <div className="flex items-center gap-3">
          <ImageAttachmentPickerButton
            label={t({ ko: '참조 추가', en: 'Add reference' })}
            preserveOriginal={preserveReferencePixels}
            disabled={form.references.length >= capacity}
            maxCount={capacity - form.references.length}
            onSelect={(image) => image && addReferences([image])}
            onSelectMultiple={addReferences}
          />
          <Text variant="muted">{form.references.length}/{capacity}</Text>
        </div>
      </Section>
    ),
  }

  const placeCarried = (target: string, image: SelectedImageDraft) => setForm((current) => {
    // The slot may be gone by the time the picture has loaded.
    if (!imageApiImageTargets(current).includes(target)) return current
    const next = placeImageApiImage(current, target, image, t)
    // A mask drawn on the former source does not fit the new one.
    return target === 'base_image' ? { ...next, geminiMaskImage: undefined } : next
  })
  const carryStrip = (
    <GenerationCarryStrip
      surface="image-api"
      slots={layoutPreset.hidden.includes('images') ? [] : [
        ...(isMaskEdit ? [{
          id: 'base_image',
          label: t({ ko: '원본', en: 'Base image' }),
          holds: [form.geminiBaseImage],
          preserveOriginal: true,
          place: (image: SelectedImageDraft) => placeCarried('base_image', image),
        }] : []),
        {
          id: 'reference',
          label: t({ ko: '참조', en: 'Reference' }),
          holds: form.references,
          preserveOriginal: preserveReferencePixels,
          disabledReason: form.references.length < capacity ? undefined : t({ ko: '참조 이미지는 {count}장까지야', en: 'At most {count} reference images' }, { count: capacity }),
          place: (image: SelectedImageDraft) => placeCarried('reference:new', image),
        },
      ]}
      text={isUpscale || layoutPreset.hidden.includes('prompt') ? undefined : {
        positive: { value: form.prompt, onChange: (value) => patch({ prompt: value as string }) },
        inlineCharacters: true,
      }}
    />
  )

  const keyModal = (
    <>
      <ImageApiKeyModal provider={provider} configured={configured} open={keyModalOpen} onClose={() => setKeyModalOpen(false)} onChanged={refreshKeyState} />
      {chatPresetModal}
      {isMaskEditorOpen && form.geminiBaseImage ? (
        <Suspense fallback={null}>
          <ImageEditor
            open={isMaskEditorOpen}
            sourceUrl={form.geminiBaseImage.dataUrl}
            sourceFileName={form.geminiBaseImage.fileName}
            maskUrl={form.geminiMaskImage?.dataUrl}
            enableMaskEditing
            enableAiErase={canEditImages}
            onClose={() => setIsMaskEditorOpen(false)}
            onSave={handleSaveMaskEditor}
          />
        </Suspense>
      ) : null}
    </>
  )

  if (blockLayout) {
    return (
      <>
        <div className="flex min-h-0 flex-1 flex-col">
          {statusPortalTarget ? createPortal(toolbarStatus, statusPortalTarget) : null}
          <GenerationBlockLayout surface="image-api" leading={carryStrip} blocks={{ ...editorBlocks, action: actionBar('inline'), result: blockLayout.result }} />
        </div>
        {keyModal}
      </>
    )
  }

  const stackedEditorBlocks = stackedLayoutBlocks(layoutPreset)
    .map((block) => <Fragment key={block}>{block in editorBlocks ? editorBlocks[block as ImageApiEditorBlock] : <StackedPluginBlocks surface="image-api" block={block} />}</Fragment>)
  const useStickyActionBar = Boolean(compactActionBarContentTargetId) && !splitPaneScroll

  return (
    <>
      <div className={cn(splitPaneScroll ? 'flex min-h-0 flex-1 flex-col gap-6' : 'space-y-6')}>
        {statusPortalTargetId ? (statusPortalTarget ? createPortal(toolbarStatus, statusPortalTarget) : null) : <div className="shrink-0">{toolbarStatus}</div>}
        <div className={cn('space-y-6', splitPaneScroll && 'ring-room-scroll min-h-0 flex-1 overflow-y-auto pr-2 pb-1')}>
          {carryStrip}
          {stackedEditorBlocks}
          {!splitPaneScroll && !useStickyActionBar ? actionBar('inline') : null}
          {useStickyActionBar && compactActionBarPortalTarget ? createPortal(actionBar('sticky'), compactActionBarPortalTarget) : null}
        </div>
        {splitPaneScroll ? <GenerateActionDock>{actionBar('inline')}</GenerateActionDock> : null}
      </div>
      {keyModal}
    </>
  )
}

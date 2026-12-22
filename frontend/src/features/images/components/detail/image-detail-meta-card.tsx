import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useMemo, useState, type ReactNode } from 'react'
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, RefreshCw, Search, Settings2, SlidersHorizontal, Tags, WandSparkles } from 'lucide-react'
import { ExtractedPromptSections } from '@/components/common/extracted-prompt-sections'
import { MediaCard } from '@/components/common/media-card'
import { SegmentedControl } from '@/components/common/segmented-control'
import {
  ArtistPromptSection,
  CharacterPromptSection,
  GeneralPromptSection,
  RatingPromptSection,
} from '@/components/common/prompt-result-sections'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { CollapsibleRow } from '@/components/ui/collapsible-row'
import { IconButton } from '@/components/ui/icon-button'
import { Chip } from '@/components/ui/chip'
import { Spinner } from '@/components/ui/loading-state'
import { SettingRow } from '@/components/ui/setting-row'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { Text } from '@/components/ui/text'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useOptionalHomeSearch, type TextSearchScope } from '@/features/home/home-search-context'
import { canSendToGeneration, useSendToGeneration } from '@/features/image-generation/use-generation-carry'
import { useImageViewModal } from '@/features/images/components/detail/image-view-modal-context'
import { resolveImageFeedSafety } from '@/features/images/components/image-list/image-rating-safety'
import { useI18n } from '@/i18n'
import { resolvePromptGroups } from '@/lib/api-prompts'
import { ApiRequestError } from '@/lib/api-request'
import { getRatingTiers } from '@/lib/api-search'
import { libraryThumbnailUrl } from '@/lib/api-sprite'
import { getImageViewerSettings } from '@/lib/api-settings'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { updateKaloscopeSettings } from '@/lib/api-settings-kaloscope'
import { buildArtistPromptTagUrl } from '@/lib/artist-prompt-links'
import { copyTextToClipboard } from '@/lib/clipboard'
import { buildDanbooruTagUrl } from '@/lib/danbooru-tag-links'
import { useNow } from '@/lib/use-now'
import { buildGroupedPromptSections, formatGroupedPromptText, getImageExtractedPromptCards, getImageExtractedPromptSummary, getImageLayoutPrompt, getImagePromptTermItems, type ExtractedPromptActionScope, type LayoutPromptView, type PromptGroupingDisplayOptions } from '@/lib/image-extracted-prompts'
import type { ImageRecord } from '@/types/image'
import { useActivePromptRegion, useSetActivePromptRegion } from './prompt-region-highlight-context'
import { PromptRegionMap } from './prompt-region-map'
import { ArtistPromptLinkSettingsModal } from './artist-prompt-link-settings-modal'
import { DetailSettingsFlyout } from './detail-settings-flyout'
import { formatImageAiTool, formatImageFileFormat, getDownloadName, getImageArtistPromptSection, getImageAutoPromptContent, getImageAutoPromptCopyText, getImageGenerationParamItems, parseImageTimestamp } from './image-detail-utils'
import { formatFileSize } from '@/lib/format-size'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { mediaTaggingKey, useMediaTagging } from './use-media-tagging'

interface ImageDetailMetaCardProps {
  image: ImageRecord
  /** False while `image` is only what the list knew: whether it has tags is not known yet. */
  detailLoaded: boolean
  /** The gallery detail stopped answering: a run that this tab did not finish has rated the picture into a hidden tier. */
  nowHidden: boolean
  /** Closes the viewer the card is in, once a button here has opened another page. */
  onLeave?: () => void
}

type PromptDisplayMode = 'plain' | 'grouped'

const PROMPT_DISPLAY_MODE_STORAGE_KEY = 'conai:image-detail:prompt-display-mode'
const PROMPT_GROUPING_OPTIONS_STORAGE_KEY = 'conai:image-detail:prompt-grouping-options'
const DEFAULT_PROMPT_GROUPING_OPTIONS: PromptGroupingDisplayOptions = {
  classificationDepth: 1,
  treatDanbooruAsRoot: false,
}
const PROMPT_GROUPING_DEPTH_MIN = 1
const PROMPT_GROUPING_DEPTH_MAX = 6

function loadPromptDisplayMode(): PromptDisplayMode {
  if (typeof window === 'undefined') {
    return 'plain'
  }

  return window.localStorage.getItem(PROMPT_DISPLAY_MODE_STORAGE_KEY) === 'grouped' ? 'grouped' : 'plain'
}

function persistPromptDisplayMode(mode: PromptDisplayMode) {
  if (typeof window === 'undefined') {
    return
  }

  window.localStorage.setItem(PROMPT_DISPLAY_MODE_STORAGE_KEY, mode)
}

function clampPromptGroupingDepth(value: number) {
  if (!Number.isFinite(value)) {
    return DEFAULT_PROMPT_GROUPING_OPTIONS.classificationDepth
  }

  return Math.max(PROMPT_GROUPING_DEPTH_MIN, Math.min(PROMPT_GROUPING_DEPTH_MAX, Math.trunc(value)))
}

function normalizePromptGroupingOptions(value: Partial<PromptGroupingDisplayOptions> | null | undefined): PromptGroupingDisplayOptions {
  return {
    classificationDepth: clampPromptGroupingDepth(Number(value?.classificationDepth ?? DEFAULT_PROMPT_GROUPING_OPTIONS.classificationDepth)),
    treatDanbooruAsRoot: value?.treatDanbooruAsRoot ?? DEFAULT_PROMPT_GROUPING_OPTIONS.treatDanbooruAsRoot,
  }
}

function loadPromptGroupingOptions(): PromptGroupingDisplayOptions {
  if (typeof window === 'undefined') {
    return DEFAULT_PROMPT_GROUPING_OPTIONS
  }

  try {
    return normalizePromptGroupingOptions(JSON.parse(window.localStorage.getItem(PROMPT_GROUPING_OPTIONS_STORAGE_KEY) || 'null') as Partial<PromptGroupingDisplayOptions> | null)
  } catch {
    return DEFAULT_PROMPT_GROUPING_OPTIONS
  }
}

function persistPromptGroupingOptions(options: PromptGroupingDisplayOptions) {
  if (typeof window === 'undefined') {
    return
  }

  window.localStorage.setItem(PROMPT_GROUPING_OPTIONS_STORAGE_KEY, JSON.stringify(options))
}

interface PromptGroupingOptionsFlyoutProps {
  isOpen: boolean
  options: PromptGroupingDisplayOptions
  onToggle: () => void
  onChange: (patch: Partial<PromptGroupingDisplayOptions>) => void
}

function PromptGroupingOptionsFlyout({ isOpen, options, onToggle, onChange }: PromptGroupingOptionsFlyoutProps) {
  const { t } = useI18n()

  return (
    <DetailSettingsFlyout
      isOpen={isOpen}
      onToggle={onToggle}
      triggerLabel={isOpen ? t({ ko: '프롬프트 그룹 표시 옵션 닫기', en: 'Close prompt grouping options' }) : t({ ko: '프롬프트 그룹 표시 옵션 열기', en: 'Open prompt grouping options' })}
      triggerTitle={t({ ko: '프롬프트 그룹 표시 옵션', en: 'Prompt grouping display options' })}
      panelWidthClassName="w-[min(22rem,calc(100vw-2rem))]"
      icon={<SlidersHorizontal className="h-4 w-4" />}
    >
      <div>
        <SettingRow label={t({ ko: '분류 깊이', en: 'Classification depth' })} htmlFor="prompt-grouping-depth-input" className="min-h-11">
          <NumberStepperInput
            id="prompt-grouping-depth-input"

            min={PROMPT_GROUPING_DEPTH_MIN}
            max={PROMPT_GROUPING_DEPTH_MAX}
            step={1}
            value={options.classificationDepth}
            onValueCommit={(nextValue) => onChange({ classificationDepth: clampPromptGroupingDepth(Number(nextValue)) })}
            controlSize="compact"
            mono
            className="w-16 text-center"
          />
        </SettingRow>

        <SettingRow label={t({ ko: 'Danbooru를 루트 그룹으로 취급', en: 'Treat Danbooru as the root group' })} htmlFor="prompt-grouping-danbooru-root" className="min-h-11">
          <Switch
            id="prompt-grouping-danbooru-root"
            checked={options.treatDanbooruAsRoot}
            onCheckedChange={(checked) => onChange({ treatDanbooruAsRoot: checked })}
          />
        </SettingRow>
      </div>
    </DetailSettingsFlyout>
  )
}

function getTextSearchScopeForExtractedPrompt(scope: ExtractedPromptActionScope): TextSearchScope {
  if (scope === 'negative') {
    return 'negative'
  }

  if (scope === 'lora') {
    return 'lora'
  }

  return 'positive'
}

function getImageModelSearchValue(image: ImageRecord) {
  const modelName = image.ai_metadata?.model_name
  return typeof modelName === 'string' ? modelName.trim() : ''
}

/** Titled block of the metadata column: a small heading row (optional actions) over flat content. */
function MetaSection({ title, actions, children }: { title: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">{title}</h3>
        {actions ? <div className="ml-auto flex shrink-0 items-center gap-1">{actions}</div> : null}
      </div>
      {children}
    </section>
  )
}

/** What a tag run is doing now, with the seconds since it started. */
function TaggingProgress({ phase, startedAt }: { phase: 'queued' | 'downloading' | 'loading' | 'tagging'; startedAt: string }) {
  const { t } = useI18n()
  const now = useNow(1000, true)
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000))
  const label = phase === 'queued'
    ? t({ ko: '대기 중', en: 'Waiting' })
    : phase === 'downloading'
      ? t({ ko: '모델 받는 중 · {seconds}초', en: 'Downloading the model · {seconds}s' }, { seconds })
      : phase === 'loading'
        ? t({ ko: '모델 여는 중 · {seconds}초', en: 'Opening the model · {seconds}s' }, { seconds })
        : t({ ko: '추출 중 · {seconds}초', en: 'Extracting · {seconds}s' }, { seconds })

  return (
    <>
      <Text as="span" variant="caption" className="tabular-nums">{label}</Text>
      <Spinner size="sm" />
    </>
  )
}

/** The tagger's result with its extract button and run status. Keyed by the item, so a run never shows on the next one. */
function AutoPromptSection({ image, detailLoaded, nowHidden, onAddSearchFilter, onUseTags }: Omit<ImageDetailMetaCardProps, 'onLeave'> & { onAddSearchFilter?: (tag: string) => void; onUseTags?: () => void }) {
  const { showSnackbar } = useSnackbar()
  const { t } = useI18n()
  const { canTag, start } = useMediaTagging(image)
  const run = useMutationState({
    filters: { mutationKey: mediaTaggingKey(image.stored_file_id ?? image.composite_hash ?? ''), exact: true },
    select: (mutation) => mutation.state,
  }).at(-1)
  const autoPromptContent = getImageAutoPromptContent(image)
  const autoPromptCopyText = getImageAutoPromptCopyText(image)
  const running = image.tagging?.status === 'running' && !nowHidden
    ? image.tagging
    : run?.status === 'pending' ? { phase: 'queued' as const, startedAt: new Date(run.submittedAt).toISOString() } : null
  const ratedHere = !running && run?.status === 'success' && !image.stored_file_id
  const tiersQuery = useQuery({ queryKey: ['rating-tiers'], queryFn: getRatingTiers, enabled: ratedHere, staleTime: 60_000 })
  const isHiddenFromGallery = (nowHidden && !running) || (ratedHere && tiersQuery.data !== undefined && resolveImageFeedSafety(image, tiersQuery.data).visibility === 'hide')

  let failure: string | null = null
  if (!running && image.tagging?.status === 'failed') {
    failure = image.tagging.error
  } else if (!running && run?.status === 'error') {
    // A failed run (500) stands in `image.tagging` until a later one succeeds. Without an answer of the server itself
    // (a dropped line, a proxy's 502 or 524) the run may have finished: then the tags are here.
    if (run.error instanceof ApiRequestError && (run.error.status < 500 || (run.error.status === 500 && !autoPromptContent))) failure = run.error.message
    else if (!autoPromptContent && !nowHidden) failure = t({ ko: '연결이 끊겼어. 다시 추출해줘.', en: 'The connection was lost. Extract again.' })
  }

  if (!autoPromptContent && !running && !(canTag && detailLoaded)) {
    return null
  }

  const handleCopyAutoPrompt = async () => {
    if (!autoPromptCopyText) {
      return
    }

    try {
      await copyTextToClipboard(autoPromptCopyText)
      showSnackbar({ message: t('images.components.detail.image.detail.meta.card.auto.prompt.copied'), tone: 'info' })
    } catch {
      showSnackbar({ message: t('images.components.detail.image.detail.meta.card.auto.prompt.copy.failed'), tone: 'error' })
    }
  }

  const actions = running ? <TaggingProgress phase={running.phase} startedAt={running.startedAt} /> : (
    <>
      {onUseTags && autoPromptCopyText ? (
        <IconButton size="icon-sm" variant="ghost" onClick={onUseTags} label={t({ ko: '태그를 생성에 넣기', en: 'Use the tags in generation' })}>
          <WandSparkles />
        </IconButton>
      ) : null}
      {!canTag || !detailLoaded ? null : autoPromptContent ? (
        <IconButton size="icon-sm" variant="ghost" onClick={start} label={t({ ko: '태그 다시 추출', en: 'Extract tags again' })}>
          <RefreshCw />
        </IconButton>
      ) : (
        <Button size="compact" variant="secondary" onClick={start}>
          <Tags />
          {t({ ko: '태그 추출', en: 'Extract tags' })}
        </Button>
      )}
    </>
  )

  return (
    <div data-auto-prompt>
      <MetaSection title={t({ ko: '오토 프롬프트', en: 'Auto prompt' })} actions={actions}>
        {failure ? <Text variant="caption" tone="destructive" role="alert" className="line-clamp-2 break-words" title={failure}>{failure}</Text> : null}
        {isHiddenFromGallery ? <Text variant="caption" role="status">{t({ ko: '이 등급은 갤러리에서 숨겨져', en: 'This rating is hidden in the gallery' })}</Text> : null}
        {autoPromptContent ? (
          <div className="space-y-3">
            <RatingPromptSection entries={autoPromptContent.ratingEntries} />
            <CharacterPromptSection entries={autoPromptContent.characterEntries} />
            <GeneralPromptSection
              label={t({ ko: '일반 태그', en: 'General tags' })}
              tags={autoPromptContent.generalTags}
              entries={autoPromptContent.generalEntries}
              collapsibleScores
              getTagHref={buildDanbooruTagUrl}
              onAddSearchFilter={onAddSearchFilter}
              tagsHeaderAction={(
                <IconButton
                  size="icon-xs"
                  variant="ghost"
                  onClick={() => void handleCopyAutoPrompt()}
                  disabled={!autoPromptCopyText}
                  label={t('images.components.detail.image.detail.meta.card.auto.prompt.copy')}
                >
                  <Copy className="h-3.5 w-3.5" />
                </IconButton>
              )}
            />
          </div>
        ) : running ? (
          <div className="space-y-2">
            <Skeleton radius="sm" className="h-4 w-full" />
            <Skeleton radius="sm" className="h-4 w-2/3" />
          </div>
        ) : null}
      </MetaSection>
    </div>
  )
}

/**
 * Flat metadata column shared by the image page and the viewer: file name, key-value lines, prompt blocks behind a
 * left accent line, groups as chips and a collapsed "기술 정보". No cards; sections are spacing plus small headings.
 */
export function ImageDetailMetaCard({ image, detailLoaded, nowHidden, onLeave }: ImageDetailMetaCardProps) {
  const canConfigure = useAuthStatusQuery().data?.isAdmin === true
  // Scoped viewers (a public workflow run) see the card without gallery access: no gallery search or viewer settings.
  const { canViewImages } = useImagePermissions()
  const queryClient = useQueryClient()
  const imageViewModal = useImageViewModal()
  const homeSearch = useOptionalHomeSearch()
  // A 파일함 file is not in the gallery, and outside the app shell there is no gallery to search.
  const canSearchGallery = canViewImages && homeSearch !== null && Boolean(image.composite_hash)
  const sendToGeneration = useSendToGeneration(onLeave)
  const sendText = sendToGeneration && canSendToGeneration(image) ? (text: 'prompt' | 'tags') => sendToGeneration(image, text) : null
  const { showSnackbar } = useSnackbar()
  const { t, formatDateTime } = useI18n()
  const [promptDisplayMode, setPromptDisplayMode] = useState<PromptDisplayMode>(() => loadPromptDisplayMode())
  const [promptGroupingOptions, setPromptGroupingOptions] = useState<PromptGroupingDisplayOptions>(() => loadPromptGroupingOptions())
  const [isPromptGroupingOptionsOpen, setIsPromptGroupingOptionsOpen] = useState(false)
  const [isArtistPromptSettingsOpen, setIsArtistPromptSettingsOpen] = useState(false)
  const [layoutView, setLayoutView] = useState<LayoutPromptView>('chips')
  const activePromptRegion = useActivePromptRegion()
  const setActivePromptRegion = useSetActivePromptRegion()
  const layoutPrompt = useMemo(() => getImageLayoutPrompt(image), [image])
  const extractedPromptCards = useMemo(() => getImageExtractedPromptCards(image, t, { layoutView }), [image, layoutView, t])

  const handlePromptDisplayModeChange = (nextMode: PromptDisplayMode) => {
    setPromptDisplayMode(nextMode)
    persistPromptDisplayMode(nextMode)
  }

  const handlePromptGroupingOptionsChange = (patch: Partial<PromptGroupingDisplayOptions>) => {
    setPromptGroupingOptions((current) => {
      const nextOptions = normalizePromptGroupingOptions({ ...current, ...patch })
      persistPromptGroupingOptions(nextOptions)
      return nextOptions
    })
  }
  const positivePromptTermItems = useMemo(() => getImagePromptTermItems(image, 'positive'), [image])
  const negativePromptTermItems = useMemo(() => getImagePromptTermItems(image, 'negative'), [image])
  const positivePromptTerms = useMemo(() => positivePromptTermItems.map((term) => term.searchValue), [positivePromptTermItems])
  const negativePromptTerms = useMemo(() => negativePromptTermItems.map((term) => term.searchValue), [negativePromptTermItems])
  const artistPromptSection = getImageArtistPromptSection(image)
  const generationParamItems = getImageGenerationParamItems(image, t)
  const fileName = image.original_file_path ? getDownloadName(image.original_file_path) : null
  const firstSeenDate = parseImageTimestamp(image.first_seen_date)
  const firstSeenLabel = firstSeenDate ? formatDateTime(firstSeenDate) : null
  const folderLabel = image.detail_scope_key === 'file-store' && detailLoaded
    ? image.original_file_path?.split('/').slice(0, -1).filter(Boolean).join(' › ') || t({ ko: '공용 파일', en: 'Shared files' })
    : null
  const technicalItems = [
    image.original_file_path ? { id: 'path', label: t({ ko: '파일 경로', en: 'File path' }), value: image.original_file_path } : null,
    image.composite_hash ? { id: 'hash', label: t({ ko: '복합 해시', en: 'Composite hash' }), value: image.composite_hash } : null,
  ].filter((item): item is { id: string; label: string; value: string } => item !== null)
  const modelSearchValue = getImageModelSearchValue(image)
  const groups = image.groups ?? []
  const referenceHashes = image.reference_hashes ?? []
  const groundingQueries = image.grounding?.queries ?? []
  const groundingSources = (image.grounding?.sources ?? []).filter((source) => /^https?:\/\//i.test(source.url))
  const canTogglePromptGrouping = positivePromptTermItems.length > 0 || negativePromptTermItems.length > 0
  const { positivePrompt, negativePrompt } = getImageExtractedPromptSummary(image)
  const canSendPrompt = sendText !== null && Boolean(positivePrompt || negativePrompt)

  const settingsQuery = useQuery({
    queryKey: ['image-viewer-settings'],
    queryFn: getImageViewerSettings,
    enabled: canViewImages,
    staleTime: 60_000,
  })

  const artistPromptLinkMutation = useMutation({
    mutationFn: (patch: Parameters<typeof updateKaloscopeSettings>[0]) => updateKaloscopeSettings(patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['image-viewer-settings'] })
      showSnackbar({ message: t('images.components.detail.image.detail.meta.card.artist.prompt.link.settings.saved'), tone: 'info' })
      setIsArtistPromptSettingsOpen(false)
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('images.components.detail.image.detail.meta.card.artist.prompt.link.settings.save.failed'), tone: 'error' })
    },
  })

  const artistLinkUrlTemplate = settingsQuery.data?.kaloscope.artistLinkUrlTemplate

  const positivePromptGroupQuery = useQuery({
    queryKey: ['prompt-group-resolve', 'positive', positivePromptTerms],
    queryFn: () => resolvePromptGroups(positivePromptTerms, 'positive'),
    enabled: promptDisplayMode === 'grouped' && positivePromptTerms.length > 0,
    staleTime: 60_000,
  })

  const negativePromptGroupQuery = useQuery({
    queryKey: ['prompt-group-resolve', 'negative', negativePromptTerms],
    queryFn: () => resolvePromptGroups(negativePromptTerms, 'negative'),
    enabled: promptDisplayMode === 'grouped' && negativePromptTerms.length > 0,
    staleTime: 60_000,
  })

  const displayedPromptCards = useMemo(() => {
    if (promptDisplayMode !== 'grouped') {
      return extractedPromptCards
    }

    return extractedPromptCards.map((item) => {
      if (item.id === 'positive-prompt' && positivePromptTermItems.length > 0) {
        if (positivePromptGroupQuery.isPending) {
          return { ...item, text: t('images.components.detail.image.detail.meta.card.organizing.groups') }
        }

        if (positivePromptGroupQuery.data) {
          const groupedSections = buildGroupedPromptSections(positivePromptTermItems, positivePromptGroupQuery.data, promptGroupingOptions, t)
          const groupedText = formatGroupedPromptText(groupedSections)
          return { ...item, text: groupedText || item.text, groupedSections }
        }
      }

      if (item.id === 'negative-prompt' && negativePromptTermItems.length > 0) {
        if (negativePromptGroupQuery.isPending) {
          return { ...item, text: t('images.components.detail.image.detail.meta.card.organizing.groups') }
        }

        if (negativePromptGroupQuery.data) {
          const groupedSections = buildGroupedPromptSections(negativePromptTermItems, negativePromptGroupQuery.data, promptGroupingOptions, t)
          const groupedText = formatGroupedPromptText(groupedSections)
          return { ...item, text: groupedText || item.text, groupedSections }
        }
      }

      return item
    })
  }, [
    extractedPromptCards,
    negativePromptGroupQuery.data,
    negativePromptGroupQuery.isPending,
    negativePromptTermItems,
    positivePromptGroupQuery.data,
    positivePromptGroupQuery.isPending,
    positivePromptTermItems,
    promptDisplayMode,
    promptGroupingOptions,
    t,
  ])

  const handleCopyTechnicalValue = async (value: string) => {
    try {
      await copyTextToClipboard(value)
      showSnackbar({ message: t({ ko: '복사했어.', en: 'Copied.' }), tone: 'info' })
    } catch {
      showSnackbar({ message: t({ ko: '복사하지 못했어.', en: 'Could not copy.' }), tone: 'error' })
    }
  }

  const handleSaveArtistPromptLinkTemplate = (template: string) => {
    void artistPromptLinkMutation.mutateAsync({ artistLinkUrlTemplate: template })
  }

  const handleAddExtractedPromptSearchFilter = (scope: ExtractedPromptActionScope, tag: string) => {
    imageViewModal?.closeImageView()
    homeSearch?.addScopedTextChip(getTextSearchScopeForExtractedPrompt(scope), tag, { apply: true })
  }

  const handleAddAutoPromptSearchFilter = (tag: string) => {
    imageViewModal?.closeImageView()
    homeSearch?.addScopedTextChip('auto', tag, { apply: true })
  }

  const handleAddModelSearchFilter = (modelName: string) => {
    imageViewModal?.closeImageView()
    homeSearch?.addScopedTextChip('model', modelName, { apply: true })
  }

  const sizeLabel = [image.width && image.height ? `${image.width} × ${image.height}` : null, image.file_size ? formatFileSize(image.file_size) : null, formatImageFileFormat(image.mime_type, image.original_file_path)]
    .filter(Boolean)
    .join(' · ')
  const aiToolLabel = formatImageAiTool(image.ai_metadata?.ai_tool)

  return (
    <div className="space-y-7 text-sm text-muted-foreground">
      <div>
        <div className="flex min-h-8 items-start gap-2">
          <h2 className="min-w-0 flex-1 pt-1 text-sm font-semibold break-all text-foreground">
            {fileName ?? t('images.components.detail.image.detail.meta.card.metadata')}
          </h2>
          {image.is_processing ? <Badge variant="secondary">{t({ ko: '처리 중', en: 'Processing' })}</Badge> : null}
        </div>

        <dl className="mt-3 grid grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5">
          {folderLabel ? (
            <>
              <dt>{t({ ko: '폴더', en: 'Folder' })}</dt>
              <dd className="break-words text-foreground">{folderLabel}</dd>
            </>
          ) : null}
          {firstSeenLabel ? (
            <>
              <dt>{t({ ko: '추가', en: 'Added' })}</dt>
              <dd className="text-foreground">{firstSeenLabel}</dd>
            </>
          ) : null}
          <dt>{t({ ko: '크기', en: 'Size' })}</dt>
          <dd className="text-foreground tabular-nums" title={image.mime_type ?? undefined}>{sizeLabel || '—'}</dd>
          {aiToolLabel ? (
            <>
              <dt>{t({ ko: '생성 도구', en: 'Tool' })}</dt>
              <dd className="break-words text-foreground">{aiToolLabel}</dd>
            </>
          ) : null}
          {modelSearchValue ? (
            <>
              <dt>{t({ ko: '모델', en: 'Model' })}</dt>
              <dd className="flex min-w-0 items-start gap-1 text-foreground">
                <span className="min-w-0 break-words">{modelSearchValue}</span>
                {canSearchGallery ? (
                  <IconButton
                    size="icon-xs"
                    variant="ghost"
                    className="-my-0.5 shrink-0"
                    onClick={() => handleAddModelSearchFilter(modelSearchValue)}
                    label={t({ ko: '이 모델로 검색', en: 'Search this model' })}
                  >
                    <Search />
                  </IconButton>
                ) : null}
              </dd>
            </>
          ) : null}
          {generationParamItems.map((item) => (
            <div key={item.id} className="contents">
              <dt>{item.label}</dt>
              <dd className="break-words text-foreground">{item.value}</dd>
            </div>
          ))}
        </dl>
      </div>

      {extractedPromptCards.length > 0 ? (
        <MetaSection
          title={t({ ko: '프롬프트', en: 'Prompt' })}
          actions={canSendPrompt || layoutPrompt || canTogglePromptGrouping ? (
            <>
              {canSendPrompt ? (
                <IconButton size="icon-sm" variant="ghost" onClick={() => sendText?.('prompt')} label={t({ ko: '프롬프트를 생성에 넣기', en: 'Use the prompt in generation' })}>
                  <WandSparkles />
                </IconButton>
              ) : null}
              {layoutPrompt ? (
                <SegmentedControl
                  value={layoutView}
                  items={[
                    { value: 'chips', label: t({ ko: '칩', en: 'Chips' }) },
                    { value: 'raw', label: t({ ko: '전체', en: 'Full' }) },
                  ]}
                  onChange={(nextView) => setLayoutView(nextView as LayoutPromptView)}
                  size="xs"
                />
              ) : null}
              {canTogglePromptGrouping ? (
                <>
                  <SegmentedControl
                    value={promptDisplayMode}
                    items={[
                      { value: 'plain', label: t('images.components.detail.image.detail.meta.card.plain') },
                      { value: 'grouped', label: t('images.components.detail.image.detail.meta.card.group') },
                    ]}
                    onChange={(nextMode) => handlePromptDisplayModeChange(nextMode as PromptDisplayMode)}
                    size="xs"
                  />
                  <PromptGroupingOptionsFlyout
                    isOpen={isPromptGroupingOptionsOpen}
                    options={promptGroupingOptions}
                    onToggle={() => setIsPromptGroupingOptionsOpen((current) => !current)}
                    onChange={handlePromptGroupingOptionsChange}
                  />
                </>
              ) : null}
            </>
          ) : undefined}
        >
          {layoutPrompt && layoutView !== 'raw' ? <PromptRegionMap image={image} layout={layoutPrompt} /> : null}
          <ExtractedPromptSections
            items={displayedPromptCards}
            variant="accent"
            onAddSearchFilter={canSearchGallery ? handleAddExtractedPromptSearchFilter : undefined}
            activeRegionIndex={activePromptRegion}
            onRegionHover={setActivePromptRegion}
          />
        </MetaSection>
      ) : null}

      <AutoPromptSection key={String(image.id)} image={image} detailLoaded={detailLoaded} nowHidden={nowHidden} onAddSearchFilter={canSearchGallery ? handleAddAutoPromptSearchFilter : undefined} onUseTags={sendText ? () => sendText('tags') : undefined} />

      {artistPromptSection ? (
        <MetaSection
          title={t({ ko: '작가 프롬프트', en: 'Artist prompt' })}
          actions={canConfigure ? (
            <IconButton
              size="icon-sm"
              variant="ghost"
              onClick={() => setIsArtistPromptSettingsOpen(true)}
              label={t('images.components.detail.image.detail.meta.card.artist.prompt.link.settings')}
            >
              <Settings2 className="h-4 w-4" />
            </IconButton>
          ) : null}
        >
          <ArtistPromptSection
            label={t({ ko: '아티스트', en: 'Artist' })}
            tags={artistPromptSection.tags}
            entries={artistPromptSection.entries}
            collapsibleScores
            getTagHref={(tag) => buildArtistPromptTagUrl(tag, artistLinkUrlTemplate)}
            onAddSearchFilter={canSearchGallery ? handleAddAutoPromptSearchFilter : undefined}
          />
        </MetaSection>
      ) : null}

      {groups.length > 0 ? (
        <MetaSection title={t({ ko: '그룹', en: 'Groups' })}>
          <ul className="flex flex-wrap gap-1.5">
            {groups.map((group) => (
              <li key={group.id}>
                <Chip tone="muted">
                  <span className="size-2 shrink-0 rounded-full bg-primary" style={group.color ? { backgroundColor: group.color } : undefined} aria-hidden />
                  {group.name}
                </Chip>
              </li>
            ))}
          </ul>
        </MetaSection>
      ) : null}

      {image.svg_url ? (
        <MetaSection title={t({ ko: '레이어드 SVG', en: 'Layered SVG' })}>
          <div className="flex items-center justify-between gap-3">
            <Text variant="caption" mono className="min-w-0 truncate">{image.svg_file_name ?? 'layered.svg'}</Text>
            <Button variant="secondary" size="sm" asChild>
              <a href={image.svg_url} download={image.svg_file_name ?? 'layered.svg'}>
                {t({ ko: 'SVG 다운로드', en: 'Download SVG' })}
              </a>
            </Button>
          </div>
        </MetaSection>
      ) : null}

      {groundingQueries.length > 0 || groundingSources.length > 0 ? (
        <MetaSection title={t({ ko: 'Google 검색 출처', en: 'Google Search grounding' })}>
          <div className="space-y-2">
            {groundingQueries.length > 0 ? (
              <ul className="flex flex-wrap gap-1.5">
                {groundingQueries.map((query) => (
                  <li key={query}>
                    <Chip tone="muted">{query}</Chip>
                  </li>
                ))}
              </ul>
            ) : null}
            {groundingSources.length > 0 ? (
              <ul className="space-y-1 text-xs">
                {groundingSources.map((source) => (
                  <li key={source.url} className="truncate">
                    <a
                      href={source.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary hover:underline"
                    >
                      {source.title || source.url}
                    </a>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </MetaSection>
      ) : null}

      {canViewImages && referenceHashes.length > 0 ? (
        <MetaSection title={t({ ko: '참조 이미지', en: 'Reference images' })}>
          <ul className="flex flex-wrap gap-2">
            {referenceHashes.map((hash, index) => (
              <li key={hash}>
                <MediaCard
                  type="button"
                  aria-label={t({ ko: '참조 이미지 {index} 열기', en: 'Open reference image {index}' }, { index: index + 1 })}
                  onClick={() => imageViewModal?.openImageView({ compositeHash: hash, compositeHashes: referenceHashes })}
                  mediaClassName="size-16"
                  media={<img src={libraryThumbnailUrl(hash)} alt="" loading="lazy" draggable={false} className="size-full object-cover" />}
                />
              </li>
            ))}
          </ul>
        </MetaSection>
      ) : null}

      {technicalItems.length > 0 ? (
        <CollapsibleRow title={t({ ko: '기술 정보', en: 'Technical details' })}>
          <dl>
            {technicalItems.map((item) => (
              <div key={item.id} className="border-b border-line py-2 last:border-b-0">
                <div className="flex items-center justify-between gap-3">
                  <dt>{item.label}</dt>
                  <IconButton
                    size="icon-xs"
                    variant="ghost"
                    onClick={() => void handleCopyTechnicalValue(item.value)}
                    label={t({ ko: '{label} 복사', en: 'Copy {label}' }, { label: item.label })}
                  >
                    <Copy />
                  </IconButton>
                </div>
                <dd className="mt-0.5 font-mono text-xs break-all text-foreground/88">{item.value}</dd>
              </div>
            ))}
          </dl>
        </CollapsibleRow>
      ) : null}

      <ArtistPromptLinkSettingsModal
        open={isArtistPromptSettingsOpen}
        initialTemplate={artistLinkUrlTemplate ?? ''}
        isSaving={artistPromptLinkMutation.isPending}
        onClose={() => setIsArtistPromptSettingsOpen(false)}
        onSave={handleSaveArtistPromptLinkTemplate}
      />
    </div>
  )
}

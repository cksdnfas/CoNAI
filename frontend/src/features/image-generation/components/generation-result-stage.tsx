import { useEffect, type KeyboardEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AudioLines, ChevronLeft, ChevronRight, History, ImageIcon, Info, Maximize2 } from 'lucide-react'
import { useHorizontalDragScroll } from '@/components/common/use-horizontal-drag-scroll'
import { MediaCard } from '@/components/common/media-card'
import { ActionMenuButton } from '@/components/ui/action-menu'
import { Badge } from '@/components/ui/badge'
import { EmptyState } from '@/components/ui/empty-state'
import { IconButton } from '@/components/ui/icon-button'
import { LoadingState } from '@/components/ui/loading-state'
import { Progress } from '@/components/ui/progress'
import { Tip } from '@/components/ui/tooltip'
import { DownloadSoundButton, HistoryAudioResult, HistorySoundBar, OpenSoundsInAudioTab, useCanOpenAudioTab } from '@/features/audio/history-audio-result'
import { useAudioTakeActions } from '@/features/audio/use-audio-take-actions'
import { ImageDeleteAction } from '@/features/images/components/detail/image-delete-action'
import { ImageGroupAssignAction } from '@/features/images/components/detail/image-group-assign-action'
import { useImageViewModal } from '@/features/images/components/detail/image-view-modal-context'
import { ImageDownloadTriggerButton } from '@/features/images/components/image-download-trigger-button'
import { getImageListMediaKind } from '@/features/images/components/image-list/image-list-utils'
import { formatImageAiTool, formatImageFileFormat } from '@/features/images/components/detail/image-detail-utils'
import { useI18n } from '@/i18n'
import { getImage, getImageDetailQueryKey } from '@/lib/api-images'
import type { GenerationQueueJobRecord } from '@/lib/api-image-generation-types'
import { cn } from '@/lib/utils'
import { useNow } from '@/lib/use-now'
import type { ImageRecord, ImageRecordAudio } from '@/types/image'
import { canLoadHistorySettings } from './generation-history-panel-helpers'
import { GenerationHistoryReuseActions } from './generation-history-reuse-actions'
import {
  getGenerationQueueLaneLabel,
  getGenerationQueueProgressPercent,
  getGenerationQueueProgressStageLabel,
  getGenerationQueueRemainingLabel,
  getGenerationQueueStatusLabel,
  getGenerationQueueWaitLabel,
} from './generation-queue-ui'

/** Work in progress shown on the stage. */
export type GenerationStageProgress = {
  title: string | null
  detail: string | null
  /** Null: no known percentage yet. */
  percent: number | null
  /** Runs in progress or waiting, this one included. */
  count: number
}

type GenerationResultStageProps = {
  items: ImageRecord[]
  selected: ImageRecord | null
  onSelect: (id: string) => void
  isLoading: boolean
  activeJob: GenerationQueueJobRecord | null
  activeJobCount: number
  /** Progress of work that is not a provider queue job (a module-graph run); takes the job's place. */
  runProgress?: GenerationStageProgress | null
  /** Shortens the stage on narrow layouts. */
  compact?: boolean
  allowReuse?: boolean
  shouldBlur?: (image: ImageRecord) => boolean
  onDeleted?: () => void
  onShowHistory?: () => void
  /** Where the recent-results filmstrip sits (layout preset); `hidden` drops it. */
  stripPlacement?: 'top' | 'bottom' | 'hidden'
  /** Start of the toolbar row (the result/history toggle); the result's actions sit on the same row's right end. */
  toolbarStart?: ReactNode
}

/** Progress for the requester's running or queued job on this provider. */
function StageJobProgress({ job, jobCount, inline }: { job: GenerationQueueJobRecord; jobCount: number; inline?: boolean }) {
  const { t, formatNumber } = useI18n()
  const isRunning = job.status === 'running'
  const nowMs = useNow(1000, isRunning)
  const percent = getGenerationQueueProgressPercent(job, nowMs)
  const title = isRunning
    ? getGenerationQueueProgressStageLabel(job, t, formatNumber)
    : getGenerationQueueStatusLabel(job, t)
  const detail = isRunning
    ? getGenerationQueueRemainingLabel(job, t, formatNumber, nowMs)
    : getGenerationQueueWaitLabel(job, t, formatNumber) ?? getGenerationQueueLaneLabel(job, t, formatNumber)

  return <StageProgress progress={{ title, detail, percent: isRunning ? percent : null, count: jobCount }} inline={inline} />
}

/**
 * `inline` is a bare gauge under the media (the stage/ETA text moves to its tooltip) so it never covers video controls;
 * the floating card is only used on an empty stage.
 */
function StageProgress({ progress: { title, detail, percent, count }, inline = false }: { progress: GenerationStageProgress; inline?: boolean }) {
  const { formatNumber } = useI18n()

  if (inline) {
    const label = [title, count > 1 ? `+${formatNumber(count - 1)}` : null, detail].filter(Boolean).join(' · ')
    return (
      <Tip content={label || null}>
        <Progress size="sm" value={percent} aria-label={label || undefined} />
      </Tip>
    )
  }

  return (
    <div role="status" className="w-full max-w-sm space-y-2 rounded-md bg-surface-container/90 p-3 shadow-elevation-2 backdrop-blur-md">
      <div className="flex items-center justify-between gap-3 text-xs">
        <span className="min-w-0 truncate font-medium text-foreground">
          {title}
          {count > 1 ? <span className="ml-1.5 text-muted-foreground">+{formatNumber(count - 1)}</span> : null}
        </span>
        {detail ? <span className="shrink-0 tabular-nums text-muted-foreground">{detail}</span> : null}
      </div>
      <Progress size="sm" value={percent} aria-label={title ?? undefined} />
    </div>
  )
}

/** The audio workspace's ⋯ entries for the sound the download beside it takes. */
function StageSoundMore({ sound }: { sound: ImageRecordAudio }) {
  const { t } = useI18n()
  const canOpen = useCanOpenAudioTab()
  const takeActions = useAudioTakeActions()
  return canOpen ? <ActionMenuButton variant="secondary" entries={takeActions(sound)} label={t({ ko: '더 보기', en: 'More' })} /> : null
}

/** Info icon whose tooltip lists the selected result's tool, model, size, format and sampling settings, read from its image metadata. */
function StageMetaInfo({ image }: { image: ImageRecord }) {
  const { t, formatNumber } = useI18n()
  const compositeHash = image.composite_hash
  const detailQuery = useQuery({
    queryKey: getImageDetailQueryKey(compositeHash ?? '', image),
    queryFn: ({ signal }) => getImage(compositeHash as string, { signal }, image),
    enabled: Boolean(compositeHash),
    staleTime: 60_000,
  })
  const detail = detailQuery.data
  const params = detail?.ai_metadata?.generation_params
  const width = detail?.width ?? image.width
  const height = detail?.height ?? image.height
  const fileFormat = formatImageFileFormat(detail?.mime_type ?? image.mime_type, detail?.original_file_path ?? image.original_file_path)
  const parts = [
    formatImageAiTool(detail?.ai_metadata?.ai_tool),
    detail?.ai_metadata?.model_name?.trim() || null,
    width && height ? `${t({ ko: '실제 크기', en: 'Measured size' })}: ${formatNumber(width)}×${formatNumber(height)}` : null,
    fileFormat ? `${t({ ko: '형식', en: 'Format' })}: ${fileFormat}` : null,
    params?.steps != null ? `${formatNumber(params.steps)} steps` : null,
    params?.sampler || null,
    params?.seed != null ? `seed ${params.seed}` : null,
  ].filter(Boolean)

  if (parts.length === 0) {
    return null
  }

  const summary = parts.join('\n')
  return (
    <Tip content={<span className="whitespace-pre-line tabular-nums">{summary}</span>} side="left">
      <span
        tabIndex={0}
        aria-label={`${t({ ko: '생성 설정', en: 'Generation settings' })}: ${parts.join(', ')}`}
        className="inline-flex size-8 shrink-0 cursor-help items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40"
      >
        <Info className="size-4" />
      </span>
    </Tip>
  )
}

/** Large view of the latest (or picked) generation result with its actions and a filmstrip of recent results. */
export function GenerationResultStage({
  items,
  selected,
  onSelect,
  isLoading,
  activeJob,
  activeJobCount,
  runProgress = null,
  compact = false,
  allowReuse = true,
  shouldBlur,
  onDeleted,
  onShowHistory,
  stripPlacement = 'bottom',
  toolbarStart,
}: GenerationResultStageProps) {
  const { t } = useI18n()
  const imageViewModal = useImageViewModal()
  const {
    scrollRef: stripRef,
    scrollByPage,
    canScrollLeft,
    canScrollRight,
    isDragging,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handlePointerLeave,
    handleItemClick,
  } = useHorizontalDragScroll(items.length)
  const hasProgress = Boolean(runProgress || activeJob)
  const progress = (inline: boolean) => runProgress
    ? <StageProgress progress={runProgress} inline={inline} />
    : activeJob ? <StageJobProgress job={activeJob} jobCount={activeJobCount} inline={inline} /> : null
  const selectedId = selected ? String(selected.id) : null
  const isBlurred = selected ? shouldBlur?.(selected) ?? false : false
  const isVideo = selected ? getImageListMediaKind(selected) === 'video' : false
  // Sounds instead of a picture take the stage; sounds beside a picture play from a row under it.
  const sounds = selected?.audio?.length && !selected.composite_hash ? selected.audio : null
  const extraSounds = selected?.audio?.length && selected.composite_hash ? selected.audio : null

  useEffect(() => {
    if (!selectedId || !stripRef.current) {
      return
    }

    const thumb = stripRef.current.querySelector<HTMLElement>(`[data-stage-id="${CSS.escape(selectedId)}"]`)
    thumb?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selectedId, stripRef])

  const handleStripKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
      return
    }

    const index = items.findIndex((item) => String(item.id) === selectedId)
    const next = items[index + (event.key === 'ArrowRight' ? 1 : -1)]
    if (!next) {
      return
    }

    event.preventDefault()
    onSelect(String(next.id))
    stripRef.current?.querySelector<HTMLElement>(`[data-stage-id="${CSS.escape(String(next.id))}"]`)?.focus()
  }

  const handleOpenDetail = () => {
    if (!selected?.composite_hash || !imageViewModal) {
      return
    }

    const sourceItems = items.filter((item) => Boolean(item.composite_hash))
    imageViewModal.openImageView({
      compositeHash: selected.composite_hash,
      compositeHashes: sourceItems.map((item) => item.composite_hash as string),
      sourceId: 'generation-result-stage',
      sourceItems,
      accessOptions: {
        allowDetailNavigation: false,
        allowEditAction: allowReuse,
        allowGroupAssignAction: allowReuse,
        allowHistoryReuseActions: allowReuse,
      },
    })
  }

  if (isLoading && items.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        {toolbarStart ? <div className="flex shrink-0 items-center gap-2">{toolbarStart}</div> : null}
        <LoadingState variant="inline" label={t('image-generation.components.generation.history.panel.loading.history')} />
      </div>
    )
  }

  const historyId = typeof selected?.generation_history_id === 'number' ? selected.generation_history_id : null
  // A sound-only run has no picture: the image actions (group, viewer, delete) do not apply.
  const actions = selected && sounds ? (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
      {allowReuse && historyId !== null ? <GenerationHistoryReuseActions key={historyId} historyId={historyId} allowLoadSettings={canLoadHistorySettings(selected)} /> : null}
      <DownloadSoundButton sound={sounds[0]} />
      <OpenSoundsInAudioTab sounds={sounds} />
      <StageSoundMore key={sounds[0].id} sound={sounds[0]} />
    </div>
  ) : selected ? (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
      {allowReuse ? (
        <GenerationHistoryReuseActions key={historyId ?? selectedId} historyId={historyId} allowLoadSettings={canLoadHistorySettings(selected)} between={<ImageGroupAssignAction key={`group-${selectedId}`} image={selected} />} />
      ) : null}
      <ImageDownloadTriggerButton image={selected} size="icon-sm" variant="secondary" />
      <IconButton size="icon-sm" variant="secondary" onClick={handleOpenDetail} label={t({ ko: '크게 보기', en: 'Open viewer' })}>
        <Maximize2 />
      </IconButton>
      {allowReuse ? <ImageDeleteAction key={`delete-${selectedId}`} image={selected} onDeleted={() => onDeleted?.()} /> : null}
      <StageMetaInfo key={`meta-${selectedId}`} image={selected} />
    </div>
  ) : null

  const strip = items.length > 0 ? (
      <div className="flex shrink-0 items-center gap-2">
        <div className="relative min-w-0 flex-1">
        <div
          ref={stripRef}
          role="listbox"
          aria-label={t({ ko: '최근 결과', en: 'Recent results' })}
          aria-orientation="horizontal"
          onKeyDown={handleStripKeyDown}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onPointerLeave={handlePointerLeave}
          onClickCapture={handleItemClick}
          style={{ touchAction: 'pan-y pinch-zoom' }}
          // Scrollbar hidden (it ran into the active thumb's ring); edge chevrons + drag replace it.
          className={cn('scroll-x theme-nav-scroll flex gap-2 p-1.5', isDragging && 'cursor-grabbing select-none')}
        >
          {items.map((item) => {
            const id = String(item.id)
            const isActive = id === selectedId
            return (
              <MediaCard
                key={id}
                type="button"
                role="option"
                aria-selected={isActive}
                tabIndex={isActive || (selectedId === null && item === items[0]) ? 0 : -1}
                data-stage-id={id}
                onClick={() => onSelect(id)}
                draggable={false}
                selected={isActive}
                className={cn('relative w-auto shrink-0', isDragging && 'pointer-events-none')}
                mediaClassName="h-16 sm:h-20"
                media={
                  <>
                {item.audio?.length && !item.composite_hash ? (
                  <span className="flex aspect-square h-full items-center justify-center bg-surface-low text-muted-foreground">
                    <AudioLines className="size-6" />
                  </span>
                ) : (
                  <img
                    src={item.thumbnail_url ?? undefined}
                    alt=""
                    loading="lazy"
                    draggable={false}
                    className={cn('h-full w-auto max-w-none object-contain', shouldBlur?.(item) && 'blur-md')}
                    style={item.width && item.height ? { aspectRatio: `${item.width} / ${item.height}` } : undefined}
                  />
                )}
                {item.audio?.length && item.composite_hash ? (
                  <Badge variant="overlay" size="xs" className="absolute right-1 bottom-1">
                    <AudioLines />
                  </Badge>
                ) : null}
                  </>
                }
              />
            )
          })}
        </div>
        {canScrollLeft ? (
          <div className="pointer-events-none absolute inset-y-0 left-0 z-10 flex items-center bg-gradient-to-r from-background via-background/90 to-transparent pr-3 pl-0.5">
            <IconButton size="icon-xs" variant="ghost" tabIndex={-1} tooltip={false} label={t({ ko: '이전 페이지', en: 'Previous page' })} onClick={() => scrollByPage(-1)} className="pointer-events-auto">
              <ChevronLeft />
            </IconButton>
          </div>
        ) : null}
        {canScrollRight ? (
          <div className="pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center bg-gradient-to-l from-background via-background/90 to-transparent pl-3 pr-0.5">
            <IconButton size="icon-xs" variant="ghost" tabIndex={-1} tooltip={false} label={t({ ko: '다음 페이지', en: 'Next page' })} onClick={() => scrollByPage(1)} className="pointer-events-auto">
              <ChevronRight />
            </IconButton>
          </div>
        ) : null}
        </div>
        {onShowHistory ? (
          <IconButton size="icon-sm" variant="ghost" onClick={onShowHistory} label={t({ ko: '전체 기록', en: 'All history' })}>
            <History />
          </IconButton>
        ) : null}
      </div>
    ) : null

  return (
    <div className={cn('flex min-h-0 flex-col gap-3', !compact && 'flex-1')}>
      {toolbarStart || actions ? (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">{toolbarStart}</div>
          {actions}
        </div>
      ) : null}
      {stripPlacement === 'top' ? strip : null}
      <div className={cn('flex min-h-0 gap-3', compact ? 'flex-col' : 'flex-1')}>
        <div
          className={cn(
            // No frame: the image (on its checkerboard) is the object on the page background.
            'relative flex min-w-0 items-center justify-center overflow-hidden',
            compact ? 'min-h-48' : 'min-h-[16rem] flex-1',
          )}
        >
          {selected ? (
            sounds ? (
              <HistoryAudioResult key={selectedId} sounds={sounds} size="stage" />
            ) : isVideo ? (
              <video
                key={selectedId}
                src={selected.image_url ?? undefined}
                poster={selected.thumbnail_url ?? undefined}
                controls
                className={cn('max-w-full object-contain', compact ? 'max-h-[62vh]' : 'max-h-full', isBlurred && 'blur-(--theme-sensitive-blur) saturate-55')}
              />
            ) : (
              <img
                key={selectedId}
                src={selected.image_url ?? selected.thumbnail_url ?? undefined}
                alt=""
                className={cn('bg-checker max-w-full object-contain', compact ? 'max-h-[62vh]' : 'max-h-full', isBlurred && 'blur-(--theme-sensitive-blur) saturate-55')}
              />
            )
          ) : hasProgress ? null : (
            <EmptyState
              className="h-full"
              icon={ImageIcon}
              title={t('image-generation.components.generation.history.panel.no.generation.results.to.display.yet')}
            />
          )}

          {hasProgress && !selected ? (
            <div className="pointer-events-none absolute inset-3 flex items-center justify-center">
              {progress(false)}
            </div>
          ) : null}
        </div>
      </div>

      {/* Fixed-height slot: the gauge coming and going must not resize the media above it. */}
      {selected ? (
        <div className="flex h-1 shrink-0 items-center">
          {progress(true)}
        </div>
      ) : null}
      {extraSounds ? (
        <div className="flex shrink-0 items-center gap-2">
          <div className="min-w-0 flex-1"><HistorySoundBar key={selectedId} sounds={extraSounds} /></div>
          <OpenSoundsInAudioTab sounds={extraSounds} />
        </div>
      ) : null}

      {stripPlacement === 'bottom' ? strip : null}
    </div>
  )
}

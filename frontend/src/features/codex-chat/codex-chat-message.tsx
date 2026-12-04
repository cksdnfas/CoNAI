import { useRuntimeEventStream } from '@/features/runtime-events/use-runtime-event-stream'
import { chatGenerationPollInterval } from '@/features/runtime-events/chat-generation-query-updates'
import type { RuntimeStreamStatus } from '@/features/runtime-events/runtime-event-fallback'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { createContext, memo, useCallback, useContext, useEffect, useId, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { AlertTriangle, Ban, BookOpen, Check, ChevronDown, ChevronLeft, ChevronRight, CircleX, ImageOff, RefreshCw, Repeat, Scissors, SquareCheck, Wrench, X } from 'lucide-react'
import { isCodexChatGenerationTool, stripEchoedAddresses, withChatGenerationProgress } from '@conai/shared'
import type { ChatAgentResultRouting, ChatFileChange, ChatMessageRouting } from '@conai/shared'
import { ChatMessageReply } from './chat-reply'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import { IconButton } from '@/components/ui/icon-button'
import { MediaHoverExpandCue, useMediaHoverPreview } from '@/components/common/media-hover-preview'
import { Spinner } from '@/components/ui/loading-state'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ImagePreviewMedia } from '@/features/images/components/image-preview-media'
import { MediaLightbox } from '@/features/images/components/media-lightbox'
import { useI18n } from '@/i18n'
import { ChatAudioCards, isAudioWorkspaceCall } from '@/features/audio/chat-audio-cards'
import type { ChatProfileAssetFields, ChatDisplayBlock, ChatEngine, CodexChatMediaInfo, CodexChatMessage, CodexChatToolCall } from '@/lib/api-codex-chat'
import { requestJson } from '@/lib/api-request'
import { cn } from '@/lib/utils'
import { getGenerationHistory } from '@/lib/api-image-generation-history'
import type { GenerationHistoryRecord } from '@/lib/api-image-generation-types'
import type { ImageRecord } from '@/types/image'
import { DEFAULT_CHAT_APPEARANCE, type ChatAppearance, type ChatImageLayout, type ChatImageSize } from './chat-appearance'
import { ChatErrorChip } from './chat-error-chip'
import { ChatMarkdown, type ChatEmoticonMap } from './chat-markdown'
import { ChatPostCards, ChatPostRefChip, splitPostRefLines } from './chat-post-cards'
import { ChatProfileAvatar } from './chat-profile-avatar'
import { ChatProposalCards } from './chat-proposal-card'
import { ChatChoiceLines } from './chat-choice'
import { ChatMediaMasonry } from './chat-media-masonry'
import { ChatPageOperationChips } from './chat-page-operation-chips'
import { ChatFileChangeChips } from './chat-file-change-chips'
import { ChatReferenceButton, ChatThumbOverlay } from './chat-reference'
import { MENTION_CLASS, splitMentions } from './chat-mentions'
import { chatToolLabel } from './chat-tool-catalog'
import { ChatMessageIdContext } from './chat-display-block'
import { loreReason, type ChatAppliedLore } from './chat-context-info'
import { codexChatHistoryQueryKey } from './codex-chat-context'

const THUMB_CLASS = 'w-auto rounded-sm object-cover'
/**
 * `full`: the chat's width at the image's own ratio (the original file, so it stays sharp). `tile`: a masonry column's
 * width at the image's own ratio (the thumbnail).
 */
const THUMB_SIZE_CLASS = { sm: 'h-28 max-w-[14rem]', md: 'h-40 max-w-[20rem]', full: 'block h-auto w-full object-contain', tile: 'block h-auto w-full' } as const
const THUMB_PLACEHOLDER_CLASS = { sm: 'h-28 w-28', md: 'h-40 w-40', full: 'aspect-video w-full', tile: 'aspect-square w-full' } as const

export type ThumbSize = keyof typeof THUMB_SIZE_CLASS

/** Sizes whose box is as wide as its container (the chat, or a masonry column). */
function fillsWidth(size: ThumbSize) {
  return size === 'full' || size === 'tile'
}

import { buildChatImageRecord, isChatResultImage } from './chat-image-record'
import { parseServerDate } from '@/lib/server-time'

/**
 * The box a thumbnail occupies before it is drawn. With the image's dimensions known it is the exact size the image
 * will take (same height/width rules as the image itself), so nothing moves when the image appears.
 */
function thumbPlaceholder(size: ThumbSize, width: number | null | undefined, height: number | null | undefined) {
  if (width && height) {
    return { className: fillsWidth(size) ? 'w-full' : THUMB_SIZE_CLASS[size], style: { aspectRatio: `${width} / ${height}` } }
  }
  return { className: THUMB_PLACEHOLDER_CLASS[size], style: undefined }
}

/** Retries of a thumbnail that is not served yet; the waits add up to about a minute. */
const THUMB_RETRY_DELAYS_MS = [1000, 2000, 3000, 5000, 8000, 10000, 15000, 15000]

/**
 * Thumbnails that already loaded this session, by their canonical URL → the URL that worked. A thumbnail mounted again
 * (the streamed reply is replaced by the stored message, the thread refetches) starts drawn, with no spinner or fade.
 */
const settledThumbnails = new Map<string, string>()

/**
 * Owner-scoped previews are served before enrichment. Transient file/thumbnail availability failures can still occur. The `<img>` stays mounted and hidden while it retries (new URL each time) and shows once it has loaded,
 * so the placeholder never flashes in and out.
 */
function useRetriedThumbnail(url: string) {
  const settled = settledThumbnails.get(url)
  const [attempt, setAttempt] = useState(0)
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(settled !== undefined)
  const timerRef = useRef<number | null>(null)
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current) }, [])
  const src = settled ?? (attempt === 0 || !url ? url : `${url}${url.includes('?') ? '&' : '?'}retry=${attempt}`)
  const onError = () => {
    if (loaded) return
    if (attempt >= THUMB_RETRY_DELAYS_MS.length) {
      setFailed(true)
      return
    }
    timerRef.current = window.setTimeout(() => setAttempt((current) => current + 1), THUMB_RETRY_DELAYS_MS[attempt])
  }
  const onLoad = () => {
    if (url) settledThumbnails.set(url, src)
    setLoaded(true)
    setFailed(false)
  }
  return { src, loaded, failed, onError, onLoad }
}

/** Click opens the lightbox; on PC a short hover shows a larger preview of an image beside it (videos already play in place). */
function ChatImageThumb({ image, size, onOpen }: { image: ImageRecord; size: ThumbSize; onOpen: () => void }) {
  const { t } = useI18n()
  const thumbnailUrl = image.thumbnail_url ?? ''
  const isVideo = image.mime_type?.startsWith('video/') === true
  const retried = useRetriedThumbnail(size === 'full' && !isVideo ? image.image_url ?? thumbnailUrl : thumbnailUrl)
  const hoverPreview = useMediaHoverPreview(thumbnailUrl && !isVideo ? { src: thumbnailUrl, fullSrc: image.image_url } : null)
  // Mount playback once its poster is available; enrichment does not gate the owner preview.
  const drawn = retried.loaded
  const placeholder = thumbPlaceholder(size, image.width, image.height)

  return (
    <ChatThumbOverlay className={cn('flex shrink-0', fillsWidth(size) && 'w-full')} actions={drawn ? <ChatReferenceButton compositeHash={image.composite_hash} mimeType={image.mime_type ?? null} delivered={isChatResultImage(image)} size="icon-xs" /> : null}>
      {/* eslint-disable-next-line no-restricted-syntax -- the thumbnail itself is the control; Button padding/height would crop it */}
      <button
        type="button"
        aria-label={t({ ko: '크게 보기', en: 'View larger' })}
        // Until the image is drawn the button is the placeholder box: same footprint, spinner on top.
        className={cn(
          'relative shrink-0 overflow-hidden rounded-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/40',
          fillsWidth(size) && 'w-full',
          drawn ? 'cursor-zoom-in' : cn('cursor-default bg-surface-high text-muted-foreground', placeholder.className),
        )}
        style={drawn ? undefined : placeholder.style}
        onClick={drawn ? onOpen : undefined}
        {...(drawn ? hoverPreview.triggerProps : {})}
      >
        {isVideo ? (
          <>
            {/* The poster probes the thumbnail route (a hidden <img> still loads); the video mounts once it answers. */}
            {!drawn && <img src={retried.src} alt="" className="hidden" onError={retried.onError} onLoad={retried.onLoad} />}
            {/* Videos play muted and looped in place, like the library grid. */}
            {drawn && <ImagePreviewMedia image={image} className={cn(THUMB_CLASS, THUMB_SIZE_CLASS[size])} />}
          </>
        ) : (
          <img
            src={retried.src}
            alt=""
            loading="lazy"
            draggable={false}
            onError={retried.onError}
            onLoad={retried.onLoad}
            className={cn(
              THUMB_CLASS, THUMB_SIZE_CLASS[size], 'transition-opacity duration-300 ease-out',
              drawn ? 'opacity-100' : 'absolute inset-0 h-full w-full opacity-0',
            )}
          />
        )}
        {drawn && hoverPreview.inPlace && <MediaHoverExpandCue />}
        {!drawn && (
          <span className="absolute inset-0 flex items-center justify-center">
            {retried.failed ? <ImageOff className="size-5" /> : <Spinner size="md" />}
          </span>
        )}
      </button>
      {hoverPreview.preview}
    </ChatThumbOverlay>
  )
}

/** A looked-up image in the compact grid: a square crop of its thumbnail. Click opens the lightbox; hover previews images (videos play in place). */
function ChatFoundTile({ image, onOpen }: { image: ImageRecord; onOpen: () => void }) {
  const { t } = useI18n()
  const thumbnailUrl = image.thumbnail_url ?? ''
  const isVideo = image.mime_type?.startsWith('video/') === true
  // 썸네일이 아직 준비되지 않았으면 깨진 이미지 대신 스피너를 보이고 다시 시도한다
  const retried = useRetriedThumbnail(thumbnailUrl)
  const hoverPreview = useMediaHoverPreview(thumbnailUrl && !isVideo ? { src: thumbnailUrl, fullSrc: image.image_url } : null)

  return (
    <ChatThumbOverlay actions={<ChatReferenceButton compositeHash={image.composite_hash} mimeType={image.mime_type ?? null} delivered={isChatResultImage(image)} size="icon-xs" />}>
      {/* eslint-disable-next-line no-restricted-syntax -- the thumbnail itself is the control; Button padding/height would crop it */}
      <button
        type="button"
        aria-label={t({ ko: '크게 보기', en: 'View larger' })}
        className="relative block aspect-square w-full cursor-zoom-in overflow-hidden rounded-sm bg-surface-high outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
        onClick={onOpen}
        {...hoverPreview.triggerProps}
      >
        {isVideo ? (
          <ImagePreviewMedia image={image} className="block size-full object-cover" />
        ) : (
          <>
            <img
              src={retried.src}
              alt=""
              loading="lazy"
              draggable={false}
              onError={retried.onError}
              onLoad={retried.onLoad}
              className={cn('block size-full object-cover transition-opacity duration-300 ease-out', retried.loaded ? 'opacity-100' : 'opacity-0')}
            />
            {!retried.loaded && (
              <span className="absolute inset-0 flex items-center justify-center text-muted-foreground">
                {retried.failed ? <ImageOff className="size-5" /> : <Spinner size="md" />}
              </span>
            )}
          </>
        )}
        {hoverPreview.inPlace && <MediaHoverExpandCue />}
      </button>
      {hoverPreview.preview}
    </ChatThumbOverlay>
  )
}

const FOUND_PAGE_SIZE = 6

/** Lightbox toolbar: reference the shown image in the next message. */
function referenceAction(item: ImageRecord) {
  return <ChatReferenceButton compositeHash={item.composite_hash} mimeType={item.mime_type ?? null} delivered={isChatResultImage(item)} />
}

type ChatLightboxShown = { owner: symbol; items: ImageRecord[]; index: number }
type ChatLightboxApi = { show: (owner: symbol, items: ImageRecord[], index: number) => void; sync: (owner: symbol, items: ImageRecord[]) => void }
const ChatLightboxContext = createContext<ChatLightboxApi | null>(null)

/**
 * The transcript's one image viewer. A reply streams in one message and shows again in its saved message once it ends
 * (often right as its images finish), so a viewer owned by the message closed with the streamed copy; held here it
 * stays open on the same image. The opening message keeps the list current while mounted; after that the last list
 * stays. Another thread closes it.
 */
export function ChatLightboxProvider({ threadId, children }: { threadId: number | null; children: ReactNode }) {
  const [shown, setShown] = useState<ChatLightboxShown | null>(null)
  const [shownThreadId, setShownThreadId] = useState(threadId)
  if (shownThreadId !== threadId) {
    setShownThreadId(threadId)
    setShown(null)
  }
  const [api] = useState<ChatLightboxApi>(() => ({
    show: (owner, items, index) => setShown({ owner, items, index }),
    sync: (owner, items) => setShown((current) => {
      if (current?.owner !== owner || current.items === items) return current
      // Stay on the shown image when results before it finish; if it left the list, keep the list it was in.
      const hash = current.items[current.index]?.composite_hash
      const index = items.findIndex((item) => item.composite_hash === hash)
      return index < 0 ? current : { owner, items, index }
    }),
  }))
  return (
    <ChatLightboxContext.Provider value={api}>
      {children}
      <MediaLightbox items={shown?.items ?? []} index={shown?.index ?? null} onIndexChange={(index) => setShown((current) => current && { ...current, index })} onClose={() => setShown(null)} renderActions={referenceAction} />
    </ChatLightboxContext.Provider>
  )
}

/** Opens `items` at an index in the transcript's viewer, and keeps them current there while they are shown. */
function useChatLightbox(items: ImageRecord[]) {
  const host = useContext(ChatLightboxContext)
  const [owner] = useState(() => Symbol('chat-lightbox'))
  useEffect(() => {
    host?.sync(owner, items)
  }, [host, owner, items])
  return (index: number) => host?.show(owner, items, index)
}

/**
 * Images the reply looked up (search, metadata, history listing…): square thumbnails, three across in the panel and
 * six across where the transcript is wide, six per page with ‹ › beyond that, so a long search result never stretches
 * the chat. The lightbox pages through all of them whatever grid page is showing.
 */
function ChatFoundGrid({ items }: { items: ImageRecord[] }) {
  const { t } = useI18n()
  const [page, setPage] = useState(0)
  const openLightbox = useChatLightbox(items)
  if (items.length === 0) {
    return null
  }
  const pages = Math.ceil(items.length / FOUND_PAGE_SIZE)
  const current = Math.min(page, pages - 1)
  const start = current * FOUND_PAGE_SIZE

  // A size container counts as 0 wide to a shrink-to-fit parent (the reply bubble before any text lands), which
  // squeezed the grid to a sliver; claim the six-across width instead and let the bubble's max width clamp it.
  return (
    <div className="@container [contain-intrinsic-inline-size:36rem]">
      <div className="grid grid-cols-3 gap-1 @min-[36rem]:grid-cols-6">
        {items.slice(start, start + FOUND_PAGE_SIZE).map((image, offset) => (
          <ChatFoundTile key={image.composite_hash} image={image} onOpen={() => openLightbox(start + offset)} />
        ))}
      </div>
      <div className="mt-1 flex items-center gap-0.5 text-xs text-muted-foreground">
        <span className="flex-1">{t({ ko: '찾은 이미지 {count}장', en: '{count} images found' }, { count: items.length })}</span>
        {pages > 1 ? (
          <>
            <IconButton size="icon-xs" variant="ghost" label={t({ ko: '이전', en: 'Previous' })} disabled={current === 0} onClick={() => setPage(current - 1)}><ChevronLeft /></IconButton>
            <span className="min-w-[3ch] text-center tabular-nums">{current + 1}/{pages}</span>
            <IconButton size="icon-xs" variant="ghost" label={t({ ko: '다음', en: 'Next' })} disabled={current >= pages - 1} onClick={() => setPage(current + 1)}><ChevronRight /></IconButton>
          </>
        ) : null}
      </div>
    </div>
  )
}

function historyQueryOptions(historyId: number, streamStatus: RuntimeStreamStatus) {
  return {
    queryKey: codexChatHistoryQueryKey(historyId),
    queryFn: () => requestJson<{ success: boolean; record: GenerationHistoryRecord }>(`/api/generation-history/${historyId}`, { cache: 'no-store' }),
    refetchInterval: (query: { state: { data?: { record: GenerationHistoryRecord } } }) => {
      const status = query.state.data?.record.generation_status
      const enriching = query.state.data?.record.postprocess_status === 'pending'
      return (status === 'completed' && !enriching) || status === 'failed' ? false : chatGenerationPollInterval(streamStatus)
    },
    retry: false,
  }
}

function resolveHistoryHash(record: GenerationHistoryRecord | undefined) {
  return record?.actual_composite_hash ?? record?.composite_hash ?? null
}

const historyHashIndexes = new WeakMap<Record<string, CodexChatMediaInfo>, Map<number, string>>()

/**
 * History rows the thread's media map already resolved (finished, image in the library, post-processing done) → their
 * image, built once per map: those results show without asking the history row again.
 */
function finishedHistoryHashes(media: Record<string, CodexChatMediaInfo> | undefined) {
  if (!media) return null
  let index = historyHashIndexes.get(media)
  if (!index) {
    index = new Map()
    for (const [hash, info] of Object.entries(media)) {
      if (info.historyId !== undefined && (info.resultMediaUrl || info.postprocessStatus == null || info.postprocessStatus === 'ready')) index.set(info.historyId, hash)
    }
    historyHashIndexes.set(media, index)
  }
  return index
}

/** A generation result: polls the history row until its image lands, then shows it like any library image. */
function HistoryThumb({ historyId, size, media, onOpen }: { historyId: number; size: ThumbSize; media?: Record<string, CodexChatMediaInfo>; onOpen: (compositeHash: string) => void }) {
  const { status: streamStatus } = useRuntimeEventStream()
  const historyQuery = useQuery(historyQueryOptions(historyId, streamStatus))
  const record = historyQuery.data?.record
  const compositeHash = resolveHistoryHash(record)

  if (record?.generation_status === 'completed' && compositeHash) {
    return <ChatImageThumb image={buildChatImageRecord(compositeHash, record, media?.[compositeHash])} size={size} onOpen={() => onOpen(compositeHash)} />
  }

  // The requested size is known before the image is: the box already has the image's shape.
  const placeholder = thumbPlaceholder(size, record?.width, record?.height)
  return (
    <div className={cn('flex shrink-0 items-center justify-center rounded-sm bg-surface-high text-muted-foreground', placeholder.className)} style={placeholder.style}>
      {historyQuery.isError || record?.generation_status === 'failed' ? <ImageOff className="size-5" /> : <Spinner size="md" />}
    </div>
  )
}

/**
 * A job the reply submitted that has no history row yet (still queued, or the reply ended before it started). Keyed
 * under the history prefix so the runtime event bridge refetches it the moment the queue or history changes; polling
 * covers the stream fallback. Once the row exists the parent takes it over as an ordinary history result.
 */
function PendingJobThumb({ jobId, size, onResolved }: { jobId: number; size: ThumbSize; onResolved: (jobId: number, historyId: number) => void }) {
  const { t } = useI18n()
  const { canViewImages } = useImagePermissions()
  const { status: streamStatus } = useRuntimeEventStream()
  const jobQuery = useQuery({
    enabled: canViewImages,
    queryKey: ['image-generation-history', 'codex-chat-job', jobId] as const,
    queryFn: () => getGenerationHistory(undefined, { queueJobId: jobId, limit: 1 }),
    refetchInterval: (query: { state: { data?: { records: GenerationHistoryRecord[] } } }) => (query.state.data?.records.length ? false : chatGenerationPollInterval(streamStatus)),
    retry: false,
  })
  const historyId = jobQuery.data?.records[0]?.id
  useEffect(() => {
    if (historyId !== undefined) onResolved(jobId, historyId)
  }, [historyId, jobId, onResolved])

  return (
    <div className={cn('flex shrink-0 flex-col items-center justify-center gap-2 rounded-sm bg-surface-high text-xs text-muted-foreground', THUMB_PLACEHOLDER_CLASS[size])}>
      <Spinner size="md" />
      {t({ ko: '생성 대기 중', en: 'Queued' })}
    </div>
  )
}

/** A terminal job without an image takes the same slot as its pending thumbnail. */
function FailedJobThumb({ job, size }: { job: NonNullable<CodexChatToolCall['failedJobs']>[number]; size: ThumbSize }) {
  const { t } = useI18n()
  const cancelled = job.status === 'cancelled'
  const noImage = job.failureCode === 'no_image'
  // A finished result whose history record was cleaned up later: not a failure.
  const pruned = job.failureCode === 'result_pruned'
  const label = cancelled ? t({ ko: '취소됨', en: 'Cancelled' }) : pruned ? t({ ko: '보관 안 됨', en: 'Not kept' }) : noImage ? t({ ko: '이미지 없음', en: 'No image' }) : t({ ko: '실패', en: 'Failed' })
  const reason = job.failureMessage || (cancelled ? t({ ko: '작업이 취소됐어', en: 'The job was cancelled' }) : pruned ? t({ ko: '생성은 끝났지만 결과 기록이 더 이상 보관되지 않아', en: 'Finished, but its result record is no longer kept' }) : noImage ? t({ ko: '완료된 이미지가 없어', en: 'No completed image' }) : t({ ko: '이미지 생성에 실패했어', en: 'Image generation failed' }))
  const Icon = cancelled ? Ban : pruned ? ImageOff : AlertTriangle
  return (
    <Tip content={`${t({ ko: '작업', en: 'Job' })} #${job.jobId} · ${reason}`}>
      <div className={cn('flex shrink-0 flex-col items-center justify-center gap-1.5 rounded-sm border bg-surface-low text-xs font-semibold', THUMB_PLACEHOLDER_CLASS[size], cancelled || pruned ? 'border-line text-muted-foreground' : 'border-destructive/22 text-destructive')}>
        <Icon className="size-[18px]" />
        {label}
      </div>
    </Tip>
  )
}

/** A workflow run a preset tool queued with no image attached: still going, or how it ended (a finished run's text on hover). */
function GraphRunThumb({ run, size }: { run: NonNullable<CodexChatToolCall['graphRuns']>[number]; size: ThumbSize }) {
  const { t } = useI18n()
  if (run.status === 'queued' || run.status === 'running') {
    return (
      <div className={cn('flex shrink-0 flex-col items-center justify-center gap-2 rounded-sm bg-surface-high text-xs text-muted-foreground', THUMB_PLACEHOLDER_CLASS[size])}>
        <Spinner size="md" />
        {run.status === 'running' ? t({ ko: '워크플로 실행 중', en: 'Running workflow' }) : t({ ko: '실행 대기 중', en: 'Queued' })}
      </div>
    )
  }
  const done = run.status === 'completed'
  const cancelled = run.status === 'cancelled'
  const Icon = done ? Check : cancelled ? Ban : AlertTriangle
  return (
    <Tip content={`${t({ ko: '실행', en: 'Run' })} #${run.executionId}${run.message ? ` · ${run.message}` : ''}`}>
      <div className={cn('flex shrink-0 flex-col items-center justify-center gap-1.5 rounded-sm border bg-surface-low text-xs font-semibold', THUMB_PLACEHOLDER_CLASS[size], done || cancelled ? 'border-line text-muted-foreground' : 'border-destructive/22 text-destructive')}>
        <Icon className="size-[18px]" />
        {done ? t({ ko: '완료', en: 'Done' }) : cancelled ? t({ ko: '취소됨', en: 'Cancelled' }) : t({ ko: '실패', en: 'Failed' })}
      </div>
    </Tip>
  )
}

/**
 * A picture an `after` generation preset asked for: its prompt is written from the finished reply first (a spinner in
 * the image's place), or writing it failed (why, on hover). Once queued it shows as an ordinary job.
 */
function DeferredThumb({ call, size }: { call: CodexChatToolCall; size: ThumbSize }) {
  const { t } = useI18n()
  if (call.deferred?.state === 'failed') {
    return (
      <Tip content={call.deferred.error || t({ ko: '프롬프트를 쓰지 못했어', en: 'Could not write the prompt' })}>
        <div className={cn('flex shrink-0 flex-col items-center justify-center gap-1.5 rounded-sm border border-destructive/22 bg-surface-low text-xs font-semibold text-destructive', THUMB_PLACEHOLDER_CLASS[size])}>
          <AlertTriangle className="size-[18px]" />
          {t({ ko: '프롬프트 실패', en: 'Prompt failed' })}
        </div>
      </Tip>
    )
  }
  return (
    <div className={cn('flex shrink-0 flex-col items-center justify-center gap-2 rounded-sm bg-surface-high text-xs text-muted-foreground', THUMB_PLACEHOLDER_CLASS[size])}>
      <Spinner size="md" />
      {t({ ko: '장면 프롬프트 쓰는 중', en: 'Writing the prompt' })}
    </div>
  )
}

type ToolCallGroup = { tool: string; count: number; status: CodexChatToolCall['status']; summary: string | null }

/** Agents poll (`get_generation_job` ×N); one row per tool keeps the reply readable. The last call speaks for the group. */
function groupToolCalls(calls: CodexChatToolCall[]): ToolCallGroup[] {
  const groups = new Map<string, ToolCallGroup>()
  for (const call of calls) {
    const group = groups.get(call.tool)
    groups.set(call.tool, {
      tool: call.tool,
      count: (group?.count ?? 0) + 1,
      status: group?.status === 'running' || call.status === 'running' ? 'running' : call.status,
      summary: call.summary ?? group?.summary ?? null,
    })
  }
  return [...groups.values()]
}

function ToolStatusIcon({ status }: { status: CodexChatToolCall['status'] }) {
  if (status === 'running') {
    return <Spinner size="sm" />
  }
  return status === 'failed' ? <X className="size-3.5 text-destructive" /> : <Check className="size-3.5" />
}

const HOVER_DELAY_MS = 120

/** A key on a reply's name line ("도구 N번 사용", "로어 N개"); hovering (or tapping) it lists what it counts. */
function ReplyChip({ icon, label, trailing, children }: { icon: ReactNode; label: string; trailing: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const timerRef = useRef<number | null>(null)
  // Hover opens it on PC; touch has no hover, so a tap toggles it instead.
  const hoverTo = (next: boolean) => (event: ReactPointerEvent) => {
    if (event.pointerType !== 'mouse') {
      return
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
    }
    timerRef.current = window.setTimeout(() => setOpen(next), HOVER_DELAY_MS)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="xs"
          onPointerEnter={hoverTo(true)}
          onPointerLeave={hoverTo(false)}
        >
          {icon}
          {label}
          {trailing}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        padding="sm"
        className="w-auto min-w-48 max-w-[min(22rem,90vw)]"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={hoverTo(true)}
        onPointerLeave={hoverTo(false)}
      >
        <ul className="space-y-0.5">{children}</ul>
      </PopoverContent>
    </Popover>
  )
}

/** The tools a reply used, as one "도구 N번 사용" key; hovering (or tapping) it lists them. */
function ToolCallsBadge({ calls }: { calls: CodexChatToolCall[] }) {
  const { t } = useI18n()
  const groups = groupToolCalls(calls)
  const status: CodexChatToolCall['status'] = calls.some((call) => call.status === 'running')
    ? 'running'
    : calls.some((call) => call.status === 'failed') ? 'failed' : 'completed'
  return (
    <ReplyChip icon={<Wrench />} label={t({ ko: '도구 {count}번 사용', en: '{count} tool calls' }, { count: calls.length })} trailing={status !== 'completed' ? <ToolStatusIcon status={status} /> : <ChevronDown />}>
      {groups.map((group) => (
        <li key={group.tool} className="rounded-sm px-2 py-1 text-xs">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate" title={group.tool}>{chatToolLabel(group.tool, t)}</span>
            {group.count > 1 ? <span className="tabular-nums text-muted-foreground">×{group.count}</span> : null}
            <span className="text-muted-foreground"><ToolStatusIcon status={group.status} /></span>
          </div>
          {group.summary ? <p className="mt-0.5 truncate font-mono text-2xs text-muted-foreground">{group.summary}</p> : null}
        </li>
      ))}
    </ReplyChip>
  )
}

/**
 * The lorebook entries a stored reply's request applied, as one "로어 N개" key; hovering (or tapping) it lists each
 * with why it went in. "로어 0개" is a search that ran and matched nothing: a plain label, with nothing to list.
 */
function LoreAppliedBadge({ entries }: { entries: ChatAppliedLore[] }) {
  const { t } = useI18n()
  const label = t({ ko: '로어 {count}개', en: '{count} lore' }, { count: entries.length })
  if (entries.length === 0) return <Button asChild variant="ghost" size="xs" className="pointer-events-none"><span><BookOpen />{label}</span></Button>
  return (
    <ReplyChip icon={<BookOpen />} label={label} trailing={<ChevronDown />}>
      {entries.map((entry) => {
        // A v1 record has titles alone.
        const reason = entry.reason ? loreReason(entry.reason, entry.matched, t, entry.remaining, entry.via) : ''
        return (
          <li key={entry.key} className="flex items-center gap-1.5 rounded-sm px-2 py-1 text-xs">
            <span className="min-w-0 flex-1 truncate" title={entry.title}>{entry.title}</span>
            {reason ? <span className="max-w-[50%] shrink-0 truncate text-muted-foreground" title={reason}>{reason}</span> : null}
          </li>
        )
      })}
    </ReplyChip>
  )
}

/**
 * Images and videos the reply's tools produced (one at the reader's size; several as a masonry, or one under another
 * with the `column` layout) followed by the ones it only looked up (a compact paged grid). An image in both groups
 * shows large only.
 */
function CodexChatToolMedia({ calls, size = 'md', layout = 'grid', media: providedMedia }: { calls: CodexChatToolCall[]; size?: ChatImageSize; layout?: ChatImageLayout; media?: Record<string, CodexChatMediaInfo> }) {
  const { canViewImages } = useImagePermissions()
  const messageId = useContext(ChatMessageIdContext)
  const media = providedMedia
  const canShowHash = (hash: string) => canViewImages || (messageId !== null && media?.[hash]?.resultMediaUrl?.includes(`/messages/${messageId}/media/`))
  // Jobs that were still queued when the message was stored, resolved to their history row on this client.
  const { status: streamStatus } = useRuntimeEventStream()
  const [resolvedJobs, setResolvedJobs] = useState<Record<number, number>>({})
  const resolveJob = useCallback((jobId: number, historyId: number) => setResolvedJobs((current) => (current[jobId] === historyId ? current : { ...current, [jobId]: historyId })), [])
  const resolvedCalls = withChatGenerationProgress(calls)
  const generatedCalls = resolvedCalls.filter((call) => call.generated ?? isCodexChatGenerationTool(call.tool))
  const foundCalls = resolvedCalls.filter((call) => !(call.generated ?? isCodexChatGenerationTool(call.tool)))
  const failedJobs = [...new Map(generatedCalls.flatMap((call) => call.failedJobs ?? []).map((job) => [job.jobId, job])).values()]
  const failedJobIds = new Set(failedJobs.map((job) => job.jobId))
  const deferredCalls = generatedCalls.filter((call) => call.deferred)
  const graphRuns = generatedCalls.flatMap((call) => call.graphRuns ?? [])
  const pendingJobIds = [...new Set(generatedCalls.flatMap((call) => call.pendingJobIds ?? []))].filter((jobId) => !failedJobIds.has(jobId) && resolvedJobs[jobId] === undefined)
  // Results the thread's media map already resolved need no history request; only the rest are asked (and polled).
  const knownHashes = finishedHistoryHashes(media)
  const canShowHistory = (id: number) => canViewImages || (knownHashes?.has(id) && canShowHash(knownHashes.get(id)!))
  const historyIds = [...new Set([...generatedCalls.flatMap((call) => call.historyIds), ...generatedCalls.flatMap((call) => (call.pendingJobIds ?? []).flatMap((jobId) => (resolvedJobs[jobId] !== undefined ? [resolvedJobs[jobId]] : [])))])].filter(canShowHistory)
  const foundHistoryIds = [...new Set(foundCalls.flatMap((call) => call.historyIds))].filter((historyId) => !historyIds.includes(historyId) && canShowHistory(historyId))
  const queriedIds = [...historyIds, ...foundHistoryIds].filter((historyId) => !knownHashes?.has(historyId))
  const historyQueries = useQueries({ queries: queriedIds.map((historyId) => historyQueryOptions(historyId, streamStatus)) })
  const records = new Map(queriedIds.map((historyId, index) => [historyId, historyQueries[index]?.data?.record]))
  /** A history row's image once it is finished (from the media map, else its polled row). */
  const finishedHash = (historyId: number) => {
    const known = knownHashes?.get(historyId)
    if (known) return known
    const record = records.get(historyId)
    return record?.generation_status === 'completed' ? resolveHistoryHash(record) : null
  }
  // History rows resolve to library images too; skip hashes a history thumbnail already shows.
  const historyHashes = new Set(historyIds.map((historyId) => knownHashes?.get(historyId) ?? resolveHistoryHash(records.get(historyId))).filter(Boolean))
  const compositeHashes = [...new Set(generatedCalls.flatMap((call) => call.compositeHashes))].filter((hash) => !historyHashes.has(hash) && canShowHash(hash))
  const generatedHashes = new Set([...historyHashes, ...compositeHashes])
  // Looked-up history rows count once their image exists (no polling placeholders in the grid).
  const foundHashes = [...new Set([
    ...foundHistoryIds.flatMap((historyId) => finishedHash(historyId) ?? []),
    ...foundCalls.flatMap((call) => call.compositeHashes),
  ])].filter((hash) => !generatedHashes.has(hash) && canShowHash(hash))
  const foundItems = foundHashes.map((hash) => buildChatImageRecord(hash, undefined, media?.[hash]))
  // The lightbox pages through this message's images only, in the order the thumbnails show them.
  const lightboxItems: ImageRecord[] = [
    ...historyIds.flatMap((historyId) => {
      const hash = finishedHash(historyId)
      return hash ? [buildChatImageRecord(hash, records.get(historyId), media?.[hash])] : []
    }),
    ...compositeHashes.map((hash) => buildChatImageRecord(hash, undefined, media?.[hash])),
  ]
  const showInLightbox = useChatLightbox(lightboxItems)
  const openLightbox = (compositeHash: string) => {
    const index = lightboxItems.findIndex((item) => item.composite_hash === compositeHash)
    if (index >= 0) showInLightbox(index)
  }

  const count = historyIds.length + compositeHashes.length + pendingJobIds.length + failedJobs.length + deferredCalls.length + graphRuns.length
  if (count === 0 && foundItems.length === 0) {
    return null
  }

  const masonry = layout === 'grid' && count > 1
  const tileSize: ThumbSize = masonry ? 'tile' : size
  const tiles = [
    ...deferredCalls.map((call) => <DeferredThumb key={call.id} call={call} size={tileSize} />),
    ...pendingJobIds.map((jobId) => <PendingJobThumb key={`j${jobId}`} jobId={jobId} size={tileSize} onResolved={resolveJob} />),
    ...failedJobs.map((job) => <FailedJobThumb key={`f${job.jobId}`} job={job} size={tileSize} />),
    ...graphRuns.map((run) => <GraphRunThumb key={`g${run.executionId}`} run={run} size={tileSize} />),
    ...historyIds.map((historyId) => {
      const known = knownHashes?.get(historyId)
      return known
        ? <ChatImageThumb key={`h${historyId}`} image={buildChatImageRecord(known, undefined, media?.[known])} size={tileSize} onOpen={() => openLightbox(known)} />
        : <HistoryThumb key={`h${historyId}`} historyId={historyId} size={tileSize} media={media} onOpen={openLightbox} />
    }),
    ...compositeHashes.map((hash) => <ChatImageThumb key={hash} image={buildChatImageRecord(hash, undefined, media?.[hash])} size={tileSize} onOpen={() => openLightbox(hash)} />),
  ]

  return (
    <>
      {masonry ? <ChatMediaMasonry tiles={tiles} size={size} /> : count > 0 ? <div className={cn('gap-2', layout === 'column' ? 'flex flex-col items-start' : 'flex flex-wrap')}>{tiles}</div> : null}
      <ChatFoundGrid items={foundItems} />
    </>
  )
}

/** When a message was sent, by the reader's choice: never, on hover (the row is `group/message`), or always. */
function MessageTime({ at, appearance, className }: { at: string | undefined; appearance: ChatAppearance; className?: string }) {
  const { formatDateTime } = useI18n()
  if (!at || appearance.timeStamps === 'off') return null
  const date = parseServerDate(at)
  if (Number.isNaN(date.getTime())) return null
  return (
    <time dateTime={date.toISOString()} className={cn('shrink-0 text-2xs tabular-nums text-muted-foreground', appearance.timeStamps === 'hover' && 'opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100', className)}>
      {formatDateTime(date, { hour: 'numeric', minute: '2-digit' })}
    </time>
  )
}

/**
 * `mentions`: group room member names, highlighted where the message addresses them. Placed by the reader's choice:
 * a bubble on the right or left, or plain text under a name line like the replies.
 */
/** The chat's user profile as it shows on the user's own messages. */
export type ChatUserSpeaker = { name: string; avatar: string | null }

export const CodexChatUserMessage = memo(function CodexChatUserMessage({ content, mentions, appearance = DEFAULT_CHAT_APPEARANCE, createdAt, speaker = null, routing, recipientLabel, bare = false }: {
  routing?: ChatMessageRouting | null
  recipientLabel?: string
  content: string; mentions?: readonly string[]; appearance?: ChatAppearance; createdAt?: string
  /** The chat's user profile (name and picture); null shows "Me" and no picture. */
  speaker?: ChatUserSpeaker | null
  /** A later part of a message split by narration lines: the text only, without the name line, picture or time. */
  bare?: boolean
}) {
  const { t } = useI18n()
  // Posts referenced from the board ride as link lines at the top: shown as chips.
  const { refs, text: body } = splitPostRefLines(content)
  const text = mentions?.length ? splitMentions(body, mentions).map((part, index) => part.mention ? <span key={index} className={MENTION_CLASS}>{part.text}</span> : part.text) : body
  const refChips = refs.length ? <div className="mb-1.5 flex flex-wrap gap-1">{refs.map((ref) => <ChatPostRefChip key={`${ref.postId}-${ref.commentId ?? 0}`} item={ref} />)}</div> : null
  const avatar = !bare && speaker && appearance.avatarSize !== 'none'
    ? <ChatProfileAvatar name={speaker.name} avatar={speaker.avatar} engine="llm" size={AVATAR_SIZE[appearance.avatarSize]} className={appearance.avatarSize === 'lg' ? 'size-14 text-lg' : undefined} />
    : null
  if (appearance.userPlacement === 'flat') {
    return (
      <div className="space-y-2">
        {!bare && (appearance.showNames || appearance.timeStamps !== 'off' || avatar) ? (
          <div className="flex min-h-6 items-center gap-1.5">
            {avatar}
            {appearance.showNames ? <span className="text-xs font-semibold text-muted-foreground">{speaker?.name ?? t({ ko: '나', en: 'Me' })}</span> : null}
            <MessageTime at={createdAt} appearance={appearance} />
          </div>
        ) : null}
        <ChatMessageReply routing={routing} recipientLabel={recipientLabel} />
        {refChips}
        <div className="whitespace-pre-wrap break-words text-foreground">{text}</div>
      </div>
    )
  }
  const right = appearance.userPlacement === 'right'
  const bubble = <div className="min-w-0 max-w-[85%] break-words rounded-lg bg-surface-high px-3.5 py-2 text-foreground"><ChatMessageReply routing={routing} recipientLabel={recipientLabel} />{refChips}{body ? <div className="whitespace-pre-wrap">{text}</div> : null}</div>
  // The picture sits above the bubble with the time, so the bubble keeps the chat's full width.
  if (avatar) {
    return (
      <div className={cn('flex flex-col gap-2', right ? 'items-end' : 'items-start')}>
        <div className={cn('flex min-h-6 items-center gap-2', right && 'flex-row-reverse')}>
          {avatar}
          <MessageTime at={createdAt} appearance={appearance} />
        </div>
        {bubble}
      </div>
    )
  }
  return (
    <div className={cn('flex items-end gap-2', right ? 'justify-end' : 'justify-start')}>
      {right ? <MessageTime at={createdAt} appearance={appearance} className="mb-1" /> : null}
      {bubble}
      {right ? null : <MessageTime at={createdAt} appearance={appearance} className="mb-1" />}
    </div>
  )
})

/** While a reply is in progress: what it is doing right now, so a long chain of tool calls never looks finished. */
function ActivityLine({ toolCalls, translating = false }: { toolCalls: CodexChatToolCall[]; translating?: boolean }) {
  const { t } = useI18n()
  const runningTool = [...toolCalls].reverse().find((call) => call.status === 'running')
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
      <Spinner size="sm" />
      <span className="truncate">
        {translating ? t({ ko: '번역 중…', en: 'Translating…' }) : runningTool ? t({ ko: '도구 실행 중: {tool}', en: 'Running tool: {tool}' }, { tool: chatToolLabel(runningTool.tool, t) }) : t({ ko: '작업 중…', en: 'Working…' })}
      </span>
    </div>
  )
}

/** Another character of the profile who can speak in a reply (`[Name]` lines). */
export type ChatCastSpeaker = { name: string; avatar: string | null; color: string }

/** Who answers in a chat: the thread's profile, its look, and the other characters it voices. */
export type ChatSpeaker = ChatProfileAssetFields & {
  id?: number
  name: string
  avatar?: string | null
  engine: ChatEngine
  roleplay?: boolean
  blocks?: ChatDisplayBlock[]
  cast?: ChatCastSpeaker[]
  /** The profile's emoticons (`&*keyword*&`). */
  emoticons?: ChatEmoticonMap | null
  hiddenEmoticonGroupIds?: ReadonlySet<number>
  /** Group rooms: member names, so `@name` mentions are highlighted. */
  mentions?: readonly string[]
}

/** A `[Name]` line (or line start) switching the speaker; only names of the profile or its cast count. */
const CAST_MARKER_PATTERN = /^[ \t]*\[([^\]\n]{1,40})\][ \t]*/gm

type CastSegment = { speaker: ChatCastSpeaker | null; text: string }

/** Splits a reply into parts by speaker; `speaker: null` is the profile itself. */
function splitByCast(text: string, profileName: string, cast: ChatCastSpeaker[]): CastSegment[] {
  const members = new Map(cast.filter((member) => member.name).map((member) => [member.name.toLowerCase(), member]))
  const segments: CastSegment[] = []
  let current: CastSegment = { speaker: null, text: '' }
  let cursor = 0
  for (const match of text.matchAll(CAST_MARKER_PATTERN)) {
    const name = match[1].trim().toLowerCase()
    const member = members.get(name)
    if (!member && name !== profileName.toLowerCase()) continue
    const index = match.index ?? 0
    current.text += text.slice(cursor, index)
    segments.push(current)
    current = { speaker: member ?? null, text: '' }
    cursor = index + match[0].length
  }
  current.text += text.slice(cursor)
  segments.push(current)
  return segments.filter((segment) => segment.text.trim())
}

/** The model's reasoning while it streams, folded by default (never stored). */
function ReasoningBlock({ text, active }: { text: string; active: boolean }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <div className="text-xs text-muted-foreground">
      <Button variant="ghost" size="xs" className="-ml-2" aria-expanded={open} onClick={() => setOpen((current) => !current)}>
        <ChevronRight className={cn('transition-transform', open && 'rotate-90')} />
        {active ? t({ ko: '생각하는 중…', en: 'Thinking…' }) : t({ ko: '생각한 과정', en: 'Reasoning' })}
      </Button>
      {open ? <div className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap break-words border-l border-line pl-3 leading-relaxed">{text}</div> : null}
    </div>
  )
}

/** Appearance setting → avatar size. Every size sits on the name line, so the reply keeps the chat's full width. */
const AVATAR_SIZE = { sm: 'sm', md: 'lg', lg: 'xl' } as const
const BUBBLE_CLASS = 'max-w-[85%] self-start rounded-lg bg-surface-low/95 px-3.5 py-2.5'

/** A report's first line as plain text (heading, list and emphasis marks dropped), for a folded card's title. */
const firstLineOf = (text: string) => text.split('\n').map((line) => line.replace(/^\s*(#+|[-*>]|\d+\.)\s+/, '').replace(/\*\*|__|`/g, '').trim()).find(Boolean) ?? ''

/**
 * A delegated agent's result as a folded card: what it reports (its first line), done or failed and how many images
 * it made; 펼치기 opens the whole report. The pictures stay under the card.
 */
function AgentResultCard({ agent, text, imageCount, children }: { agent: ChatAgentResultRouting; text: string; imageCount: number; children: ReactNode }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const failed = agent.status === 'failed'
  const status = [
    failed ? t({ ko: '실패', en: 'Failed' }) : t({ ko: '완료', en: 'Done' }),
    imageCount > 0 ? t({ ko: '이미지 {count}장', en: '{count} images' }, { count: imageCount }) : '',
  ].filter(Boolean).join(' · ')
  return (
    <div className="rounded-md border border-line bg-surface-container/40">
      <div className="flex items-center gap-2.5 px-3 py-2">
        {failed ? <CircleX aria-hidden className="size-4 shrink-0 text-destructive" /> : <SquareCheck aria-hidden className="size-4 shrink-0 text-success" />}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{t({ ko: '위임 작업 · {title}', en: 'Delegated · {title}' }, { title: firstLineOf(text) || agent.name })}</p>
          <p className="truncate text-xs text-muted-foreground">{status}</p>
        </div>
        {text ? <IconButton variant="ghost" size="icon-xs" aria-expanded={open} aria-controls={open ? bodyId : undefined} onClick={() => setOpen(!open)} label={open ? t({ ko: '접기', en: 'Fold' }) : t({ ko: '펼치기', en: 'Open' })}>
          <ChevronDown className={cn('transition-transform', open && 'rotate-180')} />
        </IconButton> : null}
      </div>
      {open ? <div id={bodyId} className="border-t border-line px-3 py-2.5">{children}</div> : null}
    </div>
  )
}

export const CodexChatAssistantMessage = memo(function CodexChatAssistantMessage({ content: written, toolCalls, status, error, finishReason = null, reasoning, streaming = false, translating = false, speaker = null, media, appearance = DEFAULT_CHAT_APPEARANCE, createdAt, routing, recipientLabel, threadId, fileChanges, replyId, onRetry, agent = null, lore = null }: {
  /** A delegated agent's result copied into this room: marked as the agent's, and as failed when it failed. */
  agent?: ChatAgentResultRouting | null
  /** The stored thread this reply belongs to (proposal cards refresh it after a save). */
  threadId?: number
  /** The text files this reply's tools wrote (chips with undo). */
  fileChanges?: ChatFileChange[]
  /** The reply's id (1:1 chats leave `routing` out), for undoing its file changes. */
  replyId?: string
  routing?: ChatMessageRouting | null
  recipientLabel?: string
  content: string
  toolCalls: CodexChatToolCall[]
  status?: CodexChatMessage['status']
  error?: string | null
  /** LLM replies: the provider's finish_reason; 'length' shows that the token cap cut the reply. */
  finishReason?: string | null
  /** Live reasoning text of a streaming LLM reply. */
  reasoning?: string
  streaming?: boolean
  /** Streaming: the reply is written and being translated for display. */
  translating?: boolean
  speaker?: ChatSpeaker | null
  /** Media kind of the images the thread references (videos play inline). */
  media?: Record<string, CodexChatMediaInfo>
  /** The reader's chat appearance: avatar and image sizes, bubble or plain, names, time, chips. */
  appearance?: ChatAppearance
  createdAt?: string
  /** A failed reply that can be answered again: a "다시 시도" next to its error. */
  onRetry?: () => void
  /** A stored reply: the lorebook entries its request applied (null: none was searched, or its record is not shown). */
  lore?: ChatAppliedLore[] | null
}) {
  const { t } = useI18n()
  // Older stored replies and live streams may still carry the model's copy of the app's [message_id=...] label.
  const content = stripEchoedAddresses(written)
  const { avatarSize } = appearance
  // A delegated agent's result says so (and whether it failed) on its card, under the agent's own name.
  const toolChip = toolCalls.length > 0 && appearance.showToolChips ? <ToolCallsBadge calls={toolCalls} /> : null
  const loreChip = lore && appearance.showToolChips ? <LoreAppliedBadge entries={lore} /> : null
  const ownExtra = toolChip || loreChip ? <>{toolChip}{loreChip}</> : null
  const markdown = (text: string) => <ChatMarkdown text={text} roleplay={speaker?.roleplay} blocks={speaker?.blocks} emoticons={speaker?.emoticons} hiddenGroupIds={speaker?.hiddenEmoticonGroupIds} mentions={speaker?.mentions} streaming={streaming} />
  const avatarOf = (who: ChatProfileAssetFields & { id?: number; name: string; avatar?: string | null }, engine: ChatEngine) => avatarSize === 'none' ? null : (
    <ChatProfileAvatar name={who.name} avatar={who.avatar} profile={'id' in who ? who : undefined} engine={engine} size={AVATAR_SIZE[avatarSize]} className={avatarSize === 'lg' ? 'size-14 text-lg' : undefined} />
  )
  const bubble = (children: ReactNode) => children && appearance.replyShape === 'bubble' ? <div className={BUBBLE_CLASS}>{children}</div> : children

  /**
   * One speaker's part: the name line (avatar, name, time), the content under it at full width (in a bubble, by
   * choice), then `after` (status lines, outside the bubble).
   */
  // Rooms: whom a reply was for, beside the name; a quoted reply names it inside the quote instead.
  const addressee = !routing?.replyTo && recipientLabel ? recipientLabel : ''
  const row = (key: string, who: ChatProfileAssetFields & { id?: number; name: string; avatar?: string | null; color?: string } | null, engine: ChatEngine, extra: ReactNode, children: ReactNode, after?: ReactNode) => {
    const avatar = who ? avatarOf(who, engine) : null
    const nameLine = (who && (appearance.showNames || avatar)) || extra || (appearance.timeStamps !== 'off' && createdAt)
    return (
      <div key={key} className="flex min-w-0 flex-col gap-2">
        {nameLine ? (
          <div className="flex min-h-6 items-center gap-2">
            {avatar}
            {who && appearance.showNames ? <span className="truncate text-xs font-semibold text-muted-foreground" style={who.color ? { color: who.color } : undefined}>{who.name}</span> : null}
            {key === 'own' && addressee ? <span className="truncate text-xs text-muted-foreground">· {t({ ko: '{name}에게', en: 'to {name}' }, { name: addressee })}</span> : null}
            <MessageTime at={createdAt} appearance={appearance} />
            {extra}
          </div>
        ) : null}
        {bubble(children)}
        {after}
      </div>
    )
  }

  const segments = !agent && content && speaker?.cast?.length ? splitByCast(content, speaker.name, speaker.cast) : null
  const hasCast = segments?.some((segment) => segment.speaker !== null) ?? false
  // Without cast lines the whole reply is the profile's; with them, only the leading part (if any) is.
  const ownText = hasCast ? (segments?.[0]?.speaker === null ? segments[0].text : '') : content
  const castSegments = hasCast ? (segments ?? []).filter((segment, index) => !(index === 0 && segment.speaker === null)) : []
  const showReasoning = Boolean(reasoning) && appearance.showReasoning
  // A failed or empty reply has no body: nothing to draw a bubble around.
  // A proposal rides on a tool call, so `toolCalls.length` already counts it as content.
  // An agent's report folds into its card, above the pictures it made.
  const agentCard = agent && !streaming
    ? <AgentResultCard agent={agent} text={ownText} imageCount={new Set(toolCalls.flatMap((call) => call.compositeHashes)).size}>{ownText ? markdown(ownText) : null}</AgentResultCard>
    : null
  const ownParts = !agentCard && !ownText && !showReasoning && toolCalls.length === 0 && !fileChanges?.length && !routing?.replyTo ? null : (
    <div className="space-y-2">
      <ChatMessageReply routing={routing} recipientLabel={routing?.replyTo ? recipientLabel : undefined} />
      {showReasoning ? <ReasoningBlock text={reasoning as string} active={streaming && !content} /> : null}
      {agentCard}
      <CodexChatToolMedia calls={toolCalls.filter((call) => !isAudioWorkspaceCall(call))} size={appearance.imageSize} layout={appearance.imageLayout} media={media} />
      <ChatAudioCards calls={toolCalls} />
      <ChatProposalCards calls={toolCalls} threadId={threadId} />
      <ChatPageOperationChips calls={toolCalls} />
      {streaming ? null : <ChatPostCards calls={toolCalls} text={content} />}
      {ownText && !agentCard ? markdown(ownText) : null}
      <ChatProposalCards calls={toolCalls} threadId={threadId} place="below" />
      <ChatChoiceLines calls={toolCalls} />
      <ChatFileChangeChips changes={fileChanges} threadId={threadId} replyId={replyId ?? routing?.replyId} />
    </div>
  )
  // An agent result keeps its own name line (agent / failed marks) even when only cast lines follow.
  const showOwnRow = !hasCast || Boolean(agent || ownText || showReasoning || toolCalls.length > 0)
  const truncated = !streaming && status === 'completed' && finishReason === 'length'
  const loopCut = !streaming && status === 'completed' && finishReason === 'repetition'
  const toolLimited = !streaming && status === 'completed' && finishReason === 'tool_limit'
  const footer = streaming || status === 'interrupted' || status === 'failed' || truncated || loopCut || toolLimited ? (
    <div className="space-y-2">
      {streaming ? <ActivityLine toolCalls={toolCalls} translating={translating} /> : null}
      {status === 'interrupted' ? <p className="text-xs text-muted-foreground">{t({ ko: '중단됨', en: 'Stopped' })}</p> : null}
      {status === 'failed' ? <div className="flex flex-wrap items-center gap-2">
        <ChatErrorChip error={error ?? null} />
        {onRetry ? <IconButton variant="link" size="icon-xs" label={t({ ko: '다시 시도', en: 'Try again' })} onClick={onRetry}><RefreshCw /></IconButton> : null}
      </div> : null}
      {truncated ? (
        <Tip content={t({ ko: '최대 출력 토큰에 닿아서 답변이 여기서 끊겼어. 컨텍스트에서 한도를 올릴 수 있어.', en: 'The reply hit the max output tokens. Raise the cap under Context.' })} side="bottom" align="start">
          <p tabIndex={0} className="flex w-fit cursor-help items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
            <Scissors className="size-3" aria-hidden />{t({ ko: '길이 제한에서 잘림', en: 'Cut at the length limit' })}
          </p>
        </Tip>
      ) : null}
      {loopCut ? (
        <Tip content={t({ ko: '모델이 같은 걸 계속 반복해서 거기서 끊고 반복한 부분은 지웠어.', en: 'The model kept repeating itself, so the reply was stopped there and the loop removed.' })} side="bottom" align="start">
          <p tabIndex={0} className="flex w-fit cursor-help items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
            <Repeat className="size-3" aria-hidden />{t({ ko: '반복이라 끊음', en: 'Stopped a loop' })}
          </p>
        </Tip>
      ) : null}
      {toolLimited ? (
        <Tip content={t({ ko: '도구 호출 반복 한도에 닿아서 여기서 멈췄어. 한 일은 남아 있고, "계속"이라고 하면 이어서 해. 한도는 설정 › 채팅 › 도구 사용에서 바꿔.', en: 'The reply reached the tool round limit and stopped here. What it did stays; say "continue" to go on. Change the limit under Settings › Chat › Tool use.' })} side="bottom" align="start">
          <p tabIndex={0} className="flex w-fit cursor-help items-center gap-1 rounded-sm text-xs text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
            <Wrench className="size-3" aria-hidden />{t({ ko: '도구 한도에서 멈춤', en: 'Stopped at the tool limit' })}
          </p>
        </Tip>
      ) : null}
    </div>
  ) : null

  if (!hasCast) {
    return row('own', speaker, speaker?.engine ?? 'llm', ownExtra, ownParts, footer)
  }

  return (
    <div className="space-y-5">
      {showOwnRow ? row('own', speaker, speaker?.engine ?? 'llm', ownExtra, ownParts) : null}
      {/* A reply of cast lines alone keeps its lore key on the first name line it has. */}
      {castSegments.map((segment, index) => row(`cast-${index}`, segment.speaker ?? speaker, segment.speaker ? 'llm' : speaker?.engine ?? 'llm', index === 0 && !showOwnRow ? ownExtra : null, markdown(segment.text)))}
      {footer}
    </div>
  )
})

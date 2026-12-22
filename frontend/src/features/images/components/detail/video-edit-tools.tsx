import { lazy, Suspense, useEffect, useEffectEvent, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArrowRightFromLine, ArrowRightToLine, Camera, Combine, Save, Scissors, X } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import { IconButton } from '@/components/ui/icon-button'
import { Panel } from '@/components/ui/panel'
import { Slider } from '@/components/ui/slider'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { getImageListDisplayName } from '@/features/images/components/image-list/image-list-utils'
import { ProgressCard } from '@/features/item-tools/progress-card'
import { useI18n } from '@/i18n'
import { FILES_QUERY_KEY, getStoredFile } from '@/lib/api-files'
import { GROUPS_HIERARCHY_ALL_QUERY_KEY } from '@/lib/api-groups'
import { startMediaEdit, type MediaEditInput, type MediaEditResult } from '@/lib/api-media-edit'
import { getErrorMessage } from '@/lib/error-message'
import { openDialogs } from '@/lib/keyboard-shortcut'
import { runtimeJobQueryKey, useRuntimeJob } from '@/lib/use-runtime-job'
import { cn } from '@/lib/utils'
import type { ImageRecord } from '@/types/image'
import type { RuntimeJobRecord } from '@/types/runtime-job'

const VideoJoinDialog = lazy(() => import('./video-join-dialog').then((module) => ({ default: module.VideoJoinDialog })))

const EDIT_TEXT = {
  save_video_frame: {
    label: { ko: '이 장면 저장', en: 'Save this frame' },
    done: { ko: '장면을 저장했어.', en: 'Saved the frame.' },
    failed: { ko: '장면을 저장하지 못했어.', en: 'Could not save the frame.' },
  },
  clip_video: {
    label: { ko: '자르기', en: 'Trim' },
    done: { ko: '자른 영상을 저장했어.', en: 'Saved the trimmed video.' },
    failed: { ko: '영상을 자르지 못했어.', en: 'Could not trim the video.' },
  },
  join_videos: {
    label: { ko: '이어 붙이기', en: 'Join' },
    done: { ko: '이어 붙인 영상을 저장했어.', en: 'Saved the joined video.' },
    failed: { ko: '영상을 이어 붙이지 못했어.', en: 'Could not join the videos.' },
  },
}

/** Trimmed into their own format; the server cannot tell or write every other one, so those become mp4. */
const KEPT_TYPES = ['video/mp4', 'video/webm', 'video/quicktime']

function showAt(video: HTMLVideoElement, seconds: number) {
  video.pause()
  video.currentTime = seconds
}

/** 1:02.35 */
function formatTime(seconds: number) {
  const hundredths = Math.round(seconds * 100)
  return `${Math.floor(hundredths / 6000)}:${((hundredths % 6000) / 100).toFixed(2).padStart(5, '0')}`
}

/**
 * Save the frame on screen, trim the video or join others to it. Every result is a new item: a library video's in its
 * library group, a 파일함 video's in its own folder. `openPage` leads to it.
 */
export function VideoEditTools({ image, video, openPage }: { image: ImageRecord; video: HTMLVideoElement; openPage: (to: string) => void }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  // The wallpaper's chat panel opens the same viewer: going to another page would replace the wallpaper.
  const onWallpaper = useLocation().pathname === '/wallpaper/runtime'
  const { canCreateImageCopies, canEditImages } = useImagePermissions()
  const { canBrowseLibrary } = useAttachAccess()
  const panelRef = useRef<HTMLDivElement | null>(null)
  /** Start and end of the part to keep; null: the trim row is closed. */
  const [range, setRange] = useState<[number, number] | null>(null)
  const [joining, setJoining] = useState(false)
  const trimming = range !== null
  // A private chat attachment (another scope) is not in the 파일함.
  const fileId = image.detail_scope_key === 'file-store' ? image.stored_file_id : null
  const source = image.composite_hash ?? (fileId ? `file:${fileId}` : null)

  const edit = useMutation({
    mutationFn: async (input: MediaEditInput) => startMediaEdit(input, fileId ? { parentId: (await getStoredFile(fileId)).parentId } : undefined),
    onSuccess: (job, { operation }) => {
      queryClient.setQueryData(runtimeJobQueryKey(job.jobId), job)
      showSnackbar({ key: cardKey(job.jobId), message: '', content: <VideoEditCard jobId={job.jobId} operation={operation} openPage={onWallpaper ? undefined : openPage} />, durationMs: null })
    },
    onError: (error, { operation }) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t(EDIT_TEXT[operation].failed)) }),
  })

  /** Opens or closes the trim row; the focus stays on the panel while its buttons change. */
  const showTrim = (next: [number, number] | null) => {
    panelRef.current?.focus({ preventScroll: true })
    setRange(next)
  }
  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || (event.target instanceof Element && event.target.closest('[data-chat-dock]'))) return
    const top = openDialogs().at(-1)
    if (top && !top.contains(panelRef.current)) return
    event.preventDefault()
    showTrim(null)
  })

  useEffect(() => {
    if (!trimming) return
    // Capture phase: the trim row takes Escape before the viewer (close) and the detail page (back), whose listeners were added earlier.
    const listener = (event: KeyboardEvent) => handleEscape(event)
    window.addEventListener('keydown', listener, true)
    return () => window.removeEventListener('keydown', listener, true)
  }, [trimming])

  if (!source || !(fileId ? canEditImages : canCreateImageCopies)) return null

  const trim = ([startSeconds, endSeconds]: [number, number]) => edit.mutate(
    { operation: 'clip_video', source, startSeconds, endSeconds, format: KEPT_TYPES.includes(image.mime_type ?? '') ? undefined : 'mp4' },
    { onSuccess: () => showTrim(null) },
  )
  // The viewer steps to the next item on these.
  const keepArrowKeys = (event: ReactKeyboardEvent) => {
    if (event.key.startsWith('Arrow')) event.stopPropagation()
  }
  const button = { size: 'icon-sm', variant: 'ghost', tooltipSide: 'top' } as const

  return (
    <>
      <Panel
        ref={panelRef}
        tone="high"
        treatment="floating"
        padding="toolbar"
        role="group"
        aria-label={t({ ko: '영상 도구', en: 'Video tools' })}
        tabIndex={-1}
        className={cn('pointer-events-auto flex max-w-full flex-wrap items-center gap-1', trimming && 'w-full')}
        onPointerDown={(event) => event.stopPropagation()}
        onKeyDown={range ? keepArrowKeys : undefined}
      >
        {range ? (
          <>
            <Slider
              className="mx-2 h-8 w-auto min-w-40 flex-1"
              max={video.duration}
              step={0.05}
              minStepsBetweenThumbs={1}
              value={range}
              thumbLabels={[t({ ko: '시작', en: 'Start' }), t({ ko: '끝', en: 'End' })]}
              onValueChange={([start, end]) => {
                showAt(video, start === range[0] ? end : start)
                setRange([start, end])
              }}
            />
            <div className="flex flex-wrap items-center gap-1">
              <IconButton {...button} label={t({ ko: '여기부터', en: 'Start here' })} onClick={() => setRange([video.currentTime, video.currentTime < range[1] ? range[1] : video.duration])}><ArrowRightFromLine /></IconButton>
              <IconButton {...button} label={t({ ko: '여기까지', en: 'End here' })} onClick={() => setRange([video.currentTime > range[0] ? range[0] : 0, video.currentTime])}><ArrowRightToLine /></IconButton>
              <span className="px-1 text-xs whitespace-nowrap tabular-nums">{formatTime(range[0])} – {formatTime(range[1])}</span>
              <IconButton {...button} label={t({ ko: '저장', en: 'Save' })} disabled={edit.isPending || range[1] <= range[0]} onClick={() => trim(range)}><Save /></IconButton>
              <IconButton {...button} label={t({ ko: '닫기', en: 'Close' })} onClick={() => showTrim(null)}><X /></IconButton>
            </div>
          </>
        ) : (
          <>
            <IconButton {...button} label={t(EDIT_TEXT.save_video_frame.label)} disabled={edit.isPending} onClick={() => edit.mutate({ operation: 'save_video_frame', source, seconds: video.currentTime })}><Camera /></IconButton>
            <IconButton {...button} label={t(EDIT_TEXT.clip_video.label)} disabled={!Number.isFinite(video.duration)} onClick={() => showTrim([0, video.duration])}><Scissors /></IconButton>
            {canBrowseLibrary ? <IconButton {...button} label={t(EDIT_TEXT.join_videos.label)} onClick={() => setJoining(true)}><Combine /></IconButton> : null}
          </>
        )}
      </Panel>
      {joining ? (
        <Suspense fallback={null}>
          <VideoJoinDialog
            first={{ source, name: getImageListDisplayName(image) }}
            saving={edit.isPending}
            onJoin={(sources) => edit.mutate({ operation: 'join_videos', sources }, { onSuccess: () => setJoining(false) })}
            onClose={() => setJoining(false)}
          />
        </Suspense>
      ) : null}
    </>
  )
}

const cardKey = (jobId: string) => `media-edit:${jobId}`

/** Rendered in the snackbar stack, so the job is followed to its end when the viewer goes on to the next item or closes. */
function VideoEditCard({ jobId, operation, openPage }: { jobId: string; operation: MediaEditInput['operation']; openPage?: (to: string) => void }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const permissionKeys = useAuthStatusQuery().data?.permissionKeys
  const text = EDIT_TEXT[operation]
  const key = cardKey(jobId)

  const finish = ({ status, result }: RuntimeJobRecord<MediaEditResult>) => {
    const file = result?.files?.[0]
    const groupId = result?.saved.length ? result.groupId : null
    if (status === 'cancelled') {
      showSnackbar({ key, message: t({ ko: '작업을 취소했어.', en: 'Cancelled the job.' }) })
    } else if (file) {
      void queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })
      showSnackbar({
        key,
        message: t(text.done),
        action: openPage && hasAuthPermission(permissionKeys, 'page.files.view') ? { label: t({ ko: '열기', en: 'Open' }), onClick: () => openPage(`/files?file=${encodeURIComponent(file.fileId)}`) } : undefined,
      })
    } else if (groupId !== null) {
      void Promise.all([GROUPS_HIERARCHY_ALL_QUERY_KEY, ['group-detail', 'custom', groupId], ['group-images', 'custom', groupId]].map((queryKey) => queryClient.invalidateQueries({ queryKey })))
      showSnackbar({
        key,
        message: t(text.done),
        // The new item answers 404 until its post-processing is done; its group is there at once.
        action: openPage && hasAuthPermission(permissionKeys, 'page.groups.view') ? { label: t({ ko: '그룹 열기', en: 'Open group' }), onClick: () => openPage(`/groups/${groupId}`) } : undefined,
      })
    } else {
      // The job's own reasons are English and written for the MCP tools.
      showSnackbar({ key, tone: 'error', message: t(text.failed) })
    }
  }

  const { job, cancel, isCancelling } = useRuntimeJob<MediaEditResult>(jobId, { onCompleted: finish, onFailed: finish, onCancelled: finish })
  const { processed, total } = job?.progress ?? { processed: 0, total: 0 }

  return (
    <ProgressCard
      label={t(text.label)}
      processed={processed}
      total={total > 1 ? total : 0}
      isStopping={isCancelling || job?.cancelRequested === true}
      onCancel={() => void cancel().catch((error: unknown) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '작업을 취소하지 못했어.', en: 'Could not cancel the job.' })) }))}
    />
  )
}

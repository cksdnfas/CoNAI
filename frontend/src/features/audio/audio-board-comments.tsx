import { useRef } from 'react'
import { MessageSquare } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { LoadingState } from '@/components/ui/loading-state'
import { useI18n } from '@/i18n'
import type { AudioFeedComment } from '@/lib/api-audio-board'
import { cn } from '@/lib/utils'
import { AudioBoardDetail, CommentStatus, CompletionNote } from './audio-board-detail'
import { AudioBoardList } from './audio-board-list'
import type { AudioBoardViewProps } from './audio-board-rows'
import { localDay, useDayLabel } from './audio-dates'
import { AudioPlayButton, formatClock } from './audio-playback'
import { audioPlayer } from './audio-player'
import { shortcutLabel, useAudioShortcuts } from './audio-shortcuts'
import { useAudioBoardKeys, type useAudioFeed } from './use-audio-board'

const COLUMNS = 'grid grid-cols-[2.25rem_minmax(0,1fr)_2.25rem] items-center gap-x-3 px-1 @3xl:grid-cols-[2.25rem_minmax(0,1fr)_15rem_7.5rem_2.25rem]'

type Entry = { key: string; heading: string; count: number } | { key: string; comment: AudioFeedComment }

/** Comments across tasks: open ones, then handled ones; a row expands its task. */
export function AudioBoardComments({ pending, completed, cursor, setCursor, canEdit, showProject, actions, menu, onPlayKey, onFollow, onComment }: AudioBoardViewProps & {
  pending: ReturnType<typeof useAudioFeed>
  completed: ReturnType<typeof useAudioFeed>
}) {
  const { t, formatDate } = useI18n()
  const dayLabel = useDayLabel()
  const shortcuts = useAudioShortcuts()
  const open = pending.data?.pages.flatMap((page) => page.items) ?? []
  // Handled ones follow the last open one, so they wait until those are all loaded.
  const handled = pending.hasNextPage ? [] : completed.data?.pages.flatMap((page) => page.items) ?? []
  const counts = pending.data?.pages[0]?.counts
  const comments = [...open, ...handled]
  const entries: Entry[] = [
    ...(open.length ? [{ key: 'pending', heading: t({ ko: '미처리', en: 'Open' }), count: counts?.pending ?? open.length }] : []),
    ...open.map((comment) => ({ key: comment.id, comment })),
    ...(handled.length ? [{ key: 'completed', heading: t({ ko: '처리됨', en: 'Handled' }), count: counts?.completed ?? handled.length }] : []),
    ...handled.map((comment) => ({ key: comment.id, comment })),
  ]

  const index = comments.findIndex((comment) => comment.id === cursor.active)
  const current = comments[index]
  /** The comment last played: another one on the same take starts from its own position. */
  const played = useRef<string | null>(null)
  const playFrom = (comment: AudioFeedComment, restart = false) => {
    const { candidate, candidate_id: takeId, position_seconds: seconds } = comment
    if (!candidate) return
    // A deleted take's comment plays the task's current one, where its position means nothing.
    const start = candidate.id === takeId ? seconds ?? 0 : 0
    const { key, currentTime, duration } = audioPlayer.state
    const again = !restart && played.current === comment.id && key === candidate.id
    played.current = comment.id
    if (again) audioPlayer.toggle(candidate.id, currentTime < duration ? {} : { start })
    else audioPlayer.play(candidate.id, { start })
  }
  const step = (by: number, expanded = cursor.open) => {
    const next = comments[index < 0 ? 0 : index + by]
    if (next) onFollow(() => playFrom(next, true))
    setCursor({ active: next?.id ?? cursor.active, open: expanded })
  }
  useAudioBoardKeys({
    onMove: step,
    onPlay: () => onPlayKey(null, () => {
      const comment = current ?? comments[0]
      if (!comment) return
      setCursor({ ...cursor, active: comment.id })
      playFrom(comment)
    }),
    onConfirm: () => {
      if (current && canEdit && current.status === 'pending') void actions.setCommentStatus(current, 'completed')
      step(1, null)
    },
    onComment: () => { if (current) onComment({ key: current.id, groupId: current.group_id, item: null }) },
    onUndo: actions.undo,
  })
  const loadMore = () => {
    const feed = pending.hasNextPage ? pending : completed
    if (feed.hasNextPage && !feed.isFetching && !feed.isFetchNextPageError) void feed.fetchNextPage()
  }

  const failed = [pending, completed].find((feed) => feed.isError && (!feed.data || feed.isFetchNextPageError))
  const failure = failed ? <ErrorState size={failed.isFetchNextPageError ? 'compact' : 'default'} title={t({ ko: '코멘트를 불러오지 못했어', en: 'Could not load comments' })} error={failed.error}
    onRetry={() => void (failed.isFetchNextPageError ? failed.fetchNextPage() : failed.refetch())} isRetrying={failed.isFetching} /> : null
  if (failure && (!pending.data || !comments.length)) return failure
  if (pending.isPending || completed.isPending) return <LoadingState />
  if (!comments.length) return <EmptyState icon={MessageSquare} title={t({ ko: '코멘트가 없어', en: 'No comments' })} />
  return (
    <div className="@container">
      <AudioBoardList entries={entries} activeKey={cursor.active} busy={pending.isPlaceholderData} onEnd={loadMore}>
        {(entry) => {
          if ('heading' in entry) return (
            <div className="flex min-h-14 items-end gap-2 border-b border-line px-1 pb-1.5">
              <h2 className="text-base font-semibold">{entry.heading}</h2>
              <span className="text-xs leading-6 text-muted-foreground tabular-nums">{entry.count}</span>
            </div>
          )
          const { comment } = entry
          const expanded = cursor.open?.key === comment.id
          const toggle = () => setCursor({ active: comment.id, open: expanded ? null : { key: comment.id, groupId: comment.group_id, item: null } })
          const where = [showProject ? comment.project_name : null, comment.group_name, comment.position_seconds !== null ? formatClock(comment.position_seconds) : null].filter(Boolean).join(' · ')
          return (
            <div className={cn('border-b border-line', expanded && 'bg-fill/60')}>
              <div data-board-row={comment.id} onClick={toggle} onFocus={() => { if (cursor.active !== comment.id) setCursor({ ...cursor, active: comment.id }) }}
                className={cn(COLUMNS, 'min-h-16 scroll-mt-44 scroll-mb-8 cursor-pointer gap-y-1 py-2 transition-colors hover:bg-fill/60', cursor.active === comment.id && 'bg-fill/60 shadow-nav-active')}>
                <CommentStatus comment={comment} canEdit={canEdit} shortcut={comment.status === 'pending' ? shortcutLabel(shortcuts.select) : undefined} actions={actions} />
                <div role="button" tabIndex={0} aria-expanded={expanded} className="min-w-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); toggle() } }}>
                  <p className={cn('line-clamp-3 text-sm break-words whitespace-pre-wrap', comment.status === 'completed' && 'text-muted-foreground')}>{comment.text}</p>
                  <CompletionNote comment={comment} />
                </div>
                <div className="order-last col-span-2 col-start-2 flex min-w-0 items-center gap-3 text-xs text-muted-foreground tabular-nums @3xl:contents">
                  <span className="truncate" title={where}>{where}</span>
                  <span className="shrink-0">{dayLabel(localDay(comment.created_at))} {formatDate(comment.created_at, { hour: 'numeric', minute: '2-digit' })}</span>
                </div>
                {comment.candidate
                  ? <AudioPlayButton size="icon" id={comment.candidate.id} name={comment.group_name} shortcut={shortcutLabel(shortcuts.play)} onToggle={() => { setCursor({ ...cursor, active: comment.id }); playFrom(comment) }} />
                  : <span />}
              </div>
              {expanded ? <AudioBoardDetail groupId={comment.group_id} canEdit={canEdit} actions={actions} menu={(take) => menu(take, comment.group_id)} /> : null}
            </div>
          )
        }}
      </AudioBoardList>
      {failure}
    </div>
  )
}

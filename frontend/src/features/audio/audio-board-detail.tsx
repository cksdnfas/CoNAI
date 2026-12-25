import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Circle, CircleCheck, CircleDot, SendHorizontal } from 'lucide-react'
import { ActionContextMenu, type ActionMenuEntry } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { LoadingState } from '@/components/ui/loading-state'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY, createAudioComment, listAudioComments, type AudioCandidate, type AudioComment } from '@/lib/api-audio'
import { cn } from '@/lib/utils'
import { localDay, useDayLabel } from './audio-dates'
import { AudioPlayButton, AudioSeek, formatClock } from './audio-playback'
import { audioPlayer, useAudioPlayerFor } from './audio-player'
import type { AudioBoardActions } from './use-audio-board'
import { useAudioTakes } from './use-audio-work'

export const BOARD_COMMENT_INPUT = 'audio-board-comment'

interface CommentDraft { text: string; at: { id: string; seconds: number } | null }
/** Unsent text per account and task: the list drops an expanded row that scrolls far away. */
const drafts = new Map<string, CommentDraft>()

/** Current / total while loaded, else the length. */
export function TakeLength({ id, duration }: { id: string; duration: number | null }) {
  const player = useAudioPlayerFor(id)
  const total = player.duration || duration
  return (
    // As wide as both times, so the waveform beside it keeps its width under a drag.
    <span className="min-w-22 shrink-0 text-right text-xs text-muted-foreground tabular-nums">
      {player.key === id ? `${formatClock(player.currentTime)} / ` : null}{total ? formatClock(total) : '–'}
    </span>
  )
}

/** Open ↔ handled circle of one comment. */
export function CommentStatus({ comment, canEdit, shortcut, actions }: { comment: AudioComment; canEdit: boolean; shortcut?: string; actions: AudioBoardActions }) {
  const { t } = useI18n()
  const completed = comment.status === 'completed'
  return (
    <IconButton variant="ghost" size="icon-sm" disabled={!canEdit} aria-pressed={completed}
      label={`${comment.text.slice(0, 40)} · ${completed ? t({ ko: '미처리로 되돌리기', en: 'Mark as open' }) : t({ ko: '처리됨으로 표시', en: 'Mark as handled' })}${shortcut ? ` (${shortcut})` : ''}`}
      onClick={(event) => { event.stopPropagation(); void actions.setCommentStatus(comment, completed ? 'pending' : 'completed') }}>
      {completed ? <CircleCheck className="text-success" /> : <Circle />}
    </IconButton>
  )
}

export function CompletionNote({ comment }: { comment: AudioComment }) {
  return comment.status === 'completed' && comment.completion_note
    ? <p className="text-xs break-words whitespace-pre-wrap text-muted-foreground">{comment.completed_by === 'ai' ? 'AI: ' : ''}{comment.completion_note}</p>
    : null
}

/** A task expanded in place: its takes with the adopted one marked, and its comments. */
export function AudioBoardDetail({ groupId, canEdit, actions, menu }: {
  groupId: string
  canEdit: boolean
  actions: AudioBoardActions
  menu: (take: AudioCandidate) => ActionMenuEntry[]
}) {
  const { t, formatDate } = useI18n()
  const dayLabel = useDayLabel()
  const takesQuery = useAudioTakes(groupId)
  const takes = takesQuery.data?.pages.flatMap((page) => page.items) ?? []
  const adopted = takes.filter((take) => take.review === 'selected')
  const reason = adopted.find((take) => take.reviewed_by === 'ai' && take.review_reason)?.review_reason
  const commentsQuery = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'comments', groupId, 'board'],
    queryFn: () => listAudioComments(groupId, null, 0, 200),
  })
  const comments = [...commentsQuery.data ?? []].sort((a, b) => Number(a.status === 'completed') - Number(b.status === 'completed'))
  const draftKey = `${useAuthStatusQuery().data?.accountId ?? 'bootstrap'}:${groupId}`
  const [draft, setDraftState] = useState<CommentDraft>(() => drafts.get(draftKey) ?? { text: '', at: null })
  const [sending, setSending] = useState(false)
  const setDraft = (next: CommentDraft) => {
    setDraftState(next)
    if (next.text) drafts.set(draftKey, next)
    else drafts.delete(draftKey)
  }
  /** The take being listened to and where: playing, or paused midway. */
  const heardAt = () => {
    const { key, playing, currentTime, duration } = audioPlayer.state
    const id = takes.find((take) => take.id === key)?.id
    return id && (playing || (currentTime > 0 && currentTime < duration)) ? { id, seconds: currentTime } : null
  }
  const send = async () => {
    const text = draft.text.trim()
    if (!text || sending) return
    setSending(true)
    try {
      await createAudioComment(groupId, { text, ...(draft.at ? { candidate_id: draft.at.id, position_seconds: draft.at.seconds } : {}) })
      // Text typed during the request stays.
      setDraftState((current) => current.text === draft.text ? { text: '', at: null } : current)
      if (drafts.get(draftKey)?.text === draft.text) drafts.delete(draftKey)
      actions.refresh()
    } catch (error) {
      actions.fail(error)
    }
    setSending(false)
  }

  return (
    <div className="grid gap-x-8 gap-y-4 px-2 pt-1 pb-4 @3xl:grid-cols-[minmax(0,1fr)_22rem] @3xl:pl-13">
      <section className="min-w-0">
        <h3 className="flex min-h-8 min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0 font-semibold">{t({ ko: '후보', en: 'Takes' })}</span>
          {reason ? <span className="min-w-0 truncate" title={reason}>· AI: {reason}</span> : null}
        </h3>
        {takesQuery.isPending ? <LoadingState /> : takesQuery.isError ? <ErrorState error={takesQuery.error} onRetry={() => void takesQuery.refetch()} /> : null}
        <div className="ring-room-scroll max-h-96 overflow-y-auto">
          {takes.map((take) => {
            const picked = take.review === 'selected'
            return (
              <ActionContextMenu key={take.id} entries={() => menu(take)}>
                <div className="flex min-h-11 items-center gap-2 [-webkit-touch-callout:none]">
                  <IconButton variant="ghost" size="icon-sm" disabled={!canEdit} aria-pressed={picked} label={`${take.name} ${picked ? t({ ko: '채택됨', en: 'adopted' }) : t({ ko: '채택', en: 'Adopt' })}`}
                    onClick={() => { if (!picked || adopted.length > 1) void actions.adopt(take) }}>
                    {picked ? <CircleDot className="text-success" /> : <Circle />}
                  </IconButton>
                  <AudioPlayButton id={take.id} name={take.name} />
                  <AudioSeek id={take.id} fileHash={take.file_hash} size={take.file.size} duration={take.file.duration} className="min-w-0 flex-1" />
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{take.file.duration ? formatClock(take.file.duration) : '–'}</span>
                </div>
              </ActionContextMenu>
            )
          })}
          {takesQuery.hasNextPage ? <Button size="compact" variant="ghost" disabled={takesQuery.isFetchingNextPage} onClick={() => void takesQuery.fetchNextPage()}>{t({ ko: '후보 더 보기', en: 'Load more takes' })}</Button> : null}
        </div>
      </section>
      <section className="min-w-0">
        <h3 className="flex min-h-8 items-center text-xs font-semibold text-muted-foreground">{t({ ko: '코멘트', en: 'Comments' })}</h3>
        {commentsQuery.isError ? <ErrorState error={commentsQuery.error} onRetry={() => void commentsQuery.refetch()} /> : null}
        <ul className="ring-room-scroll max-h-96 overflow-y-auto">
          {comments.map((comment) => {
            const { candidate_id: takeId, position_seconds: seconds } = comment
            const take = takes.find((entry) => entry.id === takeId)
            return (
              <li key={comment.id} className="flex items-start gap-1.5 pb-2">
                <CommentStatus comment={comment} canEdit={canEdit} actions={actions} />
                <div className="min-w-0 flex-1 pt-1.5">
                  <p className={cn('text-sm break-words whitespace-pre-wrap', comment.status === 'completed' && 'text-muted-foreground')}>{comment.text}</p>
                  <CompletionNote comment={comment} />
                  <p className="flex min-h-6 flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground tabular-nums">
                    {seconds !== null ? <Button variant="subtle" size="xs" disabled={!take} title={take?.name} onClick={() => take && audioPlayer.seekOrPlay(take.id, seconds)}>{formatClock(seconds)}</Button> : null}
                    {dayLabel(localDay(comment.created_at))} {formatDate(comment.created_at, { hour: 'numeric', minute: '2-digit' })}
                  </p>
                </div>
              </li>
            )
          })}
        </ul>
        {canEdit ? (
          <div className="flex items-center gap-1">
            <Input id={BOARD_COMMENT_INPUT} className="min-w-0 flex-1" maxLength={4000} placeholder={t({ ko: '코멘트', en: 'Comment' })} aria-label={t({ ko: '코멘트', en: 'Comment' })} value={draft.text}
              // The moment a comment is about is where the sound stood when typing began.
              onChange={(event) => setDraft({ text: event.target.value, at: !event.target.value ? null : draft.text ? draft.at : heardAt() })}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') { event.preventDefault(); void send() }
                if (event.key === 'Escape') event.currentTarget.blur()
              }} />
            {draft.at ? <span className="text-xs text-muted-foreground tabular-nums">{formatClock(draft.at.seconds)}</span> : null}
            <IconButton variant="ghost" size="icon-sm" disabled={sending || !draft.text.trim()} label={t({ ko: '남기기 (Enter)', en: 'Post (Enter)' })} onClick={() => void send()}><SendHorizontal /></IconButton>
          </div>
        ) : null}
      </section>
    </div>
  )
}

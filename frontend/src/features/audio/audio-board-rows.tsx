import { useState } from 'react'
import { CheckCheck, Circle, CircleCheck, Headphones, MessageSquare } from 'lucide-react'
import { ActionContextMenu, type ActionMenuEntry } from '@/components/ui/action-menu'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { LoadingState } from '@/components/ui/loading-state'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import type { AudioCandidate } from '@/lib/api-audio'
import { listAudioBoard, type AudioBoardFilters, type AudioBoardItem } from '@/lib/api-audio-board'
import { cn } from '@/lib/utils'
import { AudioBoardDetail, TakeLength } from './audio-board-detail'
import { AudioBoardList } from './audio-board-list'
import { localDay, useDayLabel } from './audio-dates'
import { AudioPlayButton, AudioSeek } from './audio-playback'
import { audioPlayer } from './audio-player'
import { shortcutLabel, useAudioShortcuts } from './audio-shortcuts'
import { boardItems, useAudioBoardKeys, type AudioBoardActions, type AudioBoardCursor, type useAudioBoard } from './use-audio-board'

export interface AudioBoardViewProps {
  cursor: AudioBoardCursor
  setCursor: (next: AudioBoardCursor) => void
  canEdit: boolean
  /** With every project listed, a row names its own. */
  showProject: boolean
  actions: AudioBoardActions
  menu: (take: Pick<AudioCandidate, 'id' | 'name' | 'review'>, groupId: string) => ActionMenuEntry[]
  /** Space: pause what plays here, else play the row in hand. */
  onPlayKey: (groupId: string | null, play: () => void) => void
  /** Start the next row only while a sound of this page plays. */
  onFollow: (play: () => void) => void
  onComment: (open: NonNullable<AudioBoardCursor['open']>) => void
}

// The waveform and length take a line of their own until everything fits on one (the list's own width, not the screen's).
const COLUMNS = 'grid grid-cols-[2.25rem_minmax(0,1fr)_auto_2.25rem] items-center gap-x-3 px-1 @3xl:grid-cols-[2.25rem_13rem_minmax(0,1fr)_7.5rem_4rem_2.25rem]'

const dayOf = (item: AudioBoardItem) => item.date ? localDay(item.date) : null
const unconfirmedTakes = (item: AudioBoardItem) => item.selected.filter((take) => !take.confirmed_at).map((take) => ({ candidate_id: take.id, revision: take.revision }))
/** The server's order: newest date first, undated last, then by id. */
const sortsAfter = (a: AudioBoardItem, b: AudioBoardItem) => (a.date ?? '') === (b.date ?? '') ? a.group_id < b.group_id : (a.date ?? '') < (b.date ?? '')

type Entry =
  | { key: string; kind: 'day'; day: string | null; items: AudioBoardItem[]; whole: boolean }
  | { key: string; kind: 'row'; item: AudioBoardItem }

export function AudioBoardRows({ board, filters, cursor, setCursor, canEdit, showProject, actions, menu, onPlayKey, onFollow, onComment }: AudioBoardViewProps & {
  board: ReturnType<typeof useAudioBoard>
  filters: AudioBoardFilters
}) {
  const { t } = useI18n()
  const dayLabel = useDayLabel()
  const shortcuts = useAudioShortcuts()
  const [confirmingDay, setConfirmingDay] = useState(false)
  const items = boardItems(board.data)
  const kept = cursor.open?.item
  // Rows of the last project stay up while the next one loads; one of those is never carried over.
  if (kept && (!filters.project_id || kept.project_id === filters.project_id) && !items.some((item) => item.group_id === kept.group_id)) {
    const at = items.findIndex((item) => sortsAfter(item, kept))
    items.splice(at < 0 ? items.length : at, 0, kept)
  }

  const days: Array<{ day: string | null; items: AudioBoardItem[] }> = []
  for (const item of items) {
    const day = dayOf(item)
    const last = days.at(-1)
    if (last && last.day === day) last.items.push(item)
    else days.push({ day, items: [item] })
  }
  const entries = days.flatMap<Entry>((group, index) => [
    { key: `day:${group.day}`, kind: 'day', ...group, whole: index < days.length - 1 || !board.hasNextPage },
    ...group.items.map((item): Entry => ({ key: item.group_id, kind: 'row', item })),
  ])

  const index = items.findIndex((item) => item.group_id === cursor.active)
  const current = items[index]
  const toggleOpen = (item: AudioBoardItem) => setCursor({
    active: item.group_id,
    open: cursor.open?.key === item.group_id ? null : { key: item.group_id, groupId: item.group_id, item },
  })
  const step = (by: number, open = cursor.open) => {
    const next = items[index < 0 ? 0 : index + by]
    if (next) onFollow(() => audioPlayer.play(next.take.id, { start: 0 }))
    setCursor({ active: next?.group_id ?? cursor.active, open })
  }
  const setConfirmed = (item: AudioBoardItem, confirmed: boolean) => actions.confirm(
    item.group_id,
    confirmed ? unconfirmedTakes(item) : item.selected.map((take) => ({ candidate_id: take.id, revision: take.revision })),
    confirmed,
    () => confirmed ? t({ ko: '{name} · 확인', en: '{name} · Confirmed' }, { name: item.group_name }) : t({ ko: '{name} · 확인 취소', en: '{name} · Unconfirmed' }, { name: item.group_name }),
  )
  useAudioBoardKeys({
    onMove: step,
    onPlay: () => onPlayKey(current?.group_id ?? null, () => {
      const item = current ?? items[0]
      if (!item) return
      setCursor({ ...cursor, active: item.group_id })
      audioPlayer.toggle(item.take.id)
    }),
    onConfirm: () => {
      if (current && canEdit && unconfirmedTakes(current).length) void setConfirmed(current, true)
      step(1, null)
    },
    onComment: () => { if (current) onComment({ key: current.group_id, groupId: current.group_id, item: current }) },
    onUndo: actions.undo,
  })

  const confirmDay = async (day: string | null) => {
    if (confirmingDay) return
    setConfirmingDay(true)
    try {
      const loaded = [...items]
      let next = board.data?.pages.at(-1)?.next_cursor ?? null
      while (next && dayOf(loaded[loaded.length - 1]) === day) {
        const page = await listAudioBoard(filters, next)
        loaded.push(...page.items)
        next = page.next_cursor
      }
      const takes = loaded.filter((item) => dayOf(item) === day).flatMap(unconfirmedTakes)
      if (takes.length) await actions.confirm(`day:${day}`, takes, true, (count) => t({ ko: '{day} · {count}개 확인', en: '{day} · {count} confirmed' }, { day: dayLabel(day), count }))
    } catch (error) {
      actions.fail(error)
    }
    setConfirmingDay(false)
  }

  if (board.isPending) return <LoadingState />
  if (board.isError && !items.length) return <ErrorState error={board.error} onRetry={() => void board.refetch()} isRetrying={board.isFetching} />
  if (!items.length) return <EmptyState icon={Headphones} title={t({ ko: '확인할 소리가 없어', en: 'Nothing to review' })} />
  return (
    <div className="@container">
      <div className={cn(COLUMNS, 'hidden min-h-8 border-b border-line text-xs text-muted-foreground @3xl:grid')}>
        <span className="col-start-2">{t({ ko: '이름', en: 'Name' })}</span>
        <span>{t({ ko: '파형', en: 'Waveform' })}</span>
        <span className="text-right">{t({ ko: '길이', en: 'Length' })}</span>
        <span className="text-center">{t({ ko: '코멘트', en: 'Comments' })}</span>
        <span className="text-center">{t({ ko: '확인', en: 'OK' })}</span>
      </div>
      <AudioBoardList entries={entries} activeKey={cursor.active} busy={board.isPlaceholderData}
        onEnd={() => { if (board.hasNextPage && !board.isFetching && !board.isFetchNextPageError) void board.fetchNextPage() }}>
        {(entry) => {
          if (entry.kind === 'day') {
            const left = entry.items.filter((item) => item.unconfirmed).length
            return (
              <div className="flex min-h-14 items-end gap-2 border-b border-line px-1 pb-1.5">
                <h2 className="text-base font-semibold">{dayLabel(entry.day)}</h2>
                <span className="mr-auto text-xs leading-6 text-muted-foreground tabular-nums">{entry.whole && left ? t({ ko: '{count}개 남음', en: '{count} left' }, { count: left }) : null}</span>
                {canEdit && (!entry.whole || entry.items.some((item) => unconfirmedTakes(item).length)) ? (
                  <IconButton variant="ghost" size="icon" disabled={confirmingDay || board.isPlaceholderData} label={t({ ko: '{day} 모두 확인', en: 'Confirm all of {day}' }, { day: dayLabel(entry.day) })} onClick={() => void confirmDay(entry.day)}><CheckCheck /></IconButton>
                ) : null}
              </div>
            )
          }
          const { item } = entry
          const { take } = item
          const open = cursor.open?.key === item.group_id
          const confirmed = !item.unconfirmed
          const comments = item.pending_comment_count || item.comment_count
          const activate = () => { if (cursor.active !== item.group_id) setCursor({ ...cursor, active: item.group_id }) }
          const listen = (seconds?: number) => { activate(); if (seconds === undefined) audioPlayer.toggle(take.id); else audioPlayer.seekOrPlay(take.id, seconds) }
          return (
            <div className={cn('border-b border-line', open && 'bg-fill/60')}>
              <ActionContextMenu entries={() => menu(take, item.group_id)}>
                <div data-board-row={item.group_id} onClick={() => toggleOpen(item)} onFocus={activate}
                  className={cn(COLUMNS, 'min-h-16 scroll-mt-44 scroll-mb-8 cursor-pointer gap-y-1 py-2 transition-colors [-webkit-touch-callout:none] hover:bg-fill/60', cursor.active === item.group_id && 'bg-fill/60 shadow-nav-active')}>
                  <AudioPlayButton size="icon" id={take.id} name={item.group_name} shortcut={shortcutLabel(shortcuts.play)} onToggle={() => listen()} />
                  <div role="button" tabIndex={0} aria-expanded={open} title={item.group_name}
                    className={cn('min-w-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring', confirmed && 'opacity-60')}
                    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); toggleOpen(item) } }}>
                    <p className="truncate text-sm font-semibold">{item.group_name}</p>
                    <p className="flex min-w-0 gap-1 text-xs text-muted-foreground">
                      <span className="truncate">{[showProject ? item.project_name : null, item.folder_name].filter(Boolean).join(' · ')}</span>
                      {item.selected_count ? null : <span className="shrink-0 text-warning">{showProject || item.folder_name ? '· ' : null}{t({ ko: '채택 없음', en: 'None adopted' })}</span>}
                    </p>
                  </div>
                  <div className="order-last col-span-3 col-start-2 flex min-w-0 items-center gap-3 @3xl:contents">
                    <AudioSeek id={take.id} fileHash={take.file_hash} size={take.size} duration={take.duration} onToggle={() => listen()} onSeek={listen} className={cn('min-w-0 flex-1 @3xl:h-9', confirmed && 'opacity-60')} />
                    <TakeLength id={take.id} duration={take.duration} />
                  </div>
                  <span className={cn('flex items-center justify-center gap-1 text-xs tabular-nums', item.pending_comment_count ? 'text-primary-text' : 'text-muted-foreground')}>
                    {comments ? <Tip content={t({ ko: '코멘트 (C)', en: 'Comment (C)' })}><span className="flex items-center gap-1"><MessageSquare className="size-3.5" aria-label={t({ ko: '코멘트', en: 'Comments' })} />{comments}</span></Tip> : null}
                  </span>
                  {item.selected_count ? (
                    <IconButton variant="ghost" size="icon" disabled={!canEdit} aria-pressed={confirmed}
                      label={`${item.group_name} ${confirmed ? t({ ko: '확인 취소', en: 'Take back' }) : `${t({ ko: '확인', en: 'Confirm' })} (${shortcutLabel(shortcuts.select)})`}`}
                      onClick={(event) => { event.stopPropagation(); void setConfirmed(item, !confirmed) }}>
                      {confirmed ? <CircleCheck className="size-5 text-success" /> : <Circle className="size-5" />}
                    </IconButton>
                  ) : <span />}
                </div>
              </ActionContextMenu>
              {open ? <AudioBoardDetail groupId={item.group_id} canEdit={canEdit} actions={actions} menu={(candidate) => menu(candidate, item.group_id)} /> : null}
            </div>
          )
        }}
      </AudioBoardList>
      {board.isFetchNextPageError ? <ErrorState size="compact" title={t({ ko: '다음 소리를 불러오지 못했어', en: 'Could not load more sounds' })} error={board.error} onRetry={() => void board.fetchNextPage()} isRetrying={board.isFetchingNextPage} /> : null}
    </div>
  )
}

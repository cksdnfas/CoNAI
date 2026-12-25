import { useEffect, useEffectEvent, useRef } from 'react'
import { keepPreviousData, useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY, setAudioCommentStatus, setAudioReview, type AudioCandidate, type AudioComment, type AudioCommentStatus, type AudioReview } from '@/lib/api-audio'
import {
  adoptAudioTake, confirmAudioAdoptions, listAudioBoard, listAudioFeedComments, undoAudioReviews,
  type AudioBoardFilters, type AudioBoardItem, type AudioBoardPage, type AudioBoardScope, type AudioTakeRevision,
} from '@/lib/api-audio-board'
import { getErrorMessage } from '@/lib/error-message'
import { normalizeShortcutKey, shortcutLabel, shouldIgnoreReviewKey, useAudioShortcuts } from './audio-shortcuts'

const ROWS_KEY = [AUDIO_QUERY_KEY, 'board', 'rows'] as const
const CONFIRM_LIMIT = 200

/** The row in hand and the one that is expanded; `key` is a task id, or a comment id in the comment list. */
export interface AudioBoardCursor {
  active: string | null
  /** `item` keeps an expanded task in place after a decision takes it off the unconfirmed list. */
  open: { key: string; groupId: string; item: AudioBoardItem | null } | null
}

export const boardItems = (data: InfiniteData<AudioBoardPage> | undefined) => data?.pages.flatMap((page) => page.items) ?? []

export function useAudioBoard(filters: AudioBoardFilters) {
  return useInfiniteQuery({
    queryKey: [...ROWS_KEY, filters],
    queryFn: ({ pageParam, signal }) => listAudioBoard(filters, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
  })
}

export function useAudioFeed(scope: AudioBoardScope, status: AudioCommentStatus, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [AUDIO_QUERY_KEY, 'board', 'comments', status, scope],
    queryFn: ({ pageParam, signal }) => listAudioFeedComments(scope, status, pageParam, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
    enabled,
  })
}

async function confirmAll(items: AudioTakeRevision[], confirmed: boolean, onPart: (part: Awaited<ReturnType<typeof confirmAudioAdoptions>>) => void) {
  for (let at = 0; at < items.length; at += CONFIRM_LIMIT) onPart(await confirmAudioAdoptions(items.slice(at, at + CONFIRM_LIMIT), confirmed))
}

/** `ids` are the takes or comments it puts back; a `partial` one can leave some of them out. */
interface AudioUndo { ids: Set<string>; partial?: boolean; run: () => Promise<unknown> }

/** Confirm, adopt, hold and comment status from the board, each with one undo (snackbar or U). */
export function useAudioBoardActions(rowOf: (groupId: string) => AudioBoardItem | null, onPatch: (change: (item: AudioBoardItem) => AudioBoardItem) => void) {
  const { t } = useI18n()
  const { showSnackbar, closeSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const shortcuts = useAudioShortcuts()
  const undos = useRef<AudioUndo[]>([])
  const busy = useRef(new Set<string>())

  const fail = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
  const refresh = () => void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY] })
  // Shown at once from the server's answer; the refetch behind it settles order and counts.
  const patch = (change: (item: AudioBoardItem) => AudioBoardItem) => {
    queryClient.setQueriesData<InfiniteData<AudioBoardPage>>({ queryKey: ROWS_KEY }, (data) => data && {
      ...data, pages: data.pages.map((page) => ({ ...page, items: page.items.map(change) })),
    })
    onPatch(change)
  }
  const skippedNotice = (count: number) => {
    if (count) showSnackbar({ message: t({ ko: '{count}개는 그사이 바뀌어서 건너뛰었어.', en: 'Skipped {count} that changed meanwhile.' }, { count }), tone: 'error' })
  }
  const undo = (entry = undos.current.at(-1)) => {
    if (!entry || !undos.current.includes(entry)) return
    undos.current = undos.current.filter((other) => other !== entry)
    closeSnackbar('audio-board')
    void entry.run().catch(fail).finally(refresh)
  }
  /** A newer change makes older undos of the same takes stale: the server would refuse their revisions. */
  const push = (entry: AudioUndo) => {
    undos.current = undos.current.filter((older) => {
      const size = older.ids.size
      entry.ids.forEach((id) => older.ids.delete(id))
      return older.partial ? older.ids.size > 0 : older.ids.size === size
    })
    undos.current.push(entry)
  }
  const remember = (message: string, entry: AudioUndo) => {
    push(entry)
    showSnackbar({ key: 'audio-board', message, action: { label: `${t({ ko: '실행 취소', en: 'Undo' })} (${shortcutLabel(shortcuts.pending)})`, onClick: () => undo(entry) } })
  }
  /** Undo review changes, and show the row as it was with the revisions it has now. */
  const undoReviews = (before: AudioBoardItem | null, changed: AudioTakeRevision[]): AudioUndo => ({
    ids: new Set(changed.map((take) => take.candidate_id)),
    run: async () => {
      const revisions = new Map((await undoAudioReviews(changed)).changed.map((take) => [take.candidate_id, take.revision]))
      const current = <T extends { id: string; revision: string }>(take: T): T => ({ ...take, revision: revisions.get(take.id) ?? take.revision })
      if (before) patch((item) => item.group_id === before.group_id ? { ...before, take: current(before.take), selected: before.selected.map(current) } : item)
    },
  })
  const patchConfirmed = (updated: Awaited<ReturnType<typeof confirmAudioAdoptions>>['updated']) => {
    const changes = new Map(updated.map((entry) => [entry.candidate_id, { revision: entry.revision, confirmed_at: entry.confirmed_at }]))
    patch((item) => {
      if (!item.selected.some((take) => changes.has(take.id))) return item
      const selected = item.selected.map((take) => ({ ...take, ...changes.get(take.id) }))
      return { ...item, take: { ...item.take, ...changes.get(item.take.id) }, selected, unconfirmed: selected.some((take) => !take.confirmed_at) }
    })
  }
  /** One change at a time per key, so a double press never sends a used revision. */
  const run = async (key: string, work: () => Promise<void>) => {
    if (busy.current.has(key)) return
    busy.current.add(key)
    await work().catch(fail)
    busy.current.delete(key)
    refresh()
  }

  const confirm = (key: string, items: AudioTakeRevision[], confirmed: boolean, message: (count: number) => string) => run(key, async () => {
    const updated: AudioTakeRevision[] = []
    let skipped = 0
    const parts = confirmAll(items, confirmed, (part) => {
      updated.push(...part.updated)
      skipped += part.skipped.length
      patchConfirmed(part.updated)
    })
    // What a failed batch already confirmed can still be undone.
    await parts.finally(() => {
      const ids = new Set(updated.map((take) => take.candidate_id))
      if (ids.size) remember(message(ids.size), {
        ids,
        partial: true,
        run: async () => {
          let changed = 0
          await confirmAll(updated.filter((take) => ids.has(take.candidate_id)), !confirmed, (part) => { changed += part.skipped.length; patchConfirmed(part.updated) })
          skippedNotice(changed)
        },
      })
    })
    skippedNotice(skipped)
  })

  const adopt = (take: Pick<AudioCandidate, 'id' | 'group_id' | 'name' | 'revision'>) => run(take.group_id, async () => {
    const before = rowOf(take.group_id)
    const { changed, candidate } = await adoptAudioTake(take.group_id, { candidate_id: take.id, revision: take.revision })
    patch((item) => item.group_id !== take.group_id ? item : {
      ...item,
      take: { ...candidate, size: candidate.file.size, duration: candidate.file.duration, ext: candidate.file.ext },
      selected: [{ id: candidate.id, revision: candidate.revision, confirmed_at: candidate.confirmed_at }],
      selected_count: 1,
      unconfirmed: !candidate.confirmed_at,
    })
    if (changed.length) remember(t({ ko: '{name} · 채택', en: '{name} · Adopted' }, { name: take.name }), undoReviews(before, changed))
  })

  const review = (take: Pick<AudioCandidate, 'id' | 'name' | 'review'>, groupId: string, next: AudioReview) => run(take.id, async () => {
    const before = rowOf(groupId)
    const result = await setAudioReview(take.id, { review: next, expected_review: take.review })
    remember(
      next === 'rejected' ? t({ ko: '{name} · 보류', en: '{name} · On hold' }, { name: take.name }) : t({ ko: '{name} · 미검수', en: '{name} · Unreviewed' }, { name: take.name }),
      undoReviews(before, [{ candidate_id: result.id, revision: result.revision }]),
    )
  })

  const setCommentStatus = (comment: AudioComment, status: AudioCommentStatus) => run(comment.id, async () => {
    const result = await setAudioCommentStatus(comment, status)
    push({ ids: new Set([comment.id]), run: () => setAudioCommentStatus(result, comment.status) })
  })

  return { confirm, adopt, review, setCommentStatus, undo: () => undo(), fail, refresh }
}
export type AudioBoardActions = ReturnType<typeof useAudioBoardActions>

/** The board's keys: ↑↓ and the move keys walk the list, the rest acts on the row in hand. */
export function useAudioBoardKeys({ onMove, onPlay, onConfirm, onComment, onUndo }: {
  onMove: (step: number) => void
  onPlay: () => void
  onConfirm: () => void
  onComment: () => void
  onUndo: () => void
}) {
  const shortcuts = useAudioShortcuts()
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (shouldIgnoreReviewKey(event)) return
    const key = normalizeShortcutKey(event.key)
    const step = key === shortcuts.next || key === 'arrowdown' ? 1 : key === shortcuts.previous || key === 'arrowup' ? -1 : 0
    const action = step ? () => onMove(step)
      : key === shortcuts.play ? onPlay
        : key === shortcuts.select || key === 'enter' ? onConfirm
          : key === shortcuts.pending ? onUndo
            : key === 'c' ? onComment : null
    if (!action) return
    event.preventDefault()
    // A held key walks the list, but never confirms row after row.
    if (step || !event.repeat) action()
  })
  useEffect(() => {
    const handle = (event: KeyboardEvent) => onKey(event)
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])
}

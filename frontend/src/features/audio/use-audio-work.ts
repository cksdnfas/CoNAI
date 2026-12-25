import { useEffect, useState } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { AUDIO_QUERY_KEY, listAudioCandidates, type AudioCandidatePage, type AudioReview } from '@/lib/api-audio'
import { listAudioWork } from '@/lib/api-audio-workspace'
import { initialWorkView, readViews, writeStored, type SavedWorkView, type WorkView } from './audio-workspace-memory'

const AUDIO_WORK_LIMIT = 40
const TAKES_PAGE = 200

/** A task's takes, one cache for the task screen and the review board. */
export function useAudioTakes(groupId: string | null, review: AudioReview | null = null) {
  return useInfiniteQuery({
    queryKey: [AUDIO_QUERY_KEY, 'candidates', groupId, review],
    queryFn: ({ pageParam }) => listAudioCandidates(groupId!, { review, limit: TAKES_PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last: AudioCandidatePage) => (last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined),
    enabled: Boolean(groupId),
  })
}

function viewState(key: string) {
  const restored = readViews(`${key}:last`)[0]
  const view: WorkView = restored ? { filter: restored.filter, folderId: restored.folderId, search: restored.search, sort: restored.sort } : initialWorkView
  return { key, view, saved: readViews(key), initialPage: restored?.page ?? 0 }
}

/** Project list and saved conditions. Selection belongs only to the visible result page. */
export function useAudioWork(projectId: string | null, key: string) {
  const [state, setState] = useState(() => viewState(key))
  const [page, setPage] = useState(state.initialPage)
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  if (key !== state.key) {
    const restored = viewState(key)
    setState(restored)
    setPage(restored.initialPage)
    setChecked(new Set())
  }
  const { view, saved } = state
  const search = useDebouncedValue(view.search, 250)
  const options = { ...view, search, limit: AUDIO_WORK_LIMIT, offset: page * AUDIO_WORK_LIMIT }
  const query = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'groups', projectId, 'work', options],
    queryFn: ({ signal }) => listAudioWork(projectId!, options, signal),
    enabled: Boolean(projectId),
  })
  const items = query.data?.items ?? []
  const total = query.data?.total ?? 0
  const pages = Math.ceil(total / AUDIO_WORK_LIMIT)
  useEffect(() => {
    if (query.isSuccess && search === view.search && page && page >= pages) {
      setPage(Math.max(0, pages - 1))
      setChecked(new Set())
    }
  }, [page, pages, query.isSuccess, search, view.search])
  useEffect(() => {
    if (state.key === key && projectId && search === view.search) writeStored(`${key}:last`, JSON.stringify([{ ...view, page, name: '' }]))
  }, [key, page, projectId, state.key, search, view])
  const setView = (next: WorkView) => {
    setState({ ...state, view: next })
    setPage(0)
    setChecked(new Set())
  }
  const updateSaved = (next: SavedWorkView[]) => {
    if (!writeStored(key, JSON.stringify(next))) return false
    setState({ ...state, saved: next })
    return true
  }
  const selection = items.filter((item) => checked.has(item.id))
  return {
    query, settled: search === view.search, items, total, page, pages, view, saved, setView, updateSaved, checked, setChecked, selection,
    goTo: (index: number) => { setPage(index); setChecked(new Set()) },
  }
}

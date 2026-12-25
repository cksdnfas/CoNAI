import { useEffect, useState } from 'react'
import { useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { ListMusic, Pencil } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { SidebarGroupLabel, SidebarItem, SidebarNav } from '@/components/ui/sidebar'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { isFileTrackKey } from '@/features/files/audio-queue'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY, audioCandidateExportUrl, downloadAttachment, listAudioFolders, type AudioCandidatePage } from '@/lib/api-audio'
import { listAudioBoardProjects, type AudioBoardFilters } from '@/lib/api-audio-board'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { useDesktopPageLayout } from '@/lib/use-desktop-page-layout'
import { AudioBoardComments } from './audio-board-comments'
import { BOARD_COMMENT_INPUT } from './audio-board-detail'
import { AudioBoardRows, type AudioBoardViewProps } from './audio-board-rows'
import { AudioBoardToolbar, initialBoardView, type AudioBoardView } from './audio-board-toolbar'
import { candidateMenu } from './audio-candidate-list'
import { dateBounds } from './audio-dates'
import { audioPlayer } from './audio-player'
import { boardItems, useAudioBoard, useAudioBoardActions, useAudioFeed, type AudioBoardCursor } from './use-audio-board'
import { useAudioBoardPage } from './use-audio-board-page'
import { useAudioTakeActions } from './use-audio-take-actions'

const noRow: AudioBoardCursor = { active: null, open: null }

/** 검수: every task's adopted take in one list to listen to and confirm, and the comments across tasks. */
export function AudioReviewBoard() {
  const { t } = useI18n()
  const { canEdit } = useFeaturePermissions()
  const isDesktop = useDesktopPageLayout()
  const queryClient = useQueryClient()
  const takeActions = useAudioTakeActions()
  const [params, setParams] = useSearchParams()
  const [view, setViewState] = useState<AudioBoardView>(initialBoardView)
  const [cursor, setCursor] = useState<AudioBoardCursor>(noRow)
  const setView = (change: Partial<AudioBoardView>) => {
    setViewState((current) => ({ ...current, ...change }))
    setCursor(noRow)
  }

  const projectsQuery = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'board', 'projects'], queryFn: ({ signal }) => listAudioBoardProjects(signal) })
  const projects = projectsQuery.data ?? []
  const linked = params.get('project')
  // A link to a project that is gone shows everything.
  const projectId = linked && (!projectsQuery.isSuccess || projects.some((entry) => entry.id === linked)) ? linked : null
  const project = projects.find((entry) => entry.id === projectId)
  // The browser's Back changes the project too.
  const [cursorProject, setCursorProject] = useState(projectId)
  if (cursorProject !== projectId) {
    setCursorProject(projectId)
    setCursor(noRow)
  }
  const setProject = (id: string | null) => {
    setParams(new URLSearchParams({ view: 'review', ...(id ? { project: id } : {}) }))
    setView({ folderId: '' })
  }
  const folders = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'folders', projectId], queryFn: () => listAudioFolders(projectId!), enabled: Boolean(projectId) }).data ?? []

  const search = useDebouncedValue(view.search.trim())
  // The group filter belongs to the project it was picked in.
  const folderId = folders.some((entry) => entry.id === view.folderId) ? view.folderId : ''
  const scope = { ...(projectId ? { project_id: projectId } : {}), ...(folderId ? { folder_id: folderId } : {}), ...(search ? { search } : {}) }
  const comments = view.segment === 'comments'
  // Stays on under the comments: its counts label the segments.
  const filters: AudioBoardFilters = { ...scope, state: view.segment === 'all' ? 'all' : 'unconfirmed', date_basis: view.basis, ...dateBounds(view) }
  const board = useAudioBoard(filters)
  const pending = useAudioFeed(scope, 'pending', comments)
  const completed = useAudioFeed(scope, 'completed', comments)

  const listed = (groupId: string) => boardItems(board.data).find((item) => item.group_id === groupId)
  const actions = useAudioBoardActions((groupId) => listed(groupId) ?? (cursor.open?.groupId === groupId ? cursor.open.item : null), (change) => setCursor((current) => {
    const kept = current.open?.item
    if (!current.open || !kept) return current
    return { ...current, open: { ...current.open, item: change(listed(kept.group_id) ?? kept) } }
  }))

  useEffect(() => () => { if (!isFileTrackKey(audioPlayer.state.key)) audioPlayer.stop() }, [])

  const shared: AudioBoardViewProps = {
    cursor, setCursor, canEdit, actions,
    showProject: !projectId,
    menu: (take, groupId) => candidateMenu(t, take, {
      onReview: canEdit ? (review) => void actions.review(take, groupId, review) : undefined,
      onDownload: () => void downloadAttachment(audioCandidateExportUrl(take.id), take.name).catch(actions.fail),
      more: [
        { key: 'task', icon: ListMusic, label: t({ ko: '작업 열기', en: 'Open task' }), onSelect: () => setParams(new URLSearchParams({ group: groupId, take: take.id })) },
        canEdit ? { key: 'edit', icon: Pencil, label: t({ ko: '편집', en: 'Edit' }), onSelect: () => setParams(new URLSearchParams({ group: groupId, take: take.id, view: 'editor' })) } : null,
        '-',
        ...takeActions(take),
      ],
    }),
    onPlayKey: (groupId, start) => {
      const { key, playing } = audioPlayer.state
      if (playing && !isFileTrackKey(key)) return audioPlayer.pause()
      // Another take of the row in hand was paused: go on with that one.
      const takes = queryClient.getQueryData<InfiniteData<AudioCandidatePage>>([AUDIO_QUERY_KEY, 'candidates', groupId, null])
      if (key && takes?.pages.some((page) => page.items.some((take) => take.id === key))) audioPlayer.toggle(key)
      else start()
    },
    onFollow: (start) => { if (audioPlayer.state.playing && !isFileTrackKey(audioPlayer.state.key)) start() },
    onComment: (open) => {
      setCursor({ active: open.key, open })
      requestAnimationFrame(() => document.getElementById(BOARD_COMMENT_INPUT)?.focus())
    },
  }

  useAudioBoardPage({ view, setView, cursor, setCursor, project, projects, setProject, folders, board, pending, completed, canEdit, actions })

  const everything = t({ ko: '전체', en: 'All' })
  return (
    <PageWithSidebar storageKey="audio-review" sidebarLabel={t({ ko: '프로젝트', en: 'Projects' })}
      sidebar={(
        <SidebarNav>
          <SidebarGroupLabel>{t({ ko: '프로젝트', en: 'Projects' })}</SidebarGroupLabel>
          <SidebarItem label={everything} active={!projectId} count={projects.reduce((sum, entry) => sum + entry.unconfirmed, 0) || null} onClick={() => setProject(null)} />
          {projects.map((entry) => (
            <SidebarItem key={entry.id} label={entry.name} active={entry.id === projectId} count={entry.unconfirmed || null} onClick={() => setProject(entry.id)} />
          ))}
        </SidebarNav>
      )}
      toolbar={<AudioBoardToolbar title={isDesktop ? undefined : project?.name ?? everything} view={view} onChange={setView}
        counts={board.data?.pages[0]?.counts} folders={projectId ? folders : null} />}
    >
      {comments
        ? <AudioBoardComments {...shared} pending={pending} completed={completed} />
        : <AudioBoardRows {...shared} board={board} filters={filters} />}
    </PageWithSidebar>
  )
}

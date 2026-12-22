import { CHAT_PAGE_LIMITS, CONTENT_PERMISSIONS, isPrivateChatPageKey, type ChatPageField } from '@conai/shared'
import { lazy, Suspense, useEffectEvent, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type ReactNode } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { AudioLines, ArrowLeft, ChevronDown, ChevronUp, CircleCheck, CircleDashed, CirclePause, Download, FolderInput, List, MessageSquare, MoreHorizontal, Pencil, Plus, RotateCcw, Trash2, Upload } from 'lucide-react'
import { AreaTabLayout } from '@/components/common/area-tab-layout'
import { Headphones, History, ListMusic, FolderOpen, Maximize2, WandSparkles, SlidersHorizontal, X } from 'lucide-react'
import { CompactPager } from '@/components/common/list-pager'
import { PageToolbar } from '@/components/common/page-toolbar'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { RuntimeJobProgress } from '@/components/common/runtime-job-progress'
import { SelectionActionBar, SelectionBarAction } from '@/components/common/selection-action-bar'
import { BottomDrawerSheet } from '@/components/ui/bottom-drawer-sheet'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm-dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { NameDialog } from '@/components/common/entry-dialogs'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { LoadingState } from '@/components/ui/loading-state'
import { Select } from '@/components/ui/select'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { useElementMinWidth } from '@/lib/use-min-width'
import { isFileTrackKey } from '@/features/files/audio-queue'
import { formatWorkflowFieldLabel } from '@/features/image-generation/components/workflow-field-disclosure-card'
import { pageAction, pageArray, pageChoice, pageNumber, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { useStreamFallbackInterval } from '@/features/runtime-events/use-runtime-event-stream'
import { TextTabs, type TextTabItem } from '@/components/common/text-tabs'
import { GenerationLayoutControls } from '@/features/image-generation/layout/generation-layout-controls'
import { GenerationLayoutProvider } from '@/features/image-generation/layout/generation-layout-context'
import { PageBlockLayout } from '@/features/image-generation/layout/page-block-layout'
import { useI18n } from '@/i18n'
import {
  AUDIO_QUERY_KEY,
  audioCandidateExportUrl,
  audioExportDownloadUrl,
  cancelAudioOrder,
  createAudioComment,
  createAudioFolder,
  getAudioCandidate,
  getAudioOrder,
  deleteAudioFolder,
  deleteAudioGroup,
  deleteAudioProject,
  downloadAttachment,
  getAudioGroup,
  getAudioProject,
  listAudioCandidates,
  listAudioFolders,
  listAudioGroupsPage,
  searchAudioGroups,
  listAudioOrders,
  listAudioProjectsPage,
  moveAudioCandidates,
  retryAudioOrderJob,
  saveAudioEdit,
  saveBlob,
  setAudioReview,
  startAudioExport,
  updateAudioFolder,
  updateAudioGroup,
  uploadAudioFiles,
  type AudioCandidate,
  type AudioOrder,
  type AudioCandidatePage,
  type AudioEditParams,
  type AudioExportResult,
  type AudioFolder,
  type AudioGroup,
  type AudioProject,
  type AudioReview,
} from '@/lib/api-audio'
import { getErrorMessage } from '@/lib/error-message'
import { getAppSettings } from '@/lib/api-settings-general'
import { SYSTEM_FOLDERS_QUERY_KEY } from '@/lib/api-system-folders'
import { createRandomUuid } from '@/lib/random-uuid'
import { runtimeJobQueryKey, useRuntimeJob } from '@/lib/use-runtime-job'
import { useDesktopPageLayout } from '@/lib/use-desktop-page-layout'
import { cn } from '@/lib/utils'
import { AudioCandidateRow, AudioOrderRow, activeJobCount, arrangeCandidates } from './audio-candidate-list'
import { AudioCleanupDialog, AudioCommentsDialog, AudioDeletedTakesDialog, AudioGroupDialog, AudioProjectCleanupDialog, AudioProjectDialog } from './audio-dialogs'
import { AudioCandidateNotes, AudioEditorPanel, defaultParams, editProblem } from './audio-editor-panel'
import { AudioGenerateBar, useAudioGenerateDraft } from './audio-generate-bar'
import { audioPlayer, useAudioPlayerKey } from './audio-player'
import { AUDIO_SHORTCUT_ACTIONS, normalizeShortcutKey, shouldIgnoreReviewKey, useAudioShortcuts } from './audio-shortcuts'
import { AudioSettingsDialog } from './audio-settings-dialog'
import { AudioSidebar, type AudioSidebarFilter } from './audio-sidebar'
import { createAudioWork, listAudioReviewQueue, moveAudioWork, type AudioHistoryStatus, type AudioWorkFilter, type AudioWorkItem, type AudioWorkSummary } from '@/lib/api-audio-workspace'
import { AudioBatchGenerateDialog } from './audio-batch-generate-dialog'
import { AudioHistory, useAudioHistory } from './audio-history'
import { AudioCompareStage, AudioReviewRail, REVIEW_LIMIT, TakeDecisions, type QueueTake, type ReviewScope } from './audio-review'
import { AudioTransport } from './audio-transport'
import { AudioWorkDialog, AudioExportPreviewDialog } from './audio-work-dialogs'
import { AudioWorkList, SavedWorkViews, WorkNavigation, WorkViewControls, workLabels } from './audio-work-list'
import { initialWorkView, lastAudioPosition, readAudioProject, rememberAudioPosition, rememberAudioProject, workKeys, workFilters, type WorkView } from './audio-workspace-memory'
import { useAudioTakeActions } from './use-audio-take-actions'
import { AUDIO_WORK_LIMIT, useAudioWork } from './use-audio-work'

/** Longer id lists are passed as text (checked on apply): listing every id in the schema fills the page view. */
const CHAT_CHOICES_INLINE = 20
const chatChoice = (ids: string[]) => ids.length <= CHAT_CHOICES_INLINE ? pageChoice(ids) : pageText(64)
const PAGE_SIZE = 200
/** Failed orders stay listed (with retry) for a day. */
const FAILED_ORDER_WINDOW_MS = 24 * 60 * 60 * 1000

type Dialog = 'project-new' | 'project-edit' | 'project-cleanup' | 'group-edit' | 'cleanup' | 'deleted' | 'settings' | 'new' | 'move' | 'batch' | 'view' | null
type ReviewTab = 'all' | AudioReview

/** Unfiltered group pages of one project; the tree, move targets and send-to-audio share this cache entry. */
const projectGroupsKey = (projectId: string | null) => [AUDIO_QUERY_KEY, 'groups', projectId, '', null] as const

function useAudioPermissions() {
  const auth = useAuthStatusQuery().data
  const has = (key: string) => !!auth?.authenticated && (auth.hasCredentials === false || hasAuthPermission(auth.permissionKeys, key))
  return {
    canEdit: has(CONTENT_PERMISSIONS.edit),
    canDelete: has(CONTENT_PERMISSIONS.delete),
    canGenerate: has(CONTENT_PERMISSIONS.read),
    canManageWorkflows: has(CONTENT_PERMISSIONS.edit),
    canAddWorkflow: has(CONTENT_PERMISSIONS.edit),
  }
}

const AudioFolderLibrary = lazy(() => import('./audio-folder-library').then(({ AudioFolderLibrary }) => ({ default: AudioFolderLibrary })))
type AudioView = 'work' | 'review' | 'history' | 'library'

export function AudioPage() {
  const [params] = useSearchParams()
  const account = useAuthStatusQuery().data
  if (params.get('view') === 'library') return (
    <AudioTabs><Suspense fallback={<LoadingState />}><AudioFolderLibrary /></Suspense></AudioTabs>
  )
  return (
    <GenerationLayoutProvider>
      <AudioPageContent key={account?.accountId ?? 'bootstrap'} />
    </GenerationLayoutProvider>
  )
}

function AudioTabs({ children, summary }: { children: ReactNode; summary?: AudioWorkSummary }) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const view = params.get('view')
  const active: AudioView = view === 'review' || view === 'history' || view === 'library' ? view : 'work'
  const items: TextTabItem<AudioView>[] = [
    { value: 'work', label: t({ ko: '작업 목록', en: 'Tasks' }), icon: ListMusic },
    { value: 'review', label: t({ ko: '연속 검수', en: 'Review' }), icon: Headphones, count: summary?.pending_candidates || null },
    { value: 'history', label: t({ ko: '생성 기록', en: 'History' }), icon: History, count: summary?.active_orders || null, mark: summary?.failed_orders ? <span className="text-destructive" title={t({ ko: '실패한 생성', en: 'Failed orders' })}>! {summary.failed_orders}</span> : undefined },
    { value: 'library', label: t({ ko: '연결 폴더', en: 'Folders' }), icon: FolderOpen },
  ]
  return (
    <AreaTabLayout items={items} value={active} ariaLabel={t({ ko: '오디오', en: 'Audio' })} onChange={(value) => {
      const next = new URLSearchParams()
      const id = params.get('group')
      if (value !== 'work') next.set('view', value)
      if (value !== 'library' && id) next.set('group', id)
      setParams(next)
    }}>
      {children}
    </AreaTabLayout>
  )
}

function AudioPageContent() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const takeActions = useAudioTakeActions()
  const confirm = useConfirm()
  const isDesktop = useDesktopPageLayout()
  const permissions = useAudioPermissions()
  const shortcuts = useAudioShortcuts()
  const [searchParams, setSearchParams] = useSearchParams()
  const groupId = searchParams.get('group')
  const accountId = useAuthStatusQuery().data?.accountId ?? null
  const [storedProjectId, setProjectIdState] = useState(() => readAudioProject(accountId))
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const view = searchParams.get('view')
  const reviewing = view === 'review'
  const showingHistory = view === 'history'
  const [editorTake, setEditorTake] = useState<AudioCandidate | null>(null)
  const [workspace, setWorkspace] = useState<HTMLDivElement | null>(null)
  const wide = useElementMinWidth(workspace, 760)
  const [detailGroupId, setDetailGroupId] = useState<string | null>(null)
  const detailOpen = detailGroupId !== null && detailGroupId === groupId
  const closeDetail = () => setDetailGroupId(null)
  const [panel, setPanel] = useState<'takes' | 'generate' | 'comments'>('takes')
  const [savedName, setSavedName] = useState('')
  const [newFolder, setNewFolder] = useState<string | null>(null)
  const [batch, setBatch] = useState<AudioGroup[]>([])
  const [restore, setRestore] = useState<AudioOrder | null>(null)
  const [exportScope, setExportScope] = useState<{ groupId: string } | { projectId: string } | null>(null)
  const [loop, setLoop] = useState(false)
  const [orderBusy, setOrderBusy] = useState(false)
  const playerKey = useAudioPlayerKey()
  const [picked, setPicked] = useState<{ groupId: string; id: string | null; at?: number } | null>(null)
  const [reviewTarget, setReviewTarget] = useState<string | null>(null)
  const [reviewPage, setReviewPage] = useState(0)
  const selectionScope = (searchParams.get('tasks') ?? '').split(',').filter(Boolean).slice(0, AUDIO_WORK_LIMIT)
  const [compareIds, setCompareIds] = useState<{ anchor: string; ids: string[] } | null>(null)
  const [reviewingId, setReviewingId] = useState<string | null>(null)
  const reviewScope: ReviewScope = searchParams.get('scope') === 'compare' ? 'compare'
    : searchParams.get('scope') === 'list' ? 'list' : searchParams.get('scope') === 'selection' && selectionScope.length ? 'selection' : 'project'
  const comparing = reviewing && reviewScope === 'compare'
  const setSelectedId = useCallback((id: string | null) => {
    setPicked(groupId ? { groupId, id } : null)
  }, [groupId])
  const [reviewTab, setReviewTab] = useState<ReviewTab>('all')
  const linkedTake = searchParams.get('take')
  useEffect(() => {
    if (!groupId || !linkedTake) return
    setPicked({ groupId, id: linkedTake })
    setReviewTab('all')
    setPanel('takes')
    setDetailGroupId(groupId)
    const next = new URLSearchParams(searchParams)
    next.delete('take')
    setSearchParams(next, { replace: true })
  }, [groupId, linkedTake, searchParams, setSearchParams])
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [filter, setFilter] = useState<AudioSidebarFilter>(null)
  const [checked, setChecked] = useState<Set<string>>(() => new Set())
  const [moveTargetId, setMoveTargetId] = useState('')
  const [dialog, setDialog] = useState<Dialog>(null)
  const [editingProject, setEditingProject] = useState<AudioProject | null>(null)
  const [settingsWorkflowId, setSettingsWorkflowId] = useState<number | null>(null)
  const [freshGroupId, setFreshGroupId] = useState<string | null>(null)
  const [dismissedOrders, setDismissedOrders] = useState<Set<string>>(() => new Set())
  const [exportJobId, setExportJobId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const uploadInputRef = useRef<HTMLInputElement>(null)
  const fail = useCallback((error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' }), [showSnackbar, t])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250)
    return () => window.clearTimeout(timer)
  }, [search])
  const searching = Boolean(debouncedSearch.trim()) || filter !== null

  const setProjectId = useCallback((id: string) => {
    setProjectIdState(id)
    rememberAudioProject(accountId, id)
  }, [accountId])
  const setGroupId = useCallback((id: string | null, replace = false, screen?: AudioView, scope?: ReviewScope, ids?: string[]) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      next.delete('take')
      if (id) next.set('group', id)
      else next.delete('group')
      if (screen) {
        if (screen === 'work') next.delete('view')
        else next.set('view', screen)
        if (scope && scope !== 'project') next.set('scope', scope)
        else next.delete('scope')
        if (scope === 'selection' && ids?.length) next.set('tasks', ids.join(','))
        else next.delete('tasks')
      }
      return next
    }, { replace })
  }, [setSearchParams])
  const expand = useCallback((id: string, open?: boolean) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (open ?? !next.has(id)) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  /* ---------------------------------------------------------------------------------------------- data */

  const projectsQuery = useInfiniteQuery({
    queryKey: [AUDIO_QUERY_KEY, 'projects'],
    queryFn: ({ pageParam, signal }) => listAudioProjectsPage({ cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  })
  const listedProjects = useMemo(() => projectsQuery.data?.pages.flatMap((page) => page.items) ?? [], [projectsQuery.data])
  const groupQuery = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'group', groupId], queryFn: () => getAudioGroup(groupId!), enabled: Boolean(groupId), retry: false })
  const group = groupQuery.data && groupQuery.data.id === groupId ? groupQuery.data : null
  const onOrdered = useCallback((order: AudioOrder) => {
    queryClient.setQueryData([AUDIO_QUERY_KEY, 'orders', order.group_id], (current: { items: AudioOrder[]; total: number } | undefined) => ({
      items: [order, ...(current?.items ?? []).filter((entry) => entry.id !== order.id)].slice(0, 20),
      total: (current?.total ?? 0) + (current?.items.some((entry) => entry.id === order.id) ? 0 : 1),
    }))
  }, [queryClient])
  const generateDraft = useAudioGenerateDraft(group, permissions.canGenerate && (Boolean(group && !group.is_inbox) || dialog === 'batch'), onOrdered)
  // The open group decides the project. The URL (?group=) updates in a router transition, a render after the
  // remembered project, so comparing the two mid-switch would bounce the click back to the old group.
  const projectId = group?.project_id ?? storedProjectId
  const memory = workKeys(accountId, projectId)
  const work = useAudioWork(projectId, memory.views)
  const history = useAudioHistory(projectId, showingHistory)
  const summary = work.query.data?.summary
  const wasFiltered = useRef(false)
  const showWork = (next: WorkView) => {
    work.setView(next)
    wasFiltered.current = true
    closeDetail()
    if (reviewing || showingHistory || group?.is_inbox) setGroupId(null, false, 'work')
  }
  const openTask = (id: string, options: { candidateId?: string; tab?: typeof panel; expand?: boolean; replace?: boolean } = {}) => {
    setReviewTab('all')
    setPanel(options.tab ?? 'takes')
    setDetailGroupId(options.expand === false ? null : id)
    if (options.candidateId) setPicked({ groupId: id, id: options.candidateId })
    else if (id !== groupId) setPicked(null)
    setRestore(null)
    if (id !== groupId || view || linkedTake) setGroupId(id, options.replace ?? false, 'work')
  }
  const selectProject = (id: string) => {
    setProjectId(id)
    setPanel('takes')
    setPicked(null)
    setReviewTab('all')
    closeDetail()
    setSearch('')
    setFilter(null)
    setGroupId(null, false, 'work')
  }
  // A remembered project or deep link may be beyond the first directory page.
  const projectQuery = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'projects', 'detail', projectId],
    queryFn: () => getAudioProject(projectId!),
    enabled: Boolean(projectId) && !listedProjects.some((entry) => entry.id === projectId),
    retry: false,
  })
  const projects = useMemo(() => {
    const detail = projectQuery.data
    return detail?.id === projectId && !listedProjects.some((entry) => entry.id === detail.id) ? [...listedProjects, detail] : listedProjects
  }, [listedProjects, projectQuery.data, projectId])

  // A group link (chat card, ?group=) wins over the remembered project, and opens its folder in the tree — once per
  // group, so a stale group from before a switch never overwrites the project just picked.
  const syncedGroupRef = useRef<string | null>(null)
  useEffect(() => {
    if (!group || syncedGroupRef.current === group.id) return
    syncedGroupRef.current = group.id
    if (group.project_id !== storedProjectId) setProjectId(group.project_id)
    if (group.folder_id && !expanded.has(group.folder_id)) expand(group.folder_id, true)
  }, [group, storedProjectId, setProjectId, expanded, expand])
  useEffect(() => {
    if (!projectsQuery.isSuccess) return
    if (projects.length === 0) return
    if (!projectId || (!projects.some((project) => project.id === projectId) && projectQuery.isError)) {
      if (!groupId || groupQuery.isError) setProjectId(projects[0].id)
    }
  }, [projectsQuery.isSuccess, projects, projectId, projectQuery.isError, groupId, groupQuery.isError, setProjectId])
  const project = projects.find((entry) => entry.id === projectId) ?? null

  const projectGroupsQuery = useInfiniteQuery({
    queryKey: projectGroupsKey(projectId),
    queryFn: ({ pageParam, signal }) => listAudioGroupsPage(projectId!, { cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: Boolean(projectId),
  })
  const projectGroups = useMemo(() => {
    const items = projectGroupsQuery.data?.pages.flatMap((page) => page.items) ?? []
    return group?.project_id === projectId && !items.some((entry) => entry.id === group.id) ? [...items, group] : items
  }, [projectGroupsQuery.data, group, projectId])

  const foldersQuery = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'folders', projectId], queryFn: () => listAudioFolders(projectId!), enabled: Boolean(projectId) })
  const folders = useMemo(() => foldersQuery.data ?? [], [foldersQuery.data])
  const folder = group?.folder_id ? folders.find((entry) => entry.id === group.folder_id) ?? null : null

  // The tree shows the open project; a search or filter looks through every project.
  const groupSearchQuery = useInfiniteQuery({
    queryKey: [AUDIO_QUERY_KEY, 'groups', 'search', debouncedSearch, filter],
    queryFn: ({ pageParam, signal }) => searchAudioGroups({ search: debouncedSearch, filter, cursor: pageParam }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    enabled: searching,
  })
  const searchResults = useMemo(() => {
    if (!searching) return null
    const map: Record<string, AudioGroup[] | undefined> = {}
    for (const project of projects) map[project.id] = groupSearchQuery.data ? [] : undefined
    for (const page of groupSearchQuery.data?.pages ?? []) {
      for (const group of page.items) (map[group.project_id] ??= []).push(group)
    }
    return map
  }, [searching, projects, groupSearchQuery.data])
  const titleByFolder = useMemo(() => new Map(folders.map((entry) => [entry.id, entry.name])), [folders])
  useEffect(() => {
    if (!projectId || !work.query.isSuccess || !work.settled || reviewing || showingHistory) return
    if (!groupId || groupQuery.isError || wasFiltered.current) {
      const inPage = work.items.some((item) => item.id === groupId)
      const recent = !groupId && !wasFiltered.current ? lastAudioPosition(memory.recent)?.groupId : undefined
      const last = recent && work.items.some((item) => item.id === recent) ? recent : undefined
      const next = inPage && !groupQuery.isError ? groupId : last ?? work.items[0]?.id ?? null
      wasFiltered.current = false
      if (next !== groupId) setGroupId(next, true)
    }
  }, [projectId, work.query.isSuccess, work.settled, work.view, work.items, memory.recent, groupId, groupQuery.isError, reviewing, showingHistory, setGroupId])
  useEffect(() => {
    if (!group || group.is_inbox || group.candidate_count) return
    rememberAudioPosition(memory.recent, { groupId: group.id, candidateId: null, seconds: 0 })
  }, [group, memory.recent])
  useEffect(() => {
    if (!restore || restore.group_id !== group?.id || generateDraft.workflows.isPending) return
    try { generateDraft.restoreOrder(restore) } catch (error) { fail(error) }
    setRestore(null)
  }, [restore, group?.id, generateDraft, fail])
  const reuseOrder = (order: AudioOrder) => {
    openTask(order.group_id, { tab: 'generate' })
    setRestore(order)
  }
  const reviewFilter = reviewing || reviewTab === 'all' ? null : reviewTab
  const candidatesKey = [AUDIO_QUERY_KEY, 'candidates', groupId, reviewFilter] as const
  const candidatesQuery = useInfiniteQuery({
    queryKey: candidatesKey,
    queryFn: ({ pageParam }) => listAudioCandidates(groupId!, { review: reviewFilter, limit: PAGE_SIZE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last: AudioCandidatePage) => (last.offset + last.items.length < last.total ? last.offset + last.items.length : undefined),
    enabled: Boolean(groupId),
  })
  const rows = useMemo(() => arrangeCandidates((candidatesQuery.data?.pages ?? []).flatMap((page) => page.items)), [candidatesQuery.data])
  // Outside 'candidates': the review cache update there expects take pages.
  const hasDeletedTakes = (useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'deleted-takes', groupId, 'count'],
    queryFn: () => listAudioCandidates(groupId!, { deleted: 'only', limit: 1 }),
    enabled: Boolean(groupId) && permissions.canDelete,
  }).data?.total ?? 0) > 0
  const savedPosition = useMemo(() => groupId ? lastAudioPosition(memory.recent, groupId) : null, [memory.recent, groupId])
  const currentIndex = work.items.findIndex((entry) => entry.id === groupId)
  const currentTask = work.items[currentIndex]
  const previousId = picked?.groupId === groupId ? picked.id : reviewFilter ? null : savedPosition?.candidateId
  const chosenId = previousId ?? (!reviewFilter && currentTask?.selected_count ? currentTask.preview_candidate_id : null)
  const onPage = rows.find((row) => row.candidate.id === chosenId)?.candidate
  const outside = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'candidate', chosenId],
    queryFn: () => getAudioCandidate(chosenId!),
    enabled: Boolean(chosenId && !onPage && candidatesQuery.isSuccess && !reviewFilter),
    retry: false,
  })
  const external = outside.data?.id === chosenId && outside.data?.group_id === groupId && !outside.data?.deleted_at && !reviewFilter ? outside.data : null
  const selected = onPage ?? external ?? (outside.isFetching && !reviewFilter && chosenId ? null : rows[0]?.candidate ?? null)
  const selectedId = selected?.id ?? null
  const start = picked?.id === selectedId && picked?.at !== undefined ? picked.at
    : savedPosition?.candidateId === selectedId ? savedPosition.seconds : 0
  useEffect(() => { setChecked(new Set()); setEditorTake(null) }, [groupId])

  // Old editor links open the same dialog once, after any explicit take has loaded.
  useEffect(() => {
    if (view !== 'editor' || linkedTake || !group || candidatesQuery.isPending || outside.isFetching) return
    setGroupId(group.id, true, 'work')
    setDetailGroupId(group.id)
    if (!group.is_inbox) setEditorTake(selected)
  }, [view, linkedTake, group, candidatesQuery.isPending, outside.isFetching, selected, setGroupId])

  const fallbackInterval = useStreamFallbackInterval(5_000)
  const ordersQuery = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'orders', groupId],
    queryFn: () => listAudioOrders(groupId!),
    enabled: Boolean(groupId),
    refetchInterval: (query) => (query.state.data?.items.some((order) => activeJobCount(order) > 0) ? fallbackInterval : false),
  })
  const visibleOrders = useMemo(() => {
    const now = Date.now()
    return (ordersQuery.data?.items ?? []).filter((order) => {
      if (dismissedOrders.has(order.id)) return false
      if (activeJobCount(order) > 0) return true
      return order.jobs.some((job) => job.status === 'failed') && now - Date.parse(order.created_at) < FAILED_ORDER_WINDOW_MS
    })
  }, [ordersQuery.data, dismissedOrders])
  // A finished job turns into takes: refresh the list and the counts when the number of running jobs drops.
  const runningJobs = (ordersQuery.data?.items ?? []).reduce((sum, order) => sum + activeJobCount(order), 0)
  const previousRunning = useRef(runningJobs)
  useEffect(() => {
    if (runningJobs < previousRunning.current) {
      void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'candidates', groupId] })
      void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'groups', projectId] })
      void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'groups', 'search'] })
      void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'group', groupId] })
    }
    previousRunning.current = runningJobs
  }, [runningJobs, groupId, projectId, queryClient])

  const refreshCounts = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'groups'] })
    void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'folders'] })
    void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'group'] })
    void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'projects'] })
  }, [queryClient])
  const refreshAll = useCallback(() => {
    refreshCounts()
    void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'candidates'] })
    void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'deleted-takes'] })
    void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'orders'] })
  }, [queryClient, refreshCounts])

  const queueOptions = {
    ...(reviewScope === 'list' ? work.view : {}),
    ...(reviewScope === 'selection' ? { groupIds: selectionScope } : {}),
    limit: REVIEW_LIMIT, offset: reviewPage * REVIEW_LIMIT,
  }
  const pending = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'groups', projectId, 'review', queueOptions],
    queryFn: ({ signal }) => listAudioReviewQueue(projectId!, queueOptions, signal),
    enabled: reviewing && !comparing && Boolean(projectId),
  })
  const candidateItems = rows.map((row) => row.candidate)
  if (selected && !onPage && !candidateItems.some((item) => item.id === selected.id)) candidateItems.unshift(selected)
  const queue: QueueTake[] = comparing
    ? candidateItems.map((candidate) => ({ ...candidate, group_name: group?.name ?? '' }))
    : pending.data?.items ?? []
  const queueTotal = comparing ? queue.length : pending.data?.total ?? 0
  const anchor = queue.find((item) => item.id === reviewTarget) ?? queue.find((item) => item.id === (chosenId || selectedId)) ?? queue[0]
  const activeIndex = queue.findIndex((item) => item.id === anchor?.id)
  // Keep the reviewed take available when comparing against a different page of the same task.
  if (anchor && anchor.group_id === groupId && !candidateItems.some((item) => item.id === anchor.id)) candidateItems.unshift(anchor)
  const first = candidateItems.find((item) => item.id === anchor?.id)
  const reference = (!comparing && candidateItems.find((item) => item.id !== first?.id && item.review === 'selected')) || candidateItems.find((item) => item.id !== first?.id)
  const pair = compareIds?.anchor === anchor?.id && compareIds
    ? compareIds.ids.flatMap((id) => candidateItems.filter((item) => item.id === id))
    : [first, reference].filter((item): item is AudioCandidate => Boolean(item))

  const beginReview = (scope: ReviewScope, chosen = work.selection.map((item) => item.id)) => {
    setReviewPage(0)
    setReviewTarget(scope === 'compare' ? selectedId : null)
    setCompareIds(null)
    setReviewTab('all')
    closeDetail()
    setGroupId(groupId, false, 'review', scope, chosen)
  }
  const pickQueue = (item: QueueTake, autoplay = false) => {
    setReviewTarget(item.id)
    setCompareIds(null)
    setPicked({ groupId: item.group_id, id: item.id, at: 0 })
    if (autoplay) audioPlayer.play(item.id, { start: 0 })
  }
  useEffect(() => {
    if (!reviewing) {
      setReviewTarget(null)
      setCompareIds(null)
      setReviewPage(0)
    }
  }, [reviewing])
  useEffect(() => {
    if (!reviewing) return
    if (!comparing && pending.data && !pending.data.items.length && reviewPage > 0) {
      setReviewPage(Math.max(0, Math.ceil(pending.data.total / REVIEW_LIMIT) - 1))
      return
    }
    if (!anchor) return
    if (anchor.group_id !== groupId) setGroupId(anchor.group_id, true)
    if (reviewTarget === anchor.id) return
    setReviewTarget(anchor.id)
    setCompareIds(null)
    setReviewTab('all')
    if (anchor.id !== selectedId) setPicked({ groupId: anchor.group_id, id: anchor.id })
  }, [reviewing, comparing, pending.data, reviewPage, anchor, selectedId, reviewTarget, groupId, setGroupId])

  const play = (candidate: AudioCandidate) => {
    const seconds = candidate.id === selectedId ? start : 0
    audioPlayer.toggle(candidate.id, audioPlayer.state.key === candidate.id ? {} : { start: seconds })
  }
  const switchAt = (target: AudioCandidate, toggle: boolean, seek?: number) => {
    if (target.id === selectedId && seek === undefined) {
      if (toggle) play(target)
      return
    }
    const player = audioPlayer.state
    const position = seek ?? (player.key === selectedId ? player.currentTime : start)
    const seconds = target.file.duration && position >= target.file.duration ? 0 : position
    setPicked({ groupId: target.group_id, id: target.id, at: seconds })
    if (toggle || (player.key === selectedId && player.playing)) audioPlayer.play(target.id, { start: seconds })
  }
  const changeLane = (index: number, id: string) => {
    const target = candidateItems.find((item) => item.id === id)
    if (!target || !anchor) return
    const ids = pair.map((item) => item.id)
    if (ids.includes(id)) ids.reverse()
    else ids[index] = id
    setCompareIds({ anchor: anchor.id, ids })
    switchAt(target, false)
  }
  const move = (step: number, autoplay = audioPlayer.state.key === selectedId && audioPlayer.state.playing) => {
    if (reviewing) {
      const next = queue[activeIndex + step]
      if (next) pickQueue(next, autoplay)
      else if (!comparing && step > 0 && (reviewPage + 1) * REVIEW_LIMIT < queueTotal) setReviewPage(reviewPage + 1)
      else if (!comparing && step < 0 && reviewPage) setReviewPage(reviewPage - 1)
      else if (queue.length > 1) pickQueue(step > 0 ? queue[0] : queue[queue.length - 1], autoplay)
      return
    }
    const next = candidateItems[candidateItems.findIndex((item) => item.id === selectedId) + step]
    if (!next) return
    setSelectedId(next.id)
    if (autoplay) audioPlayer.play(next.id, { start: 0 })
  }

  const openEditor = (candidate: AudioCandidate) => {
    if (candidate.id !== selectedId) setSelectedId(candidate.id)
    if (group?.is_inbox) setDetailGroupId(group.id)
    else setEditorTake(candidate)
  }
  const editSaved = (created: AudioCandidate) => {
    queryClient.setQueryData([AUDIO_QUERY_KEY, 'candidate', created.id], created)
    refreshAll()
    setEditorTake(null)
    if (reviewFilter && created.review !== reviewFilter) setReviewTab('all')
    setSelectedId(created.id)
    if (reviewing && anchor) {
      setCompareIds({ anchor: anchor.id, ids: pair.map((item) => item.id === created.parent_id ? created.id : item.id) })
    }
  }
  const showTask = () => { if (groupId) openTask(groupId, { candidateId: selectedId ?? undefined }) }
  const playTask = (item: AudioWorkItem) => {
    const id = item.preview_candidate_id
    if (!id) return
    openTask(item.id, { candidateId: id, expand: false, replace: true })
    const last = lastAudioPosition(memory.recent, item.id)
    audioPlayer.toggle(id, audioPlayer.state.key === id ? {} : { start: last?.candidateId === id ? last.seconds : 0 })
  }
  const newTasks = (folderId: string | null) => { setNewFolder(folderId); setDialog('new') }
  const viewChanged = (items: AudioGroup[]) => {
    setDialog(null)
    refreshCounts()
    if (!items.length) {
      work.setChecked(new Set())
      return
    }
    wasFiltered.current = false
    work.setView(initialWorkView)
    if (items.length > 1) work.setChecked(new Set(items.map((task) => task.id)))
    setFreshGroupId(items[0].id)
    openTask(items[0].id, { tab: 'generate', expand: items.length === 1 })
  }

  const controlOrder = async (order: AudioOrder, operation: 'cancel' | 'retry') => {
    if (orderBusy) return
    setOrderBusy(true)
    try {
      if (operation === 'cancel') await cancelAudioOrder(order.id)
      else for (const job of order.jobs) if (job.status === 'failed') await retryAudioOrderJob(order.id, job.idx)
    } finally {
      refreshAll()
      setOrderBusy(false)
    }
  }
  const loadRecipe = async (candidate: AudioCandidate) => {
    if (!candidate.order_id) return
    const order = await getAudioOrder(candidate.order_id)
    const job = order.jobs.find((entry) => entry.candidate_ids.includes(candidate.id))
    reuseOrder({ ...order, group_id: candidate.group_id, base_seed: job?.seed ?? order.base_seed })
  }

  const openOrder = async (order: AudioOrder) => {
    const id = order.audio_candidate_ids[0]
    if (!id) return openTask(order.group_id)
    const take = await getAudioCandidate(id)
    if (take.deleted_at) throw new Error(t({ ko: '이미 삭제된 후보야.', en: 'This take was deleted.' }))
    openTask(take.group_id, { candidateId: take.id })
  }

  const updateReview = async (candidate: AudioCandidate, next: AudioReview, notes?: string) => {
    const result = await setAudioReview(candidate.id, { review: next, expected_review: candidate.review, ...(notes !== undefined ? { notes } : {}) })
    queryClient.setQueryData([AUDIO_QUERY_KEY, 'candidate', candidate.id], result)
    queryClient.setQueriesData<InfiniteData<AudioCandidatePage>>({ queryKey: [AUDIO_QUERY_KEY, 'candidates', candidate.group_id] }, (data) => data && {
      ...data,
      pages: data.pages.map((page) => ({ ...page, items: page.items.map((item) => item.id === result.id ? result : item) })),
    })
    return result
  }
  const review = async (candidate: AudioCandidate, next: AudioReview) => {
    if (!permissions.canEdit || reviewingId || candidate.review === next) return
    setReviewingId(candidate.id)
    try {
      const result = await updateReview(candidate, next)
      if (reviewing && !comparing && next !== 'pending' && candidate.id === anchor?.id) {
        const following = queue.slice(activeIndex + 1).find((item) => item.id !== candidate.id) ?? queue.find((item) => item.id !== candidate.id)
        if (following) pickQueue(following, audioPlayer.state.key === candidate.id && audioPlayer.state.playing)
      } else if (!reviewing && reviewFilter && next !== reviewFilter) {
        const index = candidateItems.findIndex((item) => item.id === candidate.id)
        setSelectedId(candidateItems[index + 1]?.id ?? candidateItems[index - 1]?.id ?? null)
      }
      showSnackbar({
        key: 'audio-review',
        message: t({ ko: '{name} · {status}', en: '{name} · {status}' }, { name: candidate.name, status: next === 'selected' ? t({ ko: '채택', en: 'Adopted' }) : next === 'rejected' ? t({ ko: '보류', en: 'On hold' }) : t({ ko: '미검수', en: 'Unreviewed' }) }),
        action: {
          label: t({ ko: '실행 취소', en: 'Undo' }),
          onClick: () => void updateReview(result, candidate.review).then(async () => {
            if (reviewing && !comparing && candidate.review === 'pending') {
              const refreshed = await pending.refetch()
              const restored = refreshed.data?.items.find((item) => item.id === candidate.id)
              if (restored) return pickQueue(restored)
            }
            if (comparing) pickQueue({ ...candidate, group_name: group?.name ?? '' })
            else openTask(candidate.group_id, { candidateId: candidate.id })
          }).catch(fail).finally(refreshAll),
        },
      })
    } catch (error) {
      fail(error)
    } finally {
      refreshCounts()
      void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'candidates', candidate.group_id] })
      setReviewingId(null)
    }
  }

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (shouldIgnoreReviewKey(event) || event.repeat) return
    const key = normalizeShortcutKey(event.key)
    const action = AUDIO_SHORTCUT_ACTIONS.find((entry) => shortcuts[entry] === key)
    if (!action) {
      if (key === '/' && !showingHistory && !reviewing) {
        event.preventDefault()
        document.getElementById('audio-work-search')?.focus()
      }
      if (key === 'l' && selected) setLoop((value) => !value)
      if (reviewing && (key === '1' || key === '2')) {
        const candidate = pair[Number(key) - 1]
        if (candidate) switchAt(candidate, false)
      }
      return
    }
    if (showingHistory && action !== 'play') return
    event.preventDefault()
    if (action === 'next') return move(1)
    if (action === 'previous') return move(-1)
    if (!selected || (reviewing && anchor?.group_id !== selected.group_id)) return
    if (action === 'play') return play(selected)
    if (!group?.is_inbox && (!reviewing || anchor)) {
      void review(selected, action === 'select' ? 'selected' : action === 'reject' ? 'rejected' : 'pending')
    }
  })
  useEffect(() => {
    const handle = (event: KeyboardEvent) => onKey(event)
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])
  useEffect(() => () => {
    if (selectedId && audioPlayer.state.key === selectedId) audioPlayer.stop()
  }, [selectedId])
  useEffect(() => () => { if (!isFileTrackKey(audioPlayer.state.key)) audioPlayer.stop() }, [])

  const createEffect = async (targetProjectId: string, name: string, folderId: string | null = null) => {
    try {
      const items = await createAudioWork(targetProjectId, [{ name, folder_id: folderId }])
      viewChanged(items)
      return true
    } catch (error) {
      fail(error)
      return false
    }
  }
  const createFolder = async (targetProjectId: string, name: string) => {
    try {
      await createAudioFolder(targetProjectId, { name })
      refreshCounts()
      return true
    } catch (error) {
      fail(error)
      return false
    }
  }
  const renameFolder = async (target: AudioFolder, name: string) => {
    try {
      await updateAudioFolder(target.id, { name })
      refreshCounts()
      return true
    } catch (error) {
      fail(error)
      return false
    }
  }
  const removeFolder = async (target: AudioFolder) => {
    const inside = target.group_count
    const ok = await confirm({
      title: t({ ko: '그룹 삭제', en: 'Delete group' }),
      description: inside > 0
        ? t({ ko: '"{name}" 그룹만 지워. 안의 작업 {count}개는 그룹 밖으로 나와.', en: 'Only the group "{name}" goes; its {count} tasks move out of it.' }, { name: target.name, count: inside })
        : t({ ko: '"{name}" 그룹을 지워.', en: 'Delete the group "{name}".' }, { name: target.name }),
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (!ok) return
    try {
      await deleteAudioFolder(target.id)
      if (work.view.folderId === target.id) work.setView(initialWorkView)
    } catch (error) {
      fail(error)
    }
    refreshCounts()
  }
  const moveEffect = async (target: AudioGroup, folderId: string | null) => {
    try {
      await updateAudioGroup(target.id, { folder_id: folderId })
      if (folderId) expand(folderId, true)
    } catch (error) {
      fail(error)
    }
    refreshCounts()
  }
  const removeProject = async (target: AudioProject) => {
    const ok = await confirm({
      title: t({ ko: '프로젝트 삭제', en: 'Delete project' }),
      description: <AudioDeleteDescription text={t({ ko: '"{name}"의 작업과 후보 {count}개를 모두 지워.', en: 'Deletes all tasks and {count} takes of "{name}".' }, { name: target.name, count: target.candidate_count })} />,
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (!ok) return
    try {
      await deleteAudioProject(target.id)
      if (target.id === projectId) {
        setProjectIdState(null)
        setGroupId(null)
      }
      refreshAll()
      void queryClient.invalidateQueries({ queryKey: SYSTEM_FOLDERS_QUERY_KEY })
    } catch (error) {
      fail(error)
    }
  }
  const removeGroup = async (target: AudioGroup) => {
    const ok = await confirm({
      title: t({ ko: '작업 삭제', en: 'Delete task' }),
      description: <AudioDeleteDescription text={t({ ko: '"{name}"의 후보 {count}개를 지워.', en: 'Deletes {count} takes of "{name}".' }, { name: target.name, count: target.candidate_count })} />,
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (!ok) return
    try {
      await deleteAudioGroup(target.id)
      setDialog(null)
      setGroupId(null, false, 'work')
      refreshAll()
      void queryClient.invalidateQueries({ queryKey: SYSTEM_FOLDERS_QUERY_KEY })
    } catch (error) {
      fail(error)
    }
  }
  const moveTakes = async (ids: string[], target: AudioGroup) => {
    if (ids.length === 0) return
    try {
      await moveAudioCandidates(ids, target.id)
      showSnackbar({ message: t({ ko: '{count}개를 "{name}"(으)로 옮겼어.', en: 'Moved {count} to "{name}".' }, { count: ids.length, name: target.is_inbox ? t({ ko: '받은 파일', en: 'Inbox' }) : target.name }) })
      setChecked(new Set())
      if (selectedId && ids.includes(selectedId)) setSelectedId(null)
    } catch (error) {
      fail(error)
    }
    refreshAll()
  }

  /* ---------------------------------------------------------------------------------------------- upload / export */

  const upload = async (target: { groupId: string } | { projectId: string }, files: File[]) => {
    if (files.length === 0) return
    try {
      const result = await uploadAudioFiles(target, files)
      showSnackbar({ message: t({ ko: '{count}개 올렸어.', en: 'Uploaded {count}.' }, { count: result.created.length }) })
      if (result.failed.length > 0) showSnackbar({ message: result.failed.map((entry) => `${entry.name}: ${entry.error}`).join('\n'), tone: 'error' })
    } catch (error) {
      fail(error)
    }
    refreshAll()
  }
  const onDrop = (event: DragEvent) => {
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    setDragging(false)
    if (permissions.canEdit && group) void upload({ groupId: group.id }, Array.from(event.dataTransfer.files))
  }

  const exportJob = useRuntimeJob<AudioExportResult>(exportJobId, {
    onCompleted: (job) => {
      setExportJobId(null)
      if (job.result) void downloadAttachment(audioExportDownloadUrl(job.result.export_id), job.result.file_name).catch(fail)
    },
    onFailed: (job) => {
      setExportJobId(null)
      showSnackbar({ message: job.failureMessage ?? t({ ko: '내보내기에 실패했어.', en: 'Export failed.' }), tone: 'error' })
    },
    onCancelled: () => setExportJobId(null),
  })
  const runExport = async (scope: { groupId: string } | { projectId: string }, format: 'wav' | 'ogg') => {
    setExporting(true)
    try {
      const result = await startAudioExport(scope, format)
      setExportScope(null)
      if (result.kind === 'file') saveBlob(result.blob, result.fileName)
      else {
        queryClient.setQueryData(runtimeJobQueryKey(result.job.jobId), result.job)
        setExportJobId(result.job.jobId)
      }
    } catch (error) {
      fail(error)
    } finally {
      setExporting(false)
    }
  }

  /* ---------------------------------------------------------------------------------------------- chat */

  const chatGroups = (searchResults ? Object.values(searchResults).flatMap((entries) => entries ?? []) :
    [...work.items, ...projectGroups.filter((item) => item.is_inbox || item.id === groupId && !work.items.some((task) => task.id === item.id))]).slice(0, 80)
  const chatTakes = candidateItems.slice(0, 60)
  const chatOrders = showingHistory ? history.query.data?.items ?? [] : []
  const composing = group !== null && !group.is_inbox && permissions.canEdit
  // A stored route the server list does not show (still loading, failed, or removed) stays visible as it is: a run sends it unchanged.
  const takeChoice = chatChoice(chatTakes.map((candidate) => candidate.id))
  const audioRoutes = [...new Set(['', generateDraft.route, ...generateDraft.tags.map((tag) => `tag:${tag}`), ...generateDraft.routeServers.map((server) => `server:${server.id}`)])]
  const audioRoles = generateDraft.workflow?.roles
  // The workflow's own inputs (lyrics, bpm, ...) as `input:<field id>`, so they never meet the bar's fixed ids.
  const audioInputFields: ChatPageField[] = generateDraft.customFields
    .filter((field) => !isPrivateChatPageKey(field.id) && (generateDraft.customValues[field.id] ?? '').length <= CHAT_PAGE_LIMITS.text)
    .slice(0, 32)
    .map((field) => {
      const select = field.type === 'select' && !!field.options?.length && field.options.length <= CHAT_PAGE_LIMITS.options
      // A reference sound is held as its audio candidate id (the bar orders it as { audio_candidate_id }).
      if (field.type === 'audio') return { id: `input:${field.id}`, label: formatWorkflowFieldLabel(field), type: 'text' as const, value: generateDraft.customValues[field.id] ?? '', hint: 'Audio candidate UUID (from data.takes or list_audio_candidates); empty clears it.' }
      return {
        id: `input:${field.id}`,
        label: formatWorkflowFieldLabel(field),
        type: field.type === 'number' ? 'number' as const : select ? 'select' as const : 'text' as const,
        value: generateDraft.customValues[field.id] ?? '',
        ...(field.type === 'number' ? { min: field.min, max: field.max, integer: Number.isInteger(field.step) && (field.step ?? 0) >= 1, allowEmpty: !field.required } : {}),
        ...(select ? { options: field.options } : {}),
        ...(field.description ? { hint: field.description.slice(0, CHAT_PAGE_LIMITS.hint) } : {}),
      }
    })
  useChatPageRegistration({
    kind: 'audio',
    title: t({ ko: '오디오', en: 'Audio' }),
    resourceId: group?.id ?? null,
    fields: composing ? [
      { id: 'prompt', label: t({ ko: '대표 프롬프트', en: 'Representative prompt' }), type: 'text', value: generateDraft.text, hint: 'English generation prompt of the open effect. Saved to the effect when the user generates or leaves the field; update_audio_group saves it right away.' },
      ...(audioRoles?.seconds ? [{ id: 'seconds', label: t({ ko: '길이(초)', en: 'Length (s)' }), type: 'number' as const, value: generateDraft.prefs.seconds.trim() === '' ? '' : Number(generateDraft.prefs.seconds), min: 0.1, allowEmpty: true, hint: 'Empty = the workflow default length.' }] : []),
      { id: 'count', label: t({ ko: '개수', en: 'Count' }), type: 'number', value: Number(generateDraft.prefs.count), min: 1, max: 50, integer: true },
      ...(audioRoles?.seed ? [{ id: 'seed', label: 'seed', type: 'number' as const, value: generateDraft.prefs.seed.trim() === '' ? '' : Number(generateDraft.prefs.seed), min: 0, integer: true, allowEmpty: true, hint: 'Empty = a random seed each run.' }] : []),
      ...(generateDraft.workflow ? [{ id: 'workflowId', label: t({ ko: '워크플로', en: 'Workflow' }), type: 'select' as const, value: String(generateDraft.workflow.id), options: generateDraft.usable.map((entry) => String(entry.id)), hint: 'Audio workflow the run uses (names in data.audioWorkflows); its own inputs appear as input:<id> fields.' }] : []),
      ...audioInputFields,
      ...(permissions.canGenerate ? [{ id: 'route', label: t({ ko: '서버', en: 'Server' }), type: 'select' as const, value: generateDraft.route, options: audioRoutes, hint: "'' = automatic, tag:<tag> = automatic among servers with that tag, server:<id> = that server (names in data.audioServers)." }] : []),
    ] : [],
    data: {
      project: project ? { id: project.id, name: project.name } : null,
      ...(projects.length > 1 ? { projects: projects.slice(0, 50).map((entry) => ({ id: entry.id, name: entry.name })) } : {}),
      ...(search || filter ? { search: { text: search, filter } } : {}),
      group: group ? { id: group.id, name: group.name, label: group.label, folder: folder?.name ?? null, description: group.description, prompt: group.prompt, isInbox: group.is_inbox } : null,
      screen: editorTake ? 'editor' : view ?? 'work',
      workFilter: { ...work.view, page: work.page, total: work.total },
      checkedTasks: work.selection.map((item) => item.id),
      folders: folders.slice(0, 60).map((item) => ({ id: item.id, name: item.name })),
      ...(reviewing ? { reviewQueue: queue.slice(0, 40).map((item) => ({ id: item.id, name: item.name, groupId: item.group_id })), comparison: pair.map((candidate) => candidate.id) } : {}),
      ...(showingHistory ? { orders: chatOrders.map((order) => ({ id: order.id, groupId: order.group_id, name: order.group_name, status: order.status, count: order.count })) } : {}),
      reviewFilter: reviewTab,
      selectedCandidateIds: selected ? [selected.id] : [],
      groups: chatGroups.map((entry) => ({ id: entry.id, projectId: entry.project_id, name: entry.name, isInbox: entry.is_inbox, pending: entry.pending_review_count, adopted: entry.selected_count, count: entry.candidate_count })),
      takes: chatTakes.map((candidate) => ({ id: candidate.id, name: candidate.name, review: candidate.review, duration: candidate.file.duration })),
      ...(composing && generateDraft.usable.length ? { audioWorkflows: generateDraft.usable.map((entry) => ({ id: entry.id, name: entry.name })) } : {}),
      ...(composing && generateDraft.routeServers.length ? { audioServers: generateDraft.routeServers.map((server) => ({ route: `server:${server.id}`, name: server.name })) } : {}),
      // Coarse on purpose: job progress must not change the page revision under a pending review card.
      ...(ordersQuery.data?.items.some((order) => activeJobCount(order) > 0) ? { generating: true } : {}),
    },
    actions: [
      pageAction('audio.workspace', t({ ko: '오디오 화면 전환', en: 'Switch audio view' }), t({ ko: '작업 목록, 연속 검수, 생성 기록, 연결 폴더로 이동해.', en: 'Open tasks, review, order history or connected folders.' }), pageObject({ screen: pageChoice(['work', 'review', 'history', 'library']) }, ['screen'])),
      ...(project ? [
        pageAction('audio.tasks', t({ ko: '프로젝트 작업 찾기', en: 'Find project tasks' }), t({ ko: '작업 목록을 조건으로 좁혀. folderId를 생략하면 전체, 빈 값이면 그룹 없음. page는 0부터.', en: 'Filter tasks. Omit folderId for all, empty for unfiled. Pages start at zero.' }), pageObject({ text: pageText(200), filter: pageChoice(workFilters), folderId: pageText(64), page: pageNumber(0, undefined, true) })),
        pageAction('audio.history', t({ ko: '생성 기록 찾기', en: 'Find orders' }), '', pageObject({ text: pageText(200), status: pageChoice(['all', 'active', 'completed', 'failed', 'cancelled']) })),
        ...(permissions.canEdit ? [pageAction('audio.add_tasks', t({ ko: '작업 추가', en: 'Add tasks' }), t({ ko: '현재 프로젝트에 여러 작업을 같은 그룹과 프롬프트로 추가해.', en: 'Add tasks sharing a group and prompt to the current project.' }), pageObject({ names: pageArray(pageText(120), 40, 1), folderId: pageText(64), prompt: pageText(8000) }, ['names']), 'save')] : []),
      ] : []),
      ...(work.items.length && !searching && !reviewing && !showingHistory ? [
        pageAction('audio.choose_tasks', t({ ko: '작업 선택', en: 'Select tasks' }), t({ ko: '현재 목록의 작업을 골라. review는 선택 검수, batch는 실행 전 확인 창만 열어.', en: 'Select visible tasks. Review begins listening, batch opens a preview without dispatch.' }), pageObject({ ids: pageArray(pageText(64), 40), next: pageChoice(['select', 'review', ...(permissions.canEdit && permissions.canGenerate ? ['batch'] : [])]) }, ['ids'])),
        ...(permissions.canEdit ? [pageAction('audio.move_tasks', t({ ko: '작업 그룹 이동', en: 'Move tasks' }), t({ ko: '현재 목록의 작업을 같은 프로젝트의 그룹으로 옮겨. 빈 folderId는 그룹 없음.', en: 'Move listed tasks within this project. An empty folderId removes their grouping.' }), pageObject({ ids: pageArray(pageText(64), 40, 1), folderId: pageText(64) }, ['ids', 'folderId']), 'save')] : []),
      ] : []),
      ...(chatOrders.length ? [pageAction('audio.load_order', t({ ko: '주문 열기', en: 'Open order' }), t({ ko: '결과를 열거나 생성 설정을 초안으로 불러와. 실행하지 않아.', en: 'Show results or load settings as a draft without running.' }), pageObject({ id: chatChoice(chatOrders.map((row) => row.id)), mode: pageChoice(permissions.canEdit ? ['result', 'settings'] : ['result']) }, ['id', 'mode']))] : []),
      ...(chatTakes.length ? [pageAction('audio.listen', t({ ko: '후보 듣기', en: 'Listen to take' }), t({ ko: '후보를 듣거나 두 후보를 비교해.', en: 'Play a take or open an A/B comparison.' }), pageObject({ candidateId: takeChoice, compareId: takeChoice }, ['candidateId']))] : []),
      ...(reviewing && queue.length ? [pageAction('audio.queue_take', t({ ko: '검수 후보 열기', en: 'Open queued take' }), '', pageObject({ candidateId: chatChoice(queue.map((item) => item.id)) }, ['candidateId']))] : []),
      ...(projects.length > 1 ? [pageAction('audio.project', t({ ko: '프로젝트 바꾸기', en: 'Switch project' }), t({ ko: '드롭다운의 프로젝트(data.projects)로 바꿔. 트리가 그 프로젝트의 그룹을 보여줘.', en: 'Switch the project dropdown to a listed project (data.projects); the tree then shows its groups.' }), pageObject({ projectId: pageChoice(projects.slice(0, 50).map((entry) => entry.id)) }, ['projectId']))] : []),
      pageAction('audio.search', t({ ko: '트리 검색', en: 'Search the tree' }), t({ ko: '모든 프로젝트에서 작업을 찾아. 결과는 data.groups에 나오고 audio.open으로 열어. 빈 text와 filter 없음이면 검색을 지워. filter: unselected = 채택 안 된 그룹, pending_comments = 답 안 한 코멘트가 있는 그룹.', en: 'Search tasks across every project; results appear in data.groups (open one with audio.open). Empty text and no filter clears the search. filter: unselected = groups without an adopted take, pending_comments = groups with unanswered comments.' }), pageObject({ text: pageText(200), filter: pageChoice(['none', 'unselected', 'pending_comments']) }, ['text'])),
      ...(chatGroups.length ? [pageAction('audio.open', t({ ko: '오디오 작업 열기', en: 'Open audio task' }), t({ ko: '목록(data.groups)의 작업이나 받은 파일을 열어.', en: 'Open a listed group (data.groups).' }), pageObject({ groupId: chatChoice(chatGroups.map((entry) => entry.id)) }, ['groupId']))] : []),
      ...(group ? [pageAction('audio.filter', t({ ko: '검수 탭 바꾸기', en: 'Switch review tab' }), t({ ko: '전체·미검수·채택·보류 탭으로 바꿔.', en: 'Show all, unreviewed, adopted or rejected takes.' }), pageObject({ review: pageChoice(['all', 'pending', 'selected', 'rejected']) }, ['review']))] : []),
      ...(chatTakes.length ? [pageAction('audio.select', t({ ko: '테이크 선택', en: 'Select take' }), t({ ko: '목록(data.takes)의 테이크를 골라 편집 창을 열어.', en: 'Select a listed take (data.takes) and open its editor.' }), pageObject({ candidateId: chatChoice(chatTakes.map((candidate) => candidate.id)) }, ['candidateId']))] : []),
      ...(chatTakes.length && permissions.canEdit ? [
        pageAction('audio.review_candidate', t({ ko: '테이크 검수', en: 'Review take' }), t({ ko: '목록(data.takes)의 테이크를 채택(selected)·보류(rejected)·미검수(pending)로 정해. notes를 주면 검수 메모를 그 값으로 바꿔.', en: 'Mark a listed take (data.takes) adopted (selected), rejected or pending; notes, when given, replaces its review memo.' }), pageObject({ candidateId: takeChoice, review: pageChoice(['selected', 'rejected', 'pending']), notes: pageText(4000) }, ['candidateId', 'review']), 'save'),
        pageAction('audio.edit_candidate', t({ ko: '테이크 편집', en: 'Edit take' }), t({ ko: '편집 패널처럼 구간(start·end초, duration 안)·음량·피치·속도·페이드를 적용해 새 테이크로 저장해. 원본은 남아. 빠진 값은 기본값(전체 구간, 변화 없음).', en: 'Like the editor panel: apply a region (start/end seconds within duration), gain, pitch, speed and fades, saved as a new take; the original stays. Omitted values keep the defaults (whole take, unchanged).' }), pageObject({ candidateId: takeChoice, start: pageNumber(0), end: pageNumber(0), gain_db: pageNumber(-60, 24), pitch_semitones: pageNumber(-24, 24), speed: pageNumber(0.25, 4), fade_in: pageNumber(0, 5), fade_out: pageNumber(0, 5) }, ['candidateId']), 'save'),
      ] : []),
      ...(chatTakes.length ? [pageAction('audio.export', t({ ko: '테이크 내보내기', en: 'Export take' }), t({ ko: '목록의 테이크 하나를 내보내기 설정대로 변환해 이 브라우저로 내려받아.', en: 'Convert one listed take with the export settings and download it in this browser.' }), pageObject({ candidateId: takeChoice }, ['candidateId']), 'save')] : []),
      ...(group && !group.is_inbox && permissions.canEdit ? [pageAction('audio.comment', t({ ko: '코멘트 남기기', en: 'Add comment' }), t({ ko: '열린 작업에 코멘트를 남겨. 답 안 한 코멘트로 쌓여.', en: 'Add a comment to the open task; it stays pending until answered.' }), pageObject({ text: pageText(4000) }, ['text']), 'save')] : []),
      ...(composing && permissions.canGenerate ? [pageAction('audio.generate', t({ ko: '생성', en: 'Generate' }), t({ ko: '생성 바의 지금 값(prompt·count, 워크플로에 있으면 seconds·seed·input:<id>)과 워크플로로 열린 작업을 생성해. 먼저 page_fill로 채워. 진행 중이면 data.generating, 끝나면 data.takes에 나와.', en: 'Generate the open task with the bar\'s current values (prompt, count, and the workflow\'s seconds, seed and input:<id> fields when present) and workflow; fill them with page_fill first. data.generating shows a running order; finished takes appear in data.takes.' }), pageObject({}), 'save')] : []),
    ],
    apply: (patch) => {
      if (composing) { setPanel('generate'); setDetailGroupId(groupId); if (reviewing || showingHistory) setGroupId(groupId, false, 'work') }
      if ('prompt' in patch) generateDraft.setText(String(patch.prompt))
      const prefs: Partial<Record<'seconds' | 'count' | 'seed', string>> = {}
      for (const key of ['seconds', 'count', 'seed'] as const) if (key in patch) prefs[key] = String(patch[key])
      if (Object.keys(prefs).length) generateDraft.setPrefs(prefs)
      if ('workflowId' in patch) generateDraft.setGlobal({ workflowId: Number(patch.workflowId) })
      if ('route' in patch) generateDraft.setGlobal({ route: String(patch.route) })
      // Text inputs go to the effect's draft (saved on generate), numbers, selects and reference sound ids to the workflow's prefs.
      for (const [key, value] of Object.entries(patch)) if (key.startsWith('input:')) generateDraft.setCustomValue(key.slice(6), value === null || value === undefined ? '' : String(value))
    },
    applyAction: async (id, args, assertCurrent) => {
      assertCurrent()
      if (id === 'audio.workspace') {
        if (args.screen === 'review') beginReview('project')
        else setGroupId(args.screen === 'library' ? null : groupId, false, args.screen === 'history' ? 'history' : args.screen === 'library' ? 'library' : 'work')
        return
      }
      if (id === 'audio.history') {
        history.filter(String(args.text ?? ''), (args.status ?? 'all') as AudioHistoryStatus)
        setGroupId(groupId, false, 'history')
        return
      }
      if (id === 'audio.load_order') {
        const order = chatOrders.find((item) => item.id === args.id)
        if (!order) throw new Error('표시된 주문이 아니야.')
        if (args.mode === 'settings') reuseOrder(order)
        else await openOrder(order)
        return
      }
      if (id === 'audio.queue_take') {
        const item = queue.find((row) => row.id === args.candidateId)
        if (!item) throw new Error('현재 검수 목록에 없는 후보야.')
        pickQueue(item)
        return
      }
      if (id === 'audio.listen') {
        const item = chatTakes.find((row) => row.id === args.candidateId)
        if (!item) throw new Error('목록에 없는 후보야.')
        if (args.compareId) {
          const other = chatTakes.find((row) => row.id === args.compareId)
          if (!other || other.id === item.id || group?.is_inbox) throw new Error('비교할 다른 후보를 골라 줘.')
          beginReview('compare')
          setReviewTarget(item.id)
          setCompareIds({ anchor: item.id, ids: [item.id, other.id] })
        }
        setSelectedId(item.id)
        if (!args.compareId) play(item)
        return
      }
      if (id === 'audio.tasks' || id === 'audio.choose_tasks' || id === 'audio.move_tasks' || id === 'audio.add_tasks') {
        if (!project) throw new Error('프로젝트를 열어 줘.')
        const folderId = args.folderId ? String(args.folderId) : null
        if (folderId && !titleByFolder.has(folderId)) throw new Error('이 프로젝트의 그룹이 아니야.')
        if (id === 'audio.tasks') {
          setSearch(''); setDebouncedSearch(''); setFilter(null)
          showWork({ ...initialWorkView, filter: (args.filter ?? 'all') as AudioWorkFilter, folderId: args.folderId === undefined ? undefined : folderId, search: String(args.text ?? '') })
          if (args.page) work.goTo(Number(args.page))
          return
        }
        if (id === 'audio.add_tasks') {
          if (!Array.isArray(args.names)) throw new Error('작업명을 지정해 줘.')
          const created = await createAudioWork(project.id, args.names.map((name) => ({ name: String(name), folder_id: folderId, prompt: String(args.prompt ?? '') })))
          viewChanged(created)
          return
        }
        const ids = new Set((Array.isArray(args.ids) ? args.ids : []).map(String))
        const tasks = work.items.filter((item) => ids.has(item.id))
        if (tasks.length !== ids.size) throw new Error('목록에 없는 작업이야.')
        if (id === 'audio.move_tasks') {
          await moveAudioWork(project.id, [...ids], folderId)
          viewChanged([])
          return
        }
        work.setChecked(ids)
        if (tasks.length && args.next === 'review') beginReview('selection', [...ids])
        if (tasks.length && args.next === 'batch') { setBatch(tasks); setDialog('batch') }
        return
      }
      if (id === 'audio.generate') { await generateDraft.generate(); refreshCounts(); return }
      if (id === 'audio.open') {
        const target = chatGroups.find((entry) => entry.id === String(args.groupId))
        if (!target) throw new Error('목록에 없는 그룹이야.')
        setProjectId(target.project_id)
        openTask(target.id)
        return
      }
      if (id === 'audio.project') {
        const target = projects.slice(0, 50).find((entry) => entry.id === String(args.projectId))
        if (!target) throw new Error('목록에 없는 프로젝트야.')
        if (target.id !== projectId) selectProject(target.id)
        return
      }
      if (id === 'audio.search') {
        const text = String(args.text ?? '').trim()
        setSearch(text)
        setDebouncedSearch(text)
        setFilter(args.filter === 'unselected' || args.filter === 'pending_comments' ? args.filter : null)
        return
      }
      if (id === 'audio.filter') { setPanel('takes'); setDetailGroupId(groupId); if (reviewing || showingHistory) setGroupId(groupId, false, 'work'); setReviewTab(String(args.review) as ReviewTab); setSelectedId(null); return }
      if (id === 'audio.comment') {
        if (!group || group.is_inbox) throw new Error('코멘트를 남길 작업이 열려 있지 않아.')
        await createAudioComment(group.id, String(args.text))
        refreshCounts()
        void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'comments', group.id] })
        return
      }
      if (id === 'audio.review_candidate' || id === 'audio.edit_candidate' || id === 'audio.export') {
        const candidate = chatTakes.find((entry) => entry.id === String(args.candidateId))
        if (!candidate) throw new Error('목록에 없는 테이크야.')
        if (id === 'audio.export') { await downloadAttachment(audioCandidateExportUrl(candidate.id), candidate.name); return }
        if (id === 'audio.review_candidate') {
          await updateReview(candidate, String(args.review) as AudioReview, typeof args.notes === 'string' ? args.notes : undefined)
          refreshAll()
          return
        }
        const duration = candidate.file.duration ?? 0
        const params: AudioEditParams = { ...defaultParams(duration) }
        for (const key of Object.keys(params) as Array<keyof AudioEditParams>) if (typeof args[key] === 'number') params[key] = args[key]
        const problem = duration > 0 ? editProblem(params, duration, t) : t({ ko: '길이를 모르는 테이크는 편집할 수 없어.', en: 'A take without a known length cannot be edited.' })
        if (problem) throw new Error(problem)
        const created = await saveAudioEdit(candidate.id, params, createRandomUuid())
        editSaved(created)
        return
      }
      if (id === 'audio.select') {
        const candidate = chatTakes.find((entry) => entry.id === String(args.candidateId))
        if (!candidate) throw new Error('목록에 없는 테이크야.')
        openEditor(candidate)
        return
      }
      throw new Error('오디오 페이지에 없는 작업이야.')
    },
  }, { preserveOnSearchChange: true })

  /* ---------------------------------------------------------------------------------------------- render */

  const tabs: Array<TextTabItem<ReviewTab>> = group ? [
    { value: 'all', label: t({ ko: '전체', en: 'All' }), icon: List, count: group.candidate_count },
    { value: 'pending', label: t({ ko: '미검수', en: 'Unreviewed' }), icon: CircleDashed, count: group.pending_review_count },
    { value: 'selected', label: t({ ko: '채택', en: 'Adopted' }), icon: CircleCheck, count: group.selected_count },
    { value: 'rejected', label: t({ ko: '보류', en: 'Rejected' }), icon: CirclePause, count: Math.max(0, group.candidate_count - group.selected_count - group.pending_review_count) },
  ] : []
  const inbox = group?.is_inbox === true
  // Where you are, after the page title: the project, then the folder and the effect (or 받은 파일) in it.
  const location = [project?.name, ...(group ? (inbox ? [t({ ko: '받은 파일', en: 'Inbox' })] : [folder?.name, group.name]) : [])]
    .filter((name): name is string => Boolean(name))
  // Takes move within their project: to its effects, or back to its 받은 파일.
  const moveTargets = group ? projectGroups.filter((entry) => entry.id !== group.id && (!entry.is_inbox || !inbox)) : []
  const inboxEffects = moveTargets.filter((entry) => !entry.is_inbox)
  const moveTarget = inboxEffects.find((entry) => entry.id === moveTargetId) ?? inboxEffects[0] ?? null
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = candidatesQuery

  const editSource = inbox ? selected : editorTake
  const editor = editSource && editSource.group_id === groupId ? (
    <AudioEditorPanel
      key={editSource.id}
      candidate={editSource}
      canEdit={permissions.canEdit}
      mode={inbox ? isDesktop ? 'panel' : 'sheet' : 'modal'}
      onClose={inbox ? showTask : () => setEditorTake(null)}
      onSaved={editSaved}
    />
  ) : null

  const exportBusy = exporting || Boolean(exportJobId)
  const toolbarActions = group ? (
    <>
      {permissions.canEdit ? <IconButton size="icon-sm" variant="ghost" label={t({ ko: '업로드', en: 'Upload' })} onClick={() => uploadInputRef.current?.click()}><Upload /></IconButton> : null}
      <IconButton size="icon-sm" variant="ghost" label={exportBusy ? t({ ko: '내보내는 중이야', en: 'Export is in progress' }) : t({ ko: '채택본 내보내기', en: 'Export adopted takes' })} disabled={exportBusy} onClick={() => setExportScope({ groupId: group.id })}><Download /></IconButton>
      {permissions.canEdit ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="icon-sm" variant="ghost" label={t({ ko: '더 보기', en: 'More' })}><MoreHorizontal /></IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!inbox ? <DropdownMenuItem onSelect={() => setDialog('group-edit')}><Pencil />{t({ ko: '작업 수정', en: 'Edit task' })}</DropdownMenuItem> : null}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={!selected}><FolderInput />{t({ ko: '고른 후보 옮기기', en: 'Move the picked take' })}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {moveTargets.length === 0 ? <DropdownMenuItem disabled>{t({ ko: '작업이 없어', en: 'No tasks' })}</DropdownMenuItem> : null}
                {moveTargets.map((entry) => (
                  <DropdownMenuItem key={entry.id} onSelect={() => selected && void moveTakes([selected.id], entry)}>
                    {entry.is_inbox ? t({ ko: '받은 파일', en: 'Inbox' }) : entry.name}
                  </DropdownMenuItem>
                ))}
                {projectGroupsQuery.hasNextPage ? (
                  <DropdownMenuItem disabled={projectGroupsQuery.isFetching} onSelect={(event) => { event.preventDefault(); void projectGroupsQuery.fetchNextPage() }}>
                    {t({ ko: '작업 더 불러오기', en: 'Load more tasks' })}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {permissions.canDelete ? <DropdownMenuItem onSelect={() => setDialog('cleanup')}><Trash2 />{t({ ko: '후보 정리', en: 'Clean up takes' })}</DropdownMenuItem> : null}
            {permissions.canDelete && hasDeletedTakes ? <DropdownMenuItem onSelect={() => setDialog('deleted')}><RotateCcw />{t({ ko: '지운 후보 되돌리기', en: 'Bring back deleted takes' })}</DropdownMenuItem> : null}
            {!inbox && permissions.canDelete ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => void removeGroup(group)}><Trash2 />{t({ ko: '작업 삭제', en: 'Delete task' })}</DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  ) : null

  const takeRows = external && !onPage ? [{ candidate: external, depth: 0 }, ...rows] : rows
  const canCompare = Boolean(group && !inbox && group.candidate_count > 1)
  const chooseFilter = (next: ReviewTab) => { setReviewTab(next); setSelectedId(null) }
  const takeList = (
    <>
      {inbox ? (
        <TextTabs value={reviewTab} items={tabs} onChange={chooseFilter} />
      ) : (
        <div className="flex items-center justify-between gap-2 py-2">
          <Select aria-label={t({ ko: '후보 검수 상태', en: 'Take review status' })} className="w-auto max-w-48" controlSize="compact" value={reviewTab} onChange={(e) => chooseFilter(e.target.value as ReviewTab)}>
            {tabs.map((tab) => <option key={tab.value} value={tab.value}>{tab.label} · {tab.count}</option>)}
          </Select>
          {canCompare ? <Button variant="secondary" size="compact" onClick={() => beginReview('compare')}>{t({ ko: 'A/B 비교', en: 'Compare A/B' })}</Button> : null}
        </div>
      )}
      <div role="listbox" aria-label={t({ ko: '후보', en: 'Takes' })} className={cn('@container min-h-32', !inbox && 'max-h-[min(42dvh,30rem)] overflow-y-auto overscroll-contain')}>
      {visibleOrders.map((order) => (
        <AudioOrderRow
          key={order.id}
          order={order}
          canEdit={permissions.canGenerate && !orderBusy}
          onCancel={() => void controlOrder(order, 'cancel').catch(fail)}
          onRetry={() => void controlOrder(order, 'retry').catch(fail)}
          onDismiss={() => setDismissedOrders((current) => new Set(current).add(order.id))}
        />
      ))}
      {takeRows.map((row) => (
        <AudioCandidateRow
          key={row.candidate.id}
          row={row}
          compact={!inbox}
          selected={row.candidate.id === selectedId}
          canEdit={permissions.canEdit}
          onSelect={() => { setSelectedId(row.candidate.id); if (inbox) setDetailGroupId(groupId) }}
          onPlay={() => { setSelectedId(row.candidate.id); play(row.candidate) }}
          onReview={(next) => void review(row.candidate, next)}
          onDownload={() => void downloadAttachment(audioCandidateExportUrl(row.candidate.id), row.candidate.name).catch(fail)}
          more={() => takeActions(row.candidate)}
          checked={checked.has(row.candidate.id)}
          onCheck={inbox && permissions.canEdit ? (value) => setChecked((current) => {
            const next = new Set(current)
            if (value) next.add(row.candidate.id)
            else next.delete(row.candidate.id)
            return next
          }) : undefined}
          moveTargets={inboxEffects}
          onMove={inbox ? (target) => void moveTakes([row.candidate.id], target) : undefined}
          dragIds={() => (checked.has(row.candidate.id) ? [...checked] : [row.candidate.id])}
        />
      ))}
      {candidatesQuery.isPending ? <LoadingState /> : candidatesQuery.isError ? (
        <ErrorState
          title={t({ ko: '후보를 불러오지 못했어.', en: 'Could not load takes.' })}
          error={candidatesQuery.error}
          onRetry={() => void candidatesQuery.refetch()}
          isRetrying={candidatesQuery.isFetching}
        />
      ) : rows.length === 0 && visibleOrders.length === 0 ? (
        <EmptyState size="compact" className="text-center" title={t({ ko: '후보가 없어', en: 'No takes' })}
          action={!inbox && permissions.canEdit && !reviewFilter ? <Button variant="secondary" size="sm" onClick={() => setPanel('generate')}>{t({ ko: '첫 후보 만들기', en: 'Create first take' })}</Button> : null} />
      ) : null}
        {hasNextPage ? <Button size="compact" variant="ghost" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>{t({ ko: '후보 더 보기', en: 'Load more takes' })}</Button> : null}
      </div>
    </>
  )
  const generatePanel = group && !inbox && (group.description || permissions.canEdit) ? (
    <div className="space-y-3 pt-3">
      {group.description ? <EffectDescription key={group.id} text={group.description} /> : null}
      {permissions.canEdit ? (
        <AudioGenerateBar key={group.id} group={group} draft={generateDraft} autoFocus={freshGroupId === group.id}
          canGenerate={permissions.canGenerate} canAddWorkflow={permissions.canAddWorkflow}
          onPromptSaved={refreshCounts} onOpenSettings={(workflowId) => { setSettingsWorkflowId(workflowId); setDialog('settings') }}
          onOrdered={(order) => { onOrdered(order); setPanel('takes'); refreshCounts() }} />
      ) : null}
    </div>
  ) : null
  const decisions = {
    canEdit: permissions.canEdit, busy: Boolean(reviewingId), onReview: review, onEdit: openEditor,
    onReuse: selected?.order_id ? () => void loadRecipe(selected).catch(fail) : undefined,
  }
  const detailTabs: TextTabItem<typeof panel>[] = [
    { value: 'takes', label: t({ ko: '후보', en: 'Takes' }), count: group?.candidate_count, icon: AudioLines },
    ...(generatePanel ? [{ value: 'generate' as const, label: t({ ko: '생성', en: 'Generate' }), icon: WandSparkles }] : []),
    { value: 'comments', label: t({ ko: '코멘트', en: 'Comments' }), count: group?.comment_count, icon: MessageSquare },
  ]
  const activePanel = panel === 'generate' && !generatePanel ? 'takes' : panel
  const stepTask = (step: number) => {
    const target = work.items[currentIndex + step]
    if (target) openTask(target.id, { replace: true })
  }
  const detail = group ? (
    <div key={group.id} className="h-full min-w-0" onDragOver={(event) => {
      if (permissions.canEdit && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true) }
    }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
      <div className={activePanel === 'takes' ? 'flex max-h-full flex-col' : undefined}>
        <div className={cn('flex min-h-11 items-center gap-1 text-xs text-muted-foreground', dragging && 'bg-primary/10')}>
          <span className="mr-auto min-w-0 truncate">{[project?.name, folder?.name].filter(Boolean).join(' / ')}</span>
          <IconButton size="icon-xs" variant="ghost" disabled={currentIndex < 1} label={t({ ko: '이전 작업', en: 'Previous task' })} onClick={() => stepTask(-1)}><ChevronUp /></IconButton>
          <IconButton size="icon-xs" variant="ghost" disabled={currentIndex >= work.items.length - 1} label={t({ ko: '다음 작업', en: 'Next task' })} onClick={() => stepTask(1)}><ChevronDown /></IconButton>
        </div>
        <div className="mb-2 flex min-w-0 flex-wrap items-center gap-1">
          {wide ? <h2 title={group.name} className="mr-auto min-w-0 flex-1 truncate text-lg font-bold">{group.name}</h2> : null}
          <div className={wide ? 'order-last w-full' : 'mr-auto min-w-0 flex-1'}>
            <Button size="compact" variant="subtle" className="max-w-full" disabled={!permissions.canEdit} onClick={() => setDialog('group-edit')}>
              <span className="truncate font-mono">{group.label}</span>
            </Button>
          </div>
          {toolbarActions}
        </div>
        <TextTabs value={activePanel} items={detailTabs} onChange={setPanel} ariaLabel={t({ ko: '작업 상세', en: 'Task details' })} />
        {activePanel === 'takes' ? takeList : null}
        {activePanel === 'takes' && selected ? <div className="shrink-0 py-3"><TakeDecisions candidate={selected} {...decisions} /></div> : null}
      </div>
      {activePanel === 'generate' ? generatePanel : activePanel === 'comments' ? (
        <div className="pt-3"><AudioCommentsDialog inline open group={group} canEdit={permissions.canEdit} canDelete={permissions.canDelete} onClose={() => setPanel('takes')} onChanged={refreshCounts} /></div>
      ) : selected ? (
        <div className="border-t border-line pt-3">
          <p className="mb-2 truncate text-xs text-muted-foreground">{selected.name}</p>
          <AudioCandidateNotes key={selected.id} candidate={selected} canEdit={permissions.canEdit} />
        </div>
      ) : null}
    </div>
  ) : groupQuery.isError ? <ErrorState error={groupQuery.error} onRetry={() => void groupQuery.refetch()} /> : groupId ? <LoadingState /> : null

  const saveView = () => {
    const name = savedName.trim()
    if (!name) return
    const next = [...work.saved.filter((entry) => entry.name !== name), { ...work.view, name }]
    if (!work.updateSaved(next)) { fail(new Error(t({ ko: '이 브라우저에 저장할 수 없어.', en: 'This browser cannot save the view.' }))); return }
    setDialog(null)
  }
  const removeSavedView = (name: string) => {
    const previous = work.saved
    if (work.updateSaved(previous.filter((entry) => entry.name !== name))) {
      showSnackbar({ message: t({ ko: '저장한 보기를 지웠어.', en: 'Saved view removed.' }), action: { label: t({ ko: '실행 취소', en: 'Undo' }), onClick: () => { work.updateSaved(previous) } } })
    }
  }
  const allGroups = [...new Map([...projectGroups, ...work.items].map((task) => [task.id, task])).values()]
  const sidebar = reviewing ? (
    <AudioReviewRail items={queue} total={queueTotal} scope={reviewScope} activeId={anchor?.id}
      canUseSelection={Boolean(work.selection.length || selectionScope.length)} onScope={beginReview} onPick={(entry) => pickQueue(entry)}
      page={reviewPage} onPage={setReviewPage} />
  ) : (
        <AudioSidebar
          projects={projects}
          hasMoreProjects={projectsQuery.hasNextPage}
          loadingProjects={projectsQuery.isFetching}
          onMoreProjects={() => void projectsQuery.fetchNextPage()}
          project={project}
          onSelectProject={selectProject}
          groups={allGroups}
          work={project && !inbox ? {
            navigation: <WorkNavigation active={!showingHistory} summary={summary} view={work.view} onChange={showWork} />,
            saved: <SavedWorkViews views={work.saved} onChange={showWork} onRemove={removeSavedView} />,
            folderId: work.view.folderId,
            onFolder: (folderId) => showWork({ ...initialWorkView, folderId, sort: work.view.sort }),
            onCreate: newTasks,
          } : undefined}
          folders={folders}
          searchResults={searchResults}
          hasMoreGroups={searching ? groupSearchQuery.hasNextPage : projectGroupsQuery.hasNextPage}
          loadingGroups={searching ? groupSearchQuery.isFetching : projectGroupsQuery.isFetching}
          onMoreGroups={() => void (searching ? groupSearchQuery.fetchNextPage() : projectGroupsQuery.fetchNextPage())}
          listError={searching ? groupSearchQuery.error : projectGroupsQuery.error}
          onRetryGroups={() => void (searching ? groupSearchQuery.refetch() : projectGroupsQuery.refetch())}
          expandedFolders={expanded}
          onToggleFolder={expand}
          activeGroupId={groupId}
          onSelectGroup={(entry) => {
            setProjectId(entry.project_id)
            openTask(entry.id, { expand: !entry.is_inbox })
          }}
          search={search}
          onSearchChange={setSearch}
          filter={filter}
          onFilterChange={setFilter}
          canEdit={permissions.canEdit}
          canDelete={permissions.canDelete}
          exporting={exportBusy}
          onNewProject={() => setDialog('project-new')}
          onEditProject={(entry) => { setEditingProject(entry); setDialog('project-edit') }}
          onExportProject={(entry) => setExportScope({ projectId: entry.id })}
          onCleanupProject={(entry) => { setEditingProject(entry); setDialog('project-cleanup') }}
          onDeleteProject={(entry) => void removeProject(entry)}
          onCreateGroup={createEffect}
          onCreateFolder={createFolder}
          onRenameFolder={renameFolder}
          onDeleteFolder={(entry) => void removeFolder(entry)}
          onMoveGroup={(entry, folderId) => void moveEffect(entry, folderId)}
          onDropCandidates={(target, ids) => void moveTakes(ids, target)}
          onDropFiles={(target, files) => void upload(target, files)}
        />
  )

  const heading = work.view.folderId === null ? t({ ko: '그룹 없음', en: 'Unfiled' })
    : (work.view.folderId && titleByFolder.get(work.view.folderId)) || t(workLabels[work.view.filter])
  const newWork = permissions.canEdit && project ? (
    <Button size="sm" onClick={() => newTasks(work.view.folderId ?? null)}><Plus />{t({ ko: '새 작업', en: 'New task' })}</Button>
  ) : null
  const controls = (
    <div className="flex min-w-0 items-center gap-1">
      {summary?.failed_orders || summary?.active_orders ? (
        <Button size="compact" variant="subtle" onClick={() => {
          history.filter('', summary.active_orders ? 'active' : 'failed')
          setGroupId(groupId, false, 'history')
        }}>
          {summary.active_orders ? t({ ko: '생성 중 {n}', en: '{n} active' }, { n: summary.active_orders }) : t({ ko: '실패 {n}', en: '{n} failed' }, { n: summary.failed_orders })}
        </Button>
      ) : null}
      {permissions.canEdit ? <IconButton variant="ghost" size="icon-sm" label={t({ ko: '연결 폴더에서 가져오기', en: 'Import from connected folders' })} onClick={() => setGroupId(null, false, 'library')}><FolderInput /></IconButton> : null}
      {newWork}
    </div>
  )
  const selection = work.selection
  const mainList = (
    <section className="@container flex min-h-0 min-w-0 flex-1 flex-col">
      <PageToolbar title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{heading}</span><span className="text-sm font-normal text-muted-foreground">{work.total}</span></span>} actions={controls} sticky={false} />
      <WorkViewControls view={work.view} onChange={showWork} onSave={() => { setSavedName(work.view.search.trim() || heading); setDialog('view') }} />
      {group && currentIndex < 0 && work.query.isSuccess && work.settled && !work.query.isFetching ? (
        <div className="mb-2 flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="shrink-0">{t({ ko: '이 페이지 밖의 작업', en: 'Task outside this page' })}</span>
          {wide ? <span className="truncate">{group.name}</span> : <Button variant="subtle" size="compact" className="min-w-0 shrink" onClick={showTask}>
            <span className="truncate">{group.name}</span><Maximize2 />
          </Button>}
        </div>
      ) : null}
      {selection.length > 0 ? (
        <div className="mb-2 flex flex-wrap items-center gap-1 rounded-md bg-primary/10 px-2 py-1 text-xs">
          <span className="mr-auto font-semibold">{t({ ko: '{n}개 선택', en: '{n} selected' }, { n: selection.length })}</span>
          {permissions.canEdit ? <Button variant="ghost" size="compact" onClick={() => { setBatch(selection); setDialog('move') }}>{t({ ko: '그룹 이동', en: 'Move' })}</Button> : null}
          <Button variant="ghost" size="compact" onClick={() => beginReview('selection')}>{t({ ko: '선택 검수', en: 'Review' })}</Button>
          {permissions.canGenerate && permissions.canEdit ? <Button variant="secondary" size="compact" onClick={() => { setBatch(selection); setDialog('batch') }}>{t({ ko: '일괄 생성', en: 'Generate batch' })}</Button> : null}
          <IconButton size="icon-xs" variant="ghost" label={t({ ko: '선택 해제', en: 'Clear selection' })} onClick={() => work.setChecked(new Set())}><X /></IconButton>
        </div>
      ) : null}
      <div className="min-h-0 flex-1 scroll-pt-10 overflow-auto overscroll-contain" key={work.page}>
        {work.query.isPending ? <LoadingState /> : work.query.error ? (
          <ErrorState error={work.query.error} onRetry={() => void work.query.refetch()} />
        ) : work.items.length ? (
          <AudioWorkList items={work.items} folders={titleByFolder} activeId={groupId} canEdit={permissions.canEdit}
            checked={work.checked} onCheck={work.setChecked} onListen={playTask}
            onOpen={(task) => openTask(task.id)} onDropTakes={(ids, target) => void moveTakes(ids, target)}
            onDropFiles={(target, files) => void upload({ groupId: target.id }, files)} />
        ) : (
          <EmptyState icon={ListMusic} title={summary?.all ? t({ ko: '조건에 맞는 작업이 없어', en: 'No matching tasks' }) : t({ ko: '아직 작업이 없어', en: 'No tasks yet' })}
            action={summary?.all ? <Button variant="secondary" size="sm" onClick={() => showWork(initialWorkView)}>{t({ ko: '전체 작업 보기', en: 'Show all tasks' })}</Button> : null} />
        )}
      </div>
      <CompactPager className="py-2" page={work.page} pages={work.pages} onPageChange={(page) => { wasFiltered.current = true; work.goTo(page) }} />
    </section>
  )

  const transport = selected && group && !isFileTrackKey(playerKey) && (!reviewing || anchor) && !(inbox && checked.size) ? (
    <AudioTransport key={selected.id} candidate={selected} name={inbox ? t({ ko: '받은 파일', en: 'Inbox' }) : group.name}
      memoryKey={memory.recent} start={start} loop={loop} onLoop={() => setLoop((prev) => !prev)} onLocate={showTask}
      onToggle={() => play(selected)} onMove={move} />
  ) : null
  const fixedLayout = !inbox || reviewing || showingHistory
  const listTitle = reviewing ? t({ ko: '연속 검수', en: 'Review' }) : t({ ko: '생성 기록', en: 'Order history' })
  return (
    <AudioTabs summary={summary}>
    <div style={{ '--shell-content-height': 'calc(100dvh - var(--theme-shell-header-height) - var(--shell-bottom-inset) - var(--audio-transport))' } as CSSProperties}
      className={transport ? '[--audio-transport:6.25rem] sm:[--audio-transport:4.75rem]' : '[--audio-transport:0px]'}>
    <PageWithSidebar
      storageKey={reviewing ? 'audio-review' : 'audio'} sidebar={sidebar}
      sidebarLabel={reviewing ? t({ ko: '검수 대기 목록', en: 'Review queue' }) : t({ ko: '프로젝트와 작업', en: 'Projects and tasks' })}
      sidebarWidth={reviewing ? 278 : 228}
      className={fixedLayout ? 'h-[calc(var(--shell-content-height)-var(--page-top-offset,0px))]' : 'pb-(--audio-transport)'}
      contentClassName={cn(fixedLayout && 'flex min-h-0 flex-col overflow-hidden pb-0')}
      sidebarFooter={reviewing ? null : (
        <>
          <IconButton variant="ghost" size="icon-sm" label={t({ ko: '오디오 설정', en: 'Audio settings' })} onClick={() => { setSettingsWorkflowId(null); setDialog('settings') }}><SlidersHorizontal /></IconButton>
          {project ? <Button variant="secondary" size="compact" disabled={exportBusy} onClick={() => setExportScope({ projectId: project.id })}>{t({ ko: '채택본 내보내기', en: 'Export picks' })}{summary ? ` · ${summary.selected_candidates}` : ''}</Button> : null}
        </>
      )}
      toolbar={reviewing || showingHistory ? (
        <PageToolbar sticky={false} title={listTitle} start={<span className="truncate text-sm text-muted-foreground">{project?.name}</span>}
          actions={<Button variant="ghost" size="compact" onClick={() => setGroupId(groupId, false, 'work')}>{t({ ko: '작업 목록', en: 'Tasks' })}</Button>} />
      ) : inbox ? (
        <PageToolbar title={group?.name} start={<IconButton variant="ghost" size="icon-sm" label={t({ ko: '작업 목록으로', en: 'Back to tasks' })} onClick={() => showWork(initialWorkView)}><ArrowLeft /></IconButton>} actions={<div className="flex items-center gap-1">{toolbarActions}<GenerationLayoutControls wide={isDesktop} /></div>}>
          <span className="truncate text-xs text-muted-foreground">{location.slice(0, -1).join(' / ')}</span>
        </PageToolbar>
      ) : !project ? <PageToolbar sticky={false} title={t({ ko: '작업 목록', en: 'Tasks' })} /> : <></>}
    >
      <input
        ref={uploadInputRef}
        type="file"
        multiple
        hidden
        accept="audio/*,.wav,.ogg,.mp3,.flac,.m4a,.aac,.opus"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          if (group) void upload({ groupId: group.id }, files)
        }}
      />
      {exportJob.job ? <RuntimeJobProgress job={exportJob.job} cancel={exportJob.cancel} isCancelling={exportJob.isCancelling} className="mb-4" /> : null}
      {projectsQuery.isError ? <ErrorState error={projectsQuery.error} onRetry={() => void projectsQuery.refetch()} />
        : projectsQuery.isPending ? <LoadingState /> : !projects.length ? (
        <EmptyState
          icon={AudioLines}
          title={t({ ko: '아직 프로젝트가 없어', en: 'No projects yet' })}
          action={permissions.canEdit ? <Button size="sm" onClick={() => setDialog('project-new')}><Plus />{t({ ko: '새 프로젝트', en: 'New project' })}</Button> : undefined}
        />
      ) : !project ? <LoadingState /> : reviewing ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4">
          {(!comparing && pending.isPending) || (comparing && candidatesQuery.isPending) ? <LoadingState /> : !comparing && pending.isError ? (
            <ErrorState error={pending.error} onRetry={() => void pending.refetch()} />
          ) : !queue.length ? (
            <EmptyState icon={CircleCheck} title={t({ ko: '이 범위에 검수할 후보가 없어', en: 'No takes left to review' })}
              action={<Button variant="secondary" size="sm" onClick={() => setGroupId(groupId, false, 'work')}>{t({ ko: '작업 목록으로', en: 'Back to tasks' })}</Button>} />
          ) : groupQuery.isError || candidatesQuery.isError ? (
            <ErrorState error={groupQuery.error ?? candidatesQuery.error} onRetry={() => { void groupQuery.refetch(); void candidatesQuery.refetch() }} />
          ) : group && selected && first && pair.length ? (
            <AudioCompareStage group={group} pair={pair} candidates={candidateItems} current={selected} start={start}
              onSwitch={switchAt} onPair={changeLane} onMove={move} onBack={showTask} {...decisions} advance={!comparing && selected.id === anchor?.id}
              onLoadMore={hasNextPage && !isFetchingNextPage ? () => void fetchNextPage() : undefined} />
          ) : <LoadingState />}
        </div>
      ) : showingHistory ? (
        <AudioHistory history={history} canEdit={permissions.canEdit} accountId={accountId} busy={orderBusy}
          onControl={(order, operation) => void controlOrder(order, operation).catch(fail)}
          onOpen={(order) => void openOrder(order).catch(fail)} onReuse={reuseOrder} />
      ) : inbox && group ? (
        <div
          className={cn('relative', dragging && 'after:pointer-events-none after:absolute after:inset-0 after:rounded-md after:border-2 after:border-dashed after:border-primary')}
          onDragOver={(event) => {
            if (!permissions.canEdit || !event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }}
          onDrop={onDrop}
        >
          <PageBlockLayout
            surface="audio"
            wide={isDesktop}
            stickyClassName="top-[calc(var(--theme-shell-header-height)+var(--page-top-offset,0px)+4.5rem)]"
            stackClassName="space-y-3"
            blocks={{
              takes: takeList,
              editor: isDesktop && editor ? (
                <aside className="max-h-[calc(100dvh-var(--theme-shell-header-height)-6rem)] overflow-y-auto overscroll-contain">
                  {editor}
                </aside>
              ) : null,
            }}
          />
        </div>
      ) : (
        <div ref={setWorkspace} className="flex min-h-0 min-w-0 flex-1 gap-(--page-gutter)">
          {mainList}
          {wide && detail ? (
            <aside className="-mr-(--page-gutter) w-[clamp(21rem,28vw,28rem)] shrink-0 overflow-y-auto overscroll-contain border-l border-line px-5 pt-1 pb-6" aria-label={t({ ko: '작업 상세', en: 'Task details' })}>
              {detail}
            </aside>
          ) : null}
        </div>
      )}
      {!reviewing && !showingHistory && !inbox && !wide && detailOpen && group ? (
        <BottomDrawerSheet open title={group.name} onClose={closeDetail} ariaLabel={t({ ko: '작업 상세', en: 'Task details' })} footer={null}
          headerActions={<IconButton size="icon-sm" variant="ghost" label={t({ ko: '접기', en: 'Close' })} onClick={closeDetail}><X /></IconButton>}>
          {detail}
        </BottomDrawerSheet>
      ) : null}
      {!inbox ? editor : null}
      {!reviewing && !showingHistory && inbox && !isDesktop && selected && detailOpen ? (
        <BottomDrawerSheet open title={selected.name} onClose={closeDetail} ariaLabel={t({ ko: '편집', en: 'Edit' })}>
          {editor}
        </BottomDrawerSheet>
      ) : null}

      {!reviewing && !showingHistory && inbox && checked.size > 0 ? (
        <SelectionActionBar
          selectedCount={checked.size}
          onClear={() => setChecked(new Set())}
          actions={(
            <>
              <Select className="h-8 w-44" aria-label={t({ ko: '옮길 작업', en: 'Move to' })} value={moveTarget?.id ?? ''} disabled={inboxEffects.length === 0} onChange={(event) => setMoveTargetId(event.target.value)}>
                {inboxEffects.length === 0 ? <option value="">{t({ ko: '작업이 없어', en: 'No tasks' })}</option> : null}
                {inboxEffects.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </Select>
              {projectGroupsQuery.hasNextPage ? <Button variant="ghost" size="sm" disabled={projectGroupsQuery.isFetching} onClick={() => void projectGroupsQuery.fetchNextPage()}>{t({ ko: '작업 더 불러오기', en: 'Load more tasks' })}</Button> : null}
              <SelectionBarAction icon={FolderInput} label={t({ ko: '옮기기', en: 'Move' })} variant="default" disabled={!moveTarget} onClick={() => moveTarget && void moveTakes([...checked], moveTarget)} />
            </>
          )}
        />
      ) : null}

      {project && (dialog === 'new' || dialog === 'move') ? (
        <AudioWorkDialog projectId={project.id} folders={folders} source={group} initialFolder={dialog === 'new' ? newFolder : null} moving={dialog === 'move' ? batch : undefined}
          draft={generateDraft} onClose={() => setDialog(null)} onDone={viewChanged} />
      ) : null}
      {dialog === 'batch' ? (
        <AudioBatchGenerateDialog groups={batch} draft={generateDraft} canGenerate={permissions.canGenerate && permissions.canEdit} onOrdered={onOrdered}
          onClose={(sent) => {
            setDialog(null)
            if (sent.length) {
              work.setChecked(new Set(batch.filter((task) => !sent.includes(task.id)).map((task) => task.id)))
              refreshCounts()
            }
          }} />
      ) : null}
      {dialog === 'view' ? (
        <NameDialog open title={t({ ko: '현재 조건 저장', en: 'Save this view' })} label={t({ ko: '보기 이름', en: 'View name' })}
          value={savedName} onChange={setSavedName} maxLength={80}
          submitLabel={work.saved.some((item) => item.name === savedName.trim()) ? t({ ko: '덮어쓰기', en: 'Replace' }) : t({ ko: '저장', en: 'Save' })}
          onClose={() => setDialog(null)} onSubmit={saveView} />
      ) : null}
      {project && exportScope ? (
        <AudioExportPreviewDialog projectId={project.id} groupId={'groupId' in exportScope ? exportScope.groupId : undefined} busy={exportBusy}
          onClose={() => setExportScope(null)} onExport={(format) => void runExport(exportScope, format)} />
      ) : null}

      <AudioProjectDialog
        open={dialog === 'project-new' || dialog === 'project-edit'}
        project={dialog === 'project-edit' ? editingProject : null}
        onClose={() => setDialog(null)}
        onSaved={(saved) => {
          const created = dialog === 'project-new'
          setDialog(null)
          refreshCounts()
          if (created) {
            selectProject(saved.id)
          }
        }}
      />
      <AudioProjectCleanupDialog
        open={dialog === 'project-cleanup'}
        project={editingProject}
        onClose={() => setDialog(null)}
        onDone={() => {
          setDialog(null)
          setSelectedId(null)
          setChecked(new Set())
          refreshAll()
        }}
        onRestored={refreshAll}
      />
      <AudioGroupDialog
        open={dialog === 'group-edit'}
        group={group}
        folders={folders}
        takenLabels={projectGroups.filter((entry) => entry.id !== group?.id).map((entry) => entry.label)}
        onClose={() => setDialog(null)}
        onSaved={() => {
          setDialog(null)
          refreshCounts()
        }}
        onDelete={() => group && void removeGroup(group)}
      />
      {group ? (
        <>
          <AudioCleanupDialog open={dialog === 'cleanup'} group={group} onClose={() => setDialog(null)} onDone={() => { setDialog(null); setSelectedId(null); refreshAll() }} onRestored={refreshAll} />
          <AudioDeletedTakesDialog open={dialog === 'deleted'} group={group} onClose={() => setDialog(null)} onDone={() => { setDialog(null); refreshAll() }} />
        </>
      ) : null}
      <AudioSettingsDialog open={dialog === 'settings'} canManage={permissions.canManageWorkflows} focusWorkflowId={settingsWorkflowId} onClose={() => setDialog(null)} />
    </PageWithSidebar>
    {transport}
    </div>
    </AudioTabs>
  )
}

/** Project/effect delete confirmation; delete protection (readable by admins) decides whether released files can come back. */
function AudioDeleteDescription({ text }: { text: string }) {
  const { t } = useI18n()
  const auth = useAuthStatusQuery().data
  const protectedDelete = useQuery({
    queryKey: ['app-settings'],
    queryFn: getAppSettings,
    enabled: (query) => auth?.isAdmin === true && query.state.data === undefined,
    retry: false,
  }).data?.general.deleteProtection.enabled
  const outcome = protectedDelete === true
    ? t({ ko: '휴지통으로 보내고 되돌릴 수 있어.', en: 'Moves to the Recycle Bin and can be undone.' })
    : protectedDelete === false
      ? t({ ko: '영구 삭제돼. 되돌릴 수 없어.', en: 'Permanently deleted. This cannot be undone.' })
      : t({ ko: '보호 설정에 따라 영구 삭제될 수 있어.', en: 'Deletion may be permanent depending on the protection setting.' })
  return <span aria-live="polite">{`${text} ${outcome}`}</span>
}

/** The effect's description folded to two lines; the chevron appears only when it actually runs longer. */
function EffectDescription({ text }: { text: string }) {
  const { t } = useI18n()
  const ref = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)

  useEffect(() => {
    const node = ref.current
    if (!node || expanded) return
    const measure = () => setOverflowing(node.scrollHeight > node.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [text, expanded])

  return (
    <div className="flex items-start gap-1">
      <p ref={ref} className={cn('min-w-0 flex-1 text-sm whitespace-pre-wrap break-words text-muted-foreground', !expanded && 'line-clamp-2')}>{text}</p>
      {overflowing || expanded ? (
        <IconButton variant="ghost" size="icon-xs" className="shrink-0" label={expanded ? t({ ko: '접기', en: 'Collapse' }) : t({ ko: '펼치기', en: 'Expand' })} onClick={() => setExpanded((value) => !value)}>
          {expanded ? <ChevronUp /> : <ChevronDown />}
        </IconButton>
      ) : null}
    </div>
  )
}

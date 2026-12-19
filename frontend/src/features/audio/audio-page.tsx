import { CHAT_PAGE_LIMITS, CONTENT_PERMISSIONS, isPrivateChatPageKey, type ChatPageField } from '@conai/shared'
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { AudioLines, ChevronDown, ChevronUp, CircleCheck, CircleDashed, CirclePause, Download, FolderInput, List, MessageSquare, MoreHorizontal, Pencil, Plus, RotateCcw, Trash2, Upload } from 'lucide-react'
import { PageToolbar } from '@/components/common/page-toolbar'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { RuntimeJobProgress } from '@/components/common/runtime-job-progress'
import { SelectionActionBar, SelectionBarAction } from '@/components/common/selection-action-bar'
import { BottomDrawerSheet } from '@/components/ui/bottom-drawer-sheet'
import { Button } from '@/components/ui/button'
import { CountBadge } from '@/components/ui/count-badge'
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
import { Tip } from '@/components/ui/tooltip'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { isFileTrackKey } from '@/features/files/audio-queue'
import { formatWorkflowFieldLabel } from '@/features/image-generation/components/workflow-field-disclosure-card'
import { pageAction, pageChoice, pageNumber, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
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
  createAudioGroup,
  deleteAudioFolder,
  deleteAudioGroup,
  deleteAudioProject,
  downloadAttachment,
  getAudioGroup,
  getAudioProject,
  listAudioCandidates,
  listAudioFolders,
  listAudioGroups,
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
import { AudioEditorPanel, defaultParams, editProblem } from './audio-editor-panel'
import { AudioGenerateBar, useAudioGenerateDraft } from './audio-generate-bar'
import { autoAudioLabel } from './audio-naming'
import { audioPlayer } from './audio-player'
import { AUDIO_SHORTCUT_ACTIONS, normalizeShortcutKey, shouldIgnoreReviewKey, useAudioShortcuts } from './audio-shortcuts'
import { AudioSettingsDialog } from './audio-settings-dialog'
import { AudioSidebar, AudioSidebarFooter, type AudioSidebarFilter } from './audio-sidebar'

const PROJECT_STORAGE_KEY = 'conai:audio:project'
/** Longer id lists are passed as text (checked on apply): listing every id in the schema fills the page view. */
const CHAT_CHOICES_INLINE = 20
const chatChoice = (ids: string[]) => ids.length <= CHAT_CHOICES_INLINE ? pageChoice(ids) : pageText(64)
const FOLDERS_STORAGE_KEY = 'conai:audio:folders'
const PAGE_SIZE = 200
/** Failed orders stay listed (with retry) for a day. */
const FAILED_ORDER_WINDOW_MS = 24 * 60 * 60 * 1000

type Dialog = 'project-new' | 'project-edit' | 'project-cleanup' | 'group-edit' | 'comments' | 'cleanup' | 'deleted' | 'settings' | null
type ReviewTab = 'all' | AudioReview

function readStored(key: string) {
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStored(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // Storage blocked: the choice still holds for this visit.
  }
}

function readExpanded(): Set<string> {
  try {
    const value = JSON.parse(readStored(FOLDERS_STORAGE_KEY) ?? '[]') as unknown
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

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

/** /audio — the sound-effect workspace: projects ▸ folders (그룹) ▸ effects (audio groups), takes, review, editing, generation and export. */
export function AudioPage() {
  return (
    <GenerationLayoutProvider>
      <AudioPageContent />
    </GenerationLayoutProvider>
  )
}

function AudioPageContent() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const isDesktop = useDesktopPageLayout()
  const permissions = useAudioPermissions()
  const shortcuts = useAudioShortcuts()
  const [searchParams, setSearchParams] = useSearchParams()
  const groupId = searchParams.get('group')
  const [storedProjectId, setProjectIdState] = useState<string | null>(() => readStored(PROJECT_STORAGE_KEY))
  const [expanded, setExpanded] = useState<Set<string>>(readExpanded)
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [filter, setFilter] = useState<AudioSidebarFilter>(null)
  const [reviewTab, setReviewTab] = useState<ReviewTab>('all')
  const [selectedId, setSelectedId] = useState<string | null>(null)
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
  const lastSelectedRef = useRef<AudioCandidate | null>(null)
  const fail = useCallback((error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' }), [showSnackbar, t])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 250)
    return () => window.clearTimeout(timer)
  }, [search])
  const searching = Boolean(debouncedSearch.trim()) || filter !== null

  const setProjectId = useCallback((id: string) => {
    setProjectIdState(id)
    writeStored(PROJECT_STORAGE_KEY, id)
  }, [])
  const setGroupId = useCallback((id: string | null, replace = false) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (id) next.set('group', id)
      else next.delete('group')
      return next
    }, { replace })
  }, [setSearchParams])
  const expand = useCallback((id: string, open?: boolean) => {
    setExpanded((current) => {
      const next = new Set(current)
      if (open ?? !next.has(id)) next.add(id)
      else next.delete(id)
      writeStored(FOLDERS_STORAGE_KEY, JSON.stringify([...next]))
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
  const generateDraft = useAudioGenerateDraft(group, group !== null && !group.is_inbox && permissions.canGenerate)
  // The open group decides the project. The URL (?group=) updates in a router transition, a render after the
  // remembered project, so comparing the two mid-switch would bounce the click back to the old group.
  const projectId = group?.project_id ?? storedProjectId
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
  const effects = useMemo(() => projectGroups.filter((entry) => !entry.is_inbox), [projectGroups])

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

  // Without a group in the URL (or after it was deleted), open the first effect of the project. 받은 파일 opens only
  // when picked: a project without effects shows the "add an effect" state instead.
  useEffect(() => {
    if (!projectId || !projectGroupsQuery.isSuccess || searching) return
    const missing = !groupId || groupQuery.isError
    if (!missing) return
    const next = effects[0]?.id ?? null
    if (next !== groupId) setGroupId(next, true)
  }, [projectId, projectGroupsQuery.isSuccess, effects, groupId, group, groupQuery.isError, searching, setGroupId])

  const reviewFilter = reviewTab === 'all' ? null : reviewTab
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
  const selected = rows.find((row) => row.candidate.id === selectedId)?.candidate ?? (lastSelectedRef.current?.id === selectedId ? lastSelectedRef.current : null)
  useEffect(() => { if (selected) lastSelectedRef.current = selected }, [selected])
  useEffect(() => {
    setSelectedId(null)
    setChecked(new Set())
  }, [groupId])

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

  /* ---------------------------------------------------------------------------------------------- review */

  const review = useCallback(async (candidate: AudioCandidate, next: AudioReview) => {
    if (!permissions.canEdit || candidate.review === next) return
    queryClient.setQueriesData<InfiniteData<AudioCandidatePage>>({ queryKey: [AUDIO_QUERY_KEY, 'candidates', candidate.group_id] }, (data) => data && {
      ...data,
      pages: data.pages.map((page) => ({ ...page, items: page.items.map((item) => (item.id === candidate.id ? { ...item, review: next } : item)) })),
    })
    try {
      await setAudioReview(candidate.id, { review: next })
    } catch (error) {
      fail(error)
      void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'candidates', candidate.group_id] })
    }
    refreshCounts()
    if (reviewFilter) void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'candidates', candidate.group_id] })
  }, [permissions.canEdit, queryClient, fail, refreshCounts, reviewFilter])

  const play = useCallback((candidate: AudioCandidate) => audioPlayer.toggle(candidate.id), [])
  const move = useCallback((step: number, autoplay = false) => {
    if (rows.length === 0) return
    const index = rows.findIndex((row) => row.candidate.id === selectedId)
    const nextIndex = index === -1 ? (step > 0 ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, index + step))
    const next = rows[nextIndex].candidate
    if (next.id === selectedId) return
    setSelectedId(next.id)
    if (autoplay) audioPlayer.play(next.id)
  }, [rows, selectedId])

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (shouldIgnoreReviewKey(event)) return
      const key = normalizeShortcutKey(event.key)
      const action = AUDIO_SHORTCUT_ACTIONS.find((entry) => shortcuts[entry] === key)
      if (!action) return
      event.preventDefault()
      if (event.repeat) return
      if (action === 'next') return move(1)
      if (action === 'previous') return move(-1)
      if (!selected) return
      if (action === 'play') return play(selected)
      if (action === 'select') return void review(selected, 'selected')
      // Rejecting or parking a take moves on to the next one and plays it.
      void review(selected, action === 'reject' ? 'rejected' : 'pending')
      move(1, true)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shortcuts, move, selected, play, review])

  // Leaving stops the workspace's own sound; a file-store track (the shell's mini player) plays on.
  useEffect(() => () => { if (!isFileTrackKey(audioPlayer.state.key)) audioPlayer.stop() }, [])

  /* ---------------------------------------------------------------------------------------------- projects / effects */

  const createEffect = async (targetProjectId: string, name: string, folderId: string | null = null) => {
    try {
      // Name allocation needs all conflicting labels, not just the currently visible directory page.
      const siblings = await listAudioGroups(targetProjectId, { search: autoAudioLabel(name).replace(/_\[00\]$/, '') })
      const created = await createAudioGroup(targetProjectId, { name, label: autoAudioLabel(name, siblings.map((entry) => entry.label)), folder_id: folderId })
      setProjectId(targetProjectId)
      setFreshGroupId(created.id)
      setGroupId(created.id)
      refreshCounts()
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
        ? t({ ko: '"{name}" 그룹만 지워. 안의 효과음 {count}개는 그룹 밖으로 나와.', en: 'Only the group "{name}" goes; its {count} effects move out of it.' }, { name: target.name, count: inside })
        : t({ ko: '"{name}" 그룹을 지워.', en: 'Delete the group "{name}".' }, { name: target.name }),
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (!ok) return
    try {
      await deleteAudioFolder(target.id)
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
      description: <AudioDeleteDescription text={t({ ko: '"{name}"의 효과음과 후보 {count}개를 모두 지워.', en: 'Deletes all effects and {count} takes of "{name}".' }, { name: target.name, count: target.candidate_count })} />,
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
      title: t({ ko: '효과음 삭제', en: 'Delete effect' }),
      description: <AudioDeleteDescription text={t({ ko: '"{name}"의 후보 {count}개를 지워.', en: 'Deletes {count} takes of "{name}".' }, { name: target.name, count: target.candidate_count })} />,
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (!ok) return
    try {
      await deleteAudioGroup(target.id)
      setDialog(null)
      setGroupId(null)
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
  const runExport = async (scope: { groupId: string } | { projectId: string }) => {
    setExporting(true)
    try {
      const result = await startAudioExport(scope)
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

  // The chat moves around the tree (the open project's groups, or the search results), the review tabs and the takes;
  // reviewing stays here.
  const chatGroups = (searchResults ? Object.values(searchResults).flatMap((entries) => entries ?? []) : projectGroups).slice(0, 200)
  const chatTakes = rows.slice(0, 200).map((row) => row.candidate)
  // The generate bar's inputs, while it is shown.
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
      reviewFilter: reviewTab,
      selectedCandidateIds: selected ? [selected.id] : [],
      groups: chatGroups.map((entry) => ({ id: entry.id, projectId: entry.project_id, name: entry.name, isInbox: entry.is_inbox })),
      takes: chatTakes.map((candidate) => ({ id: candidate.id, name: candidate.name, review: candidate.review, duration: candidate.file.duration })),
      ...(composing && generateDraft.usable.length ? { audioWorkflows: generateDraft.usable.map((entry) => ({ id: entry.id, name: entry.name })) } : {}),
      ...(composing && generateDraft.routeServers.length ? { audioServers: generateDraft.routeServers.map((server) => ({ route: `server:${server.id}`, name: server.name })) } : {}),
      // Coarse on purpose: job progress must not change the page revision under a pending review card.
      ...(ordersQuery.data?.items.some((order) => activeJobCount(order) > 0) ? { generating: true } : {}),
    },
    actions: [
      ...(projects.length > 1 ? [pageAction('audio.project', t({ ko: '프로젝트 바꾸기', en: 'Switch project' }), t({ ko: '드롭다운의 프로젝트(data.projects)로 바꿔. 트리가 그 프로젝트의 그룹을 보여줘.', en: 'Switch the project dropdown to a listed project (data.projects); the tree then shows its groups.' }), pageObject({ projectId: pageChoice(projects.slice(0, 50).map((entry) => entry.id)) }, ['projectId']))] : []),
      pageAction('audio.search', t({ ko: '트리 검색', en: 'Search the tree' }), t({ ko: '모든 프로젝트에서 효과음 그룹을 찾아. 결과는 data.groups에 나오고 audio.open으로 열어. 빈 text와 filter 없음이면 검색을 지워. filter: unselected = 채택 안 된 그룹, pending_comments = 답 안 한 코멘트가 있는 그룹.', en: 'Search effect groups across every project; results appear in data.groups (open one with audio.open). Empty text and no filter clears the search. filter: unselected = groups without an adopted take, pending_comments = groups with unanswered comments.' }), pageObject({ text: pageText(200), filter: pageChoice(['none', 'unselected', 'pending_comments']) }, ['text'])),
      ...(chatGroups.length ? [pageAction('audio.open', t({ ko: '오디오 그룹 열기', en: 'Open audio group' }), t({ ko: '목록(data.groups)의 효과음 그룹이나 받은 파일을 열어.', en: 'Open a listed group (data.groups).' }), pageObject({ groupId: chatChoice(chatGroups.map((entry) => entry.id)) }, ['groupId']))] : []),
      ...(group ? [pageAction('audio.filter', t({ ko: '검수 탭 바꾸기', en: 'Switch review tab' }), t({ ko: '전체·미검수·채택·보류 탭으로 바꿔.', en: 'Show all, unreviewed, adopted or rejected takes.' }), pageObject({ review: pageChoice(['all', 'pending', 'selected', 'rejected']) }, ['review']))] : []),
      ...(chatTakes.length ? [pageAction('audio.select', t({ ko: '테이크 선택', en: 'Select take' }), t({ ko: '목록(data.takes)의 테이크를 골라 편집 패널을 열어.', en: 'Select a listed take (data.takes) and open its editor.' }), pageObject({ candidateId: chatChoice(chatTakes.map((candidate) => candidate.id)) }, ['candidateId']))] : []),
      ...(chatTakes.length && permissions.canEdit ? [
        pageAction('audio.review_candidate', t({ ko: '테이크 검수', en: 'Review take' }), t({ ko: '목록(data.takes)의 테이크를 채택(selected)·보류(rejected)·미검수(pending)로 정해. notes를 주면 검수 메모를 그 값으로 바꿔.', en: 'Mark a listed take (data.takes) adopted (selected), rejected or pending; notes, when given, replaces its review memo.' }), pageObject({ candidateId: takeChoice, review: pageChoice(['selected', 'rejected', 'pending']), notes: pageText(4000) }, ['candidateId', 'review']), 'save'),
        pageAction('audio.edit_candidate', t({ ko: '테이크 편집', en: 'Edit take' }), t({ ko: '편집 패널처럼 구간(start·end초, duration 안)·음량·피치·속도·페이드를 적용해 새 테이크로 저장해. 원본은 남아. 빠진 값은 기본값(전체 구간, 변화 없음).', en: 'Like the editor panel: apply a region (start/end seconds within duration), gain, pitch, speed and fades, saved as a new take; the original stays. Omitted values keep the defaults (whole take, unchanged).' }), pageObject({ candidateId: takeChoice, start: pageNumber(0), end: pageNumber(0), gain_db: pageNumber(-60, 24), pitch_semitones: pageNumber(-24, 24), speed: pageNumber(0.25, 4), fade_in: pageNumber(0, 5), fade_out: pageNumber(0, 5) }, ['candidateId']), 'save'),
      ] : []),
      ...(chatTakes.length ? [pageAction('audio.export', t({ ko: '테이크 내보내기', en: 'Export take' }), t({ ko: '목록의 테이크 하나를 내보내기 설정대로 변환해 이 브라우저로 내려받아.', en: 'Convert one listed take with the export settings and download it in this browser.' }), pageObject({ candidateId: takeChoice }, ['candidateId']), 'save')] : []),
      ...(group && !group.is_inbox && permissions.canEdit ? [pageAction('audio.comment', t({ ko: '코멘트 남기기', en: 'Add comment' }), t({ ko: '열린 효과음 그룹에 코멘트를 남겨. 답 안 한 코멘트로 쌓여.', en: 'Add a comment to the open effect group; it stays pending until answered.' }), pageObject({ text: pageText(4000) }, ['text']), 'save')] : []),
      ...(composing && permissions.canGenerate ? [pageAction('audio.generate', t({ ko: '생성', en: 'Generate' }), t({ ko: '생성 바의 지금 값(prompt·count, 워크플로에 있으면 seconds·seed·input:<id>)과 워크플로로 열린 효과음을 생성해. 먼저 page_fill로 채워. 진행 중이면 data.generating, 끝나면 data.takes에 나와.', en: 'Generate the open effect with the bar\'s current values (prompt, count, and the workflow\'s seconds, seed and input:<id> fields when present) and workflow; fill them with page_fill first. data.generating shows a running order; finished takes appear in data.takes.' }), pageObject({}), 'save')] : []),
    ],
    apply: (patch) => {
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
      if (id === 'audio.generate') { await generateDraft.generate(); return }
      if (id === 'audio.open') {
        const target = chatGroups.find((entry) => entry.id === String(args.groupId))
        if (!target) throw new Error('목록에 없는 그룹이야.')
        setProjectId(target.project_id)
        setGroupId(target.id)
        return
      }
      if (id === 'audio.project') {
        const target = projects.slice(0, 50).find((entry) => entry.id === String(args.projectId))
        if (!target) throw new Error('목록에 없는 프로젝트야.')
        if (target.id !== projectId) { setProjectId(target.id); setGroupId(null) }
        return
      }
      if (id === 'audio.search') {
        const text = String(args.text ?? '').trim()
        setSearch(text)
        setDebouncedSearch(text)
        setFilter(args.filter === 'unselected' || args.filter === 'pending_comments' ? args.filter : null)
        return
      }
      if (id === 'audio.filter') { setReviewTab(String(args.review) as ReviewTab); setSelectedId(null); return }
      if (id === 'audio.comment') {
        if (!group || group.is_inbox) throw new Error('코멘트를 남길 효과음 그룹이 열려 있지 않아.')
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
          await setAudioReview(candidate.id, { review: String(args.review) as AudioReview, ...(typeof args.notes === 'string' ? { notes: args.notes } : {}) })
          refreshAll()
          return
        }
        const duration = candidate.file.duration ?? 0
        const params: AudioEditParams = { ...defaultParams(duration) }
        for (const key of Object.keys(params) as Array<keyof AudioEditParams>) if (typeof args[key] === 'number') params[key] = args[key]
        const problem = duration > 0 ? editProblem(params, duration, t) : t({ ko: '길이를 모르는 테이크는 편집할 수 없어.', en: 'A take without a known length cannot be edited.' })
        if (problem) throw new Error(problem)
        const created = await saveAudioEdit(candidate.id, params, createRandomUuid())
        refreshAll()
        setSelectedId(created.id)
        return
      }
      if (id === 'audio.select') {
        if (!chatTakes.some((candidate) => candidate.id === String(args.candidateId))) throw new Error('목록에 없는 테이크야.')
        setSelectedId(String(args.candidateId))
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
  const loadMoreRef = useRef<HTMLDivElement>(null)
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = candidatesQuery
  useEffect(() => {
    const node = loadMoreRef.current
    if (!node || !hasNextPage) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting) && !isFetchingNextPage) void fetchNextPage()
    }, { rootMargin: '400px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasNextPage, isFetchingNextPage, fetchNextPage])

  const editor = selected ? (
    <AudioEditorPanel
      key={selected.id}
      candidate={selected}
      canEdit={permissions.canEdit}
      showHeader={isDesktop}
      onClose={() => setSelectedId(null)}
      onSaved={(created) => {
        refreshAll()
        setSelectedId(created.id)
      }}
    />
  ) : null

  const exportBusy = exporting || Boolean(exportJobId)
  const toolbarActions = group ? (
    <>
      <span className="relative inline-flex">
        <IconButton size="icon-sm" variant="ghost" disabled={inbox} label={inbox ? t({ ko: '받은 파일에는 코멘트를 남길 수 없어', en: 'Comments are unavailable in the inbox' }) : t({ ko: '코멘트', en: 'Comments' })} onClick={() => setDialog('comments')}><MessageSquare /></IconButton>
        {group.pending_comment_count > 0 ? <CountBadge corner="top-right" count={group.pending_comment_count} /> : null}
      </span>
      {permissions.canEdit ? <IconButton size="icon-sm" variant="ghost" label={t({ ko: '업로드', en: 'Upload' })} onClick={() => uploadInputRef.current?.click()}><Upload /></IconButton> : null}
      <IconButton size="icon-sm" variant="ghost" label={exportBusy ? t({ ko: '내보내는 중이야', en: 'Export is in progress' }) : t({ ko: '채택본 내보내기', en: 'Export adopted takes' })} disabled={exportBusy} onClick={() => void runExport({ groupId: group.id })}><Download /></IconButton>
      {permissions.canEdit ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="icon-sm" variant="ghost" label={t({ ko: '더 보기', en: 'More' })}><MoreHorizontal /></IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {!inbox ? <DropdownMenuItem onSelect={() => setDialog('group-edit')}><Pencil />{t({ ko: '효과음 수정', en: 'Edit effect' })}</DropdownMenuItem> : null}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger disabled={!selected}><FolderInput />{t({ ko: '고른 후보 옮기기', en: 'Move the picked take' })}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                {moveTargets.length === 0 ? <DropdownMenuItem disabled>{t({ ko: '효과음이 없어', en: 'No effects' })}</DropdownMenuItem> : null}
                {moveTargets.map((entry) => (
                  <DropdownMenuItem key={entry.id} onSelect={() => selected && void moveTakes([selected.id], entry)}>
                    {entry.is_inbox ? t({ ko: '받은 파일', en: 'Inbox' }) : entry.name}
                  </DropdownMenuItem>
                ))}
                {projectGroupsQuery.hasNextPage ? (
                  <DropdownMenuItem disabled={projectGroupsQuery.isFetching} onSelect={(event) => { event.preventDefault(); void projectGroupsQuery.fetchNextPage() }}>
                    {t({ ko: '효과음 더 불러오기', en: 'Load more effects' })}
                  </DropdownMenuItem>
                ) : null}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            {permissions.canDelete ? <DropdownMenuItem onSelect={() => setDialog('cleanup')}><Trash2 />{t({ ko: '후보 정리', en: 'Clean up takes' })}</DropdownMenuItem> : null}
            {permissions.canDelete && hasDeletedTakes ? <DropdownMenuItem onSelect={() => setDialog('deleted')}><RotateCcw />{t({ ko: '지운 후보 되돌리기', en: 'Bring back deleted takes' })}</DropdownMenuItem> : null}
            {!inbox && permissions.canDelete ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => void removeGroup(group)}><Trash2 />{t({ ko: '효과음 삭제', en: 'Delete effect' })}</DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  ) : null

  return (
    <PageWithSidebar
      storageKey="audio"
      sidebarLabel={t({ ko: '프로젝트와 효과음', en: 'Projects and effects' })}
      sidebarWidth={256}
      sidebar={(
        <AudioSidebar
          projects={projects}
          hasMoreProjects={projectsQuery.hasNextPage}
          loadingProjects={projectsQuery.isFetching}
          onMoreProjects={() => void projectsQuery.fetchNextPage()}
          project={project}
          onSelectProject={(id) => {
            if (id === projectId) return
            setProjectId(id)
            setGroupId(null)
          }}
          groups={projectGroups}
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
            setGroupId(entry.id)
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
          onExportProject={(entry) => void runExport({ projectId: entry.id })}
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
      )}
      sidebarFooter={(
        <AudioSidebarFooter
          canEdit={permissions.canEdit}
          onNewProject={() => setDialog('project-new')}
          onOpenSettings={() => { setSettingsWorkflowId(null); setDialog('settings') }}
        />
      )}
      toolbar={(
        // The file name chip shares the actions' row: on a phone the title takes the first line and chip + icons the
        // second, instead of title, chip and icons each taking their own.
        <PageToolbar
          title={t('pageAccessCatalog.audio')}
          start={location.length ? (
            <span className="min-w-0 truncate text-sm text-muted-foreground">
              {location.slice(0, -1).map((name) => `${name} / `).join('')}
              <span className="font-medium text-foreground">{location[location.length - 1]}</span>
            </span>
          ) : undefined}
        >
          {group?.label && !inbox ? (
            <Tip content={permissions.canEdit ? t({ ko: '내보낼 파일명: 눌러서 바꾸기', en: 'Export file name: click to change' }) : t({ ko: '내보낼 파일명', en: 'Export file name' })}>
              {/* The span carries the tooltip while the button is disabled (a disabled button gets no pointer events). */}
              <span className="inline-flex min-w-0" tabIndex={permissions.canEdit ? undefined : 0}>
                <Button
                  variant="subtle"
                  size="xs"
                  className="min-w-0 shrink"
                  disabled={!permissions.canEdit}
                  onClick={() => setDialog('group-edit')}
                >
                  <span className="truncate font-mono">{group.label}</span>
                </Button>
              </span>
            </Tip>
          ) : null}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {toolbarActions}
            <GenerationLayoutControls wide={isDesktop} />
          </div>
        </PageToolbar>
      )}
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

      {projectsQuery.isSuccess && projects.length === 0 ? (
        <EmptyState
          icon={AudioLines}
          title={t({ ko: '아직 프로젝트가 없어', en: 'No projects yet' })}
          action={permissions.canEdit ? <Button size="sm" onClick={() => setDialog('project-new')}><Plus />{t({ ko: '새 프로젝트', en: 'New project' })}</Button> : undefined}
        />
      ) : !group && project && projectGroupsQuery.isSuccess && effects.length === 0 && !groupId ? (
        <EmptyState
          icon={AudioLines}
          title={t({ ko: '아직 효과음이 없어', en: 'No effects yet' })}
          action={permissions.canEdit ? <NewEffectButton key={project.id} onCreate={(name) => createEffect(project.id, name)} /> : undefined}
        />
      ) : null}

      {group ? (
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
            stickyClassName="top-[calc(var(--theme-shell-header-height)+4.5rem)]"
            stackClassName="space-y-3"
            blocks={{
              generate: !inbox && (group.description || permissions.canEdit) ? (
                <div className="space-y-3">
                  {!inbox && group.description ? <EffectDescription key={`description:${group.id}`} text={group.description} /> : null}
                  {!inbox && permissions.canEdit ? (
                    <AudioGenerateBar
                      key={group.id}
                      group={group}
                      draft={generateDraft}
                      autoFocus={freshGroupId === group.id}
                      canGenerate={permissions.canGenerate}
                      canAddWorkflow={permissions.canAddWorkflow}
                      onPromptSaved={refreshCounts}
                      onOpenSettings={(workflowId) => { setSettingsWorkflowId(workflowId); setDialog('settings') }}
                      onOrdered={(order) => {
                        queryClient.setQueryData([AUDIO_QUERY_KEY, 'orders', group.id], (current: { items: typeof order[]; total: number } | undefined) => ({
                          items: [order, ...(current?.items ?? []).filter((entry) => entry.id !== order.id)],
                          total: (current?.total ?? 0) + 1,
                        }))
                        void queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY, 'orders', group.id] })
                      }}
                    />
                  ) : null}
                </div>
              ) : null,
              takes: (
                <div>
                  <TextTabs value={reviewTab} items={tabs} onChange={(value) => { setReviewTab(value); setSelectedId(null) }} />
                  <div role="listbox" aria-label={t({ ko: '후보', en: 'Takes' })} className="@container min-h-40">
                    {visibleOrders.map((order) => (
                      <AudioOrderRow
                        key={order.id}
                        order={order}
                        canEdit={permissions.canGenerate}
                        onCancel={() => void cancelAudioOrder(order.id).then(refreshAll, fail)}
                        onRetry={() => void Promise.all(order.jobs.filter((job) => job.status === 'failed').map((job) => retryAudioOrderJob(order.id, job.idx))).then(refreshAll, fail)}
                        onDismiss={() => setDismissedOrders((current) => new Set(current).add(order.id))}
                      />
                    ))}
                    {rows.map((row) => (
                      <AudioCandidateRow
                        key={row.candidate.id}
                        row={row}
                        selected={row.candidate.id === selectedId}
                        canEdit={permissions.canEdit}
                        onSelect={() => setSelectedId(row.candidate.id)}
                        onPlay={() => { setSelectedId(row.candidate.id); play(row.candidate) }}
                        onReview={(next) => void review(row.candidate, next)}
                        onDownload={() => void downloadAttachment(audioCandidateExportUrl(row.candidate.id), row.candidate.name).catch(fail)}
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
                      <EmptyState size="compact" className="text-center" title={t({ ko: '후보가 없어', en: 'No takes' })} />
                    ) : null}
                    <div ref={loadMoreRef} className="h-px" />
                  </div>
                </div>
              ),
              editor: isDesktop && editor ? (
                <aside className="max-h-[calc(100dvh-var(--theme-shell-header-height)-6rem)] overflow-y-auto overscroll-contain">
                  {editor}
                </aside>
              ) : null,
            }}
          />
        </div>
      ) : null}

      {!isDesktop && selected ? (
        <BottomDrawerSheet open title={selected.name} onClose={() => setSelectedId(null)} ariaLabel={t({ ko: '편집', en: 'Edit' })}>
          {editor}
        </BottomDrawerSheet>
      ) : null}

      {inbox && checked.size > 0 ? (
        <SelectionActionBar
          selectedCount={checked.size}
          onClear={() => setChecked(new Set())}
          actions={(
            <>
              <Select className="h-8 w-44" aria-label={t({ ko: '옮길 효과음', en: 'Move to' })} value={moveTarget?.id ?? ''} disabled={inboxEffects.length === 0} onChange={(event) => setMoveTargetId(event.target.value)}>
                {inboxEffects.length === 0 ? <option value="">{t({ ko: '효과음이 없어', en: 'No effects' })}</option> : null}
                {inboxEffects.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
              </Select>
              {projectGroupsQuery.hasNextPage ? <Button variant="ghost" size="sm" disabled={projectGroupsQuery.isFetching} onClick={() => void projectGroupsQuery.fetchNextPage()}>{t({ ko: '효과음 더 불러오기', en: 'Load more effects' })}</Button> : null}
              <SelectionBarAction icon={FolderInput} label={t({ ko: '옮기기', en: 'Move' })} variant="default" disabled={!moveTarget} onClick={() => moveTarget && void moveTakes([...checked], moveTarget)} />
            </>
          )}
        />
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
            setProjectId(saved.id)
            setGroupId(null)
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
          <AudioCommentsDialog open={dialog === 'comments'} group={group} canEdit={permissions.canEdit} canDelete={permissions.canDelete} onClose={() => setDialog(null)} onChanged={refreshCounts} />
          <AudioCleanupDialog open={dialog === 'cleanup'} group={group} onClose={() => setDialog(null)} onDone={() => { setDialog(null); setSelectedId(null); refreshAll() }} onRestored={refreshAll} />
          <AudioDeletedTakesDialog open={dialog === 'deleted'} group={group} onClose={() => setDialog(null)} onDone={() => { setDialog(null); refreshAll() }} />
        </>
      ) : null}
      <AudioSettingsDialog open={dialog === 'settings'} canManage={permissions.canManageWorkflows} focusWorkflowId={settingsWorkflowId} onClose={() => setDialog(null)} />
    </PageWithSidebar>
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

/** The empty project's one action: name a new effect in a dialog; the new effect opens with its prompt focused. */
function NewEffectButton({ onCreate }: { onCreate: (name: string) => Promise<boolean> }) {
  const { t } = useI18n()
  const [name, setName] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async () => {
    if (!name?.trim() || busy) return
    setBusy(true)
    const created = await onCreate(name.trim())
    setBusy(false)
    if (created) setName(null)
  }
  return <>
    <Button size="sm" onClick={() => setName('')}><Plus />{t({ ko: '효과음 추가', en: 'Add effect' })}</Button>
    {name !== null ? (
      <NameDialog
        open
        title={t({ ko: '새 효과음', en: 'New effect' })}
        label={t({ ko: '새 효과음 이름', en: 'New effect name' })}
        submitLabel={t({ ko: '추가', en: 'Add' })}
        maxLength={120}
        value={name}
        onChange={setName}
        onSubmit={() => void submit()}
        onClose={() => setName(null)}
        busy={busy}
      />
    ) : null}
  </>
}

import { useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { ArrowDown, ArrowUp, AudioLines, Download, Folder, FolderInput, FolderOpen, FolderUp, MoreHorizontal, Music, Pause, Pencil, Play, RefreshCw, Reply, Search, Trash2, Unlink, Upload } from 'lucide-react'
import { CONTENT_PERMISSIONS, type StoredAudioSubfolder, type StoredAudioTrack, type StoredAudioTrackSortKey, type StoredFileEntry } from '@conai/shared'
import { MoveDialog, NameDialog } from '@/components/common/entry-dialogs'
import { PageToolbar } from '@/components/common/page-toolbar'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { PathBreadcrumbs } from '@/components/common/path-breadcrumbs'
import { SearchField } from '@/components/common/search-field'
import { SelectionActionBar, SelectionBarAction } from '@/components/common/selection-action-bar'
import { ActionContextMenu, ActionMenuButton, type ActionMenuEntry } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Chip, ToggleChip } from '@/components/ui/chip'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { ListRow } from '@/components/ui/list-row'
import { LoadingState } from '@/components/ui/loading-state'
import { Select } from '@/components/ui/select'
import { SidebarNav } from '@/components/ui/sidebar'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Text } from '@/components/ui/text'
import { useAudioPlayerFor, useAudioPlayerKey } from '@/features/audio/audio-player'
import { SendToAudioDialog, useCanSendToAudio } from '@/features/audio/send-to-audio-dialog'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { useChatDockedBesidePage } from '@/features/codex-chat/chat-reference'
import { useCodexChatReference } from '@/features/codex-chat/codex-chat-context'
import { pageAction, pageArray, pageChoice, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { useChatPageDataPermissions } from '@/features/codex-chat/use-chat-page-permissions'
import { useI18n } from '@/i18n'
import { triggerBrowserDownload } from '@/lib/api-client'
import { FILES_QUERY_KEY, deleteStoredFiles, listAudioTracks, moveStoredFiles, reindexAudioFiles, renameStoredFile, storedFileDownloadUrl } from '@/lib/api-files'
import { getErrorMessage } from '@/lib/error-message'
import { getAppSettings } from '@/lib/api-settings-general'
import { setDragCountBadge } from '@/lib/drag-count-badge'
import { formatFileSize } from '@/lib/format-size'
import { hasOpenDialog } from '@/lib/keyboard-shortcut'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { TrackCover, formatTrackFormat, formatTrackTime } from './audio-library-player-bar'
import { AudioMountSidebarGroup, useAudioMountChange, useAudioMounts } from './audio-mounts-sidebar'
import { audioQueue, audioTrackKey, isFileTrackKey, useAudioQueue, type AudioQueueSource } from './audio-queue'
import { FileListSurface } from './file-list-surface'
import { entriesFromPickedFolder, runTreeUpload, startTreeUpload, treeUploadRunning, useTreeUploadProgress, type UploadEntry } from './folder-upload'
import { StoreFolderSidebarGroup, useStoreFolders } from './store-folders'
import { SystemFolderSidebarGroup, type SystemFolderLocation } from './system-folder-browser'
import { TrashSidebarItem } from './trash-browser'
import { TreeUploadStatus } from './tree-upload-status'
import { useEntryDrop } from './use-entry-drop'
import { WorkspaceSidebarGroup } from './workspace-projects'

/** Tracks per request; the list fetches the first page and the pages around what is on screen, never all of them. */
const PAGE_SIZE = 100
/** `h-12` rows: Virtuoso skips measuring each one. */
const ROW_HEIGHT = 48
/** Tracks the connected chat sees: what is on screen, at most this many. */
const CHAT_TRACK_LIMIT = 100
const AUDIO_FORMATS = ['wav', 'mp3', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'weba'] as const
const AUDIO_ACCEPT = '.mp3,.wav,.flac,.ogg,.oga,.opus,.m4a,.aac,.weba'
/** The server takes at most this many ids per request (move, delete). */
const SELECTION_LIMIT = 200
const SORT_KEYS: readonly StoredAudioTrackSortKey[] = ['name', 'path', 'duration', 'artist', 'album', 'modified', 'size']
type TrackSort = { sort: StoredAudioTrackSortKey; direction: 'asc' | 'desc' }
type NameDraft = { id: string; name: string } | null

const trackEntry = (track: StoredAudioTrack): StoredFileEntry => ({ id: track.id, parentId: track.parentId, name: track.name, kind: 'file', mimeType: null, size: track.size, createdAt: track.createdAt, updatedAt: track.updatedAt })
const trackSubtitle = (track: StoredAudioTrack) => [track.audio?.title, [track.audio?.artist, track.audio?.album].filter(Boolean).join(' · ')].filter(Boolean).join(' — ')

/** One track row: select, play, cover, name and tags, folder, length, format, size and its actions (menu also on right-click). */
function TrackRow({ track, index, checked, onCheck, onPlay, onOpenFolder, menu, actions, focusable, draggable, onDragStart, onDragEnd }: {
  track: StoredAudioTrack
  index: number
  checked: boolean
  onCheck: (on: boolean) => void
  onPlay: () => void
  /** Open the folder the track is in (its folder column). */
  onOpenFolder?: () => void
  menu: ActionMenuEntry[]
  actions: ReactNode
  /** The keyboard row: the list's one tab stop. */
  focusable: boolean
  draggable: boolean
  onDragStart: (event: DragEvent) => void
  onDragEnd: () => void
}) {
  const { t } = useI18n()
  const player = useAudioPlayerFor(audioTrackKey(track.id))
  const loaded = player.key !== null
  const subtitle = track.audio?.status === 'error' ? t({ ko: '읽지 못한 파일', en: 'Unreadable file' }) : trackSubtitle(track)
  const folderLabel = track.folderPath.split('/').join(' / ')
  return (
    <ActionContextMenu entries={menu}>
      <ListRow interactive selected={checked} current={loaded} tabIndex={focusable ? 0 : -1} data-row-index={index} data-entry-id={track.id} className="h-12" onDoubleClick={onPlay} draggable={draggable} onDragStart={onDragStart} onDragEnd={onDragEnd}>
        <span className="flex shrink-0 items-center gap-2">
          <Checkbox checked={checked} onCheckedChange={(value) => onCheck(value === true)} aria-label={t({ ko: '{name} 선택', en: 'Select {name}' }, { name: track.name })} />
          <IconButton size="icon-sm" variant={player.playing ? 'default' : 'ghost'} label={player.playing ? t({ ko: '일시정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onClick={onPlay}>{player.playing ? <Pause /> : <Play />}</IconButton>
          <TrackCover track={track} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate leading-5 text-foreground">{track.name}</span>
          {subtitle ? <span className="truncate text-xs leading-4 text-muted-foreground">{subtitle}</span> : null}
        </span>
        <span className="hidden w-40 min-w-0 md:flex xl:w-56">
          {onOpenFolder && folderLabel ? (
            <Button variant="ghost" size="xs" className="-ml-2 max-w-full" title={folderLabel} onClick={(event) => { event.stopPropagation(); onOpenFolder() }} onDoubleClick={(event) => event.stopPropagation()}>
              <span className="truncate">{folderLabel}</span>
            </Button>
          ) : <span className="truncate text-xs text-muted-foreground">{folderLabel}</span>}
        </span>
        <span className="w-14 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums">{formatTrackTime(track.audio?.duration)}</span>
        <span className="hidden w-20 shrink-0 font-mono text-2xs text-muted-foreground lg:block">{formatTrackFormat(track)}</span>
        <span className="hidden w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums md:block">{formatFileSize(track.size)}</span>
        <span className="flex w-8 shrink-0 items-center justify-end gap-1 sm:w-26">{actions}</span>
      </ListRow>
    </ActionContextMenu>
  )
}

/** A subfolder above the tracks: a click opens it in the audio view; tracks dropped on it move there. */
function FolderRow({ folder, index, focusable, menu, dropAttributes, onOpen }: {
  folder: StoredAudioSubfolder
  index: number
  focusable: boolean
  menu: ActionMenuEntry[]
  dropAttributes: Record<`data-${string}`, string | undefined>
  onOpen: () => void
}) {
  const { t, formatNumber } = useI18n()
  // The ⋯ button and its menu (portalled, but still inside the row for React events) are not a click on the row.
  const open = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.currentTarget.contains(event.target) && !event.target.closest('button')) onOpen()
  }
  return (
    <ActionContextMenu entries={menu}>
      <div {...dropAttributes} className="data-[drop-target=true]:bg-primary/20 data-[drop-target=true]:ring-2 data-[drop-target=true]:ring-primary/60 data-[drop-target=true]:ring-inset">
        <ListRow interactive tabIndex={focusable ? 0 : -1} data-row-index={index} className="h-12" onClick={open}>
          <span className="flex w-24 shrink-0 justify-end">
            <span className="flex size-8 items-center justify-center"><Folder className="size-5 text-warning" aria-hidden /></span>
          </span>
          <span className="min-w-0 flex-1 truncate text-foreground">{folder.name}</span>
          <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{t({ ko: '{count}곡', en: '{count} tracks' }, { count: formatNumber(folder.audioCount) })}</span>
          <span className="flex w-8 shrink-0 items-center justify-end sm:w-26">
            <ActionMenuButton size="icon-sm" label={t({ ko: '더 보기', en: 'More' })} entries={menu} />
          </span>
        </ListRow>
      </div>
    </ActionContextMenu>
  )
}

/**
 * The files page's audio view of a shared folder (`/files?view=audio&folder=`): its subfolders and audio files in one
 * virtual list with tags (with "하위 폴더 포함" or a search: every audio file below it), a queue over the same listing (the
 * shell's mini player), and the file store's rename / move / delete / upload. A folder need not be mounted; the sidebar lists the mounted ones.
 */
export function AudioLibraryBrowser({ folderId, onNavigate, onStore, onOpenTrash, onSystem, workspaces }: {
  folderId: string
  onNavigate: (folderId: string) => void
  onStore: (folderId: string | null) => void
  onOpenTrash: () => void
  onSystem: (location: SystemFolderLocation) => void
  workspaces: { onOpen: (id: string) => void; onCreate?: () => void }
}) {
  const { t, formatNumber } = useI18n()
  const { showSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const auth = useAuthStatusQuery()
  const permissions = auth.data?.permissionKeys ?? []
  const canViewFiles = permissions.includes(CONTENT_PERMISSIONS.read)
  const canOrganize = permissions.includes(CONTENT_PERMISSIONS.edit)
  const canDelete = permissions.includes(CONTENT_PERMISSIONS.delete)
  const protectedDelete = useQuery({
    queryKey: ['app-settings'],
    queryFn: getAppSettings,
    enabled: (query) => canDelete && auth.data?.isAdmin === true && query.state.data === undefined,
    retry: false,
  }).data?.general.deleteProtection.enabled
  const canUploadAny = auth.data?.isAdmin === true || auth.data?.hasCredentials === false
  const accountKey = auth.data?.accountId ?? (auth.data?.hasCredentials ? 'anonymous' : 'bootstrap')
  const canSendAudio = useCanSendToAudio()
  const chatDocked = useChatDockedBesidePage()
  const chatReference = useCodexChatReference()
  const chatRef = chatDocked ? chatReference : null
  const chatPage = useChatPageDataPermissions().canReadFiles
  const { mounts } = useAudioMounts()
  const mountChange = useAudioMountChange()
  const { entries: folderEntries } = useStoreFolders(canViewFiles)
  const queue = useAudioQueue()
  const playerKey = useAudioPlayerKey()
  const playerShown = queue.track !== null && isFileTrackKey(playerKey)
  const treeUpload = useTreeUploadProgress()

  const [searchInput, setSearchInput] = useState('')
  const debouncedQ = useDebouncedValue(searchInput.trim(), 250)
  // A cleared field lists the folder at once instead of after the debounce.
  const q = searchInput.trim() ? debouncedQ : ''
  const [recursive, setRecursive] = useState(false)
  const [ext, setExt] = useState('')
  // Another folder starts without a search or format filter; the order and the subfolder switch stay.
  const [filterFolderId, setFilterFolderId] = useState(folderId)
  if (filterFolderId !== folderId) {
    setFilterFolderId(folderId)
    setSearchInput('')
    setExt('')
  }
  // A search looks through every subfolder.
  const effectiveRecursive = recursive || q !== ''
  const [order, setOrder] = useState<TrackSort>({ sort: 'name', direction: 'asc' })
  const [selected, setSelected] = useState<StoredAudioTrack[]>([])
  const [cursor, setCursor] = useState(0)
  const [range, setRange] = useState({ start: 0, end: 0 })
  const [nameDraft, setNameDraft] = useState<NameDraft>(null)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveTarget, setMoveTarget] = useState('')
  const [audioSend, setAudioSend] = useState<Array<{ id: string; name: string }> | null>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const listElement = useRef<HTMLDivElement>(null)
  const virtuoso = useRef<VirtuosoHandle>(null)

  const listing = { folderId, recursive: effectiveRecursive, q, ext, sort: order.sort, direction: order.direction }
  const listKey = JSON.stringify(listing)
  // Another folder, filter or order is another list: the selection, the keyboard row and the range start over.
  const [shownKey, setShownKey] = useState(listKey)
  if (shownKey !== listKey) {
    setShownKey(listKey)
    setSelected([])
    setCursor(0)
    setRange({ start: 0, end: 0 })
  }
  const pageKey = (page: number) => [...FILES_QUERY_KEY, accountKey, 'audio', 'tracks', listKey, page] as const
  // No infinite query: a files.changed refetch then reloads only the first page and the pages on screen.
  const first = useQuery({ queryKey: pageKey(0), queryFn: ({ signal }) => listAudioTracks({ ...listing, offset: 0, limit: PAGE_SIZE }, signal), enabled: canViewFiles, placeholderData: keepPreviousData })
  const total = first.data?.total ?? 0
  const subfolders = first.isPlaceholderData ? [] : first.data?.subfolders ?? []
  // The folder rows come first in the list; a track's position in the listing is its row minus them.
  const showFolders = !effectiveRecursive && subfolders.length > 0
  const folderCount = showFolders ? subfolders.length : 0
  const trackStart = Math.max(0, range.start - folderCount)
  const trackEnd = range.end - folderCount
  const pageNumbers: number[] = []
  if (trackEnd >= 0) for (let page = Math.max(1, Math.floor(trackStart / PAGE_SIZE) - 1); page <= Math.floor(trackEnd / PAGE_SIZE) + 1 && page * PAGE_SIZE < total; page += 1) pageNumbers.push(page)
  const pages = useQueries({
    queries: pageNumbers.map((page) => ({ queryKey: pageKey(page), queryFn: ({ signal }: { signal: AbortSignal }) => listAudioTracks({ ...listing, offset: page * PAGE_SIZE, limit: PAGE_SIZE }, signal), enabled: canViewFiles && !first.isPlaceholderData })),
  })
  const byIndex = new Map<number, StoredAudioTrack>()
  if (!first.isPlaceholderData) first.data?.tracks.forEach((track, index) => byIndex.set(index, track))
  pageNumbers.forEach((page, slot) => pages[slot]?.data?.tracks.forEach((track, index) => byIndex.set(page * PAGE_SIZE + index, track)))
  const loaded = [...byIndex.entries()].sort(([a], [b]) => a - b)
  const loadedTracks = loaded.map(([, track]) => track)
  const source: AudioQueueSource = { ...listing, total }
  const selectedIds = new Set(selected.map((track) => track.id))
  const busy = mountChange.isPending || treeUpload !== null

  const breadcrumbs = first.data?.breadcrumbs ?? []
  const mountIds = new Set(mounts.map((mount) => mount.folderId))
  const mountDepth = breadcrumbs.map((folder) => mountIds.has(folder.id)).lastIndexOf(true)
  const activeMountId = mountDepth >= 0 ? breadcrumbs[mountDepth].id : undefined
  const crumbs = mountDepth >= 0 ? breadcrumbs.slice(mountDepth) : breadcrumbs
  const mounted = mountIds.has(folderId)
  const pending = first.data?.pendingCount ?? 0

  const refresh = () => queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })
  const mutation = useMutation({
    mutationFn: (action: () => Promise<unknown>) => action(),
    onSuccess: async () => {
      setSelected([])
      setNameDraft(null)
      setMoveOpen(false)
      await refresh()
    },
    onError: (error) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '파일 작업에 실패했어.', en: 'File operation failed.' })) }),
  })
  const working = busy || mutation.isPending
  const reindex = useMutation({
    mutationFn: () => reindexAudioFiles(folderId),
    onSuccess: async ({ cleared }) => { showSnackbar({ message: t({ ko: '실패한 {count}개를 다시 색인해.', en: 'Re-indexing {count} failed files.' }, { count: cleared }) }); await refresh() },
    onError: (error) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '다시 색인하지 못했어.', en: 'Could not re-index.' })) }),
  })
  const saveName = (draft: NonNullable<NameDraft>) => mutation.mutateAsync(() => renameStoredFile(draft.id, draft.name.trim()))
  const moveItems = (ids: string[], target: string) => mutation.mutateAsync(() => moveStoredFiles(ids, target || null))
  const deleteItems = (ids: string[]) => mutation.mutateAsync(async () => {
    const result = await deleteStoredFiles(ids)
    const playing = audioQueue.state.track
    if (playing && ids.includes(playing.id)) audioQueue.stop()
    if (result?.trashed) showSnackbar({ tone: 'info', message: t({ ko: '휴지통으로 보냈어.', en: 'Moved to the recycle bin.' }) })
  })
  const remove = async (ids: string[]) => {
    const description = protectedDelete === true
      ? t({ ko: '선택한 파일을 휴지통으로 보내고 나중에 복원할 수 있어. 채팅·게시물 등에서 쓰는 파일은 이동되지 않아.', en: 'Move selected files to the recycle bin where they can be restored. Files used in chats, posts, or saved assets cannot be deleted.' })
      : protectedDelete === false
        ? t({ ko: '선택한 파일과 원본을 영구 삭제해. 채팅·게시물 등에서 쓰는 파일은 삭제되지 않아. 삭제한 항목은 되돌릴 수 없어.', en: 'Permanently delete selected files and their originals. Files used in chats, posts, or saved assets cannot be deleted. This cannot be undone.' })
        : t({ ko: '선택한 파일을 삭제해. 보호 설정에 따라 휴지통으로 가거나 영구 삭제될 수 있고, 채팅·게시물 등에서 쓰는 파일은 삭제되지 않아.', en: 'Delete selected files. Files move to the recycle bin or are deleted permanently depending on the protection setting; files used in chats, posts, or saved assets cannot be deleted.' })
    const confirmed = await confirm({
      title: protectedDelete === true ? t({ ko: '선택한 항목을 휴지통으로 보낼까?', en: 'Move selected items to the recycle bin?' }) : t({ ko: '선택한 항목을 삭제할까?', en: 'Delete selected items?' }),
      description,
      tone: 'destructive',
    })
    if (confirmed) await deleteItems(ids).catch(() => undefined)
  }
  const openMove = (tracks: StoredAudioTrack[]) => { setSelected(tracks); setMoveTarget(tracks[0]?.parentId ?? ''); setMoveOpen(true) }
  const uploadTree = (entries: Promise<UploadEntry[]> | UploadEntry[]) => {
    if (!canOrganize || working || treeUploadRunning()) return
    startTreeUpload()
    void mutation.mutateAsync(() => runTreeUpload(entries, folderId, { allowAnyType: canUploadAny, t, notify: (message) => showSnackbar({ tone: 'info', message }), refresh })).catch(() => undefined)
  }
  const trackParentById = new Map([...loadedTracks, ...selected].map((track) => [track.id, track.parentId]))
  const { drop, startMove, endMove } = useEntryDrop({
    moveType: 'application/x-conai-file-ids',
    canMove: canOrganize,
    canUpload: canOrganize,
    busy: working,
    // With subfolders listed, the list's own drop id is the open folder: a track let go over the list stays where it is.
    allowsMove: (targetFolderId, ids) => Boolean(targetFolderId) && !(effectiveRecursive && targetFolderId === folderId) && ids.some((id) => trackParentById.get(id) !== targetFolderId),
    onMove: (ids, targetFolderId) => { void moveItems(ids, targetFolderId).catch(() => undefined) },
    onUpload: (files) => uploadTree(files.map((file) => ({ file, path: file.name }))),
    onUploadTree: (entries) => uploadTree(entries),
  })

  const play = (track: StoredAudioTrack, index: number) => audioQueue.toggle(track, index, source)
  const check = (track: StoredAudioTrack, on: boolean) => {
    if (on && !selectedIds.has(track.id) && selected.length >= SELECTION_LIMIT) {
      showSnackbar({ tone: 'info', message: t({ ko: '한 번에 {count}개까지 고를 수 있어.', en: 'Up to {count} can be selected at once.' }, { count: SELECTION_LIMIT }) })
      return
    }
    setSelected((current) => (on ? [...current.filter((item) => item.id !== track.id), track] : current.filter((item) => item.id !== track.id)))
  }
  const dragTracks = (track: StoredAudioTrack, event: DragEvent) => {
    const ids = selectedIds.has(track.id) ? selected.map((item) => item.id) : [track.id]
    if (ids.length > 1) setDragCountBadge(event.dataTransfer, t({ ko: '{count}개 항목', en: '{count} items' }, { count: ids.length }))
    startMove(event, ids)
  }
  const folderMenu = (folder: StoredAudioSubfolder): ActionMenuEntry[] => [
    { key: 'open', label: t({ ko: '열기', en: 'Open' }), icon: FolderOpen, onSelect: () => onNavigate(folder.id) },
    { key: 'open-store', label: t({ ko: '파일 보기로 열기', en: 'Open as files' }), icon: FolderOpen, onSelect: () => onStore(folder.id) },
  ]
  const trackMenu = (track: StoredAudioTrack): ActionMenuEntry[] => [
    canSendAudio && { key: 'audio', label: t({ ko: '오디오 작업실로 보내기', en: 'Send to Audio' }), icon: AudioLines, onSelect: () => setAudioSend([track]) },
    { key: 'download', label: t({ ko: '다운로드', en: 'Download' }), icon: Download, onSelect: () => triggerBrowserDownload(storedFileDownloadUrl(track.id), track.name) },
    chatRef && (chatRef.draftAttachments.some((file) => file.id === track.id)
      ? { key: 'chat-reference', label: t({ ko: '채팅 참조 빼기', en: 'Remove chat reference' }), icon: Reply, onSelect: () => chatRef.removeAttachment(track.id) }
      : { key: 'chat-reference', label: t({ ko: '채팅에 참조', en: 'Reference in chat' }), icon: Reply, onSelect: () => chatRef.addAttachments([trackEntry(track)]) }),
    '-',
    canOrganize && { key: 'rename', label: t({ ko: '이름 변경', en: 'Rename' }), icon: Pencil, disabled: working, onSelect: () => setNameDraft({ id: track.id, name: track.name }) },
    canOrganize && { key: 'move', label: t({ ko: '이동', en: 'Move' }), icon: FolderInput, disabled: working, onSelect: () => openMove([track]) },
    '-',
    canDelete && { key: 'delete', label: t({ ko: '삭제', en: 'Delete' }), icon: Trash2, destructive: true, disabled: working, onSelect: () => void remove([track.id]) },
  ]

  /** Arrow keys walk the rows, Enter opens a folder row, Space plays a track row, Left/Right seek 5 s; fields, row controls and dialogs keep their keys. */
  const focusRow = (index: number) => {
    setCursor(index)
    virtuoso.current?.scrollIntoView({ index })
    window.requestAnimationFrame(() => listElement.current?.querySelector<HTMLElement>(`[data-row-index="${index}"]`)?.focus({ preventScroll: true }))
  }
  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rowCount = folderCount + total
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || hasOpenDialog() || rowCount === 0) return
    const target = event.target as HTMLElement
    if (target.closest('input, textarea, select, [contenteditable="true"]')) return
    const rowIndex = Number(target.closest<HTMLElement>('[data-row-index]')?.dataset.rowIndex ?? cursor)
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      focusRow(Math.max(0, Math.min(rowCount - 1, rowIndex + (event.key === 'ArrowDown' ? 1 : -1))))
    } else if (event.key === 'Enter' && rowIndex < folderCount) {
      if (target.closest('button, [role="checkbox"]')) return
      event.preventDefault()
      onNavigate(subfolders[rowIndex].id)
    } else if (event.key === ' ' && rowIndex >= folderCount) {
      if (target.closest('button, [role="checkbox"]')) return
      event.preventDefault()
      const trackIndex = rowIndex - folderCount
      const track = byIndex.get(trackIndex)
      if (track) play(track, trackIndex)
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      audioQueue.seekBy(event.key === 'ArrowRight' ? 5 : -5)
    }
  }

  const visible = loaded.filter(([index]) => index >= trackStart && index <= trackEnd).slice(0, CHAT_TRACK_LIMIT)
  const openableIds = [...new Set([...crumbs.map((folder) => folder.id), ...subfolders.map((folder) => folder.id), ...mounts.map((mount) => mount.folderId)])]
  useChatPageRegistration(chatPage ? {
    kind: 'files', title: t({ ko: '오디오 라이브러리', en: 'Audio library' }), resourceId: `audio:${folderId}`,
    localRevision: JSON.stringify([selected.map((track) => track.id), queue.track?.id, nameDraft, moveOpen, searchInput, effectiveRecursive, ext, order]),
    reviewRevision: JSON.stringify([selected.map((track) => track.id), nameDraft]),
    fields: [
      { id: 'search', label: t({ ko: '파일명·폴더 경로·태그 검색', en: 'Search names, folder paths and tags' }), type: 'text', value: searchInput },
      { id: 'recursive', label: t({ ko: '하위 폴더 포함', en: 'Include subfolders' }), type: 'boolean', value: effectiveRecursive, viewOnly: true },
      { id: 'ext', label: t({ ko: '형식 (빈 값은 전체)', en: 'Format (empty means all)' }), type: 'select', value: ext, options: ['', ...AUDIO_FORMATS], viewOnly: true },
      { id: 'sort', label: t({ ko: '정렬 (기준:방향)', en: 'Order (key:direction)' }), type: 'select', value: `${order.sort}:${order.direction}`, options: SORT_KEYS.flatMap((key) => [`${key}:asc`, `${key}:desc`]), viewOnly: true },
      ...(nameDraft ? [{ id: 'name', label: t({ ko: '파일 이름 입력', en: 'File name draft' }), type: 'text' as const, value: nameDraft.name }] : []),
      ...(moveOpen ? [{ id: 'moveTarget', label: t({ ko: '이동할 폴더 (빈 값은 최상위)', en: 'Destination folder (empty means root)' }), type: 'select' as const, value: moveTarget, options: ['', ...folderEntries.map((folder) => folder.id)].slice(0, 100) }] : []),
    ],
    data: {
      folder: { id: folderId, path: breadcrumbs.map((folder) => folder.name).join('/'), mounted },
      files: visible.map(([index, track]) => ({ id: track.id, index, name: track.name, kind: 'file', folder: track.folderPath, seconds: track.audio?.duration ?? null, title: track.audio?.title ?? null, artist: track.audio?.artist ?? null, bytes: track.size })),
      selected: selected.slice(0, 200).map((track) => ({ id: track.id, name: track.name })),
      total, pending,
      subfolders: subfolders.slice(0, 50).map((folder) => ({ id: folder.id, name: folder.name, audioCount: folder.audioCount })),
      mounts: mounts.slice(0, 50).map((mount) => ({ id: mount.folderId, path: mount.path, audioCount: mount.audioCount })),
      ...(playerShown && queue.track ? { playing: queue.track.id } : {}),
    },
    apply: (patch) => {
      if (patch.search !== undefined) setSearchInput(String(patch.search))
      if (patch.recursive !== undefined) setRecursive(patch.recursive === true)
      if (patch.ext !== undefined && ['', ...AUDIO_FORMATS].includes(String(patch.ext))) setExt(String(patch.ext))
      if (patch.sort !== undefined) {
        const [sort, direction] = String(patch.sort).split(':')
        const key = SORT_KEYS.find((value) => value === sort)
        if (key && (direction === 'asc' || direction === 'desc')) setOrder({ sort: key, direction })
      }
      if (patch.name !== undefined) setNameDraft((draft) => (draft ? { ...draft, name: String(patch.name) } : draft))
      if (patch.moveTarget !== undefined) setMoveTarget(String(patch.moveTarget))
    },
    actions: [
      ...(openableIds.length ? [pageAction('files.open', t({ ko: '오디오 폴더 열기', en: 'Open audio folder' }), t({ ko: 'data.subfolders·mounts의 폴더를 오디오 보기로 열어.', en: 'Open a folder of data.subfolders or data.mounts in the audio view.' }), pageObject({ id: pageChoice(openableIds.slice(0, 200)) }, ['id']))] : []),
      ...(visible.length ? [pageAction('files.preview', t({ ko: '트랙 재생', en: 'Play track' }), t({ ko: 'data.files의 트랙을 재생하거나 멈춰.', en: 'Play or pause a track of data.files.' }), pageObject({ id: pageChoice(visible.map(([, track]) => track.id)) }, ['id']))] : []),
      ...(loaded.length ? [pageAction('files.select', t({ ko: '트랙 선택', en: 'Select tracks' }), t({ ko: '빈 배열은 선택 해제', en: 'empty clears' }), pageObject({ ids: pageArray(pageText(32), 200) }, ['ids']))] : []),
      ...(canOrganize && visible.length ? [pageAction('files.rename', t({ ko: '이름 변경 창 열기', en: 'Open rename dialog' }), t({ ko: 'name을 채우고 files.name_save', en: 'fill name, then files.name_save' }), pageObject({ id: pageText(32) }, ['id']))] : []),
      ...(canOrganize && nameDraft?.name.trim() ? [pageAction('files.name_save', t({ ko: '이름 바꾸기', en: 'Rename' }), '', undefined, 'save')] : []),
      ...(canOrganize && selected.length ? [pageAction('files.move', t({ ko: '이동 창 열기', en: 'Open move dialog' }), t({ ko: 'moveTarget을 고르고 files.move_save', en: 'pick moveTarget, then files.move_save' }))] : []),
      ...(canOrganize && moveOpen && selected.length ? [pageAction('files.move_save', t({ ko: '선택 트랙 이동', en: 'Move selection' }), '', undefined, 'save')] : []),
      ...(canDelete && selected.length ? [pageAction('files.delete', t({ ko: '선택 트랙 삭제', en: 'Delete selection' }), '', undefined, 'save')] : []),
    ],
    applyAction: async (id, args, assertCurrent) => {
      assertCurrent()
      if (id === 'files.open') { if (!openableIds.includes(String(args.id))) throw new Error('열 수 없는 폴더야.'); onNavigate(String(args.id)); return }
      if (id === 'files.select') { const ids = new Set((Array.isArray(args.ids) ? args.ids : []).map(String)); setSelected(loaded.flatMap(([, track]) => (ids.has(track.id) ? [track] : []))); return }
      if (id === 'files.name_save' && nameDraft) { await saveName(nameDraft); return }
      if (id === 'files.move') { openMove(selected); return }
      if (id === 'files.move_save') { await moveItems(selected.map((track) => track.id), moveTarget); return }
      if (id === 'files.delete') { await deleteItems(selected.map((track) => track.id)); return }
      const row = loaded.find(([, track]) => track.id === String(args.id))
      if (!row) throw new Error('목록에 없는 트랙이야.')
      if (id === 'files.preview') play(row[1], row[0])
      else if (id === 'files.rename') setNameDraft({ id: row[1].id, name: row[1].name })
      else throw new Error('오디오 보기에 없는 작업이야.')
    },
  } : null)

  const sortLabels: Record<StoredAudioTrackSortKey, string> = {
    name: t({ ko: '이름', en: 'Name' }), path: t({ ko: '폴더', en: 'Folder' }), duration: t({ ko: '길이', en: 'Length' }), artist: t({ ko: '아티스트', en: 'Artist' }),
    album: t({ ko: '앨범', en: 'Album' }), modified: t({ ko: '수정일', en: 'Modified' }), size: t({ ko: '크기', en: 'Size' }),
  }
  const toolbarStart = (
    <>
      <PathBreadcrumbs
        ariaLabel={t({ ko: '현재 경로', en: 'Current path' })}
        items={[{ key: 'audio', label: t({ ko: '오디오', en: 'Audio' }), onClick: () => onNavigate(crumbs[0]?.id ?? folderId) }, ...crumbs.map((folder) => ({ key: folder.id, label: folder.name, onClick: () => onNavigate(folder.id), dropId: folder.id }))]}
        dropTarget={drop}
      />
      {first.data ? (
        <Text variant="caption" className="tabular-nums">
          {folderCount > 0 && total === 0
            ? t({ ko: '폴더 {count}개', en: '{count} folders' }, { count: formatNumber(folderCount) })
            : folderCount > 0
              ? t({ ko: '폴더 {folders} · {tracks}곡', en: '{folders} folders · {tracks} tracks' }, { folders: formatNumber(folderCount), tracks: formatNumber(total) })
              : t({ ko: '{count}개', en: '{count}' }, { count: formatNumber(total) })}
        </Text>
      ) : null}
      {pending > 0 ? <Chip size="sm" tone="muted" mono role="status">{t({ ko: '색인 {done}/{total}', en: 'Indexed {done}/{total}' }, { done: formatNumber(total - pending), total: formatNumber(total) })}</Chip> : null}
    </>
  )
  // Wraps on a phone: the search takes its own line, the filters the next.
  const toolbarMiddle = (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
      <SearchField value={searchInput} onChange={setSearchInput} placeholder={t({ ko: '파일명·폴더·태그 검색', en: 'Search names, folders and tags' })} className="min-w-40 flex-1 sm:max-w-72" />
      <ToggleChip pressed={effectiveRecursive} disabled={q !== ''} onClick={() => setRecursive(!recursive)}>{t({ ko: '하위 폴더 포함', en: 'Subfolders' })}</ToggleChip>
      <Select controlSize="compact" aria-label={t({ ko: '형식', en: 'Format' })} value={ext} onChange={(event) => setExt(event.target.value)} className="w-auto">
        <option value="">{t({ ko: '모든 형식', en: 'All formats' })}</option>
        {AUDIO_FORMATS.map((format) => <option key={format} value={format}>{format.toUpperCase()}</option>)}
      </Select>
      <Select controlSize="compact" aria-label={t({ ko: '정렬', en: 'Sort' })} value={order.sort} onChange={(event) => setOrder({ ...order, sort: event.target.value as StoredAudioTrackSortKey })} className="w-auto">
        {SORT_KEYS.map((key) => <option key={key} value={key}>{sortLabels[key]}</option>)}
      </Select>
      <IconButton size="icon-sm" variant="ghost" label={order.direction === 'asc' ? t({ ko: '오름차순', en: 'Ascending' }) : t({ ko: '내림차순', en: 'Descending' })} onClick={() => setOrder({ ...order, direction: order.direction === 'asc' ? 'desc' : 'asc' })}>
        {order.direction === 'asc' ? <ArrowUp /> : <ArrowDown />}
      </IconButton>
    </div>
  )
  const actions = (
    <>
      <IconButton size="icon-sm" variant="ghost" label={t({ ko: '폴더로 보기', en: 'Open as folder' })} onClick={() => onStore(folderId)}><FolderOpen /></IconButton>
      <ActionMenuButton
        size="icon-sm"
        icon={MoreHorizontal}
        label={t({ ko: '더 보기', en: 'More' })}
        entries={[
          canOrganize && (mounted
            ? { key: 'unmount', label: t({ ko: '오디오 마운트 해제', en: 'Unmount audio folder' }), icon: Unlink, disabled: working, onSelect: () => mountChange.mutate({ folderId, mount: false }) }
            : { key: 'mount', label: t({ ko: '오디오로 마운트', en: 'Mount as audio' }), icon: Music, disabled: working, onSelect: () => mountChange.mutate({ folderId, mount: true }) }),
          canOrganize && { key: 'upload-folder', label: t({ ko: '폴더 업로드', en: 'Upload folder' }), icon: FolderUp, disabled: working, onSelect: () => folderInput.current?.click() },
          canOrganize && { key: 'reindex', label: t({ ko: '실패한 파일 다시 색인', en: 'Re-index failed files' }), icon: RefreshCw, disabled: reindex.isPending, onSelect: () => reindex.mutate() },
          { key: 'refresh', label: t({ ko: '새로고침', en: 'Refresh' }), icon: RefreshCw, onSelect: () => void refresh() },
        ]}
      />
      {canOrganize ? <Button size="sm" disabled={working} onClick={() => fileInput.current?.click()}><Upload />{t({ ko: '파일 업로드', en: 'Upload files' })}</Button> : null}
    </>
  )

  const sidebar = (
    <SidebarNav aria-label={t({ ko: '폴더', en: 'Folders' })} {...drop.containerProps}>
      {canViewFiles ? <WorkspaceSidebarGroup activeId={null} onOpen={workspaces.onOpen} onCreate={workspaces.onCreate} /> : null}
      <AudioMountSidebarGroup activeId={activeMountId} activeFolderId={folderId} dropTarget={drop} onOpen={onNavigate} onOpenStore={onStore} />
      <StoreFolderSidebarGroup activeId={undefined} onOpen={onStore} />
      <TrashSidebarItem active={false} onOpen={onOpenTrash} />
      {auth.data?.isAdmin ? <SystemFolderSidebarGroup active={null} onOpen={(root) => onSystem({ root, path: '' })} /> : null}
    </SidebarNav>
  )

  const selectableTracks = loadedTracks.slice(0, SELECTION_LIMIT)
  const allChecked = selectableTracks.length > 0 && selectableTracks.every((track) => selectedIds.has(track.id))
  let list
  if (first.isPending) list = <LoadingState />
  else if (first.isError) list = <ErrorState title={t({ ko: '오디오 목록을 불러오지 못했어.', en: 'Could not load the audio list.' })} error={first.error} onRetry={() => void first.refetch()} />
  else if (total === 0 && folderCount === 0) list = q || ext ? <EmptyState icon={Search} title={t({ ko: '찾은 파일이 없어', en: 'No matching files' })} /> : <EmptyState icon={Music} title={t({ ko: '오디오 파일이 없어', en: 'No audio files' })} />
  else list = (
    <div ref={listElement} role="list" aria-label={t({ ko: '트랙', en: 'Tracks' })} onKeyDown={onListKeyDown} onFocus={(event) => { const index = (event.target as HTMLElement).closest<HTMLElement>('[data-row-index]')?.dataset.rowIndex; if (index !== undefined) setCursor(Number(index)) }}>
      <div className="flex h-9 items-center gap-3 border-b border-line px-2">
        <span className="flex w-24 shrink-0 items-center">
          <Checkbox disabled={selectableTracks.length === 0} checked={allChecked ? true : selected.length > 0 ? 'indeterminate' : false} onCheckedChange={(value) => setSelected(value === true ? selectableTracks : [])} aria-label={t({ ko: '불러온 트랙 모두 선택', en: 'Select loaded tracks' })} />
        </span>
        <Text variant="overline" className="min-w-0 flex-1">{t({ ko: '이름', en: 'Name' })}</Text>
        <Text variant="overline" className="hidden w-40 md:block xl:w-56">{t({ ko: '폴더', en: 'Folder' })}</Text>
        <Text variant="overline" className="w-14 shrink-0 text-right">{t({ ko: '길이', en: 'Length' })}</Text>
        <Text variant="overline" className="hidden w-20 shrink-0 lg:block">{t({ ko: '형식', en: 'Format' })}</Text>
        <Text variant="overline" className="hidden w-16 shrink-0 text-right md:block">{t({ ko: '크기', en: 'Size' })}</Text>
        <Text variant="overline" className="w-8 shrink-0 text-right sm:w-26">{t({ ko: '작업', en: 'Actions' })}</Text>
      </div>
      <Virtuoso
        key={listKey}
        ref={virtuoso}
        useWindowScroll
        totalCount={folderCount + total}
        fixedItemHeight={ROW_HEIGHT}
        increaseViewportBy={ROW_HEIGHT * 10}
        rangeChanged={({ startIndex, endIndex }) => setRange((current) => (current.start === startIndex && current.end === endIndex ? current : { start: startIndex, end: endIndex }))}
        computeItemKey={(index) => (index < folderCount ? `folder-${subfolders[index].id}` : byIndex.get(index - folderCount)?.id ?? `row-${index - folderCount}`)}
        itemContent={(index) => {
          if (index < folderCount) {
            const folder = subfolders[index]
            return <FolderRow folder={folder} index={index} focusable={index === cursor} menu={folderMenu(folder)} dropAttributes={drop.getTargetAttributes(folder.id)} onOpen={() => onNavigate(folder.id)} />
          }
          const trackIndex = index - folderCount
          const track = byIndex.get(trackIndex)
          if (!track) return <ListRow className="h-12" aria-busy><span className="h-3 w-1/3 rounded-sm bg-fill" /></ListRow>
          return (
            <TrackRow
              track={track}
              index={index}
              focusable={index === cursor}
              checked={selectedIds.has(track.id)}
              onCheck={(on) => check(track, on)}
              onPlay={() => play(track, trackIndex)}
              onOpenFolder={track.parentId ? () => onNavigate(track.parentId!) : undefined}
              draggable={canOrganize && !working}
              onDragStart={(event) => dragTracks(track, event)}
              onDragEnd={endMove}
              menu={trackMenu(track)}
              actions={(
                <>
                  {canSendAudio ? <IconButton size="icon-sm" variant="ghost" className="hidden sm:inline-flex" label={t({ ko: '오디오 작업실로 보내기', en: 'Send to Audio' })} onClick={() => setAudioSend([track])}><AudioLines /></IconButton> : null}
                  <IconButton size="icon-sm" variant="ghost" className="hidden sm:inline-flex" label={t({ ko: '다운로드', en: 'Download' })} onClick={() => triggerBrowserDownload(storedFileDownloadUrl(track.id), track.name)}><Download /></IconButton>
                  <ActionMenuButton size="icon-sm" label={t({ ko: '더 보기', en: 'More' })} entries={trackMenu(track)} />
                </>
              )}
            />
          )
        }}
      />
    </div>
  )

  return (
    <>
      <PageWithSidebar
        storageKey="files"
        sidebarLabel={t({ ko: '파일 보관함', en: 'Files' })}
        sidebar={sidebar}
        toolbar={<PageToolbar sticky start={toolbarStart} actions={actions} pageTitle={t('pageAccessCatalog.files')}>{toolbarMiddle}</PageToolbar>}
      >
        <FileListSurface
          drop={drop}
          dropId={folderId}
          dropLabel={t({ ko: '여기에 놓으면 "{folder}"에 업로드해', en: 'Drop to upload to "{folder}"' }, { folder: breadcrumbs.at(-1)?.name ?? '' })}
          selection={{
            selectedIds: selected.map((track) => track.id),
            pageIds: selectableTracks.map((track) => track.id),
            onSelectedIdsChange: (ids) => {
              const byId = new Map([...loadedTracks, ...selected].map((track) => [track.id, track]))
              setSelected(ids.flatMap((id) => byId.get(id) ?? []).slice(0, SELECTION_LIMIT))
            },
            onDelete: canDelete && selected.length > 0 && !working ? () => void remove(selected.map((track) => track.id)) : undefined,
            onRename: canOrganize && selected.length === 1 && !working ? () => setNameDraft({ id: selected[0].id, name: selected[0].name }) : undefined,
            // Up to the mount the view is in (the full path when the folder is not under one).
            onParent: crumbs.length > 1 ? () => onNavigate(crumbs[crumbs.length - 2].id) : undefined,
            menu: [],
          }}
        >
          <input ref={fileInput} type="file" multiple accept={AUDIO_ACCEPT} className="hidden" aria-label={t({ ko: '파일 업로드', en: 'Upload files' })} onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ''; if (files.length > 0) uploadTree(files.map((file) => ({ file, path: file.name }))) }} />
          <input ref={folderInput} type="file" multiple className="hidden" aria-label={t({ ko: '폴더 업로드', en: 'Upload folder' })} {...{ webkitdirectory: '' }} onChange={(event) => { const picked = entriesFromPickedFolder(Array.from(event.target.files ?? [])); event.target.value = ''; uploadTree(picked) }} />
          <TreeUploadStatus />
          {list}
        </FileListSurface>
      </PageWithSidebar>

      <SelectionActionBar
        selectedCount={selected.length}
        onClear={() => setSelected([])}
        responsiveActions
        actions={(
          <>
            {canSendAudio ? <SelectionBarAction icon={AudioLines} label={t({ ko: '오디오 작업실로 보내기', en: 'Send to Audio' })} disabled={working} onClick={() => setAudioSend(selected)} /> : null}
            {chatRef ? <SelectionBarAction icon={Reply} label={t({ ko: '채팅에 참조', en: 'Reference in chat' })} onClick={() => { chatRef.addAttachments(selected.map(trackEntry)); setSelected([]) }} /> : null}
            {canOrganize ? <SelectionBarAction icon={FolderInput} label={t({ ko: '이동', en: 'Move' })} disabled={working} onClick={() => openMove(selected)} /> : null}
            {canDelete ? <SelectionBarAction icon={Trash2} label={t({ ko: '삭제', en: 'Delete' })} variant="destructive" disabled={working} onClick={() => void remove(selected.map((track) => track.id))} /> : null}
          </>
        )}
      />

      <NameDialog
        open={nameDraft !== null}
        title={t({ ko: '이름 변경', en: 'Rename' })}
        value={nameDraft?.name ?? ''}
        onChange={(name) => setNameDraft((draft) => (draft ? { ...draft, name } : null))}
        onSubmit={() => { if (nameDraft) void saveName(nameDraft).catch(() => undefined) }}
        onClose={() => setNameDraft(null)}
        busy={mutation.isPending}
      />
      <MoveDialog
        open={moveOpen}
        value={moveTarget}
        onChange={setMoveTarget}
        folders={moveOpen ? folderEntries.map((folder) => ({ value: folder.id, label: folder.name, parent: folder.parentId ?? '' })) : []}
        rootLabel={t({ ko: '공용 파일', en: 'Shared files' })}
        onSubmit={() => void moveItems(selected.map((track) => track.id), moveTarget).catch(() => undefined)}
        onClose={() => setMoveOpen(false)}
        busy={mutation.isPending}
      />
      <SendToAudioDialog files={audioSend} onClose={() => setAudioSend(null)} />
    </>
  )
}

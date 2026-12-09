import { CONTENT_PERMISSIONS } from '@conai/shared'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BookOpen, ClipboardPaste, FilePlus, FileText, Folder, FolderInput, FolderOpen, FolderKanban, FolderPlus, History, LayoutGrid, List, Pencil, RefreshCw, Scissors, Search, Trash2, Upload } from 'lucide-react'
import type { WorkspaceEntry, WorkspaceOperation, WorkspaceProject } from '@conai/shared'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { PageToolbar } from '@/components/common/page-toolbar'
import { PathBreadcrumbs } from '@/components/common/path-breadcrumbs'
import { SegmentedControl } from '@/components/common/segmented-control'
import { PageToolbarSearch } from '@/components/common/page-toolbar-search'
import { SelectionActionBar, SelectionBarAction } from '@/components/common/selection-action-bar'
import { ListPager } from '@/components/common/list-pager'
import { MoveDialog, NameDialog } from '@/components/common/entry-dialogs'
import { ActionMenuButton, type ActionMenuEntry } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { LoadingState } from '@/components/ui/loading-state'
import { SidebarNav } from '@/components/ui/sidebar'
import { Text } from '@/components/ui/text'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { pageAction, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { useChatPageDataPermissions } from '@/features/codex-chat/use-chat-page-permissions'
import { useI18n } from '@/i18n'
import { formatFileSize } from '@/lib/format-size'
import { applyWorkspace, deleteWorkspaceEntries, getWorkspace, listWorkspaceEntries, readWorkspace, searchWorkspace, statWorkspace } from '@/lib/api-workspaces'
import { ApiRequestError } from '@/lib/api-request'
import { getErrorMessage } from '@/lib/error-message'
import { FileEntryView, type EntryItem } from './file-entry-views'
import { FileListSurface } from './file-list-surface'
import { TreeUploadStatus } from './tree-upload-status'
import { nextFileSort, useFileSort, useFileViewMode, type FileSort } from './file-view-mode'
import { FileSortMenu } from './file-sort-menu'
import { clearCutItems, cutItems, forgetCutItems, useCutItems, workspaceCutScope } from './cut-items'
import { StoreFolderSidebarGroup } from './store-folders'
import { SystemFolderSidebarGroup, type SystemFolderLocation } from './system-folder-browser'
import { TrashSidebarItem } from './trash-browser'
import { TextDocumentEditor, type TextDocumentStore } from './text-document-editor'
import { useEntryDrop } from './use-entry-drop'
import { WorkspaceChangesDialog, WorkspaceProjectDialog } from './workspace-dialogs'
import { baseName, join, parentOf, useWorkspaceFolders, workspaceTreeReservesToggle, WorkspaceFolderTree } from './workspace-folders'
import { WorkspaceSidebarGroup } from './workspace-projects'
import { AudioMountSidebarGroup } from './audio-mounts-sidebar'
import { HighlightText } from '@/components/common/highlight-text'
import { fileExtension } from '@/lib/file-extension'
import { useDebouncedValue } from '@/lib/use-debounced-value'

const DRAG_TYPE = 'application/x-conai-workspace-targets'
/** A document read in one go; larger ones are edited from chat in parts. */
const EDITOR_LIMIT = 1024 * 1024
const IMPORT_LIMIT = { files: 100, bytes: 8 * 1024 * 1024 }
const PAGE_SIZE = 100
type WorkspaceDocument = { id: string; name: string; size: number }

/**
 * A project workspace in the files page: the same toolbar, list, selection bar, dialogs and document editor as the
 * file store, on the project's own folders. Guidelines open from the toolbar; deletes need the delete right.
 */
export function WorkspaceBrowser({ projectId, dir, onNavigate, onProject, onCreateProject, onStore, onAudio, onOpenTrash, onSystem }: {
  projectId: string
  dir: string
  onNavigate: (dir: string) => void
  onProject: (id: string) => void
  onCreateProject?: () => void
  onStore: (folderId: string | null) => void
  onAudio: (folderId: string) => void
  onOpenTrash: () => void
  onSystem: (location: SystemFolderLocation) => void
}) {
  const { t, formatNumber } = useI18n()
  const { showSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const auth = useAuthStatusQuery()
  const permissions = auth.data?.permissionKeys ?? []
  const canWrite = permissions.includes(CONTENT_PERMISSIONS.edit)
  const canDelete = permissions.includes(CONTENT_PERMISSIONS.delete)
  const chatPage = useChatPageDataPermissions().canReadFiles
  const [viewMode, changeViewMode] = useFileViewMode('workspace')
  const [offset, setOffset] = useState(0)
  const [marked, setSelected] = useState<string[]>([])
  // `inline`: a person's gesture edits the listed item's name in place (committing when the field is left); the dialog is for the rest.
  const [nameDialog, setNameDialog] = useState<{ target?: string; name: string; inline?: boolean } | null>(null)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveTarget, setMoveTarget] = useState('')
  const [editor, setEditor] = useState<{ entry: WorkspaceDocument | null } | null>(null)
  const [projectOpen, setProjectOpen] = useState(false)
  const [changesOpen, setChangesOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchInput, setSearchInput] = useState('')
  const searchQuery = useDebouncedValue(searchInput.trim())
  const uploadInput = useRef<HTMLInputElement>(null)
  const searching = searchOpen && searchQuery !== ''
  // Another folder (a breadcrumb, the browser's Back) starts unselected on its first page: a selection the person
  // can no longer see must never reach a delete or move.
  const [shownDir, setShownDir] = useState(dir)
  if (shownDir !== dir) {
    setShownDir(dir)
    setSelected([])
    setOffset(0)
  }
  // Opening, closing or changing a search starts unselected, so a folder's selection never acts on the hits or back.
  const searchKey = JSON.stringify([searchOpen, searchQuery])
  const [shownSearch, setShownSearch] = useState(searchKey)
  if (shownSearch !== searchKey) {
    setShownSearch(searchKey)
    setSelected([])
  }

  const project = useQuery({ queryKey: ['workspaces', projectId, 'info'], queryFn: () => getWorkspace(projectId) })
  const [sortOrder, changeSortOrder, sortKeys] = useFileSort('workspace')
  // The workspace has no modified time: its order is a name or a size (the hook only stores those).
  const order = { sort: sortOrder.sort === 'size' ? 'size' as const : 'name' as const, direction: sortOrder.direction }
  const entries = useQuery({ queryKey: ['workspaces', projectId, 'entries', dir, offset, order.sort, order.direction], queryFn: () => listWorkspaceEntries(projectId, dir, offset, order), enabled: !searching })
  // A later page emptied by deletes or moves steps back a page (the listing has no total to jump to the last one).
  const emptyPage = !searching && offset > 0 && entries.data !== undefined && entries.data.entries.length === 0
  useEffect(() => {
    if (emptyPage) setOffset((value) => Math.max(0, value - PAGE_SIZE))
  }, [emptyPage])
  // The server sorts the whole folder, so a new order starts again at the first page.
  const setSort = (next: FileSort) => { changeSortOrder(next); setOffset(0); setSelected([]) }
  // Each page checks 100 entries; "더 찾기" adds the next page's hits below the ones found so far.
  const results = useInfiniteQuery({
    queryKey: ['workspaces', projectId, 'search', searchQuery],
    queryFn: async ({ pageParam, signal }) => ({ ...await searchWorkspace(projectId, searchQuery, pageParam, signal), offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (page) => page.nextOffset ?? undefined,
    enabled: searching,
  })
  const hits = results.data?.pages.flatMap((page) => page.hits) ?? []
  const { folders } = useWorkspaceFolders(projectId)
  const shown = useMemo(() => entries.data?.entries ?? [], [entries.data])
  const visible = searching ? hits : shown
  // Keep the connected page's payload to one server page, including when "find more" appends another page of hits.
  const lastSearchPage = results.data?.pages.at(-1)
  const contextPage = searching ? lastSearchPage?.hits ?? [] : shown
  // Search hits carry their revisions, so they are selected, moved, renamed and deleted like listed items.
  const byTarget = new Map(visible.map(entry => [entry.target, entry]))
  const selection = marked.flatMap(target => { const entry = byTarget.get(target); return entry ? [entry] : [] })
  const selected = selection.map(entry => entry.target)
  const projectName = project.data?.name ?? t({ ko: '작업 공간', en: 'Workspace' })
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['workspaces', projectId] })

  /** Applies and reports a partial failure as an error (the change history keeps what did go through). */
  const mutation = useMutation({
    mutationFn: async (run: () => Promise<{ status: string; error?: string; results: unknown[] } | void>) => {
      const result = await run()
      await refresh()
      if (result && result.status !== 'completed') throw new Error(result.error ?? result.status)
    },
    // A name being edited in place belongs to its own commit: another operation (a drop of files) must not discard it.
    onSuccess: () => { setSelected([]); setNameDialog((current) => (current?.inline ? current : null)); setMoveOpen(false) },
    onError: (error) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '작업을 완료하지 못했어.', en: 'Could not complete the operation.' })) }),
  })
  const busy = mutation.isPending
  const apply = (operations: WorkspaceOperation[]) => applyWorkspace(projectId, operations)
  // A file is checked against the revision the person saw (in the listing, or, for a paste, when it was cut); a folder's is read when they act.
  const revision = async (target: string, seen?: Readonly<Record<string, string>>) => seen?.[target] ?? byTarget.get(target)?.revision ?? (await statWorkspace(projectId, target)).revision
  const moveRun = (targets: string[], destination: string, seen?: Readonly<Record<string, string>>) => async () => {
    const moving = targets.filter((target) => join(destination, baseName(target)) !== target)
    if (!moving.length) return
    return apply(await Promise.all(moving.map(async (target) => ({ kind: 'move' as const, target, destination: join(destination, baseName(target)), expectedRevision: await revision(target, seen) }))))
  }
  // A path that is moved, renamed or deleted, or whose folder is, is no longer what a cut marked.
  const cutScope = workspaceCutScope(projectId)
  const account = auth.data?.accountId ?? 'bootstrap'
  const forgetCut = (changed: string[]) => forgetCutItems(cutScope, (marked) => marked.ids.some((id) => changed.some((path) => id === path || id.startsWith(`${path}/`))))
  const moveTo = (targets: string[], destination: string, seen?: Readonly<Record<string, string>>) => { void mutation.mutateAsync(moveRun(targets, destination, seen)).then(() => forgetCut(targets), () => undefined) }
  const rename = (target: string, name: string) => mutation.mutateAsync(async () => apply([{ kind: 'move', target, destination: join(parentOf(target), name.trim()), expectedRevision: await revision(target) }])).then(() => forgetCut([target]))
  // Cut marks items; a paste in another folder of this project moves them through the same move as a drag does.
  const cut = useCutItems(cutScope, account)
  const cutSelection = (targets: string[] = selected) => {
    if (!canWrite || !targets.length) return
    const revisions: Record<string, string> = {}
    for (const target of targets) {
      const seen = byTarget.get(target)?.revision
      if (seen) revisions[target] = seen
    }
    cutItems({ scope: cutScope, account, ids: targets, from: dir, revisions })
  }
  const canPasteInto = (folder: string) => cut !== null && canWrite && !busy && folder !== cut.from && !cut.ids.some((target) => target === folder || folder.startsWith(`${target}/`))
  // A paste that did not fully go through (a revision conflict, a partial move) drops the mark: the person cuts again from the refreshed list.
  const paste = (folder: string = dir) => {
    if (cut && canPasteInto(folder)) void mutation.mutateAsync(moveRun(cut.ids, folder, cut.revisions)).then(() => forgetCut(cut.ids), clearCutItems)
  }
  const createFolder = (name: string) => mutation.mutate(() => apply([{ kind: 'mkdir', target: join(dir, name.trim()) }]))
  const remove = async (targets: string[]) => {
    const folderCount = visible.filter((entry) => targets.includes(entry.target) && entry.kind === 'folder').length
    const ok = await confirm({
      title: t({ ko: '선택한 {count}개를 삭제할까?', en: 'Delete {count} selected items?' }, { count: targets.length }),
      description: folderCount ? t({ ko: '폴더는 안에 든 문서까지 모두 지워져. 되돌릴 수 없어.', en: 'Folders are deleted with everything in them. This cannot be undone.' }) : t({ ko: '되돌릴 수 없어.', en: 'This cannot be undone.' }),
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (ok) void mutation.mutateAsync(async () => deleteWorkspaceEntries(projectId, await Promise.all(targets.map(async (target) => ({ target, expectedRevision: await revision(target) }))))).then(() => forgetCut(targets), () => undefined)
  }
  const importFiles = (files: File[], folder = dir) => {
    if (!canWrite || busy || !files.length) return
    mutation.mutate(async () => {
      if (files.length > IMPORT_LIMIT.files || files.reduce((sum, file) => sum + file.size, 0) > IMPORT_LIMIT.bytes) throw new Error(t({ ko: '한 번에 100개, 8MB까지 가져올 수 있어.', en: 'Up to 100 files and 8 MB at a time.' }))
      const operations = await Promise.all(files.map(async (file) => {
        let text: string
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()) } catch { throw new Error(t({ ko: 'UTF-8 텍스트만 가져올 수 있어: {name}', en: 'Only UTF-8 text can be imported: {name}' }, { name: file.name })) }
        return { kind: 'write' as const, target: join(folder, file.name), text, expectedRevision: null }
      }))
      return apply(operations)
    })
  }
  const closeSearch = () => { setSearchOpen(false); setSearchInput('') }
  const openFolder = (target: string) => { closeSearch(); setSelected([]); setOffset(0); onNavigate(target) }
  const openDocument = (entry: Pick<WorkspaceEntry, 'target' | 'size'>) => setEditor({ entry: { id: entry.target, name: baseName(entry.target), size: entry.size } })
  const toggle = (target: string, checked: boolean) => setSelected((current) => (checked ? [...current, target] : current.filter((value) => value !== target)))

  // Drag rows onto folders to move them; drop files from the computer to import them. Targets are folder paths ('' is the top).
  const { drop, startMove, endMove } = useEntryDrop({
    moveType: DRAG_TYPE,
    canMove: canWrite,
    canUpload: canWrite,
    busy,
    // Moving into the open folder is no move, nor is a folder moved into itself or its own subfolders.
    allowsMove: (folder, targets) => folder !== dir && !targets.some((target) => target === folder || folder.startsWith(`${target}/`)),
    onMove: moveTo,
    onUpload: importFiles,
  })
  // A rename of a listed item edits its name in place; the draft is the same `nameDialog` the assistant reads and writes.
  // It needs its item on this page: once that is gone (another page, a delete, a search) the draft goes too.
  const renamingEntry = nameDialog?.inline && !searching ? shown.find((entry) => entry.target === nameDialog.target) : undefined
  if (nameDialog?.inline && renamingEntry === undefined) setNameDialog(null)
  const commitRename = async () => {
    if (!nameDialog?.target || !renamingEntry) return
    const name = nameDialog.name.trim()
    if (!name || name === baseName(renamingEntry.target)) { setNameDialog(null); return }
    if (!busy) {
      await rename(nameDialog.target, name)
      setNameDialog(null)
    }
  }
  const openItem = (entry: WorkspaceEntry) => { if (entry.kind === 'folder') openFolder(entry.target); else openDocument(entry) }

  const store = useMemo((): TextDocumentStore<WorkspaceDocument> => ({
    key: `workspace:${projectId}`,
    load: async (document) => {
      const { files: [file] } = await readWorkspace(projectId, [{ target: document.id, limit: EDITOR_LIMIT }])
      // The list's size can be stale: a document that grew past one read must not open (saving it would drop the rest).
      if (file.nextOffset !== null) return { tooLarge: true as const }
      return { text: file.text, revision: file.revision }
    },
    save: async (document, text, revisionValue, fileName) => {
      const target = document?.id ?? join(dir, fileName)
      const result = await applyWorkspace(projectId, [{ kind: 'write', target, text, expectedRevision: document ? revisionValue : null }])
      if (result.status !== 'completed') throw new ApiRequestError(result.error ?? result.status, result.conflict ? 409 : 400)
      return { document: { id: target, name: baseName(target), size: new TextEncoder().encode(text).length }, revision: result.results[0]?.revision ?? null }
    },
    refresh,
    tooLarge: (document) => document.size > EDITOR_LIMIT,
    tooLargeTitle: t({ ko: '1MB가 넘는 문서는 채팅에서 부분 편집으로 고쳐줘', en: 'Edit documents over 1 MB in parts from chat' }),
    location: [projectName, dir].filter(Boolean).join(' / '),
  // eslint-disable-next-line react-hooks/exhaustive-deps -- refresh only closes over projectId
  }), [projectId, dir, projectName, t])

  useChatPageRegistration(chatPage ? {
    kind: 'files', title: projectName, resourceId: `workspace:${projectId}`, localRevision: JSON.stringify([dir, offset, selected, nameDialog, searchInput, editor?.entry?.id, order]),
    reviewRevision: JSON.stringify([dir, selected, nameDialog, editor?.entry?.id]),
    fields: [
      { id: 'search', label: t({ ko: '검색어 (빈 값은 검색 닫기)', en: 'Search (empty closes search)' }), type: 'text', value: searchOpen ? searchInput : '' },
      { id: 'sort', label: t({ ko: '목록 정렬 (기준:방향, 폴더가 먼저)', en: 'List order (key:direction, folders first)' }), type: 'select', value: `${order.sort}:${order.direction}`, options: sortKeys.flatMap((key) => [`${key}:asc`, `${key}:desc`]), viewOnly: true },
      ...(nameDialog ? [{ id: 'name', label: t({ ko: '폴더 이름 입력', en: 'Folder name draft' }), type: 'text' as const, value: nameDialog.name }] : []),
    ],
    data: { project: { id: projectId, name: projectName }, folder: dir, offset: searching ? lastSearchPage?.offset ?? 0 : offset, entries: contextPage.map((entry) => ({ target: entry.target, kind: entry.kind, bytes: entry.size })), selected },
    actions: [
      pageAction('workspace.open', t({ ko: '항목 열기', en: 'Open item' }), t({ ko: '목록의 폴더나 문서, 빈 값은 작업 공간 최상위', en: 'a listed folder or document; empty opens the workspace root' }), pageObject({ target: pageText(1000) }, ['target'])),
      pageAction('workspace.search', t({ ko: '검색', en: 'Search' }), t({ ko: 'search를 채운 뒤', en: 'after filling search' })),
      ...(canWrite ? [
        pageAction('workspace.new', t({ ko: '새 문서 쓰기', en: 'New document' }), ''),
        pageAction('workspace.mkdir', t({ ko: '새 폴더 창 열기', en: 'Open new folder dialog' }), t({ ko: 'name을 채우고 workspace.create', en: 'fill name, then workspace.create' })),
        ...(nameDialog && !nameDialog.target && nameDialog.name.trim() ? [pageAction('workspace.create', t({ ko: '폴더 만들기', en: 'Create folder' }), '', undefined, 'save')] : []),
      ] : []),
    ],
    apply: (patch) => {
      if (patch.sort !== undefined) {
        const [key, direction] = String(patch.sort).split(':')
        const next = sortKeys.find((value) => value === key)
        if (next && (direction === 'asc' || direction === 'desc')) setSort({ sort: next, direction })
      }
      if (patch.search !== undefined) { setSearchInput(String(patch.search)); setSearchOpen(String(patch.search).trim() !== '') }
      if (patch.name !== undefined) setNameDialog((current) => (current ? { ...current, name: String(patch.name) } : current))
    },
    applyAction: async (action, args, assertCurrent) => {
      assertCurrent()
      if (action === 'workspace.search') { setSearchOpen(true); return }
      if (action === 'workspace.new') { setEditor({ entry: null }); return }
      if (action === 'workspace.mkdir') { setNameDialog({ name: '' }); return }
      if (action === 'workspace.create' && nameDialog) { await mutation.mutateAsync(() => apply([{ kind: 'mkdir', target: join(dir, nameDialog.name.trim()) }])); return }
      if (action === 'workspace.open') {
        const target = String(args.target ?? '')
        if (!target) { openFolder(''); return }
        const entry = visible.find((item) => item.target === target)
        if (entry?.kind === 'folder') { openFolder(entry.target); return }
        if (entry) { openDocument(entry); return }
      }
      throw new Error('현재 화면에서 사용할 수 없는 작업이야.')
    },
  } : null)

  // A search hit has no cut (a paste is judged against the open folder) and renames in the dialog.
  const rowMenu = (entry: WorkspaceEntry): ActionMenuEntry[] => [
    searching && { key: 'show-in-folder', label: t({ ko: '폴더에서 보기', en: 'Show in folder' }), icon: FolderOpen, onSelect: () => openFolder(parentOf(entry.target)) },
    entry.kind === 'file' && { key: 'open', label: t({ ko: '편집', en: 'Edit' }), icon: FileText, onSelect: () => openDocument(entry) },
    '-',
    canWrite && !searching && { key: 'cut', label: t({ ko: '잘라내기', en: 'Cut' }), icon: Scissors, disabled: busy, onSelect: () => cutSelection(selected.includes(entry.target) ? selected : [entry.target]) },
    canWrite && { key: 'rename', label: t({ ko: '이름 변경', en: 'Rename' }), icon: Pencil, disabled: busy, onSelect: () => setNameDialog({ target: entry.target, name: baseName(entry.target), inline: !searching }) },
    canWrite && { key: 'move', label: t({ ko: '이동', en: 'Move' }), icon: FolderInput, disabled: busy, onSelect: () => { setSelected([entry.target]); setMoveTarget(parentOf(entry.target)); setMoveOpen(true) } },
    '-',
    canDelete && { key: 'delete', label: t({ ko: '삭제', en: 'Delete' }), icon: Trash2, destructive: true, disabled: busy, onSelect: () => void remove([entry.target]) },
  ]
  const toItem = (entry: WorkspaceEntry): EntryItem => {
    const name = baseName(entry.target)
    const folder = entry.kind === 'folder'
    const Icon = folder ? Folder : FileText
    const extension = folder ? null : fileExtension(name)
    return {
      id: entry.target, name, folder, size: entry.size,
      icon: <Icon className={folder ? 'size-4 shrink-0 text-warning' : 'size-4 shrink-0 text-muted-foreground'} />,
      face: <span className="flex flex-col items-center gap-1"><Icon className={folder ? 'size-9 text-warning' : 'size-9 text-muted-foreground'} />{extension ? <span className="text-2xs font-semibold tracking-wide text-muted-foreground">{extension}</span> : null}</span>,
    }
  }
  /** Right-click on empty list space: the ways to add something to the open folder. */
  const emptySpaceMenu: ActionMenuEntry[] = [
    canWrite && { key: 'new-folder', label: t({ ko: '새 폴더', en: 'New folder' }), icon: FolderPlus, disabled: busy, onSelect: () => setNameDialog({ name: '' }) },
    canWrite && { key: 'new-document', label: t({ ko: '새 문서', en: 'New document' }), icon: FilePlus, disabled: busy, onSelect: () => setEditor({ entry: null }) },
    canPasteInto(dir) && { key: 'paste', label: t({ ko: '붙여넣기', en: 'Paste' }), icon: ClipboardPaste, onSelect: () => paste() },
    canWrite && { key: 'import', label: t({ ko: '텍스트 문서 가져오기', en: 'Import text documents' }), icon: Upload, disabled: busy, onSelect: () => uploadInput.current?.click() },
  ]

  const actions = (
    <>
      <SegmentedControl
        size="xs"
        value={viewMode}
        onChange={(value) => changeViewMode(value === 'grid' ? 'grid' : 'list')}
        ariaLabel={t({ ko: '보기', en: 'View' })}
        items={[
          { value: 'grid', label: <LayoutGrid className="size-3.5" />, ariaLabel: t({ ko: '아이콘 보기', en: 'Icons' }) },
          { value: 'list', label: <List className="size-3.5" />, ariaLabel: t({ ko: '자세히 보기', en: 'Details' }) },
        ]}
      />
      {viewMode === 'grid' ? <FileSortMenu value={sortOrder} keys={sortKeys} onChange={setSort} /> : null}
      <IconButton size="icon-sm" variant="ghost" active={searchOpen} label={t({ ko: '검색', en: 'Search' })} onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}><Search /></IconButton>
      {canWrite ? <IconButton size="icon-sm" variant="ghost" label={t({ ko: '새 폴더', en: 'New folder' })} disabled={busy} onClick={() => setNameDialog({ name: '' })}><FolderPlus /></IconButton> : null}
      <ActionMenuButton
        size="icon-sm"
        label={t({ ko: '더 보기', en: 'More' })}
        entries={[
          { key: 'guidelines', label: t({ ko: '작업 공간 지침', en: 'Workspace guidelines' }), icon: BookOpen, disabled: !project.data, onSelect: () => setProjectOpen(true) },
          canWrite && { key: 'new-document', label: t({ ko: '새 문서', en: 'New document' }), icon: FilePlus, disabled: busy, onSelect: () => setEditor({ entry: null }) },
          { key: 'changes', label: t({ ko: '변경 내역', en: 'Change history' }), icon: History, onSelect: () => setChangesOpen(true) },
          { key: 'refresh', label: t({ ko: '새로고침', en: 'Refresh' }), icon: RefreshCw, disabled: busy, onSelect: () => void refresh() },
        ]}
      />
      {canWrite ? <Button size="sm" disabled={busy} aria-label={t({ ko: '텍스트 문서 가져오기', en: 'Import text documents' })} onClick={() => uploadInput.current?.click()}><Upload />{t({ ko: '가져오기', en: 'Import' })}</Button> : null}
    </>
  )
  const segments = dir ? dir.split('/') : []
  const breadcrumbs = (
    <PathBreadcrumbs
      ariaLabel={t({ ko: '현재 경로', en: 'Current path' })}
      items={[{ key: 'files', label: t('pageAccessCatalog.files'), onClick: () => onStore(null) }, { key: '', label: projectName, dropId: '', onClick: () => openFolder('') }, ...segments.map((segment, index) => { const path = segments.slice(0, index + 1).join('/'); return { key: path, label: segment, dropId: path, onClick: () => openFolder(path) } })]}
      dropTarget={drop}
    />
  )
  const searchField = (
    <PageToolbarSearch value={searchInput} onChange={setSearchInput} onClose={closeSearch} placeholder={t({ ko: '문서 이름이나 내용 검색', en: 'Search document names and text' })} />
  )
  const sidebar = (
    <SidebarNav aria-label={t({ ko: '폴더', en: 'Folders' })} {...drop.containerProps}>
      <WorkspaceSidebarGroup
        activeId={projectId}
        onOpen={onProject}
        onCreate={canWrite ? onCreateProject : undefined}
        rowDepth={workspaceTreeReservesToggle(folders) ? 1 : 0}
        tree={{ atTop: dir === '', topAttributes: drop.getTargetAttributes(''), children: <WorkspaceFolderTree folders={folders} dir={dir} onOpen={openFolder} dropTarget={drop} /> }}
      />
      <AudioMountSidebarGroup activeId={undefined} onOpen={onAudio} onOpenStore={onStore} />
      <StoreFolderSidebarGroup activeId={undefined} onOpen={onStore} />
      <TrashSidebarItem active={false} onOpen={onOpenTrash} />
      {auth.data?.isAdmin ? <SystemFolderSidebarGroup active={null} onOpen={(root) => onSystem({ root, path: '' })} /> : null}
    </SidebarNav>
  )

  let list
  if (project.isError) list = <ErrorState title={t({ ko: '작업 공간을 열지 못했어.', en: 'Could not open the workspace.' })} error={project.error} onRetry={() => void project.refetch()} />
  else if (searching) {
    if (results.isPending) list = <LoadingState />
    else if (results.isError) list = <ErrorState title={t({ ko: '검색하지 못했어.', en: 'Search failed.' })} error={results.error} onRetry={() => void results.refetch()} />
    else list = (
      <>
        {hits.length === 0 && !results.hasNextPage ? <EmptyState icon={Search} title={t({ ko: '찾은 문서가 없어', en: 'No matching documents' })} /> : null}
        {hits.length ? (
          <FileEntryView
            items={hits.map((hit) => ({
              ...toItem(hit),
              label: <HighlightText text={baseName(hit.target)} terms={searchQuery} />,
              detail: (
                <div className="flex min-w-0 flex-col items-start gap-0.5">
                  <Button variant="link" size="content" className="max-w-full" title={parentOf(hit.target) || projectName} onClick={(event) => { event.stopPropagation(); openFolder(parentOf(hit.target)) }} onDoubleClick={(event) => event.stopPropagation()}>
                    <span className="truncate">{parentOf(hit.target) || projectName}</span>
                  </Button>
                  {hit.excerpt ? <span className="line-clamp-2 break-all px-2 leading-relaxed"><HighlightText text={hit.excerpt.replace(/\s+/g, ' ')} terms={searchQuery} /></span> : null}
                </div>
              ),
            }))}
            mode="list"
            selected={selected}
            onToggle={toggle}
            onSelectAll={(checked) => setSelected(checked ? hits.map((entry) => entry.target) : [])}
            menu={(item) => rowMenu(byTarget.get(item.id)!)}
            formatSize={formatFileSize}
            onSelect={setSelected}
            cutIds={cut?.ids}
            onOpen={(item) => openItem(byTarget.get(item.id)!)}
          />
        ) : null}
        {results.hasNextPage ? <Button variant="ghost" size="sm" className="w-full" disabled={results.isFetchingNextPage} onClick={() => void results.fetchNextPage()}>{t({ ko: '더 찾기', en: 'Search further' })}</Button> : null}
      </>
    )
  } else if (entries.isPending) list = <LoadingState />
  else if (entries.isError) list = <ErrorState title={t({ ko: '파일을 불러오지 못했어.', en: 'Could not load files.' })} error={entries.error} onRetry={() => void entries.refetch()} />
  else if (shown.length === 0) list = <EmptyState icon={FolderKanban} title={t({ ko: '빈 폴더야', en: 'This folder is empty' })} />
  else list = (
    <FileEntryView
      items={shown.map(toItem)}
      mode={viewMode}
      selected={selected}
      onToggle={toggle}
      onSelectAll={(checked) => setSelected(checked ? shown.map((entry) => entry.target) : [])}
      menu={(item) => rowMenu(byTarget.get(item.id)!)}
      formatSize={formatFileSize}
      onSelect={setSelected}
      sort={sortOrder}
      sortKeys={sortKeys}
      onSort={(key) => setSort(nextFileSort(sortOrder, key))}
      cutIds={cut?.ids}
      renaming={renamingEntry && nameDialog ? { id: renamingEntry.target, value: nameDialog.name, onChange: (name) => setNameDialog((current) => (current ? { ...current, name } : null)), onCommit: commitRename, onCancel: () => setNameDialog(null) } : undefined}
      draggable={canWrite && !busy}
      onDragStart={(ids, event) => startMove(event, ids)}
      onDragEnd={endMove}
      dropTarget={drop}
      onOpen={(item) => openItem(byTarget.get(item.id)!)}
    />
  )

  return (
    <>
      <PageWithSidebar storageKey="files" sidebarLabel={t({ ko: '파일 보관함', en: 'Files' })} sidebar={sidebar} toolbar={<PageToolbar sticky start={searchOpen ? searchField : <>{breadcrumbs}{entries.data ? <Text variant="caption" className="tabular-nums">{entries.data.nextOffset == null ? t({ ko: '{count}개', en: '{count}' }, { count: formatNumber(offset + entries.data.entries.length) }) : t({ ko: '{count}+개', en: '{count}+' }, { count: formatNumber(offset + entries.data.entries.length) })}</Text> : null}</>} actions={actions} pageTitle={t('pageAccessCatalog.files')} />}>
        <FileListSurface
          drop={drop}
          dropId={dir}
          dropLabel={t({ ko: '여기에 놓으면 "{folder}"로 가져와', en: 'Drop to import into "{folder}"' }, { folder: dir ? baseName(dir) : projectName })}
          // Search hits are not in the open folder: no cut, paste or parent there, and renames go to the dialog.
          selection={{
            selectedIds: selected,
            pageIds: visible.map((entry) => entry.target),
            onSelectedIdsChange: setSelected,
            onOpen: selection.length === 1 ? () => openItem(selection[0]) : undefined,
            onDelete: canDelete && selection.length > 0 && !busy ? () => void remove(selection.map((entry) => entry.target)) : undefined,
            onRename: canWrite && selection.length === 1 && !busy ? () => setNameDialog({ target: selection[0].target, name: baseName(selection[0].target), inline: !searching }) : undefined,
            onParent: !searching && dir ? () => openFolder(parentOf(dir)) : undefined,
            onCut: !searching && canWrite && !busy && selection.length > 0 ? () => cutSelection() : undefined,
            onPaste: !searching && canPasteInto(dir) ? () => paste() : undefined,
            onCancelCut: cut ? clearCutItems : undefined,
            menu: searching ? [] : emptySpaceMenu,
          }}
        >
          <input ref={uploadInput} type="file" multiple accept=".md,.markdown,.txt,.json,.csv,.yaml,.yml,.xml,.html,.css,.js,.ts" className="hidden" aria-label={t({ ko: '텍스트 문서 가져오기', en: 'Import text documents' })} onChange={(event) => { const files = Array.from(event.target.files ?? []); event.target.value = ''; importFiles(files) }} />
          <TreeUploadStatus />
          {list}
          {searching ? null : (
            <ListPager
              hasPrevious={offset > 0}
              hasNext={entries.data?.nextOffset != null}
              rangeLabel={entries.data ? `${formatNumber(offset + 1)}–${formatNumber(offset + entries.data.entries.length)}` : undefined}
              onPrevious={() => { setOffset(Math.max(0, offset - PAGE_SIZE)); setSelected([]) }}
              onNext={() => { setOffset(entries.data!.nextOffset!); setSelected([]) }}
            />
          )}
        </FileListSurface>
      </PageWithSidebar>

      <SelectionActionBar
        selectedCount={selection.length}
        onClear={() => setSelected([])}
        responsiveActions
        actions={canWrite ? (
          <>
            <SelectionBarAction icon={Pencil} label={t({ ko: '이름 변경', en: 'Rename' })} disabled={selection.length !== 1 || busy} onClick={() => setNameDialog({ target: selection[0].target, name: baseName(selection[0].target), inline: !searching })} />
            <SelectionBarAction icon={FolderInput} label={t({ ko: '이동', en: 'Move' })} disabled={busy} onClick={() => { setMoveTarget(searching ? parentOf(selection[0]?.target ?? dir) : dir); setMoveOpen(true) }} />
            {canDelete ? <SelectionBarAction icon={Trash2} label={t({ ko: '삭제', en: 'Delete' })} variant="destructive" disabled={busy} onClick={() => void remove(selection.map((entry) => entry.target))} /> : null}
          </>
        ) : null}
      />

      <NameDialog
        open={nameDialog !== null && !nameDialog.inline}
        title={nameDialog?.target ? t({ ko: '이름 변경', en: 'Rename' }) : t({ ko: '새 폴더', en: 'New folder' })}
        value={nameDialog?.name ?? ''}
        onChange={(name) => setNameDialog((current) => (current ? { ...current, name } : null))}
        onSubmit={() => { if (nameDialog) { if (nameDialog.target) void rename(nameDialog.target, nameDialog.name).catch(() => undefined); else createFolder(nameDialog.name) } }}
        onClose={() => setNameDialog(null)}
        busy={busy}
      />
      <MoveDialog
        open={moveOpen}
        value={moveTarget}
        onChange={setMoveTarget}
        folders={moveOpen ? folders.filter((folder) => !selected.some((source) => folder.path === source || folder.path.startsWith(`${source}/`))).map((folder) => ({ value: folder.path, label: folder.name, parent: folder.parent })) : []}
        rootLabel={projectName}
        onSubmit={() => moveTo(selection.map((entry) => entry.target), moveTarget)}
        onClose={() => setMoveOpen(false)}
        busy={busy}
      />
      <WorkspaceProjectDialog open={projectOpen} project={project.data ?? null} canEdit={canWrite} onClose={() => setProjectOpen(false)} onSaved={(saved: WorkspaceProject) => { setProjectOpen(false); queryClient.setQueryData(['workspaces', projectId, 'info'], saved) }} />
      <WorkspaceChangesDialog open={changesOpen} projectId={projectId} onClose={() => setChangesOpen(false)} />
      {editor ? <TextDocumentEditor key={editor.entry?.id ?? 'new'} entry={editor.entry} store={store} chatPage={chatPage} onClose={() => setEditor(null)} /> : null}
    </>
  )
}

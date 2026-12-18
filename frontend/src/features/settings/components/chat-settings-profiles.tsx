import { useEffect, useRef, useState, type DragEvent, type PointerEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useLibraryLocation } from '@/components/common/use-library-location'
import { LibraryFolderContent, libraryFolderView } from '@/components/common/library-folder-content'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy, FileUp, FolderInput, FolderPlus, Link2, Pencil, Plus, Power, SquarePen, Trash2, UserRound } from 'lucide-react'
import { NameDialog } from '@/components/common/entry-dialogs'
import { CharacterCard } from '@/components/common/character-card'
import { PageToolbar } from '@/components/common/page-toolbar'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { PathBreadcrumbs } from '@/components/common/path-breadcrumbs'
import { ToolbarSearchField } from '@/components/common/search-field'
import { ActionMenuButton, type ActionMenuEntry } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Heading } from '@/components/ui/heading'
import { Badge } from '@/components/ui/badge'
import { IconButton } from '@/components/ui/icon-button'
import { RowGroup } from '@/components/ui/row-group'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { CharacterFolderPickerModal, CharacterFolderSidebar } from '@/features/characters/components/character-folder-nav'
import { CharacterSettingGrid } from '@/features/characters/components/character-setting-grid'
import { ListPager } from '@/components/common/list-pager'
import { characterThumbnailUrl, folderSubtreeIds } from '@/features/characters/character-library-shared'
import { CHARACTER_SETTINGS_PAGE_SIZE } from '@/lib/api-character-library'
import { useChatAdminLinks } from '@/features/codex-chat/chat-admin-location'
import { ChatHealthDot, useChatHealth } from '@/features/codex-chat/chat-health'
import { ChatProfileAvatar } from '@/features/codex-chat/chat-profile-avatar'
import { getChatScopeCopy } from '@/features/codex-chat/chat-scope-copy'
import { useI18n } from '@/i18n'
import {
  CHAT_ADMIN_PROFILES_QUERY_KEY,
  CHAT_LOREBOOKS_QUERY_KEY,
  CHAT_PROFILES_QUERY_KEY,
  CHAT_PROFILE_FOLDERS_QUERY_KEY,
  CHAT_PROFILE_LIBRARY_QUERY_KEY,
  MODEL_SLOTS_QUERY_KEY,
  importChatProfileCard,
  listChatProfileFolders,
  listChatProfilePage,
  createChatProfileFolder,
  updateChatProfileFolder,
  deleteChatProfileFolder,
  chatProfileAssetUrl,
  listModelSlots,
  reorderChatProfiles,
  updateChatProfile,
  type ChatCardImportReport,
  type ChatProfile,
  type ChatProfileInput,
  type ChatProfileFolder,
} from '@/lib/api-codex-chat'
import { getErrorMessage } from '@/lib/error-message'
import { useMoveDrag } from '@/lib/move-drag'
import { useDropTarget } from '@/lib/use-drop-target'
import { ChatProfileRouteModal, type ChatProfileEditorState } from './chat-profile-editor'
import { useChatProfileActions } from './use-chat-profile-actions'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { pageAction, pageArray, pageChoice, pageNumber, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { ChatCardImportReportModal } from './chat-card-import-report'
import { profileModelChip, profileModelLine, removedModelNotices } from './chat-profile-model-line'

/** The one tool chip of a profile: the allowed-tool count, else just "tools". */
export function profileToolChip(profile: ChatProfile, t: ReturnType<typeof useI18n>['t']) {
  if (Array.isArray(profile.toolAllowlist)) return t({ ko: '도구 {count}', en: '{count} tools' }, { count: profile.toolAllowlist.length })
  return t({ ko: '도구', en: 'Tools' })
}

type FolderName = { name: string; parentId: number | null; folder?: ChatProfileFolder }
type MoveTarget = { kind: 'folder'; folder: ChatProfileFolder } | { kind: 'profile'; profile: ChatProfile }

const CHAT_PROFILE_DRAG_TYPE = 'application/x-conai-chat-profile-ids'
const CHAT_PROFILE_FOLDER_DRAG_TYPE = 'application/x-conai-chat-profile-folder-ids'

/**
 * The chat profiles (Codex and API LLM) in their chat order, with their folders: what the list needs wherever it is
 * drawn (the workspace's cards, Settings › 채팅's rows). A profile opens in its editor modal (?profile=<id>) in the
 * same host; a new one, a copy or a card import opens a new profile's modal with that draft. `active` is whether
 * this list owns the page snapshot for a connected chat (Settings keeps several groups mounted).
 */
export function useChatProfileLibrary({ active = true }: { active?: boolean } = {}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const links = useChatAdminLinks()
  const confirm = useConfirm()
  const actions = useChatProfileActions()
  const { folderId, query, page, searchText, setSearchText, update, openFolder, creationFolderId } = useLibraryLocation(CHARACTER_SETTINGS_PAGE_SIZE, ['profile'])
  const openEditor = (profile: ChatProfile | null, state?: ChatProfileEditorState) => {
    navigate(links.profile(profile?.id ?? 'new'), { state: profile ? state : { ...state, initialFolderId: creationFolderId, ...(state?.draft ? { draft: { ...state.draft, folderId: creationFolderId } } : {}) } })
  }
  const [nameDialog, setNameDialog] = useState<FolderName | null>(null)
  const [moving, setMoving] = useState<MoveTarget | null>(null)
  // A card import: what came over and what did not, shown before its draft opens.
  const [imported, setImported] = useState<{ draft: ChatProfileInput; report: ChatCardImportReport } | null>(null)
  const importRef = useRef<HTMLInputElement>(null)

  const foldersQuery = useQuery({ queryKey: CHAT_PROFILE_FOLDERS_QUERY_KEY, queryFn: listChatProfileFolders })
  const folders = foldersQuery.data ?? []
  const { path, currentFolder, subfolders, folderMissing } = libraryFolderView(folders, folderId, foldersQuery.isSuccess)
  const scope = { folderId, query, limit: CHARACTER_SETTINGS_PAGE_SIZE, offset: page * CHARACTER_SETTINGS_PAGE_SIZE }
  const profilesQuery = useQuery({ queryKey: [...CHAT_PROFILE_LIBRARY_QUERY_KEY, scope], queryFn: () => listChatProfilePage(scope), enabled: !folderMissing })
  const slotsQuery = useQuery({ queryKey: MODEL_SLOTS_QUERY_KEY, queryFn: listModelSlots })

  const onError = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '저장하지 못했어.', en: 'Could not save.' })), tone: 'error' })
  const refresh = () => Promise.all([CHAT_PROFILE_FOLDERS_QUERY_KEY, CHAT_PROFILE_LIBRARY_QUERY_KEY, CHAT_ADMIN_PROFILES_QUERY_KEY, CHAT_PROFILES_QUERY_KEY].map((queryKey) => queryClient.invalidateQueries({ queryKey })))
  const nameMutation = useMutation({
    mutationFn: (state: FolderName) => state.folder ? updateChatProfileFolder(state.folder.id, { name: state.name }) : createChatProfileFolder({ name: state.name, parentId: state.parentId }),
    onSuccess: async () => { setNameDialog(null); await refresh() },
    onError,
  })
  const moveMutation = useMutation({
    mutationFn: async ({ target, to }: { target: MoveTarget; to: number | null }) => {
      if (target.kind === 'folder') await updateChatProfileFolder(target.folder.id, { parentId: to })
      else await actions.move(target.profile, to)
    },
    onSuccess: async () => { setMoving(null); await refresh() },
    onError: (error) => { void refresh(); onError(error) },
  })
  const removeFolder = async (folder: ChatProfileFolder, review = true) => {
    if (review && !await confirm({ title: t({ ko: '‘{name}’ 폴더 삭제', en: 'Delete folder ‘{name}’' }, { name: folder.name }), description: t({ ko: '프로필과 하위 폴더는 지워지지 않고 상위 폴더로 옮겨져. 이름이 겹치면 먼저 이름을 바꿔줘.', en: 'Profiles and subfolders move to the parent, never deleted. Resolve duplicate folder names first.' }), tone: 'destructive', confirmLabel: t({ ko: '삭제', en: 'Delete' }) })) return
    await deleteChatProfileFolder(folder.id)
    if (folderId === folder.id) openFolder(folder.parentId)
    await refresh()
  }
  const importMutation = useMutation({
    mutationFn: importChatProfileCard,
    onSuccess: ({ importReport, ...draft }) => {
      // A card's own lorebook is added to the shared lorebooks and linked to the draft.
      if (draft.lorebookIds?.length) void queryClient.invalidateQueries({ queryKey: CHAT_LOREBOOKS_QUERY_KEY })
      if (importReport && (importReport.converted.length || importReport.dropped.length)) setImported({ draft, report: importReport })
      else openEditor(null, { draft })
    },
    onError,
  })
  const toggleMutation = useMutation({
    mutationFn: (profile: ChatProfile) => updateChatProfile(profile.id, { isEnabled: !profile.isEnabled }, profile.revision),
    onSuccess: refresh,
    onError: (error) => { void refresh(); onError(error) },
  })

  const profiles = profilesQuery.data?.items ?? []
  const slots = slotsQuery.data ?? []
  const healthOf = useChatHealth()

  const copy = async (profile: ChatProfile) => {
    openEditor(null, { draft: await actions.copy(profile), copyOf: profile.id })
  }
  const deleteMutation = useMutation({
    mutationFn: actions.remove,
    onSuccess: async (removed) => { if (removed) { await refresh(); await queryClient.invalidateQueries({ queryKey: CHAT_LOREBOOKS_QUERY_KEY }) } },
    onError,
  })
  const folderMenu = (folder: ChatProfileFolder): ActionMenuEntry[] => [
    { key: 'create', label: t({ ko: '하위 폴더 추가', en: 'Add subfolder' }), icon: FolderPlus, onSelect: () => setNameDialog({ name: '', parentId: folder.id }) },
    { key: 'rename', label: t({ ko: '이름 바꾸기', en: 'Rename' }), icon: Pencil, onSelect: () => setNameDialog({ name: folder.name, parentId: folder.parentId, folder }) },
    { key: 'move', label: t({ ko: '옮기기', en: 'Move' }), icon: FolderInput, onSelect: () => setMoving({ kind: 'folder', folder }) },
    { key: 'delete', label: t({ ko: '폴더 삭제', en: 'Delete folder' }), icon: Trash2, destructive: true, onSelect: () => void removeFolder(folder).catch(onError) },
  ]
  const profileMenu = (profile: ChatProfile): ActionMenuEntry[] => [
    { key: 'open', label: t({ ko: '열기', en: 'Open' }), icon: SquarePen, onSelect: () => openEditor(profile) },
    { key: 'copy', label: t({ ko: '복제', en: 'Duplicate' }), icon: Copy, onSelect: () => void copy(profile).catch(onError) },
    { key: 'move', label: t({ ko: '다른 폴더로 옮기기', en: 'Move to…' }), icon: FolderInput, onSelect: () => setMoving({ kind: 'profile', profile }) },
    { key: 'enable', label: profile.isEnabled ? t({ ko: '사용 끄기', en: 'Disable' }) : t({ ko: '사용 켜기', en: 'Enable' }), icon: Power, disabled: toggleMutation.isPending, onSelect: () => toggleMutation.mutate(profile) },
    '-',
    { key: 'delete', label: t({ ko: '삭제', en: 'Delete' }), icon: Trash2, destructive: true, disabled: deleteMutation.isPending, onSelect: () => deleteMutation.mutate(profile) },
  ]

  const [dragId, setDragId] = useState<number | null>(null)
  const [overId, setOverId] = useState<number | null>(null)
  const reorderMutation = useMutation({
    mutationFn: (ids: number[]) => reorderChatProfiles(ids, folderId),
    onMutate: async (ids) => {
      const key = [...CHAT_PROFILE_LIBRARY_QUERY_KEY, scope]
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      const previous = queryClient.getQueryData<Awaited<ReturnType<typeof listChatProfilePage>>>(key)
      if (previous) {
        const byId = new Map(previous.items.map((profile) => [profile.id, profile]))
        queryClient.setQueryData(key, { ...previous, items: ids.flatMap((id) => byId.get(id) ?? []) })
      }
      return { key, previous }
    },
    onSuccess: refresh,
    onError: (error, _ids, context) => {
      if (context?.previous) queryClient.setQueryData(context.key, context.previous)
      void refresh()
      showSnackbar({ message: getErrorMessage(error, t({ ko: '순서를 바꾸지 못했어.', en: 'Could not reorder.' })), tone: 'error' })
    },
  })
  const profileDrag = useMoveDrag(CHAT_PROFILE_DRAG_TYPE)
  const folderDrag = useMoveDrag(CHAT_PROFILE_FOLDER_DRAG_TYPE)
  // A moved card leaves the list, so its own onDragEnd may never run.
  useEffect(() => {
    if (dragId === null) return
    const clear = () => { setDragId(null); setOverId(null) }
    document.addEventListener('dragend', clear, true)
    document.addEventListener('drop', clear, true)
    return () => {
      document.removeEventListener('dragend', clear, true)
      document.removeEventListener('drop', clear, true)
    }
  }, [dragId])
  /** Reorders within the open folder page; the dragged id comes from the drop's payload. */
  const drop = (event: DragEvent, targetId: number) => {
    event.preventDefault()
    const draggedId = Number(profileDrag.readDrop(event)?.[0])
    if (query || reorderMutation.isPending || moveMutation.isPending || draggedId === targetId || !profiles.some((profile) => profile.id === draggedId)) return
    const ids = profiles.map((profile) => profile.id).filter((id) => id !== draggedId)
    ids.splice(ids.indexOf(targetId) + (profiles.findIndex((profile) => profile.id === draggedId) < profiles.findIndex((profile) => profile.id === targetId) ? 1 : 0), 0, draggedId)
    reorderMutation.mutate(ids)
  }
  /**
   * The move a drag would make into folder `to` (null: top level), when allowed. A search mixes folders, so a profile
   * is compared with its own folder. `fromPayload`: read the drop's payload rather than the ids the drag started with.
   */
  const dragMoveTarget = (event: DragEvent, to: number | null, fromPayload: boolean): MoveTarget | null => {
    if (moveMutation.isPending || reorderMutation.isPending) return null
    if (profileDrag.isDrag(event)) {
      const [id] = (fromPayload ? profileDrag.readDrop(event) : profileDrag.getDraggedIds()) ?? []
      const profile = profiles.find((entry) => String(entry.id) === id)
      return profile && (profile.folderId ?? null) !== to ? { kind: 'profile', profile } : null
    }
    if (folderDrag.isDrag(event)) {
      const [id] = (fromPayload ? folderDrag.readDrop(event) : folderDrag.getDraggedIds()) ?? []
      const folder = folders.find((entry) => String(entry.id) === id)
      return folder && folder.parentId !== to && (to === null || !folderSubtreeIds(folders, folder.id).has(to)) ? { kind: 'folder', folder } : null
    }
    return null
  }
  const dropFolderId = (targetId: string) => (targetId === 'root' ? null : Number(targetId))
  const dropTarget = useDropTarget({
    dropEffect: 'move',
    accepts: (targetId, event) => dragMoveTarget(event, dropFolderId(targetId), false) !== null,
    onDrop: (targetId, event) => {
      const to = dropFolderId(targetId)
      const target = dragMoveTarget(event, to, true)
      if (target) moveMutation.mutate({ target, to })
    },
  })

  // A connected chat can open the editor for a new or listed profile; it fills and saves from there.
  useChatPageRegistration(active ? {
    kind: 'settings', title: t({ ko: '채팅 · 프로필', en: 'Chat · Profiles' }), resourceId: 'chat-profiles', priority: 5, fields: [],
    data: { section: 'chat', folderId: folderId ?? 0, query, page, total: profilesQuery.data?.total ?? 0, folders: folders.map(({ id, name, parentId, profileCount }) => ({ id, name, parentId: parentId ?? 0, profileCount })), profiles: profiles.map((profile) => ({ id: profile.id, name: profile.name, folderId: profile.folderId ?? 0, revision: profile.revision, tagline: profile.tagline, engine: profile.engine, isEnabled: profile.isEnabled })) },
    actions: [
      pageAction('profile.open_folder', t({ ko: '폴더 열기', en: 'Open folder' }), 'Open a profile folder; 0 is top level.', pageObject({ folderId: pageChoice([0, ...folders.map((folder) => folder.id)]) }, ['folderId'])),
      pageAction('profile.search', t({ ko: '프로필 검색', en: 'Search profiles' }), 'Search names across profile folders; page is zero-based.', pageObject({ query: pageText(), page: pageNumber(0, undefined, true) }, ['query'])),
      pageAction('profile.folder_create', t({ ko: '폴더 만들기', en: 'Create folder' }), 'Create a profile folder after review.', pageObject({ name: pageText(), parentId: pageChoice([0, ...folders.map((folder) => folder.id)]) }, ['name', 'parentId']), 'save'),
      ...(folders.length ? [
        pageAction('profile.folder_rename', t({ ko: '폴더 이름 바꾸기', en: 'Rename folder' }), 'Rename the selected folder after review.', pageObject({ id: pageChoice(folders.map((folder) => folder.id)), name: pageText() }, ['id', 'name']), 'save'),
        pageAction('profile.folder_move', t({ ko: '폴더 옮기기', en: 'Move folder' }), 'Move a folder after review; cycles are rejected.', pageObject({ id: pageChoice(folders.map((folder) => folder.id)), parentId: pageChoice([0, ...folders.map((folder) => folder.id)]) }, ['id', 'parentId']), 'save'),
        pageAction('profile.folder_delete', t({ ko: '폴더 삭제', en: 'Delete folder' }), 'Profiles and subfolders move to the parent, never deleted. Duplicate sibling names reject the operation.', pageObject({ id: pageChoice(folders.map((folder) => folder.id)) }, ['id']), 'save'),
      ] : []),
      pageAction('profile.open_create', t({ ko: '새 프로필 편집기 열기', en: 'Open new profile editor' }), t({ ko: '빈 프로필 편집기를 열어. 열린 편집기가 바로 돌아오니 이어서 profile.draft로 채워.', en: 'Open an empty profile editor; it comes back so you can fill it with profile.draft next.' })),
      ...(profiles.length ? [
        pageAction('profile.move', t({ ko: '프로필 옮기기', en: 'Move profile' }), 'Move a listed profile after review, checking its listed revision.', pageObject({ id: pageChoice(profiles.map((profile) => profile.id)), folderId: pageChoice([0, ...folders.map((folder) => folder.id)]) }, ['id', 'folderId']), 'save'),
        ...(profiles.length > 1 && !query ? [pageAction('profile.reorder', t({ ko: '프로필 순서 바꾸기', en: 'Reorder profiles' }), 'Reorder the listed profiles of the open folder page after review: ids holds every id of data.profiles exactly once, in the new order. Not offered while searching.', pageObject({ ids: pageArray(pageChoice(profiles.map((profile) => profile.id)), profiles.length, profiles.length) }, ['ids']), 'save')] : []),
        pageAction('profile.open_edit', t({ ko: '프로필 편집기 열기', en: 'Open profile editor' }), t({ ko: '목록(data.profiles)의 프로필 편집기를 열어.', en: 'Open the editor of a listed profile (data.profiles).' }), pageObject({ id: pageChoice(profiles.map((profile) => profile.id)) }, ['id'])),
        pageAction('profile.copy', t({ ko: '프로필 복사', en: 'Copy profile' }), t({ ko: '목록 프로필의 사본 초안을 열어. 저장해야 생겨.', en: 'Open a copy of a listed profile as a new draft; saved only from the editor.' }), pageObject({ id: pageChoice(profiles.map((profile) => profile.id)) }, ['id'])),
      ] : []),
    ],
    apply: () => {},
    applyAction: async (id, args, assertCurrent) => {
      assertCurrent()
      const to = (value: unknown) => Number(value) > 0 ? Number(value) : null
      if (id === 'profile.open_folder') { openFolder(to(args.folderId)); return }
      if (id === 'profile.search') { update({ q: String(args.query ?? '') || null, page: String(args.page ?? 0) }); return }
      if (id === 'profile.folder_create') { await createChatProfileFolder({ name: String(args.name), parentId: to(args.parentId) }); await refresh(); return }
      if (id === 'profile.folder_rename' || id === 'profile.folder_move') {
        await updateChatProfileFolder(Number(args.id), id === 'profile.folder_rename' ? { name: String(args.name) } : { parentId: to(args.parentId) })
        await refresh(); return
      }
      if (id === 'profile.folder_delete') {
        const folder = folders.find((entry) => entry.id === Number(args.id))
        if (!folder) throw new Error('폴더를 찾을 수 없어.')
        await removeFolder(folder, false); return
      }
      if (id === 'profile.open_create') { openEditor(null); return }
      if (id === 'profile.reorder') {
        const ids = Array.isArray(args.ids) ? args.ids.map(Number) : []
        if (query || ids.length !== profiles.length || new Set(ids).size !== ids.length || ids.some((value) => !profiles.some((profile) => profile.id === value))) throw new Error('검색 중이 아닐 때, 목록(data.profiles)의 프로필 ID를 모두 한 번씩 새 순서대로 넣어줘.')
        await reorderMutation.mutateAsync(ids); return
      }
      const profile = profiles.find((entry) => entry.id === Number(args.id))
      if (!profile) throw new Error('목록에 없는 프로필이야.')
      if (id === 'profile.move') { await moveMutation.mutateAsync({ target: { kind: 'profile', profile }, to: to(args.folderId) }); return }
      if (id === 'profile.copy') { await copy(profile); return }
      openEditor(profile)
    },
  } : null, { preserveOnSearchChange: true })

  return {
    t, folders, foldersQuery, folderId, query, page, searchText, setSearchText, update, openFolder, creationFolderId,
    path, currentFolder, subfolders, folderMissing, profiles, profilesQuery, slots, healthOf,
    openEditor, copy, onError, folderMenu, profileMenu, setNameDialog, nameDialog, nameMutation, moving, setMoving, moveMutation, toggleMutation,
    imported, setImported, importRef, importMutation, dragId, setDragId, overId, setOverId, drop, reorderMutation,
    profileDrag, folderDrag, dropTarget,
  }
}

/** The workspace's 프로필: folders on the left, the profiles as cards. */
export function ChatSettingsProfiles() {
  const [params] = useSearchParams()
  const library = useChatProfileLibrary()
  const {
    t, folders, foldersQuery, folderId, query, page, searchText, setSearchText, update, openFolder, creationFolderId,
    path, currentFolder, subfolders, folderMissing, profilesQuery, slots, healthOf,
    openEditor, copy, onError, folderMenu, profileMenu, setNameDialog,
    importRef, importMutation, dragId, setDragId, overId, setOverId, drop, reorderMutation, moveMutation,
    profileDrag, folderDrag, dropTarget,
  } = library
  const canDragFolder = !moveMutation.isPending && !reorderMutation.isPending
  const folderDragProps = {
    canDragFolder,
    onFolderPointerDown: (_: ChatProfileFolder, event: PointerEvent<HTMLElement>) => folderDrag.trackPointer(event),
    onFolderDragStart: (folder: ChatProfileFolder, event: DragEvent<HTMLElement>) => { folderDrag.start(event, [String(folder.id)]) },
    onFolderDragEnd: folderDrag.end,
  }
  return (
    <PageWithSidebar storageKey="chat-profiles" sidebarLabel={t('characterLibraryPage.folders')}
      sidebar={<CharacterFolderSidebar folders={folders} selectedId={query ? null : folderId} loading={foldersQuery.isPending} error={foldersQuery.error} onSelect={openFolder} onCreate={() => setNameDialog({ name: '', parentId: creationFolderId })} getMenu={folderMenu} dropTarget={dropTarget} rootDropId="root" {...folderDragProps} />}
      toolbar={<PageToolbar start={<>{query ? <Heading level={3} as="h2" className="truncate">{t({ ko: '‘{query}’ 검색 결과', en: 'Results for ‘{query}’' }, { query })}</Heading> : <PathBreadcrumbs ariaLabel={t({ ko: '폴더 경로', en: 'Folder path' })} dropTarget={dropTarget} items={[{ key: 'root', label: t({ ko: '최상위', en: 'Top level' }), onClick: () => openFolder(null), dropId: 'root' }, ...path.map((folder) => ({ key: String(folder.id), label: folder.name, onClick: () => openFolder(folder.id), dropId: String(folder.id) }))]} />}</>}
        actions={<>
            <IconButton size="icon-sm" variant="ghost" label={t({ ko: '새 폴더', en: 'New folder' })} onClick={() => setNameDialog({ name: '', parentId: creationFolderId })}><FolderPlus /></IconButton>
            {currentFolder && !query ? <ActionMenuButton entries={folderMenu(currentFolder)} label={t({ ko: '폴더 작업', en: 'Folder actions' })} /> : null}
            <input ref={importRef} type="file" accept=".png,.json,image/png,application/json" className="hidden" aria-label={t({ ko: '캐릭터 카드 파일', en: 'Character card file' })} onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) importMutation.mutate(file)
            }} />
            <IconButton size="icon-sm" variant="ghost" disabled={importMutation.isPending} onClick={() => importRef.current?.click()} label={t({ ko: '캐릭터 카드 가져오기', en: 'Import character card' })}><FileUp /></IconButton>
            <Button size="sm" onClick={() => openEditor(null)}><Plus />{t({ ko: '새 프로필', en: 'New profile' })}</Button>
          </>}>
        <ToolbarSearchField value={searchText} onChange={setSearchText} placeholder={t({ ko: '프로필 이름 검색', en: 'Search profiles by name' })} />
      </PageToolbar>}
    >
      <LibraryFolderContent folderMissing={folderMissing} subfolders={subfolders} query={query} rootLabel={t({ ko: '최상위', en: 'Top level' })} onOpen={openFolder} getMenu={folderMenu} dropTarget={dropTarget} {...folderDragProps}>
        <RowGroup heading={t({ ko: '프로필', en: 'Profiles' })} count={profilesQuery.data?.total}>
          <CharacterSettingGrid items={profilesQuery.data?.items} pending={profilesQuery.isPending} error={profilesQuery.isError ? profilesQuery.error : null} onRetry={() => void profilesQuery.refetch()} retrying={profilesQuery.isFetching}
            footer={<ListPager className="pt-3" hasPrevious={page > 0} hasNext={Boolean(profilesQuery.data?.hasMore)} onPrevious={() => update({ page: page > 1 ? String(page - 1) : null })} onNext={() => update({ page: String(page + 1) })} />}
            errorTitle={t({ ko: '프로필을 불러오지 못했어', en: 'Could not load profiles' })}
            empty={<EmptyState icon={UserRound} title={query ? t({ ko: '맞는 프로필이 없어', en: 'No matching profiles' }) : t({ ko: '여기엔 프로필이 없어', en: 'No profiles here' })} />}
            renderSetting={(profile) => <div key={profile.id} className="min-w-0"
            onDragOver={(event) => { if (!query && !reorderMutation.isPending && !moveMutation.isPending && profileDrag.isDrag(event)) { event.preventDefault(); setOverId(profile.id) } }}
            onDragLeave={() => setOverId((current) => (current === profile.id ? null : current))}
            onDrop={(event) => { drop(event, profile.id); setDragId(null); setOverId(null) }}
          >
              <CharacterCard name={profile.name} onOpen={() => openEditor(profile)} selected={overId === profile.id && dragId !== profile.id} dimmed={!profile.isEnabled} menu={profileMenu(profile)}
                draggable={!reorderMutation.isPending && !moveMutation.isPending}
                onPointerDown={profileDrag.trackPointer}
                onDragStart={(event) => { if (profileDrag.start(event, [String(profile.id)])) setDragId(profile.id) }}
                onDragEnd={() => { profileDrag.end(); setDragId(null); setOverId(null) }}
                mediaSrc={profile.libraryReferenceHash ? characterThumbnailUrl(profile.libraryReferenceHash) : profile.avatarThumbnailUrl ?? (profile.hasAvatar ? chatProfileAssetUrl(profile.id, 'avatar', profile.assetVersion) : profile.avatar)}
                crop={profile.libraryReferenceHash ? null : profile.avatarCrop}
                leading={<ChatHealthDot down={healthOf(profile.id)}><ChatProfileAvatar name={profile.name} avatar={profile.avatar} profile={profile} engine={profile.engine} size="md" className="ring-2 ring-white/85" /></ChatHealthDot>}
                subtitle={healthOf(profile.id) ? <span className="text-destructive-soft-foreground">{t({ ko: '연결 끊김', en: 'Connection down' })}</span>
                  : profile.removedModelRoles?.length ? <span className="text-warning-soft-foreground">{removedModelNotices(profile.removedModelRoles, t).join(' ')}</span>
                  : [profileModelChip(profile, slots), profile.mcpEnabled ? profileToolChip(profile, t) : null].filter(Boolean).join(' · ')}
                topStart={!profile.isEnabled ? <Badge variant="overlay" size="sm"><Power />{t({ ko: '꺼짐', en: 'Disabled' })}</Badge>
                  : profile.characterLink?.synced ? <Badge variant="overlay" size="sm"><Link2 />{t({ ko: '동기화', en: 'Synced' })}</Badge> : undefined}
                details={<span className="truncate text-xs text-white/75">{profileModelLine(profile, slots, t)}{profile.mcpEnabled ? ` · ${profile.mcpScopes.map((scope) => getChatScopeCopy(scope, t).label).join(' · ')}` : ''}</span>}
                actions={<>
                  <IconButton variant="overlay" size="icon-sm" label={t({ ko: '열기', en: 'Open' })} onClick={() => openEditor(profile)}><SquarePen /></IconButton>
                  <IconButton variant="overlay" size="icon-sm" label={t({ ko: '복제', en: 'Duplicate' })} onClick={() => void copy(profile).catch(onError)}><Copy /></IconButton>
                </>}
              />
          </div>}
          />
        </RowGroup>
      </LibraryFolderContent>
      <ChatProfileLibraryDialogs library={library} />
      {params.has('profile') ? <ChatProfileRouteModal /> : null}
    </PageWithSidebar>
  )
}

/** The folder-name, move-to-folder and card-import report dialogs that both profile lists open. */
export function ChatProfileLibraryDialogs({ library }: { library: ReturnType<typeof useChatProfileLibrary> }) {
  const { t, folders, nameDialog, setNameDialog, nameMutation, moving, setMoving, moveMutation, imported, setImported, openEditor } = library
  return <>
    {nameDialog ? <NameDialog open title={nameDialog.folder ? t({ ko: '폴더 이름 바꾸기', en: 'Rename folder' }) : t({ ko: '새 폴더', en: 'New folder' })} value={nameDialog.name} onChange={(name) => setNameDialog({ ...nameDialog, name })} onSubmit={() => nameMutation.mutate(nameDialog)} onClose={() => setNameDialog(null)} busy={nameMutation.isPending} /> : null}
    {moving ? <CharacterFolderPickerModal title={t({ ko: '폴더로 옮기기', en: 'Move to folder' })} folders={folders} value={moving.kind === 'folder' ? moving.folder.parentId : moving.profile.folderId ?? null} excludeIds={moving.kind === 'folder' ? folderSubtreeIds(folders, moving.folder.id) : undefined} busy={moveMutation.isPending} onPick={(to) => moveMutation.mutate({ target: moving, to })} onClose={() => setMoving(null)} /> : null}

    <ChatCardImportReportModal
      report={imported?.report ?? null}
      onClose={() => {
        if (imported) openEditor(null, { draft: imported.draft })
        setImported(null)
      }}
    />
  </>
}

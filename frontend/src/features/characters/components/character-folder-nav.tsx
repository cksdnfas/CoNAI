import { useState, type DragEvent, type PointerEvent } from 'react'
import { FolderOpen, Plus } from 'lucide-react'
import { HierarchyNav } from '@/components/common/hierarchy-nav'
import { HierarchyPicker } from '@/components/common/hierarchy-picker'
import { SearchField } from '@/components/common/search-field'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { Modal, ModalBody } from '@/components/ui/modal'
import { usePageSidebar } from '@/components/ui/sidebar'
import { Skeleton } from '@/components/ui/skeleton'
import { useI18n } from '@/i18n'
import type { DropTarget } from '@/lib/use-drop-target'
import { sortFoldersByName, type LibraryFolder } from '../character-library-shared'

const getFolderId = (folder: LibraryFolder) => folder.id
const getFolderParentId = (folder: LibraryFolder) => folder.parentId

/** Folders whose name matches plus every ancestor of a match (so the path stays visible), and those ancestors to expand. */
function filterFolders<T extends LibraryFolder>(folders: T[], text: string) {
  const query = text.trim().toLocaleLowerCase()
  if (!query) return { visible: folders, expanded: [] as number[] }
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  const kept = new Set<number>()
  const expanded = new Set<number>()
  for (const folder of folders) {
    if (!folder.name.toLocaleLowerCase().includes(query)) continue
    kept.add(folder.id)
    let parentId = folder.parentId
    while (parentId !== null && !expanded.has(parentId)) {
      expanded.add(parentId)
      kept.add(parentId)
      parentId = byId.get(parentId)?.parentId ?? null
    }
  }
  return { visible: folders.filter((folder) => kept.has(folder.id)), expanded: [...expanded] }
}

/**
 * The page sidebar: the top level, a name filter and the folder tree (right-click / long-press for a folder's actions).
 * In the page's narrow-screen drawer a pick closes the drawer (`inDialog`: never, the tree sits in a picker).
 */
export function CharacterFolderSidebar<T extends LibraryFolder>({ folders, selectedId, loading, error, onSelect, onCreate, getMenu, inDialog = false, dropTarget, rootDropId = 'root', canDragFolder = false, onFolderPointerDown, onFolderDragStart, onFolderDragEnd }: {
  folders: T[]
  /** null: the top level. */
  selectedId: number | null
  loading: boolean
  error: unknown
  onSelect: (folderId: number | null) => void
  onCreate?: () => void
  getMenu?: (folder: T) => ActionMenuEntry[]
  inDialog?: boolean
  /** Folders (and the top level, as `rootDropId`) take drops; without it nothing in the tree drags or drops. */
  dropTarget?: DropTarget
  rootDropId?: string
  canDragFolder?: boolean | ((folder: T) => boolean)
  onFolderPointerDown?: (folder: T, event: PointerEvent<HTMLElement>) => void
  onFolderDragStart?: (folder: T, event: DragEvent<HTMLElement>) => void
  onFolderDragEnd?: (folder: T, event: DragEvent<HTMLElement>) => void
}) {
  const { t } = useI18n()
  const surroundingSidebar = usePageSidebar()
  const pageSidebar = inDialog ? null : surroundingSidebar
  const [filterText, setFilterText] = useState('')
  const { visible, expanded } = filterFolders(folders, filterText)
  const pick = (folderId: number | null) => {
    if (pageSidebar && !pageSidebar.isDesktop) pageSidebar.setMobileOpen(false)
    onSelect(folderId)
  }
  const getLabel = (folder: T) => (
    <div className="flex min-w-0 items-center justify-between gap-2">
      <span className="truncate">{folder.name}</span>
      {(folder.settingCount ?? folder.profileCount) ? <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{folder.settingCount ?? folder.profileCount}</span> : null}
    </div>
  )
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-1.5">
        <SearchField value={filterText} onChange={setFilterText} placeholder={t({ ko: '폴더 검색', en: 'Search folders' })} />
        {onCreate ? <IconButton label={t({ ko: '새 폴더', en: 'New folder' })} size="icon-sm" variant="ghost" onClick={() => { if (pageSidebar && !pageSidebar.isDesktop) pageSidebar.setMobileOpen(false); onCreate() }}><Plus /></IconButton> : null}
      </div>
      {loading ? <div className="space-y-2">{Array.from({ length: 5 }).map((_, index) => <Skeleton key={index} radius="sm" className="h-9 w-full" />)}</div> : null}
      {error ? <ErrorState size="compact" title={t({ ko: '폴더를 불러오지 못했어', en: 'Could not load folders' })} error={error instanceof Error ? error.message : undefined} /> : null}
      {!loading && !error ? (
        <div className="space-y-1" {...dropTarget?.containerProps}>
          {!filterText.trim() ? (
            <Button type="button" variant="nav" size="sm" {...dropTarget?.getTargetAttributes(rootDropId)} onClick={() => pick(null)} data-active={selectedId === null ? 'true' : undefined} aria-current={selectedId === null ? 'true' : undefined}>
              <FolderOpen />
              {t({ ko: '최상위', en: 'Top level' })}
            </Button>
          ) : null}
          {visible.length ? (
            <HierarchyNav
              items={visible}
              expandable
              defaultExpandedIds={expanded}
              selectedId={selectedId}
              onSelect={(folder) => pick(folder.id)}
              getId={getFolderId}
              getParentId={getFolderParentId}
              getLabel={getLabel}
              sortItems={sortFoldersByName}
              getItemMenu={getMenu}
              expandOnDragHover={Boolean(dropTarget)}
              getItemDataAttributes={dropTarget ? (folder) => dropTarget.getTargetAttributes(String(folder.id)) : undefined}
              isItemDraggable={dropTarget && canDragFolder ? (folder) => (typeof canDragFolder === 'function' ? canDragFolder(folder) : true) : undefined}
              onItemPointerDown={onFolderPointerDown && ((folder, _state, event) => onFolderPointerDown(folder, event))}
              onItemDragStart={onFolderDragStart && ((folder, _state, event) => onFolderDragStart(folder, event))}
              onItemDragEnd={onFolderDragEnd && ((folder, _state, event) => onFolderDragEnd(folder, event))}
            />
          ) : filterText.trim() ? <EmptyState size="compact" title={t({ ko: '맞는 폴더가 없어', en: 'No matching folders' })} /> : null}
        </div>
      ) : null}
    </div>
  )
}

/** Pick a folder (or the top level) for a move or a setting's place; `excludeIds` are not offered (a folder's own subtree). */
export function CharacterFolderPickerModal({ title, folders, value, excludeIds, submitLabel, busy = false, onPick, onClose }: {
  title: string
  folders: LibraryFolder[]
  value: number | null
  excludeIds?: ReadonlySet<number>
  submitLabel?: string
  busy?: boolean
  onPick: (folderId: number | null) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [picked, setPicked] = useState(value)
  const items = excludeIds ? folders.filter((folder) => !excludeIds.has(folder.id)) : folders
  return (
    <Modal open size="md" title={title} onClose={() => { if (!busy) onClose() }}>
      <ModalBody>
        <HierarchyPicker
          items={items}
          selectedId={picked}
          onSelectRoot={() => setPicked(null)}
          onSelect={(folder) => setPicked(folder.id)}
          getId={getFolderId}
          getParentId={getFolderParentId}
          getLabel={(folder) => <span className="truncate">{folder.name}</span>}
          sortItems={sortFoldersByName}
          rootLabel={t({ ko: '최상위', en: 'Top level' })}
        />
      </ModalBody>
      <EditorFooter onSave={() => onPick(picked)} canSave={picked !== value} saving={busy} saveLabel={submitLabel ?? t({ ko: '여기로 옮기기', en: 'Move here' })} />
    </Modal>
  )
}

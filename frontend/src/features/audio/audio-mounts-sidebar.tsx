import { Fragment, useMemo, useState } from 'react'
import { FolderOpen, Music, Plus, Unlink } from 'lucide-react'
import type { StoredAudioMount, StoredFileEntry } from '@conai/shared'
import { HierarchyNav } from '@/components/common/hierarchy-nav'
import { HierarchyPicker } from '@/components/common/hierarchy-picker'
import { SearchField } from '@/components/common/search-field'
import { ActionContextMenu } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { LoadingState } from '@/components/ui/loading-state'
import { Modal, ModalBody } from '@/components/ui/modal'
import { SidebarGroupLabel, SidebarItem, usePageSidebar } from '@/components/ui/sidebar'
import { useStoreFolders } from '@/features/files/store-folders'
import { useI18n } from '@/i18n'
import type { DropTarget } from '@/lib/use-drop-target'

const getFolderId = (folder: StoredFileEntry) => folder.id
const getFolderParentId = (folder: StoredFileEntry) => folder.parentId
const getFolderLabel = (folder: StoredFileEntry) => <span className="truncate">{folder.name}</span>
const getFolderName = (folder: StoredFileEntry) => folder.name

/** The folders below `rootId` (not itself), so its children are the tree's top rows. */
function descendantFolders(entries: StoredFileEntry[], rootId: string) {
  const children = new Map<string | null, StoredFileEntry[]>()
  for (const folder of entries) {
    const siblings = children.get(folder.parentId) ?? []
    siblings.push(folder)
    children.set(folder.parentId, siblings)
  }
  const result: StoredFileEntry[] = []
  const walk = (parentId: string, depth: number) => {
    if (depth >= 64) return
    for (const folder of children.get(parentId) ?? []) {
      result.push(folder)
      walk(folder.id, depth + 1)
    }
  }
  walk(rootId, 0)
  return result
}

/** Mounted only while choosing, so closing always discards the previous selection. */
export function AudioMountDialog({ onClose, onConnect, saving, connected, onOpenStore }: {
  onClose: () => void
  onConnect: (folderId: string) => void
  saving: boolean
  connected: Set<string>
  onOpenStore?: () => void
}) {
  const { t } = useI18n()
  const { entries, folders, query } = useStoreFolders()
  const [folderId, setFolderId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const term = search.trim().toLowerCase()
  const results = term ? folders.filter(({ path }) => path.toLowerCase().includes(term)).slice(0, 100) : []
  const alreadyConnected = folderId !== null && connected.has(folderId)
  return (
    <Modal open title={t({ ko: '파일함 폴더 연결', en: 'Connect a Files folder' })} onClose={() => { if (!saving) onClose() }} size="md">
      <ModalBody>
        {query.isPending ? <LoadingState /> : query.isError ? (
          <ErrorState error={query.error} onRetry={() => void query.refetch()} isRetrying={query.isFetching} />
        ) : !entries.length ? (
          <EmptyState icon={FolderOpen} title={t({ ko: '파일함에 연결할 폴더가 없어', en: 'No folders in Files' })} action={onOpenStore ? <Button onClick={() => onOpenStore()}>{t({ ko: '파일함 열기', en: 'Open Files' })}</Button> : undefined} />
        ) : (
          <div role="group" className="space-y-3" aria-label={t({ ko: '연결할 폴더', en: 'Folder to connect' })}>
            <SearchField value={search} onChange={(value) => { setSearch(value); setFolderId(null) }} placeholder={t({ ko: '폴더 경로 검색', en: 'Search folder paths' })} />
            {term ? (
              <div className="max-h-72 overflow-y-auto">
                {results.length ? results.map(({ folder, path }) => (
                  <SidebarItem key={folder.id} label={path} title={path} active={folderId === folder.id} onClick={() => setFolderId(folder.id)} />
                )) : <EmptyState size="compact" title={t({ ko: '찾은 폴더가 없어', en: 'No folders found' })} />}
              </div>
            ) : (
              <HierarchyPicker
                items={entries}
                selectedId={folderId}
                onSelect={(folder) => setFolderId(folder.id)}
                getId={getFolderId}
                getParentId={getFolderParentId}
                getLabel={getFolderLabel}
                showRootOption={false}
              />
            )}
          </div>
        )}
      </ModalBody>
      <EditorFooter
        canSave={Boolean(folderId && !alreadyConnected && entries.some((folder) => folder.id === folderId))}
        saving={saving}
        saveLabel={alreadyConnected ? t({ ko: '이미 연결됨', en: 'Already connected' }) : t({ ko: '연결', en: 'Connect' })}
        onSave={() => { if (folderId && !alreadyConnected) onConnect(folderId) }}
      />
    </Modal>
  )
}

export function AudioMountSidebarGroup({ mounts, entries, activeId, activeFolderId, dropTarget, onOpen, onOpenStore, onAdd, onDisconnect, busy }: {
  mounts: StoredAudioMount[]
  entries: StoredFileEntry[]
  activeId: string | undefined
  activeFolderId: string
  dropTarget: DropTarget
  onOpen: (folderId: string) => void
  onOpenStore?: (folderId: string) => void
  onAdd?: () => void
  onDisconnect?: (folderId: string) => void
  busy: boolean
}) {
  const { t } = useI18n()
  const sidebar = usePageSidebar()
  const activeFolders = useMemo(() => (activeId ? descendantFolders(entries, activeId) : []), [entries, activeId])
  return (
    <>
      <SidebarGroupLabel actions={onAdd ? <Button size="compact" variant="ghost" disabled={busy} aria-label={t({ ko: '파일함 폴더 연결', en: 'Connect a Files folder' })} onClick={() => { sidebar?.setMobileOpen(false); onAdd() }}><Plus />{t({ ko: '연결', en: 'Connect' })}</Button> : undefined}>
        {t({ ko: '연결한 폴더', en: 'Connected folders' })}
      </SidebarGroupLabel>
      {mounts.map((mount) => (
        <Fragment key={mount.folderId}>
          <ActionContextMenu
            entries={[
              onOpenStore ? { key: 'open-store', label: t({ ko: '파일함에서 열기', en: 'Open in Files' }), icon: FolderOpen, onSelect: () => onOpenStore(mount.folderId) } : null,
              onDisconnect ? { key: 'unmount', label: t({ ko: '폴더 연결 해제', en: 'Disconnect folder' }), icon: Unlink, disabled: busy, onSelect: () => onDisconnect(mount.folderId) } : null,
            ]}
          >
            <SidebarItem
              icon={Music}
              label={mount.name}
              title={mount.path}
              count={mount.audioCount.toLocaleString()}
              active={activeFolderId === mount.folderId}
              onClick={() => onOpen(mount.folderId)}
              {...dropTarget.getTargetAttributes(mount.folderId)}
            />
          </ActionContextMenu>
          {activeId === mount.folderId && activeFolders.length > 0 ? (
            <HierarchyNav
              variant="sidebar"
              baseDepth={1}
              items={activeFolders}
              selectedId={activeFolderId && activeFolderId !== activeId ? activeFolderId : undefined}
              onSelect={(folder) => onOpen(folder.id)}
              getId={getFolderId}
              getParentId={getFolderParentId}
              getLabel={getFolderName}
              expandOnDragHover
              getItemDataAttributes={(folder) => dropTarget.getTargetAttributes(folder.id)}
            />
          ) : null}
        </Fragment>
      ))}
    </>
  )
}

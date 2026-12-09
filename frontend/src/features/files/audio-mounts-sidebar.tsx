import { Fragment, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderOpen, Music, Plus, Unlink } from 'lucide-react'
import { CONTENT_PERMISSIONS, type StoredAudioMount, type StoredFileEntry } from '@conai/shared'
import { HierarchyNav } from '@/components/common/hierarchy-nav'
import { HierarchyPicker } from '@/components/common/hierarchy-picker'
import { ActionContextMenu } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { EditorFooter } from '@/components/ui/editor-footer'
import { Modal, ModalBody } from '@/components/ui/modal'
import { SidebarGroupLabel, SidebarItem } from '@/components/ui/sidebar'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { FILES_QUERY_KEY, addAudioMount, listAudioMounts, removeAudioMount } from '@/lib/api-files'
import { getErrorMessage } from '@/lib/error-message'
import type { DropTarget } from '@/lib/use-drop-target'
import { useStoreFolders } from './store-folders'

const NO_MOUNTS: StoredAudioMount[] = []

/** The shared folders pinned as audio libraries (instance-wide), and whether this account may pin or unpin. */
export function useAudioMounts(enabled = true) {
  const auth = useAuthStatusQuery()
  const accountKey = auth.data?.accountId ?? (auth.data?.hasCredentials ? 'anonymous' : 'bootstrap')
  const canRead = auth.data?.permissionKeys?.includes(CONTENT_PERMISSIONS.read) === true
  const query = useQuery({ queryKey: [...FILES_QUERY_KEY, accountKey, 'audio', 'mounts'], queryFn: ({ signal }) => listAudioMounts(signal), enabled: enabled && canRead })
  return { mounts: query.data ?? NO_MOUNTS, query, canEdit: auth.data?.permissionKeys?.includes(CONTENT_PERMISSIONS.edit) === true }
}

/** Pin or unpin a folder; the files stay either way. */
export function useAudioMountChange() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  return useMutation({
    mutationFn: ({ folderId, mount }: { folderId: string; mount: boolean }) => (mount ? addAudioMount(folderId) : removeAudioMount(folderId)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY }),
    onError: (error) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '오디오 폴더를 바꾸지 못했어.', en: 'Could not change the audio folder.' })) }),
  })
}

const getFolderId = (folder: StoredFileEntry) => folder.id
const getFolderParentId = (folder: StoredFileEntry) => folder.parentId
const getFolderLabel = (folder: StoredFileEntry) => <span className="truncate">{folder.name}</span>
const getFolderName = (folder: StoredFileEntry) => folder.name

/** The folders below `rootId` (not itself), so its children are the tree's top rows. */
function descendantFolders(entries: StoredFileEntry[], rootId: string) {
  const children = new Map<string | null, StoredFileEntry[]>()
  for (const folder of entries) children.set(folder.parentId, [...(children.get(folder.parentId) ?? []), folder])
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

/** Choose a file store folder to pin as an audio library; `onMounted` gets it once the server pinned it. */
export function AudioMountDialog({ open, onClose, onMounted }: { open: boolean; onClose: () => void; onMounted: (folderId: string) => void }) {
  const { t } = useI18n()
  const { entries } = useStoreFolders(open)
  const [folderId, setFolderId] = useState<string | null>(null)
  const change = useAudioMountChange()
  const close = () => { if (!change.isPending) { setFolderId(null); onClose() } }
  return (
    <Modal open={open} title={t({ ko: '오디오 폴더 마운트', en: 'Mount audio folder' })} onClose={close} size="md">
      <ModalBody>
        <div role="group" aria-label={t({ ko: '마운트할 폴더', en: 'Folder to mount' })}>
          <HierarchyPicker
            items={entries}
            selectedId={folderId}
            onSelect={(folder) => setFolderId(folder.id)}
            getId={getFolderId}
            getParentId={getFolderParentId}
            getLabel={getFolderLabel}
            showRootOption={false}
          />
        </div>
      </ModalBody>
      <EditorFooter
        canSave={folderId !== null}
        saving={change.isPending}
        saveLabel={t({ ko: '마운트', en: 'Mount' })}
        onSave={() => {
          if (!folderId) return
          change.mutate({ folderId, mount: true }, { onSuccess: () => { setFolderId(null); onMounted(folderId) } })
        }}
      />
    </Modal>
  )
}

/**
 * The files page's "오디오" sidebar group: pinned folders with their audio count. A row opens the audio view; its menu
 * opens the folder as plain files or unpins it. `activeId` is the pinned folder the audio view is in (undefined: none);
 * its folders show as a tree below it.
 */
export function AudioMountSidebarGroup({ activeId, activeFolderId, dropTarget, onOpen, onOpenStore }: {
  activeId: string | undefined
  /** The folder the audio view shows: the mount itself or one below it. */
  activeFolderId?: string
  /** The browser's drop hook (its container sits around this group): mounts and the open mount's folders take drops. */
  dropTarget?: DropTarget
  onOpen: (folderId: string) => void
  onOpenStore: (folderId: string) => void
}) {
  const { t } = useI18n()
  const { mounts, canEdit } = useAudioMounts()
  const change = useAudioMountChange()
  const [adding, setAdding] = useState(false)
  const { entries } = useStoreFolders(activeId !== undefined)
  const activeFolders = useMemo(() => (activeId ? descendantFolders(entries, activeId) : []), [entries, activeId])
  return (
    <>
      <SidebarGroupLabel actions={canEdit ? <Button size="compact" variant="ghost" aria-label={t({ ko: '폴더 마운트', en: 'Mount folder' })} onClick={() => setAdding(true)}><Plus />{t({ ko: '추가', en: 'Add' })}</Button> : undefined}>
        {t({ ko: '오디오', en: 'Audio' })}
      </SidebarGroupLabel>
      {mounts.map((mount) => (
        <Fragment key={mount.folderId}>
          <ActionContextMenu
            entries={[
              { key: 'open-store', label: t({ ko: '파일 보기로 열기', en: 'Open as files' }), icon: FolderOpen, onSelect: () => onOpenStore(mount.folderId) },
              canEdit && { key: 'unmount', label: t({ ko: '마운트 해제', en: 'Unmount' }), icon: Unlink, disabled: change.isPending, onSelect: () => change.mutate({ folderId: mount.folderId, mount: false }) },
            ]}
          >
            <SidebarItem
              icon={Music}
              label={mount.name}
              title={mount.path}
              count={mount.audioCount.toLocaleString()}
              active={activeId === mount.folderId && (!activeFolderId || activeFolderId === mount.folderId)}
              onClick={() => onOpen(mount.folderId)}
              {...dropTarget?.getTargetAttributes(mount.folderId)}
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
              expandOnDragHover={dropTarget !== undefined}
              getItemDataAttributes={(folder) => dropTarget?.getTargetAttributes(folder.id) ?? {}}
            />
          ) : null}
        </Fragment>
      ))}
      <AudioMountDialog open={adding} onClose={() => setAdding(false)} onMounted={(folderId) => { setAdding(false); onOpen(folderId) }} />
    </>
  )
}

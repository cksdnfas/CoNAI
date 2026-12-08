import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderOpen, Music, Plus, Unlink } from 'lucide-react'
import { CONTENT_PERMISSIONS, type StoredAudioMount, type StoredFileEntry } from '@conai/shared'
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
 * opens the folder as plain files or unpins it. `activeId` is the pinned folder the audio view is in (undefined: none).
 */
export function AudioMountSidebarGroup({ activeId, onOpen, onOpenStore }: {
  activeId: string | undefined
  onOpen: (folderId: string) => void
  onOpenStore: (folderId: string) => void
}) {
  const { t } = useI18n()
  const { mounts, canEdit } = useAudioMounts()
  const change = useAudioMountChange()
  const [adding, setAdding] = useState(false)
  return (
    <>
      <SidebarGroupLabel actions={canEdit ? <Button size="compact" variant="ghost" aria-label={t({ ko: '폴더 마운트', en: 'Mount folder' })} onClick={() => setAdding(true)}><Plus />{t({ ko: '추가', en: 'Add' })}</Button> : undefined}>
        {t({ ko: '오디오', en: 'Audio' })}
      </SidebarGroupLabel>
      {mounts.map((mount) => (
        <ActionContextMenu
          key={mount.folderId}
          entries={[
            { key: 'open-store', label: t({ ko: '파일 보기로 열기', en: 'Open as files' }), icon: FolderOpen, onSelect: () => onOpenStore(mount.folderId) },
            canEdit && { key: 'unmount', label: t({ ko: '마운트 해제', en: 'Unmount' }), icon: Unlink, disabled: change.isPending, onSelect: () => change.mutate({ folderId: mount.folderId, mount: false }) },
          ]}
        >
          <SidebarItem icon={Music} label={mount.name} title={mount.path} count={mount.audioCount.toLocaleString()} active={activeId === mount.folderId} onClick={() => onOpen(mount.folderId)} />
        </ActionContextMenu>
      ))}
      <AudioMountDialog open={adding} onClose={() => setAdding(false)} onMounted={(folderId) => { setAdding(false); onOpen(folderId) }} />
    </>
  )
}

import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ImageSaveSettings, LibraryToFileResult, StoredFileEntry } from '@conai/shared'
import { MoveDialog } from '@/components/common/entry-dialogs'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useStoreFolders } from '@/features/files/store-folders'
import { GroupAssignModal } from '@/features/groups/components/group-assign-modal'
import { formatGroupBulkMoveNotice } from '@/features/groups/group-bulk-result-messages'
import { ImageEditDialog, editedImageFileName } from '@/features/images/components/detail/image-edit-dialog'
import { refreshLibraryLists } from '@/features/images/library-list-refresh'
import { useI18n } from '@/i18n'
import { storeAudioCandidate } from '@/lib/api-audio'
import { FILES_QUERY_KEY, saveLibraryImageToFiles, storeChatAttachment, storedFileViewUrl, uploadStoredFiles } from '@/lib/api-files'
import { moveImagesBetweenGroups } from '@/lib/api-groups'
import { getErrorMessage } from '@/lib/error-message'
import { buildImageSaveOutput, buildImageSaveOutputFileName } from '@/lib/image-save-output'
import type { GroupWithHierarchy } from '@/types/group'
import type { FileSaveSource } from './item-transfer-context'

export type ItemTransferDialog =
  | { kind: 'group'; compositeHash: string; groupId: number; groups: GroupWithHierarchy[] }
  | { kind: 'files'; source: FileSaveSource; onLeave?: () => void }
  | { kind: 'files-bulk'; save: (parentId: string | null) => void }
  | { kind: 'edit'; file: StoredFileEntry; onLeave?: () => void }

interface DialogProps<Kind extends ItemTransferDialog['kind']> {
  dialog: Extract<ItemTransferDialog, { kind: Kind }>
  onClose: () => void
}

interface FileDialogProps<Kind extends ItemTransferDialog['kind']> extends DialogProps<Kind> {
  /** Say what was saved, with the way to it. */
  onSaved: (file: StoredFileEntry, message: string) => void
}

const LAST_FOLDER_KEY = 'conai:files:last-save-folder:v1'
const SAVE_TO_FILES_KEY = ['save-to-files']

/** The folder library items were last saved to (this browser only); '' is the top level. */
function readLastFolder() {
  try {
    return window.localStorage.getItem(LAST_FOLDER_KEY) ?? ''
  } catch {
    return ''
  }
}

function rememberLastFolder(folderId: string) {
  try {
    window.localStorage.setItem(LAST_FOLDER_KEY, folderId)
  } catch {
    // Storage off (private mode): the dialog starts at the top level.
  }
}

/** Move a new library copy out of the group it was filed under. */
function ChangeGroupDialog({ dialog: { compositeHash, groupId, groups }, onClose }: DialogProps<'group'>) {
  const { t, formatNumber } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const move = useMutation({
    mutationFn: (target: number) => moveImagesBetweenGroups(groupId, target, [compositeHash]),
    onSuccess: (result, target) => {
      onClose()
      showSnackbar(formatGroupBulkMoveNotice(result, t, formatNumber))
      void refreshLibraryLists(queryClient, [groupId, target], { keepOpen: true })
      void queryClient.invalidateQueries({ queryKey: ['image-detail', compositeHash] })
    },
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '이미지를 옮기지 못했어.', en: 'Failed to move images.' })), tone: 'error' }),
  })
  return (
    <GroupAssignModal
      open
      title={t({ ko: '그룹 바꾸기', en: 'Change group' })}
      submitLabel={t({ ko: '옮기기', en: 'Move' })}
      groups={groups}
      selectedCount={1}
      isSubmitting={move.isPending}
      onClose={onClose}
      onSubmit={async (target) => {
        if (target === groupId) onClose()
        else await move.mutateAsync(target)
      }}
    />
  )
}

async function saveToFolder(source: FileSaveSource, parentId: string | null): Promise<LibraryToFileResult> {
  if ('compositeHash' in source) return saveLibraryImageToFiles(source.compositeHash, parentId)
  return { status: 'saved', file: await ('chatAttachmentId' in source ? storeChatAttachment(source.chatAttachmentId, parentId) : storeAudioCandidate(source.audioCandidateId, parentId)) }
}

/** Asks for the folder, starting at the last one used; '' is the top level. */
function SaveFolderDialog({ onSave, onClose, busy }: { onSave: (folderId: string) => void; onClose: () => void; busy?: boolean }) {
  const { t } = useI18n()
  const { entries, byId, query } = useStoreFolders()
  const [chosen, setChosen] = useState(readLastFolder)
  // The last folder may be gone by now.
  const folderId = query.isSuccess && !byId.has(chosen) ? '' : chosen
  return (
    <MoveDialog
      open
      title={t({ ko: '파일함에 저장', en: 'Save to files' })}
      saveLabel={t({ ko: '저장', en: 'Save' })}
      value={folderId}
      onChange={setChosen}
      folders={entries.map((folder) => ({ value: folder.id, label: folder.name, parent: folder.parentId ?? '' }))}
      rootLabel={t({ ko: '공용 파일', en: 'Shared files' })}
      onSubmit={() => onSave(folderId)}
      onClose={onClose}
      busy={busy}
    />
  )
}

function SaveToFilesDialog({ dialog: { source }, onClose, onSaved }: FileDialogProps<'files'>) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const save = useMutation({
    mutationKey: SAVE_TO_FILES_KEY,
    mutationFn: (folderId: string) => saveToFolder(source, folderId || null),
    onSuccess: ({ status, file }, folderId) => {
      rememberLastFolder(folderId)
      onClose()
      onSaved(file, status === 'saved'
        ? t({ ko: '파일함에 저장했어: {name}', en: 'Saved to files: {name}' }, { name: file.name })
        : t({ ko: '이미 이 폴더에 있어: {name}', en: 'Already in this folder: {name}' }, { name: file.name }))
      void queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })
    },
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '파일함에 저장하지 못했어.', en: 'Could not save to files.' })), tone: 'error' }),
  })
  // The button turns off only with the next render: a second press before that would save a second copy.
  const saveOnce = (folderId: string) => {
    if (!queryClient.isMutating({ mutationKey: SAVE_TO_FILES_KEY })) save.mutate(folderId)
  }
  return <SaveFolderDialog onSave={saveOnce} onClose={onClose} busy={save.isPending} />
}

function BulkSaveToFilesDialog({ dialog, onClose }: DialogProps<'files-bulk'>) {
  const start = (folderId: string) => {
    rememberLastFolder(folderId)
    onClose()
    dialog.save(folderId || null)
  }
  return <SaveFolderDialog onSave={start} onClose={onClose} />
}

function StoredImageEditDialog({ dialog: { file }, onClose, onSaved }: FileDialogProps<'edit'>) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  // The file store keeps bytes as they come, so the format the settings ask for is made here.
  const save = async (blob: Blob, options: ImageSaveSettings) => {
    const name = editedImageFileName(file.name)
    const output = options.applyToCanvasSave ? await buildImageSaveOutput({ source: blob, sourceMimeType: 'image/png' }, options) : null
    const edited = output
      ? new File([output.blob], buildImageSaveOutputFileName(name, output.format), { type: output.mimeType })
      : new File([blob], name, { type: 'image/png' })
    const [saved] = await uploadStoredFiles(file.parentId, [edited], { onConflict: 'rename' })
    onSaved(saved, t({ ko: '편집본을 저장했어: {name}', en: 'Saved the edit: {name}' }, { name: saved.name }))
    void queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })
  }
  return <ImageEditDialog sourceUrl={storedFileViewUrl(file.id)} sourceFileName={file.name} onClose={onClose} save={save} />
}

/** The open dialog of the transfer provider; mounted only while one is open. */
export function ItemTransferDialogs({ dialog, onClose, onSaved }: { dialog: ItemTransferDialog; onClose: () => void; onSaved: (file: StoredFileEntry, message: string, onLeave?: () => void) => void }) {
  if (dialog.kind === 'group') return <ChangeGroupDialog dialog={dialog} onClose={onClose} />
  if (dialog.kind === 'files-bulk') return <BulkSaveToFilesDialog dialog={dialog} onClose={onClose} />
  const saved = (file: StoredFileEntry, message: string) => onSaved(file, message, dialog.onLeave)
  return dialog.kind === 'files'
    ? <SaveToFilesDialog dialog={dialog} onClose={onClose} onSaved={saved} />
    : <StoredImageEditDialog dialog={dialog} onClose={onClose} onSaved={saved} />
}

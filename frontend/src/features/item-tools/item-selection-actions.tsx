import { useState } from 'react'
import { isLibraryMediaName, isViewerMediaName, type StoredFileEntry } from '@conai/shared'
import { FolderDown, Images, Reply, Tags } from 'lucide-react'
import { SelectionBarAction } from '@/components/common/selection-action-bar'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useChatReferenceEntry } from '@/features/codex-chat/chat-reference'
import { useI18n } from '@/i18n'
import type { MediaTagTarget } from '@/lib/api-media-tag'
import type { ImageRecord } from '@/types/image'
import { useItemTransfer } from './item-transfer-context'
import { useStartMediaTagJob } from './media-tag-job'

/** "Save", or "Save (18)" when only 18 of the selected items can be. */
function useFittingLabel(selectedCount: number) {
  const { formatNumber } = useI18n()
  return (label: string, count: number) => (count < selectedCount ? `${label} (${formatNumber(count)})` : label)
}

function TagSelectionAction({ target, label, disabled = false, onDone }: { target: MediaTagTarget; label: string; disabled?: boolean; onDone: () => void }) {
  const startTagJob = useStartMediaTagJob()
  const [isStarting, setIsStarting] = useState(false)
  const start = async () => {
    setIsStarting(true)
    if (await startTagJob(target)) onDone()
    setIsStarting(false)
  }
  return <SelectionBarAction icon={Tags} label={label} disabled={disabled || isStarting} onClick={() => void start()} />
}

/** Selection bar actions of a gallery: tags, chat reference, a copy in the file box. `onDone` clears the selection once one has started. */
export function LibrarySelectionActions({ images, selectedCount, onDone }: { images: ImageRecord[]; selectedCount: number; onDone: () => void }) {
  const { t } = useI18n()
  const { canEditImages } = useImagePermissions()
  const transfer = useItemTransfer()
  const fittingLabel = useFittingLabel(selectedCount)
  const items = images.flatMap(({ composite_hash, mime_type }) => composite_hash ? [{ compositeHash: composite_hash, name: t({ ko: '참조 이미지', en: 'Referenced image' }), mimeType: mime_type ?? null }] : [])
  const compositeHashes = items.map((item) => item.compositeHash)
  const reference = useChatReferenceEntry()({ kind: 'media', items }, onDone)
  if (!items.length) return null

  return (
    <>
      {canEditImages ? <TagSelectionAction target={{ compositeHashes }} label={fittingLabel(t({ ko: '태그 추출', en: 'Extract tags' }), items.length)} onDone={onDone} /> : null}
      {reference ? <SelectionBarAction icon={Reply} label={fittingLabel(reference.label, items.length)} onClick={reference.onSelect} /> : null}
      {canEditImages && transfer ? <SelectionBarAction icon={FolderDown} label={fittingLabel(t({ ko: '파일함에 저장', en: 'Save to files' }), items.length)} onClick={() => transfer.saveAllToFiles(compositeHashes, onDone)} /> : null}
    </>
  )
}

/** Selection bar actions of the file box: tags and a copy in the library, for the pictures and videos among the files. */
export function FileSelectionActions({ files, selectedCount, disabled, onDone }: { files: StoredFileEntry[]; selectedCount: number; disabled: boolean; onDone: () => void }) {
  const { t } = useI18n()
  const { canEditImages } = useImagePermissions()
  const transfer = useItemTransfer()
  const fittingLabel = useFittingLabel(selectedCount)
  if (!canEditImages) return null
  const taggable = files.filter((file) => isViewerMediaName(file.name))
  const savable = files.filter((file) => isLibraryMediaName(file.name))

  return (
    <>
      {taggable.length ? <TagSelectionAction target={{ fileIds: taggable.map((file) => file.id) }} label={fittingLabel(t({ ko: '태그 추출', en: 'Extract tags' }), taggable.length)} disabled={disabled} onDone={onDone} /> : null}
      {savable.length && transfer ? <SelectionBarAction icon={Images} label={fittingLabel(t({ ko: '라이브러리에 저장', en: 'Save to the library' }), savable.length)} disabled={disabled} onClick={() => { transfer.saveAllToLibrary(savable); onDone() }} /> : null}
    </>
  )
}

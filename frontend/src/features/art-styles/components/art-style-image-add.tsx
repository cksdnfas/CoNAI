import { useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/loading-state'
import { AttachModal } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { PROFILE_IMAGE_ACCEPT } from '@/features/settings/components/chat-profile-asset-input'
import { useI18n } from '@/i18n'
import type { ArtStyleDraftImage } from '../use-art-style-editor'

const FILE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif']

/**
 * The art style's "추가": the attach window, with the library (`{ composite_hash }`), uploads (staged, never a library
 * image; `onUpload`) and the file store (`{ file_id }`). Each lands in the draft; 저장 copies them into the style.
 */
export function ArtStyleImageAdd({ disabled, busy, room, canUpload, onAdd, onUpload }: {
  disabled: boolean
  busy: boolean
  /** How many more images fit. */
  room: number
  canUpload: boolean
  onAdd: (images: ArtStyleDraftImage[]) => void
  onUpload: (files: File[]) => void
}) {
  const { t } = useI18n()
  const { canAttach, canBrowseLibrary } = useAttachAccess()
  const [open, setOpen] = useState(false)
  const off = disabled || room <= 0
  if (!canBrowseLibrary && !(canUpload && canAttach)) return null
  return <>
    <Button size="compact" variant="secondary" disabled={off} onClick={() => setOpen(true)}>
      {busy ? <Spinner className="size-3.5" /> : <Plus />}
      {t({ ko: '추가', en: 'Add' })}
    </Button>
    {open ? (
      <AttachModal
        title={t({ ko: '이미지 추가', en: 'Add images' })}
        onClose={() => setOpen(false)}
        upload={canUpload ? { accept: PROFILE_IMAGE_ACCEPT, multiple: true, onPick: (files) => { setOpen(false); if (!off) onUpload(files.slice(0, room)) } } : undefined}
        library={{ maxCount: Math.max(1, room), mediaKind: 'image', applyLabel: t({ ko: '추가', en: 'Add' }), onPick: (items) => { setOpen(false); if (!off) onAdd(items.map((item) => ({ composite_hash: item.compositeHash }))) } }}
        files={{ accept: FILE_EXTENSIONS, pickLabel: (count) => t({ ko: '{count}장 추가', en: 'Add {count}' }, { count }), onPick: (entries) => { setOpen(false); if (!off) onAdd(entries.filter((entry) => entry.kind === 'file').slice(0, room).map((entry) => ({ file_id: entry.id }))) } }}
      />
    ) : null}
  </>
}

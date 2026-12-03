import { useState } from 'react'
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { Loader2, Plus } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { AttachModal } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { ImageList } from '@/features/images/components/image-list/image-list'
import { useI18n } from '@/i18n'
import { getImagesBatch, IMAGE_BATCH_MAX_COUNT, uploadMultipleImages } from '@/lib/api-images'
import { getErrorMessage } from '@/lib/error-message'
import type { ImageRecord } from '@/types/image'

/** The attach window for sprite sources: library media, or new files through the normal library upload. Hands back hashes. */
export function LibraryMediaButtons({ kind, maxCount, onPick, initialHashes = [] }: {
  kind: 'video' | 'image'
  maxCount: number
  onPick: (hashes: string[]) => void
  initialHashes?: string[]
}) {
  const { t } = useI18n()
  const { canEdit } = useFeaturePermissions()
  const { showSnackbar } = useSnackbar()
  const [open, setOpen] = useState(false)
  const [uploading, setUploading] = useState(false)
  const { canAttach, canBrowseLibrary } = useAttachAccess()
  const canUpload = canEdit && canAttach

  const upload = async (files: File[]) => {
    if (!files.length) return
    setUploading(true)
    try {
      const outcome = await uploadMultipleImages(files.slice(0, maxCount))
      const hashes = outcome.uploaded.flatMap((item) => item.composite_hash ? [item.composite_hash] : [])
      if (outcome.failed.length) showSnackbar({ tone: 'error', message: outcome.failed.map((failure) => failure.error).join(', ') })
      if (hashes.length) onPick(hashes)
    } catch (error) {
      showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '업로드하지 못했어.', en: 'Upload failed.' })) })
    } finally {
      setUploading(false)
    }
  }

  const label = kind === 'video' ? t({ ko: '영상 고르기', en: 'Choose videos' }) : t({ ko: '시트 고르기', en: 'Choose sheets' })
  if (!canUpload && !canBrowseLibrary) return null
  return (
    <>
      <IconButton variant="ghost" size="icon-sm" disabled={uploading} label={label} onClick={() => setOpen(true)}>
        {uploading ? <Loader2 className="animate-spin" /> : <Plus />}
      </IconButton>
      {open ? (
        <AttachModal
          title={label}
          onClose={() => setOpen(false)}
          upload={canUpload ? { multiple: maxCount > 1, accept: kind === 'video' ? 'video/*,.mkv,.mov,.webm,.avi,.mp4' : 'image/png,image/webp,image/gif,image/jpeg', onPick: (files) => { setOpen(false); void upload(files) } } : undefined}
          library={{
            initial: initialHashes.map((hash) => ({ compositeHash: hash, name: hash.slice(0, 12), mimeType: null })),
            maxCount,
            mediaKind: kind,
            applyLabel: t({ ko: '고르기', en: 'Choose' }),
            onPick: (items) => { setOpen(false); onPick(items.map((item) => item.compositeHash)) },
          }}
        />
      ) : null}
    </>
  )
}

/** Saved outputs shown the library way: the masonry list, opening the viewer on click. */
export function LibraryResults({ hashes }: { hashes: string[] }) {
  const results = useQuery({
    // An object in the hash position isolates the list from per-hash detail writes, while sharing their resync prefix.
    queryKey: ['image-detail', { spriteLibrary: hashes }],
    enabled: hashes.length > 0,
    placeholderData: keepPreviousData,
    gcTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const items: ImageRecord[] = []
      for (let i = 0; i < hashes.length; i += IMAGE_BATCH_MAX_COUNT) {
        const batch = await getImagesBatch(hashes.slice(i, i + IMAGE_BATCH_MAX_COUNT), { signal }).catch((error: unknown) => {
          if (signal.aborted) throw error
          return []
        })
        items.push(...batch)
      }
      return items
    },
  })
  const items = results.data ?? []
  if (!hashes.length || !items.length) return null
  return (
    <ImageList
      items={items}
      resetKey={items.map((item) => item.composite_hash ?? item.id).join(',')}
      layout="masonry"
      activationMode="modal"
      scrollMode="container"
      viewportHeight="min(40vh, 360px)"
      minColumnWidth={140}
      columnGap={8}
      rowGap={8}
      showDefaultQuickActions={false}
    />
  )
}

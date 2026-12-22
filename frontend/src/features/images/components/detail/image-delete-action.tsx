import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { Trash2 } from 'lucide-react'
import type { ActionMenuAction } from '@/components/ui/action-menu'
import { IconButton } from '@/components/ui/icon-button'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { removeBulkDeletedImagesFromListCaches } from '@/features/images/image-list-cache'
import { useImageDeleteUndo } from '@/features/images/use-image-delete-undo'
import { useI18n } from '@/i18n'
import { useConfirmImageDelete } from '@/features/images/chat-media-delete-warning'
import { deleteImagesBulk } from '@/lib/api-images'
import type { ImageRecord } from '@/types/image'

interface ImageDeleteActionProps {
  image?: ImageRecord
  className?: string
  /** `ghost` in page toolbars, `overlay` when the button sits on the photo stage (viewer toolbar). */
  variant?: 'ghost' | 'secondary' | 'overlay'
  /** Called after the image is in the Recycle Bin, e.g. to step the viewer or leave the detail page. */
  onDeleted?: (compositeHash: string) => void
}

/** Shared image deletion feature, independent of page access. */
export function useCanDeleteImages() {
  return useImagePermissions().canDeleteImages
}

/** Move one image to the Recycle Bin after a destructive confirm. Renders nothing without the permission. */
export function ImageDeleteAction({ image, className, variant = 'secondary', onDeleted }: ImageDeleteActionProps) {
  const action = useImageDeleteMenuAction(onDeleted)(image)

  if (!action) {
    return null
  }

  return (
    <IconButton
      label={action.label}
      size="icon-sm"
      variant={variant === 'overlay' ? 'overlay' : 'destructive-ghost'}
      className={className}
      onClick={action.onSelect}
      disabled={action.disabled}
    >
      <Trash2 className="h-4 w-4" />
    </IconButton>
  )
}

export function useImageDeletion(onDeleted?: (compositeHash: string) => void) {
  const queryClient = useQueryClient()
  const notifyImageDeleted = useImageDeleteUndo()
  const { t } = useI18n()
  const canDeleteImages = useCanDeleteImages()
  const [isDeleting, setIsDeleting] = useState(false)
  const deleteImage = async (compositeHash: string) => {
    if (!canDeleteImages || !compositeHash || isDeleting) throw new Error(t({ ko: '이미지를 지우지 못했어.', en: 'Could not delete the image.' }))
    try {
      setIsDeleting(true)
      const result = await deleteImagesBulk([compositeHash])
      if (result.details.deleted === 0) throw new Error(result.details.errors[0] ?? t({ ko: '이미지를 지우지 못했어.', en: 'Could not delete the image.' }))
      onDeleted?.(compositeHash)
      await removeBulkDeletedImagesFromListCaches(queryClient, [compositeHash], result.details)
      notifyImageDeleted(result.details)
      if (result.details.failed) throw new Error(result.details.errors.join(', ') || t({ ko: '이미지를 지우지 못했어.', en: 'Could not delete the image.' }))
    } finally {
      setIsDeleting(false)
    }
  }
  return { canDeleteImages, isDeleting, deleteImage }
}

/** The same deletion as a ⋯ menu entry (destructive, confirm first); null without the permission. */
export function useImageDeleteMenuAction(onDeleted?: (compositeHash: string) => void): (image?: ImageRecord) => (ActionMenuAction & { label: string }) | null {
  const { canDeleteImages, isDeleting, deleteImage } = useImageDeletion(onDeleted)
  const confirmDelete = useConfirmImageDelete()
  const { showSnackbar } = useSnackbar()
  const { t } = useI18n()
  const handleDelete = async (compositeHash: string) => {
    if (isDeleting) return
    const confirmed = await confirmDelete([compositeHash], t({ ko: '이미지 삭제', en: 'Delete image' }))
    if (!confirmed) return
    try { await deleteImage(compositeHash) }
    catch (error) { showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '이미지를 지우지 못했어.', en: 'Could not delete the image.' }), tone: 'error' }) }
  }

  return (image) => {
    const compositeHash = image?.composite_hash
    if (!canDeleteImages || !compositeHash) return null
    return {
      key: 'delete',
      icon: Trash2,
      label: isDeleting ? t({ ko: '삭제 중', en: 'Deleting' }) : t({ ko: '휴지통으로 보내기', en: 'Move to Recycle Bin' }),
      destructive: true,
      disabled: isDeleting,
      onSelect: () => void handleDelete(compositeHash),
    }
  }
}

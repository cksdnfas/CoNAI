import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Paintbrush } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { refreshLibraryLists } from '@/features/images/library-list-refresh'
import { useI18n } from '@/i18n'
import { addImagesToGroup } from '@/lib/api-groups'
import { getExistingImageEditorSourceUrl, uploadMultipleImages } from '@/lib/api-images'
import type { ImageRecord } from '@/types/image'
import type { ImageSaveSettings } from '@conai/shared'
import { ImageEditDialog, editedImageFileName } from './image-edit-dialog'

interface ImageEditActionProps {
  image?: ImageRecord
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** `ghost` in page toolbars, `overlay` on the viewer's photo stage. */
  variant?: 'ghost' | 'secondary' | 'overlay'
  tabIndex?: number
}

function sourceFileNameOf(image?: ImageRecord) {
  return image?.original_file_path?.replace(/\\/g, '/').split('/').at(-1) || image?.composite_hash || 'image'
}

/** Edit an image and save the result into the library as a new image, in the same groups as the original. */
export function ImageEditAction({ image, variant = 'secondary', open, onOpenChange, tabIndex }: ImageEditActionProps) {
  const navigate = useNavigate()
  const { canCreateImageCopies } = useImagePermissions()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const { t } = useI18n()
  const [internalOpen, setInternalOpen] = useState(false)
  const isEditorOpen = open ?? internalOpen
  const setIsEditorOpen = onOpenChange ?? setInternalOpen
  const sourceImageUrl = getExistingImageEditorSourceUrl(image)

  if (!canCreateImageCopies || !sourceImageUrl || image?.file_type !== 'image') {
    return null
  }

  const save = async (blob: Blob, options: ImageSaveSettings) => {
    const file = new File([blob], editedImageFileName(sourceFileNameOf(image)), { type: 'image/png' })
    const outcome = await uploadMultipleImages([file], {}, {
      enabled: options.applyToCanvasSave,
      format: options.defaultFormat,
      quality: options.quality,
      resizeEnabled: options.resizeEnabled,
      maxPixels: options.maxPixels,
    })
    const uploaded = outcome.uploaded[0]
    if (!uploaded?.composite_hash) {
      throw new Error(outcome.failed[0]?.error || t('images.components.detail.image.edit.action.failed.to.save.the.edited.image'))
    }
    const hash = uploaded.composite_hash
    // Same place as the original: every manual group it is in (auto groups collect by their own rules).
    const groupIds = (image.groups ?? []).filter((group) => group.collection_type !== 'auto').map((group) => group.id)
    await Promise.all(groupIds.map((groupId) => addImagesToGroup(groupId, [hash])))
    const fileName = uploaded.original_name || uploaded.filename
    showSnackbar({
      message: groupIds.length > 0
        ? t({ ko: '편집본을 라이브러리에 저장했어: {fileName} · 그룹 {count}개', en: 'Saved the edit to the library: {fileName} · {count} groups' }, { fileName, count: groupIds.length })
        : t({ ko: '편집본을 라이브러리에 저장했어: {fileName}', en: 'Saved the edit to the library: {fileName}' }, { fileName }),
      tone: 'info',
      action: { label: t({ ko: '열기', en: 'Open' }), onClick: () => navigate(`/images/${encodeURIComponent(hash)}`) },
    })
    void refreshLibraryLists(queryClient, groupIds)
  }

  return (
    <>
      <IconButton size="icon-sm" variant={variant} tabIndex={tabIndex} onClick={() => setIsEditorOpen(true)} label={t('images.components.detail.image.edit.action.images.edit')}>
        <Paintbrush className="h-4 w-4" />
      </IconButton>

      {isEditorOpen ? (
        <ImageEditDialog sourceUrl={sourceImageUrl} sourceFileName={sourceFileNameOf(image)} onClose={() => setIsEditorOpen(false)} save={save} />
      ) : null}
    </>
  )
}

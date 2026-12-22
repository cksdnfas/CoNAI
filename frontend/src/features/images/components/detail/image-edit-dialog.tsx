import { Suspense, lazy, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ImageSaveOptionsModal } from '@/components/media/image-save-options-modal'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import { getImageViewerSettings } from '@/lib/api-settings'
import { DEFAULT_IMAGE_SAVE_SETTINGS, loadImageSaveSourceInfo, type ImageSaveSourceInfo } from '@/lib/image-save-output'
import type { ImageEditorResult } from '@/features/image-editor/image-editor'
import type { ImageSaveSettings } from '@conai/shared'

const ImageEditor = lazy(() => import('@/features/image-editor/image-editor'))

/** `photo.png` → `photo-edit.png` (a save that converts the format swaps the extension). */
export function editedImageFileName(sourceFileName: string) {
  return `${sourceFileName.replace(/\.[^.]+$/, '')}-edit.png`
}

interface ImageEditDialogProps {
  sourceUrl: string
  sourceFileName: string
  onClose: () => void
  /** Store the PNG the editor made; a rejection keeps the editor open with the edit intact. */
  save: (blob: Blob, options: ImageSaveSettings) => Promise<void>
}

/** The image editor with the save options the settings ask for. Mounted only while open; closes once saved. */
export function ImageEditDialog({ sourceUrl, sourceFileName, onClose, save }: ImageEditDialogProps) {
  const { showSnackbar } = useSnackbar()
  const { t } = useI18n()
  const [imageSaveOptions, setImageSaveOptions] = useState<ImageSaveSettings>(DEFAULT_IMAGE_SAVE_SETTINGS)
  const [pendingResult, setPendingResult] = useState<Blob | null>(null)
  const [pendingInfo, setPendingInfo] = useState<ImageSaveSourceInfo | null>(null)

  const appSettingsQuery = useQuery({ queryKey: ['image-viewer-settings'], queryFn: getImageViewerSettings })
  const effectiveSettings = appSettingsQuery.data?.imageSave ?? DEFAULT_IMAGE_SAVE_SETTINGS

  const saveMutation = useMutation({
    mutationFn: ({ blob, options }: { blob: Blob; options: ImageSaveSettings }) => save(blob, options),
    onSuccess: onClose,
  })

  /** Editor save: store now, or first ask for format options when the settings say so. */
  const handleEditorSave = async (result: ImageEditorResult) => {
    if (effectiveSettings.applyToCanvasSave && effectiveSettings.alwaysShowDialog) {
      setImageSaveOptions(effectiveSettings)
      setPendingInfo(await loadImageSaveSourceInfo({ source: result.source, sourceMimeType: 'image/png' }))
      setPendingResult(result.source)
      return
    }
    // Errors propagate so the editor stays open with the edit intact.
    await saveMutation.mutateAsync({ blob: result.source, options: effectiveSettings })
  }

  const handleConfirmSave = async () => {
    if (!pendingResult) return
    try {
      await saveMutation.mutateAsync({ blob: pendingResult, options: { ...imageSaveOptions, applyToCanvasSave: true } })
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t('images.components.detail.image.edit.action.failed.to.save.the.edited.image'), tone: 'error' })
    }
  }

  return (
    <>
      <Suspense fallback={null}>
        <ImageEditor
          open
          sourceUrl={sourceUrl}
          sourceFileName={sourceFileName}
          enableAiErase
          onClose={() => {
            if (!saveMutation.isPending) onClose()
          }}
          onSave={handleEditorSave}
        />
      </Suspense>

      <ImageSaveOptionsModal
        open={pendingResult !== null}
        title={t('images.components.detail.image.edit.action.images.save')}
        options={imageSaveOptions}
        sourceInfo={pendingInfo}
        isSaving={saveMutation.isPending}
        onClose={() => {
          if (!saveMutation.isPending) {
            setPendingResult(null)
            setPendingInfo(null)
          }
        }}
        onOptionsChange={(patch) => setImageSaveOptions((current) => ({ ...current, ...patch }))}
        onConfirm={() => void handleConfirmSave()}
      />
    </>
  )
}

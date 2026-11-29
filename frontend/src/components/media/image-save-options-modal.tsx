import { Badge } from '@/components/ui/badge'
import { EditorFooter } from '@/components/ui/editor-footer'
import { Checkbox } from '@/components/ui/checkbox'
import { Select } from '@/components/ui/select'
import { Field } from '@/components/ui/field'
import { Modal, ModalBody } from '@/components/ui/modal'
import { ToggleRow } from '@/components/ui/toggle-row'
import { useI18n } from '@/i18n'
import { calculateImageSaveOutputSize, resolveImageSaveFormat, type ImageSaveSourceInfo } from '@/lib/image-save-output'
import type { ImageSaveSettings } from '@conai/shared'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { ImagePixelLimitControl } from './image-pixel-limit-control'

interface ImageSaveOptionsModalProps {
  open: boolean
  title?: string
  options: ImageSaveSettings
  sourceInfo: ImageSaveSourceInfo | null
  isSaving: boolean
  onClose: () => void
  onOptionsChange: (patch: Partial<ImageSaveSettings>) => void
  onConfirm: () => void
}

/** Render a compact image save-options modal shared by attachment/save flows. */
export function ImageSaveOptionsModal({
  open,
  title,
  options,
  sourceInfo,
  isSaving,
  onClose,
  onOptionsChange,
  onConfirm,
}: ImageSaveOptionsModalProps) {
  const { t } = useI18n()
  const targetSize = sourceInfo
    ? calculateImageSaveOutputSize(sourceInfo.width, sourceInfo.height, options)
    : null
  const resolvedFormat = resolveImageSaveFormat(options.defaultFormat, sourceInfo?.mimeType)

  return (
    <Modal open={open} onClose={onClose} title={title ?? t('imageSaveOptionsModal.saveImage')} size="md">
      <ModalBody spacing="lg">
        <div className="flex flex-wrap gap-2">
          {sourceInfo ? (
            <>
              <Badge variant="outline">{sourceInfo.width}×{sourceInfo.height}</Badge>
              <Badge variant="outline">{resolvedFormat}</Badge>
              {targetSize ? <Badge variant="secondary">{targetSize.width}×{targetSize.height}</Badge> : null}
            </>
          ) : null}
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          <Field label={t({ ko: '포맷', en: 'Format' })}>
            <Select
              variant="settings"
              value={options.defaultFormat}
              onChange={(event) => onOptionsChange({ defaultFormat: event.target.value as ImageSaveSettings['defaultFormat'] })}
            >
              <option value="original">{t('imageSaveOptionsModal.keepOriginal')}</option>
              <option value="png">PNG</option>
              <option value="jpeg">JPEG</option>
              <option value="webp">WebP</option>
            </Select>
          </Field>

          <Field label={t({ ko: '품질', en: 'Quality' })}>
            <NumberStepperInput

              min={1}
              max={100}
              variant="settings"
              value={options.quality}
              onValueCommit={(nextValue) => onOptionsChange({ quality: Number(nextValue) || 1 })}
            />
          </Field>

          <ToggleRow className="md:col-span-2">
            <Checkbox
              checked={options.resizeEnabled}
              onCheckedChange={(checked) => onOptionsChange({ resizeEnabled: checked === true })}
            />
            {t({ ko: '저장 전에 크기 조정', en: 'Resize before saving' })}
          </ToggleRow>

          <Field label={t('imageSaveOptionsModal.maxPixels')} className="md:col-span-2">
            <ImagePixelLimitControl
              ariaLabel={t('imageSaveOptionsModal.maxPixels')}
              value={options.maxPixels}
              onChange={(maxPixels) => onOptionsChange({ maxPixels })}
              disabled={!options.resizeEnabled}
            />
          </Field>
        </div>

        <EditorFooter onSave={onConfirm} saving={isSaving} />
      </ModalBody>
    </Modal>
  )
}

import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useLocation, useNavigate } from 'react-router-dom'
import { Download, ExternalLink, RefreshCcw, X } from 'lucide-react'
import { ActionMenuButton, type ActionMenuEntry } from '@/components/ui/action-menu'
import { IconButton } from '@/components/ui/icon-button'
import { useI18n } from '@/i18n'
import { formatCountDisplay } from '@/lib/count-display'
import { type ImageDetailViewHeaderControls } from '@/features/images/image-detail-view'
import { prepareImageSourceState } from '@/features/images/image-source-navigation'
import { canLoadHistorySettings } from '@/features/image-generation/components/generation-history-panel-helpers'
import { useGenerationHistoryReuseMenuActions } from '@/features/image-generation/components/generation-history-reuse-actions'
import { isChatResultImage } from '@/features/codex-chat/chat-image-record'
import { ChatDockReferenceButton } from '@/features/codex-chat/chat-reference'
import { useImageDeleteMenuAction } from './image-delete-action'
import { ImageEditAction } from './image-edit-action'
import { ImageGroupAssignAction } from './image-group-assign-action'
import { useImageMetadataEditMenuAction } from './image-metadata-edit-action'
import { ImagePluginActionButtons, useImagePluginActions } from './image-plugin-action'
import { ImageDownloadTriggerButton } from '../image-download-trigger-button'
import { useImageViewModal, type ImageViewModalAccessOptions, type ImageViewSequenceTotal } from './image-view-modal-context'

interface ImageViewModalActionsProps {
  compositeHash: string
  activeIndex: number
  /** Number of loaded items the modal can step through. */
  totalCount: number
  sequenceTotal?: ImageViewSequenceTotal | null
  sequenceHasMore?: boolean
  controls: ImageDetailViewHeaderControls
  accessOptions?: ImageViewModalAccessOptions
  onClose: () => void
}

/** Render the header action area shared by the full and medium modal surfaces. */
export function ImageViewModalActions({
  compositeHash,
  activeIndex,
  totalCount,
  sequenceTotal = null,
  sequenceHasMore = false,
  controls,
  accessOptions,
  onClose,
}: ImageViewModalActionsProps) {
  const permissions = useImagePermissions()
  const navigate = useNavigate()
  const location = useLocation()
  const { t, formatNumber } = useI18n()
  const imageViewModal = useImageViewModal()
  const showCounter = activeIndex >= 0 && (
    totalCount > 1
    || sequenceHasMore
    || (sequenceTotal !== null && (sequenceTotal.status !== 'known' || sequenceTotal.count > 1))
  )
  // The denominator is the source's real total, never just the loaded page. Without a total
  // source, a trailing "+" marks that more items can still be loaded.
  const counterLabel = sequenceTotal
    ? formatCountDisplay({
      total: sequenceTotal.status === 'known' ? Math.max(sequenceTotal.count, totalCount) : null,
      status: sequenceTotal.status === 'unavailable' ? 'error' : sequenceTotal.status,
      position: activeIndex + 1,
    }, { t, formatNumber }).text
    : `${formatNumber(activeIndex + 1)} / ${formatNumber(totalCount)}${sequenceHasMore ? '+' : ''}`

  const allowDetailNavigation = permissions.canOpenDetailPage && accessOptions?.allowDetailNavigation !== false
  const allowEditAction = accessOptions?.allowEditAction !== false
  const allowGroupAssignAction = permissions.canAssignGroups && accessOptions?.allowGroupAssignAction !== false
  const allowDeleteAction = permissions.canDeleteImages && accessOptions?.allowDeleteAction === true
  const historyReuseId = accessOptions?.allowHistoryReuseActions === true && typeof controls.image?.generation_history_id === 'number'
    ? controls.image.generation_history_id
    : null

  const openDetailPage = () => {
    navigate(`/images/${compositeHash}`, { state: prepareImageSourceState(location) })
    onClose()
  }

  // The toolbar floats over the photo stage, so its buttons use the on-image `overlay` variant instead of a surface tone.

  const navigationButtons = (
    <>
      <IconButton size="icon-sm" variant="overlay" onClick={onClose} label={t('images.components.detail.image.view.modal.actions.close')}>
        <X className="h-4 w-4" />
      </IconButton>
      {showCounter ? <div className="shrink-0 px-2 text-xs tabular-nums text-white/80">{counterLabel}</div> : null}
      {allowDetailNavigation ? (
        <IconButton size="icon-sm" variant="overlay" onClick={openDetailPage} label={t('images.components.detail.image.view.modal.actions.open.detail.page')}>
          <ExternalLink className="h-4 w-4" />
        </IconButton>
      ) : null}
      {/* The record is refetched every time the viewer opens (staleTime 0); only show refresh while it is still processing. */}
      {controls.image?.is_processing ? (
        <IconButton size="icon-sm" variant="overlay" onClick={controls.refresh} disabled={controls.isRefreshing} label={t('images.components.detail.image.view.modal.actions.refresh')}>
          <RefreshCcw className={controls.isRefreshing ? 'h-4 w-4 motion-safe:animate-spin' : 'h-4 w-4'} />
        </IconButton>
      ) : null}
    </>
  )

  const historyReuse = useGenerationHistoryReuseMenuActions(historyReuseId, canLoadHistorySettings(controls.image))
  const metadataEditAction = useImageMetadataEditMenuAction(controls.image)
  const pluginActions = useImagePluginActions(controls.image, onClose)
  const deleteAction = useImageDeleteMenuAction(
    controls.image,
    (deletedCompositeHash) => (imageViewModal ? imageViewModal.removeImageFromView(deletedCompositeHash) : onClose()),
  )

  const groupAssignButton = allowGroupAssignAction ? <ImageGroupAssignAction image={controls.image} variant="overlay" /> : null
  const editButton = allowEditAction && permissions.canEditImages ? <ImageEditAction image={controls.image} variant="overlay" open={controls.editOpen} onOpenChange={controls.onEditOpenChange} /> : null
  const downloadButton = controls.downloadUrl ? <ImageDownloadTriggerButton image={controls.image} variant="overlay" /> : <IconButton size="icon-sm" variant="overlay" disabled label={t({ ko: '다운로드할 파일이 없어', en: 'No file is available to download' })}><Download /></IconButton>
  // Secondary actions share one ⋯ menu so the toolbar over the photo stays short.
  const moreEntries: ActionMenuEntry[] = [
    allowEditAction && permissions.canEditMetadata ? metadataEditAction : null,
    historyReuse.copy,
    historyReuse.load,
    ...pluginActions.menu,
    '-',
    allowDeleteAction ? deleteAction : null,
  ]

  return (
    <div className="image-detail-modal-toolbar-actions -m-1 flex w-[calc(100%+0.5rem)] min-w-0 flex-nowrap items-center justify-between gap-2 scroll-x p-1" onMouseDown={(event) => event.stopPropagation()}>
      <div className="flex shrink-0 items-center gap-2">
        {navigationButtons}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <ChatDockReferenceButton compositeHash={compositeHash} mimeType={controls.image?.mime_type ?? null} delivered={isChatResultImage(controls.image)} />
        {groupAssignButton}
        {editButton}
        {downloadButton}
        <ImagePluginActionButtons actions={pluginActions.buttons} variant="overlay" />
        <ActionMenuButton entries={moreEntries} label={t({ ko: '더 보기', en: 'More' })} variant="overlay" size="icon-sm" />
      </div>
    </div>
  )
}

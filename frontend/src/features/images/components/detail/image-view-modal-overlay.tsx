import { createPortal } from 'react-dom'
import { useEffect, type RefObject } from 'react'
import { useI18n } from '@/i18n'
import { ImageDetailView } from '@/features/images/image-detail-view'
import { useChatDockedBesidePage } from '@/features/codex-chat/chat-reference'
import { dialogTabStops, openDialogs } from '@/lib/keyboard-shortcut'
import { stopAtPortalEdge } from '@/lib/portal-events'
import { ImageViewModalActions, type ImageViewModalFile } from './image-view-modal-actions'
import type { ImageRecord } from '@/types/image'
import type { ImageViewModalAccessOptions, ImageViewSequenceTotal } from './image-view-modal-context'

interface ImageViewModalOverlayProps {
  compositeHash: string
  initialImage?: ImageRecord | null
  activeIndex: number
  totalCount: number
  sequenceTotal: ImageViewSequenceTotal | null
  sequenceHasMore: boolean
  openSessionId: number
  canViewPrevious: boolean
  canViewNext: boolean
  accessOptions: ImageViewModalAccessOptions
  /** Set for a 파일함 file, whose window draws the viewer itself. */
  file?: ImageViewModalFile
  /** Receives the dialog element: the owner's keys work only while it is the top-most dialog. */
  dialogRef: RefObject<HTMLDivElement | null>
  onClose: () => void
  onViewPrevious: () => void
  onViewNext: () => void
}

/** Render the full-screen image view modal only after the modal is opened. */
export function ImageViewModalOverlay({
  compositeHash,
  initialImage,
  activeIndex,
  totalCount,
  sequenceTotal,
  sequenceHasMore,
  openSessionId,
  canViewPrevious,
  canViewNext,
  accessOptions,
  file,
  dialogRef,
  onClose,
  onViewPrevious,
  onViewNext,
}: ImageViewModalOverlayProps) {
  const { t } = useI18n()
  // A docked chat panel stays usable beside the viewer: the viewer takes the page's side only.
  const besideChat = useChatDockedBesidePage()

  useEffect(() => {
    const containerElement = dialogRef.current
    if (!containerElement) {
      return
    }

    containerElement.focus({ preventScroll: true })
  }, [compositeHash, dialogRef, openSessionId])

  // Tab goes round in the viewer instead of on to the page hidden behind it; the chat docked beside it stays in reach.
  useEffect(() => {
    if (besideChat) return
    const handleKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current
      if (event.key !== 'Tab' || event.defaultPrevented || !dialog || openDialogs().at(-1) !== dialog) return
      const active = document.activeElement
      if (active !== document.body && !dialog.contains(active)) return
      const stops = dialogTabStops(dialog)
      if (active !== document.body && active !== dialog && active !== (event.shiftKey ? stops[0] : stops.at(-1))) return
      event.preventDefault()
      const next = event.shiftKey ? stops.at(-1) : stops[0]
      next?.focus()
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [besideChat, dialogRef])

  return createPortal(
    <div className="fixed inset-y-0 left-0 right-[var(--chat-dock-width,0px)] z-modal bg-black" onMouseDown={onClose} onClick={stopAtPortalEdge()} onDoubleClick={stopAtPortalEdge()} onContextMenu={stopAtPortalEdge()} onPointerDown={stopAtPortalEdge()}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal={!besideChat}
        aria-label={t('images.components.detail.image.view.modal.overlay.view.image')}
        tabIndex={-1}
        className="h-[100dvh] w-full overflow-hidden bg-background outline-none"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <ImageDetailView
          compositeHash={compositeHash}
          presentation="modal"
          initialImage={initialImage}
          accessOptions={accessOptions}
          onLeave={onClose}
          modalNavigation={{
            activeIndex,
            totalCount,
            canViewPrevious,
            canViewNext,
            onViewPrevious,
            onViewNext,
          }}
          renderHeader={(controls) => (
            <ImageViewModalActions
              compositeHash={compositeHash}
              activeIndex={activeIndex}
              totalCount={totalCount}
              sequenceTotal={sequenceTotal}
              sequenceHasMore={sequenceHasMore}
              controls={controls}
              accessOptions={accessOptions}
              file={file}
              onClose={onClose}
            />
          )}
        />
      </div>
    </div>,
    document.body,
  )
}

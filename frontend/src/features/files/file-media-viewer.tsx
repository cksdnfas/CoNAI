import { lazy, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react'
import type { StoredFileEntry } from '@conai/shared'
import type { ImageViewModalFile } from '@/features/images/components/detail/image-view-modal-actions'
import { loadImageViewModalOverlay } from '@/features/images/components/detail/image-view-modal-provider'
import { storedFileBase } from '@/lib/api-files'
import { lockBodyScroll } from '@/lib/body-scroll-lock'
import { isTypingTarget, openDialogs } from '@/lib/keyboard-shortcut'
import type { ImageRecord } from '@/types/image'

const ImageViewModalOverlay = lazy(loadImageViewModalOverlay)
const ACCESS_OPTIONS = { allowEditAction: false, allowDetailNavigation: false }

/** What the list knows of the file, so its picture or video shows without waiting for image-info. */
export function listedRecord(entry: StoredFileEntry): ImageRecord {
  const base = storedFileBase(entry)
  return {
    id: entry.id,
    stored_file_id: entry.id,
    composite_hash: null,
    original_file_path: entry.name,
    thumbnail_url: null,
    // image-info names the same address, so the picture is not loaded twice.
    image_url: `${base}/view?v=${encodeURIComponent(entry.updatedAt)}`,
    detail_url: `${base}/image-info`,
    detail_scope_key: entry.chatAttachment ? 'chat-attachment' : 'file-store',
    mime_type: /\.(mp4|m4v|mov|webm|ogv)$/i.test(entry.name) ? 'video/mp4' : entry.mimeType,
    file_size: entry.size,
    first_seen_date: entry.createdAt,
  }
}

/** A stored picture or video in the gallery's full-screen viewer; it stays open while `entry` changes. */
export function FileMediaViewer({ entry, canViewPrevious, canViewNext, onStep, onClose, menu }: ImageViewModalFile & { canViewPrevious: boolean; canViewNext: boolean; onStep: (direction: 'previous' | 'next') => void; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const openerRef = useRef<Element | null>(null)
  // Before the viewer takes the focus (an effect of its own).
  useLayoutEffect(() => { openerRef.current ??= document.activeElement }, [])

  const handleKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    // A window opened over this one, a menu and the docked chat beside it take their own keys.
    if (openDialogs().at(-1) !== dialogRef.current || (event.target instanceof Element && event.target.closest('[data-chat-dock], [role="menu"]'))) return
    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
    } else if ((event.key === 'ArrowLeft' || event.key === 'ArrowRight') && !isTypingTarget(event)) {
      event.preventDefault()
      onStep(event.key === 'ArrowLeft' ? 'previous' : 'next')
    }
  })

  useEffect(() => {
    const releaseScroll = lockBodyScroll()
    const listener = (event: KeyboardEvent) => handleKeyDown(event)
    // Last on the document at every press: after a popup of the viewer (its Esc closes only the popup), before the
    // window listener of a gallery viewer underneath.
    const listenLast = () => {
      document.removeEventListener('keydown', listener)
      document.addEventListener('keydown', listener)
    }
    window.addEventListener('keydown', listenLast, true)
    return () => {
      releaseScroll()
      window.removeEventListener('keydown', listenLast, true)
      document.removeEventListener('keydown', listener)
      const opener = openerRef.current
      if (document.activeElement === document.body && opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])

  return (
    <ImageViewModalOverlay
      compositeHash={entry.id}
      initialImage={listedRecord(entry)}
      activeIndex={-1}
      totalCount={0}
      sequenceTotal={null}
      sequenceHasMore={false}
      openSessionId={0}
      canViewPrevious={canViewPrevious}
      canViewNext={canViewNext}
      accessOptions={ACCESS_OPTIONS}
      file={{ entry, menu }}
      dialogRef={dialogRef}
      onClose={onClose}
      onViewPrevious={() => onStep('previous')}
      onViewNext={() => onStep('next')}
    />
  )
}

import { useCallback, useEffect, useRef, type ReactNode, type UIEvent } from 'react'
import { VirtualMasonry } from '@/components/common/virtual-masonry'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import type { ImageRecord } from '@/types/image'
import type { ImageListActivateHandler, ImageListScrollMode, ImageListToggleSelectHandler } from './image-list-types'
import { ImageListItem } from './image-list-item'

const CONTAINER_SCROLL_END_REACHED_THRESHOLD_PX = 800
const CONTAINER_UNFILLED_PANE_CHECK_MS = 300

interface ImageListMasonryProps {
  items: ImageRecord[]
  selectedIdSet: ReadonlySet<string>
  selectionMode: boolean
  columnCount: number
  columnGap: number
  rowGap: number
  getItemHref?: (image: ImageRecord) => string | undefined
  getItemId?: (image: ImageRecord) => string
  onActivate: ImageListActivateHandler
  selectable?: boolean
  onToggleSelect?: ImageListToggleSelectHandler
  scrollMode: ImageListScrollMode
  viewportHeight?: number | string
  hasMore?: boolean
  isLoadingMore?: boolean
  onEndReached?: () => void
  renderItemOverlay?: (image: ImageRecord) => ReactNode
  renderItemPersistentOverlay?: (image: ImageRecord) => ReactNode
  getItemMenu?: (image: ImageRecord) => ActionMenuEntry[]
  showDefaultQuickActions?: boolean
  interactive?: boolean
  shouldBlurItemPreview?: (image: ImageRecord) => boolean
  onPreviewIntent?: (image: ImageRecord) => void
}

/** Card height ImageListItem gives the media frame: the image's own aspect ratio, else 4 / 5 with a 240px floor. */
function estimateImageCardHeight(image: ImageRecord, columnWidth: number) {
  return image.width && image.height ? columnWidth * image.height / image.width : Math.max(columnWidth * 5 / 4, 240)
}

/** Render a reusable virtualized masonry layout with responsive column count. */
export function ImageListMasonry({
  items,
  selectedIdSet,
  selectionMode,
  columnCount,
  columnGap,
  rowGap,
  getItemHref,
  getItemId,
  onActivate,
  selectable,
  onToggleSelect,
  scrollMode,
  viewportHeight,
  hasMore = false,
  isLoadingMore = false,
  onEndReached,
  renderItemOverlay,
  renderItemPersistentOverlay,
  getItemMenu,
  showDefaultQuickActions,
  interactive,
  shouldBlurItemPreview,
  onPreviewIntent,
}: ImageListMasonryProps) {
  const usesWindowScroll = scrollMode === 'window'
  const itemCount = items.length
  const containerRef = useRef<HTMLDivElement | null>(null)
  const onEndReachedRef = useRef(onEndReached)
  const endReachedItemCountRef = useRef(-1)

  useEffect(() => {
    onEndReachedRef.current = onEndReached
  }, [onEndReached])

  /**
   * Fire once per item count and request cycle. Measurements can emit repeated scroll events,
   * while a fetched page can leave the visible count unchanged after filtering.
   */
  const fireContainerEndReached = useCallback(() => {
    if (!hasMore || isLoadingMore || endReachedItemCountRef.current === itemCount) {
      return
    }

    endReachedItemCountRef.current = itemCount
    onEndReachedRef.current?.()
  }, [hasMore, isLoadingMore, itemCount])

  /** Mirror VirtuosoGrid endReached for container scrolling. */
  const handleContainerScrollCapture = useCallback((event: UIEvent<HTMLDivElement>) => {
    const scroller = event.target
    if (!(scroller instanceof HTMLElement) || scroller.parentElement !== event.currentTarget) {
      return
    }

    const distanceToEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight
    if (distanceToEnd > CONTAINER_SCROLL_END_REACHED_THRESHOLD_PX) {
      return
    }

    fireContainerEndReached()
  }, [fireContainerEndReached])

  /**
   * Recheck after each request, including pages filtered out of the visible list. Short cards can
   * also leave the viewport near the end without producing another scroll event.
   */
  useEffect(() => {
    if (usesWindowScroll || !hasMore || isLoadingMore) {
      return
    }

    endReachedItemCountRef.current = -1
    const settleTimeout = window.setTimeout(() => {
      const scroller = containerRef.current?.firstElementChild
      if (!(scroller instanceof HTMLElement) || scroller.scrollHeight === 0) {
        return
      }

      if (scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > CONTAINER_SCROLL_END_REACHED_THRESHOLD_PX) {
        return
      }

      fireContainerEndReached()
    }, CONTAINER_UNFILLED_PANE_CHECK_MS)

    return () => window.clearTimeout(settleTimeout)
  }, [fireContainerEndReached, hasMore, isLoadingMore, usesWindowScroll])
  const resolvedContainerHeight = usesWindowScroll
    ? undefined
    : typeof viewportHeight === 'number'
      ? viewportHeight
      : typeof viewportHeight === 'string' && viewportHeight !== '100%'
        ? viewportHeight
        : undefined
  const getItemKey = (image: ImageRecord) => String(getItemId ? getItemId(image) : (image.composite_hash ?? image.id))

  const masonry = (
    <VirtualMasonry<ImageRecord>
      items={items}
      columnCount={columnCount}
      columnGap={columnGap}
      rowGap={rowGap}
      getItemKey={getItemKey}
      estimateItemHeight={estimateImageCardHeight}
      useWindowScroll={usesWindowScroll}
      style={{
        height: resolvedContainerHeight,
        minHeight: 0,
        // A given height is the viewport: flex: 1 (basis 0) would override it to nothing in an auto-height parent.
        flex: resolvedContainerHeight !== undefined ? 'none' : 1,
        overflowX: 'hidden',
        overflowY: 'auto',
        paddingRight: '4px',
      }}
      renderItem={(image) => {
        const itemId = getItemKey(image)
        return (
          <ImageListItem
            image={image}
            itemId={itemId}
            href={getItemHref?.(image)}
            selected={selectedIdSet.has(itemId)}
            selectionMode={selectionMode}
            onActivate={onActivate}
            selectable={selectable}
            onToggleSelect={onToggleSelect}
            renderOverlay={renderItemOverlay?.(image)}
            renderPersistentOverlay={renderItemPersistentOverlay?.(image)}
            menuEntries={getItemMenu?.(image)}
            showDefaultQuickActions={showDefaultQuickActions}
            interactive={interactive}
            blurPreview={shouldBlurItemPreview?.(image) ?? false}
            onPreviewIntent={onPreviewIntent}
          />
        )
      }}
    />
  )

  if (usesWindowScroll) {
    return masonry
  }

  return (
    <div ref={containerRef} className="flex min-h-0 flex-1 flex-col overflow-hidden" onScrollCapture={handleContainerScrollCapture}>
      {masonry}
    </div>
  )
}

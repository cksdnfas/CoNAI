import { Suspense, lazy, useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate } from 'react-router-dom'
import { ActionContextMenu } from '@/components/ui/action-menu'
import { cn } from '@/lib/utils'
import { DEFAULT_APPEARANCE_SETTINGS } from '@/lib/appearance'
import { useGlobalAppearanceSettingsQuery } from '@/lib/use-global-appearance-settings'
import { hasOpenDialog, isTypingTarget } from '@/lib/keyboard-shortcut'
import { useIsCoarsePointer } from '@/lib/use-is-coarse-pointer'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useImageViewModal, type ImageViewSequenceTotal } from '@/features/images/components/detail/image-view-modal-context'
import { prepareImageSourceState } from '@/features/images/image-source-navigation'
import { getImage, getImageDetailQueryKey } from '@/lib/api-images'
import type { ImageRecord } from '@/types/image'
import { ImageListQuickActionTabStopsContext } from './image-list-quick-action-context'
const ImageListGridLazy = lazy(async () => {
  const module = await import('./image-list-grid')
  return { default: module.ImageListGrid }
})

const ImageListMasonryLazy = lazy(async () => {
  const module = await import('./image-list-masonry')
  return { default: module.ImageListMasonry }
})
import type { ImageListActivateModifiers, ImageListProps } from './image-list-types'
import { useImageListColumnCount } from './use-image-list-column-count'
import { useImageListLoadMore } from './use-image-list-load-more'
import { useImageListDragOut } from './use-image-list-drag-out'
import { useImageListSelection } from './use-image-list-selection'

/** Match the id the grid/masonry cells use so selection, ranges, and select-all agree. */
function resolveImageListItemId(image: ImageRecord, getItemId?: (image: ImageRecord) => string) {
  return String(getItemId ? getItemId(image) : (image.composite_hash ?? image.id))
}

function ImageListFallback() {
  return <div className="min-h-[18rem] rounded-sm bg-fill animate-pulse" />
}

/** Render the reusable CoNAI image list using Virtuoso rendering + ViSelect selection. */
export function ImageList({
  items,
  resetKey,
  layout = 'masonry',
  activationMode = 'navigate',
  getItemHref,
  getItemId,
  selectable = false,
  forceSelectionMode = false,
  selectedIds = [],
  onSelectedIdsChange,
  hasMore = false,
  isLoadingMore = false,
  onLoadMore,
  minColumnWidth = 300,
  preferredColumnCount,
  columnGap: baseColumnGap = 24,
  rowGap: baseRowGap = 24,
  gridItemHeight = 280,
  className,
  scrollMode = 'window',
  viewportHeight,
  selectionAreaClass = 'image-list-selection-area',
  renderItemOverlay,
  renderItemPersistentOverlay,
  getItemMenu,
  touchMenuButton = false,
  showDefaultQuickActions = true,
  shouldBlurItemPreview,
  onPreviewIntent,
  modalAccessOptions,
  sequenceTotal,
  onItemDragStart,
}: ImageListProps) {
  const queryClient = useQueryClient()
  // Appearance image gap is set in px for the home gallery (default); every list scales its own gap by that ratio.
  const gapScale = (useGlobalAppearanceSettingsQuery().data?.imageListGap ?? DEFAULT_APPEARANCE_SETTINGS.imageListGap) / DEFAULT_APPEARANCE_SETTINGS.imageListGap
  const columnGap = Math.round(baseColumnGap * gapScale)
  const rowGap = Math.round(baseRowGap * gapScale)
  const navigate = useNavigate()
  const location = useLocation()
  const imageViewModal = useImageViewModal()
  const { canEditImages } = useImagePermissions()
  // The viewer modal (Enter on a tile) has both quick actions; its edit button needs edit rights. Navigating to the
  // detail page reaches edit but not the chat reference, and a non-activating list reaches neither.
  const viewerOpens = (activationMode === 'modal' || activationMode === 'modal-single') && Boolean(imageViewModal)
  const editViaViewer = (viewerOpens && canEditImages && modalAccessOptions?.allowEditAction !== false) || (activationMode === 'navigate' && Boolean(getItemHref))
  const quickActionTabStops = useMemo(() => ({ reference: !viewerOpens, edit: !editViaViewer }), [editViaViewer, viewerOpens])
  const modalNavigationSourceId = useId()
  const modalLoadMoreRequestKeyRef = useRef<string | null>(null)
  const [containerElement, setContainerElement] = useState<HTMLDivElement | null>(null)
  const [isDraggingSelection, setIsDraggingSelection] = useState(false)
  const selectionMode = selectable && (forceSelectionMode || selectedIds.length > 0)
  const canSelect = selectable && Boolean(onSelectedIdsChange)
  // Anchor for Shift+click ranges: the last tile toggled on its own.
  const selectionAnchorIdRef = useRef<string | null>(null)
  const itemIds = useMemo(() => items.map((item) => resolveImageListItemId(item, getItemId)), [getItemId, items])
  const itemIdIndex = useMemo(() => new Map(itemIds.map((itemId, index) => [itemId, index] as const)), [itemIds])
  const itemCompositeHashes = useMemo(
    () => items.map((item) => item.composite_hash).filter((value): value is string => typeof value === 'string' && value.length > 0),
    [items],
  )
  // Keep modal next-page sync from scanning large media lists on every active image change.
  const itemCompositeHashIndex = useMemo(
    () => new Map(itemCompositeHashes.map((compositeHash, index) => [compositeHash, index] as const)),
    [itemCompositeHashes],
  )
  const selectedIdSet = useMemo(() => new Set(selectedIds), [selectedIds])
  // Rebuild from primitives so callers passing a fresh object each render do not re-run modal sync.
  const sequenceTotalStatus = sequenceTotal?.status
  const sequenceTotalCount = sequenceTotal?.status === 'known' ? sequenceTotal.count : null
  const stableSequenceTotal = useMemo<ImageViewSequenceTotal | undefined>(() => {
    if (sequenceTotalStatus === 'known') {
      return { status: 'known', count: sequenceTotalCount ?? 0 }
    }

    return sequenceTotalStatus ? { status: sequenceTotalStatus } : undefined
  }, [sequenceTotalCount, sequenceTotalStatus])
  const resolvedColumnCount = useImageListColumnCount(containerElement, minColumnWidth, columnGap, preferredColumnCount)
  const loadMoreSentinelRef = useImageListLoadMore({
    hasMore: scrollMode === 'window' && hasMore,
    isLoadingMore,
    onLoadMore,
  })

  const handleEndReached = useCallback(() => {
    if (scrollMode !== 'container' || !hasMore || isLoadingMore || !onLoadMore) {
      return
    }

    void onLoadMore()
  }, [hasMore, isLoadingMore, onLoadMore, scrollMode])

  const selectionStateRef = useRef({ itemIdIndex, itemIds, onSelectedIdsChange, selectedIdSet, selectedIds })
  selectionStateRef.current = { itemIdIndex, itemIds, onSelectedIdsChange, selectedIdSet, selectedIds }

  /** Toggle one tile, or with Shift add every loaded tile between the anchor and it. */
  const handleToggleSelect = useCallback((_image: ImageRecord | null, imageId: string, modifiers?: ImageListActivateModifiers): void => {
    const { itemIdIndex: idIndex, itemIds: currentItemIds, onSelectedIdsChange: commit, selectedIdSet: currentSet, selectedIds: currentSelectedIds } = selectionStateRef.current
    if (!commit) {
      return
    }

    const anchorId = selectionAnchorIdRef.current
    const anchorIndex = modifiers?.shiftKey && anchorId !== null && currentSet.has(anchorId) ? idIndex.get(anchorId) : undefined
    const targetIndex = idIndex.get(imageId)
    if (anchorIndex !== undefined && targetIndex !== undefined) {
      const nextSelectedIds = [...currentSelectedIds]
      const nextSelectedIdSet = new Set(currentSelectedIds)
      const [start, end] = anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex]
      for (let index = start; index <= end; index += 1) {
        const rangeId = currentItemIds[index]
        if (!nextSelectedIdSet.has(rangeId)) {
          nextSelectedIdSet.add(rangeId)
          nextSelectedIds.push(rangeId)
        }
      }
      commit(nextSelectedIds)
      return
    }

    selectionAnchorIdRef.current = imageId
    commit(currentSet.has(imageId)
      ? currentSelectedIds.filter((selectedId) => selectedId !== imageId)
      : [...currentSelectedIds, imageId])
  }, [])

  const handleLongPressSelect = useCallback((imageId: string) => {
    handleToggleSelect(null, imageId)
  }, [handleToggleSelect])

  const { isDragArmed } = useImageListDragOut({ containerElement, onItemDragStart })

  const { shouldSuppressClick } = useImageListSelection({
    containerElement,
    selectable,
    selectedIds,
    onSelectedIdsChange,
    onDragStateChange: setIsDraggingSelection,
    selectionAreaClass,
    onLongPressSelect: handleLongPressSelect,
    isDragArmed,
  })

  // Esc clears the selection; Ctrl/Cmd+A selects every loaded tile. Both yield to text fields and open dialogs.
  const keyboardStateRef = useRef({ itemIds, selectedCount: selectedIds.length, onSelectedIdsChange })
  useEffect(() => {
    keyboardStateRef.current = { itemIds, selectedCount: selectedIds.length, onSelectedIdsChange }
  }, [itemIds, onSelectedIdsChange, selectedIds.length])

  useEffect(() => {
    if (!canSelect) {
      return
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isTypingTarget(event) || hasOpenDialog()) {
        return
      }

      const { itemIds: currentItemIds, selectedCount, onSelectedIdsChange: commit } = keyboardStateRef.current
      if (!commit) {
        return
      }

      if (event.key === 'Escape' && selectedCount > 0) {
        event.preventDefault()
        selectionAnchorIdRef.current = null
        commit([])
        return
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.code === 'KeyA' || event.key.toLowerCase() === 'a') && currentItemIds.length > 0) {
        event.preventDefault()
        commit(Array.from(new Set(currentItemIds)))
      }
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [canSelect])

  /** Handle item activation without forcing drag-preview rerender loops. */
  const handleActivate = useCallback(
    (image: ImageRecord, imageId: string, href?: string, modifiers?: ImageListActivateModifiers) => {
      if (shouldSuppressClick()) {
        return
      }

      // Shift+click starts or extends a selection even outside selection mode.
      if (canSelect && (selectionMode || modifiers?.shiftKey)) {
        handleToggleSelect(image, imageId, modifiers)
        return
      }

      if (activationMode === 'none') {
        return
      }

      if ((activationMode === 'modal' || activationMode === 'modal-single') && imageViewModal) {
        const modalCompositeHash = typeof image.composite_hash === 'string' && image.composite_hash.trim().length > 0
          ? image.composite_hash
          : null

        if (modalCompositeHash) {
          imageViewModal.openImageView(
            activationMode === 'modal'
              ? {
                  compositeHash: modalCompositeHash,
                  compositeHashes: itemCompositeHashes,
                  sourceId: modalNavigationSourceId,
                  sourceItems: items,
                  sequenceTotal: stableSequenceTotal,
                  sequenceHasMore: hasMore,
                  accessOptions: modalAccessOptions,
                }
              : {
                  compositeHash: modalCompositeHash,
                  accessOptions: modalAccessOptions,
                },
          )
          return
        }
      }

      if (href) {
        navigate(href, { state: prepareImageSourceState({ pathname: location.pathname, search: location.search }) })
      }
    },
    [activationMode, canSelect, handleToggleSelect, hasMore, imageViewModal, itemCompositeHashes, items, location.pathname, location.search, modalAccessOptions, modalNavigationSourceId, navigate, selectionMode, shouldSuppressClick, stableSequenceTotal],
  )

  const previewPrefetchTimerRef = useRef<number | null>(null)
  useEffect(() => () => {
    if (previewPrefetchTimerRef.current !== null) {
      window.clearTimeout(previewPrefetchTimerRef.current)
    }
  }, [])

  const handlePreviewIntent = useCallback((image: ImageRecord) => {
    onPreviewIntent?.(image)

    if (activationMode === 'none' || selectionMode || isDraggingSelection) {
      return
    }

    const compositeHash = typeof image.composite_hash === 'string' && image.composite_hash.trim().length > 0
      ? image.composite_hash
      : null

    if (!compositeHash) {
      return
    }

    if (previewPrefetchTimerRef.current !== null) {
      window.clearTimeout(previewPrefetchTimerRef.current)
    }
    previewPrefetchTimerRef.current = window.setTimeout(() => {
      previewPrefetchTimerRef.current = null
      void queryClient.prefetchQuery({
        queryKey: getImageDetailQueryKey(compositeHash, image),
        queryFn: ({ signal }) => getImage(compositeHash, { signal }, image),
        staleTime: 30_000,
      })
    }, 150)
  }, [activationMode, isDraggingSelection, onPreviewIntent, queryClient, selectionMode])

  const activeModalIndexInList = useMemo(() => {
    const activeCompositeHash = imageViewModal?.activeCompositeHash
    if (activationMode !== 'modal' || !activeCompositeHash) {
      return -1
    }

    return itemCompositeHashIndex.get(activeCompositeHash) ?? -1
  }, [activationMode, imageViewModal?.activeCompositeHash, itemCompositeHashIndex])

  useEffect(() => {
    if (activationMode !== 'modal' || !imageViewModal?.activeCompositeHash || activeModalIndexInList < 0) {
      return
    }

    imageViewModal.syncImageViewSequence({
      compositeHashes: itemCompositeHashes,
      sourceId: modalNavigationSourceId,
      sourceItems: items,
      sequenceTotal: stableSequenceTotal,
      sequenceHasMore: hasMore,
    })
  }, [activationMode, activeModalIndexInList, hasMore, imageViewModal, itemCompositeHashes, items, modalNavigationSourceId, stableSequenceTotal])

  useEffect(() => {
    if (activationMode !== 'modal') {
      modalLoadMoreRequestKeyRef.current = null
      return
    }

    const activeCompositeHash = imageViewModal?.activeCompositeHash
    if (!activeCompositeHash) {
      modalLoadMoreRequestKeyRef.current = null
      return
    }

    if (activeModalIndexInList < 0 || !hasMore || isLoadingMore || !onLoadMore) {
      return
    }

    const remainingItems = itemCompositeHashes.length - activeModalIndexInList - 1
    if (remainingItems > 8) {
      return
    }

    const requestKey = `${activeCompositeHash}:${itemCompositeHashes.length}`
    if (modalLoadMoreRequestKeyRef.current === requestKey) {
      return
    }

    modalLoadMoreRequestKeyRef.current = requestKey
    void onLoadMore()
  }, [activationMode, activeModalIndexInList, hasMore, imageViewModal?.activeCompositeHash, isLoadingMore, itemCompositeHashes.length, onLoadMore])

  const isCoarsePointer = useIsCoarsePointer()
  const getTouchMenu = touchMenuButton && isCoarsePointer ? getItemMenu : undefined
  const getPressedMenu = (event: MouseEvent<HTMLElement>) => {
    const tile = (event.target as Element).closest<HTMLElement>('.image-list-selectable')
    const index = itemIdIndex.get(tile?.dataset.imageId ?? '')
    return getItemMenu && index !== undefined ? getItemMenu(items[index]) : null
  }

  const list = (
    <div
      ref={setContainerElement}
      className={cn(
        'relative min-h-0 image-list-root',
        scrollMode === 'container' && 'flex h-full min-h-0 flex-1 flex-col overflow-hidden',
        className,
      )}
      onMouseDown={(event) => {
        if (selectionMode && !isDraggingSelection && event.target === event.currentTarget) {
          selectionAnchorIdRef.current = null
          onSelectedIdsChange?.([])
        }
      }}
    >
      <div className={cn(scrollMode === 'container' && 'flex min-h-0 flex-1 flex-col overflow-hidden')}>
        <ImageListQuickActionTabStopsContext.Provider value={quickActionTabStops}>
        <Suspense fallback={<ImageListFallback />}>
          {layout === 'grid' ? (
            <ImageListGridLazy
              key={`grid:${resetKey ?? 'stable'}`}
              items={items}
              selectedIdSet={selectedIdSet}
              getItemId={getItemId}
              selectionMode={selectionMode}
              minColumnWidth={minColumnWidth}
              columnCount={resolvedColumnCount}
              columnGap={columnGap}
              rowGap={rowGap}
              gridItemHeight={gridItemHeight}
              getItemHref={getItemHref}
              onActivate={handleActivate}
              selectable={canSelect}
              onToggleSelect={handleToggleSelect}
              scrollMode={scrollMode}
              viewportHeight={viewportHeight}
              onEndReached={handleEndReached}
              renderItemOverlay={renderItemOverlay}
              renderItemPersistentOverlay={renderItemPersistentOverlay}
              getTouchMenu={getTouchMenu}
              showDefaultQuickActions={showDefaultQuickActions}
              interactive={activationMode !== 'none' || selectionMode}
              shouldBlurItemPreview={shouldBlurItemPreview}
              onPreviewIntent={handlePreviewIntent}
            />
          ) : (
            <ImageListMasonryLazy
              key={`masonry:${resetKey ?? 'stable'}`}
              items={items}
              selectedIdSet={selectedIdSet}
              getItemId={getItemId}
              selectionMode={selectionMode}
              columnCount={resolvedColumnCount}
              columnGap={columnGap}
              rowGap={rowGap}
              getItemHref={getItemHref}
              onActivate={handleActivate}
              selectable={canSelect}
              onToggleSelect={handleToggleSelect}
              scrollMode={scrollMode}
              viewportHeight={viewportHeight}
              hasMore={hasMore}
              isLoadingMore={isLoadingMore}
              onEndReached={handleEndReached}
              renderItemOverlay={renderItemOverlay}
              renderItemPersistentOverlay={renderItemPersistentOverlay}
              getTouchMenu={getTouchMenu}
              showDefaultQuickActions={showDefaultQuickActions}
              interactive={activationMode !== 'none' || selectionMode}
              shouldBlurItemPreview={shouldBlurItemPreview}
              onPreviewIntent={handlePreviewIntent}
            />
          )}
        </Suspense>
        </ImageListQuickActionTabStopsContext.Provider>
      </div>

      {scrollMode === 'window' ? <div ref={loadMoreSentinelRef} className="h-px w-full" aria-hidden="true" /> : null}
    </div>
  )

  // One menu for the list: a menu per tile would cost every tile a menu root and its entries while scrolling.
  return getItemMenu ? <ActionContextMenu mouseOnly entries={getPressedMenu}>{list}</ActionContextMenu> : list
}

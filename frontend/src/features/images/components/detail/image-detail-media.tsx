import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type ReactNode, type SyntheticEvent as ReactSyntheticEvent } from 'react'
import { useI18n } from '@/i18n'
import type { ImageRecord } from '@/types/image'
import { getImagePreviewStateLabel, resolveImagePreviewState } from '@/features/images/components/image-preview-state'
import { ImagePreviewPlaceholder } from '@/features/images/components/image-preview-placeholder'
import { getImageListMediaKind } from '@/features/images/components/image-list/image-list-utils'
import { cn } from '@/lib/utils'
import {
  canToggleImageDetailRenderMode,
  getImageDetailRenderUrl,
  getNextImageDetailRenderMode,
  type ImageDetailRenderMode,
} from './image-detail-utils'
import { EnhancedVideoPlayer } from './enhanced-video-player'
import { ImageDetailMediaFrame } from './image-detail-media-frame'
import { ImageDetailMediaToolbar } from './image-detail-media-toolbar'
import { PromptRegionOverlay } from './prompt-region-overlay'
import { renderPixelPreviewSample } from './image-detail-pixel-preview'
import {
  getPixelPreviewProfile,
} from './image-detail-pixel-preview-utils'
import { ROTATION_STEP, ZOOM_STEP, useImageDetailMediaGestures } from './use-image-detail-media-gestures'
import { useImageDetailMediaPreferences, useImageDetailRenderModePreference } from './use-image-detail-media-preferences'
import { VideoEditTools } from './video-edit-tools'

interface ImageDetailMediaProps {
  image: ImageRecord
  renderUrl: string | null
  className?: string
  onPrimaryLoad?: () => void
  isRefreshing?: boolean
  defaultWheelZoomEnabled?: boolean
  /** Gives a video its edit tools (frame, trim, join); goes to the page of what they saved. */
  videoTools?: (to: string) => void
}

/** Render the main detail media using the correct element for image, GIF, or video files. */
export function ImageDetailMedia({ image, renderUrl, className, onPrimaryLoad, isRefreshing = false, defaultWheelZoomEnabled = false, videoTools }: ImageDetailMediaProps) {
  const { t } = useI18n()
  const { preferredRenderMode, updatePreferredRenderMode } = useImageDetailRenderModePreference()
  const mediaKind = getImageListMediaKind(image)
  const canToggleRenderMode = canToggleImageDetailRenderMode(image)
  const effectiveRenderUrl = canToggleRenderMode ? getImageDetailRenderUrl(image, preferredRenderMode) : renderUrl
  const previewState = resolveImagePreviewState({
    image,
    hasPreviewUrl: Boolean(effectiveRenderUrl),
  })
  // Kept here, so the stage of a failed picture unmounts and the next picture's measures itself again.
  const [failedUrl, setFailedUrl] = useState<string | null>(null)
  useEffect(() => {
    setFailedUrl(null)
  }, [effectiveRenderUrl])

  if (!effectiveRenderUrl) {
    return (
      <ImagePreviewPlaceholder
        label={getImagePreviewStateLabel(previewState, t('images.components.image.preview.state.no.preview'), {
          empty: t('images.components.image.preview.state.no.preview'),
          processing: t('images.components.image.preview.state.active'),
          failed: t('images.components.image.preview.state.failed'),
          unavailable: t('images.components.image.preview.state.unavailable'),
        })}
        className="min-h-[20rem] rounded-sm border border-dashed border-border/70 bg-surface-low text-sm text-muted-foreground"
      />
    )
  }

  if (failedUrl === effectiveRenderUrl) {
    return <ImageDetailMediaFallback image={image} />
  }

  const handleRenderError = () => setFailedUrl(effectiveRenderUrl)
  const altText = image.composite_hash || String(image.id)
  const mediaClassName = className ?? 'max-h-[80vh] max-w-full w-auto object-contain'

  const handleToggleRenderMode = () => {
    const nextMode = getNextImageDetailRenderMode(preferredRenderMode)
    updatePreferredRenderMode(nextMode)
  }

  if (mediaKind === 'video') {
    // Library videos were read when they were added; a 파일함 file may be anything under a video's name.
    return <StableDetailVideo key={image.composite_hash || String(image.id)} renderUrl={effectiveRenderUrl} className={mediaClassName} isRefreshing={isRefreshing} onError={image.stored_file_id ? handleRenderError : undefined} tools={videoTools ? (video) => <VideoEditTools image={image} video={video} openPage={videoTools} /> : undefined} />
  }

  return (
    <InteractiveImageDetailMedia
      image={image}
      renderUrl={effectiveRenderUrl}
      altText={altText}
      className={mediaClassName}
      renderMode={preferredRenderMode}
      canToggleRenderMode={canToggleRenderMode}
      onToggleRenderMode={handleToggleRenderMode}
      canUsePixelPreview
      defaultWheelZoomEnabled={defaultWheelZoomEnabled}
      onPrimaryLoad={onPrimaryLoad}
      onRenderError={handleRenderError}
    />
  )
}

/** A metadata refresh may offer an optimized copy; keep this viewing session on its original source. */
function StableDetailVideo({ renderUrl, className, isRefreshing, onError, tools }: { renderUrl: string; className: string; isRefreshing: boolean; onError?: () => void; tools?: (video: HTMLVideoElement) => ReactNode }) {
  const { t } = useI18n()
  const [video, setVideo] = useState<HTMLVideoElement | null>(null)
  // Resolve the latest copy once when opening, then keep every range request on that copy.
  const [sessionUrl, setSessionUrl] = useState<string | null>(() => isRefreshing ? null : renderUrl)
  useEffect(() => {
    if (!sessionUrl && !isRefreshing) setSessionUrl(renderUrl)
  }, [isRefreshing, renderUrl, sessionUrl])
  if (!sessionUrl) return <ImagePreviewPlaceholder label={t({ ko: '영상 불러오는 중', en: 'Loading video' })} className={className} />
  return <EnhancedVideoPlayer renderUrl={sessionUrl} className={className} loop autoPlay onError={onError} onVideoElement={setVideo}>{video ? tools?.(video) : null}</EnhancedVideoPlayer>
}

function ImageDetailMediaFallback({ image }: { image: ImageRecord }) {
  const { t } = useI18n()
  const previewState = resolveImagePreviewState({
    image,
    hasPreviewUrl: Boolean(image.thumbnail_url || image.image_url),
    hasPreviewError: true,
  })

  return <ImagePreviewPlaceholder label={image.stored_file_id ? t({ ko: '미리 볼 수 없는 파일이야', en: 'No preview for this file' }) : getImagePreviewStateLabel(previewState)} className="min-h-[20rem] rounded-sm border border-dashed border-border/70 bg-surface-low text-sm text-muted-foreground" />
}

function InteractiveImageDetailMedia({
  image,
  renderUrl,
  altText,
  className,
  renderMode,
  canToggleRenderMode,
  onToggleRenderMode,
  canUsePixelPreview,
  defaultWheelZoomEnabled,
  onPrimaryLoad,
  onRenderError,
}: {
  image: ImageRecord
  renderUrl: string
  altText: string
  className: string
  renderMode: ImageDetailRenderMode
  canToggleRenderMode: boolean
  onToggleRenderMode: () => void
  canUsePixelPreview: boolean
  defaultWheelZoomEnabled: boolean
  onPrimaryLoad?: () => void
  onRenderError: () => void
}) {
  const { t } = useI18n()
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const handleRenderError = useEffectEvent(onRenderError)

  const {
    isControlsCollapsed,
    isPixelPreviewEnabled,
    isPixelPreviewPanelOpen,
    isWheelZoomEnabled,
    pixelPreviewMode,
    pixelPreviewSettings,
    setIsPixelPreviewPanelOpen,
    setPixelPreviewModeAndPersist,
    toggleControlsCollapsed,
    togglePixelPreviewEnabled,
    toggleWheelZoomEnabled,
    updatePixelPreviewSettings,
  } = useImageDetailMediaPreferences({ defaultWheelZoomEnabled })
  const {
    canZoomIn,
    canZoomOut,
    finishPointerInteraction,
    fittedMediaSize,
    handleDoubleClick,
    handlePointerDown,
    handlePointerMove,
    isDefaultView,
    isGestureActive,
    isPannable,
    mediaFitFrameStyle,
    offset,
    recordNaturalMediaSize,
    resetView,
    rotateBy,
    rotation,
    scale,
    transformSummary,
    viewportRef,
    zoomBy,
  } = useImageDetailMediaGestures({ isWheelZoomEnabled, renderUrl })
  const [isPixelPreviewReady, setIsPixelPreviewReady] = useState(false)
  const pixelPreviewProfile = useMemo(() => getPixelPreviewProfile(pixelPreviewMode, pixelPreviewSettings), [pixelPreviewMode, pixelPreviewSettings])
  const activePixelPreviewSettings = pixelPreviewProfile ?? pixelPreviewSettings
  const shouldRenderPixelPreview = canUsePixelPreview && pixelPreviewProfile !== null

  useEffect(() => {
    setIsPixelPreviewReady(false)
    if (!shouldRenderPixelPreview || !pixelPreviewProfile) return

    const controller = new AbortController()
    renderPixelPreviewSample(renderUrl, pixelPreviewProfile, controller.signal)
      .then((sample) => {
        try {
          if (controller.signal.aborted) return
          const canvas = canvasRef.current
          const context = canvas?.getContext('2d')
          if (!canvas || !context) {
            handleRenderError()
            return
          }
          // CSS scales the bounded bitmap to the original image's fitted frame.
          canvas.width = sample.canvas.width
          canvas.height = sample.canvas.height
          context.drawImage(sample.canvas, 0, 0)
          setIsPixelPreviewReady(true)
          onPrimaryLoad?.()
        } finally {
          sample.canvas.width = sample.canvas.height = 0
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) handleRenderError()
      })
    return () => controller.abort()
  }, [onPrimaryLoad, pixelPreviewProfile, renderUrl, shouldRenderPixelPreview])

  const handlePrimaryImageLoad = useCallback((event: ReactSyntheticEvent<HTMLImageElement>) => {
    recordNaturalMediaSize(event.currentTarget)
    onPrimaryLoad?.()
  }, [onPrimaryLoad, recordNaturalMediaSize])

  return (
    <div className="relative isolate flex h-full w-full items-center justify-center overflow-hidden">
      <ImageDetailMediaToolbar
        canToggleRenderMode={canToggleRenderMode}
        canUsePixelPreview={canUsePixelPreview}
        canZoomIn={canZoomIn}
        canZoomOut={canZoomOut}
        isControlsCollapsed={isControlsCollapsed}
        isDefaultView={isDefaultView}
        isPixelPreviewEnabled={isPixelPreviewEnabled}
        isPixelPreviewPanelOpen={isPixelPreviewPanelOpen}
        isWheelZoomEnabled={isWheelZoomEnabled}
        activePixelPreviewSettings={activePixelPreviewSettings}
        pixelPreviewMode={pixelPreviewMode}
        renderMode={renderMode}
        transformSummary={transformSummary}
        onResetView={resetView}
        onRotateLeft={() => rotateBy(-ROTATION_STEP)}
        onRotateRight={() => rotateBy(ROTATION_STEP)}
        onSetPixelPreviewMode={setPixelPreviewModeAndPersist}
        onToggleControlsCollapsed={toggleControlsCollapsed}
        onTogglePixelPreviewEnabled={togglePixelPreviewEnabled}
        onToggleRenderMode={onToggleRenderMode}
        onTogglePixelPreviewPanel={() => setIsPixelPreviewPanelOpen((current) => !current)}
        onToggleWheelZoomEnabled={toggleWheelZoomEnabled}
        onUpdatePixelPreviewSettings={updatePixelPreviewSettings}
        onZoomIn={() => zoomBy(ZOOM_STEP)}
        onZoomOut={() => zoomBy(-ZOOM_STEP)}
      />

      <div
        ref={viewportRef}
        className={cn(
          'relative z-0 flex h-full w-full items-center justify-center overflow-hidden select-none',
          isPannable ? 'cursor-grab active:cursor-grabbing' : isWheelZoomEnabled ? 'cursor-zoom-in' : 'cursor-default',
        )}
        style={{ touchAction: isWheelZoomEnabled || isPannable ? 'none' : 'pan-y', overscrollBehavior: isWheelZoomEnabled ? 'contain' : 'auto' }}
        onDoubleClick={handleDoubleClick}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishPointerInteraction}
        onPointerCancel={finishPointerInteraction}
      >
        <div
          className={cn('inline-flex will-change-transform', !fittedMediaSize && 'max-h-full max-w-full', !isGestureActive && 'transition-transform duration-150 ease-out')}
          style={{
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale}) rotate(${rotation}deg)`,
            transformOrigin: 'center center',
          }}
        >
          <ImageDetailMediaFrame
            altText={altText}
            canvasRef={canvasRef}
            className={className}
            fittedMediaSize={fittedMediaSize}
            mediaFitFrameStyle={mediaFitFrameStyle}
            renderUrl={renderUrl}
            shouldRenderPixelPreview={shouldRenderPixelPreview}
            isPixelPreviewReady={isPixelPreviewReady}
            applyingLabel={t({ ko: '적용 중', en: 'Applying' })}
            overlay={<PromptRegionOverlay image={image} />}
            onPrimaryImageLoad={handlePrimaryImageLoad}
            onRenderError={onRenderError}
          />
        </div>
      </div>
    </div>
  )
}

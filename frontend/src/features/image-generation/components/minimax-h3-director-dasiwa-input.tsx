import { useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react'
import { applyMiniMaxDirectorResolutionBounds } from '@conai/shared'
import { Copy, Film, ImageIcon, ImagePlus, Link2, Music2, Plus, RotateCcw } from 'lucide-react'
import { SegmentedControl } from '@/components/common/segmented-control'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure-button'
import { IconButton } from '@/components/ui/icon-button'
import { Inset } from '@/components/ui/inset'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { Panel } from '@/components/ui/panel'
import { Select } from '@/components/ui/select'
import { Text } from '@/components/ui/text'
import { Textarea } from '@/components/ui/textarea'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import {
  deleteWorkflowInputAsset,
  uploadWorkflowInputAsset,
  workflowInputFileInfo,
  type WorkflowInputAssetRef,
} from '@/lib/api-workflow-input-assets'
import type { WorkflowNodeNumericBounds } from '@/lib/api-image-generation-types'
import { copyTextToClipboard } from '@/lib/clipboard'
import { isFromOwnDom } from '@/lib/portal-events'
import { cn } from '@/lib/utils'
import { Field } from '@/components/ui/field'
import {
  buildMiniMaxH3DirectorAssetUrl,
  createMiniMaxH3DirectorItemId,
  createMiniMaxH3DirectorBuilderState,
  getMiniMaxH3DirectorActiveItems,
  hasMiniMaxH3DirectorBuilderContent,
  inferMiniMaxH3DirectorMediaType,
  isMiniMaxH3DirectorInputLink,
  isWorkflowInputAssetRef,
  MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS,
  MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS,
  MINIMAX_H3_DIRECTOR_FRAME_RATE_MAX,
  MINIMAX_H3_DIRECTOR_FRAME_RATE_MIN,
  MINIMAX_H3_DIRECTOR_MODES,
  MINIMAX_H3_DIRECTOR_VISIBLE_FIELDS,
  resolveMiniMaxH3DirectorCanvas,
  validateMiniMaxH3DirectorNodeValue,
  type MiniMaxH3DirectorAssetRef,
  type MiniMaxH3DirectorBuilderState,
  type MiniMaxH3DirectorGraphInputKey,
  type MiniMaxH3DirectorMediaType,
  type MiniMaxH3DirectorMode,
  type MiniMaxH3DirectorTimeline,
  type MiniMaxH3DirectorTimelineItem,
  type MiniMaxH3DirectorVideoMode,
  type MiniMaxH3DirectorVisibleField,
} from './minimax-h3-director-dasiwa-utils'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { ImageAttachmentPickerButton, selectedImageToFile } from './image-attachment-picker'
import { MiniMaxH3DirectorMediaCard } from './minimax-h3-director-media-card'
import { MiniMaxH3DirectorPostprocessPanel } from './minimax-h3-director-postprocess-panel'
import { MiniMaxH3DirectorPromptBuilder } from './minimax-h3-director-prompt-builder'
import { MiniMaxH3DirectorResolutionPanel } from './minimax-h3-director-resolution-panel'
import { MiniMaxH3DirectorPackPanel } from './minimax-h3-director-pack-panel'
import { MiniMaxH3DirectorRefModPanel } from './minimax-h3-director-refmod-panel'
import {
  countMiniMaxDirectorFreePlaces, fitsMiniMaxDirectorMedia, getMiniMaxDirectorFreeSlot, getMiniMaxDirectorMediaLane as getMediaLane,
  hasMiniMaxDirectorAudio, retargetMiniMaxDirectorVideo, sortMiniMaxDirectorMedia,
  type MiniMaxDirectorMediaLane as MediaLane,
} from './minimax-h3-director-media'
import { probeMediaDimensions, probeMediaDuration } from './minimax-h3-director-media-probe'
import { applyMiniMaxH3DirectorModeTimeline, patchMiniMaxH3DirectorValue, readMiniMaxH3DirectorState } from './minimax-h3-director-node-state'
import { WorkflowMediaPickModal } from './workflow-media-pick-modal'

type MiniMaxH3DirectorDasiwaInputProps = {
  value: Record<string, unknown>
  visibleFields?: string[]
  hiddenControls?: string[]
  numericBounds?: WorkflowNodeNumericBounds
  /** Explicitly selected ComfyUI server whose RefMod library should be offered. */
  comfyServerId?: number
  /** The workflow only saves a RefMod (DaSiWa export node): no model connection is needed. */
  refModExportOnly?: boolean
  /** The surrounding form already lists the Director's validation issues, so the inner list is left out. */
  issuesShownByHost?: boolean
  /** Images are picked with the in-app picker (library, save folder) instead of a plain file upload. */
  allowBrowse?: boolean
  onChange: (value: Record<string, unknown>) => void
  renderInputPort?: (inputKey: MiniMaxH3DirectorGraphInputKey) => ReactNode
}

function formatMediaTypeLabel(type: MiniMaxH3DirectorMediaType, index: number) {
  if (type === 'image') return `Picture ${index}`
  if (type === 'video') return `Video ${index}`
  return `Audio ${index}`
}

/** Render DaSiWa MiniMax H3 Director inputs as a CoNAI-native reference board. */
export function MiniMaxH3DirectorDasiwaInput({ value, visibleFields, hiddenControls, numericBounds, comfyServerId, refModExportOnly = false, issuesShownByHost = false, allowBrowse = false, onChange, renderInputPort }: MiniMaxH3DirectorDasiwaInputProps) {
  const { t } = useI18n()
  const visualInputRef = useRef<HTMLInputElement>(null)
  const videoInputRef = useRef<HTMLInputElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)
  const replacementInputRef = useRef<HTMLInputElement>(null)
  const requestedFrameSlotRef = useRef<number | null>(null)
  const [menuItemId, setMenuItemId] = useState<string | null>(null)
  const [replacementItemId, setReplacementItemId] = useState<string | null>(null)
  // The in-app picker's target: a frame slot (or the next free place) for a new image, or the image to replace.
  const [imageBrowse, setImageBrowse] = useState<{ slot: number | null; itemId?: string } | null>(null)
  // The attach window's target: a new video or audio reference, or the one to replace.
  const [mediaPick, setMediaPick] = useState<{ kind: 'video' | 'audio'; itemId?: string } | null>(null)
  const { canAttach, canBrowseLibrary, canPick } = useAttachAccess()
  const canPickImages = allowBrowse ? canPick : canAttach
  const [sortingItemId, setSortingItemId] = useState<string | null>(null)
  const [selectedLane, setSelectedLane] = useState<MediaLane>('image')
  const [status, setStatus] = useState<string | null>(null)
  const [isUploading, setIsUploading] = useState(false)
  // The graph renders this editor to learn which input ports exist, so its settings must be mounted there.
  const [settingsOpen, setSettingsOpen] = useState(Boolean(renderInputPort))
  const directorState = useMemo(() => readMiniMaxH3DirectorState(value, numericBounds), [value, numericBounds])
  const { nodeValue, mode, timeline, resolution, postprocess, promptValue, builderMode, builderDuration, builderState } = directorState
  const boundsError = directorState.boundsError
  const resolvedCanvas = resolveMiniMaxH3DirectorCanvas(timeline, resolution)
  const widthValue = isMiniMaxH3DirectorInputLink(nodeValue.width) ? '' : String(nodeValue.width)
  const heightValue = isMiniMaxH3DirectorInputLink(nodeValue.height) ? '' : String(nodeValue.height)
  const durationValue = isMiniMaxH3DirectorInputLink(nodeValue.duration) ? '' : String(nodeValue.duration)
  const frameRateValue = isMiniMaxH3DirectorInputLink(nodeValue.frame_rate) ? '' : String(nodeValue.frame_rate)
  const refImageSizeValue = isMiniMaxH3DirectorInputLink(nodeValue.ref_image_size) ? '' : nodeValue.ref_image_size
  const visibleFieldSet = useMemo(
    () => new Set<MiniMaxH3DirectorVisibleField>(
      visibleFields == null
        ? MINIMAX_H3_DIRECTOR_VISIBLE_FIELDS
        : visibleFields.filter((field): field is MiniMaxH3DirectorVisibleField => MINIMAX_H3_DIRECTOR_VISIBLE_FIELDS.includes(field as MiniMaxH3DirectorVisibleField)),
    ),
    [visibleFields],
  )
  const isFieldVisible = (field: MiniMaxH3DirectorVisibleField) => visibleFieldSet.has(field)
  const assets = directorState.assetRefs
  const activeItems = timeline.items.filter((item) => item.enabled !== false)
  const displayedItems = sortMiniMaxDirectorMedia(getMiniMaxH3DirectorActiveItems(nodeValue))
  const visualItems = displayedItems.filter((item) => item.type === 'image')
  const videoItems = displayedItems.filter((item) => getMediaLane(item) === 'video')
  const audioItems = mode === null || mode === 'REF2VA' ? displayedItems.filter(hasMiniMaxDirectorAudio) : []
  const issues = useMemo(() => validateMiniMaxH3DirectorNodeValue(value, { refModExportOnly }), [refModExportOnly, value])
  const issueItemIds = useMemo(() => new Set(issues.flatMap((issue) => issue.itemId ? [issue.itemId] : [])), [issues])
  const invalidFields = useMemo(() => new Set(issues.flatMap((issue) => issue.field ? [issue.field] : [])), [issues])

  const emit = (
    inputPatch: Record<string, unknown>,
    nextTimeline?: MiniMaxH3DirectorTimeline,
    nextAssets = assets,
    nextBuilderState?: MiniMaxH3DirectorBuilderState,
  ) => {
    try {
      onChange(patchMiniMaxH3DirectorValue(directorState, numericBounds, inputPatch, nextTimeline, nextAssets, nextBuilderState))
      return true
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error))
      return false
    }
  }

  const updateBuilderState = (nextBuilderState: MiniMaxH3DirectorBuilderState) => {
    emit({}, undefined, assets, nextBuilderState)
  }

  const updateResolution = (nextResolution: typeof resolution) => {
    emit({}, { ...timeline, resolution: nextResolution })
  }

  const updatePostprocess = (nextPostprocess: typeof postprocess) => {
    emit({}, { ...timeline, postprocess: nextPostprocess })
  }

  const updateRefmods = (refmods: NonNullable<MiniMaxH3DirectorTimeline['refmods']>) => {
    emit({}, { ...timeline, refmods })
  }

  const changeMode = (nextMode: MiniMaxH3DirectorMode) => {
    if (nextMode !== 'REF2VA') setSelectedLane('image')
    emit(
      { mode: nextMode },
      applyMiniMaxH3DirectorModeTimeline(timeline, mode, nextMode),
      assets,
      { ...builderState, mode: nextMode, version: nextMode === 'REF2VA' ? 2 : 1 },
    )
  }


  // Only input uploads are deleted here; a RefMod entry's own files go when the entry is saved without them.
  const cleanupAssets = (removableAssets: MiniMaxH3DirectorAssetRef[]) => {
    void Promise.all(removableAssets.filter(isWorkflowInputAssetRef).map((asset) => deleteWorkflowInputAsset(asset.id))).catch((error) => {
      setStatus(error instanceof Error ? error.message : t({ ko: '일부 미디어 자산 정리에 실패했어.', en: 'Failed to clean up some media assets.' }))
    })
  }

  const updateTimelineItem = (itemId: string, patch: Partial<MiniMaxH3DirectorTimelineItem>) => {
    emit({}, {
      ...timeline,
      items: timeline.items.map((item) => item.id === itemId ? { ...item, ...patch } : item),
    })
  }

  const changeVideoMode = (item: MiniMaxH3DirectorTimelineItem, videoMode: MiniMaxH3DirectorVideoMode) => {
    const next = retargetMiniMaxDirectorVideo(timeline.items, item, videoMode)
    if (!next) {
      setStatus(t({ ko: '영상이나 오디오 참조 슬롯이 가득 찼어.', en: 'The video or audio reference slots are full.' }))
      return
    }
    emit({}, { ...timeline, items: timeline.items.map((candidate) => candidate.id === item.id ? next : candidate) })
  }

  const removeTimelineItems = (itemIds: Set<string>) => {
    if (itemIds.size === 0) return
    const removableAssets = Array.from(itemIds).flatMap((itemId) => assets[itemId] ? [assets[itemId]] : [])
    const nextAssets = { ...assets }
    for (const itemId of itemIds) delete nextAssets[itemId]
    emit({}, {
      ...timeline,
      items: timeline.items.filter((item) => !itemIds.has(item.id)),
    }, nextAssets)
    setMenuItemId(null)
    cleanupAssets(removableAssets)
  }

  const removeTimelineItem = (itemId: string) => removeTimelineItems(new Set([itemId]))

  const clearLane = (lane: MediaLane) => {
    if (lane === 'audio') {
      const removedIds = new Set(timeline.items.filter((item) => getMediaLane(item) === 'audio').map((item) => item.id))
      const nextAssets = { ...assets }
      const removedAssets = [...removedIds].flatMap((id) => assets[id] ? [assets[id]] : [])
      for (const id of removedIds) delete nextAssets[id]
      const items = timeline.items.filter((item) => !removedIds.has(item.id)).map((item) => {
        if (!hasMiniMaxDirectorAudio(item)) return item
        const next: MiniMaxH3DirectorTimelineItem = { ...item, media_mode: 'video' }
        delete next.audioSlot
        delete next.audio
        return next
      })
      emit({}, { ...timeline, items }, nextAssets)
      setMenuItemId(null)
      cleanupAssets(removedAssets)
      return
    }
    removeTimelineItems(new Set(timeline.items.filter((item) => getMediaLane(item) === lane).map((item) => item.id)))
  }

  const clearTimeline = () => {
    const clearMedia = isFieldVisible('timeline_data')
    const removableAssets = clearMedia ? Object.values(assets) : []
    setMenuItemId(null)
    emit(
      isFieldVisible('prompt') ? { prompt: '' } : {},
      clearMedia ? { ...timeline, items: [], prompt_blocks: [] } : undefined,
      clearMedia ? {} : assets,
      isFieldVisible('prompt') ? createMiniMaxH3DirectorBuilderState(builderMode, builderDuration) : undefined,
    )
    cleanupAssets(removableAssets)
  }

  const canAcceptFile = (type: MiniMaxH3DirectorMediaType, items: MiniMaxH3DirectorTimelineItem[], lane: MediaLane) => {
    if (mode && mode !== 'REF2VA') {
      if (mode === 'T2VA' || type !== 'image') return false
      const frameSlots = mode === 'I2VA' || mode === 'Image Inpaint' ? [0] : mode === 'L2VA' ? [1] : [0, 1]
      const occupiedSlots = new Set(items.filter((item) => item.enabled !== false && item.type === 'image').map((item) => item.slot))
      return frameSlots.some((slot) => !occupiedSlots.has(slot))
    }

    return fitsMiniMaxDirectorMedia([...items, { type, enabled: true, media_mode: lane === 'audio' ? 'audio' : 'video' } as MiniMaxH3DirectorTimelineItem])
  }

  const referenceLimitReached = t({ ko: 'REF2VA 참조 개수 제한에 도달했어.', en: 'The REF2VA reference limit has been reached.' })

  const validateFileForLane = (file: Pick<File, 'name' | 'type'>, lane: MediaLane) => {
    const type = inferMiniMaxH3DirectorMediaType(file)
    const laneMatches = type === lane || (lane === 'audio' && type === 'video')
    if (!type || !laneMatches || (mode && mode !== 'REF2VA' && type !== 'image') || mode === 'T2VA') {
      setStatus(mode && mode !== 'REF2VA'
        ? t({ ko: '선택한 기본 모드에는 지정된 이미지 프레임만 사용할 수 있어.', en: 'The selected base mode accepts only its designated image frame.' })
        : t({ ko: '선택한 레인에 맞는 미디어 파일을 골라줘.', en: 'Choose media that matches the selected lane.' }))
      return null
    }
    return type
  }

  /** The person's own files are uploaded; a picked reference is already a copy in the input store. */
  const handleFiles = async (files: Array<File | WorkflowInputAssetRef>, lane: MediaLane, requestedFrameSlot?: number | null) => {
    const stored = files.filter(isWorkflowInputAssetRef)
    if (files.length === 0 || isUploading) { cleanupAssets(stored); return }

    setIsUploading(true)
    let nextTimeline: MiniMaxH3DirectorTimeline = { ...timeline, items: [...timeline.items] }
    const nextAssets = { ...assets }
    let hasChanges = false

    try {
      for (const file of files) {
        const info = workflowInputFileInfo(file)
        const type = validateFileForLane(info, lane)
        if (!type) continue
        if (!canAcceptFile(type, nextTimeline.items, lane)) {
          setStatus(mode && mode !== 'REF2VA'
            ? t({ ko: '선택한 모드의 프레임 슬롯이 이미 찼어.', en: 'The selected mode frame slots are already full.' })
            : referenceLimitReached)
          continue
        }

        const source = file instanceof File ? file : buildMiniMaxH3DirectorAssetUrl(file)
        const [sourceDuration, dimensions] = await Promise.all([
          probeMediaDuration(source, type),
          probeMediaDimensions(source, type),
        ])
        if (type !== 'image' && (sourceDuration === null || sourceDuration < 2)) {
          setStatus(t({ ko: '{name}: 영상·오디오는 최소 2초여야 해.', en: '{name}: Video and audio must be at least two seconds.' }, { name: info.name }))
          continue
        }

        let asset = file
        if (asset instanceof File) {
          setStatus(t({ ko: '{name} 업로드 중…', en: 'Uploading {name}…' }, { name: info.name }))
          asset = await uploadWorkflowInputAsset(asset)
          stored.push(asset)
        }
        const id = createMiniMaxH3DirectorItemId(type)
        const occupiedImageSlots = new Set(nextTimeline.items.filter((item) => item.enabled !== false && item.type === 'image').map((item) => item.slot))
        const availableFrameSlots = mode === 'L2VA' ? [1] : mode === 'I2VA' || mode === 'Image Inpaint' ? [0] : [0, 1]
        const requestedSlot = requestedFrameSlot != null
          && availableFrameSlots.includes(requestedFrameSlot)
          && !occupiedImageSlots.has(requestedFrameSlot)
          ? requestedFrameSlot
          : null
        const slot = mode && mode !== 'REF2VA'
          ? requestedSlot ?? availableFrameSlots.find((candidate) => !occupiedImageSlots.has(candidate)) ?? null
          : getMiniMaxDirectorFreeSlot(nextTimeline.items, lane)
        if (slot === null) {
          setStatus(t({ ko: '선택한 레인에 빈 슬롯이 없어.', en: 'There is no free slot in the selected lane.' }))
          continue
        }

        const duration = sourceDuration === null ? 1 : Math.min(sourceDuration, 15)
        const item: MiniMaxH3DirectorTimelineItem = {
          id,
          type,
          value: asset.fileName,
          enabled: true,
          order: nextTimeline.items.length,
          slot,
          start: slot,
          duration,
          ...(dimensions ?? {}),
          ...(sourceDuration !== null ? { source_duration: sourceDuration } : {}),
          ...(type === 'video' ? { media_mode: lane === 'audio' ? 'audio' as const : 'video' as const } : {}),
          ...(type === 'video' || type === 'audio' ? { trim_start: 0, trim_end: duration } : {}),
        }
        nextTimeline = { ...nextTimeline, items: [...nextTimeline.items, item] }
        nextAssets[id] = asset
        hasChanges = true
        setStatus(sourceDuration !== null && sourceDuration > 15
          ? t({ ko: '{name}을 추가하고 처음 15초로 잘랐어.', en: 'Added {name} and cropped it to the first 15 seconds.' }, { name: info.name })
          : t({ ko: '{name}을 추가했어.', en: 'Added {name}.' }, { name: info.name }))
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : t({ ko: '미디어 업로드에 실패했어.', en: 'Media upload failed.' }))
    } finally {
      const kept = new Set(hasChanges && emit({}, nextTimeline, nextAssets) ? Object.values(nextAssets) : [])
      cleanupAssets(stored.filter((asset) => !kept.has(asset)))
      setIsUploading(false)
    }
  }

  const replaceTimelineItem = async (itemId: string, file: File | WorkflowInputAssetRef) => {
    const currentItem = timeline.items.find((item) => item.id === itemId)
    let unused = file instanceof File ? [] : [file]
    if (!currentItem || isUploading) { cleanupAssets(unused); return }
    const lane = getMediaLane(currentItem)
    const info = workflowInputFileInfo(file)
    const type = validateFileForLane(info, lane)
    if (!type) { cleanupAssets(unused); return }

    setIsUploading(true)
    try {
      const source = file instanceof File ? file : buildMiniMaxH3DirectorAssetUrl(file)
      const [sourceDuration, dimensions] = await Promise.all([
        probeMediaDuration(source, type),
        probeMediaDimensions(source, type),
      ])
      if (type !== 'image' && (sourceDuration === null || sourceDuration < 2)) {
        setStatus(t({ ko: '{name}: 영상·오디오는 최소 2초여야 해.', en: '{name}: Video and audio must be at least two seconds.' }, { name: info.name }))
        return
      }

      let asset = file
      if (asset instanceof File) {
        setStatus(t({ ko: '{name} 교체 업로드 중…', en: 'Uploading replacement {name}…' }, { name: info.name }))
        asset = await uploadWorkflowInputAsset(asset)
        unused = [asset]
      }
      const duration = sourceDuration === null ? 1 : Math.min(sourceDuration, 15)
      const stableItem = { ...currentItem }
      delete stableItem.source_duration
      delete stableItem.trim_start
      delete stableItem.trim_end
      delete stableItem.media_mode
      delete stableItem.waveform_peaks
      delete stableItem.source_width
      delete stableItem.source_height
      const nextItem: MiniMaxH3DirectorTimelineItem = {
        ...stableItem,
        type,
        value: asset.fileName,
        duration,
        ...(dimensions ?? {}),
        ...(sourceDuration !== null ? { source_duration: sourceDuration } : {}),
        ...(type === 'video' ? { media_mode: currentItem.type === 'video' ? currentItem.media_mode ?? 'video' : lane === 'audio' ? 'audio' : 'video', trim_start: 0, trim_end: duration } : {}),
        ...(type === 'audio' ? { trim_start: 0, trim_end: duration } : {}),
      }
      const previousAsset = assets[itemId]
      if (!emit({}, {
        ...timeline,
        items: timeline.items.map((item) => item.id === itemId ? nextItem : item),
      }, { ...assets, [itemId]: asset })) return
      unused = []
      setMenuItemId(null)
      setStatus(t({ ko: '{name}(으)로 교체했어.', en: 'Replaced with {name}.' }, { name: info.name }))
      if (previousAsset) cleanupAssets([previousAsset])
    } catch (error) {
      setStatus(error instanceof Error ? error.message : t({ ko: '미디어 교체에 실패했어.', en: 'Failed to replace media.' }))
    } finally {
      cleanupAssets(unused)
      setIsUploading(false)
    }
  }

  /** The person's own files (dropped, pasted or chosen here) need the attach right; a library pick comes in as a file too. */
  const handleOwnFiles = (files: File[], lane: MediaLane, requestedFrameSlot?: number | null) => {
    if (canAttach) void handleFiles(files, lane, requestedFrameSlot)
  }

  const handleLaneDrop = (event: DragEvent<HTMLElement>, lane: MediaLane, requestedFrameSlot?: number | null) => {
    event.preventDefault()
    handleOwnFiles(Array.from(event.dataTransfer.files), lane, requestedFrameSlot)
  }

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    // A paste inside the Pack or prompt modals bubbles here through React; it belongs to that modal, not the timeline.
    if (!isFromOwnDom(event)) return
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
    const files = Array.from(event.clipboardData.files)
    if (files.length === 0) {
      for (const item of Array.from(event.clipboardData.items)) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (files.length === 0 || !canAttach) return

    event.preventDefault()
    event.stopPropagation()
    const selectedItem = menuItemId ? timeline.items.find((item) => item.id === menuItemId) : null
    if (selectedItem) {
      const replacement = files.find((file) => {
        const type = inferMiniMaxH3DirectorMediaType(file)
        return type && (getMediaLane(selectedItem) === type || (getMediaLane(selectedItem) === 'audio' && type === 'video'))
      })
      if (replacement) {
        void replaceTimelineItem(selectedItem.id, replacement)
        return
      }
    }

    handleOwnFiles(files, selectedLane)
  }

  const swapTimelineItems = (sourceItemId: string, targetItemId: string) => {
    if (sourceItemId === targetItemId) return
    const source = timeline.items.find((item) => item.id === sourceItemId)
    const target = timeline.items.find((item) => item.id === targetItemId)
    if (!source || !target || getMediaLane(source) !== getMediaLane(target)) return
    emit({}, {
      ...timeline,
      items: timeline.items.map((item) => {
        if (item.id === source.id) return { ...item, slot: target.slot, start: target.slot }
        if (item.id === target.id) return { ...item, slot: source.slot, start: source.slot }
        return item
      }),
    })
  }

  const moveTimelineItem = (item: MiniMaxH3DirectorTimelineItem, direction: -1 | 1) => {
    const laneItems = displayedItems.filter((candidate) => getMediaLane(candidate) === getMediaLane(item)).sort((left, right) => left.slot - right.slot)
    const index = laneItems.findIndex((candidate) => candidate.id === item.id)
    const other = laneItems[index + direction]
    if (other) swapTimelineItems(item.id, other.id)
  }

  /** Plain upload opens the file dialog; a field that allows browsing opens the in-app picker. */
  const pickImages = (slot: number | null = null) => {
    if (allowBrowse) { setImageBrowse({ slot }); return }
    requestedFrameSlotRef.current = slot
    visualInputRef.current?.click()
  }

  /** Videos and sounds come from the attach window; without the library it would offer the file dialog alone. */
  const pickMedia = (kind: 'video' | 'audio') => {
    if (countMiniMaxDirectorFreePlaces(timeline.items, kind) === 0) setStatus(referenceLimitReached)
    else if (canBrowseLibrary) setMediaPick({ kind })
    else (kind === 'video' ? videoInputRef : audioInputRef).current?.click()
  }

  const requestReplacement = (itemId: string) => {
    setMenuItemId(null)
    const item = timeline.items.find((candidate) => candidate.id === itemId)
    const lane = item && getMediaLane(item)
    if (allowBrowse && lane === 'image') { setImageBrowse({ slot: null, itemId }); return }
    if (canBrowseLibrary && (lane === 'video' || lane === 'audio')) { setMediaPick({ kind: lane, itemId }); return }
    if (!canAttach) return
    setReplacementItemId(itemId)
    window.setTimeout(() => replacementInputRef.current?.click(), 0)
  }

  const copyMarker = (marker: string) => {
    void copyTextToClipboard(marker).then(
      () => setStatus(t({ ko: '{marker} 마커를 복사했어.', en: 'Copied the {marker} marker.' }, { marker })),
      () => setStatus(t({ ko: '마커 복사에 실패했어.', en: 'Failed to copy the marker.' })),
    )
  }

  const renderMediaCard = (item: MiniMaxH3DirectorTimelineItem, typeIndex: number, labelOverride?: string, inputKey?: MiniMaxH3DirectorGraphInputKey) => {
    const asset = assets[item.id]
    const sourceDuration = Math.max(2, Number(item.source_duration ?? item.duration ?? 2))
    const trimStart = Number(item.trim_start ?? 0)
    const trimEnd = Number(item.trim_end ?? sourceDuration)
    const label = labelOverride ?? formatMediaTypeLabel(getMediaLane(item), typeIndex)
    // Frame slots (the ones bound to an input key) are not referenced from the prompt, so they have no marker.
    const marker = inputKey ? null : `<${label}>`
    return (
      <div key={item.id} className="space-y-1">
        {inputKey ? renderInputPort?.(inputKey) : null}
        <MiniMaxH3DirectorMediaCard
          item={item}
          asset={asset}
          label={label}
          hasIssue={issueItemIds.has(item.id)}
          menuOpen={menuItemId === item.id}
          disabled={isUploading}
          sorting={sortingItemId === item.id}
          replaceLabel={t({ ko: '미디어 교체', en: 'Replace media' })}
          deleteLabel={t({ ko: '삭제', en: 'Delete' })}
          menuLabel={t({ ko: '{name} 메뉴', en: '{name} menu' }, { name: label })}
          copyMarker={marker ? { label: t({ ko: '{marker} 마커 복사', en: 'Copy the {marker} marker' }, { marker }), onCopy: () => copyMarker(marker) } : undefined}
          onMenuOpenChange={(open) => setMenuItemId((current) => open ? item.id : current === item.id ? null : current)}
          onRequestReplace={() => requestReplacement(item.id)}
          onDelete={() => removeTimelineItem(item.id)}
          onReplaceFile={(file) => void replaceTimelineItem(item.id, file)}
          onSourceDimensionsChange={(sourceWidth, sourceHeight) => updateTimelineItem(item.id, { source_width: sourceWidth, source_height: sourceHeight })}
          onSortStart={() => { setMenuItemId(null); setSortingItemId(item.id) }}
          onSortOver={(targetItemId) => swapTimelineItems(item.id, targetItemId)}
          onSortEnd={() => setSortingItemId(null)}
          onKeyboardMove={(direction) => moveTimelineItem(item, direction)}
        >
        {item.type === 'video' ? (
          <SegmentedControl
            size="xs"
            ariaLabel={t({ ko: '영상 사용 방식', en: 'Video usage' })}
            value={item.media_mode ?? 'video'}
            onChange={(videoMode) => changeVideoMode(item, videoMode as MiniMaxH3DirectorVideoMode)}
            items={[
              { value: 'video', label: t({ ko: '영상', en: 'Video' }), ariaLabel: t({ ko: '영상만 참조', en: 'Video only' }) },
              { value: 'audio', label: t({ ko: '소리', en: 'Audio' }), ariaLabel: t({ ko: '소리만 오디오 참조로', en: 'Audio track only' }) },
              { value: 'video_audio', label: t({ ko: '영상+소리', en: 'Both' }), ariaLabel: t({ ko: '영상과 소리 둘 다 참조', en: 'Video and audio' }) },
            ]}
          />
        ) : null}

        {item.type === 'audio' && asset ? (
          <audio
            src={buildMiniMaxH3DirectorAssetUrl(asset)}
            aria-label={asset.fileName}
            preload="metadata"
            controls
            className="w-full"
            onPlay={(event) => { if (event.currentTarget.currentTime < trimStart || event.currentTarget.currentTime >= trimEnd) event.currentTarget.currentTime = trimStart }}
            onTimeUpdate={(event) => { if (event.currentTarget.currentTime >= trimEnd) event.currentTarget.pause() }}
          />
        ) : null}

        {item.type !== 'image' ? (
          <div className="space-y-2">
            <div className="relative h-6 rounded-sm bg-surface-low px-1">
              <div className="absolute inset-y-2 rounded-full bg-primary/25" style={{ left: `${(trimStart / sourceDuration) * 100}%`, right: `${100 - (trimEnd / sourceDuration) * 100}%` }} />
              <input
                type="range"
                min={0}
                max={Math.max(0, trimEnd - 2)}
                step={0.25}
                value={trimStart}
                aria-label={t({ ko: '크롭 시작 마커', en: 'Crop start marker' })}
                className="absolute inset-x-0 top-0 h-3 w-full accent-warning"
                onChange={(event) => {
                  const nextStart = Math.max(0, Math.min(trimEnd - 2, Number(event.target.value)))
                  updateTimelineItem(item.id, { trim_start: nextStart, duration: trimEnd - nextStart })
                }}
              />
              <input
                type="range"
                min={trimStart + 2}
                max={sourceDuration}
                step={0.25}
                value={trimEnd}
                aria-label={t({ ko: '크롭 끝 마커', en: 'Crop end marker' })}
                className="absolute inset-x-0 bottom-0 h-3 w-full accent-info"
                onChange={(event) => {
                  const nextEnd = Math.min(sourceDuration, Math.max(trimStart + 2, Number(event.target.value)))
                  updateTimelineItem(item.id, { trim_end: nextEnd, duration: nextEnd - trimStart })
                }}
              />
            </div>
            <Text variant="caption" className="tabular-nums">
              {t({ ko: '{start}–{end}초 사용 · 길이 {length}초', en: 'Using {start}–{end}s · {length}s long' }, { start: trimStart.toFixed(2), end: trimEnd.toFixed(2), length: (trimEnd - trimStart).toFixed(2) })}
            </Text>
          </div>
        ) : null}

        {/* The DaSiWa node only consumes a member description when it saves a RefMod; generation ignores it. */}
        {refModExportOnly ? (
          <Textarea
            rows={3}
            value={String(item.prompt ?? '')}
            aria-label={t({ ko: 'RefMod 멤버 설명', en: 'RefMod member description' })}
            placeholder={t({ ko: '역할·속성·동작', en: 'Role, attributes, motion' })}
            onChange={(event) => updateTimelineItem(item.id, { prompt: event.target.value })}
          />
        ) : null}
        </MiniMaxH3DirectorMediaCard>
      </div>
    )
  }

  const renderEmptyFrameSlot = (slot: number, label: string, inputKey?: MiniMaxH3DirectorGraphInputKey) => {
    return (
      <div key={`frame-slot-${slot}`} className="space-y-1">
        {inputKey ? renderInputPort?.(inputKey) : null}
        <Panel
          asChild
          interactive={!isUploading && canPickImages}
          padding="md"
          className="min-h-24 w-full min-w-0"
        >
        <button
          type="button"
          disabled={isUploading || !canPickImages}
          className="flex flex-col items-center justify-center gap-2 text-xs whitespace-normal"
          onClick={() => pickImages(slot)}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => { event.stopPropagation(); handleLaneDrop(event, 'image', slot) }}
        >
          <ImagePlus className="size-5 text-muted-foreground" />
          <span className="font-medium text-foreground">{label}</span>
        </button>
        </Panel>
      </div>
    )
  }

  const fl2vaModelConnected = isMiniMaxH3DirectorInputLink(nodeValue.fl2va_model)
  const ref2vaModelConnected = isMiniMaxH3DirectorInputLink(nodeValue.ref2va_model)
  const showResolutionPanel = isFieldVisible('timeline_data') && !hiddenControls?.includes('resolution')
  // The resolution panel resolves the canvas and writes width/height itself, so the raw inputs only stay without it.
  const showCanvasFields = !showResolutionPanel
  const hasVisibleDimensionField = (['duration', 'frame_rate', 'ref_image_size'] as const).some(isFieldVisible)
    || (showCanvasFields && (isFieldVisible('width') || isFieldVisible('height')))
  const showPostprocess = isFieldVisible('timeline_data')
    && !['postprocess.simple', 'postprocess.model', 'postprocess.rtx'].every((control) => hiddenControls?.includes(control))
  const hasSettings = showResolutionPanel || hasVisibleDimensionField || showPostprocess
  // An invalid setting must not hide behind the collapsed section.
  const settingsExpanded = settingsOpen || invalidFields.has('duration') || invalidFields.has('frame_rate')
  const usesTiming = mode !== 'Image Inpaint'
  const settingsSummary = [
    showResolutionPanel ? `${resolvedCanvas[0]} × ${resolvedCanvas[1]}` : isFieldVisible('width') && isFieldVisible('height') && widthValue && heightValue ? `${widthValue} × ${heightValue}` : '',
    usesTiming && isFieldVisible('duration') && durationValue ? t({ ko: '{value}초', en: '{value}s' }, { value: durationValue }) : '',
    usesTiming && isFieldVisible('frame_rate') && frameRateValue ? `${frameRateValue}fps` : '',
    showPostprocess && (postprocess.simple.enabled || postprocess.model.enabled || postprocess.rtx.enabled) ? t({ ko: '후처리 켜짐', en: 'Post-processing on' }) : '',
  ].filter(Boolean).join(' · ')
  const canReset = (isFieldVisible('timeline_data') && timeline.items.length > 0)
    || (isFieldVisible('prompt') && (promptValue.trim().length > 0 || hasMiniMaxH3DirectorBuilderContent(builderState)))
  const isReferenceMediaMode = mode === null || mode === 'REF2VA'
  const frameSlots = mode === 'I2VA'
    ? [{ slot: 0, label: t({ ko: '시작 프레임', en: 'Start frame' }) }]
    : mode === 'Image Inpaint'
      ? [{ slot: 0, label: t({ ko: '인페인트 이미지', en: 'Inpaint image' }) }]
    : mode === 'FL2VA'
      ? [
          { slot: 0, label: t({ ko: '시작 프레임', en: 'Start frame' }) },
          { slot: 1, label: t({ ko: '끝 프레임', en: 'End frame' }) },
        ]
      : mode === 'L2VA'
        ? [{ slot: 1, label: t({ ko: '끝 프레임', en: 'End frame' }) }]
        : []
  const baseFrameCapacityReached = !isReferenceMediaMode && visualItems.length >= frameSlots.length
  const modeHints: Record<MiniMaxH3DirectorMode, string> = {
    T2VA: t({ ko: '텍스트만으로 영상', en: 'Text to video' }),
    I2VA: t({ ko: '시작 프레임에서 영상', en: 'Start frame to video' }),
    FL2VA: t({ ko: '시작·끝 프레임 사이 영상', en: 'Video between first and last frames' }),
    L2VA: t({ ko: '끝 프레임으로 끝나는 영상', en: 'Video ending on the last frame' }),
    REF2VA: t({ ko: '참조 이미지·영상·오디오로 영상', en: 'Video from reference images, video and audio' }),
    'Image Inpaint': t({ ko: '이미지 한 장 인페인트', en: 'Inpaint a single image' }),
  }
  const hasImageLaneItems = timeline.items.some((item) => getMediaLane(item) === 'image')
  const hasAudioLaneItems = timeline.items.some(hasMiniMaxDirectorAudio)
  const renderLaneTitle = (icon: ReactNode, label: string) => (
    <span className="inline-flex min-w-0 items-center gap-2 text-foreground">
      {icon}
      <Text as="span" variant="label">{label}</Text>
    </span>
  )
  const renderDropZone = (label: string, icon: ReactNode, onClick: () => void, disabled?: boolean) => (
    <Button type="button" variant="subtle" disabled={disabled} className="h-10 w-full" onClick={onClick}>
      {icon}
      <span className="truncate text-xs text-muted-foreground">{label}</span>
    </Button>
  )

  const header = (
    <>
      <input ref={replacementInputRef} type="file" accept="image/*,video/*,audio/*" hidden onChange={(event) => {
        const itemId = replacementItemId
        const file = event.target.files?.[0]
        event.target.value = ''
        setReplacementItemId(null)
        if (itemId && file) void replaceTimelineItem(itemId, file)
      }} />
      {allowBrowse ? (
        <ImageAttachmentPickerButton
          hideTrigger
          label={t({ ko: '이미지 선택', en: 'Choose image' })}
          allowSaveDialog={false}
          open={imageBrowse !== null}
          onOpenChange={(nextOpen) => { if (!nextOpen) setImageBrowse(null) }}
          onSelect={(image) => {
            if (!image || !imageBrowse) return
            const file = selectedImageToFile(image)
            if (imageBrowse.itemId) void replaceTimelineItem(imageBrowse.itemId, file)
            else void handleFiles([file], 'image', imageBrowse.slot)
          }}
        />
      ) : null}
      {mediaPick ? (
        <WorkflowMediaPickModal
          kind={mediaPick.kind}
          title={mediaPick.itemId ? t({ ko: '미디어 교체', en: 'Replace media' }) : mediaPick.kind === 'video' ? t({ ko: '참조 영상 추가', en: 'Add reference video' }) : t({ ko: '참조 오디오 추가', en: 'Add reference audio' })}
          maxCount={mediaPick.itemId ? 1 : countMiniMaxDirectorFreePlaces(timeline.items, mediaPick.kind)}
          onPick={(picked) => {
            if (mediaPick.itemId) void replaceTimelineItem(mediaPick.itemId, picked[0])
            else void handleFiles(picked, mediaPick.kind)
          }}
          onClose={() => setMediaPick(null)}
        />
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {!refModExportOnly && mode === 'REF2VA' && !ref2vaModelConnected ? <Badge variant="destructive">{t({ ko: 'REF2VA 미연결', en: 'REF2VA missing' })}</Badge> : null}
          {!refModExportOnly && mode && mode !== 'REF2VA' && !fl2vaModelConnected ? <Badge variant="destructive">{t({ ko: '기본 모델 미연결', en: 'Base model missing' })}</Badge> : null}
          {mode === null && (!fl2vaModelConnected || !ref2vaModelConnected) ? <Badge variant="destructive">{t({ ko: '동적 모드 모델 확인', en: 'Check dynamic-mode models' })}</Badge> : null}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {isFieldVisible('mode') ? (
            <SegmentedControl
              size="xs"
              ariaLabel={t({ ko: '생성 모드', en: 'Generation mode' })}
              value={mode ?? ''}
              onChange={(nextMode) => changeMode(nextMode as MiniMaxH3DirectorMode)}
              items={MINIMAX_H3_DIRECTOR_MODES.map((nextMode) => ({ value: nextMode, label: nextMode, ariaLabel: `${nextMode} · ${modeHints[nextMode]}` }))}
            />
          ) : null}
          {canReset ? (
            <IconButton size="icon-sm" variant="ghost" onClick={clearTimeline} label={t({ ko: 'Director 전체 초기화 (미디어·프롬프트)', en: 'Reset Director (media and prompt)' })}>
              <RotateCcw className="h-4 w-4" />
            </IconButton>
          ) : null}
          <MiniMaxH3DirectorPackPanel value={nodeValue} onChange={(next) => onChange(applyMiniMaxDirectorResolutionBounds(next, numericBounds))} allowFiles={isFieldVisible('timeline_data')} allowPrompt={isFieldVisible('prompt')} allowMode={isFieldVisible('mode')} disabled={isUploading} />
        </div>
      </div>

      {boundsError ? <Alert variant="destructive"><AlertDescription>{boundsError}</AlertDescription></Alert> : null}
    </>
  )

  const settings = (
    <>
      {showResolutionPanel ? (
        <MiniMaxH3DirectorResolutionPanel
          value={resolution}
          canvas={resolvedCanvas}
          numericBounds={numericBounds}
          hiddenControls={hiddenControls}
          onChange={updateResolution}
          renderInputPort={renderInputPort}
        />
      ) : null}

      {hasVisibleDimensionField ? (
        <div
          data-minimax-dimension-grid
          className="grid gap-4"
          style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12rem), 1fr))' }}
        >
          {showCanvasFields && isFieldVisible('width') ? (
            <div className="space-y-1">
              {renderInputPort?.('width')}
              <Field label={t({ ko: '너비', en: 'Width' })}>
                <NumberStepperInput aria-label={t({ ko: '너비', en: 'Width' })} min={numericBounds?.width?.min} max={numericBounds?.width?.max} step={1} value={widthValue} onValueCommit={(nextValue) => emit({ width: Number(nextValue) })} />
              </Field>
            </div>
          ) : null}
          {showCanvasFields && isFieldVisible('height') ? (
            <div className="space-y-1">
              {renderInputPort?.('height')}
              <Field label={t({ ko: '높이', en: 'Height' })}>
                <NumberStepperInput aria-label={t({ ko: '높이', en: 'Height' })} min={numericBounds?.height?.min} max={numericBounds?.height?.max} step={1} value={heightValue} onValueCommit={(nextValue) => emit({ height: Number(nextValue) })} />
              </Field>
            </div>
          ) : null}
          {isFieldVisible('duration') ? (
            <div className="space-y-1">
              {renderInputPort?.('duration')}
              <Field label={t({ ko: '길이(초)', en: 'Duration (seconds)' })}>
                <NumberStepperInput
                  aria-label={t({ ko: '길이(초)', en: 'Duration (seconds)' })}
                  disabled={mode === 'Image Inpaint'}
                  min={Math.max(MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS, numericBounds?.duration?.min ?? MINIMAX_H3_DIRECTOR_DURATION_MIN_SECONDS)}
                  max={Math.min(MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS, numericBounds?.duration?.max ?? MINIMAX_H3_DIRECTOR_DURATION_MAX_SECONDS)}
                  step={1}
                  value={durationValue}
                  aria-invalid={invalidFields.has('duration')}
                  onValueCommit={(nextValue) => {
                    const duration = Number(nextValue)
                    emit({ duration }, undefined, assets, { ...builderState, duration })
                  }}
                />
              </Field>
            </div>
          ) : null}
          {isFieldVisible('frame_rate') ? (
            <div className="space-y-1">
              {renderInputPort?.('frame_rate')}
              <Field label={t({ ko: '프레임 레이트', en: 'Frame rate' })}>
                <NumberStepperInput
                  aria-label={t({ ko: '프레임 레이트', en: 'Frame rate' })}
                  disabled={mode === 'Image Inpaint'}
                  min={Math.max(MINIMAX_H3_DIRECTOR_FRAME_RATE_MIN, numericBounds?.frame_rate?.min ?? MINIMAX_H3_DIRECTOR_FRAME_RATE_MIN)}
                  max={Math.min(MINIMAX_H3_DIRECTOR_FRAME_RATE_MAX, numericBounds?.frame_rate?.max ?? MINIMAX_H3_DIRECTOR_FRAME_RATE_MAX)}
                  step={0.01}
                  value={frameRateValue}
                  aria-invalid={invalidFields.has('frame_rate')}
                  onValueCommit={(nextValue) => emit({ frame_rate: Number(nextValue) })}
                />
              </Field>
            </div>
          ) : null}
          {isFieldVisible('ref_image_size') ? (
            <div className="space-y-1">
              {renderInputPort?.('ref_image_size')}
              <Field label={t({ ko: '이미지 크기', en: 'Image size' })}>
                <Select value={refImageSizeValue} onChange={(event) => emit({ ref_image_size: event.target.value })}>
                  {refImageSizeValue === '' ? <option value="">{t({ ko: '선택', en: 'Select' })}</option> : null}
                  <option value="match">match</option>
                  <option value="max">max</option>
                </Select>
              </Field>
            </div>
          ) : null}
        </div>
      ) : null}

      {showPostprocess ? (
        <MiniMaxH3DirectorPostprocessPanel
          value={postprocess}
          hiddenControls={hiddenControls}
          onChange={updatePostprocess}
          renderInputPort={renderInputPort}
        />
      ) : null}

    </>
  )

  return (
    <div className="space-y-4" tabIndex={0} onPaste={handlePaste} onClick={() => setMenuItemId(null)}>
      {header}

      {issues.length > 0 && !issuesShownByHost ? (
        <Alert variant="destructive">
          <AlertTitle>{t({ ko: 'Director 입력 확인', en: 'Check Director inputs' })}</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-4">
              {issues.slice(0, 6).map((issue, index) => (
                <li key={`${issue.code}-${issue.itemId ?? issue.field ?? ''}-${index}`}>
                  {issue.itemId ? (
                    <Button type="button" variant="link" size="content" className="text-left whitespace-normal" onClick={(event) => { event.stopPropagation(); setMenuItemId(issue.itemId ?? null) }}>
                      {t({ ko: issue.ko, en: issue.en })}
                    </Button>
                  ) : t({ ko: issue.ko, en: issue.en })}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : null}

      {isFieldVisible('timeline_data') ? <>
      {/* T2VA takes no frames: the image lane only stays while leftover images still need clearing. */}
      {mode !== 'T2VA' || hasImageLaneItems ? (
      <div className={cn('ui-tone-plinth space-y-3 rounded-sm p-3 transition-shadow', mode === 'T2VA' ? 'opacity-60' : selectedLane === 'image' && 'ring-1 ring-inset ring-primary/45')} onClick={() => setSelectedLane('image')} onFocusCapture={() => setSelectedLane('image')} onDragOver={(event) => event.preventDefault()} onDrop={(event) => handleLaneDrop(event, 'image')}>
        <div className="flex items-center justify-between gap-3">
          {renderLaneTitle(<ImageIcon className="h-4 w-4" />, isReferenceMediaMode ? t({ ko: '이미지 참조', en: 'Image references' }) : t({ ko: '키 프레임', en: 'Key frames' }))}
          <div className="flex items-center gap-1">
            {hasImageLaneItems ? (
              <IconButton size="icon-sm" variant="ghost" onClick={() => clearLane('image')} label={t({ ko: '이미지 모두 비우기', en: 'Clear all images' })}>
                <RotateCcw className="h-4 w-4" />
              </IconButton>
            ) : null}
            {mode !== 'T2VA' ? (
              <IconButton size="icon-sm" variant="secondary" disabled={isUploading || baseFrameCapacityReached || !canPickImages} onClick={() => pickImages()} label={isReferenceMediaMode ? t({ ko: '참조 이미지 추가', en: 'Add reference image' }) : t({ ko: '키 프레임 이미지 추가', en: 'Add key frame image' })}>
                <Plus className="h-4 w-4" />
              </IconButton>
            ) : null}
          </div>
          <input ref={visualInputRef} type="file" accept="image/*" multiple={isReferenceMediaMode || mode === 'FL2VA'} hidden onChange={(event) => {
            const requestedFrameSlot = requestedFrameSlotRef.current
            requestedFrameSlotRef.current = null
            handleOwnFiles(Array.from(event.target.files ?? []), 'image', requestedFrameSlot)
            event.target.value = ''
          }} />
        </div>

        {isReferenceMediaMode ? renderInputPort?.('reference_image') : null}

        {!isReferenceMediaMode && frameSlots.length > 0 ? (
          <div className={cn('grid gap-3', frameSlots.length > 1 && 'grid-cols-2')}>
            {frameSlots.map((descriptor, index) => {
              const frameItem = mode === 'Image Inpaint' || mode === 'L2VA' ? visualItems[0] : visualItems.find((item) => item.slot === descriptor.slot)
              const inputKey = descriptor.slot === 0 ? 'start_image' : 'end_image'
              return frameItem
                ? renderMediaCard(frameItem, index + 1, descriptor.label, inputKey)
                : renderEmptyFrameSlot(descriptor.slot, descriptor.label, inputKey)
            })}
          </div>
        ) : mode === 'T2VA' ? null : visualItems.length > 0 ? (
          <div className="grid items-start gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
            {visualItems.map((item) => renderMediaCard(item, visualItems.filter((candidate) => candidate.type === item.type && candidate.slot <= item.slot).length))}
          </div>
        ) : renderDropZone(
          t({ ko: '참조 이미지 추가 (여기에 끌어다 놓아도 돼)', en: 'Add reference images (or drop them here)' }),
          <ImagePlus className="h-4 w-4" />,
          () => pickImages(),
          !canPickImages,
        )}
      </div>
      ) : null}

      {isReferenceMediaMode ? (
        <div className={cn('ui-tone-plinth space-y-3 rounded-sm p-3 transition-shadow', selectedLane === 'video' && 'ring-1 ring-inset ring-primary/45')} onClick={() => setSelectedLane('video')} onFocusCapture={() => setSelectedLane('video')} onDragOver={(event) => event.preventDefault()} onDrop={(event) => handleLaneDrop(event, 'video')}>
          <div className="flex items-center justify-between gap-3">
            {renderLaneTitle(<Film className="h-4 w-4" />, t({ ko: '영상 참조', en: 'Video references' }))}
            <div className="flex items-center gap-1">
              {videoItems.length > 0 ? <IconButton size="icon-sm" variant="ghost" disabled={isUploading} onClick={() => clearLane('video')} label={t({ ko: '영상 모두 비우기', en: 'Clear all videos' })}><RotateCcw className="h-4 w-4" /></IconButton> : null}
              <IconButton size="icon-sm" variant="secondary" disabled={isUploading || !canPick} onClick={() => pickMedia('video')} label={t({ ko: '참조 영상 추가', en: 'Add reference video' })}><Plus className="h-4 w-4" /></IconButton>
            </div>
            <input ref={videoInputRef} type="file" accept="video/*" multiple hidden onChange={(event) => { handleOwnFiles(Array.from(event.target.files ?? []), 'video'); event.target.value = '' }} />
          </div>
          {renderInputPort?.('reference_video')}
          {videoItems.length > 0 ? <div className="grid items-start gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>{videoItems.map((item, index) => renderMediaCard(item, index + 1))}</div>
            : renderDropZone(
                t({ ko: '참조 영상 추가 (여기에 끌어다 놓아도 돼)', en: 'Add reference video (or drop it here)' }),
                <Film className="h-4 w-4" />,
                () => pickMedia('video'),
                isUploading || !canPick,
              )}
        </div>
      ) : null}

      {/* Audio references only exist in reference-media mode; the lane stays elsewhere only to clear leftovers. */}
      {isReferenceMediaMode || hasAudioLaneItems ? (
      <div className={cn('ui-tone-plinth space-y-3 rounded-sm p-3 transition-shadow', !isReferenceMediaMode ? 'opacity-60' : selectedLane === 'audio' && 'ring-1 ring-inset ring-primary/45')} onClick={() => { if (isReferenceMediaMode) setSelectedLane('audio') }} onFocusCapture={() => { if (isReferenceMediaMode) setSelectedLane('audio') }} onDragOver={(event) => { if (isReferenceMediaMode) event.preventDefault() }} onDrop={(event) => isReferenceMediaMode ? handleLaneDrop(event, 'audio') : event.preventDefault()}>
        <div className="flex items-center justify-between gap-3">
          {renderLaneTitle(<Music2 className="h-4 w-4" />, t({ ko: '오디오 참조', en: 'Audio references' }))}
          <div className="flex items-center gap-1">
            {hasAudioLaneItems ? (
              <IconButton size="icon-sm" variant="ghost" onClick={() => clearLane('audio')} label={t({ ko: '오디오 모두 비우기', en: 'Clear all audio' })}>
                <RotateCcw className="h-4 w-4" />
              </IconButton>
            ) : null}
            {isReferenceMediaMode ? (
              <IconButton size="icon-sm" variant="secondary" disabled={isUploading || !canPick} onClick={() => pickMedia('audio')} label={t({ ko: '참조 오디오 추가', en: 'Add reference audio' })}>
                <Plus className="h-4 w-4" />
              </IconButton>
            ) : null}
          </div>
          <input ref={audioInputRef} type="file" accept="audio/*,video/*" multiple hidden onChange={(event) => { handleOwnFiles(Array.from(event.target.files ?? []), 'audio'); event.target.value = '' }} />
        </div>
        {isReferenceMediaMode ? renderInputPort?.('reference_audio') : null}
        {!isReferenceMediaMode ? null : audioItems.length > 0 ? (
          <div className="grid items-start gap-3" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 14rem), 1fr))' }}>
            {audioItems.map((item, index) => getMediaLane(item) === 'audio'
              ? renderMediaCard(item, index + 1, `Audio ${index + 1}`)
              : <div key={`${item.id}-audio`} className="flex items-center gap-2 rounded-sm bg-foreground/4 p-3 text-xs">
                  <span className="font-medium">Audio {index + 1}</span>
                  <Tip content={t({ ko: 'Video {index}와 연결됨 · 동일 구간 사용', en: 'Linked to Video {index} · shared trim' }, { index: videoItems.findIndex((video) => video.id === item.id) + 1 })}>
                    <span role="img" tabIndex={0} aria-label={t({ ko: 'Video {index}와 연결됨 · 동일 구간 사용', en: 'Linked to Video {index} · shared trim' }, { index: videoItems.findIndex((video) => video.id === item.id) + 1 })} className="inline-flex text-muted-foreground">
                      <Link2 className="h-3.5 w-3.5" />
                    </span>
                  </Tip>
                  <IconButton size="icon-sm" variant="ghost" className="ml-auto" label={t({ ko: '{marker} 마커 복사', en: 'Copy the {marker} marker' }, { marker: `<Audio ${index + 1}>` })} onClick={() => copyMarker(`<Audio ${index + 1}>`)}>
                    <Copy className="h-4 w-4" />
                  </IconButton>
                </div>)}
          </div>
        ) : renderDropZone(
          t({ ko: '참조 오디오 추가 (여기에 끌어다 놓아도 돼)', en: 'Add reference audio (or drop it here)' }),
          <Music2 className="h-4 w-4" />,
          () => pickMedia('audio'),
          isUploading || !canPick,
        )}
      </div>
      ) : null}

      {/* RefMods are only consumed in REF2VA; other modes keep the saved rows untouched and hidden. */}
      {isReferenceMediaMode && !isMiniMaxH3DirectorInputLink(nodeValue.timeline_data) && !hiddenControls?.includes('refmods') ? (
        <MiniMaxH3DirectorRefModPanel rows={timeline.refmods ?? []} serverId={comfyServerId} exportOnly={refModExportOnly} onChange={updateRefmods} />
      ) : null}

      </> : null}

      {isFieldVisible('prompt') ? (
        <MiniMaxH3DirectorPromptBuilder
          state={builderState}
          items={activeItems}
          invalid={invalidFields.has('prompt')}
          onChange={updateBuilderState}
          renderInputPort={renderInputPort}
        />
      ) : null}

      {hasSettings ? (
        <section className="ui-tone-plinth rounded-sm px-3 py-1">
          <DisclosureButton open={settingsExpanded} onClick={() => setSettingsOpen(!settingsExpanded)}>
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-left">
              <span className="font-medium text-foreground">{t({ ko: '출력 설정', en: 'Output settings' })}</span>
              {settingsSummary ? <Text as="span" variant="caption" className="truncate">{settingsSummary}</Text> : null}
            </span>
          </DisclosureButton>
          {settingsExpanded ? <div className="space-y-4 pt-1 pb-3">{settings}</div> : null}
        </section>
      ) : null}

      {status ? <Inset role="status" padding="sm"><Text variant="caption">{status}</Text></Inset> : null}

    </div>
  )
}

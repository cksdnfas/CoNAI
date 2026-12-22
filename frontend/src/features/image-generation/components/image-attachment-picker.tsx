import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { ImagePlus, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import { MediaFileDropSurface } from '@/components/media/media-file-drop-surface'
import { ImageSaveOptionsModal } from '@/components/media/image-save-options-modal'
import { EmptyState } from '@/components/ui/empty-state'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { AttachModal, type AttachExtraTab } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { InlineMediaPreview } from '@/features/images/components/inline-media-preview'
import { getDownloadName } from '@/features/images/components/detail/image-detail-utils'
import { ImageList } from '@/features/images/components/image-list/image-list'
import { getImageListDisplayName, getImageListItemId, getImageListPreviewUrl } from '@/features/images/components/image-list/image-list-utils'
import { useI18n } from '@/i18n'
import { useDropZoneState } from '@/features/upload/use-drop-zone-state'
import { storedFileViewUrl } from '@/lib/api-files'
import { listGenerationSaveImages } from '@/lib/api-image-generation-history'
import type { SaveBrowserImageRecord } from '@/lib/api-image-generation-types'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { getImageViewerSettings } from '@/lib/api-settings'
import {
  DEFAULT_IMAGE_SAVE_SETTINGS,
  buildImageSaveOutput,
  buildImageSaveOutputFileName,
  loadImageSaveSourceInfo,
  type ImageSaveOutputInput,
  type ImageSaveSourceInfo,
} from '@/lib/image-save-output'
import { createFileFromBase64 } from '@/lib/appearance-package'
import type { ImageRecord } from '@/types/image'
import type { ImageSaveSettings } from '@conai/shared'
import {
  buildSelectedImageDraftFromDataUrl,
  readFileAsDataUrl,
} from '../image-generation-drafts'
import {
  type SelectedImageDraft,
} from '../image-generation-shared'
import { LibraryItemImageSource, type LibraryItemImage } from './library-item-image-source'

/** Where a picked image came from when it is a character's or an art style's image (an art style's is a style reference). */
export type ImageAttachmentOrigin = 'character' | 'art-style'

type ImageAttachmentPickerButtonProps = {
  label: string
  modalTitle?: string
  disabled?: boolean
  allowSaveDialog?: boolean
  /** Pixel-sensitive source/mask inputs must not inherit global attachment resize/lossy conversion. */
  preserveOriginal?: boolean
  uploadOnly?: boolean
  selectedImage?: SelectedImageDraft | null
  onRemove?: () => void
  onSelect: (image?: SelectedImageDraft, origin?: ImageAttachmentOrigin) => void
  /** Controlled open state; pair with `hideTrigger` to open the picker from another control. */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  hideTrigger?: boolean
  /** Extra first tab (the screen's saved assets); the caller closes the picker when it handles a pick. */
  savedSource?: { label: string; content: ReactNode }
  /** With `onSelectMultiple`: how many images one pick may add (uploads, library and stored files); 1 keeps single picks. */
  maxCount?: number
  /** Several images picked at once, each converted as a single pick would be (no save dialog). */
  onSelectMultiple?: (images: SelectedImageDraft[]) => void
}

type PendingImageSaveState = {
  fileName: string
  input: ImageSaveOutputInput
  sourceInfo: ImageSaveSourceInfo
  libraryHash?: string
}

type ImageAttachmentBrowserSectionProps = {
  searchValue: string
  searchPlaceholder: string
  items: ImageRecord[]
  selectedIds: string[]
  onSelectedIdsChange: (nextIds: string[]) => void
  onSearchChange: (value: string) => void
  isLoading: boolean
  hasMore?: boolean
  isLoadingMore?: boolean
  onLoadMore?: () => Promise<unknown> | void
  renderSelectedAction?: (image: ImageRecord) => ReactNode
}

/** Stored pictures an input takes unconverted; one that converts what is picked takes the others too. */
const STORED_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp']
const CONVERTIBLE_STORED_IMAGE_EXTENSIONS = [...STORED_IMAGE_EXTENSIONS, '.gif', '.avif']

/** Convert one save-browser item into the shared image-list record shape. */
function toSaveBrowserImageRecord(item: SaveBrowserImageRecord): ImageRecord {
  return {
    id: item.id,
    composite_hash: item.id,
    original_file_path: item.relative_path,
    image_url: item.url,
    thumbnail_url: item.url,
    mime_type: item.mime_type,
    file_size: item.file_size,
    first_seen_date: item.modified_at,
  }
}

/** Where a record's own addresses can be read from: its file, then its thumbnail. */
function recordImageSources(image: ImageRecord) {
  return [...new Set([image.image_url, getImageListPreviewUrl(image)].filter((value): value is string => Boolean(value)))]
}

/** A library image's file, or its thumbnail when the file cannot be read. */
function libraryImageSources(hash: string) {
  return ['file', 'thumbnail'].map((part) => `/api/images/${encodeURIComponent(hash)}/${part}`)
}

/** The first of `sources` that loads, and its place in the list. */
async function fetchFirstImageBlob(sources: string[]) {
  let lastError: Error | null = null
  for (const [index, sourceUrl] of sources.entries()) {
    const response = await fetch(sourceUrl, { credentials: 'include' })
    if (response.ok) return { blob: await response.blob(), index }
    lastError = new Error(`Failed to fetch image: ${response.status}`)
  }
  throw lastError ?? new Error('Failed to fetch image')
}

/** A converted copy of a library image keeps where it came from, for tracing only. */
function withSourceHash(draft: SelectedImageDraft, libraryHash?: string): SelectedImageDraft {
  return libraryHash ? { ...draft, sourceCompositeHash: libraryHash } : draft
}

/** A picked library image; `original` is false when its thumbnail stood in for an unreadable file. */
type LibraryImageSource = { hash: string; original: boolean }

/**
 * One picked image as the caller gets it, without the save dialog: unchanged, or converted by the save settings.
 * Only a library file passed on unchanged keeps its id (`compositeHash`) so callers can point at it instead of copying it;
 * a converted copy or a thumbnail only traces it (`sourceCompositeHash`).
 */
async function buildAttachmentDraft(fileName: string, input: ImageSaveOutputInput, library: LibraryImageSource | undefined, saveSettings: ImageSaveSettings, preserveOriginal: boolean): Promise<SelectedImageDraft> {
  if (preserveOriginal || !saveSettings.applyToGenerationAttachments) {
    const sourceBlob = typeof input.source === 'string'
      ? await fetch(input.source, {
          credentials: 'include',
        }).then(async (response) => {
          if (!response.ok) {
            throw new Error(`Failed to fetch image: ${response.status}`)
          }
          return response.blob()
        })
      : input.source
    const draft = buildSelectedImageDraftFromDataUrl(await readFileAsDataUrl(sourceBlob), fileName)
    return library?.original ? { ...draft, compositeHash: library.hash } : withSourceHash(draft, library?.hash)
  }

  const output = await buildImageSaveOutput(input, saveSettings)
  return withSourceHash(buildSelectedImageDraftFromDataUrl(output.dataUrl, buildImageSaveOutputFileName(fileName, output.format)), library?.hash)
}

/** The picker's library load and conversion without the attach window (restoring saved references); fails when neither file nor thumbnail loads. */
export async function loadLibraryImageDraft(hash: string, fileName: string, { saveSettings = DEFAULT_IMAGE_SAVE_SETTINGS, preserveOriginal = false }: { saveSettings?: ImageSaveSettings; preserveOriginal?: boolean } = {}) {
  const { blob, index } = await fetchFirstImageBlob(libraryImageSources(hash))
  return buildAttachmentDraft(fileName, { source: blob, sourceMimeType: blob.type || undefined }, { hash, original: index === 0 }, saveSettings, preserveOriginal)
}

/**
 * A picture in view (library, 파일함, chat, generation history) as an attachment, without the attach window or the save
 * dialog; fails when neither its file nor its thumbnail loads.
 */
export async function loadImageRecordDraft(image: ImageRecord, { saveSettings = DEFAULT_IMAGE_SAVE_SETTINGS, preserveOriginal = false }: { saveSettings?: ImageSaveSettings; preserveOriginal?: boolean }): Promise<SelectedImageDraft> {
  const hash = image.composite_hash
  // A scoped record (chat, history) is read at its own addresses: its viewer may have no gallery access.
  const sources = hash && !image.detail_url ? libraryImageSources(hash) : recordImageSources(image)
  const { blob, index } = await fetchFirstImageBlob(sources)
  const input = { source: blob, sourceMimeType: blob.type || image.mime_type || undefined }
  const library = hash ? { hash, original: index === 0 } : undefined
  const fileName = getDownloadName(image.original_file_path, hash)
  if ((preserveOriginal || !saveSettings.applyToGenerationAttachments) && !['image/png', 'image/jpeg', 'image/webp'].includes(blob.type)) {
    // The services take these three only (a stored AVIF): same pixels as PNG.
    return buildAttachmentDraft(fileName, input, library, { ...DEFAULT_IMAGE_SAVE_SETTINGS, defaultFormat: 'png', resizeEnabled: false }, false)
  }
  return buildAttachmentDraft(fileName, input, library, saveSettings, preserveOriginal)
}

/** Render one compact empty state using shared alert styling. */
function ImageAttachmentEmptyState({ title }: { title: string }) {
  return <EmptyState size="compact" title={title} />
}

/** The Save tab: files of the save folder that are not in the library. */
function ImageAttachmentBrowserSection({
  searchValue,
  searchPlaceholder,
  items,
  selectedIds,
  onSelectedIdsChange,
  onSearchChange,
  isLoading,
  hasMore = false,
  isLoadingMore = false,
  onLoadMore,
  renderSelectedAction,
}: ImageAttachmentBrowserSectionProps) {
  const { t } = useI18n()
  const selectedImageAttachmentIdSet = useMemo(() => new Set(selectedIds), [selectedIds])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Input value={searchValue} onChange={(event) => onSearchChange(event.target.value)} placeholder={searchPlaceholder} className="max-w-md" />
      </div>

      {isLoading ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {Array.from({ length: 8 }, (_, index) => (
            <div key={`image-attachment-skeleton-${index}`} className="ui-tone-plinth space-y-2 rounded-sm p-3">
              <Skeleton radius="sm" className="h-44 w-full" />
              <Skeleton radius="sm" className="h-4 w-2/3" />
            </div>
          ))}
        </div>
      ) : items.length > 0 ? (
        <ImageList
          items={items}
          layout="grid"
          selectable
          forceSelectionMode
          selectedIds={selectedIds}
          onSelectedIdsChange={(nextIds) => onSelectedIdsChange(nextIds.slice(-1))}
          hasMore={hasMore}
          isLoadingMore={isLoadingMore}
          onLoadMore={onLoadMore}
          scrollMode="container"
          viewportHeight={520}
          minColumnWidth={180}
          gridItemHeight={220}
          renderItemOverlay={(image) => (
            selectedImageAttachmentIdSet.has(getImageListItemId(image)) ? renderSelectedAction?.(image) ?? null : null
          )}
        />
      ) : (
        <ImageAttachmentEmptyState title={t({ ko: '선택할 이미지가 없어', en: 'No images to select' })} />
      )}
    </div>
  )
}

/** A picked image is a base64 data URL; editors that keep pictures as workflow input uploads take it back as a file. */
export function selectedImageToFile(image: SelectedImageDraft) {
  const [header, base64 = ''] = image.dataUrl.split(',', 2)
  const mimeType = image.mimeType || /^data:([^;,]+)/.exec(header)?.[1] || 'image/png'
  return createFileFromBase64(base64, image.fileName || 'image.png', mimeType)
}

/**
 * One image for an input (or up to `maxCount` with `onSelectMultiple`): the attach window (첨부 · 라이브러리 · 파일함 · Save ·
 * 캐릭터 · 스타일) behind a button, or with `uploadOnly` a drop area that only takes the person's own file.
 */
export function ImageAttachmentPickerButton({
  label,
  modalTitle,
  disabled = false,
  allowSaveDialog = true,
  preserveOriginal = false,
  uploadOnly = false,
  selectedImage,
  onRemove,
  onSelect,
  open,
  onOpenChange,
  hideTrigger = false,
  savedSource,
  maxCount = 1,
  onSelectMultiple,
}: ImageAttachmentPickerButtonProps) {
  const { showSnackbar } = useSnackbar()
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false)
  const isOpen = open ?? uncontrolledOpen
  const setIsOpen = (nextOpen: boolean) => {
    setUncontrolledOpen(nextOpen)
    onOpenChange?.(nextOpen)
  }
  const [saveOpen, setSaveOpen] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [selectedSaveIds, setSelectedSaveIds] = useState<string[]>([])
  const [saveSearch, setSaveSearch] = useState('')
  const debouncedSaveSearch = useDebouncedValue(saveSearch.trim())
  const [saveSession, setSaveSession] = useState(0)
  const refreshSaveOnOpen = useRef(false)
  const saveSnapshot = useRef<{ session: number; id: string | null } | null>(null)
  const [imageSaveOptions, setImageSaveOptions] = useState<ImageSaveSettings>(DEFAULT_IMAGE_SAVE_SETTINGS)
  const [pendingImageSave, setPendingImageSave] = useState<PendingImageSaveState | null>(null)
  const { canViewImages } = useImagePermissions()
  const { canAttach, canBrowseLibrary, canPick } = useAttachAccess()
  // The character's or style's image being imported; set again by every import, so it never sticks to a later one.
  const originRef = useRef<ImageAttachmentOrigin | undefined>(undefined)
  const select = (image: SelectedImageDraft) => onSelect(image, originRef.current)
  const appSettingsQuery = useQuery({
    queryKey: ['image-viewer-settings'],
    enabled: canViewImages,
    queryFn: getImageViewerSettings,
  })

  const saveImagesQuery = useInfiniteQuery({
    queryKey: ['image-attachment-save-images', saveSession, debouncedSaveSearch],
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      if (saveSnapshot.current?.session !== saveSession) saveSnapshot.current = { session: saveSession, id: null }
      const refresh = pageParam === null && refreshSaveOnOpen.current
      if (refresh) refreshSaveOnOpen.current = false
      const page = await listGenerationSaveImages({
        limit: 60,
        search: debouncedSaveSearch,
        cursor: pageParam,
        snapshot: !refresh && pageParam === null ? saveSnapshot.current.id : undefined,
        refresh,
      })
      if (saveSnapshot.current?.session === saveSession) saveSnapshot.current.id = page.snapshot
      return page
    },
    getNextPageParam: (page) => page.nextCursor,
    gcTime: 0,
    refetchOnWindowFocus: false,
    enabled: canBrowseLibrary && isOpen && saveOpen && saveSearch.trim() === debouncedSaveSearch,
  })

  useEffect(() => {
    if (!isOpen) return
    setSaveOpen(false)
    setSelectedSaveIds([])
    setSaveSearch('')
  }, [isOpen])

  const saveImageRecords = useMemo(() => (saveImagesQuery.data?.pages ?? []).flatMap((page) => page.items.map(toSaveBrowserImageRecord)), [saveImagesQuery.data])

  const effectiveImageSaveSettings = appSettingsQuery.data?.imageSave ?? DEFAULT_IMAGE_SAVE_SETTINGS
  const converts = !preserveOriginal && effectiveImageSaveSettings.applyToGenerationAttachments

  useEffect(() => {
    if (!pendingImageSave) {
      return
    }

    setImageSaveOptions(effectiveImageSaveSettings)
  }, [effectiveImageSaveSettings, pendingImageSave])

  /** One picked source as the caller gets it: unchanged, or converted by the save settings; null when the save dialog takes it over. */
  const prepareSelectedImage = async (fileName: string, input: ImageSaveOutputInput, library: LibraryImageSource | undefined, allowDialog: boolean): Promise<SelectedImageDraft | null> => {
    if (converts && effectiveImageSaveSettings.alwaysShowDialog && allowDialog) {
      const sourceInfo = await loadImageSaveSourceInfo(input)
      setIsOpen(false)
      setPendingImageSave({ fileName, input, sourceInfo, libraryHash: library?.hash })
      return null
    }

    return buildAttachmentDraft(fileName, input, library, effectiveImageSaveSettings, preserveOriginal)
  }

  /** Finalize one selected image source using the current image-save settings. */
  const finalizeSelectedImage = async (fileName: string, input: ImageSaveOutputInput, library?: LibraryImageSource) => {
    const draft = await prepareSelectedImage(fileName, input, library, allowSaveDialog)
    if (!draft) return
    select(draft)
    setIsOpen(false)
  }

  /** Several picks at once: each converted as a single pick is, then handed over together. */
  const importMany = async (picks: Array<() => Promise<SelectedImageDraft | null>>) => {
    try {
      setIsImporting(true)
      originRef.current = undefined
      const images: SelectedImageDraft[] = []
      for (const pick of picks) {
        const image = await pick()
        if (image) images.push(image)
      }
      if (images.length > 0) onSelectMultiple?.(images)
      setIsOpen(false)
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '이미지를 가져오지 못했어.', en: 'Could not import the image.' }), tone: 'error' })
    } finally {
      setIsImporting(false)
    }
  }

  /** Apply the pending save-options dialog and close it after updating the caller field. */
  const handleConfirmImageSave = async () => {
    if (!pendingImageSave) {
      return
    }

    try {
      setIsImporting(true)
      const output = await buildImageSaveOutput(pendingImageSave.input, imageSaveOptions)
      select(withSourceHash(buildSelectedImageDraftFromDataUrl(output.dataUrl, buildImageSaveOutputFileName(pendingImageSave.fileName, output.format)), pendingImageSave.libraryHash))
      setPendingImageSave(null)
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '이미지 저장 옵션을 적용하지 못했어.', en: 'Could not apply image save options.' }), tone: 'error' })
    } finally {
      setIsImporting(false)
    }
  }

  /** Import one picker file and close after updating the caller field. */
  const handleImportUploadFile = async (file: File | null) => {
    if (!file) {
      return
    }

    if (!file.type.startsWith('image/')) {
      showSnackbar({ message: t({ ko: '이미지 파일만 첨부할 수 있어.', en: 'Only image files can be attached.' }), tone: 'error' })
      return
    }

    try {
      setIsImporting(true)
      originRef.current = undefined
      await finalizeSelectedImage(file.name, {
        source: file,
        sourceMimeType: file.type,
      })
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '이미지를 불러오지 못했어.', en: 'Could not load the image.' }), tone: 'error' })
    } finally {
      setIsImporting(false)
    }
  }

  const multiple = Boolean(onSelectMultiple) && maxCount > 1
  const handleUploadPick = (files: File[]) => {
    if (!multiple) {
      void handleImportUploadFile(files[0])
      return
    }
    const images = files.filter((file) => file.type.startsWith('image/')).slice(0, maxCount)
    if (images.length === 0) {
      showSnackbar({ message: t({ ko: '이미지 파일만 첨부할 수 있어.', en: 'Only image files can be attached.' }), tone: 'error' })
      return
    }
    void importMany(images.map((file) => () => prepareSelectedImage(file.name, { source: file, sourceMimeType: file.type }, undefined, false)))
  }

  /** Handle one file input selection from the upload tab. */
  const handleUploadFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null
    event.currentTarget.value = ''
    await handleImportUploadFile(file)
  }

  /** Import one library, stored or save-folder image and convert it back into the inline draft shape. */
  const handleImportExistingImage = async (image: { name: string; mimeType?: string | null; sources: string[]; libraryHash?: string }) => {
    const sourceCandidates = image.sources
    if (sourceCandidates.length === 0) {
      showSnackbar({ message: t({ ko: '선택한 이미지 URL을 찾지 못했어.', en: 'Could not find the selected image URL.' }), tone: 'error' })
      return
    }

    try {
      setIsImporting(true)
      originRef.current = undefined
      const { blob, index } = await fetchFirstImageBlob(sourceCandidates)
      // A library pick lists its file first, then its thumbnail.
      await finalizeSelectedImage(image.name, {
        source: blob,
        sourceMimeType: blob.type || image.mimeType || undefined,
      }, image.libraryHash ? { hash: image.libraryHash, original: index === 0 } : undefined)
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '이미지를 가져오지 못했어.', en: 'Could not import the image.' }), tone: 'error' })
    } finally {
      setIsImporting(false)
    }
  }

  /** Import a character's or an art style's image: a character's is a library image and keeps its hash. */
  const handleImportLibraryItemImage = async (image: LibraryItemImage, origin: ImageAttachmentOrigin) => {
    try {
      setIsImporting(true)
      originRef.current = origin
      const response = await fetch(image.url, { credentials: 'include' })
      if (!response.ok) throw new Error(`Failed to fetch image: ${response.status}`)
      const blob = await response.blob()
      const extension = blob.type.split('/')[1]?.split(/[;+]/)[0]
      const baseName = image.name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'reference'
      await finalizeSelectedImage(extension ? `${baseName}.${extension}` : baseName, { source: blob, sourceMimeType: blob.type || undefined }, image.libraryHash ? { hash: image.libraryHash, original: true } : undefined)
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '이미지를 가져오지 못했어.', en: 'Could not import the image.' }), tone: 'error' })
    } finally {
      setIsImporting(false)
    }
  }

  const uploadDropZone = useDropZoneState<HTMLButtonElement>({
    onDropFiles: (files) => {
      const imageFile = files.find((file) => file.type.startsWith('image/')) ?? files[0] ?? null
      void handleImportUploadFile(imageFile)
    },
  })

  const handleSaveSelectionChange = (nextIds: string[]) => {
    setSelectedSaveIds(nextIds.slice(-1))
  }

  if (uploadOnly) {
    const uploadDisabled = disabled || isImporting || !canAttach

    return (
      <>
        <input ref={inputRef} type="file" accept="image/*" hidden onChange={(event) => void handleUploadFileChange(event)} />

        <MediaFileDropSurface
          ariaLabel={selectedImage ? t('uploadPageSections.replaceSelectedImage') : t({ ko: '{label} 업로드', en: 'Upload {label}' }, { label })}
          active={uploadDropZone.isDragActive}
          disabled={uploadDisabled}
          onClick={() => inputRef.current?.click()}
          onDrop={uploadDropZone.handleDrop}
          onDragEnter={uploadDropZone.handleDragEnter}
          onDragOver={uploadDropZone.handleDragOver}
          onDragLeave={uploadDropZone.handleDragLeave}
          actions={selectedImage ? (
            <>
              <IconButton
                variant="secondary"
                size="icon-sm"
                disabled={uploadDisabled}
                onClick={() => inputRef.current?.click()}
                label={t('uploadPageSections.replaceSelectedImage')}
              >
                <RefreshCw />
              </IconButton>
              <IconButton
                variant="destructive"
                size="icon-sm"
                disabled={uploadDisabled}
                onClick={() => {
                  if (onRemove) {
                    onRemove()
                    return
                  }

                  onSelect()
                }}
                label={t('uploadPageSections.removeSelectedImage')}
              >
                <Trash2 />
              </IconButton>
            </>
          ) : undefined}
        >
          {selectedImage ? (
            <div className="w-full space-y-2">
              <InlineMediaPreview
                src={selectedImage.dataUrl}
                mimeType={selectedImage.mimeType}
                fileName={selectedImage.fileName}
                alt={label}
                frameClassName="w-full bg-transparent p-0"
                mediaClassName="max-h-40 w-full object-contain"
              />
              <div className="truncate px-2 text-center text-xs text-muted-foreground" title={selectedImage.fileName}>{selectedImage.fileName}</div>
            </div>
          ) : undefined}
        </MediaFileDropSurface>
      </>
    )
  }

  const extraTabs: AttachExtraTab[] = [
    ...(savedSource && canBrowseLibrary ? [{ value: 'saved', label: savedSource.label, content: savedSource.content, leading: true }] : []),
    ...(canBrowseLibrary ? [
      {
        value: 'save',
        label: 'Save',
        content: (
          <ImageAttachmentBrowserSection
            searchValue={saveSearch}
            searchPlaceholder={t({ ko: 'save 이미지 이름 검색', en: 'Search save images by name' })}
            items={saveImageRecords}
            selectedIds={selectedSaveIds}
            onSelectedIdsChange={handleSaveSelectionChange}
            onSearchChange={setSaveSearch}
            isLoading={saveImagesQuery.isLoading}
            hasMore={saveImagesQuery.hasNextPage}
            isLoadingMore={saveImagesQuery.isFetching}
            onLoadMore={() => saveImagesQuery.fetchNextPage()}
            renderSelectedAction={(image) => (
              <Button
                type="button"
                size="icon-sm"
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation()
                  void handleImportExistingImage({ name: getImageListDisplayName(image), mimeType: image.mime_type, sources: recordImageSources(image) })
                }}
                disabled={isImporting}
                aria-label={t({ ko: '이미지 선택', en: 'Select image' })}
                title={t({ ko: '이미지 선택', en: 'Select image' })}
              >
                {isImporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
              </Button>
            )}
          />
        ),
      },
      ...([['character', t({ ko: '캐릭터', en: 'Character' })], ['style', t({ ko: '스타일', en: 'Art style' })]] as const).map(([kind, tabLabel]) => ({
        value: kind,
        label: tabLabel,
        content: <LibraryItemImageSource key={kind} kind={kind} busy={isImporting} onPick={(image) => void handleImportLibraryItemImage(image, kind === 'style' ? 'art-style' : 'character')} />,
      })),
    ] : []),
  ]

  return (
    <>
      {hideTrigger || !canPick ? null : (
        <IconButton variant="secondary" disabled={disabled} onClick={() => setIsOpen(true)} label={label}>
          <ImagePlus />
        </IconButton>
      )}

      {isOpen ? (
        <AttachModal
          title={modalTitle ?? t({ ko: '이미지 선택', en: 'Select image' })}
          busy={isImporting}
          upload={{ accept: 'image/*', multiple, onPick: handleUploadPick }}
          library={{
            maxCount: multiple ? maxCount : 1,
            mediaKind: 'image',
            applyLabel: t({ ko: '불러오기', en: 'Load' }),
            onPick: (images) => {
              if (!multiple) {
                const [image] = images
                void handleImportExistingImage({ name: image.name, mimeType: image.mimeType, sources: libraryImageSources(image.compositeHash), libraryHash: image.compositeHash })
                return
              }
              void importMany(images.map((image) => async () => {
                const { blob, index } = await fetchFirstImageBlob(libraryImageSources(image.compositeHash))
                return prepareSelectedImage(image.name, { source: blob, sourceMimeType: blob.type || image.mimeType || undefined }, { hash: image.compositeHash, original: index === 0 }, false)
              }))
            },
          }}
          files={{
            accept: converts ? CONVERTIBLE_STORED_IMAGE_EXTENSIONS : STORED_IMAGE_EXTENSIONS,
            pickLabel: () => t({ ko: '불러오기', en: 'Load' }),
            onPick: (entries) => {
              const limit = multiple ? maxCount : 1
              if (entries.length > limit) {
                showSnackbar({ message: t({ ko: '이미지는 {count}장까지 고를 수 있어.', en: 'Choose up to {count} image(s).' }, { count: limit }), tone: 'error' })
                return
              }
              if (!multiple) {
                const [entry] = entries
                void handleImportExistingImage({ name: entry.name, sources: [storedFileViewUrl(entry.id)] })
                return
              }
              void importMany(entries.map((entry) => async () => {
                const { blob } = await fetchFirstImageBlob([storedFileViewUrl(entry.id)])
                return prepareSelectedImage(entry.name, { source: blob, sourceMimeType: blob.type || undefined }, undefined, false)
              }))
            },
          }}
          extraTabs={extraTabs}
          onTabChange={(tab) => {
            if (tab === 'save' && !saveOpen) {
              refreshSaveOnOpen.current = true
              setSaveSession((session) => session + 1)
            }
            setSaveOpen(tab === 'save')
          }}
          onClose={() => setIsOpen(false)}
        />
      ) : null}

      <ImageSaveOptionsModal
        open={pendingImageSave !== null}
        title={t({ ko: '이미지 저장', en: 'Save image' })}
        options={imageSaveOptions}
        sourceInfo={pendingImageSave?.sourceInfo ?? null}
        isSaving={isImporting}
        onClose={() => {
          if (!isImporting) {
            setPendingImageSave(null)
          }
        }}
        onOptionsChange={(patch) => setImageSaveOptions((current) => ({ ...current, ...patch }))}
        onConfirm={() => void handleConfirmImageSave()}
      />
    </>
  )
}

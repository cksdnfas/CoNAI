import { buildApiUrl, triggerBlobDownload } from '@/lib/api-client'
import { createApiFallbackError } from '@/i18n/api-error-fallbacks'
import {
  downloadSingleMedia,
  getDownloadFileName,
  prepareDownloadTarget,
  readDownloadBlob,
  saveDownloadBlob,
  type SingleMediaDownloadSource,
} from '@/lib/download-utils'
import { ApiRequestError, requestApiData, requestJson } from '@/lib/api-request'
import type { ApiResponse, ImageListPayload, ImageRecord } from '@/types/image'
import type { SimilaritySortBy, SimilaritySortOrder } from '@conai/shared'
import type { PromptSimilarityQueryResult, SimilarityQueryResult } from '@/types/similarity'
import type { AutoTestKaloscopeResult } from './api-settings-kaloscope'
import type { AutoTestTaggerResult } from './api-settings-tagger'

interface ComplexImageSearchRequest {
  complex_filter: {
    exclude_group?: Array<Record<string, unknown>>
    or_group?: Array<Record<string, unknown>>
    and_group?: Array<Record<string, unknown>>
  }
  /** Only images matching this description, best match first (sortBy/sortOrder are ignored). */
  meaning?: { text: string }
  page?: number
  limit?: number
  sortBy?: 'first_seen_date' | 'upload_date' | 'filename' | 'file_size' | 'width' | 'height'
  sortOrder?: 'ASC' | 'DESC'
  pagination?: 'offset' | 'cursor'
  cursorValue?: string | number | null
  cursorHash?: string | null
  includeTotal?: boolean
  /** Leave out media in these custom groups (the Home gallery's hidden groups). */
  exclude_group_ids?: number[]
}

export interface LibraryImagesCursor {
  cursorDate?: string | null
  cursorHash?: string | null
  cursorValue?: string | number | null
}

export function nextLibraryImagesCursor(page: ImageListPayload, search: boolean): LibraryImagesCursor | undefined {
  if (!page.hasMore || !page.nextCursorHash) return
  if (search) return page.nextCursorValue === undefined ? undefined : { cursorValue: page.nextCursorValue, cursorHash: page.nextCursorHash }
  if (page.nextCursorDate) return { cursorDate: page.nextCursorDate, cursorHash: page.nextCursorHash }
}

export async function getImages(params?: {
  page?: number
  limit?: number
  pagination?: 'offset' | 'cursor'
  cursorDate?: string | null
  cursorHash?: string | null
  includeTotal?: boolean
  /** First-seen date direction; the cursor feed orders by nothing else. */
  sortOrder?: 'ASC' | 'DESC'
  /** Cursor feed only: leave out media in these custom groups. */
  excludeGroupIds?: number[]
}, init?: RequestInit) {
  const searchParams = new URLSearchParams()
  searchParams.set('page', String(params?.page ?? 1))
  searchParams.set('limit', String(params?.limit ?? 12))
  searchParams.set('sortBy', 'first_seen_date')
  searchParams.set('sortOrder', params?.sortOrder ?? 'DESC')
  if (params?.pagination === 'cursor') {
    searchParams.set('pagination', 'cursor')
    searchParams.set('include_total', params.includeTotal ? 'true' : 'false')
    if (params.cursorDate) {
      searchParams.set('cursor_date', params.cursorDate)
    }
    if (params.cursorHash) {
      searchParams.set('cursor_hash', params.cursorHash)
    }
    if (params.excludeGroupIds?.length) {
      searchParams.set('exclude_group_ids', params.excludeGroupIds.join(','))
    }
  }

  const response = await requestJson<ApiResponse<ImageListPayload>>(`/api/images?${searchParams.toString()}`, init)
  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.list.load')
  }
  return response.data
}

/**
 * Visible-library total, fetched on its own.
 *
 * The home feed no longer asks the first page for a total: counting the whole
 * library is the single most expensive query on that path, so the grid renders
 * first and this fills the counter in afterwards. `excludeGroupIds` leaves out the media of those custom groups.
 */
export async function getImagesCount(excludeGroupIds: number[] = [], init?: RequestInit) {
  const query = excludeGroupIds.length > 0 ? `?exclude_group_ids=${excludeGroupIds.join(',')}` : ''
  const response = await requestJson<ApiResponse<{ total: number }>>(`/api/images/count${query}`, init)
  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.list.load')
  }
  return response.data
}

export async function searchImagesComplex(input: ComplexImageSearchRequest, init?: RequestInit) {
  const response = await requestJson<ApiResponse<ImageListPayload>>(`/api/images/search/complex`, {
    ...init,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    body: JSON.stringify(input),
  })

  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.search.load')
  }

  return response.data
}

export const IMAGE_BATCH_MAX_COUNT = 500

/** Load compact library records in the requested order, up to IMAGE_BATCH_MAX_COUNT. */
export async function getImagesBatch(compositeHashes: string[], init?: RequestInit) {
  const response = await requestJson<ApiResponse<ImageListPayload>>('/api/images/batch', {
    ...init,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
    body: JSON.stringify({ composite_hashes: compositeHashes }),
  })
  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.list.load')
  }
  return response.data.images
}

type ImageDetailRequestSource = Pick<ImageRecord, 'detail_url' | 'detail_scope_key'>

/**
 * How long an image detail stays fresh. Edits and postprocess events invalidate the `['image-detail', hash]` prefix,
 * so this only stops the open-after-prefetch and back-and-forth navigation from fetching the same record again.
 */
export const IMAGE_DETAIL_STALE_TIME_MS = 15_000

/** Keep gallery and authorized scoped-detail caches separate while preserving hash-prefix invalidation. */
export function getImageDetailQueryKey(compositeHash: string, source?: ImageDetailRequestSource | null) {
  return ['image-detail', compositeHash, source?.detail_scope_key || 'gallery'] as const
}

/** Resolve the authorized detail endpoint carried by a feed item, or use the normal gallery endpoint. */
export function getImageDetailRequestUrl(compositeHash: string, source?: ImageDetailRequestSource | null) {
  return source?.detail_url || `/api/images/${compositeHash}`
}

export async function getImage(compositeHash: string, init?: RequestInit, source?: ImageDetailRequestSource | null) {
  const response = await requestJson<ApiResponse<ImageRecord>>(getImageDetailRequestUrl(compositeHash, source), init)
  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.detail.load')
  }
  return response.data
}

/** Extract the tags of a library item; answers when the run ends (the first one may download a model). */
export const tagLibraryImage = (compositeHash: string) => requestApiData<Pick<ImageRecord, 'composite_hash' | 'auto_tags' | 'rating_score'>>(`/api/images/${compositeHash}/tag`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'missing' }) }, { timeoutMs: 300_000 })

function metadataRewriteHeaders(response: Response) {
  return {
    rewriteState: (response.headers.get('X-CoNAI-Metadata-Rewrite') as RewriteMetadataDownloadResult['rewriteState'] | null) ?? 'unknown',
    xmpState: (response.headers.get('X-CoNAI-Metadata-XMP') as RewriteMetadataDownloadResult['xmpState'] | null) ?? 'unknown',
    exifState: (response.headers.get('X-CoNAI-Metadata-EXIF') as RewriteMetadataDownloadResult['exifState'] | null) ?? 'unknown',
  }
}

export async function deleteImagesBulk(compositeHashes: string[]) {
  const response = await requestJson<ApiResponse<{
    message: string
    details: {
      deleted: number
      failed: number
      errors: string[]
      failedHashes?: string[]
      recycleBinEntries: string[]
    }
  }>>('/api/images/bulk', {
    method: 'DELETE',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ compositeHashes }),
  })

  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.bulkDelete')
  }

  return response.data
}

export async function getImageDuplicates(compositeHash: string, threshold = 5, init?: RequestInit) {
  const response = await requestJson<ApiResponse<SimilarityQueryResult>>(`/api/images/${compositeHash}/duplicates?threshold=${threshold}`, init)
  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.duplicates.load')
  }
  return response.data
}

export async function getSimilarImages(
  compositeHash: string,
  params?: {
    threshold?: number
    limit?: number
    includeColorSimilarity?: boolean
    perceptualWeight?: number
    dHashWeight?: number
    aHashWeight?: number
    colorWeight?: number
    perceptualThreshold?: number
    dHashThreshold?: number
    aHashThreshold?: number
    colorThreshold?: number
    useMetadataFilter?: boolean
    sortBy?: SimilaritySortBy
    sortOrder?: SimilaritySortOrder
  },
  init?: RequestInit,
) {
  const searchParams = new URLSearchParams()
  searchParams.set('threshold', String(params?.threshold ?? 15))
  searchParams.set('limit', String(params?.limit ?? 24))
  searchParams.set('includeColorSimilarity', String(params?.includeColorSimilarity ?? false))
  searchParams.set('perceptualWeight', String(params?.perceptualWeight ?? 50))
  searchParams.set('dHashWeight', String(params?.dHashWeight ?? 30))
  searchParams.set('aHashWeight', String(params?.aHashWeight ?? 20))
  searchParams.set('colorWeight', String(params?.colorWeight ?? 0))
  searchParams.set('perceptualThreshold', String(params?.perceptualThreshold ?? params?.threshold ?? 15))
  searchParams.set('dHashThreshold', String(params?.dHashThreshold ?? 18))
  searchParams.set('aHashThreshold', String(params?.aHashThreshold ?? 20))
  searchParams.set('colorThreshold', String(params?.colorThreshold ?? 0))
  searchParams.set('useMetadataFilter', String(params?.useMetadataFilter ?? false))
  searchParams.set('sortBy', params?.sortBy ?? 'similarity')
  searchParams.set('sortOrder', params?.sortOrder ?? 'DESC')

  const response = await requestJson<ApiResponse<SimilarityQueryResult>>(`/api/images/${compositeHash}/similar?${searchParams.toString()}`, init)
  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.similar.load')
  }
  return response.data
}

export type VectorSimilarityBasis = 'content' | 'style'

/** Which embedding searches one image can take part in (it has an image vector / a style vector). */
export async function getImageVectorAvailability(compositeHash: string, init?: RequestInit) {
  const response = await requestJson<ApiResponse<Record<VectorSimilarityBasis, boolean>>>(`/api/images/${compositeHash}/vector-similarity`, init)
  if (!response.success || !response.data) {
    throw createApiFallbackError(response.error, 'images.vectorSimilar.load')
  }
  return response.data
}

/** Images closest to one image by what it shows (content) or by its drawing style; `similarity` is cosine × 100. */
export async function getVectorSimilarImages(compositeHash: string, basis: VectorSimilarityBasis, limit: number, init?: RequestInit) {
  const response = await requestJson<ApiResponse<{ similar: Array<{ image: ImageRecord; similarity: number }>; total: number }>>(
    `/api/images/${compositeHash}/similar-${basis}?limit=${Math.max(1, Math.round(limit))}`,
    init,
  )
  if (!response.success || !response.data) {
    throw createApiFallbackError(response.error, 'images.vectorSimilar.load')
  }
  return response.data
}

export async function getPromptSimilarImages(compositeHash: string, limit?: number, init?: RequestInit) {
  const searchParams = new URLSearchParams()
  if (typeof limit === 'number' && Number.isFinite(limit)) {
    searchParams.set('limit', String(Math.max(1, Math.round(limit))))
  }

  const query = searchParams.toString()
  const response = await requestJson<ApiResponse<PromptSimilarityQueryResult>>(`/api/images/prompt-similarity/by-image/${compositeHash}${query ? `?${query}` : ''}`, init)
  if (!response.success) {
    throw createApiFallbackError(response.error, 'images.promptSimilar.load')
  }
  return response.data
}

/** Build the best available source URL for opening one existing image in the editor. */
export function getExistingImageEditorSourceUrl(image?: ImageRecord | null) {
  if (!image) {
    return null
  }

  if (image.composite_hash) {
    return `/api/images/${image.composite_hash}/file`
  }

  return image.image_url || image.thumbnail_url || null
}

export type ImageDownloadType = 'thumbnail' | 'original'

export function buildImageDownloadUrl(compositeHash: string, type: ImageDownloadType = 'original') {
  const searchParams = new URLSearchParams()
  searchParams.set('type', type)
  return buildApiUrl(`/api/images/${compositeHash}/download?${searchParams.toString()}`)
}

export async function downloadImageSelection(
  compositeHashes: string[],
  type: ImageDownloadType = 'original',
  source?: SingleMediaDownloadSource,
) {
  if (compositeHashes.length === 0) {
    return
  }

  if (compositeHashes.length === 1) {
    const compositeHash = compositeHashes[0]
    await downloadSingleMedia(
      buildImageDownloadUrl(compositeHash, type),
      compositeHash,
      type,
      source,
      'Single download failed',
    )
    return
  }

  const fallbackFileName = `conai-images-${type}-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-')}.zip`
  const target = await prepareDownloadTarget(fallbackFileName)
  if (!target) {
    return
  }

  const response = await fetch(buildApiUrl('/api/images/download/batch'), {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/zip',
    },
    body: JSON.stringify({ compositeHashes, type }),
  })

  const blob = await readDownloadBlob(response, `Batch download failed: ${response.status}`)
  const fileName = getDownloadFileName(response.headers.get('Content-Disposition'), fallbackFileName)

  await saveDownloadBlob(target, blob, fileName)
}

export interface UploadBatchResultItem {
  id: number | string
  composite_hash: string | null
  filename: string
  original_name: string
  thumbnail_url: string
  file_size: number
  mime_type: string
  width: number | null
  height: number | null
  upload_date: string
}

export interface UploadBatchFailure {
  filename: string
  error: string
}

export interface UploadBatchResult {
  uploaded: UploadBatchResultItem[]
  failed: UploadBatchFailure[]
  total: number
  successful: number
  failed_count: number
}

export interface UploadTransferProgress {
  loaded: number
  total: number | null
  percent: number | null
}

/** Upload request failure that keeps the HTTP status so callers can explain it to the user. */
export class UploadRequestError extends Error {
  /** HTTP status; 0 for a network failure, null when the server answered 2xx with an unusable body. */
  readonly status: number | null
  readonly retryAfterSeconds: number | null

  constructor(message: string, status: number | null, retryAfterSeconds: number | null = null) {
    super(message)
    this.name = 'UploadRequestError'
    this.status = status
    this.retryAfterSeconds = retryAfterSeconds
  }
}

function readRetryAfterSeconds(xhr: XMLHttpRequest) {
  const value = Number(xhr.getResponseHeader('Retry-After'))
  return Number.isFinite(value) && value > 0 ? value : null
}

/** Server-side outcome of one streamed upload request, keyed by the order files were sent in. */
export interface UploadStreamBatchOutcome {
  uploaded: UploadBatchResultItem[]
  failed: UploadBatchFailure[]
  /** Request indexes the server saved. */
  succeededIndexes: number[]
  /** Request indexes the stream ended without reporting (e.g. the connection dropped mid-processing). */
  unreportedIndexes: number[]
}

export interface UploadStreamCallbacks {
  /** Request-body transfer progress. */
  onTransferProgress?: (progress: UploadTransferProgress) => void
  /** The whole request body has been sent; the server is now processing. */
  onTransferComplete?: () => void
  /** The server finished (saved or rejected) another file of this request. */
  onFileProcessed?: (processedCount: number, totalCount: number) => void
}

type UploadStreamEvent = {
  type?: string
  index?: number
  filename?: string
  error?: string
  data?: UploadBatchResultItem
}

/** Split complete SSE frames off a text buffer and return their `data:` payloads plus the unconsumed tail. */
function takeUploadStreamEvents(buffer: string) {
  const frames = buffer.replace(/\r\n?/g, '\n').split('\n\n')
  const rest = frames.pop() ?? ''
  const events: UploadStreamEvent[] = []

  for (const frame of frames) {
    const data = frame
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''))
      .join('\n')

    if (!data) {
      continue
    }

    try {
      events.push(JSON.parse(data) as UploadStreamEvent)
    } catch {
      // Ignore a malformed frame; the file it described is reported as unconfirmed.
    }
  }

  return { events, rest }
}

/** POST a multipart upload to an SSE endpoint, reporting transfer bytes and then per-file server processing. */
function uploadFormDataWithProcessingStream(path: string, formData: FormData, fileCount: number, callbacks: UploadStreamCallbacks) {
  return new Promise<UploadStreamBatchOutcome>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', buildApiUrl(path))
    xhr.withCredentials = true
    xhr.setRequestHeader('Accept', 'text/event-stream')

    const uploaded: UploadBatchResultItem[] = []
    const failed: UploadBatchFailure[] = []
    const succeededIndexes: number[] = []
    const reported = new Set<number>()
    let consumedLength = 0
    let pending = ''
    let streamStarted = false

    const isEventStreamResponse = () =>
      xhr.status >= 200 && xhr.status < 300 && (xhr.getResponseHeader('Content-Type') ?? '').includes('text/event-stream')

    const handleEvent = (event: UploadStreamEvent) => {
      const index = event.index
      if ((event.type !== 'complete' && event.type !== 'error') || typeof index !== 'number' || index < 0 || index >= fileCount || reported.has(index)) {
        return
      }

      reported.add(index)
      if (event.type === 'complete') {
        succeededIndexes.push(index)
        if (event.data) {
          uploaded.push(event.data)
        }
      } else {
        failed.push({ filename: event.filename ?? '', error: event.error || 'Processing failed' })
      }
      callbacks.onFileProcessed?.(reported.size, fileCount)
    }

    const drainResponse = (final: boolean) => {
      if (!isEventStreamResponse()) {
        return
      }

      streamStarted = true
      const text = xhr.responseText
      pending += text.slice(consumedLength)
      consumedLength = text.length

      const { events, rest } = takeUploadStreamEvents(final ? `${pending}\n\n` : pending)
      pending = final ? '' : rest
      events.forEach(handleEvent)
    }

    const settleStream = () => {
      const unreportedIndexes: number[] = []
      for (let index = 0; index < fileCount; index += 1) {
        if (!reported.has(index)) {
          unreportedIndexes.push(index)
        }
      }
      resolve({ uploaded, failed, succeededIndexes, unreportedIndexes })
    }

    xhr.upload.onprogress = (event) => {
      callbacks.onTransferProgress?.({
        loaded: event.loaded,
        total: event.lengthComputable ? event.total : null,
        percent: event.lengthComputable && event.total > 0 ? Math.min(100, Math.round((event.loaded / event.total) * 100)) : null,
      })
    }

    xhr.upload.onload = () => {
      callbacks.onTransferComplete?.()
    }

    xhr.onprogress = () => {
      drainResponse(false)
    }

    xhr.onerror = () => {
      // Once the server started streaming, some files may already be saved; report what was confirmed.
      if (streamStarted) {
        settleStream()
        return
      }
      reject(new UploadRequestError('Network request failed', 0))
    }

    xhr.onload = () => {
      if (isEventStreamResponse()) {
        drainResponse(true)
        settleStream()
        return
      }

      try {
        const payload = JSON.parse(xhr.responseText || '{}') as ApiResponse<unknown>
        const isSuccessStatus = xhr.status >= 200 && xhr.status < 300
        reject(new UploadRequestError(
          payload.error || (isSuccessStatus ? 'Invalid server response' : `Request failed: ${xhr.status}`),
          isSuccessStatus ? null : xhr.status,
          readRetryAfterSeconds(xhr),
        ))
      } catch {
        reject(new UploadRequestError('Invalid server response', xhr.status >= 200 && xhr.status < 300 ? null : xhr.status, readRetryAfterSeconds(xhr)))
      }
    }

    xhr.send(formData)
  })
}

export async function uploadMultipleImages(
  files: File[],
  callbacks: UploadStreamCallbacks = {},
  imageSaveOptions?: {
    enabled?: boolean
    format?: 'original' | 'png' | 'jpeg' | 'webp'
    quality?: number
    resizeEnabled?: boolean
    maxPixels?: number
  },
) {
  const formData = new FormData()
  files.forEach((file) => formData.append('images', file))

  if (imageSaveOptions) {
    formData.append('enabled', String(Boolean(imageSaveOptions.enabled)))
    if (imageSaveOptions.format) {
      formData.append('format', imageSaveOptions.format)
    }
    if (typeof imageSaveOptions.quality === 'number') {
      formData.append('quality', String(imageSaveOptions.quality))
    }
    formData.append('resizeEnabled', String(Boolean(imageSaveOptions.resizeEnabled)))
    if (typeof imageSaveOptions.maxPixels === 'number') {
      formData.append('maxPixels', String(imageSaveOptions.maxPixels))
    }
  }

  return uploadFormDataWithProcessingStream('/api/images/upload-multiple-stream', formData, files.length, callbacks)
}

async function uploadImagePreviewFile<T>(endpoint: string, file: File) {
  const formData = new FormData()
  formData.append('image', file)

  return requestApiData<T>(endpoint, {
    method: 'POST',
    body: formData,
  })
}

export async function extractImageMetadataPreview(file: File) {
  return uploadImagePreviewFile<ImageRecord>('/api/images/extract-metadata', file)
}

export async function extractImageTaggerPreview(file: File) {
  return uploadImagePreviewFile<AutoTestTaggerResult>('/api/images/extract-tagger', file)
}

export async function extractImageKaloscopePreview(file: File) {
  return uploadImagePreviewFile<AutoTestKaloscopeResult>('/api/images/extract-kaloscope', file)
}

export interface ConvertWebPDownloadResult {
  fileName: string
  metadataState: 'preserved' | 'empty' | 'unknown'
}

export interface RewriteMetadataDownloadResult {
  fileName: string
  rewriteState: 'patched' | 'preserved' | 'unknown'
  xmpState: 'applied' | 'empty' | 'unknown'
  exifState: 'applied' | 'empty' | 'unknown'
}

export type MetadataPatchPayload = Record<string, string | number | null>

/** Image editor AI erase: fill the white part of `mask` in `image` (same-size crops) on the server. */
export async function inpaintImageRegion(image: Blob, mask: Blob, signal?: AbortSignal): Promise<Blob> {
  const formData = new FormData()
  formData.append('image', image, 'image.png')
  formData.append('mask', mask, 'mask.png')
  const response = await fetch(buildApiUrl('/api/image-editor/inpaint'), {
    method: 'POST',
    credentials: 'include',
    body: formData,
    signal,
  })
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string; errorType?: string } | null
    throw new ApiRequestError(body?.error || `Request failed: ${response.status}`, response.status, body?.errorType)
  }
  return response.blob()
}

/** Convert a single image file to WebP and trigger an immediate download. */
export async function downloadConvertedWebP(file: File, options?: { quality?: number }) {
  const formData = new FormData()
  formData.append('image', file)
  formData.append('quality', String(options?.quality ?? 90))

  const response = await fetch(buildApiUrl('/api/images/convert-webp'), {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'image/webp',
    },
    body: formData,
  })

  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || `Request failed: ${response.status}`)
  }

  const blob = await response.blob()
  const fallbackFileName = `${file.name.replace(/\.[^.]+$/, '') || 'converted-image'}.webp`
  const fileName = getDownloadFileName(response.headers.get('Content-Disposition'), fallbackFileName)
  const metadataState = (response.headers.get('X-CoNAI-WebP-Metadata') as ConvertWebPDownloadResult['metadataState'] | null) ?? 'unknown'

  triggerBlobDownload(blob, fileName)

  return {
    fileName,
    metadataState,
  } satisfies ConvertWebPDownloadResult
}

/** Rewrite image metadata and download the rewritten file immediately. */
export async function downloadRewrittenImage(
  file: File,
  options: {
    format: 'png' | 'jpeg' | 'webp'
    quality?: number
    metadataPatch?: MetadataPatchPayload
  },
) {
  const formData = new FormData()
  formData.append('image', file)
  formData.append('format', options.format)
  formData.append('quality', String(options.quality ?? 90))

  if (options.metadataPatch && Object.keys(options.metadataPatch).length > 0) {
    formData.append('metadataPatch', JSON.stringify(options.metadataPatch))
  }

  const response = await fetch(buildApiUrl('/api/images/rewrite-metadata'), {
    method: 'POST',
    credentials: 'include',
    body: formData,
  })

  const blob = await readDownloadBlob(response, `Request failed: ${response.status}`)
  const extension = options.format === 'jpeg' ? 'jpg' : options.format
  const fallbackFileName = `${file.name.replace(/\.[^.]+$/, '') || 'rewritten-image'}.${extension}`
  const fileName = getDownloadFileName(response.headers.get('Content-Disposition'), fallbackFileName)
  const { rewriteState, xmpState, exifState } = metadataRewriteHeaders(response)

  triggerBlobDownload(blob, fileName)

  return {
    fileName,
    rewriteState,
    xmpState,
    exifState,
  } satisfies RewriteMetadataDownloadResult
}

/** Rewrite metadata for one existing library image and download the rewritten file immediately. */
export async function downloadExistingImageWithRewrittenMetadata(
  compositeHash: string,
  options: {
    format: 'png' | 'jpeg' | 'webp'
    quality?: number
    metadataPatch?: MetadataPatchPayload
  },
) {
  const response = await fetch(buildApiUrl(`/api/images/${compositeHash}/rewrite-metadata/download`), {
    method: 'POST',
    credentials: 'include',
    headers: {
      Accept: 'application/octet-stream',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      format: options.format,
      quality: options.quality ?? 90,
      metadataPatch: options.metadataPatch,
    }),
  })

  const blob = await readDownloadBlob(response, `Request failed: ${response.status}`)
  const fallbackFileName = `${compositeHash}.${options.format === 'jpeg' ? 'jpg' : options.format}`
  const fileName = getDownloadFileName(response.headers.get('Content-Disposition'), fallbackFileName)
  const { rewriteState, xmpState, exifState } = metadataRewriteHeaders(response)

  triggerBlobDownload(blob, fileName)

  return {
    fileName,
    rewriteState,
    xmpState,
    exifState,
  } satisfies RewriteMetadataDownloadResult
}

/** Persist one metadata patch onto an existing library image and return the updated image record. */
export async function saveImageMetadata(compositeHash: string, metadataPatch: MetadataPatchPayload) {
  return requestApiData<ImageRecord>(`/api/images/${compositeHash}/metadata`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ metadataPatch }),
  })
}

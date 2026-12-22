import fs from 'fs'
import path from 'path'
import sharp, { type Sharp } from 'sharp'
import { runtimePaths } from '../../config/runtimePaths'
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel'
import { ImageFileModel } from '../../models/Image/ImageFileModel'
import type { RuntimeJobRecord } from '../../types/runtimeJob'
import { CONTENT_RATING_BLOCKED, libraryMediaAllowed, type ContentRatingLimit } from '../contentRating'
import { ImageSafetyService } from '../imageSafetyService'
import { ImageManagementService } from '../imageManagementService'
import { assignGeneratedMediaToGroup } from '../generationTargetGroupService'
import { storeFile } from '../fileLibraryTransfer'
import { filePreviewMime } from '../fileStorePreview'
import { fileOwnerKey, FileStoreService } from '../fileStoreService'
import { saveMediaBytesToLibrary, saveMediaFileToLibrary, storeMediaBytesInLibrary } from '../libraryMediaIngest'
import { MediaPostprocessVisibilityService } from '../mediaPostprocessVisibilityService'
import { withoutServerFolders } from '../mediaTaggingRuns'
import { RuntimeJobRunner, type RuntimeJobContext } from '../runtimeJobs/runtimeJobRunner'
import { findLibraryMedia, resolveSpriteGroup, type LibraryMedia } from '../sprite/spriteLibrary'
import { inLane } from '../sprite/spriteService'
import { MAX_IMAGE_PIXELS } from '../sprite/spriteOptions'
import { probeVideo } from '../sprite/spriteFfmpeg'
import type { SpriteVideoInfo } from '../sprite/spriteOptions'
import {
  captureVideoFrame, CLIP_MIME, concatVideoFiles, encodeJoinSegment, encodeVideoClip, probeJoinStreams, shownFrame, sourceClipFormat,
  type ClipFormat, type FrameSelection, type JoinStreams,
} from './mediaEditFfmpeg'

interface EditTarget {
  groupId?: number
  groupPath?: string
  /** Video edits only: save into this shared folder (null = top level) instead of a library group. */
  saveTo?: { parentId: string | null }
  requestedByAccountId?: number | null
  contentRatingLimit: ContentRatingLimit
}
export interface SaveVideoFrameParams extends EditTarget {
  operation: 'save_video_frame'
  compositeHash: string
  atSeconds?: number[]
  position?: 'first' | 'middle' | 'last'
  frameIndex?: number
  format: 'png' | 'webp'
  /** `atSeconds` are a player's paused times: save the frame it shows there, not the first one after. */
  shown?: true
}
export interface CropImagesParams extends EditTarget {
  operation: 'crop_images'
  compositeHashes: string[]
  rect: { x: number; y: number; width: number; height: number }
}
export interface ConvertImagesParams extends EditTarget {
  operation: 'convert_images'
  compositeHashes: string[]
  format: 'png' | 'webp' | 'jpeg'
  quality: number
  background: string
  /** Cut first, in EXIF-oriented source pixels. */
  rect?: { x: number; y: number; width: number; height: number }
  /** Then resize: a missing side keeps the aspect ratio; scale applies when neither side is given. */
  resize?: { width?: number; height?: number; scale?: number; fit: 'contain' | 'cover' | 'fill' }
}
export interface ClipVideoParams extends EditTarget {
  operation: 'clip_video'
  compositeHash: string
  startSeconds: number
  endSeconds: number
  format?: 'mp4' | 'webm' | 'gif' | 'webp'
  fps?: number
  width?: number
  /** Re-encode so the cut lands on the asked times, not on the keyframes around them; a too-late end means the video's end. */
  exact?: boolean
}
export interface JoinVideosParams extends EditTarget {
  operation: 'join_videos'
  /** Output order; a hash may repeat. */
  compositeHashes: string[]
}
export type MediaEditParams = SaveVideoFrameParams | CropImagesParams | ConvertImagesParams | ClipVideoParams | JoinVideosParams
export interface MediaEditResult {
  /** null when the edit saved into the file store (`files`). */
  groupId: number | null
  saved: Array<{ source: string; compositeHash: string; seconds?: number }>
  files?: Array<{ source: string; fileId: string; name: string; seconds?: number }>
  identical: Array<{ source: string; compositeHash: string }>
  skipped: Array<{ source: string; reason: string }>
  failed: Array<{ source: string; error: string; seconds?: number; frame_index?: number; position?: 'first' | 'middle' | 'last' }>
  streamCopy?: boolean
}

/** Turns a source the params name into a file to read: the job reads ready library items, a workflow node its run's media. */
export type MediaEditSource = (source: string) => Promise<LibraryMedia>
type EditContext = Pick<RuntimeJobContext<MediaEditParams>, 'signal' | 'throwIfCancelled' | 'flush' | 'report' | 'recordError' | 'yield'>

const DEFAULT_GROUP = {
  save_video_frame: '영상 캡처', crop_images: '이미지 자르기', convert_images: '이미지 변환', clip_video: '영상 편집', join_videos: '영상 이어붙이기',
}

/** A library item a model-driven job may read: ready, not hidden, within `limit`, with its file on disk. */
export async function readableMedia(hash: string, limit: ContentRatingLimit): Promise<LibraryMedia> {
  const metadata = MediaMetadataModel.findByHash(hash)
  if (!metadata || !MediaPostprocessVisibilityService.isReadyRecord(metadata) || ImageSafetyService.isHidden(metadata.rating_score)) {
    throw new Error('Not an available media item.')
  }
  if (!await libraryMediaAllowed(hash, limit)) throw new Error(CONTENT_RATING_BLOCKED)
  if (ImageSafetyService.isHidden(MediaMetadataModel.findByHash(hash)?.rating_score)) throw new Error('Not an available media item.')
  const media = findLibraryMedia(hash)
  if (!media) throw new Error('Not an available media item.')
  return media
}

/** What a job's source names: `file:<id>` a shared stored file, anything else a library item. */
async function jobSource(source: string, params: MediaEditParams): Promise<LibraryMedia> {
  if (!source.startsWith('file:')) return readableMedia(source, params.contentRatingLimit)
  const { entry, filePath } = FileStoreService.resolveFile(fileOwnerKey(params.requestedByAccountId ?? null), source.slice('file:'.length))
  // Judged by its bytes: the uploader's type must not hand ffmpeg a playlist or script.
  const mimeType = await filePreviewMime(entry, filePath) ?? ''
  return { compositeHash: source, filePath, mimeType, fileType: mimeType.split('/')[0], name: entry.name }
}

/** `<source name>-<label>.<extension>`, made to fit the file store's name rules. */
function outputFileName(sourceName: string, label: string, extension: string): string {
  const tail = `-${label}.${extension}`
  let stem = path.parse(sourceName).name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
  while (Buffer.byteLength(stem + tail, 'utf8') > 240) stem = Array.from(stem).slice(0, -1).join('')
  return stem + tail
}

/** Save one output of `media`: a library item in the edit's group or, with `saveTo`, a stored file. */
async function saveOutput(params: MediaEditParams, result: MediaEditResult, media: LibraryMedia, output: { data: Buffer | string; label: string; extension: string; mimeType: string; seconds?: number }): Promise<void> {
  const { data, label, extension, mimeType, seconds } = output
  const origin = { source: media.compositeHash, ...(seconds !== undefined ? { seconds } : {}) }
  if (params.saveTo) {
    const file = await storeFile({
      owner: fileOwnerKey(params.requestedByAccountId ?? null), parentId: params.saveTo.parentId, name: outputFileName(media.name, label, extension),
      mimeType, source: data, allowAnyType: false, onTaken: 'rename',
    })
    result.files = [...result.files ?? [], { ...origin, fileId: file.id, name: file.name }]
    return
  }
  const item = { extension, mimeType, groupId: result.groupId }
  const compositeHash = typeof data === 'string' ? await saveMediaFileToLibrary({ ...item, sourcePath: data }) : await saveMediaBytesToLibrary({ ...item, bytes: data })
  result.saved.push({ ...origin, compositeHash })
}

/** Whoever may read the job sees why it failed, not where this server keeps its files. */
const reason = (error: unknown) => withoutServerFolders(error instanceof Error ? error.message : String(error))

function checkPixels(width: number, height: number): void {
  if (width * height > MAX_IMAGE_PIXELS) throw new Error(`Output exceeds ${MAX_IMAGE_PIXELS} pixels.`)
}

function requireEditableVideo(media: LibraryMedia): void {
  if (media.fileType !== 'video' && !media.mimeType.startsWith('video/')) throw new Error('Media editing requires a library video; use crop_images or convert_images for still images.')
}

async function captureFrames(ctx: EditContext, params: SaveVideoFrameParams, directory: string, result: MediaEditResult, source: MediaEditSource): Promise<void> {
  const media = await source(params.compositeHash)
  const animation = media.mimeType.startsWith('image/')
  // libvips can retain an animated WebP file handle after metadata(); bytes let Windows remove source/temp files.
  const animationBytes = animation ? await fs.promises.readFile(media.filePath) : null
  const metadata = animationBytes ? await sharp(animationBytes, { limitInputPixels: MAX_IMAGE_PIXELS }).metadata() : null
  // Animated WebP is registered as an image by the shared ingest pipeline; inspect its pages rather than file_type.
  if (metadata) {
    if ((metadata.pages ?? 1) < 2) throw new Error('Not an animated image; use crop_images or convert_images for still images.')
  } else requireEditableVideo(media)
  const video = animation ? null : await probeVideo(media.filePath, ctx.signal)
  checkPixels(metadata?.width ?? video!.width, metadata?.pageHeight ?? metadata?.height ?? video!.height)
  const starts: number[] = []
  let duration = video?.duration ?? 0
  if (metadata) {
    duration = 0
    for (let index = 0; index < (metadata.pages ?? 1); index++) {
      starts.push(duration)
      const delay = metadata.delay?.[index] ?? 100
      duration += (delay > 10 ? delay : 100) / 1000
    }
  }
  const selections: FrameSelection[] = (params.atSeconds ?? []).map((seconds) => ({ seconds }))
  if (params.position === 'last') selections.push({ last: true, position: 'last' })
  else if (params.position) selections.push({ seconds: params.position === 'middle' ? duration / 2 : 0, position: params.position })
  if (params.frameIndex !== undefined) selections.push({ frameIndex: params.frameIndex })
  if (!selections.length) selections.push({ seconds: 0, position: 'first' })
  ctx.flush({ total: selections.length })
  for (const [index, selection] of selections.entries()) {
    ctx.throwIfCancelled()
    try {
      let seconds: number
      let image: Sharp
      if (metadata) {
        if ('seconds' in selection && selection.seconds >= duration) throw new Error('Timestamp is past the end of the animation.')
        const page = 'last' in selection ? starts.length - 1 : 'frameIndex' in selection
          ? selection.frameIndex : starts.findIndex((start, next) => start <= selection.seconds && (starts[next + 1] ?? duration) > selection.seconds)
        if (page < 0 || page >= starts.length) throw new Error('Frame index is past the end of the animation.')
        seconds = starts[page]
        image = sharp(animationBytes!, { page, pages: 1, limitInputPixels: MAX_IMAGE_PIXELS })
      } else {
        const output = path.join(directory, `frame-${index}.png`)
        if (params.shown && 'seconds' in selection) {
          seconds = await captureVideoFrame(media.filePath, { shownAt: selection.seconds }, output, ctx.signal)
        } else {
          if ('seconds' in selection && selection.seconds >= duration) throw new Error('Timestamp is past the end of the video.')
          seconds = await captureVideoFrame(media.filePath, selection, output, ctx.signal)
        }
        image = sharp(await fs.promises.readFile(output), { limitInputPixels: MAX_IMAGE_PIXELS })
      }
      const bytes = await (params.format === 'webp' ? image.webp({ quality: 90 }) : image.png()).toBuffer()
      ctx.throwIfCancelled()
      await saveOutput(params, result, media, { data: bytes, label: `장면-${seconds.toFixed(2)}s`, extension: params.format, mimeType: `image/${params.format}`, seconds })
    } catch (error) {
      ctx.throwIfCancelled()
      ctx.recordError(JSON.stringify(selection), reason(error))
      result.failed.push({
        source: params.compositeHash, error: reason(error),
        ...('seconds' in selection ? { seconds: selection.seconds } : {}),
        ...('frameIndex' in selection ? { frame_index: selection.frameIndex } : {}),
        ...(selection.position ? { position: selection.position } : {}),
      })
    }
    ctx.report({ processed: index + 1 })
    await ctx.yield()
  }
}

async function editImages(ctx: EditContext, params: CropImagesParams | ConvertImagesParams, result: MediaEditResult, read: MediaEditSource): Promise<void> {
  for (const [index, source] of params.compositeHashes.entries()) {
    ctx.throwIfCancelled()
    try {
      const media = await read(source)
      if (media.fileType === 'video' || media.fileType === 'animated' || !media.mimeType.startsWith('image/')) {
        result.skipped.push({ source, reason: 'Only still images are supported; videos and animations are skipped.' })
      } else {
        let image = sharp(await fs.promises.readFile(media.filePath), { limitInputPixels: MAX_IMAGE_PIXELS }).rotate()
        const metadata = await image.metadata()
        if ((metadata.pages ?? 1) > 1) {
          result.skipped.push({ source, reason: 'Animated images are skipped.' })
        } else {
          const swapped = (metadata.orientation ?? 1) >= 5
          const sourceWidth = (swapped ? metadata.height : metadata.width)!
          const sourceHeight = (swapped ? metadata.width : metadata.height)!
          const rect = params.rect
          if (rect) {
            const { x, y, width, height } = rect
            if (x + width > sourceWidth || y + height > sourceHeight) throw new Error(`Crop rectangle exceeds the oriented source size ${sourceWidth}×${sourceHeight}.`)
            checkPixels(width, height)
            image = image.extract({ left: x, top: y, width, height })
          }
          if (params.operation === 'convert_images' && params.resize) {
            const { width, height, scale, fit } = params.resize
            const [baseWidth, baseHeight] = rect ? [rect.width, rect.height] : [sourceWidth, sourceHeight]
            const outputWidth = Math.max(1, Math.round(width ?? (height ? baseWidth * height / baseHeight : baseWidth * (scale ?? 1))))
            const outputHeight = Math.max(1, Math.round(height ?? (width ? baseHeight * width / baseWidth : baseHeight * (scale ?? 1))))
            checkPixels(outputWidth, outputHeight)
            // Letterbox bars stay transparent, except in JPEG, which has no alpha.
            image = image.resize(outputWidth, outputHeight, { fit, background: params.format === 'jpeg' ? params.background : { r: 0, g: 0, b: 0, alpha: 0 } })
          }
          const format = params.operation === 'crop_images' ? 'png' : params.format
          const quality = params.operation === 'convert_images' ? params.quality : 90
          if (params.operation === 'convert_images' && format === 'jpeg') image = image.flatten({ background: params.background })
          const bytes = await (format === 'png' ? image.png() : image.toFormat(format, { quality })).toBuffer()
          ctx.throwIfCancelled()
          const extension = format === 'jpeg' ? 'jpg' : format
          // The output's own stored path picks its registration, so concurrent uploads of identical pixels are never deleted.
          const { compositeHash, filePath } = await storeMediaBytesInLibrary({ bytes, extension, mimeType: `image/${format}`, groupId: null })
          if (compositeHash === source) {
            const duplicate = ImageFileModel.findAllByHash(source).find((file) => path.resolve(file.original_file_path) === path.resolve(filePath))
            if (!duplicate) throw new Error('Could not locate the identical output file registration.')
            // A duplicate this job just wrote is not a user deletion: remove it for good, not into the RecycleBin.
            const removed = await ImageManagementService.deleteImageFilesBulk([duplicate.id], { permanent: true })
            if (removed.details.failed) throw new Error(removed.details.errors.join('; '))
            result.identical.push({ source, compositeHash: source })
          } else {
            assignGeneratedMediaToGroup(result.groupId, [compositeHash])
            result.saved.push({ source, compositeHash })
          }
        }
      }
    } catch (error) {
      ctx.throwIfCancelled()
      ctx.recordError(source, reason(error))
      result.failed.push({ source, error: reason(error) })
    }
    ctx.report({ processed: index + 1 })
    await ctx.yield()
  }
}

async function clipVideo(ctx: EditContext, params: ClipVideoParams, directory: string, result: MediaEditResult, source: MediaEditSource): Promise<void> {
  const media = await source(params.compositeHash)
  requireEditableVideo(media)
  const info = await probeVideo(media.filePath, ctx.signal)
  // A player's length can run past the video stream's (a longer audio track).
  const end = params.exact ? Math.min(params.endSeconds, info.duration) : params.endSeconds
  if (params.startSeconds >= info.duration || end > info.duration) throw new Error(`Range exceeds the source duration (${info.duration} seconds).`)
  const sourceFormat = sourceClipFormat(media.filePath, media.mimeType)
  const format = params.format ?? sourceFormat
  const copy = !params.exact && format === sourceFormat && !['gif', 'webp'].includes(format) && params.fps === undefined && params.width === undefined
  const width = params.width ?? info.width
  checkPixels(width + 1, Math.ceil(info.height * width / info.width) + 1)
  const output = path.join(directory, `clip.${format}`)
  // The start is a player's time: begin with the frame it shows there, not with the first one after.
  const start = params.exact ? (await shownFrame(media.filePath, params.startSeconds, ctx.signal)).startSeconds : params.startSeconds
  await encodeVideoClip({ source: media.filePath, output, start, end, format, copy, fps: params.fps, width: params.width, signal: ctx.signal })
  ctx.throwIfCancelled()
  await saveOutput(params, result, media, { data: output, label: '자르기', extension: format, mimeType: CLIP_MIME[format] })
  result.streamCopy = copy
  ctx.report({ processed: 1 })
}

interface JoinClip { media: LibraryMedia; info: SpriteVideoInfo; streams: JoinStreams; format: ClipFormat | null }

async function joinVideos(ctx: EditContext, params: JoinVideosParams, directory: string, result: MediaEditResult, source: MediaEditSource): Promise<void> {
  const itemError = (hash: string, error: unknown) => {
    const items = params.compositeHashes.flatMap((item, index) => item === hash ? [index + 1] : [])
    return `item ${items.join(', ')} (${hash}): ${reason(error)}`
  }
  const clips = new Map<string, JoinClip>()
  const problems: string[] = []
  for (const hash of new Set(params.compositeHashes)) {
    ctx.throwIfCancelled()
    try {
      const media = await source(hash)
      requireEditableVideo(media)
      const info = await probeVideo(media.filePath, ctx.signal)
      const streams = await probeJoinStreams(media.filePath, ctx.signal)
      let format: ClipFormat | null = null
      try { format = sourceClipFormat(media.filePath, media.mimeType) } catch { /* unknown container: re-encode */ }
      clips.set(hash, { media, info, streams, format })
    } catch (error) {
      ctx.throwIfCancelled()
      ctx.recordError(hash, reason(error))
      problems.push(itemError(hash, error))
    }
  }
  if (problems.length) throw new Error(`Cannot join videos: ${problems.join('; ')}`)
  const ordered = params.compositeHashes.map((hash) => clips.get(hash)!)
  const first = ordered[0]
  // Copy only when nothing needs normalizing and no clip has audio: AAC/Opus priming per file would drift copied audio.
  const copy = ['mp4', 'mov', 'mkv', 'webm'].includes(first.format ?? '')
    && ordered.every((clip) => clip.format === first.format && clip.streams.streamKey === first.streams.streamKey && !clip.streams.hasAudio)
  const format: ClipFormat = copy ? first.format! : 'mp4'
  const output = path.join(directory, `joined.${format}`)
  const listFile = path.join(directory, 'join.txt')
  if (copy) {
    ctx.flush({ total: 1 })
    await concatVideoFiles({ files: ordered.map((clip) => ({ file: clip.media.filePath })), listFile, output, format, audio: false, signal: ctx.signal })
  } else {
    const width = Math.ceil(first.info.width / 2) * 2
    const height = Math.ceil(first.info.height / 2) * 2
    checkPixels(width, height)
    const [numerator, denominator] = first.streams.frameRate
    const audio = ordered.some((clip) => clip.streams.hasAudio)
    ctx.flush({ total: clips.size + 1 })
    const segments = new Map<string, { file: string; duration: number }>()
    for (const [hash, clip] of clips) {
      ctx.throwIfCancelled()
      const frames = Math.max(1, Math.round(clip.info.duration * numerator / denominator))
      const file = path.join(directory, `segment-${segments.size}.mov`)
      try {
        await encodeJoinSegment({
          source: clip.media.filePath, output: file, width, height, frameRate: first.streams.frameRate, frames,
          audio: audio ? clip.streams.hasAudio ? 'source' : 'silence' : null, signal: ctx.signal,
        })
      } catch (error) {
        ctx.throwIfCancelled()
        throw new Error(`Cannot join videos: ${itemError(hash, error)}`)
      }
      segments.set(hash, { file, duration: frames * denominator / numerator })
      ctx.report({ processed: segments.size })
      await ctx.yield()
    }
    ctx.throwIfCancelled()
    await concatVideoFiles({ files: params.compositeHashes.map((hash) => segments.get(hash)!), listFile, output, format, audio, signal: ctx.signal })
  }
  ctx.throwIfCancelled()
  await saveOutput(params, result, first.media, { data: output, label: '이어붙이기', extension: format, mimeType: CLIP_MIME[format] })
  result.streamCopy = copy
  ctx.report({ processed: copy ? 1 : clips.size + 1 })
}

/** Run one edit and save its outputs as new library items. */
export async function editMedia(ctx: EditContext, params: MediaEditParams, source: MediaEditSource): Promise<MediaEditResult> {
  ctx.throwIfCancelled()
  ctx.flush({ phase: 'editing', message: 'Editing library media' })
  const groupId = params.saveTo ? null : resolveSpriteGroup({ groupId: params.groupId, groupPath: params.groupPath || DEFAULT_GROUP[params.operation] })
  const result: MediaEditResult = { groupId, saved: [], identical: [], skipped: [], failed: [] }
  await fs.promises.mkdir(runtimePaths.tempDir, { recursive: true })
  const directory = await fs.promises.mkdtemp(path.join(runtimePaths.tempDir, 'media-edit-'))
  try {
    if (params.operation === 'save_video_frame') await captureFrames(ctx, params, directory, result, source)
    else if (params.operation === 'clip_video') await clipVideo(ctx, params, directory, result, source)
    else if (params.operation === 'join_videos') await joinVideos(ctx, params, directory, result, source)
    else await editImages(ctx, params, result, source)
    return result
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function registerMediaEditJobHandlers(): void {
  RuntimeJobRunner.register<MediaEditParams, MediaEditResult>({
    kind: 'media-edit', singletonKey: () => null,
    handler: (ctx) => inLane(ctx, () => editMedia(ctx, ctx.params, (source) => jobSource(source, ctx.params)), 'Waiting for the previous media job')
      .catch((error: unknown) => { throw Object.assign(new Error(reason(error)), { cause: error }) }),
  })
}

export function startMediaEditJob(params: MediaEditParams): RuntimeJobRecord {
  if (params.groupId !== undefined) resolveSpriteGroup({ groupId: params.groupId })
  // Refuses a missing folder now, not after the encode.
  if (params.saveTo) FileStoreService.list(fileOwnerKey(params.requestedByAccountId ?? null), params.saveTo.parentId, 0, 1)
  const total = 'compositeHashes' in params ? params.compositeHashes.length : 1
  return RuntimeJobRunner.start('media-edit', params, { requestedByAccountId: params.requestedByAccountId ?? null, total })
}

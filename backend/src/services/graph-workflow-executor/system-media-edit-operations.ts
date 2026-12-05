import fs from 'fs'
import path from 'path'
import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { inpaintImage } from '../aiWorker/aiInpaintService'
import { MEDIA_MIME_TYPES } from '../codex-chat/chatMediaLinks'
import { FileDiscoveryService } from '../folderScan/fileDiscoveryService'
import { GroupPathService } from '../groupPathService'
import { saveMediaBytesToLibrary } from '../libraryMediaIngest'
import { editMedia, type MediaEditParams, type MediaEditResult } from '../mediaEdit/mediaEditService'
import { probeVideo } from '../sprite/spriteFfmpeg'
import { findLibraryMedia, type LibraryMedia } from '../sprite/spriteLibrary'
import { isLibraryImageRef } from '../workflowInputImages'
import { getSourceArtifact, saveCanonicalMediaArtifactReference } from './artifacts'
import { throwIfExecutionAborted } from './execution-abort'
import { getGraphExecutionTempDir } from './reuse-cache'
import { completeSystemNode } from './system-module-artifacts'
import {
  getExecutionGraphIndex,
  normalizeOptionalNumber,
  sanitizeFileSegment,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'

const AI_ERASE_GROUP_PATH = 'AI 지우개'
type WithoutLimit<T> = T extends unknown ? Omit<T, 'contentRatingLimit'> : never

/**
 * The media a port brings, in link order, each as a file to read: the library item the run names, else the run's own
 * file, else inline bytes written to the run's temp folder.
 */
async function portMedia(context: ExecutionContext, node: GraphWorkflowNode, portKey: string): Promise<LibraryMedia[]> {
  const linked = (getExecutionGraphIndex(context).edgesByTarget.get(node.id) ?? [])
    .filter((edge) => edge.target_port_key === portKey)
    .flatMap((edge) => getSourceArtifact(context, edge) ?? [])
  const own = node.input_values?.[portKey]
  const artifacts: Array<Pick<RuntimeArtifact, 'value' | 'storagePath' | 'metadata'>> = linked.length > 0 ? linked
    : (Array.isArray(own) ? own : own ? [own] : []).map((value) => ({ value, metadata: isLibraryImageRef(value) ? { composite_hash: value.composite_hash } : {} }))
  return Promise.all(artifacts.map(async (artifact, index) => {
    const metadata = artifact.metadata ?? {}
    const hash = [metadata.actualCompositeHash, metadata.compositeHash, metadata.composite_hash].find((value): value is string => typeof value === 'string' && value.length > 0)
    const library = hash ? findLibraryMedia(hash) : null
    if (library) return library
    const key = `${portKey}:${index}`
    if (artifact.storagePath) {
      const mimeType = FileDiscoveryService.getMimeType(artifact.storagePath)
      return { compositeHash: key, filePath: artifact.storagePath, mimeType, fileType: mimeType.split('/')[0], name: path.basename(artifact.storagePath) }
    }
    const inline = typeof artifact.value === 'string' ? /^data:([\w.+-]+\/[\w.+-]+);base64,(.+)$/s.exec(artifact.value) : null
    if (!inline) throw new Error(`'${portKey}' 입력에서 미디어를 읽을 수 없어`)
    const extension = Object.entries(MEDIA_MIME_TYPES).find(([, type]) => type === inline[1])?.[0] ?? 'bin'
    const directory = getGraphExecutionTempDir(context.executionId)
    await fs.promises.mkdir(directory, { recursive: true })
    const filePath = path.join(directory, `${sanitizeFileSegment(node.id)}_${sanitizeFileSegment(portKey)}_${index}_input.${extension}`)
    await fs.promises.writeFile(filePath, Buffer.from(inline[2], 'base64'))
    return { compositeHash: key, filePath, mimeType: inline[1], fileType: inline[1].split('/')[0], name: path.basename(filePath) }
  }))
}

/** Run one media edit inside the node: the run's cancel stops ffmpeg, and its outputs are new library items. */
async function runEdit(context: ExecutionContext, node: GraphWorkflowNode, media: LibraryMedia[], params: WithoutLimit<MediaEditParams>): Promise<MediaEditResult> {
  const byKey = new Map(media.map((item) => [item.compositeHash, item]))
  const noop = () => {}
  try {
    return await editMedia({
      signal: context.signal,
      throwIfCancelled: () => throwIfExecutionAborted(context, node.id),
      flush: noop, report: noop, recordError: noop, yield: async () => {},
    }, { ...params, contentRatingLimit: null } as MediaEditParams, async (key) => byKey.get(key)!)
  } catch (error) {
    // ffmpeg stopped by a cancel is the run's cancel, not a node failure.
    throwIfExecutionAborted(context, node.id)
    throw error
  }
}

/** A new library item as the node's output, passed on by reference like a library video. */
async function libraryOutput(context: ExecutionContext, node: GraphWorkflowNode, portKey: string, type: 'image' | 'video', compositeHash: string, operationKey: string): Promise<RuntimeArtifact> {
  const media = findLibraryMedia(compositeHash)
  if (!media) throw new Error(`라이브러리에서 결과 파일을 찾을 수 없어: ${compositeHash}`)
  const reference = await saveCanonicalMediaArtifactReference(context.executionId, node.id, portKey, type, media.filePath, {
    mimeType: media.mimeType,
    originalFileName: media.name,
    compositeHash,
    metadata: { kind: 'system-media-edit', operationKey },
  })
  return { type, value: { compositeHash, mimeType: media.mimeType, fileName: media.name }, storagePath: reference.storagePath, metadata: reference.metadata }
}

function savedOrThrow(result: MediaEditResult, fallback: string) {
  const compositeHash = result.saved[0]?.compositeHash ?? result.identical[0]?.compositeHash
  if (!compositeHash) throw new Error(result.failed[0]?.error ?? result.skipped[0]?.reason ?? fallback)
  return compositeHash
}

const pick = <T extends string>(value: unknown, options: readonly T[], fallback: T): T => options.includes(value as T) ? value as T : fallback
const positive = (value: unknown) => {
  const number = normalizeOptionalNumber(value)
  return number !== null && number > 0 ? number : undefined
}

/** One frame of a video (first, middle, last or at a second) as a new library image. */
export async function executeVideoFrameNode(context: ExecutionContext, node: GraphWorkflowNode, _moduleDefinition: ParsedModuleDefinition, resolvedInputs: Record<string, any>) {
  const [video] = await portMedia(context, node, 'video')
  if (!video) throw new Error('영상 프레임 노드에는 영상 1개가 필요해')
  const position = pick(resolvedInputs.position, ['first', 'middle', 'last', 'seconds'] as const, 'first')
  const seconds = normalizeOptionalNumber(resolvedInputs.seconds)
  if (position === 'seconds' && (seconds === null || seconds < 0)) throw new Error('몇 초의 프레임인지 0 이상 숫자로 넣어줘')
  const result = await runEdit(context, node, [video], {
    operation: 'save_video_frame', compositeHash: video.compositeHash, format: 'png',
    ...(position === 'seconds' ? { atSeconds: [seconds!] } : { position }),
  })
  const compositeHash = savedOrThrow(result, '프레임을 꺼내지 못했어')
  completeSystemNode(context, node, { image: await libraryOutput(context, node, 'image', 'image', compositeHash, 'system.video_frame') })
}

/** An image cut, resized and re-encoded as a new library image. */
export async function executeImageResizeNode(context: ExecutionContext, node: GraphWorkflowNode, _moduleDefinition: ParsedModuleDefinition, resolvedInputs: Record<string, any>) {
  const [image] = await portMedia(context, node, 'image')
  if (!image) throw new Error('이미지 크기·형식 노드에는 이미지 1개가 필요해')
  const [width, height, scale] = [resolvedInputs.width, resolvedInputs.height, resolvedInputs.scale].map(positive)
  const [cropWidth, cropHeight] = [resolvedInputs.crop_width, resolvedInputs.crop_height].map(positive)
  const fit = pick(resolvedInputs.fit, ['contain', 'cover', 'fill'] as const, 'contain')
  const result = await runEdit(context, node, [image], {
    operation: 'convert_images',
    compositeHashes: [image.compositeHash],
    format: pick(resolvedInputs.format, ['png', 'jpeg', 'webp'] as const, 'png'),
    quality: Math.min(100, Math.max(1, Math.round(positive(resolvedInputs.quality) ?? 90))),
    background: '#ffffff',
    ...(cropWidth && cropHeight ? {
      rect: {
        x: Math.max(0, Math.round(normalizeOptionalNumber(resolvedInputs.crop_x) ?? 0)),
        y: Math.max(0, Math.round(normalizeOptionalNumber(resolvedInputs.crop_y) ?? 0)),
        width: Math.round(cropWidth),
        height: Math.round(cropHeight),
      },
    } : {}),
    ...(width || height ? { resize: { width: width && Math.round(width), height: height && Math.round(height), fit } }
      : scale ? { resize: { scale, fit } } : {}),
  })
  const compositeHash = savedOrThrow(result, '이미지를 바꾸지 못했어')
  completeSystemNode(context, node, { image: await libraryOutput(context, node, 'image', 'image', compositeHash, 'system.image_resize') })
}

/** A range of a video as a new library video; an empty or too-late end means the video's end. */
export async function executeVideoTrimNode(context: ExecutionContext, node: GraphWorkflowNode, _moduleDefinition: ParsedModuleDefinition, resolvedInputs: Record<string, any>) {
  const [video] = await portMedia(context, node, 'video')
  if (!video) throw new Error('영상 자르기 노드에는 영상 1개가 필요해')
  const { duration } = await probeVideo(video.filePath, context.signal)
  const start = Math.max(0, normalizeOptionalNumber(resolvedInputs.start) ?? 0)
  const end = Math.min(duration, normalizeOptionalNumber(resolvedInputs.end) ?? duration)
  if (!(end > start)) throw new Error(`끝 초가 시작 초보다 커야 해 (영상 길이 ${duration}초)`)
  const result = await runEdit(context, node, [video], { operation: 'clip_video', compositeHash: video.compositeHash, startSeconds: start, endSeconds: end, exact: true })
  completeSystemNode(context, node, { video: await libraryOutput(context, node, 'video', 'video', savedOrThrow(result, '영상을 자르지 못했어'), 'system.video_trim') })
}

/** Videos joined in link order as a new library video. */
export async function executeVideoConcatNode(context: ExecutionContext, node: GraphWorkflowNode, _moduleDefinition: ParsedModuleDefinition, _resolvedInputs: Record<string, any>) {
  const videos = await portMedia(context, node, 'videos')
  if (videos.length < 2) throw new Error('영상 잇기 노드에는 영상이 2개 이상 필요해')
  const result = await runEdit(context, node, videos, { operation: 'join_videos', compositeHashes: videos.map((video) => video.compositeHash) })
  completeSystemNode(context, node, { video: await libraryOutput(context, node, 'video', 'video', savedOrThrow(result, '영상을 잇지 못했어'), 'system.video_concat') })
}

/** The mask's white part filled by the local LaMa model, as a new library image. */
export async function executeAiEraseNode(context: ExecutionContext, node: GraphWorkflowNode, _moduleDefinition: ParsedModuleDefinition, _resolvedInputs: Record<string, any>) {
  const [[image], [mask]] = await Promise.all([portMedia(context, node, 'image'), portMedia(context, node, 'mask')])
  if (!image || !mask) throw new Error('AI 지우개 노드에는 이미지와 마스크가 필요해')
  throwIfExecutionAborted(context, node.id)
  let bytes: Buffer
  try {
    bytes = await inpaintImage(await fs.promises.readFile(image.filePath), await fs.promises.readFile(mask.filePath), context.signal)
  } catch (error) {
    throwIfExecutionAborted(context, node.id)
    throw error
  }
  throwIfExecutionAborted(context, node.id)
  const compositeHash = await saveMediaBytesToLibrary({ bytes, extension: 'png', mimeType: 'image/png', groupId: GroupPathService.resolveOrCreate(AI_ERASE_GROUP_PATH).groupId })
  completeSystemNode(context, node, { image: await libraryOutput(context, node, 'image', 'image', compositeHash, 'system.ai_erase') })
}

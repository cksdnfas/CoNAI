import fs from 'fs'
import path from 'path'
import { ImageMetadataWriteService, type ImageOutputFormat } from '../imageMetadataWriteService'
import { settingsService } from '../settingsService'
import { createTrustedGraphMedia } from './trustedGraphMedia'
import { applyMiniMaxDirectorPortInputs } from '../moduleDefinitions/minimaxDirectorPorts'
import { throwIfGraphExecutionAborted } from './execution-abort'
import { getGraphExecutionTempDir } from './reuse-cache'
import {
  type GraphWorkflowEdge,
  type GraphWorkflowNode,
  type ModulePortDataType,
} from '../../types/moduleGraph'
import {
  bufferToDataUrl,
  getExecutionGraphIndex,
  resolveSystemOperationKey,
  sanitizeFileSegment,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'

function resolveArtifactOutputFormat(requestedFormat: 'original' | ImageOutputFormat, mimeType?: string | null, sourcePathForMetadata?: string | null): ImageOutputFormat {
  if (requestedFormat !== 'original') {
    return requestedFormat
  }

  const normalizedMime = (mimeType || '').toLowerCase()
  const extension = sourcePathForMetadata ? path.extname(sourcePathForMetadata).toLowerCase() : ''

  if (normalizedMime === 'image/png' || extension === '.png') {
    return 'png'
  }

  if (normalizedMime === 'image/jpeg' || extension === '.jpg' || extension === '.jpeg') {
    return 'jpeg'
  }

  if (normalizedMime === 'image/webp' || extension === '.webp') {
    return 'webp'
  }

  return 'png'
}

function buildArtifactMimeType(format: ImageOutputFormat) {
  if (format === 'png') {
    return 'image/png'
  }
  if (format === 'jpeg') {
    return 'image/jpeg'
  }
  return 'image/webp'
}

function shouldBypassArtifactTransform(mimeType?: string | null, sourcePathForMetadata?: string | null) {
  const normalizedMime = (mimeType || '').toLowerCase()
  const extension = sourcePathForMetadata ? path.extname(sourcePathForMetadata).toLowerCase() : ''
  return normalizedMime === 'image/gif' || extension === '.gif' || extension === '.apng'
}

type SaveArtifactBufferOptions = {
  mimeType?: string
  sourcePathForMetadata?: string
  originalFileName?: string
}

/** Write one binary node output into the run's temp folder; the folder goes when the run's outputs are no longer reusable. */
export async function saveArtifactBuffer(
  executionId: number,
  nodeId: string,
  portKey: string,
  artifactType: ModulePortDataType | 'file',
  buffer: Buffer,
  options?: SaveArtifactBufferOptions,
) {
  // abort 이후의 파일 쓰기는 terminal 로 확정된 실행에 남는 late write 다.
  throwIfGraphExecutionAborted(executionId, nodeId)

  const executionDir = getGraphExecutionTempDir(executionId)
  await fs.promises.mkdir(executionDir, { recursive: true })

  const imageSaveSettings = settingsService.loadSettings().imageSave
  const shouldTransform = (artifactType === 'image' || artifactType === 'mask')
    && imageSaveSettings.applyToWorkflowOutputs
    && !shouldBypassArtifactTransform(options?.mimeType, options?.sourcePathForMetadata)

  const outputFormat = shouldTransform
    ? resolveArtifactOutputFormat(imageSaveSettings.defaultFormat, options?.mimeType, options?.sourcePathForMetadata)
    : null
  const extension = outputFormat ? (outputFormat === 'jpeg' ? 'jpg' : outputFormat) : (path.extname(options?.sourcePathForMetadata || '') || 'png').replace(/^\./, '')
  const filePath = path.join(executionDir, `${sanitizeFileSegment(nodeId)}_${sanitizeFileSegment(portKey)}_${Date.now()}.${extension}`)

  let outputBuffer = buffer
  let outputMimeType = options?.mimeType || (outputFormat ? buildArtifactMimeType(outputFormat) : 'image/png')

  if (shouldTransform && outputFormat) {
    const rewritten = await ImageMetadataWriteService.writeBufferAsFormatBuffer(buffer, {
      format: outputFormat,
      quality: imageSaveSettings.quality,
      sourcePathForMetadata: options?.sourcePathForMetadata,
      originalFileName: options?.originalFileName,
      mimeType: options?.mimeType,
      maxPixels: imageSaveSettings.resizeEnabled ? imageSaveSettings.maxPixels : undefined,
    })
    outputBuffer = rewritten.buffer
    outputMimeType = buildArtifactMimeType(outputFormat)
  }

  await fs.promises.writeFile(filePath, outputBuffer)

  return { storagePath: filePath, mimeType: outputMimeType }
}

type SaveCanonicalMediaArtifactReferenceOptions = {
  mimeType?: string
  originalFileName?: string
  queueJobId?: number | null
  historyId?: number | null
  compositeHash?: string | null
  metadata?: Record<string, unknown>
}

/** Describe generated media that already sits in the library, so a node can pass it on without copying the file. */
export async function saveCanonicalMediaArtifactReference(
  executionId: number,
  nodeId: string,
  portKey: string,
  artifactType: ModulePortDataType | 'file',
  storagePath: string,
  options?: SaveCanonicalMediaArtifactReferenceOptions,
) {
  throwIfGraphExecutionAborted(executionId, nodeId)
  const stats = await fs.promises.stat(storagePath)

  const metadata = {
    size: stats.size,
    mimeType: options?.mimeType || 'application/octet-stream',
    referencedExistingFile: true,
    kind: 'canonical-generated-media',
    originalFileName: options?.originalFileName ?? path.basename(storagePath),
    queueJobId: options?.queueJobId ?? null,
    historyId: options?.historyId ?? null,
    compositeHash: options?.compositeHash ?? null,
    actualCompositeHash: options?.compositeHash ?? null,
    canonicalPath: storagePath,
    ...(options?.metadata ?? {}),
  }
  return { storagePath, metadata }
}

/** Look up the source artifact feeding a graph edge. */
export function getSourceArtifact(context: ExecutionContext, edge: GraphWorkflowEdge) {
  const nodeArtifacts = context.artifactsByNode.get(edge.source_node_id)
  return nodeArtifacts?.[edge.source_port_key]
}

/** Collect all incoming artifacts for a target node, materializing binary values only when the target needs inline data. */
export async function getIncomingArtifacts(context: ExecutionContext, nodeId: string) {
  const incomingArtifacts: Record<string, RuntimeArtifact | RuntimeArtifact[]> = {}

  for (const edge of getExecutionGraphIndex(context).edgesByTarget.get(nodeId) ?? []) {
    const artifact = getSourceArtifact(context, edge)
    if (artifact) {
      const resolvedArtifact = await resolveArtifactForTarget(context, edge, artifact)
      const targetModule = getTargetModuleForEdge(context, edge)
      const targetPort = targetModule?.exposed_inputs.find((input) => input.key === edge.target_port_key)
      if (targetPort?.multiple) {
        const current = incomingArtifacts[edge.target_port_key]
        incomingArtifacts[edge.target_port_key] = Array.isArray(current)
          ? [...current, resolvedArtifact]
          : current ? [current, resolvedArtifact] : [resolvedArtifact]
      } else {
        incomingArtifacts[edge.target_port_key] = resolvedArtifact
      }
    }
  }

  return incomingArtifacts
}

function getTargetModuleForEdge(context: ExecutionContext, edge: GraphWorkflowEdge) {
  const targetNode = getExecutionGraphIndex(context).nodeById.get(edge.target_node_id)
  return targetNode ? context.modulesById.get(targetNode.module_id) ?? null : null
}

function isFinalResultTarget(context: ExecutionContext, edge: GraphWorkflowEdge) {
  const targetModule = getTargetModuleForEdge(context, edge)
  return targetModule ? resolveSystemOperationKey(targetModule) === 'system.final_result' : false
}

function canTargetConsumeFileReference(context: ExecutionContext, edge: GraphWorkflowEdge, artifactType: ModulePortDataType | 'file') {
  if (isFinalResultTarget(context, edge)) {
    return true
  }

  if (artifactType !== 'image' && artifactType !== 'video' && artifactType !== 'audio' && artifactType !== 'mask') {
    return false
  }

  const targetModule = getTargetModuleForEdge(context, edge)
  if (targetModule?.engine_type !== 'comfyui') {
    return false
  }

  const targetInput = targetModule.exposed_inputs.find((input) => input.key === edge.target_port_key)
  return targetInput?.data_type === artifactType || targetInput?.data_type === 'any'
}

function isBinaryArtifactType(artifactType: ModulePortDataType | 'file') {
  return artifactType === 'image' || artifactType === 'video' || artifactType === 'audio' || artifactType === 'mask' || artifactType === 'file'
}

function normalizeArtifactMetadata(metadata: Record<string, unknown> | string) {
  return metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
}

function inferMimeTypeFromPath(storagePath: string, fallback: string) {
  const extension = path.extname(storagePath).toLowerCase()
  if (extension === '.png') return 'image/png'
  if (extension === '.jpg' || extension === '.jpeg') return 'image/jpeg'
  if (extension === '.webp') return 'image/webp'
  if (extension === '.gif') return 'image/gif'
  if (extension === '.bmp') return 'image/bmp'
  if (extension === '.avif') return 'image/avif'
  if (extension === '.mp4') return 'video/mp4'
  if (extension === '.webm') return 'video/webm'
  if (extension === '.mov') return 'video/quicktime'
  if (extension === '.mkv') return 'video/x-matroska'
  if (extension === '.mp3') return 'audio/mpeg'
  if (extension === '.wav') return 'audio/wav'
  if (extension === '.m4a') return 'audio/mp4'
  if (extension === '.ogg') return 'audio/ogg'
  if (extension === '.flac') return 'audio/flac'
  return fallback
}

function resolveArtifactMimeType(storagePath: string, metadata: Record<string, unknown>, artifactType: ModulePortDataType | 'file') {
  const explicitMimeType = metadata.mimeType ?? metadata.mime_type ?? metadata.output_mime_type
  if (typeof explicitMimeType === 'string' && explicitMimeType.trim().length > 0) {
    return explicitMimeType
  }

  const fallbackMimeType = artifactType === 'file'
    ? 'application/octet-stream'
    : artifactType === 'video'
      ? 'video/mp4'
      : artifactType === 'audio'
        ? 'audio/mpeg'
        : 'image/png'
  return inferMimeTypeFromPath(storagePath, fallbackMimeType)
}

async function resolveArtifactForTarget(context: ExecutionContext, edge: GraphWorkflowEdge, artifact: RuntimeArtifact): Promise<RuntimeArtifact> {
  if (!isBinaryArtifactType(artifact.type) || !artifact.storagePath || typeof artifact.value === 'string') {
    return artifact
  }

  if (canTargetConsumeFileReference(context, edge, artifact.type)) {
    if (isFinalResultTarget(context, edge)) return artifact
    const metadata = normalizeArtifactMetadata(artifact.metadata ?? {})
    return {
      ...artifact,
      value: createTrustedGraphMedia(
        artifact.storagePath,
        path.basename(artifact.storagePath),
        resolveArtifactMimeType(artifact.storagePath, metadata, artifact.type),
      ),
    }
  }

  const metadata = normalizeArtifactMetadata(artifact.metadata ?? {})
  const buffer = await fs.promises.readFile(artifact.storagePath)
  return {
    ...artifact,
    value: bufferToDataUrl(buffer, resolveArtifactMimeType(artifact.storagePath, metadata, artifact.type)),
    metadata,
  }
}

/** Decide whether a runtime artifact value must include inline data for downstream consumers. */
export function shouldMaterializeRuntimeArtifactValue(
  context: ExecutionContext,
  nodeId: string,
  outputPortKey: string,
  artifactType: ModulePortDataType | 'file',
) {
  const outgoingEdges = (getExecutionGraphIndex(context).edgesBySource.get(nodeId) ?? [])
    .filter((edge) => edge.source_port_key === outputPortKey)
  if (outgoingEdges.length === 0) {
    return false
  }

  return outgoingEdges.some((edge) => !canTargetConsumeFileReference(context, edge, artifactType))
}

/** Merge template defaults, fixed values, explicit inputs, and upstream artifacts. */
export function resolveNodeInputs(
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  incomingArtifacts: Record<string, RuntimeArtifact | RuntimeArtifact[]>,
) {
  const templateDefaults = { ...(moduleDefinition.template_defaults || {}) }
  const internalFixedValues = { ...(moduleDefinition.internal_fixed_values || {}) }
  const explicitInputs = { ...(node.input_values || {}) }

  const resolvedInputs: Record<string, any> = {
    ...templateDefaults,
    ...internalFixedValues,
  }

  for (const port of moduleDefinition.exposed_inputs) {
    if (port.default_value !== undefined) {
      resolvedInputs[port.key] = port.default_value
    }
  }

  for (const field of moduleDefinition.ui_schema ?? []) {
    if (field.default_value !== undefined && resolvedInputs[field.key] === undefined) {
      resolvedInputs[field.key] = field.default_value
    }
  }

  Object.assign(resolvedInputs, explicitInputs)

  for (const [portKey, artifact] of Object.entries(incomingArtifacts)) {
    resolvedInputs[portKey] = Array.isArray(artifact) ? artifact.map((item) => item.value) : artifact.value
  }

  return applyMiniMaxDirectorPortInputs(resolvedInputs, moduleDefinition)
}

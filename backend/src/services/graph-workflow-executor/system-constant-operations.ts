import fs from 'fs'
import path from 'path'
import { resolveUploadsPath } from '../../config/runtimePaths'
import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { audioCandidateFile } from '../audio/audioService'
import { audioBlobPath } from '../audio/audioStore'
import { MEDIA_MIME_TYPES } from '../codex-chat/chatMediaLinks'
import { FileDiscoveryService } from '../folderScan/fileDiscoveryService'
import { ImageUploadService } from '../imageUploadService'
import { isLibraryAudioRef, isLibraryImageRef } from '../workflowInputImages'
import { saveArtifactBuffer, saveCanonicalMediaArtifactReference } from './artifacts'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import {
  getExecutionGraphIndex,
  normalizeBase64ImageData,
  normalizeOptionalNumber,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'
import { isOptionalRunInputNode } from './validate'

/** An optional run input left empty completes with no output, so downstream ports get nothing. */
function completeEmptyOptionalInput(context: ExecutionContext, node: GraphWorkflowNode, value: unknown) {
  const empty = value === undefined || value === null || (typeof value === 'string' && value.trim().length === 0)
  if (!empty || !isOptionalRunInputNode(node)) return false
  completeSystemNode(context, node, {})
  return true
}

/** Normalize a required string-ish constant-node input. */
function normalizeRequiredStringInput(value: unknown, label: string) {
  if (typeof value === 'string' && value.trim().length > 0) {
    return value
  }

  throw new Error(`${label} 노드에는 비어 있지 않은 문자열 입력이 필요해`)
}

/** Normalize a JSON constant-node input from either a parsed value or a JSON string. */
function normalizeJsonConstantInput(value: unknown) {
  if (typeof value === 'string') {
    const trimmedValue = value.trim()
    if (trimmedValue.length === 0) {
      throw new Error('JSON 노드에는 JSON 값 1개가 필요해')
    }

    try {
      return JSON.parse(trimmedValue)
    } catch {
      throw new Error('JSON 노드에는 올바른 JSON 텍스트가 필요해')
    }
  }

  if (value === undefined) {
    throw new Error('JSON 노드에는 JSON 값 1개가 필요해')
  }

  return value
}

/** Normalize a number constant-node input. */
function normalizeRequiredNumberInput(value: unknown, label: string) {
  const numericValue = normalizeOptionalNumber(value)
  if (numericValue !== null) {
    return numericValue
  }

  throw new Error(`${label} 노드에는 올바른 숫자 입력이 필요해`)
}

/** Normalize a boolean constant-node input. */
function normalizeRequiredBooleanInput(value: unknown, label: string) {
  if (typeof value === 'boolean') {
    return value
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'true') return true
    if (normalized === 'false') return false
  }

  throw new Error(`${label} 노드에는 불리언 입력이 필요해`)
}

function executeConstantScalarNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
  config: {
    operationKey: string
    inputKey: string
    outputKey: string
    artifactType: 'prompt' | 'text' | 'number' | 'boolean'
    normalizeValue: (value: unknown, label: string) => unknown
  },
) {
  if (completeEmptyOptionalInput(context, node, resolvedInputs[config.inputKey])) return
  const value = config.normalizeValue(resolvedInputs[config.inputKey], moduleDefinition.name)
  const nodeArtifacts: Record<string, RuntimeArtifact> = {
    [config.outputKey]: buildRuntimeArtifact(config.artifactType, value, {
      kind: 'system-constant-input',
      operationKey: config.operationKey,
    }),
  }

  completeSystemNode(context, node, nodeArtifacts)
}

/** Execute a constant text system node. */
export function executeConstantTextNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  executeConstantScalarNode(context, node, moduleDefinition, resolvedInputs, {
    operationKey: 'system.constant_text',
    inputKey: 'text',
    outputKey: 'text',
    artifactType: 'text',
    normalizeValue: normalizeRequiredStringInput,
  })
}

/** Execute a legacy prompt-key text system node. */
export function executeConstantPromptNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  executeConstantScalarNode(context, node, moduleDefinition, resolvedInputs, {
    operationKey: 'system.constant_prompt',
    inputKey: 'prompt',
    outputKey: 'prompt',
    artifactType: 'text',
    normalizeValue: normalizeRequiredStringInput,
  })
}

/** Execute a constant JSON system node. */
export function executeConstantJsonNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  if (completeEmptyOptionalInput(context, node, resolvedInputs.json)) return
  const jsonValue = normalizeJsonConstantInput(resolvedInputs.json)
  const nodeArtifacts = {
    json: buildRuntimeArtifact('json', jsonValue, {
      kind: 'system-constant-input',
      operationKey: 'system.constant_json',
    }),
  }

  completeSystemNode(context, node, nodeArtifacts)
}

/** Execute a constant image system node. */
export async function executeConstantImageNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  if (completeEmptyOptionalInput(context, node, resolvedInputs.image)) return
  const imageValue = resolvedInputs.image
  if (typeof imageValue !== 'string' || !imageValue.startsWith('data:image/')) {
    throw new Error('이미지 노드에는 이미지 입력 1개가 필요해')
  }

  const base64 = normalizeBase64ImageData(imageValue)
  if (!base64) {
    throw new Error('이미지 노드에는 올바른 이미지 data URL 입력이 필요해')
  }

  // A library image stays the library's, so a final result points at it; any other image becomes a run file it can save.
  const libraryImage = node.input_values?.image
  const compositeHash = isLibraryImageRef(libraryImage) && !getExecutionGraphIndex(context).edgesByTarget.has(node.id) ? libraryImage.composite_hash : null
  const mimeType = imageValue.slice('data:'.length, imageValue.indexOf(';'))
  const saved = compositeHash ? null : await saveArtifactBuffer(context.executionId, node.id, 'image', 'image', Buffer.from(base64, 'base64'), {
    mimeType,
    originalFileName: `image.${Object.entries(MEDIA_MIME_TYPES).find(([, type]) => type === mimeType)?.[0] ?? 'png'}`,
  })

  const nodeArtifacts = {
    image: {
      type: 'image' as const,
      value: imageValue,
      storagePath: saved?.storagePath,
      metadata: {
        kind: 'system-constant-input',
        operationKey: 'system.constant_image',
        ...(saved ? { mimeType: saved.mimeType } : { compositeHash }),
      },
    },
  }

  completeSystemNode(context, node, nodeArtifacts)
}

/** Execute a constant video node: a library video, passed on by reference so a final result points at it. */
export async function executeConstantVideoNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  if (completeEmptyOptionalInput(context, node, resolvedInputs.video)) return
  const compositeHash = isLibraryImageRef(resolvedInputs.video) ? resolvedInputs.video.composite_hash : null
  const storedPath = compositeHash ? ImageUploadService.getActiveFilePath(compositeHash) : null
  const filePath = storedPath ? resolveUploadsPath(storedPath) : null
  const mimeType = filePath ? FileDiscoveryService.getMimeType(filePath) : null
  if (!compositeHash || !filePath || !mimeType?.startsWith('video/') || !fs.existsSync(filePath)) {
    throw new Error('영상 노드에는 라이브러리 영상 1개가 필요해')
  }

  const fileName = path.basename(filePath)
  const reference = await saveCanonicalMediaArtifactReference(context.executionId, node.id, 'video', 'video', filePath, {
    mimeType,
    originalFileName: fileName,
    compositeHash,
    metadata: { kind: 'system-constant-input', operationKey: 'system.constant_video' },
  })
  completeSystemNode(context, node, {
    video: { type: 'video', value: { compositeHash, mimeType, fileName }, storagePath: reference.storagePath, metadata: reference.metadata },
  })
}

/** Execute a constant audio node: a sound of the audio library, passed on by reference so a final result points at it. */
export async function executeConstantAudioNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  if (completeEmptyOptionalInput(context, node, resolvedInputs.audio)) return
  const ref = resolvedInputs.audio
  const { candidate, file } = isLibraryAudioRef(ref) ? audioCandidateFile(ref.audio_candidate_id) : { candidate: null, file: null }
  if (!candidate || !file || candidate.deleted_at) {
    throw new Error('오디오 노드에는 오디오 라이브러리의 소리 1개가 필요해')
  }

  const mimeType = candidate.file.mime_type
  const fileName = `${candidate.name}.${file.ext}`
  const reference = await saveCanonicalMediaArtifactReference(context.executionId, node.id, 'audio', 'audio', audioBlobPath(file.hash, file.ext), {
    mimeType,
    originalFileName: fileName,
    metadata: { kind: 'system-constant-input', operationKey: 'system.constant_audio', audioCandidateId: candidate.id },
  })
  completeSystemNode(context, node, {
    audio: { type: 'audio', value: { audioCandidateId: candidate.id, mimeType, fileName }, storagePath: reference.storagePath, metadata: reference.metadata },
  })
}

/** Execute a constant number system node. */
export function executeConstantNumberNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  executeConstantScalarNode(context, node, moduleDefinition, resolvedInputs, {
    operationKey: 'system.constant_number',
    inputKey: 'number',
    outputKey: 'number',
    artifactType: 'number',
    normalizeValue: normalizeRequiredNumberInput,
  })
}

/** Execute a constant boolean system node. */
export function executeConstantBooleanNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  executeConstantScalarNode(context, node, moduleDefinition, resolvedInputs, {
    operationKey: 'system.constant_boolean',
    inputKey: 'boolean',
    outputKey: 'boolean',
    artifactType: 'boolean',
    normalizeValue: normalizeRequiredBooleanInput,
  })
}

import fs from 'fs'
import path from 'path'
import { GenerationQueueModel } from '../../models/GenerationQueue'
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository'
import { SERVICE_TYPES } from '@conai/shared'
import type { ServiceType } from '../../types/generationHistory'
import { HistoryCommandService } from '../historyCommandService'
import { GenerationHistoryService } from '../generationHistoryService'
import { FileDiscoveryService } from '../folderScan/fileDiscoveryService'
import { storeGraphResultAudio } from '../audio/audioGenerationOutputs'
import { getAudioCandidate } from '../audio/audioService'
import { GraphAbortError, throwIfGraphExecutionAborted } from './execution-abort'
import type { graphRunOwner, RuntimeArtifact } from './shared'

type ArtifactMetadata = Record<string, unknown>

type FinalResultPromotionCandidate = {
  shouldPromote: boolean
  serviceType: ServiceType | null
  mimeType: string | null
  storagePath: string | null
  originalFileName: string | null
  compositeHash: string | null
  width: number | null
  height: number | null
  seed: number | null
  steps: number | null
  cfgScale: number | null
  sampler: string | null
  scheduler: string | null
  reason: string | null
}

type FinalResultPromotionParams = {
  executionId: number
  workflowId: number
  workflowName: string
  finalNodeId: string
  sourceNodeId: string
  sourcePortKey: string
  sourceArtifact: RuntimeArtifact
  /** The stored-file name typed on the run screen. */
  fileName?: string
  /** The account that started the run: the result is in its history. */
  owner: ReturnType<typeof graphRunOwner>
}

function parseMetadata(value: unknown): ArtifactMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }

  return value as ArtifactMetadata
}

function optionalString(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function optionalNumber(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }

  return null
}

function readValueObject(value: unknown): ArtifactMetadata {
  return value && typeof value === 'object' && !Array.isArray(value) && !Buffer.isBuffer(value) ? value as ArtifactMetadata : {}
}

function resolveArtifactMetadata(sourceArtifact: RuntimeArtifact) {
  const metadata = parseMetadata(sourceArtifact.metadata)
  const valueObject = readValueObject(sourceArtifact.value)

  return {
    metadata: { ...valueObject, ...metadata },
    valueObject,
  }
}

function resolveCompositeHash(metadata: ArtifactMetadata, valueObject: ArtifactMetadata) {
  return optionalString(metadata.actualCompositeHash)
    ?? optionalString(metadata.actual_composite_hash)
    ?? optionalString(metadata.compositeHash)
    ?? optionalString(metadata.composite_hash)
    ?? optionalString(valueObject.actualCompositeHash)
    ?? optionalString(valueObject.actual_composite_hash)
    ?? optionalString(valueObject.compositeHash)
    ?? optionalString(valueObject.composite_hash)
    ?? null
}

function resolveStoragePath(sourceArtifact: RuntimeArtifact) {
  return sourceArtifact.storagePath ?? null
}

function resolveMimeType(metadata: ArtifactMetadata, valueObject: ArtifactMetadata, storagePath: string | null) {
  return optionalString(metadata.mimeType)
    ?? optionalString(metadata.mime_type)
    ?? optionalString(metadata.outputMimeType)
    ?? optionalString(metadata.output_mime_type)
    ?? optionalString(metadata.contentType)
    ?? optionalString(metadata.content_type)
    ?? optionalString(valueObject.mimeType)
    ?? optionalString(valueObject.mime_type)
    ?? optionalString(valueObject.outputMimeType)
    ?? optionalString(valueObject.output_mime_type)
    ?? optionalString(valueObject.contentType)
    ?? optionalString(valueObject.content_type)
    ?? (storagePath ? FileDiscoveryService.getMimeType(storagePath) : null)
}

function resolveOriginalFileName(metadata: ArtifactMetadata, valueObject: ArtifactMetadata, storagePath: string | null) {
  return optionalString(metadata.originalFileName)
    ?? optionalString(metadata.original_file_name)
    ?? optionalString(metadata.outputFileName)
    ?? optionalString(metadata.output_file_name)
    ?? optionalString(metadata.fileName)
    ?? optionalString(metadata.file_name)
    ?? optionalString(valueObject.originalFileName)
    ?? optionalString(valueObject.original_file_name)
    ?? optionalString(valueObject.outputFileName)
    ?? optionalString(valueObject.output_file_name)
    ?? optionalString(valueObject.fileName)
    ?? optionalString(valueObject.file_name)
    ?? (storagePath ? path.basename(storagePath) : null)
}

function resolveModelName(metadata: ArtifactMetadata) {
  return optionalString(metadata.model)
    ?? optionalString(metadata.modelName)
    ?? optionalString(metadata.model_name)
    ?? optionalString(metadata.nai_model)
    ?? optionalString(metadata.checkpoint)
    ?? optionalString(metadata.ckpt_name)
    ?? null
}

function resolvePositivePrompt(metadata: ArtifactMetadata) {
  return optionalString(metadata.prompt)
    ?? optionalString(metadata.positivePrompt)
    ?? optionalString(metadata.positive_prompt)
    ?? optionalString(metadata.caption)
    ?? null
}

function resolveNegativePrompt(metadata: ArtifactMetadata) {
  return optionalString(metadata.negativePrompt)
    ?? optionalString(metadata.negative_prompt)
    ?? optionalString(metadata.negative)
    ?? optionalString(metadata.uc)
    ?? null
}

function resolveSampler(metadata: ArtifactMetadata) {
  return optionalString(metadata.sampler)
    ?? optionalString(metadata.samplerName)
    ?? optionalString(metadata.sampler_name)
    ?? null
}

function resolveScheduler(metadata: ArtifactMetadata) {
  return optionalString(metadata.scheduler)
    ?? optionalString(metadata.schedulerName)
    ?? optionalString(metadata.scheduler_name)
    ?? optionalString(metadata.noiseSchedule)
    ?? optionalString(metadata.noise_schedule)
    ?? null
}

function resolveGenerationParameters(metadata: ArtifactMetadata) {
  return {
    width: optionalNumber(metadata.actualWidth)
      ?? optionalNumber(metadata.actual_width)
      ?? optionalNumber(metadata.outputWidth)
      ?? optionalNumber(metadata.output_width)
      ?? optionalNumber(metadata.width)
      ?? null,
    height: optionalNumber(metadata.actualHeight)
      ?? optionalNumber(metadata.actual_height)
      ?? optionalNumber(metadata.outputHeight)
      ?? optionalNumber(metadata.output_height)
      ?? optionalNumber(metadata.height)
      ?? null,
    seed: optionalNumber(metadata.seed)
      ?? optionalNumber(metadata.nai_seed)
      ?? optionalNumber(metadata.noiseSeed)
      ?? optionalNumber(metadata.noise_seed)
      ?? null,
    steps: optionalNumber(metadata.steps)
      ?? optionalNumber(metadata.nai_steps)
      ?? optionalNumber(metadata.stepCount)
      ?? optionalNumber(metadata.step_count)
      ?? optionalNumber(metadata.samplingSteps)
      ?? optionalNumber(metadata.sampling_steps)
      ?? optionalNumber(metadata.stepsTotal)
      ?? optionalNumber(metadata.steps_total)
      ?? null,
    cfgScale: optionalNumber(metadata.cfg_scale)
      ?? optionalNumber(metadata.cfgScale)
      ?? optionalNumber(metadata.guidance_scale)
      ?? optionalNumber(metadata.guidanceScale)
      ?? optionalNumber(metadata.scale)
      ?? optionalNumber(metadata.nai_scale)
      ?? optionalNumber(metadata.cfg)
      ?? null,
    sampler: resolveSampler(metadata),
    scheduler: resolveScheduler(metadata),
  }
}

function inferServiceType(metadata: ArtifactMetadata): ServiceType {
  const explicitServiceType = optionalString(metadata.graph_result_service_type)
    ?? optionalString(metadata.serviceType)
    ?? optionalString(metadata.service_type)

  if ((SERVICE_TYPES as readonly string[]).includes(explicitServiceType ?? '')) {
    return explicitServiceType as ServiceType
  }

  const kind = optionalString(metadata.kind)?.toLowerCase() ?? ''
  if (kind.includes('nai') || optionalString(metadata.action) || optionalString(metadata.sampler)) {
    return 'novelai'
  }

  if (kind.includes('codex') || optionalString(metadata.codex_last_message)) {
    return 'codex'
  }

  return 'comfyui'
}

function isPromotableMimeType(mimeType: string | null) {
  return Boolean(mimeType && (mimeType.startsWith('image/') || mimeType.startsWith('video/')))
}

function setDefinedParam(target: Record<string, unknown>, key: string, value: unknown) {
  if (value !== null && value !== undefined) {
    target[key] = value
  }
}

function buildHistoryGenerationParameters(
  metadata: ArtifactMetadata,
  generationParams: ReturnType<typeof resolveGenerationParameters>,
) {
  const params: Record<string, unknown> = {}
  setDefinedParam(params, 'prompt', resolvePositivePrompt(metadata))
  setDefinedParam(params, 'negative_prompt', resolveNegativePrompt(metadata))
  setDefinedParam(params, 'model', resolveModelName(metadata))
  setDefinedParam(params, 'width', generationParams.width)
  setDefinedParam(params, 'height', generationParams.height)
  setDefinedParam(params, 'steps', generationParams.steps)
  setDefinedParam(params, 'scale', generationParams.cfgScale)
  setDefinedParam(params, 'seed', generationParams.seed)
  setDefinedParam(params, 'sampler', generationParams.sampler)
  setDefinedParam(params, 'noise_schedule', generationParams.scheduler)
  setDefinedParam(params, 'scheduler', generationParams.scheduler)

  return Object.keys(params).length > 0 ? JSON.stringify(params) : undefined
}

function buildMetadataPatch(
  params: FinalResultPromotionParams,
  metadata: ArtifactMetadata,
  serviceType: ServiceType,
  generationParams: ReturnType<typeof resolveGenerationParameters>,
) {
  const prompt = resolvePositivePrompt(metadata)
  const negativePrompt = resolveNegativePrompt(metadata)

  return {
    ai_tool: serviceType,
    software: 'CoNAI module workflow',
    model: resolveModelName(metadata) ?? undefined,
    prompt: prompt ?? undefined,
    positive_prompt: prompt ?? undefined,
    negative_prompt: negativePrompt ?? undefined,
    width: generationParams.width ?? undefined,
    height: generationParams.height ?? undefined,
    steps: generationParams.steps ?? undefined,
    cfg_scale: generationParams.cfgScale ?? undefined,
    seed: generationParams.seed ?? undefined,
    sampler: generationParams.sampler ?? undefined,
    scheduler: generationParams.scheduler ?? undefined,
    conai_graph_execution_id: params.executionId,
    conai_graph_workflow_id: params.workflowId,
    conai_graph_workflow_name: params.workflowName,
    conai_graph_final_node_id: params.finalNodeId,
    conai_graph_source_node_id: params.sourceNodeId,
    conai_graph_source_port_key: params.sourcePortKey,
  }
}

/** Resolve whether a final-result source artifact should enter the main generation-result index. */
export function resolveFinalResultPromotionCandidate(sourceArtifact: RuntimeArtifact): FinalResultPromotionCandidate {
  const { metadata, valueObject } = resolveArtifactMetadata(sourceArtifact)
  const compositeHash = resolveCompositeHash(metadata, valueObject)
  const storagePath = resolveStoragePath(sourceArtifact)
  const mimeType = resolveMimeType(metadata, valueObject, storagePath)
  const originalFileName = resolveOriginalFileName(metadata, valueObject, storagePath)
  const generationParams = resolveGenerationParameters(metadata)
  if (compositeHash) {
    return {
      shouldPromote: false,
      serviceType: inferServiceType(metadata),
      mimeType,
      storagePath,
      originalFileName,
      compositeHash,
      ...generationParams,
      reason: 'already_uploaded',
    }
  }

  if (!storagePath) {
    return {
      shouldPromote: false,
      serviceType: null,
      mimeType: null,
      storagePath: null,
      originalFileName: null,
      compositeHash: null,
      ...generationParams,
      reason: 'missing_storage_path',
    }
  }

  if (!isPromotableMimeType(mimeType) && sourceArtifact.type !== 'image' && sourceArtifact.type !== 'mask') {
    return {
      shouldPromote: false,
      serviceType: null,
      mimeType,
      storagePath,
      originalFileName,
      compositeHash: null,
      ...generationParams,
      reason: 'not_visual_media',
    }
  }

  return {
    shouldPromote: true,
    serviceType: inferServiceType(metadata),
    mimeType,
    storagePath,
    originalFileName,
    compositeHash: null,
    ...generationParams,
    reason: null,
  }
}

/**
 * A queue-backed node's output was uploaded by the queue, whose history row has no graph ids. Tag that row so the
 * workflow's history lists it like a promoted result. Only the row of the queue job the node waited on qualifies;
 * a library image passed through without a job keeps its own history.
 */
function linkQueueUploadedHistoryToGraphExecution(params: FinalResultPromotionParams) {
  // Only the executor-written metadata names the job; an artifact's value is upstream data and could name any row.
  const metadata = parseMetadata(params.sourceArtifact.metadata)
  const historyId = optionalNumber(metadata.historyId)
  const queueJobId = optionalNumber(metadata.queueJobId)
  if (
    !historyId
    || !queueJobId
    || !GenerationQueueModel.isGraphOrigin(queueJobId)
    || HistoryQueryRepository.findById(historyId)?.queue_job_id !== queueJobId
  ) {
    return null
  }

  HistoryCommandService.update(historyId, {
    graph_workflow_id: params.workflowId,
    graph_execution_id: params.executionId,
  })
  return historyId
}

/**
 * A sound result stays in the audio library: one already there (a ComfyUI sound, an audio node's value) is pointed at,
 * any other sound file becomes a generated candidate of the 생성 탭 project. Null for anything that is not a sound.
 */
async function keepFinalResultAudio(params: FinalResultPromotionParams, candidate: FinalResultPromotionCandidate) {
  if (params.sourceArtifact.type !== 'audio' && !candidate.mimeType?.startsWith('audio/')) return null
  // Only executor-written metadata names a candidate; an artifact's value is upstream data and could name any sound.
  const existingId = optionalString(parseMetadata(params.sourceArtifact.metadata).audioCandidateId)
  if (existingId) return { audioCandidateId: getAudioCandidate(existingId).id, mimeType: candidate.mimeType }
  const stored = await storeGraphResultAudio(candidate.storagePath as string, candidate.originalFileName ?? path.basename(candidate.storagePath as string), {
    executionId: params.executionId,
    finalNodeId: params.finalNodeId,
    workflow: { id: params.workflowId, name: params.workflowName },
    accountId: params.owner.requested_by_account_id ?? null,
  })
  return { audioCandidateId: stored.id, mimeType: stored.file.mime_type }
}

/** Promote one explicit final-result visual artifact into the shared image-generation result list; a sound goes to the audio library. */
export async function promoteFinalResultArtifactToGenerationHistory(params: FinalResultPromotionParams) {
  // abort 된 실행은 생성 히스토리에 결과를 만들지 않는다. 여기가 late write 차단의 핵심 지점이다.
  throwIfGraphExecutionAborted(params.executionId, params.finalNodeId)

  const candidate = resolveFinalResultPromotionCandidate(params.sourceArtifact)
  const audio = candidate.reason === 'not_visual_media' ? await keepFinalResultAudio(params, candidate) : null
  if (audio) return { ...candidate, reason: 'audio_kept', ...audio }
  if (!candidate.shouldPromote) {
    const historyId = candidate.reason === 'already_uploaded' ? linkQueueUploadedHistoryToGraphExecution(params) : null
    return historyId ? { ...candidate, historyId } : candidate
  }

  const { metadata } = resolveArtifactMetadata(params.sourceArtifact)
  const serviceType = candidate.serviceType ?? inferServiceType(metadata)
  const historyGenerationParameters = buildHistoryGenerationParameters(metadata, candidate)
  const storagePath = candidate.storagePath as string
  await fs.promises.access(storagePath, fs.constants.R_OK)

  const historyId = HistoryCommandService.create({
    service_type: serviceType,
    generation_status: 'pending',
    graph_workflow_id: params.workflowId,
    graph_execution_id: params.executionId,
    workflow_name: params.workflowName,
    requested_by_account_id: params.owner.requested_by_account_id ?? undefined,
    requested_by_account_type: params.owner.requested_by_account_type ?? undefined,
    // No assigned_group_id: the upload files a row's group into the library, which a run cancelled meanwhile must
    // not do. The final-result node records the group once its abort check passes.
    nai_model: resolveModelName(metadata) ?? (serviceType === 'codex' ? 'codex' : undefined),
    nai_sampler: candidate.sampler ?? undefined,
    nai_seed: candidate.seed ?? undefined,
    nai_steps: candidate.steps ?? undefined,
    nai_scale: candidate.cfgScale ?? undefined,
    nai_parameters: historyGenerationParameters,
    positive_prompt: resolvePositivePrompt(metadata) ?? undefined,
    negative_prompt: resolveNegativePrompt(metadata) ?? undefined,
    width: candidate.width ?? undefined,
    height: candidate.height ?? undefined,
    metadata: JSON.stringify({
      graph_execution_id: params.executionId,
      graph_workflow_id: params.workflowId,
      graph_workflow_name: params.workflowName,
      graph_final_node_id: params.finalNodeId,
      graph_source_node_id: params.sourceNodeId,
      graph_source_port_key: params.sourcePortKey,
      graph_result_service_type: serviceType,
    }),
  })

  await GenerationHistoryService.processAndUploadGeneratedFile(historyId, storagePath, serviceType, {
    sourcePathForMetadata: storagePath,
    sourceMimeType: candidate.mimeType ?? undefined,
    originalFileName: candidate.originalFileName ?? path.basename(storagePath),
    fileName: params.fileName,
    metadataPatch: buildMetadataPatch(params, metadata, serviceType, candidate),
  })

  const completedHistory = HistoryQueryRepository.findById(historyId)
  return {
    ...candidate,
    reason: 'promoted',
    historyId,
    compositeHash: completedHistory?.composite_hash ?? null,
  }
}

/** Promote final-result media when possible without letting history indexing fail the workflow execution. */
export async function tryPromoteFinalResultArtifactToGenerationHistory(params: FinalResultPromotionParams) {
  try {
    return await promoteFinalResultArtifactToGenerationHistory(params)
  } catch (error) {
    // A cancellation is not a promotion failure, including an upload that broke off because the run was cancelled.
    if (error instanceof GraphAbortError) {
      throw error
    }
    throwIfGraphExecutionAborted(params.executionId, params.finalNodeId)
    const candidate = resolveFinalResultPromotionCandidate(params.sourceArtifact)
    return {
      ...candidate,
      shouldPromote: false,
      reason: 'promotion_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    }
  }
}

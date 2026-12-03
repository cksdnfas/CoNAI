import fs from 'fs'
import path from 'path'
import { type NAIMetadataInputParams } from '../../utils/nai/metadata'
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository'
import { GenerationQueueModel } from '../../models/GenerationQueue'
import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { FileDiscoveryService } from '../folderScan/fileDiscoveryService'
import { ImageUploadService } from '../imageUploadService'
import { enqueueGenerationJobs } from '../generation-queue/queueEnqueue'
import { externalizeQueueInputDataUrls } from '../generation-queue/queueInputStore'
import { saveCanonicalMediaArtifactReference, shouldMaterializeRuntimeArtifactValue } from './artifacts'
import { throwIfExecutionAborted } from './execution-abort'
import { buildQueueImageSaveOptions } from './queue-image-save-options'
import { GRAPH_EXECUTION_CANCELLED_MESSAGE, waitForGraphQueueCompletion } from './queue-wait'
import {
  bufferToDataUrl,
  normalizeOptionalString,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'

async function resolveQueueBackedNaiOutput(params: {
  context: ExecutionContext
  node: GraphWorkflowNode
  moduleDefinition: ParsedModuleDefinition
  completedJobId: number
  requestInput: NAIMetadataInputParams
}) {
  // PAYLOAD-1: 결과 해석은 history 행에서 오므로 잡 페이로드가 필요 없다.
  const completedJob = GenerationQueueModel.findListRecordById(params.completedJobId)
  if (!completedJob) {
    throw new Error(`Completed queue job ${params.completedJobId} is no longer available`)
  }

  const historyRecords = HistoryQueryRepository.findAll({
    service_type: 'novelai',
    queue_job_id: completedJob.id,
    order_by: 'created_at',
    order_direction: 'ASC',
  })
  const firstHistory = historyRecords.find((history) => Boolean(history.composite_hash || history.original_path)) ?? historyRecords[0] ?? null
  if (!firstHistory) {
    throw new Error(`Queue job ${completedJob.id} completed but no NovelAI history row could be resolved`)
  }

  const compositeHash = normalizeOptionalString(firstHistory.composite_hash)
  const activePath = compositeHash ? ImageUploadService.getActiveFilePath(compositeHash) : null
  const originalPath = activePath ?? normalizeOptionalString(firstHistory.original_path)
  if (!originalPath) {
    throw new Error(`Queue job ${completedJob.id} completed but NovelAI output path could not be resolved`)
  }

  const resolvedMimeType = FileDiscoveryService.getMimeType(originalPath)
  const originalFileName = path.basename(originalPath)
  const primaryOutputPort = params.moduleDefinition.output_ports.find((port) => port.key === 'image')
    ?? params.moduleDefinition.output_ports.find((port) => port.key !== 'metadata')
    ?? { key: 'image', data_type: 'image' as const }
  const shouldMaterializeValue = shouldMaterializeRuntimeArtifactValue(params.context, params.node.id, primaryOutputPort.key, 'image')
  const referencedArtifact = await saveCanonicalMediaArtifactReference(
    params.context.executionId,
    params.node.id,
    primaryOutputPort.key,
    'image',
    originalPath,
    {
      mimeType: resolvedMimeType,
      originalFileName,
      queueJobId: completedJob.id,
      historyId: firstHistory.id,
      compositeHash,
      metadata: {
        source: 'nai-queue-image',
      },
    },
  )
  const imageValue = shouldMaterializeValue
    ? bufferToDataUrl(await fs.promises.readFile(originalPath), resolvedMimeType)
    : {
      storagePath: originalPath,
      composite_hash: compositeHash,
      original_path: originalPath,
      mime_type: resolvedMimeType,
      output_file_name: originalFileName,
      queue_job_id: completedJob.id,
      history_id: firstHistory.id,
    }

  const metadataValue = {
    prompt: params.requestInput.prompt,
    negative_prompt: params.requestInput.negative_prompt,
    characters: params.requestInput.characters,
    vibes: params.requestInput.vibes,
    character_refs: params.requestInput.character_refs,
    transparent_background: params.requestInput.transparent_background,
    model: params.requestInput.model,
    action: params.requestInput.action,
    width: params.requestInput.width,
    height: params.requestInput.height,
    steps: params.requestInput.steps,
    scale: params.requestInput.scale,
    seed: firstHistory.nai_seed ?? params.requestInput.seed,
    sampler: params.requestInput.sampler,
    scheduler: params.requestInput.noise_schedule,
    queue_job_id: completedJob.id,
    history_id: firstHistory.id,
    composite_hash: compositeHash,
    original_path: originalPath,
  }

  const nodeArtifacts: Record<string, RuntimeArtifact> = {
    [primaryOutputPort.key]: {
      type: 'image',
      value: imageValue,
      storagePath: referencedArtifact.storagePath,
      metadata: referencedArtifact.metadata,
    },
    image_ref: {
      type: 'json',
      value: {
        storagePath: originalPath,
        composite_hash: compositeHash,
        original_path: originalPath,
        mime_type: resolvedMimeType,
        queue_job_id: completedJob.id,
        history_id: firstHistory.id,
      },
      metadata: {
        kind: 'nai-queue-image-reference',
        queueJobId: completedJob.id,
      },
    },
    metadata: {
      type: 'json',
      value: metadataValue,
      metadata: {
        kind: 'nai-queue-metadata',
        queueJobId: completedJob.id,
      },
    },
  }
  params.context.artifactsByNode.set(params.node.id, nodeArtifacts)
}

/** Execute a NovelAI-backed module node and persist its outputs. */
export async function executeNaiModule(context: ExecutionContext, node: GraphWorkflowNode, moduleDefinition: ParsedModuleDefinition, resolvedInputs: Record<string, any>) {

  const requestInput = resolvedInputs as NAIMetadataInputParams
  const imageSaveOptions = buildQueueImageSaveOptions(context)

  try {
    // Checked before the inputs are stored: externalizing and enqueueing below are synchronous.
    throwIfExecutionAborted(context, node.id)
    const [jobId] = enqueueGenerationJobs({
      service_type: 'novelai',
      workflow_name: moduleDefinition.name,
      requested_by_account_id: context.requestedByAccountId ?? null,
      // Upstream images arrive as base64 data URLs; the NovelAI executor hydrates the stored references back.
      request_payload: externalizeQueueInputDataUrls({
        ...requestInput,
        imageSaveOptions,
        _debug: {
          graph_execution_id: context.executionId,
        },
      }).value,
      request_summary: `${context.workflow.name} · ${node.label || moduleDefinition.name}`,
    }, {
      withinTransaction: ({ jobIds }) => jobIds.forEach((id) => GenerationQueueModel.markGraphOrigin(id)),
    }).jobIds

    const completedJob = await waitForGraphQueueCompletion({
      context,
      nodeId: node.id,
      jobId,
      cancellationMessage: `Queue cancellation requested for NAI node job ${jobId}`,
    })
    await resolveQueueBackedNaiOutput({
      context,
      node,
      moduleDefinition,
      completedJobId: completedJob.id,
      requestInput,
    })
  } catch (error) {
    if (error instanceof Error && error.message === GRAPH_EXECUTION_CANCELLED_MESSAGE) {
      throw new Error('__GRAPH_EXECUTION_CANCELLED__')
    }
    throw error
  }
}

/** Execute the fixed built-in NovelAI image-generation system node. */
export async function executeNaiImageGenerationNode(context: ExecutionContext, node: GraphWorkflowNode, moduleDefinition: ParsedModuleDefinition, resolvedInputs: Record<string, any>) {
  return executeNaiModule(context, node, moduleDefinition, resolvedInputs)
}

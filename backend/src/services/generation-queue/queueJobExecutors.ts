import path from 'path'
import sharp from 'sharp'
import { getToken } from '../../utils/nai/auth'
import { WorkflowModel } from '../../models/Workflow'
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository'
import { HistoryCommandService } from '../historyCommandService'
import { GenerationQueueModel } from '../../models/GenerationQueue'
import { GenerationHistoryService } from '../generationHistoryService'
import { BackgroundProcessorService } from '../backgroundProcessorService'
import { createComfyUIService } from '../comfyuiService'
import { prepareComfyPromptData, validateComfyPromptData } from '../prepareComfyPromptData'
import { captureRefModRecords, completeRefModRecords, failRefModRecords, linkRefModRecords, readRefModEntryRunLink } from '../comfyui/refmodRecords'
import { resolveWorkflowPromptValues } from '../workflowPromptValueResolver'
import { executeComfyGeneration, isComfyGenerationCancelledError } from '../comfyGenerationExecutor'
import { resolveComfyAbandonedCancelResult } from '../comfyuiService'
import { executeNaiGeneration } from '../naiGenerationExecutor'
import { executeCodexGeneration, removeCodexJobDirectory } from '../codexGenerationExecutor'
import { copyToRecycleBin } from '../../utils/recycleBin'
import { generateImageApiImage, ImageApiProviderError, resolveImageApiModel } from '../imageApi/imageApiProviders'
import { saveImageApiSvg } from '../imageApi/imageApiSvgStore'
import { reconcileComfyModelSelectionValues } from '../comfyModelSelectionResolver'
import { FileDiscoveryService } from '../folderScan/fileDiscoveryService'
import { ImageUploadService } from '../imageUploadService'
import { assignGeneratedMediaToGroup } from '../generationTargetGroupService'
import type { ComfyUIServerRecord } from '../../types/comfyuiServer'
import type { GenerationQueueJobListRecord, GenerationQueueJobRecord, GenerationQueueJobStatus, GenerationQueueLiveProgress, GenerationQueueProviderSubmitState } from '../../types/generationQueue'
import type { NAIMetadataInputParams } from '../../utils/nai/metadata'
import {
  buildCodexMetadataPatch,
  buildImageApiMetadataPatch,
  describeImageApiReferences,
  parseCodexQueuePayload,
  parseImageApiQueuePayload,
  parseComfyQueuePayload,
  parseNaiQueuePayload,
  resolveFailureMessage,
} from './queuePayloads'
import { updateQueueRequestDebugMeta, writeQueueComfyDebugSnapshot } from './queueDebugMeta'
import { classifySubmitFailure } from './queueSubmitFailureClassifier'
import { clearGenerationQueueLiveProgress, getGenerationQueueLiveProgress, setGenerationQueueLiveProgress } from './queueProgressRegistry'
import { publishQueueJobEvent, publishQueueJobProgressEvent } from '../runtime-events/runtimeEventPublishers'
import { requireMcpToolAccess } from '../../mcp/toolAccess'
import { requesterHasRight, requireRequesterRight } from '../../middleware/featureAccess'
import { isGraphQueueImageGrant, isPluginPublicQueueImageGrant, requireMcpQueueImageGrant } from './queueMcpImageGrant'
import { isChatMcpSource, type McpRequester, type McpRequestContext } from '../../mcp/context'
import { parseStoredRequestPayload } from './queuePayloads'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { requireChatAssetGeneration, requireLocalProfileAssets } from '../codex-chat/chatAssetAccess'
import {
  handleComfySubmitFailure,
  IMAGE_API_SUBMIT_AMBIGUOUS_FAILURE_CODE,
  IMAGE_API_SUBMIT_AMBIGUOUS_MESSAGE,
  markNaiSubmitAmbiguous,
  NAI_SUBMIT_AMBIGUOUS_FAILURE_CODE,
  NAI_SUBMIT_AMBIGUOUS_MESSAGE,
} from './queueOrphanReconciler'

const GENERATION_QUEUE_CANCELLATION_MESSAGE = '__GENERATION_QUEUE_CANCELLATION__'

export type QueueJobExecutorContext = {
  transitionJob: (
    id: number,
    nextStatus: GenerationQueueJobStatus,
    options?: {
      assignedServerId?: number | null
      failureCode?: string | null
      failureMessage?: string | null
      nowIso?: string
      allowRecovery?: boolean
      expectedCurrentStatuses?: GenerationQueueJobStatus[]
      providerJobId?: string | null
    },
    // PAYLOAD-1: 전이는 경량 레코드를 돌려준다(실행기는 반환값을 쓰지 않는다).
  ) => GenerationQueueJobListRecord | null | undefined
  attemptUpstreamCancellation: (jobId: number, options?: {
    assignedServer?: ComfyUIServerRecord | null
    providerJobId?: string | null
  }) => Promise<unknown>
  /** 소유 워커의 취소 시그널. 프로세스 로컬 지연 최적화이고, 정확성은 DB 폴링이 보증한다. */
  signal?: AbortSignal
  /** ComfyUI: the prompt finished upstream (history committed); outputs are not saved yet. */
  onUpstreamComplete?: () => void
}

export function isGenerationQueueCancellationError(error: unknown) {
  return error instanceof Error && error.message === GENERATION_QUEUE_CANCELLATION_MESSAGE
}

type QueueFailureCodeCarrier = {
  queueFailureCode?: string
  queueFailureMessage?: string
  queueFailureStage?: string
}

/** 실행기가 결정한 실패 코드를 원본 에러에 그대로 실어 보낸다(스택/원인 보존). */
export function stampQueueFailureCode(error: unknown, failureCode: string, failureMessage?: string) {
  if (error && typeof error === 'object') {
    const carrier = error as QueueFailureCodeCarrier
    carrier.queueFailureCode = failureCode
    if (failureMessage) {
      carrier.queueFailureMessage = failureMessage
    }
  }

  return error
}

/** Read the executor-provided failure code, if any. */
export function resolveQueueFailureCode(error: unknown) {
  const carrier = error && typeof error === 'object' ? error as QueueFailureCodeCarrier : null
  return typeof carrier?.queueFailureCode === 'string' ? carrier.queueFailureCode : null
}

/** Record where a failing job stopped, from its last ComfyUI progress sample (phase + node). */
export function stampQueueFailureStage(error: unknown, progress: GenerationQueueLiveProgress | null) {
  if (progress && error && typeof error === 'object') {
    (error as QueueFailureCodeCarrier).queueFailureStage = JSON.stringify({
      phase: progress.phase,
      node_id: progress.node_id,
      node_label: progress.node_label,
    })
  }
}

/** Read the executor-provided failure stage, if any. */
export function resolveQueueFailureStage(error: unknown) {
  const carrier = error && typeof error === 'object' ? error as QueueFailureCodeCarrier : null
  return typeof carrier?.queueFailureStage === 'string' ? carrier.queueFailureStage : null
}

/** Stage of a failure the executor did not stamp, from how far the provider submit got (Codex never submits upstream). */
export function resolveSubmitFailureStage(submitState: GenerationQueueProviderSubmitState | undefined, serviceType?: string) {
  if (submitState === 'none' && serviceType !== 'codex') return JSON.stringify({ phase: 'preparing' })
  if (submitState === 'in_flight') return JSON.stringify({ phase: 'submitting' })
  if (submitState === 'accepted') return JSON.stringify({ phase: 'generating' })
  return null
}

/** Read the executor-provided failure message, if any. */
export function resolveQueueFailureMessage(error: unknown) {
  const carrier = error && typeof error === 'object' ? error as QueueFailureCodeCarrier : null
  return typeof carrier?.queueFailureMessage === 'string' ? carrier.queueFailureMessage : null
}

/** 취소 폴링 hot path. `readCancelState`로 컬럼 3~4개만 읽고 payload는 건드리지 않는다. */
function isQueueCancelRequested(jobId: number) {
  return GenerationQueueModel.readCancelState(jobId)?.cancelRequested === true
}

export function requireQueuedChatGenerationAccess(job: GenerationQueueJobRecord) {
  const payload = parseStoredRequestPayload(job)
  const assetGrant = payload.__conaiAssetGrant as { profileId?: number; settingId?: number } | undefined
  if (assetGrant) {
    const assetBinding = getUserSettingsDb().prepare(`SELECT b.profile_id, b.setting_id,
      NOT EXISTS(SELECT 1 FROM chat_asset_slots other WHERE other.batch_id = b.id AND other.kind != 'background') AS background_only FROM chat_asset_slots s
      JOIN chat_asset_batches b ON b.id = s.batch_id, json_each(s.attempts) a
      WHERE json_extract(a.value, '$.jobId') = ? LIMIT 1`).get(job.id) as { profile_id: number | null; setting_id: number | null; background_only: number } | undefined
    if (!assetBinding || (assetGrant.profileId ?? null) !== assetBinding.profile_id || (assetGrant.settingId ?? null) !== assetBinding.setting_id) throw new Error('자산 작업의 프로필 연결을 찾을 수 없어.')
    requireLocalProfileAssets(assetBinding.setting_id !== null ? { kind: 'setting', id: assetBinding.setting_id } : { kind: 'profile', id: assetBinding.profile_id! }, assetBinding.background_only === 1)
    requireChatAssetGeneration({ accountId: job.requested_by_account_id ?? null, accountType: null }, assetBinding.setting_id !== null ? { kind: 'setting', id: assetBinding.setting_id } : { kind: 'profile', id: assetBinding.profile_id! }, job.service_type)
  }
  const grant = payload.__conaiChatGrant as { toolName?: string; context?: McpRequestContext; usesImages?: boolean } | undefined
  if (!grant && getUserSettingsDb().prepare('SELECT 1 FROM chat_generation_links WHERE job_id = ?').get(job.id)) throw new Error('This older chat generation job has no current authorization binding. Resubmit it from chat.')
  if (grant) {
    if (!grant.context || !isChatMcpSource(grant.context.source) || !grant.toolName) throw new Error('Invalid or unsafe chat generation grant.')
    const link = getUserSettingsDb().prepare('SELECT thread_id, reply_id FROM chat_generation_links WHERE job_id = ?').get(job.id) as { thread_id: number; reply_id: string } | undefined
    const chat = grant.context.chatContext
    const agentResultId = /^agent-result:([1-9]\d*)$/.exec(link?.reply_id ?? '')?.[1]
    const forwarded = link && chat && link.thread_id !== chat.threadId && agentResultId
      && getUserSettingsDb().prepare(`SELECT 1 FROM chat_agent_calls
        WHERE id = ? AND agent_thread_id = ? AND agent_profile_id = ? AND caller_thread_id = ?`)
        .get(agentResultId, chat.threadId, chat.profileId, link.thread_id)
    // A continuation changes the reply id; agent publication moves delivery to the recorded caller.
    // Execution still uses the originating profile/thread, never the destination's authority.
    if (!link || !chat || (link.thread_id !== chat.threadId && !forwarded)) throw new Error('Invalid chat generation job binding.')
    const authority = { ...grant.context, requester: { accountId: job.requested_by_account_id ?? null, accountType: null } }
    requireMcpToolAccess(authority, grant.toolName, { group_id: job.requested_group_id }, 'queued')
    if (grant.usesImages) requireRequesterRight(authority.requester, 'read')
    return authority.requester
  }
  return undefined
}

export async function executeGenerationQueueJob(
  job: GenerationQueueJobRecord,
  assignedServer: ComfyUIServerRecord | null,
  context: QueueJobExecutorContext,
) {
  const requester = requireQueuedChatGenerationAccess(job) ?? { accountId: job.requested_by_account_id ?? null, accountType: null }
  if (job.service_type === 'comfyui') {
    await executeComfyUiJob(job, assignedServer, context, requester)
    return
  }

  if (job.service_type === 'novelai') {
    await executeNovelAiJob(job, context)
    return
  }

  if (job.service_type === 'codex') {
    await executeCodexJob(job, context)
    return
  }

  if (job.service_type === 'image_api') {
    await executeImageApiJob(job, context)
    return
  }

  throw new Error(`Unsupported queue service type: ${job.service_type}`)
}

async function executeComfyUiJob(job: GenerationQueueJobRecord, assignedServer: ComfyUIServerRecord | null, context: QueueJobExecutorContext, requester: McpRequester) {
  if (!job.workflow_id) {
    throw new Error(`Queue job ${job.id} is missing workflow_id for ComfyUI execution`)
  }

  const workflow = WorkflowModel.findById(job.workflow_id)
  if (!workflow) {
    throw new Error(`Queue job ${job.id} references missing workflow ${job.workflow_id}`)
  }

  if (!workflow.is_active) {
    throw new Error(`Queue job ${job.id} references inactive workflow ${job.workflow_id}`)
  }

  // Audio-tab orders store their sounds on the order. Every other run (image or audio kind, from the generation tab)
  // keeps a history row and hands sounds to the 생성 탭 project. Image workflows skip the lookup (no audio.db access).
  const audioOrderJob = workflow.kind === 'audio'
    ? (await import('../audio/audioOrders')).findAudioOrderJobByQueueJob(job.id)
    : null

  const payload = parseComfyQueuePayload(job)
  const apiEndpoint = assignedServer?.endpoint ?? workflow.api_endpoint
  const comfyService = createComfyUIService(apiEndpoint, assignedServer)
  const markedFields = workflow.marked_fields ? JSON.parse(workflow.marked_fields) : []
  if (validateComfyPromptData(markedFields, payload.promptData)) {
    if (isGraphQueueImageGrant(payload.mcpImageGrant)
      || (job.requested_by_account_id == null && payload.mcpImageGrant !== undefined && !isPluginPublicQueueImageGrant(payload.mcpImageGrant))) {
      requireMcpQueueImageGrant(payload.mcpImageGrant, workflow.id, payload.promptData)
    } else if (isPluginPublicQueueImageGrant(payload.mcpImageGrant) && !(requester && requesterHasRight(requester, 'read'))) {
      // Submitted from a shared plugin page that lent reading: valid while that page still lends it.
      requireMcpQueueImageGrant(payload.mcpImageGrant, workflow.id, payload.promptData, job.requested_by_account_id ?? null)
    } else {
      requireRequesterRight(requester, 'read')
    }
  }
  const refmodRecords = await captureRefModRecords({
    workflowJson: workflow.workflow_json, markedFields, promptData: payload.promptData,
    serverId: assignedServer?.id ?? job.assigned_server_id ?? null,
    workflowId: workflow.id, queueJobId: job.id,
    entry: readRefModEntryRunLink(parseStoredRequestPayload(job)),
  })
  try {
  const preparedPromptData = await prepareComfyPromptData(comfyService, markedFields, payload.promptData)
  const parsedPromptData = resolveWorkflowPromptValues(markedFields, preparedPromptData, 'comfyui', {
    modelPathSeparator: comfyService.isModalBackend() ? 'posix' : 'windows',
  })
  const resolvedPromptData = await reconcileComfyModelSelectionValues(workflow.workflow_json, markedFields, parsedPromptData, comfyService, { strict: !comfyService.isModalBackend() })
  const substitutedWorkflow = comfyService.substitutePromptData(
    workflow.workflow_json,
    markedFields,
    resolvedPromptData,
  )

  let historyId: number | undefined
  // Audio orders keep their record in audio.db; an image-history row would stay without a picture forever.
  if (!audioOrderJob) try {
    historyId = await GenerationHistoryService.createComfyUIHistory({
      workflowId: workflow.id,
      workflowName: workflow.name,
      groupId: job.requested_group_id ?? undefined,
      queueJobId: job.id,
      requestedByAccountId: job.requested_by_account_id ?? undefined,
      requestedByAccountType: job.requested_by_account_type ?? undefined,
      serverId: assignedServer?.id ?? job.assigned_server_id ?? undefined,
    })
  } catch (historyError) {
    console.error(`⚠️ Failed to create ComfyUI queue history for job ${job.id}:`, historyError)
  }

  linkRefModRecords(refmodRecords, { historyId, workflow: substitutedWorkflow })
  updateQueueRequestDebugMeta(job, {
    ...(refmodRecords.length ? { refmod_record_id: refmodRecords[0].id, refmod_record_ids: refmodRecords.map((record) => record.id) } : {}),
    history_id: historyId ?? null,
    workflow_id: workflow.id,
    workflow_name: workflow.name,
    server_id: assignedServer?.id ?? job.assigned_server_id ?? null,
    server_name: assignedServer?.name ?? null,
    endpoint: apiEndpoint,
  })

  const debugSnapshotBase = {
    service_type: 'comfyui' as const,
    queue_job_id: job.id,
    history_id: historyId ?? null,
    workflow_id: workflow.id,
    workflow_name: workflow.name,
    server_id: assignedServer?.id ?? job.assigned_server_id ?? null,
    server_name: assignedServer?.name ?? null,
    endpoint: apiEndpoint,
    raw_prompt_data: payload.promptData,
    prepared_prompt_data: preparedPromptData,
    resolved_prompt_data: resolvedPromptData,
    request_body: {
      prompt: substitutedWorkflow,
    },
  }

  const preparedDebugLog = await writeQueueComfyDebugSnapshot(job, {
    ...debugSnapshotBase,
    stage: 'prepared',
    captured_at: new Date().toISOString(),
  })

  if (preparedDebugLog.relativePath) {
    console.log(`🧾 Queue job ${job.id} ComfyUI request snapshot: ${preparedDebugLog.relativePath}`)
  }

  let acceptedPromptId = job.provider_job_id ?? null
  // The first saved output already pointed the history at itself and completed it (onImageSaved).
  let firstSavedHash: string | null = null
  try {
    const audioOrders = audioOrderJob ? await import('../audio/audioOrders') : null
    const result = await executeComfyGeneration({
      onImageSaved: async (image, savedCount) => {
        const outputHistoryId = savedCount === 1 && historyId ? historyId : await GenerationHistoryService.createComfyUIHistory({
          workflowId: workflow.id,
          workflowName: workflow.name,
          groupId: job.requested_group_id ?? undefined,
          queueJobId: job.id,
          requestedByAccountId: job.requested_by_account_id ?? undefined,
          requestedByAccountType: job.requested_by_account_type ?? undefined,
          serverId: assignedServer?.id ?? job.assigned_server_id ?? undefined,
        })
        if (savedCount === 1) {
          historyId = outputHistoryId
          firstSavedHash = image.compositeHash
        }
        HistoryCommandService.updateImagePaths(outputHistoryId, { compositeHash: image.compositeHash })
        HistoryCommandService.updateStatus(outputHistoryId, 'completed')
        assignGeneratedMediaToGroup(job.requested_group_id, [image.compositeHash])
      },
      comfyService,
      workflow: substitutedWorkflow,
      imageSaveOptions: payload.imageSaveOptions,
      outputSink: audioOrderJob && audioOrders
        ? (outputs, promptId) => audioOrders.storeAudioOrderOutputs(audioOrderJob, outputs, {
          queueJobId: job.id,
          promptId,
          serverId: assignedServer?.id ?? job.assigned_server_id ?? null,
          serverName: assignedServer?.name ?? null,
          workflow: { id: workflow.id, name: workflow.name, updated_date: workflow.updated_date },
        })
        : undefined,
      // Image workflows that also (or only) save a sound: it goes to the audio store, tied to this queue job.
      onAudioOutputs: audioOrderJob
        ? undefined
        : async (outputs, promptId) => (await import('../audio/audioGenerationOutputs')).storeGenerationTabAudioOutputs(outputs, {
          queueJobId: job.id,
          promptId,
          historyId: historyId ?? null,
          accountId: job.requested_by_account_id ?? null,
          serverId: assignedServer?.id ?? job.assigned_server_id ?? null,
          serverName: assignedServer?.name ?? null,
          workflow: { id: workflow.id, name: workflow.name, updated_date: workflow.updated_date },
        }),
      artifactWorkflow: workflow.result_view_mode === 'artifact_explorer' ? workflow : null,
      queueJobId: job.id,
      signal: context.signal,
      onUpstreamComplete: context.onUpstreamComplete,
      shouldCancel: () => isQueueCancelRequested(job.id),
      onCancelRequested: async (promptId) => {
        await context.attemptUpstreamCancellation(job.id, {
          assignedServer,
          providerJobId: promptId,
        })
      },
      // PJ-1: POST 직전에 "제출 의사"를 커밋한다. 프로세스가 여기서 죽어도 orphan 복구 근거가 남는다.
      onUpstreamSubmitting: () => {
        GenerationQueueModel.markProviderSubmitState(job.id, 'in_flight', {
          providerSubmitStartedAt: new Date().toISOString(),
          assignedServerId: assignedServer?.id ?? job.assigned_server_id ?? null,
          incrementSubmitAttempt: true,
          expectedStatuses: ['dispatching'],
        })
      },
      // PJ-2: 응답 파싱과 같은 tick 에서 핸들 + running 전이를 한 번의 UPDATE 로 커밋한다.
      onPromptAccepted: (promptId) => {
        acceptedPromptId = promptId
        linkRefModRecords(refmodRecords, { promptId })
        GenerationQueueModel.markProviderAccepted(job.id, promptId)
        publishQueueJobEvent('queue.job.status', GenerationQueueModel.findListRecordById(job.id), {
          previousStatus: 'dispatching',
        })
      },
      onProgress: (progress) => {
        setGenerationQueueLiveProgress(job.id, progress)
        publishQueueJobProgressEvent({
          id: job.id,
          requested_by_account_id: job.requested_by_account_id,
          provider_job_id: acceptedPromptId,
        }, progress)
      },
      onPromptSubmitted: async (promptId) => {
        await writeQueueComfyDebugSnapshot(job, {
          ...debugSnapshotBase,
          stage: 'submitted',
          captured_at: new Date().toISOString(),
          prompt_id: promptId,
        })

        if (!historyId) {
          return
        }

        HistoryCommandService.update(historyId, {
          generation_status: 'processing',
        })
      },
    })

    if (refmodRecords.length && (context.signal?.aborted || isQueueCancelRequested(job.id))) throw new Error(GENERATION_QUEUE_CANCELLATION_MESSAGE)
    const savedRefmods = completeRefModRecords(refmodRecords, result.history, result.promptId)
    if (savedRefmods.length) updateQueueRequestDebugMeta(job, {
      refmod_record_id: savedRefmods[0].id, refmod_name: savedRefmods[0].name,
      refmod_record_ids: savedRefmods.map((record) => record.id),
      refmod_names: savedRefmods.map((record) => record.name),
      history_id: historyId ?? null, result_prompt_id: result.promptId,
    })

    if (savedRefmods.length && !result.representativeImage && result.savedArtifactCount === 0 && !audioOrderJob) {
      // A RefMod bundle is a durable result even though the export node emits no image.
    } else if (audioOrderJob) {
      const stored = result.sinkResult as { order_id: string; candidate_ids: string[] }
      updateQueueRequestDebugMeta(job, {
        result_prompt_id: result.promptId,
        audio_order_id: stored.order_id,
        audio_order_idx: audioOrderJob.row.idx,
        audio_candidate_ids: stored.candidate_ids,
      })
    } else if (workflow.result_view_mode === 'artifact_explorer') {
      if (result.savedArtifactCount === 0) {
        throw new Error(`Queue job ${job.id} finished ComfyUI artifact execution but no artifact output was saved`)
      }

      if (historyId) {
        HistoryCommandService.updateStatus(historyId, 'completed')
      }

      updateQueueRequestDebugMeta(job, {
        history_id: historyId ?? null,
        result_prompt_id: result.promptId,
        attempted_artifact_count: result.attemptedArtifactCount,
        saved_artifact_count: result.savedArtifactCount,
        artifact_directory: result.savedArtifacts[0]?.directoryRelativePath ?? '',
      })
    } else if (!result.representativeImage && result.savedAudioCandidateIds.length > 0) {
      // Sound-only run: the history row has no picture; its sounds are found through the queue job id.
      if (historyId) {
        HistoryCommandService.updateStatus(historyId, 'completed')
      }

      updateQueueRequestDebugMeta(job, {
        history_id: historyId ?? null,
        result_prompt_id: result.promptId,
        audio_candidate_ids: result.savedAudioCandidateIds,
      })
    } else {
      if (!result.representativeImage) {
        throw new Error(`Queue job ${job.id} finished ComfyUI execution but no representative output was saved`)
      }

      if (historyId) {
        const alreadyWritten = result.representativeImage.compositeHash === firstSavedHash
        if (!alreadyWritten) {
          HistoryCommandService.updateImagePaths(historyId, {
            compositeHash: result.representativeImage.compositeHash,
          })
        }
        await BackgroundProcessorService.processApiGenerationGroupAssignmentForHash(result.representativeImage.compositeHash)
        if (!alreadyWritten) HistoryCommandService.updateStatus(historyId, 'completed')
      }

      // history 는 대표 이미지 하나만 가리키므로 배치의 나머지 출력은 직접 그룹에 넣는다.
      assignGeneratedMediaToGroup(job.requested_group_id, result.savedImageHashes)

      updateQueueRequestDebugMeta(job, {
        history_id: historyId ?? null,
        result_prompt_id: result.promptId,
        result_composite_hash: result.representativeImage.compositeHash,
        result_original_path: result.representativeImage.originalPath,
        result_file_size: result.representativeImage.fileSize,
        result_mime_type: FileDiscoveryService.getMimeType(result.representativeImage.originalPath),
        attempted_image_count: result.attemptedImageCount,
        saved_image_count: result.savedImageCount,
        ...(result.savedAudioCandidateIds.length > 0 ? { audio_candidate_ids: result.savedAudioCandidateIds } : {}),
      })
    }

    await writeQueueComfyDebugSnapshot(job, {
      ...debugSnapshotBase,
      stage: 'completed',
      captured_at: new Date().toISOString(),
      prompt_id: result.promptId,
    })

    context.transitionJob(job.id, 'completed', {
      expectedCurrentStatuses: ['running'],
    })

    if (audioOrderJob) {
      console.log(`✅ Queue job ${job.id} completed audio order ${audioOrderJob.order.id} #${audioOrderJob.row.idx}`)
    } else if (workflow.result_view_mode === 'artifact_explorer') {
      console.log(`✅ Queue job ${job.id} completed via ComfyUI artifacts (${result.savedArtifactCount}/${result.attemptedArtifactCount} artifacts saved)`)
    } else {
      console.log(`✅ Queue job ${job.id} completed via ComfyUI (${result.savedImageCount}/${result.attemptedImageCount} outputs saved)`)
    }
  } catch (error) {
    const cancelState = GenerationQueueModel.readCancelState(job.id)

    // CC-1/CC-2: 제출 단계(in_flight)에서 끝난 실패는 상류에 작업이 남았을 수 있다.
    // 분류가 ambiguous 면 마커 기반 보상 취소가 여기서 돈다(취소로 abort 된 요청도 ambiguous 다).
    if (cancelState?.providerSubmitState === 'in_flight') {
      try {
        await handleComfySubmitFailure(job.id, error, { assignedServer })
      } catch (compensationError) {
        console.warn(`⚠️ Failed compensating ComfyUI cancellation for queue job ${job.id}:`, compensationError)
      }
    }

    // GEN-8: 폴링 포기/타임아웃으로 살아 있는 프롬프트를 버린 경우, 취소 확인 여부를 컬럼에 남긴다.
    // 확인되지 않았으면 상류가 그대로 완주하므로 reconciler 가 이어받게 orphan 후보로 남긴다.
    const abandonedCancelResult = resolveComfyAbandonedCancelResult(error)
    if (abandonedCancelResult !== undefined) {
      const cancelConfirmed = abandonedCancelResult?.deleted === true || abandonedCancelResult?.interrupted === true
      GenerationQueueModel.markProviderSubmitState(job.id, cancelConfirmed ? 'cancel_confirmed' : 'orphan_suspected', {
        providerCancelState: cancelConfirmed ? 'abandoned_cancel_confirmed' : 'abandoned_cancel_unconfirmed',
      })
    }

    const cancellationRequested = isComfyGenerationCancelledError(error) || cancelState?.cancelRequested === true
    if (cancellationRequested) {
      await writeQueueComfyDebugSnapshot(job, {
        ...debugSnapshotBase,
        stage: 'cancelled',
        captured_at: new Date().toISOString(),
        prompt_id: GenerationQueueModel.readCancelState(job.id)?.providerJobId ?? null,
        error_message: 'Queue job cancelled before ComfyUI output handoff completed',
      })

      if (historyId && HistoryQueryRepository.findById(historyId)?.generation_status !== 'completed') {
        HistoryCommandService.recordError(historyId, 'Cancelled by user')
      }

      throw new Error(GENERATION_QUEUE_CANCELLATION_MESSAGE)
    }

    stampQueueFailureStage(error, getGenerationQueueLiveProgress(job.id))
    const failureMessage = resolveFailureMessage(error)
    await writeQueueComfyDebugSnapshot(job, {
      ...debugSnapshotBase,
      stage: 'failed',
      captured_at: new Date().toISOString(),
      error_message: failureMessage,
    })

    if (historyId && HistoryQueryRepository.findById(historyId)?.generation_status !== 'completed') {
      HistoryCommandService.recordError(historyId, failureMessage)
    }
    throw error
  } finally {
    clearGenerationQueueLiveProgress(job.id)
  }
  } catch (error) {
    // The record shows the same text the queue stores as this job's failure_message.
    await failRefModRecords(refmodRecords, error, resolveQueueFailureMessage(error) ?? resolveFailureMessage(error))
    throw error
  }
}

async function executeNovelAiJob(job: GenerationQueueJobRecord, context: QueueJobExecutorContext) {
  const token = getToken()
  if (!token) {
    throw new Error('NovelAI queue execution requires a configured backend token')
  }

  const payload = parseNaiQueuePayload(job)
  const requestInput: NAIMetadataInputParams = {
    ...payload,
    groupId: job.requested_group_id ?? payload.groupId,
  }

  let placeholderHistoryId: number | null = null
  try {
    placeholderHistoryId = await GenerationHistoryService.createNAIHistory({
      model: requestInput.model || 'nai-diffusion-4-5-curated',
      groupId: job.requested_group_id ?? requestInput.groupId,
      queueJobId: job.id,
      requestedByAccountId: job.requested_by_account_id ?? undefined,
      requestedByAccountType: job.requested_by_account_type ?? undefined,
      serverId: job.assigned_server_id ?? undefined,
    })
  } catch (historyError) {
    console.error(`⚠️ Failed to create NovelAI queue history for job ${job.id}:`, historyError)
  }

  try {
    const { metadata, imageBuffers } = await executeNaiGeneration(requestInput, token, {
      signal: context.signal,
      // PJ-1: 전송 직전 지점(GEN-2가 만든 자리). 여기서부터 상류 작업이 생겼을 수 있다.
      onUpstreamSubmitting: async () => {
        GenerationQueueModel.markProviderSubmitState(job.id, 'in_flight', {
          providerSubmitStartedAt: new Date().toISOString(),
          incrementSubmitAttempt: true,
          expectedStatuses: ['dispatching'],
        })

        context.transitionJob(job.id, 'running', {
          expectedCurrentStatuses: ['dispatching'],
        })

        if (placeholderHistoryId) {
          HistoryCommandService.updateStatus(placeholderHistoryId, 'processing')
        }
      },
      onUpstreamAccepted: () => {
        // NovelAI 는 업스트림 핸들 개념이 없어 provider_job_id 는 계속 null 이다(PJ-4).
        GenerationQueueModel.markProviderSubmitState(job.id, 'accepted')
      },
    })

    // 업스트림 호출 내내 running 상태라 취소 요청은 cancel_requested 플래그로만 남는다.
    // 인메모리 abort 는 같은 프로세스에서만 닿으므로, 분리 모드 정확성은 이 DB 확인이 보증한다.
    // 라이브러리에 이미지를 올리기 전에 확인하지 않으면 취소가 사실상 무시된다.
    if (isQueueCancelRequested(job.id)) {
      throw new Error(GENERATION_QUEUE_CANCELLATION_MESSAGE)
    }

    if (imageBuffers.length === 0) {
      throw new Error(`Queue job ${job.id} returned no NovelAI images`)
    }

    const historyIds: number[] = []
    const processPromises: Promise<void>[] = []
    // Enhance asked NovelAI for a bigger image; the "resize before saving" cap would shrink it right back.
    const imageSaveOptions = metadata.enhance !== undefined && payload.imageSaveOptions
      ? { ...payload.imageSaveOptions, resizeEnabled: false }
      : payload.imageSaveOptions

    for (let index = 0; index < imageBuffers.length; index += 1) {
      let historyId: number
      if (index === 0 && placeholderHistoryId) {
        historyId = placeholderHistoryId
        HistoryCommandService.update(historyId, {
          nai_model: metadata.model || 'unknown',
          assigned_group_id: job.requested_group_id ?? metadata.groupId,
          requested_by_account_id: job.requested_by_account_id ?? undefined,
          requested_by_account_type: job.requested_by_account_type ?? undefined,
          server_id: job.assigned_server_id ?? undefined,
        })
      } else {
        historyId = await GenerationHistoryService.createNAIHistory({
          model: metadata.model || 'unknown',
          groupId: job.requested_group_id ?? metadata.groupId,
          queueJobId: job.id,
          requestedByAccountId: job.requested_by_account_id ?? undefined,
          requestedByAccountType: job.requested_by_account_type ?? undefined,
          serverId: job.assigned_server_id ?? undefined,
        })
      }

      historyIds.push(historyId)
      processPromises.push(
        GenerationHistoryService.processAndUploadImage(historyId, imageBuffers[index], 'novelai', imageSaveOptions),
      )
    }

    await Promise.all(processPromises)

    context.transitionJob(job.id, 'completed', {
      expectedCurrentStatuses: ['running'],
    })

    console.log(`✅ Queue job ${job.id} completed via NovelAI (${historyIds.length} histories)`)
  } catch (error) {
    const cancelState = GenerationQueueModel.readCancelState(job.id)

    // CC-3: NovelAI 는 업스트림 취소 API 가 없어 보상이 불가능하다.
    // 접수 여부가 모호하면 Anlas 소모 가능성을 남기고 자동 재시도를 차단한다.
    if (cancelState?.providerSubmitState === 'in_flight' && classifySubmitFailure(error) === 'ambiguous') {
      markNaiSubmitAmbiguous(job.id)
      stampQueueFailureCode(error, NAI_SUBMIT_AMBIGUOUS_FAILURE_CODE, NAI_SUBMIT_AMBIGUOUS_MESSAGE)
    }

    if (placeholderHistoryId) {
      const failureMessage = cancelState?.status === 'cancelled' || cancelState?.cancelRequested === true
        ? 'Cancelled by user'
        : resolveFailureMessage(error)
      const placeholderHistory = HistoryQueryRepository.findById(placeholderHistoryId)
      if (placeholderHistory && placeholderHistory.generation_status !== 'completed') {
        HistoryCommandService.recordError(placeholderHistoryId, failureMessage)
      }
    }

    throw error
  }
}

/** Keeps outputs the library did not take in the RecycleBin; false when one could not be kept, so the job folder must stay. */
async function preserveUnsavedCodexOutputs(job: GenerationQueueJobRecord, outputPaths: ReadonlySet<string>) {
  const binNames: string[] = []
  let allKept = true
  for (const outputPath of outputPaths) {
    try {
      binNames.push(path.basename(await copyToRecycleBin(outputPath, 'generation')))
    } catch (error) {
      allKept = false
      console.error(`⚠️ Could not keep unsaved Codex output ${outputPath} of queue job ${job.id}:`, error)
    }
  }
  if (binNames.length) {
    console.warn(`♻️ Queue job ${job.id} kept ${binNames.length} unsaved Codex output(s) in the RecycleBin: ${binNames.join(', ')}`)
    updateQueueRequestDebugMeta(job, { codex_preserved_bin_names: binNames })
  }
  return allKept
}

async function executeCodexJob(job: GenerationQueueJobRecord, context: QueueJobExecutorContext) {
  const payload = parseCodexQueuePayload(job)

  let placeholderHistoryId: number | null = null
  try {
    placeholderHistoryId = await GenerationHistoryService.createPromptHistory('codex', {
      model: payload.model || 'codex',
      prompt: payload.prompt,
      negativePrompt: payload.negative_prompt,
      groupId: job.requested_group_id ?? undefined,
      queueJobId: job.id,
      requestedByAccountId: job.requested_by_account_id ?? undefined,
      requestedByAccountType: job.requested_by_account_type ?? undefined,
    })
  } catch (historyError) {
    console.error(`⚠️ Failed to create Codex queue history for job ${job.id}:`, historyError)
  }

  // The job folder holds the outputs only until they are saved; it is removed on every exit once all saves settle.
  let codexJobDirectory: string | null = null
  const processPromises: Promise<void>[] = []
  // Outputs not yet confirmed saved; whatever is left at the end is kept in the RecycleBin before the folder goes.
  const unsavedOutputPaths = new Set<string>()
  try {
    context.transitionJob(job.id, 'running', {
      expectedCurrentStatuses: ['dispatching'],
    })

    if (placeholderHistoryId) {
      HistoryCommandService.updateStatus(placeholderHistoryId, 'processing')
    }

    GenerationQueueModel.markProviderSubmitState(job.id, 'in_flight', {
      providerSubmitStartedAt: new Date().toISOString(),
      incrementSubmitAttempt: true,
    })

    const result = await executeCodexGeneration(payload, {
      signal: context.signal,
      onProcessSpawned: (pid) => {
        // PJ-4: Codex 핸들은 로컬 프로세스다. 재시작 후에는 pid 재사용 위험 때문에 kill 하지 않는다.
        GenerationQueueModel.markProviderSubmitState(job.id, 'accepted', {
          providerJobId: `pid:${pid}@${new Date().toISOString()}`,
        })
      },
    })
    codexJobDirectory = result.jobDirectory

    // Codex도 comfyui가 아니라 업스트림 취소 경로가 없다. 산출물을 라이브러리에 올리기 전에
    // cancel_requested를 확인해야 취소가 무시되지 않는다(인메모리 abort 는 같은 프로세스 전용).
    if (isQueueCancelRequested(job.id)) {
      throw new Error(GENERATION_QUEUE_CANCELLATION_MESSAGE)
    }

    if (result.outputFiles.length === 0) {
      throw new Error(`Queue job ${job.id} finished Codex execution but no outputs were discovered`)
    }
    for (const output of result.outputFiles) unsavedOutputPaths.add(output.absolutePath)

    const historyIds: number[] = []

    for (let index = 0; index < result.outputFiles.length; index += 1) {
      const output = result.outputFiles[index]
      const metadata = buildCodexMetadataPatch(
        { ...payload, attachment_descriptors: result.attachmentDescriptors },
        index, result.outputFiles.length, null, { width: output.width!, height: output.height! },
      )
      let historyId: number

      if (index === 0 && placeholderHistoryId) {
        historyId = placeholderHistoryId
        HistoryCommandService.update(historyId, {
          metadata: JSON.stringify({ ...metadata, codex_last_message: result.lastMessage, codex_output_file: output.absolutePath }),
        })
      } else {
        historyId = await GenerationHistoryService.createPromptHistory('codex', {
          model: payload.model || 'codex',
          prompt: payload.prompt,
          negativePrompt: payload.negative_prompt,
          groupId: job.requested_group_id ?? undefined,
          queueJobId: job.id,
          requestedByAccountId: job.requested_by_account_id ?? undefined,
          requestedByAccountType: job.requested_by_account_type ?? undefined,
          metadata: { ...metadata, codex_last_message: result.lastMessage, codex_output_file: output.absolutePath },
        })
      }

      historyIds.push(historyId)
      const processing = GenerationHistoryService.processAndUploadGeneratedFile(historyId, output.absolutePath, 'codex', {
          ...payload.imageSaveOptions,
          ...(payload.preserve === 'strict' ? { format: 'png' as const, resizeEnabled: false, verifySavedFile: result.verifySavedFile } : {}),
          sourcePathForMetadata: output.absolutePath,
          sourceMimeType: output.mimeType,
          originalFileName: output.absolutePath.split(/[/\\]/).pop(),
          metadataPatch: metadata,
        }).then(() => { unsavedOutputPaths.delete(output.absolutePath) })
      // A strict verifier retains the source/mask buffers. Never decode four saved outputs concurrently.
      if (payload.preserve === 'strict') await processing
      else processPromises.push(processing)
    }

    await Promise.all(processPromises)

    const representativeHistory = historyIds
      .map((historyId) => HistoryQueryRepository.findById(historyId))
      .find((history) => Boolean(history?.composite_hash))
      ?? (historyIds.length > 0 ? HistoryQueryRepository.findById(historyIds[0]) : null)
    const representativeCompositeHash = representativeHistory?.composite_hash ?? null
    const representativeOriginalPath = representativeCompositeHash
      ? ImageUploadService.getActiveFilePath(representativeCompositeHash)
      : null

    updateQueueRequestDebugMeta(job, {
      history_ids: historyIds,
      codex_job_directory: result.jobDirectory,
      codex_stdout_path: result.stdoutPath,
      codex_stderr_path: result.stderrPath,
      codex_last_message: result.lastMessage,
      attempted_image_count: payload.count ?? result.outputFiles.length,
      saved_image_count: result.outputFiles.length,
      result_mime_types: result.outputFiles.map((output) => output.mimeType),
      result_composite_hash: representativeCompositeHash,
      result_original_path: representativeOriginalPath,
      result_mime_type: representativeOriginalPath ? FileDiscoveryService.getMimeType(representativeOriginalPath) : null,
    })

    context.transitionJob(job.id, 'completed', {
      expectedCurrentStatuses: ['running'],
    })

    console.log(`✅ Queue job ${job.id} completed via Codex (${historyIds.length} histories)`)
  } catch (error) {
    // CC-4: 로컬 프로세스뿐이라 프로바이더 측 잔재가 없다. 트리 kill + 디렉터리 정리로 완결된다.
    GenerationQueueModel.markProviderSubmitState(job.id, 'none', { providerCancelState: 'codex_local_only' })

    if (placeholderHistoryId) {
      const cancelState = GenerationQueueModel.readCancelState(job.id)
      const failureMessage = cancelState?.status === 'cancelled' || cancelState?.cancelRequested === true
        ? 'Cancelled by user'
        : resolveFailureMessage(error)
      const placeholderHistory = HistoryQueryRepository.findById(placeholderHistoryId)
      if (placeholderHistory && placeholderHistory.generation_status !== 'completed') {
        HistoryCommandService.recordError(placeholderHistoryId, failureMessage)
      }
    }

    throw error
  } finally {
    if (codexJobDirectory) {
      await Promise.allSettled(processPromises)
      // A failed library save must not take the only copy of a paid output down with the job folder.
      if (await preserveUnsavedCodexOutputs(job, unsavedOutputPaths)) await removeCodexJobDirectory(codexJobDirectory)
    }
  }
}

async function executeImageApiJob(job: GenerationQueueJobRecord, context: QueueJobExecutorContext) {
  const payload = parseImageApiQueuePayload(job)
  const model = resolveImageApiModel(payload)

  let historyId: number | null = null
  try {
    historyId = await GenerationHistoryService.createPromptHistory('image_api', {
      model,
      prompt: payload.prompt,
      groupId: job.requested_group_id ?? undefined,
      queueJobId: job.id,
      requestedByAccountId: job.requested_by_account_id ?? undefined,
      requestedByAccountType: job.requested_by_account_type ?? undefined,
      metadata: { image_api_provider: payload.provider },
    })
  } catch (historyError) {
    console.error(`⚠️ Failed to create image API queue history for job ${job.id}:`, historyError)
  }

  try {
    context.transitionJob(job.id, 'running', { expectedCurrentStatuses: ['dispatching'] })
    if (historyId) HistoryCommandService.updateStatus(historyId, 'processing')

    GenerationQueueModel.markProviderSubmitState(job.id, 'in_flight', {
      providerSubmitStartedAt: new Date().toISOString(),
      incrementSubmitAttempt: true,
    })
    const result = await generateImageApiImage(payload, context.signal)
    GenerationQueueModel.markProviderSubmitState(job.id, 'accepted')

    // No upstream cancel exists; a cancel requested meanwhile still keeps the image out of the library.
    if (isQueueCancelRequested(job.id)) {
      throw new Error(GENERATION_QUEUE_CANCELLATION_MESSAGE)
    }

    const outputs = result.images.length > 0 ? result.images : [{ buffer: result.buffer, mimeType: result.mimeType }]
    const references = describeImageApiReferences(payload)
    const baseSaveOptions = payload.imageSaveOptions ?? {}
    const effectiveSaveOptions = payload.task === 'layer_decomposition'
      ? { ...baseSaveOptions, format: 'png' as const, resizeEnabled: false }
      : payload.task === 'upscale'
        ? { ...baseSaveOptions, resizeEnabled: false }
        : payload.background === 'transparent' && baseSaveOptions.format === 'jpeg'
          ? { ...baseSaveOptions, format: 'png' as const }
          : baseSaveOptions
    const savedSvg = result.svg ? await saveImageApiSvg(result.svg.buffer, baseSaveOptions.fileName) : null

    const historyIds: number[] = []
    for (let index = 0; index < outputs.length; index += 1) {
      const output = outputs[index]
      const size = await sharp(output.buffer).metadata().catch(() => null)
      const metadataPatch = buildImageApiMetadataPatch(
        payload,
        result,
        { width: size?.width, height: size?.height },
        { index, total: outputs.length },
      )
      let outputHistoryId: number
      if (index === 0 && historyId) {
        outputHistoryId = historyId
      } else {
        outputHistoryId = await GenerationHistoryService.createPromptHistory('image_api', {
          model,
          prompt: payload.prompt,
          groupId: job.requested_group_id ?? undefined,
          queueJobId: job.id,
          requestedByAccountId: job.requested_by_account_id ?? undefined,
          requestedByAccountType: job.requested_by_account_type ?? undefined,
          metadata: { image_api_provider: payload.provider },
        })
        if (index === 0) historyId = outputHistoryId
      }
      historyIds.push(outputHistoryId)
      HistoryCommandService.update(outputHistoryId, {
        metadata: JSON.stringify({
          ...metadataPatch,
          image_api_usage: result.usage,
          ...(result.grounding ? { image_api_grounding: result.grounding } : {}),
          ...(references.length > 0 ? { image_api_references: references } : {}),
          ...(index === 0 && savedSvg ? { image_api_svg: savedSvg } : {}),
        }),
      })
      const perOutputFileName = effectiveSaveOptions.fileName && outputs.length > 1
        ? `${effectiveSaveOptions.fileName}_layer_${index}`
        : effectiveSaveOptions.fileName
      await GenerationHistoryService.processAndUploadImage(outputHistoryId, output.buffer, 'image_api', {
        ...effectiveSaveOptions,
        ...(perOutputFileName ? { fileName: perOutputFileName } : {}),
        sourceMimeType: output.mimeType,
        metadataPatch,
      })
    }

    const primaryHistory = historyIds.length > 0 ? HistoryQueryRepository.findById(historyIds[0]) : null
    // The library may have re-encoded the provider's bytes (WebP by default): report the file it kept.
    const originalPath = primaryHistory?.composite_hash ? ImageUploadService.getActiveFilePath(primaryHistory.composite_hash) : null
    updateQueueRequestDebugMeta(job, {
      history_ids: historyIds,
      saved_image_count: historyIds.length,
      image_api_provider: payload.provider,
      image_api_model: model,
      ...(payload.task ? { image_api_task: payload.task } : {}),
      image_api_usage: result.usage,
      ...(savedSvg ? { image_api_svg: savedSvg } : {}),
      result_composite_hash: primaryHistory?.composite_hash ?? null,
      result_original_path: originalPath,
      result_mime_type: originalPath ? FileDiscoveryService.getMimeType(originalPath) : null,
    })

    context.transitionJob(job.id, 'completed', { expectedCurrentStatuses: ['running'] })
    console.log(`✅ Queue job ${job.id} completed via image API (${payload.provider} ${model}, ${historyIds.length} output${historyIds.length > 1 ? 's' : ''}${savedSvg ? ' + svg' : ''})`)
  } catch (error) {
    const cancelState = GenerationQueueModel.readCancelState(job.id)
    // Only a 4xx refusal or pre-send network error proves nothing was billed; 5xx, malformed 2xx, or cut connections may have been billed.
    if (cancelState?.providerSubmitState === 'in_flight') {
      const definiteProviderRefusal = error instanceof ImageApiProviderError && error.status >= 400 && error.status < 500
      const isAmbiguous = error instanceof ImageApiProviderError
        ? !definiteProviderRefusal
        : classifySubmitFailure(error) === 'ambiguous'
      if (isAmbiguous) {
        GenerationQueueModel.markProviderSubmitState(job.id, 'orphan_unresolved', { providerCancelState: 'image_api_unsupported' })
        const ambiguousMessage = error instanceof ImageApiProviderError
          ? `${IMAGE_API_SUBMIT_AMBIGUOUS_MESSAGE} (${error.message})`
          : IMAGE_API_SUBMIT_AMBIGUOUS_MESSAGE
        stampQueueFailureCode(error, IMAGE_API_SUBMIT_AMBIGUOUS_FAILURE_CODE, ambiguousMessage)
      } else {
        GenerationQueueModel.markProviderSubmitState(job.id, 'none', { providerCancelState: 'rejected' })
      }
    }

    if (historyId) {
      const failureMessage = cancelState?.status === 'cancelled' || cancelState?.cancelRequested === true
        ? 'Cancelled by user'
        : resolveQueueFailureMessage(error) ?? resolveFailureMessage(error)
      const history = HistoryQueryRepository.findById(historyId)
      if (history && history.generation_status !== 'completed') {
        HistoryCommandService.recordError(historyId, failureMessage)
      }
    }

    throw error
  }
}

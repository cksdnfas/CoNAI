import fs from 'fs'
import path from 'path'
import { APIImageProcessor } from './APIImageProcessor'
import { COMFYUI_EXECUTION_CANCELLED_MESSAGE, ComfyUIService } from './comfyuiService'
import { moveFileIntoWorkflowArtifacts, writeWorkflowArtifactDirectoryThumbnail } from './workflowArtifactService'
import type { GeneratedImageSaveOptions } from '../utils/fileSaver'
import type { WorkflowRecord, ComfyUIHistoryResponse } from '../types/workflow'
import { hasMiniMaxH3RefModExportNode } from '@conai/shared'
import type { GenerationQueueLiveProgress } from '../types/generationQueue'
import type { CollectedComfyOutput } from './comfyui/outputCollector'

/** Downloaded outputs handed to an output sink; it owns the temp files while it runs. */
export type ComfyCollectedOutputFile = CollectedComfyOutput & { tempPath: string }

export interface ComfyGenerationRepresentativeImage {
  originalPath: string
  fileSize: number
  compositeHash: string
}

export interface ExecuteComfyGenerationInput {
  comfyService: ComfyUIService
  workflow: Record<string, any>
  imageSaveOptions?: GeneratedImageSaveOptions
  /** Publish each durable preview without waiting for the rest of the outputs. */
  onImageSaved?: (image: ComfyGenerationRepresentativeImage, savedCount: number) => void | Promise<void>
  artifactWorkflow?: WorkflowRecord | null
  /** 디버그 스냅샷/히스토리 갱신 전용. 상태 전이 책임은 onPromptAccepted 가 가진다. */
  onPromptSubmitted?: (promptId: string) => void | Promise<void>
  /** PJ-1: POST 직전에 "제출 의사"를 durable 하게 커밋한다. */
  onUpstreamSubmitting?: () => void | Promise<void>
  /** PJ-2: 응답 파싱과 같은 tick 에서 핸들을 지속시킨다(동기 콜백이어야 한다). */
  onPromptAccepted?: (promptId: string) => void
  /** Trusted node/step progress received from the direct ComfyUI WebSocket. */
  onProgress?: (progress: GenerationQueueLiveProgress) => void
  shouldCancel?: () => boolean | Promise<boolean>
  onCancelRequested?: (promptId: string) => void | Promise<void>
  /** PJ-3: `/queue` 역매칭용 CoNAI 잡 마커 */
  queueJobId?: number | null
  signal?: AbortSignal
  /** Called once the prompt's history shows it finished upstream, before outputs are downloaded (not for Modal). */
  onUpstreamComplete?: () => void
  /**
   * Audio orders: collect the prompt's audio outputs and hand them here instead of the image library or the workflow
   * artifacts. Temp files the sink leaves behind are removed afterwards.
   */
  outputSink?: (outputs: ComfyCollectedOutputFile[], promptId: string) => Promise<unknown>
  /**
   * Library runs: sounds the graph saved besides (or instead of) images, handed over after the images are saved.
   * Returns the audio candidate ids it registered. Without it the sounds are dropped. Temp files it leaves are removed.
   */
  onAudioOutputs?: (outputs: ComfyCollectedOutputFile[], promptId: string) => Promise<string[]>
}

export interface ComfyGenerationSavedArtifact {
  absolutePath: string
  relativePath: string
  directoryRelativePath: string
  size: number
}

export interface ExecuteComfyGenerationResult {
  promptId: string
  history?: ComfyUIHistoryResponse
  attemptedImageCount: number
  savedImageCount: number
  attemptedArtifactCount: number
  savedArtifactCount: number
  savedArtifacts: ComfyGenerationSavedArtifact[]
  representativeImage: ComfyGenerationRepresentativeImage | null
  /** 저장된 모든 이미지 출력의 composite hash (대표 이미지 포함, 저장 순서) */
  savedImageHashes: string[]
  /** Audio candidates registered from the run's sounds (library runs with `onAudioOutputs`). */
  savedAudioCandidateIds: string[]
  /** What the output sink returned (audio orders only). */
  sinkResult?: unknown
}

export function isComfyGenerationCancelledError(error: unknown) {
  return error instanceof Error && error.message === COMFYUI_EXECUTION_CANCELLED_MESSAGE
}

function parseComfyNodeOrder(nodeId: string) {
  const match = nodeId.match(/^\d+/)
  return match ? Number(match[0]) : -1
}

function isImageOutput(output: { kind?: string }) {
  return output.kind === 'image' || output.kind === 'animated'
}

function isComfyImageSaveNode(workflow: Record<string, any>, nodeId: string) {
  const node = workflow[nodeId]
  return Boolean(node && typeof node === 'object' && node.class_type === 'SaveImage')
}

type SavedArtifactOutput = {
  artifact: ComfyGenerationSavedArtifact
  isImageOutput: boolean
  fromImageSaveNode: boolean
  nodeOrder: number
  index: number
}

function sortByComfyNodeOrder(left: SavedArtifactOutput, right: SavedArtifactOutput) {
  return (right.nodeOrder - left.nodeOrder) || (left.index - right.index)
}

function pickArtifactThumbnailTarget(outputs: SavedArtifactOutput[]) {
  const imageOutputs = outputs.filter((output) => output.isImageOutput)
  return imageOutputs.filter((output) => output.fromImageSaveNode).sort(sortByComfyNodeOrder)[0]
    ?? imageOutputs.sort(sortByComfyNodeOrder)[0]
}

/** Backfill renamed CoNAI artifact-node inputs so older saved workflows keep running. */
function normalizeCoNaiArtifactFileOutputNodes(workflow: Record<string, any>) {
  for (const node of Object.values(workflow)) {
    if (!node || typeof node !== 'object' || node.class_type !== 'CoNAIArtifactFileOutput') {
      continue
    }

    const inputs = node.inputs
    if (!inputs || typeof inputs !== 'object' || inputs.copy_parent_folder !== undefined) {
      continue
    }

    inputs.copy_parent_folder = inputs.move_parent_folder ?? false
  }

  return workflow
}

/**
 * Submit one ComfyUI workflow, wait for completion, then save downloaded outputs
 * into the main generated-media pipeline.
 */
export async function executeComfyGeneration(
  input: ExecuteComfyGenerationInput,
): Promise<ExecuteComfyGenerationResult> {
  const {
    comfyService,
    workflow,
    imageSaveOptions,
    artifactWorkflow,
    onPromptSubmitted,
    onUpstreamSubmitting,
    onPromptAccepted,
    onProgress,
    shouldCancel,
    onCancelRequested,
    queueJobId,
    signal,
    outputSink,
    onAudioOutputs,
    onUpstreamComplete,
  } = input
  const normalizedWorkflow = normalizeCoNaiArtifactFileOutputNodes(workflow)
  const refmodExport = hasMiniMaxH3RefModExportNode(normalizedWorkflow)
  let refmodHistory: ComfyUIHistoryResponse | undefined
  if (outputSink && comfyService.isModalBackend()) {
    throw new Error('Audio orders cannot run on a Modal ComfyUI backend')
  }

  const isArtifactWorkflow = artifactWorkflow?.result_view_mode === 'artifact_explorer'
  const progressMonitor = !comfyService.isModalBackend() && queueJobId != null && onProgress
    ? comfyService.createProgressMonitor(queueJobId, normalizedWorkflow, onProgress)
    : null
  const pendingTempPaths = new Set<string>()
  const cancelled = async () => {
    if (signal?.aborted) return true
    const requested = await shouldCancel?.()
    return Boolean(requested || signal?.aborted)
  }
  const cleanupTempPaths = async (cause?: unknown) => {
    const failures: Array<{ tempPath: string; error: unknown }> = []
    for (const tempPath of pendingTempPaths) {
      try {
        await fs.promises.rm(tempPath, { force: true })
        pendingTempPaths.delete(tempPath)
      } catch (error) {
        failures.push({ tempPath, error })
        console.warn(`⚠️ Failed to remove temp ComfyUI output ${tempPath}:`, error)
      }
    }
    if (failures.length && cause && typeof cause === 'object') {
      const previous = (cause as { cleanupFailures?: unknown[] }).cleanupFailures ?? []
      Object.assign(cause, { cleanupFailures: [...previous, ...failures] })
    }
  }
  let promptId: string
  let collectedOutputs: Awaited<ReturnType<ComfyUIService['collectGeneratedOutputs']>>
  let collectionFailure: unknown
  try {
    // Open /ws first so a fast workflow cannot finish before its first progress frame is observed.
    await progressMonitor?.start(signal)

    // PJ-1: 제출 의사를 먼저 커밋해야 프로세스가 죽어도 orphan 복구 근거가 남는다.
    await onUpstreamSubmitting?.()

    if (comfyService.isModalBackend()) {
      // modal 핸들은 클라이언트가 만들기 때문에 POST 전에 곧바로 지속시킬 수 있다(PJ-4).
      promptId = comfyService.createProviderJobId()
      onPromptAccepted?.(promptId)
    } else {
      promptId = await comfyService.submitPrompt(normalizedWorkflow, {
        signal,
        queueJobId,
        onAccepted: onPromptAccepted,
      })
      progressMonitor?.setPromptId(promptId)
    }

    await onPromptSubmitted?.(promptId)

    if (await cancelled()) {
      await onCancelRequested?.(promptId)
      throw new Error(COMFYUI_EXECUTION_CANCELLED_MESSAGE)
    }

    collectedOutputs = comfyService.isModalBackend()
      ? await comfyService.runModalWorkflowAndCollectOutputs(normalizedWorkflow, promptId, {
        shouldCancel,
        onCancelRequested,
        signal,
        onlyFinalOutput: !isArtifactWorkflow,
      })
      : await comfyService.collectGeneratedOutputs(promptId, {
        shouldCancel,
        onCancelRequested,
        signal,
        onlyFinalOutput: !isArtifactWorkflow,
        audioOutputs: Boolean(outputSink),
        refmodExport,
        completion: progressMonitor?.completion,
        onHistory: (history) => {
          if (refmodExport) refmodHistory = history
          onUpstreamComplete?.()
        },
      })
    for (const output of collectedOutputs) pendingTempPaths.add(output.tempPath)
  } catch (error) {
    collectionFailure = error
    throw error
  } finally {
    try {
      progressMonitor?.close()
    } catch (error) {
      console.warn('⚠️ Failed to close ComfyUI progress monitor:', error)
      if (collectionFailure && typeof collectionFailure === 'object') Object.assign(collectionFailure, { closeError: error })
    }
  }

  if (outputSink) {
    let handlingFailure: unknown
    try {
      if (await cancelled()) {
        throw new Error(COMFYUI_EXECUTION_CANCELLED_MESSAGE)
      }
      const sinkResult = await outputSink(collectedOutputs, promptId)
      return {
        promptId,
        history: refmodHistory,
        attemptedImageCount: 0,
        savedImageCount: 0,
        attemptedArtifactCount: 0,
        savedArtifactCount: 0,
        savedArtifacts: [],
        representativeImage: null,
        savedImageHashes: [],
        savedAudioCandidateIds: [],
        sinkResult,
      }
    } catch (error) {
      handlingFailure = error
      throw error
    } finally {
      await cleanupTempPaths(handlingFailure)
    }
  }

  let savedImageCount = 0
  const savedArtifacts: ComfyGenerationSavedArtifact[] = []
  const artifactRunStartedAt = new Date()
  let representativeImage: ComfyGenerationRepresentativeImage | null = null
  const savedImageHashes: string[] = []
  const savedArtifactOutputs: SavedArtifactOutput[] = []
  // Library runs hand sounds to the audio store instead of the image pipeline; artifact runs keep every file.
  const audioOutputs: ComfyCollectedOutputFile[] = []
  let savedAudioCandidateIds: string[] = []

  let handlingFailure: unknown
  try {
    if (await cancelled()) {
      throw new Error(COMFYUI_EXECUTION_CANCELLED_MESSAGE)
    }
    for (const [index, output] of collectedOutputs.entries()) {
      if (await cancelled()) {
        throw new Error(COMFYUI_EXECUTION_CANCELLED_MESSAGE)
      }
      if (!isArtifactWorkflow && output.kind === 'audio') {
        audioOutputs.push(output)
        continue
      }
      try {
        if (isArtifactWorkflow) {
          const savedArtifact = await moveFileIntoWorkflowArtifacts({
            workflow: artifactWorkflow,
            sourcePath: output.tempPath,
            originalFileName: path.basename(output.filename || output.tempPath),
            originalRelativePath: output.subfolder ? path.join(output.subfolder, output.filename || path.basename(output.tempPath)) : output.filename,
            promptId,
            runStartedAt: artifactRunStartedAt,
          })
          pendingTempPaths.delete(output.tempPath)
          savedArtifacts.push(savedArtifact)
          savedArtifactOutputs.push({
            artifact: savedArtifact,
            isImageOutput: isImageOutput(output),
            fromImageSaveNode: isComfyImageSaveNode(normalizedWorkflow, output.nodeId),
            nodeOrder: parseComfyNodeOrder(output.nodeId),
            index,
          })
          console.log(`✅ ComfyUI artifact saved: ${savedArtifact.relativePath}`)
        } else {
          const processedPaths = await APIImageProcessor.processGeneratedFile(output.tempPath, 'comfyui', {
            ...imageSaveOptions,
            sourcePathForMetadata: output.tempPath,
            sourceMimeType: output.format,
            originalFileName: path.basename(output.filename || output.tempPath),
          })

          savedImageCount += 1
          savedImageHashes.push(processedPaths.compositeHash)
          if (!representativeImage) {
            representativeImage = {
              originalPath: processedPaths.originalPath,
              fileSize: processedPaths.fileSize,
              compositeHash: processedPaths.compositeHash,
            }
          }

          await input.onImageSaved?.(processedPaths, savedImageCount)

          console.log(`✅ ComfyUI output saved: ${processedPaths.originalPath}`)
        }
      } catch (error) {
        console.error(`❌ Failed to save ComfyUI output ${output.tempPath}:`, error)
      } finally {
        if (!isArtifactWorkflow) {
          try {
            await fs.promises.rm(output.tempPath, { force: true })
            pendingTempPaths.delete(output.tempPath)
          } catch (error) {
            console.warn(`⚠️ Failed to remove temp ComfyUI output ${output.tempPath}:`, error)
          }
        }
      }
    }

    if (audioOutputs.length > 0 && onAudioOutputs) {
      if (await cancelled()) {
        throw new Error(COMFYUI_EXECUTION_CANCELLED_MESSAGE)
      }
      try {
        savedAudioCandidateIds = await onAudioOutputs(audioOutputs, promptId)
      } catch (error) {
        console.error(`❌ Failed to store ${audioOutputs.length} ComfyUI audio output(s):`, error)
      }
    }
  } catch (error) {
    handlingFailure = error
    throw error
  } finally {
    await cleanupTempPaths(handlingFailure)
  }

  if (isArtifactWorkflow && savedArtifactOutputs.length > 0) {
    const thumbnailTarget = pickArtifactThumbnailTarget(savedArtifactOutputs)

    if (thumbnailTarget) {
      try {
        const thumbnail = await writeWorkflowArtifactDirectoryThumbnail({
          workflow: artifactWorkflow,
          directoryRelativePath: thumbnailTarget.artifact.directoryRelativePath,
          sourcePath: thumbnailTarget.artifact.absolutePath,
        })
        console.log(`✅ ComfyUI artifact thumbnail saved: ${thumbnail.relativePath}`)
      } catch (thumbnailError) {
        console.warn('⚠️ Failed to create ComfyUI artifact directory thumbnail:', thumbnailError)
      }
    }
  }

  return {
    promptId,
    history: refmodHistory,
    attemptedImageCount: isArtifactWorkflow ? 0 : collectedOutputs.length - audioOutputs.length,
    savedImageCount,
    attemptedArtifactCount: isArtifactWorkflow ? collectedOutputs.length : 0,
    savedArtifactCount: savedArtifacts.length,
    savedArtifacts,
    representativeImage,
    savedImageHashes,
    savedAudioCandidateIds,
  }
}

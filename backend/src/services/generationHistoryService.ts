import { HistoryQueryRepository } from '../repositories/history/HistoryQueryRepository';
import type {
  GenerationHistoryDetailRecord,
  GenerationHistoryFilterOptions,
  GenerationHistoryListRecord,
  GenerationHistoryRecord,
  ServiceType,
} from '../types/generationHistory';
import type { AuthAccountType } from '../types/authAccount';
import { APIImageProcessor } from './APIImageProcessor';
import { BackgroundProcessorService } from './backgroundProcessorService';
import { HistoryCommandService } from './historyCommandService';
import { audioResultsByQueueJob } from './audio/audioJobCandidates';
import type { GeneratedImageSaveOptions } from '../utils/fileSaver';
import { refModRecordsByHistory } from './comfyui/refmodRecords';

const SLOW_GENERATION_POSTPROCESS_MS = 3000;

/** ComfyUI runs may also (or only) have made sounds (audio store, keyed by the queue job): list them to play. */
export function attachHistoryAudioResults(records: GenerationHistoryListRecord[]): GenerationHistoryListRecord[] {
  const refmods = refModRecordsByHistory(records.filter((record) => record.service_type === 'comfyui' && record.id != null).map((record) => record.id!));
  records = records.map((record) => {
    const results = refmods.get(record.id!);
    if (!results) return record;
    const saved = results.find((result) => result.status === 'saved');
    return { ...record, refmod_results: results, refmod_record_id: saved?.id ?? null, refmod_name: saved?.name ?? null };
  });
  const jobIds = records
    .filter((record) => record.service_type === 'comfyui' && typeof record.queue_job_id === 'number')
    .map((record) => record.queue_job_id as number);
  if (jobIds.length === 0) return records;
  const byJob = audioResultsByQueueJob(jobIds);
  if (byJob.size === 0) return records;
  return records.map((record) => {
    const audio = record.queue_job_id != null ? byJob.get(record.queue_job_id) : undefined;
    return audio?.length ? { ...record, audio_results: audio } : record;
  });
}

function logSlowGenerationPostprocessStep(params: {
  stage: string;
  historyId: number;
  serviceType: ServiceType;
  startedAt: number;
  extra?: string;
}): void {
  const elapsedMs = Date.now() - params.startedAt;
  if (elapsedMs < SLOW_GENERATION_POSTPROCESS_MS) {
    return;
  }

  console.warn(
    `⚠️ Slow generation postprocess: ${params.stage} took ${elapsedMs}ms for ${params.serviceType} history ${params.historyId}${params.extra ? ` (${params.extra})` : ''}`,
  );
}

/**
 * GenerationHistoryService
 * Manages dual storage:
 * 1. user.db/api_generation_history - lightweight generation result index
 * 2. images.db - source of truth for searchable image metadata and file-backed rendering
 * Uses media_metadata table for unified metadata storage
 */
export class GenerationHistoryService {
  /**
   * Create one lightweight ComfyUI history row.
   */
  static async createComfyUIHistory(data: {
    workflowId: number;
    workflowName: string;
    promptId?: string;
    groupId?: number;
    queueJobId?: number;
    requestedByAccountId?: number;
    requestedByAccountType?: AuthAccountType;
    serverId?: number;
  }): Promise<number> {
    const historyRecord: Omit<GenerationHistoryRecord, 'id'> = {
      service_type: 'comfyui',
      generation_status: 'pending',
      comfyui_prompt_id: data.promptId?.trim() ? data.promptId : undefined,
      workflow_id: data.workflowId,
      workflow_name: data.workflowName,
      assigned_group_id: data.groupId,
      queue_job_id: data.queueJobId,
      requested_by_account_id: data.requestedByAccountId,
      requested_by_account_type: data.requestedByAccountType,
      server_id: data.serverId,
    };

    // Model calls are now synchronous
    return HistoryCommandService.create(historyRecord);
  }

  /**
   * Create one lightweight NovelAI history row.
   */
  static async createNAIHistory(data: {
    model: string;
    groupId?: number;
    queueJobId?: number;
    requestedByAccountId?: number;
    requestedByAccountType?: AuthAccountType;
    serverId?: number;
  }): Promise<number> {
    const historyRecord: Omit<GenerationHistoryRecord, 'id'> = {
      service_type: 'novelai',
      generation_status: 'pending',
      nai_model: data.model,
      assigned_group_id: data.groupId,
      queue_job_id: data.queueJobId,
      requested_by_account_id: data.requestedByAccountId,
      requested_by_account_type: data.requestedByAccountType,
      server_id: data.serverId,
    };

    // Model calls are now synchronous
    return HistoryCommandService.create(historyRecord);
  }

  /**
   * Create one lightweight history row for a prompt-driven engine (Codex, image API).
   */
  static async createPromptHistory(serviceType: 'codex' | 'image_api', data: {
    model?: string;
    prompt: string;
    negativePrompt?: string;
    groupId?: number;
    queueJobId?: number;
    requestedByAccountId?: number;
    requestedByAccountType?: AuthAccountType;
    metadata?: Record<string, unknown>;
  }): Promise<number> {
    const historyRecord: Omit<GenerationHistoryRecord, 'id'> = {
      service_type: serviceType,
      generation_status: 'pending',
      nai_model: data.model?.trim() || serviceType,
      positive_prompt: data.prompt,
      negative_prompt: data.negativePrompt,
      assigned_group_id: data.groupId,
      queue_job_id: data.queueJobId,
      requested_by_account_id: data.requestedByAccountId,
      requested_by_account_type: data.requestedByAccountType,
      metadata: data.metadata ? JSON.stringify(data.metadata) : undefined,
    };

    return HistoryCommandService.create(historyRecord);
  }

  /**
   * Publish a registered original and thumbnail before background enrichment finishes.
   */
  static async processAndUploadImage(
    historyId: number,
    imageBuffer: Buffer,
    serviceType: ServiceType,
    saveOptions?: GeneratedImageSaveOptions,
  ): Promise<void> {
    try {
      const totalStartedAt = Date.now();
      // Step 1: Update status to processing
      HistoryCommandService.updateStatus(historyId, 'processing');

      // Save the original, thumbnail and library identity.
      const mediaPipelineStartedAt = Date.now();
      const processedPaths = await APIImageProcessor.processGeneratedImage(imageBuffer, serviceType, saveOptions);
      logSlowGenerationPostprocessStep({
        stage: 'media pipeline',
        historyId,
        serviceType,
        startedAt: mediaPipelineStartedAt,
        extra: processedPaths.originalPath,
      });

      // Step 3: Update API history with the main-DB linkage key only.
      HistoryCommandService.updateImagePaths(historyId, {
        compositeHash: processedPaths.compositeHash
      });

      // The file is already registered by APIImageProcessor; run the generation
      // group handoff after history linking so requested groups are not missed.
      // The owner's result is usable now; enrichment/group work must not delay publication.
      HistoryCommandService.updateStatus(historyId, 'completed');
      const groupAssignmentStartedAt = Date.now();
      await BackgroundProcessorService.processApiGenerationGroupAssignmentForHash(processedPaths.compositeHash);
      logSlowGenerationPostprocessStep({
        stage: 'group assignment',
        historyId,
        serviceType,
        startedAt: groupAssignmentStartedAt,
        extra: processedPaths.compositeHash,
      });

      console.log(`✅ ${serviceType.toUpperCase()} image saved: ${processedPaths.originalPath} (${Math.round(processedPaths.fileSize / 1024)}KB)`);
      console.log(`✅ Composite hash: ${processedPaths.compositeHash}`);
      console.log(`   → Original and preview registered; background metadata and tagging continue`);
      logSlowGenerationPostprocessStep({
        stage: 'total',
        historyId,
        serviceType,
        startedAt: totalStartedAt,
        extra: processedPaths.compositeHash,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      if (HistoryQueryRepository.findById(historyId)?.generation_status !== 'completed') {
        HistoryCommandService.recordError(historyId, errorMessage);
      }
      console.error(`✗ Failed to process generation history ${historyId}:`, errorMessage);
      throw error;
    }
  }

  /**
   * Process a generated output file that already exists on disk.
   */
  static async processAndUploadGeneratedFile(
    historyId: number,
    sourceFilePath: string,
    serviceType: ServiceType,
    saveOptions?: GeneratedImageSaveOptions,
  ): Promise<void> {
    try {
      const totalStartedAt = Date.now();
      HistoryCommandService.updateStatus(historyId, 'processing');

      const mediaPipelineStartedAt = Date.now();
      const processedPaths = await APIImageProcessor.processGeneratedFile(sourceFilePath, serviceType, saveOptions);
      logSlowGenerationPostprocessStep({
        stage: 'media pipeline',
        historyId,
        serviceType,
        startedAt: mediaPipelineStartedAt,
        extra: processedPaths.originalPath,
      });

      HistoryCommandService.updateImagePaths(historyId, {
        compositeHash: processedPaths.compositeHash
      });

      // The owner's result is usable now; enrichment/group work must not delay publication.
      HistoryCommandService.updateStatus(historyId, 'completed');
      const groupAssignmentStartedAt = Date.now();
      await BackgroundProcessorService.processApiGenerationGroupAssignmentForHash(processedPaths.compositeHash);
      logSlowGenerationPostprocessStep({
        stage: 'group assignment',
        historyId,
        serviceType,
        startedAt: groupAssignmentStartedAt,
        extra: processedPaths.compositeHash,
      });

      console.log(`✅ ${serviceType.toUpperCase()} file saved: ${processedPaths.originalPath} (${Math.round(processedPaths.fileSize / 1024)}KB)`);
      console.log(`✅ Composite hash: ${processedPaths.compositeHash}`);
      console.log('   → Original and preview registered; background metadata and tagging continue');
      logSlowGenerationPostprocessStep({
        stage: 'total',
        historyId,
        serviceType,
        startedAt: totalStartedAt,
        extra: processedPaths.compositeHash,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      if (HistoryQueryRepository.findById(historyId)?.generation_status !== 'completed') {
        HistoryCommandService.recordError(historyId, errorMessage);
      }
      console.error(`✗ Failed to process generated file history ${historyId}:`, errorMessage);
      throw error;
    }
  }

  /**
   * Get one generation-history detail/compat record by ID.
   * This is broader than the main list surface and exists mainly for internal or compatibility consumers.
   */
  static async getHistoryDetail(id: number): Promise<GenerationHistoryDetailRecord | null> {
    return HistoryQueryRepository.findByIdWithMetadata(id);
  }

  /**
   * Get compact generation-history list records with filters.
   * List responses stay hash-first and result-index focused for the image-generation UI.
   */
  static async getAllHistory(filters?: {
    service_type?: ServiceType;
    generation_status?: 'pending' | 'processing' | 'completed' | 'failed';
    queue_job_id?: number;
    requested_by_account_id?: number;
    requested_by_account_type?: AuthAccountType;
    server_id?: number;
    limit?: number;
    offset?: number;
  }): Promise<{ records: GenerationHistoryListRecord[]; total: number }> {
    // Use JOIN query to get actual thumbnails and metadata
    const records = attachHistoryAudioResults(HistoryQueryRepository.findAllWithMetadata(filters));
    const total = HistoryQueryRepository.countListRecords({
      service_type: filters?.service_type,
      generation_status: filters?.generation_status,
      queue_job_id: filters?.queue_job_id,
      requested_by_account_id: filters?.requested_by_account_id,
      requested_by_account_type: filters?.requested_by_account_type,
      server_id: filters?.server_id,
    });

    return { records, total };
  }

  /**
   * Get recent compact generation-history list records.
   * Recent reads should stay aligned with the main hash-first list contract.
   */
  static async getRecentHistory(
    limit: number = 50,
    filters: Omit<GenerationHistoryFilterOptions, 'limit' | 'offset'> = {},
  ): Promise<GenerationHistoryListRecord[]> {
    return HistoryQueryRepository.findAllWithMetadata({
      ...filters,
      limit,
      order_by: 'created_at',
      order_direction: 'DESC',
    });
  }

  /**
   * Get statistics
   */
  static async getStatistics(
    filters: Omit<GenerationHistoryFilterOptions, 'limit' | 'offset'> = {},
  ): Promise<{
    total: number;
    comfyui: number;
    novelai: number;
    codex: number;
    completed: number;
    failed: number;
    pending: number;
    processing: number;
  }> {
    return HistoryQueryRepository.getListStatistics(filters);
  }

  /**
   * Get compact generation-history list records by workflow ID.
   * List responses stay hash-first and result-index focused for the image-generation UI.
   */
  static async getHistoryByWorkflow(
    workflowId: number,
    filters?: {
      generation_status?: 'pending' | 'processing' | 'completed' | 'failed';
      queue_job_id?: number;
      requested_by_account_id?: number;
      requested_by_account_type?: AuthAccountType;
      server_id?: number;
      limit?: number;
      offset?: number;
    }
  ): Promise<{ records: GenerationHistoryListRecord[]; total: number }> {
    // Use JOIN query to get actual thumbnails and metadata
    const records = attachHistoryAudioResults(HistoryQueryRepository.findAllWithMetadata({ ...filters, workflow_id: workflowId }));
    const total = HistoryQueryRepository.countListRecords({
      workflow_id: workflowId,
      generation_status: filters?.generation_status,
      queue_job_id: filters?.queue_job_id,
      requested_by_account_id: filters?.requested_by_account_id,
      requested_by_account_type: filters?.requested_by_account_type,
      server_id: filters?.server_id,
    });

    return { records, total };
  }

  /** Compact history-list records of one graph workflow's final results. */
  static async getHistoryByGraphWorkflow(
    graphWorkflowId: number,
    filters?: {
      generation_status?: 'pending' | 'processing' | 'completed' | 'failed';
      requested_by_account_id?: number;
      requested_by_account_type?: AuthAccountType;
      limit?: number;
      offset?: number;
    }
  ): Promise<{ records: GenerationHistoryListRecord[]; total: number }> {
    const records = attachHistoryAudioResults(HistoryQueryRepository.findAllWithMetadata({ ...filters, graph_workflow_id: graphWorkflowId }));
    const total = HistoryQueryRepository.countListRecords({
      graph_workflow_id: graphWorkflowId,
      generation_status: filters?.generation_status,
      requested_by_account_id: filters?.requested_by_account_id,
      requested_by_account_type: filters?.requested_by_account_type,
    });

    return { records, total };
  }

  /**
   * Get workflow statistics aligned with compact history-list visibility.
   */
  static async getWorkflowListStatistics(workflowId: number): Promise<{
    total: number;
    completed: number;
    failed: number;
    pending: number;
    processing: number;
  }> {
    return HistoryQueryRepository.getWorkflowListStatistics(workflowId);
  }
}

import { db } from '../database/init';
import { logger } from '../utils/logger';
import { MetadataExtractor } from './metadata';
import { settingsService } from './settingsService';
import path from 'path';
import { QueryCacheService } from './QueryCacheService';
import { PromptCollectionService } from './promptCollectionService';
import { AutoCollectionService } from './autoCollectionService';
import { MetadataExtractionError } from '../types/errors';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { MediaPostprocessVisibilityService } from './mediaPostprocessVisibilityService';
import type { AIMetadata } from './metadata/types';
import { shouldBackfillDuplicateMetadata, type ExistingMediaMetadataSummary } from './background-media/mediaProcessingSupport';
import { SystemMaintenanceLockService } from './systemMaintenanceLockService';
import { resolveUploadsPath } from '../config/runtimePaths';

function resolveBackgroundQueueBatchSize(): number {
  const configured = Number.parseInt(process.env.CONAI_BACKGROUND_QUEUE_BATCH_SIZE ?? '', 10);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.min(configured, 8);
  }

  // Metadata extraction can involve Sharp and DB writes. Keep a small default so
  // background work does not monopolize the process while users browse media.
  return 2;
}

function serializeMetadataArray<T>(value: T[] | undefined): string | null {
  return Array.isArray(value) && value.length > 0 ? JSON.stringify(value) : null;
}

/** The media row's columns for the generation info read from a file. */
export function metadataPersistenceFields(aiInfo: AIMetadata) {
  const prompt = aiInfo.prompt || aiInfo.positive_prompt || null;
  const negativePrompt = aiInfo.negative_prompt || aiInfo.uc || null;
  const modelReferences = aiInfo.model_references ?? [];

  return {
    prompt,
    hasCollectablePrompt: Boolean(prompt || aiInfo.character_prompt_text),
    modelReferences,
    updates: {
      ai_tool: aiInfo.ai_tool || null,
      model_name: aiInfo.model || aiInfo.model_name || null,
      lora_models: serializeMetadataArray(aiInfo.lora_models),
      steps: aiInfo.steps ?? null,
      cfg_scale: aiInfo.cfg_scale ?? aiInfo.scale ?? null,
      sampler: aiInfo.sampler || null,
      seed: aiInfo.seed ?? null,
      scheduler: aiInfo.scheduler || null,
      prompt,
      negative_prompt: negativePrompt,
      denoise_strength: aiInfo.denoise_strength ?? aiInfo.denoising_strength ?? null,
      generation_time: aiInfo.generation_time ?? null,
      batch_size: aiInfo.batch_size ?? null,
      batch_index: aiInfo.batch_index ?? null,
      model_references: serializeMetadataArray(modelReferences),
      character_prompt_text: aiInfo.character_prompt_text || null,
      raw_nai_parameters: aiInfo.raw_nai_parameters || null,
    },
  };
}

/**
 * 백그라운드 작업 타입
 */
export enum TaskType {
  METADATA_EXTRACTION = 'metadata_extraction',
  PROMPT_COLLECTION = 'prompt_collection'
}

/**
 * 백그라운드 작업 인터페이스
 */
export interface BackgroundTask {
  id: string;
  type: TaskType;
  filePath: string;
  compositeHash: string;
  priority: number;
  retries: number;
  maxRetries: number;
  createdAt: Date;
  completion?: { promise: Promise<boolean>; resolve: (success: boolean) => void };
}

interface TaskBucket {
  tasks: Array<BackgroundTask | undefined>;
  head: number;
}

/** Process-local overflow. Only keys live in SQLite, in the order they were first submitted. */
class DeferredTasks {
  private count = 0;

  constructor(private readonly table: 'deferred_reextractions' | 'deferred_prompt_collections') {}

  private hasOpenDatabase(): boolean {
    if (db.open) return true;
    if (this.count) logger.warn(`Database closed before draining ${this.count} tasks from ${this.table}`);
    this.count = 0;
    return false;
  }

  private resetIfTableMissing(error: unknown): boolean {
    if (!(error instanceof Error) || !error.message.includes(`no such table: temp.${this.table}`)) return false;
    this.count = 0;
    return true;
  }

  add(filePath: string, compositeHash: string): void {
    try {
      this.insert(filePath, compositeHash);
    } catch (error) {
      // A replacement connection has lost its TEMP tables, even if our count is still positive.
      if (!this.resetIfTableMissing(error)) throw error;
      this.insert(filePath, compositeHash);
    }
  }

  private insert(filePath: string, compositeHash: string): void {
    if (!this.hasOpenDatabase()) return;
    if (!this.count) {
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${this.table} (
        composite_hash TEXT, file_path TEXT, UNIQUE(composite_hash, file_path)
      )`);
    }
    this.count += db.prepare(`INSERT OR IGNORE INTO temp.${this.table} VALUES (?, ?)`)
      .run(compositeHash, path.resolve(resolveUploadsPath(filePath))).changes;
  }

  remove(filePath: string, compositeHash: string): void {
    if (!this.count || !this.hasOpenDatabase()) return;
    try {
      this.count -= db.prepare(`DELETE FROM temp.${this.table} WHERE composite_hash = ? AND file_path = ?`)
        .run(compositeHash, path.resolve(resolveUploadsPath(filePath))).changes;
    } catch (error) {
      if (!this.resetIfTableMissing(error)) throw error;
    }
  }

  refill(available: number, enqueue: (filePath: string, compositeHash: string) => void): void {
    if (!this.count || !this.hasOpenDatabase() || available <= 0) return;
    try {
      const rows = db.prepare(`SELECT composite_hash, file_path FROM temp.${this.table} ORDER BY rowid LIMIT ?`)
        .all(available) as Array<{ composite_hash: string; file_path: string }>;
      if (rows.length === 0) this.count = 0;
      for (const row of rows) enqueue(row.file_path, row.composite_hash);
    } catch (error) {
      if (!this.resetIfTableMissing(error)) logger.error(`Failed to refill ${this.table}`, error);
    }
  }
}

/**
 * 백그라운드 작업 큐 서비스
 * - 메타데이터 추출, 프롬프트 수집 등의 비동기 작업 처리
 * - 실패 시 재시도 메커니즘
 * - 스캔 성공에 영향을 주지 않음
 *
 * 참고: 자동 태깅은 AutoTagScheduler로 분리되어 처리됨
 */
export class BackgroundQueueService {
  private static recoveryTimer: ReturnType<typeof setInterval> | undefined;
  private static readonly deferredReextractions = new DeferredTasks('deferred_reextractions');
  private static readonly deferredPrompts = new DeferredTasks('deferred_prompt_collections');
  private static readonly metadataQueue: TaskBucket = { tasks: [], head: 0 };
  private static readonly promptQueue: TaskBucket = { tasks: [], head: 0 };
  private static queueLength = 0;
  private static activeTasks: BackgroundTask[] = [];
  private static readonly metadataTasks = new Map<string, BackgroundTask>();
  private static readonly promptTasks = new Set<string>();
  private static readonly queueChangeListeners = new Set<() => void>();
  private static processing = false;
  private static stopping = false;
  private static drain: Promise<void> | undefined;
  private static runner: Promise<void> | undefined;
  private static scheduled: NodeJS.Immediate | undefined;
  private static lockRetry: NodeJS.Timeout | undefined;
  private static readonly extractions = new Map<string, Promise<boolean>>();
  private static readonly MAX_RETRIES = 3;
  private static readonly MAX_QUEUED_METADATA_TASKS = 2000;
  private static readonly MAX_QUEUED_PROMPT_TASKS = 2000;
  private static readonly RECOVERY_BATCH_SIZE = 50;
  private static readonly BATCH_SIZE = resolveBackgroundQueueBatchSize(); // 동시 처리 작업 수

  /** Pending metadata survives a restart; failed extraction stays private instead of becoming public. */
  static startMetadataRecovery(): void {
    if (this.stopping) return;
    this.recoverPendingMetadata();
  }

  private static recoverPendingMetadata(): void {
    let more = true;
    try {
      if (this.metadataTasks.size < this.MAX_QUEUED_METADATA_TASKS) {
        const rows = db.prepare(`SELECT mm.composite_hash, f.original_file_path AS file_path
          FROM media_metadata mm JOIN image_files f ON f.id = (
            SELECT candidate.id FROM image_files candidate WHERE candidate.composite_hash = mm.composite_hash
              AND candidate.file_status = 'active' AND candidate.original_file_path IS NOT NULL
              ORDER BY candidate.last_verified_date DESC, candidate.id DESC LIMIT 1
          ) WHERE mm.metadata_extraction_status = 'pending' LIMIT ?`).all(this.RECOVERY_BATCH_SIZE) as Array<{ composite_hash: string; file_path: string }>;
        for (const row of rows) {
          if (this.metadataTasks.size >= this.MAX_QUEUED_METADATA_TASKS) break;
          this.addMetadataExtractionTask(row.file_path, row.composite_hash);
        }
        more = rows.length === this.RECOVERY_BATCH_SIZE || this.metadataTasks.size >= this.MAX_QUEUED_METADATA_TASKS;
      }
    } catch (error) {
      logger.warn('Pending metadata recovery failed', error);
    }
    if (more) {
      this.armMetadataRecovery();
    } else {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = undefined;
    }
  }

  /** Poll only while pending rows may exist outside the queue. */
  private static armMetadataRecovery(): void {
    if (this.stopping || this.recoveryTimer) return;
    this.recoveryTimer = setInterval(() => this.recoverPendingMetadata(), 30_000);
    this.recoveryTimer.unref();
  }

  private static taskKey(filePath: string, compositeHash: string): string {
    return `${compositeHash}\u0000${path.resolve(resolveUploadsPath(filePath))}`;
  }

  private static enqueue(task: BackgroundTask): void {
    const bucket = task.priority === 1 ? this.metadataQueue : this.promptQueue;
    bucket.tasks.push(task);
    this.queueLength++;
  }

  private static takeBatch(): BackgroundTask[] {
    const batch: BackgroundTask[] = [];
    for (const bucket of [this.metadataQueue, this.promptQueue]) {
      while (batch.length < this.BATCH_SIZE && bucket.head < bucket.tasks.length) {
        batch.push(bucket.tasks[bucket.head]!);
        bucket.tasks[bucket.head++] = undefined;
        this.queueLength--;
      }
      if (bucket.head >= 1024 && bucket.head * 2 >= bucket.tasks.length) {
        bucket.tasks = bucket.tasks.slice(bucket.head);
        bucket.head = 0;
      }
    }
    return batch;
  }

  /**
   * 메타데이터 추출 작업 추가
   */
  static addMetadataExtractionTask(filePath: string, compositeHash: string): void {
    if (this.stopping) throw new Error('Metadata queue is shutting down');
    const key = this.taskKey(filePath, compositeHash);
    if (this.extractions.has(key) || this.metadataTasks.has(key)) return;
    // Pending rows are picked up by recovery. Count active tasks too so retries retain their slot.
    if (this.metadataTasks.size >= this.MAX_QUEUED_METADATA_TASKS) {
      this.armMetadataRecovery();
      // Rematch and duplicate backfill can target completed rows. Marking them pending would
      // change the first-import metadata protection in extract(). Keep only those keys in SQLite.
      if (!db.open || !db.prepare("SELECT 1 FROM media_metadata WHERE composite_hash = ? AND metadata_extraction_status <> 'pending'").get(compositeHash)) return;
      this.deferredReextractions.add(filePath, compositeHash);
      return;
    }
    this.getOrAddMetadataExtractionTask(filePath, compositeHash);
  }

  /** Share the existing queued or active extraction and observe its final outcome, including retries. */
  static trackMetadataExtractionTask(filePath: string, compositeHash: string): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    const key = this.taskKey(filePath, compositeHash);
    const inline = this.extractions.get(key);
    if (inline && !this.metadataTasks.has(key)) return inline;
    const task = this.getOrAddMetadataExtractionTask(filePath, compositeHash);
    if (!task.completion) {
      let resolve!: (success: boolean) => void;
      const promise = new Promise<boolean>((done) => { resolve = done; });
      task.completion = { promise, resolve };
    }
    return task.completion.promise;
  }

  /** Notify a backpressured producer when queued or active work settles. */
  static onQueueChange(listener: () => void): () => void {
    this.queueChangeListeners.add(listener);
    return () => { this.queueChangeListeners.delete(listener); };
  }

  private static getOrAddMetadataExtractionTask(filePath: string, compositeHash: string): BackgroundTask {
    const resolvedFilePath = path.resolve(resolveUploadsPath(filePath));
    const key = this.taskKey(resolvedFilePath, compositeHash);
    const existing = this.metadataTasks.get(key);
    if (existing) {
      logger.debug(`  ⏭️  백그라운드 메타데이터 작업 이미 대기 중: ${path.basename(resolvedFilePath)}`);
      return existing;
    }

    const task: BackgroundTask = {
      id: `${compositeHash}_metadata_${Date.now()}`,
      type: TaskType.METADATA_EXTRACTION,
      filePath: resolvedFilePath,
      compositeHash,
      priority: 1,
      retries: 0,
      maxRetries: this.MAX_RETRIES,
      createdAt: new Date()
    };

    this.deferredReextractions.remove(resolvedFilePath, compositeHash);
    this.metadataTasks.set(key, task);
    this.enqueue(task);
    logger.debug(`  📋 백그라운드 작업 추가: 메타데이터 추출 - ${path.basename(filePath)}`);

    // 큐 처리 시작
    if (!this.processing && !this.scheduled) {
      this.scheduled = setImmediate(() => {
        this.scheduled = undefined;
        this.processQueue();
      });
    }
    return task;
  }


  /**
   * 프롬프트 수집 작업 추가
   */
  static addPromptCollectionTask(filePath: string, compositeHash: string): void {
    if (this.stopping) return;
    this.enqueuePrompt(filePath, compositeHash);
  }

  private static enqueuePrompt(filePath: string, compositeHash: string): void {
    const key = this.taskKey(filePath, compositeHash);
    if (this.promptTasks.has(key)) return;
    if (this.promptTasks.size >= this.MAX_QUEUED_PROMPT_TASKS) {
      this.deferredPrompts.add(filePath, compositeHash);
      return;
    }
    const task: BackgroundTask = {
      id: `${compositeHash}_prompt_${Date.now()}`,
      type: TaskType.PROMPT_COLLECTION,
      filePath,
      compositeHash,
      priority: 3,
      retries: 0,
      maxRetries: this.MAX_RETRIES,
      createdAt: new Date()
    };

    this.deferredPrompts.remove(filePath, compositeHash);
    this.promptTasks.add(key);
    this.enqueue(task);
    logger.debug(`  📋 백그라운드 작업 추가: 프롬프트 수집 - ${path.basename(filePath)}`);

    // 큐 처리 시작
    if (!this.processing && !this.stopping) {
      this.processQueue();
    }
  }

  private static refillDeferredPrompts(): void {
    this.deferredPrompts.refill(this.MAX_QUEUED_PROMPT_TASKS - this.promptTasks.size,
      (filePath, hash) => this.enqueuePrompt(filePath, hash));
  }

  /**
   * 큐 처리 (배치 병렬 처리)
   */
  private static processQueue(): void {
    if (this.stopping || this.processing || this.queueLength === 0) {
      return;
    }

    if (SystemMaintenanceLockService.isExclusiveActive()) {
      this.scheduleProcessQueueAfterMaintenanceLock();
      return;
    }

    this.processing = true;
    this.runner = this.runBatches().finally(() => {
      this.processing = false;
      this.runner = undefined;
      if (this.queueLength && !this.lockRetry) this.processQueue();
    });
  }

  private static async runBatches(): Promise<void> {
    logger.info(`\n🔄 백그라운드 큐 처리 시작: ${this.queueLength}개 작업`);

    while (!this.stopping && this.queueLength > 0) {
      if (SystemMaintenanceLockService.isExclusiveActive()) {
        break;
      }

      // Priority buckets retain FIFO ordering without sorting the remaining queue.
      const batch = this.takeBatch();
      this.activeTasks.push(...batch);

      // 배치 병렬 처리
      const results = await Promise.allSettled(
        batch.map(task => this.processTask(task))
      );

      // 실패한 작업 재시도
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          const task = batch[index];
          task.retries++;

          if (task.retries < task.maxRetries) {
            if (!this.stopping) {
              logger.warn(`  ⚠️  작업 재시도 (${task.retries}/${task.maxRetries}): ${task.id}`);
              this.enqueue(task);
              return;
            }
          } else {
            logger.error(`  ❌ 작업 최종 실패: ${task.id}`, result.reason);
            if (task.type === TaskType.METADATA_EXTRACTION) {
              try {
                MediaPostprocessVisibilityService.finishMetadataExtraction(task.compositeHash, 'failed');
              } catch (error) { logger.error('Failed to persist metadata extraction failure', error); }
            }
          }
        }
        const task = batch[index];
        const key = this.taskKey(task.filePath, task.compositeHash);
        if (task.type === TaskType.METADATA_EXTRACTION) {
          this.metadataTasks.delete(key);
          task.completion?.resolve(result.status === 'fulfilled' && result.value);
        } else {
          this.promptTasks.delete(key);
        }
      });
      this.activeTasks = this.activeTasks.filter((task) => !batch.includes(task));
      // Refill before advertising capacity or deciding that the last batch emptied the queue.
      if (!this.stopping) {
        this.deferredReextractions.refill(this.MAX_QUEUED_METADATA_TASKS - this.metadataTasks.size,
          (filePath, hash) => this.addMetadataExtractionTask(filePath, hash));
        this.refillDeferredPrompts();
      }
      this.notifyQueueChange();

      // 짧은 대기 (CPU 부하 방지)
      if (!this.stopping && this.queueLength > 0) await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (!this.stopping && this.queueLength > 0 && SystemMaintenanceLockService.isExclusiveActive()) {
      this.scheduleProcessQueueAfterMaintenanceLock();
      logger.info('⏸️  백그라운드 큐 처리 대기: 시스템 유지보수 잠금 활성\n');
      return;
    }

    logger.info('✅ 백그라운드 큐 처리 완료\n');
  }

  private static scheduleProcessQueueAfterMaintenanceLock(): void {
    if (this.lockRetry || this.stopping) {
      return;
    }

    this.lockRetry = setTimeout(() => {
      this.lockRetry = undefined;
      this.processQueue();
    }, 5000);
  }

  private static notifyQueueChange(): void {
    for (const listener of this.queueChangeListeners) {
      try { listener(); } catch (error) { logger.warn('Metadata queue listener failed', error); }
    }
  }

  /** Pending extraction has a durable restart path. Finish active writes and all prompt work before DB close. */
  static stopAndDrain(): Promise<void> {
    if (this.drain) return this.drain;
    this.stopping = true;
    clearInterval(this.recoveryTimer);
    clearTimeout(this.lockRetry);
    if (this.scheduled) clearImmediate(this.scheduled);
    const bucket = this.metadataQueue;
    for (let i = bucket.head; i < bucket.tasks.length; i++) {
      const task = bucket.tasks[i]!;
      this.metadataTasks.delete(this.taskKey(task.filePath, task.compositeHash));
      task.completion?.resolve(false);
      this.queueLength--;
    }
    bucket.tasks = [];
    bucket.head = 0;
    this.notifyQueueChange();
    this.drain = (async () => {
      await Promise.allSettled([this.runner, ...this.extractions.values()]);
      for (;;) {
        this.refillDeferredPrompts();
        if (!this.queueLength) break;
        if (!db.open) {
          logger.warn(`Database closed before draining ${this.queueLength} prompt tasks`);
          this.promptTasks.clear();
          this.promptQueue.tasks = [];
          this.promptQueue.head = 0;
          this.queueLength = 0;
          break;
        }
        await SystemMaintenanceLockService.waitUntilUnlocked();
        for (const task of this.takeBatch()) {
          try { await this.processPromptCollection(task); } catch (error) { logger.error('Prompt collection failed at shutdown', error); }
          finally { this.promptTasks.delete(this.taskKey(task.filePath, task.compositeHash)); }
        }
      }
    })();
    return this.drain;
  }

  /**
   * 개별 작업 처리
   */
  private static async processTask(task: BackgroundTask): Promise<boolean> {
    try {
      switch (task.type) {
        case TaskType.METADATA_EXTRACTION:
          return await this.processMetadataExtraction(task);

        case TaskType.PROMPT_COLLECTION:
          await this.processPromptCollection(task);
          return true;

        default:
          logger.warn(`  ⚠️  알 수 없는 작업 타입: ${task.type}`);
          return true;
      }
    } catch (error) {
      // MetadataExtractionError인 경우 재시도 여부 판단
      if (error instanceof MetadataExtractionError) {
        if (!error.retryable) {
          logger.debug(`  ⏭️  재시도 불필요한 오류: ${error.type} - ${error.message}`);
          if (task.type === TaskType.METADATA_EXTRACTION) {
            MediaPostprocessVisibilityService.finishMetadataExtraction(task.compositeHash, 'failed');
            QueryCacheService.scheduleGalleryCacheInvalidation();
          }
          return false; // 재시도하지 않음
        }
        logger.error(`  ❌ 재시도 가능한 오류: ${error.type} - ${error.message}`);
      } else {
        logger.error(`  ❌ 작업 처리 실패: ${task.id}`, error);
      }
      throw error; // 재시도를 위해 throw
    }
  }

  /**
   * Extract AI metadata and persist it to media_metadata.
   *
   * This is shared by the background queue and the saved-media/folder-scan
   * pipeline so every path uses the exact same parser and persistence logic.
   */
  static extractAndPersistMetadata(filePath: string, compositeHash: string): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    const key = this.taskKey(filePath, compositeHash);
    const running = this.extractions.get(key);
    if (running) return running;
    const resolvedFilePath = path.resolve(resolveUploadsPath(filePath));
    if (!this.metadataTasks.has(key)) this.deferredReextractions.remove(resolvedFilePath, compositeHash);
    if (!db.open) return Promise.resolve(false);
    let extracted = false;
    const work = this.extract(resolvedFilePath, compositeHash)
      .then((result) => (extracted = result))
      .finally(() => {
        this.extractions.delete(key);
        // A source moved mid-read leaves its row pending with nothing queued for it.
        if (!extracted) this.armMetadataRecovery();
      });
    this.extractions.set(key, work);
    return work;
  }

  private static async extract(filePath: string, compositeHash: string): Promise<boolean> {
    const files = db.prepare(`SELECT id, original_file_path, file_type FROM image_files
      WHERE composite_hash = ? AND file_status = 'active' AND original_file_path IS NOT NULL`).iterate(compositeHash) as Iterable<{
      id: number; original_file_path: string; file_type: string;
    }>;
    const file = Array.from(files).find(source => path.relative(resolveUploadsPath(source.original_file_path), filePath) === '');
    if (!file) return false;
    const hasSource = db.prepare(`SELECT 1 FROM image_files WHERE id = ? AND composite_hash = ? AND file_status = 'active' AND original_file_path = ?`);
    const stillLinked = () => Boolean(hasSource.get(file.id, compositeHash, file.original_file_path));
    let aiInfo: AIMetadata = {};
    let saveVideo: (() => void) | undefined;
    try {
      if (file.file_type === 'video') {
        // Video registration usually has the stream metadata already.
        const stream = db.prepare('SELECT width, height FROM media_metadata WHERE composite_hash = ?').get(compositeHash) as { width: number; height: number } | undefined;
        if (!stream?.width || !stream.height) {
          const { VideoProcessor } = await import('./videoProcessor');
          const metadata = await VideoProcessor.extractMetadata(filePath);
          saveVideo = () => db.prepare(`UPDATE media_items SET width = ?, height = ?, duration = ?, fps = ?, video_codec = ?, audio_codec = ?, bitrate = ?
            WHERE composite_hash = ?`).run(metadata.width, metadata.height, metadata.duration, metadata.fps,
            metadata.video_codec, metadata.audio_codec, metadata.bitrate, compositeHash);
        }
      } else aiInfo = (await MetadataExtractor.extractMetadata(filePath)).ai_info || {};
    } catch (error) {
      if (!stillLinked()) return false;
      throw error;
    }
    const persistence = metadataPersistenceFields(aiInfo);
    // A row that came from the file store may know its prompt (or a person's edit of it); a first look at this file, maybe a
    // copy stripped of it, must not replace that.
    let keepsKnown = false;

    // media_metadata 업데이트
    try {
      const committed = MediaPostprocessVisibilityService.finishMetadataExtraction(compositeHash, 'completed', () => {
        if (!stillLinked()) return false;
        if (file.file_type !== 'video') {
          const known = MediaMetadataModel.findByHash(compositeHash) as (ExistingMediaMetadataSummary & { metadata_extraction_status: string }) | null;
          keepsKnown = known?.metadata_extraction_status === 'pending' && !shouldBackfillDuplicateMetadata(known);
          return keepsKnown || MediaMetadataModel.update(compositeHash, persistence.updates);
        }
        saveVideo?.();
        return true;
      });
      if (!committed) return false;
    } catch (error) {
      if (error instanceof RangeError) {
        logger.error(`  ❌ RangeError during metadata update (skipping): ${path.basename(filePath)}`);
        // RangeError는 재시도해도 해결되지 않으므로 throw하지 않고 스킵
        MediaPostprocessVisibilityService.finishMetadataExtraction(compositeHash, 'failed');
        QueryCacheService.scheduleGalleryCacheInvalidation();
        return false;
      }
      throw error;
    }

    logger.debug(`  ✅ 메타데이터 추출 완료: ${path.basename(filePath)}`);

    // Run auto-collection after metadata extraction (Option B)
    // This allows conditions based on AI metadata (prompts, model, sampler, etc.)
    try {
      logger.debug(`  🔍 Running auto-collection (after metadata extraction)...`);
      const autoCollectResults = await AutoCollectionService.runAutoCollectionForNewImage(
        compositeHash
      );
      if (autoCollectResults.length > 0) {
        logger.debug(`  ✅ Auto-assigned to ${autoCollectResults.length} additional group(s) based on AI metadata`);
      }
    } catch (autoCollectError) {
      // Non-critical error - continue processing
      logger.warn(
        `  ⚠️  Auto-collection failed (non-critical) for ${path.basename(filePath)}:`,
        autoCollectError instanceof Error ? autoCollectError.message : autoCollectError
      );
    }

    // 프롬프트가 있으면 프롬프트 수집 작업 추가
    if (keepsKnown || persistence.hasCollectablePrompt) {
      try {
        this.enqueuePrompt(filePath, compositeHash);
      } catch (error) {
        logger.warn(`  ⚠️  프롬프트 수집 작업 추가 실패: ${path.basename(filePath)}`, error);
      }
    }

    const releasedForVisibility = MediaPostprocessVisibilityService.markReadyIfNoPendingImmediateWork(compositeHash);
    if (!releasedForVisibility) {
      logger.debug(`  ⏳ Waiting for optional auto post-processing before gallery visibility: ${path.basename(filePath)}`);
    }

    // 새 이미지가 추가되었으므로 갤러리 캐시 무효화
    QueryCacheService.scheduleGalleryCacheInvalidation();
    return true;
  }

  /**
   * 메타데이터 추출 처리
   */
  private static async processMetadataExtraction(task: BackgroundTask): Promise<boolean> {
    return await this.extractAndPersistMetadata(task.filePath, task.compositeHash);
  }


  /**
   * 프롬프트 수집 처리
   */
  private static async processPromptCollection(task: BackgroundTask): Promise<void> {
    // 메타데이터에서 프롬프트 조회
    const metadata = db.prepare(
      'SELECT prompt, negative_prompt, character_prompt_text FROM media_metadata WHERE composite_hash = ?'
    ).get(task.compositeHash) as any;

    if (!metadata || (!metadata.prompt && !metadata.character_prompt_text)) {
      logger.debug(`  ⏭️  프롬프트 없음: ${path.basename(task.filePath)}`);
      return;
    }

    // PromptCollectionService를 사용하여 프롬프트 수집
    await PromptCollectionService.collectFromImage(
      metadata.prompt,
      metadata.negative_prompt,
      metadata.character_prompt_text
    );

    logger.debug(`  ✅ 프롬프트 수집 완료: ${path.basename(task.filePath)}`);
  }

  /**
   * 큐 상태 조회 (대기/처리 중 여부)
   */
  static getQueueStatus(): { queueLength: number; activeCount: number; processing: boolean } {
    return {
      queueLength: this.queueLength,
      activeCount: this.activeTasks.length,
      processing: this.processing
    };
  }
}

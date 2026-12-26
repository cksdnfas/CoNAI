import fs from 'fs';
import path from 'path';
import { db } from '../database/init';
import { runtimePaths } from '../config/runtimePaths';
import { settingsService } from './settingsService';
import { VideoOptimizationService } from './videoOptimizationService';
import { MediaPostprocessVisibilityService } from './mediaPostprocessVisibilityService';
import { QueryCacheService } from './QueryCacheService';
import { SystemMaintenanceLockService } from './systemMaintenanceLockService';

type OptimizationJob = {
  composite_hash: string;
  source_path: string;
  source_size: number;
  source_mtime: number;
  crf: number;
  audio_bitrate: number;
  attempts: number;
};

/** Originals remain canonical. A durable, leased job builds an optional playback copy. */
export class GeneratedVideoOptimizationService {
  private static activeDrain: Promise<void> | undefined;
  private static started = false;
  private static stopped = false;
  private static retryTimer: ReturnType<typeof setTimeout> | undefined;
  private static shutdownController: AbortController | null = null;
  private static readonly LEASE_MS = 5 * 60_000;
  private static readonly MIN_RETRY_DELAY_MS = 5_000;
  private static readonly PLAYBACK_CACHE_LIMIT = 2_000;
  private static readonly PLAYBACK_CACHE_TTL_MS = 30_000;
  private static readonly playbackCache = new Map<string, { outputPath: string | null; expiresAt: number }>();
  private static playbackCacheDb?: typeof db;

  static start(): void {
    this.started = true;
    this.stopped = false;
    if (this.shutdownController?.signal.aborted) this.shutdownController = null;
    this.kick();
  }

  static async stopAndDrain(): Promise<void> {
    this.started = false;
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.shutdownController?.abort();
    await this.activeDrain;
  }

  static async enqueue(compositeHash: string, sourcePath: string, source: 'generated' | 'upload' = 'generated'): Promise<void> {
    const settings = settingsService.loadSettings().videoOptimization;
    if (!settings.enabled || (source === 'generated' ? !settings.applyToGeneratedOutputs : !settings.applyToUpload)) return;
    const resolvedPath = path.resolve(sourcePath);
    const stat = await fs.promises.stat(resolvedPath);
    db.prepare(`INSERT OR IGNORE INTO generated_video_optimizations
      (composite_hash, source_path, source_size, source_mtime, crf, audio_bitrate)
      VALUES (?, ?, ?, ?, ?, ?)`).run(compositeHash, resolvedPath, stat.size, stat.mtimeMs, settings.crf, settings.audioBitrateKbps);
    this.playbackCache.delete(compositeHash);
    // Yield until registration/history publication has returned to the caller.
    setImmediate(() => this.kick());
  }

  /** A RecycleBin restore puts rows back outside enqueue(), and no poll would find them. */
  static onRestored(compositeHash: string, shouldWake: boolean): void {
    // A read while the media was in the bin may have cached "no copy".
    this.playbackCache.delete(compositeHash);
    if (!shouldWake || !this.started || this.stopped || !settingsService.loadSettings().videoOptimization.enabled) return;
    setImmediate(() => this.kick());
  }

  private static kick(): void {
    if (this.stopped || this.activeDrain) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.activeDrain = this.drain()
      .catch((error) => console.warn('Generated video optimization worker failed:', error))
      .finally(() => {
        this.activeDrain = undefined;
        this.scheduleRetry();
      });
  }

  /** Wake once for the next leased or paused row; an empty queue leaves no timer behind. */
  private static scheduleRetry(): void {
    if (this.stopped) return;
    let delayMs = this.MIN_RETRY_DELAY_MS;
    if (!SystemMaintenanceLockService.isExclusiveActive()) {
      try {
        // A row interrupted on its final attempt also needs a wake-up, so drain() can mark it failed.
        const { next_at } = db.prepare(`SELECT MIN(lease_until) AS next_at FROM generated_video_optimizations
          WHERE status IN ('pending', 'processing') AND (attempts < 3 OR status = 'processing')`).get() as { next_at: number | null };
        if (next_at === null) return;
        delayMs = Math.min(Math.max(next_at - Date.now(), this.MIN_RETRY_DELAY_MS), this.LEASE_MS);
      } catch (error) {
        console.warn('Generated video optimization retry lookup failed:', error);
      }
    }
    this.retryTimer = setTimeout(() => this.kick(), delayMs);
    this.retryTimer.unref();
  }

  private static outputDirectory(): string {
    return path.join(runtimePaths.basePath, 'cache', 'generated-videos');
  }

  /** Remove the playback copy of deleted media; true when no copy remains at that path. */
  static async removePlaybackCopy(outputPath: string | null | undefined): Promise<boolean> {
    if (!outputPath) return false;
    const relative = path.relative(this.outputDirectory(), outputPath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
    const removed = await fs.promises.unlink(outputPath).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return true;
      console.warn(`Could not remove generated video playback copy ${outputPath}:`, error);
      return false;
    });
    // The database row has already been deleted when the caller removes its copy.
    for (const [hash, cached] of this.playbackCache) {
      if (cached.outputPath === outputPath) this.playbackCache.delete(hash);
    }
    return removed;
  }

  /** Only called after the caller has checked the media's access and active original file. */
  static getPlaybackPath(compositeHash: string): string | null {
    if (this.playbackCacheDb !== db) {
      this.playbackCache.clear();
      this.playbackCacheDb = db;
    }
    const now = Date.now();
    const cached = this.playbackCache.get(compositeHash);
    if (cached && cached.expiresAt > now) return cached.outputPath;

    const row = db.prepare(`SELECT output_path FROM generated_video_optimizations
      WHERE composite_hash = ? AND status = 'completed'`).get(compositeHash) as { output_path: string | null } | undefined;
    const outputPath = row?.output_path && fs.existsSync(row.output_path) ? row.output_path : null;
    if (cached) this.playbackCache.delete(compositeHash);
    if (this.playbackCache.size >= this.PLAYBACK_CACHE_LIMIT) {
      const oldest = this.playbackCache.keys().next().value;
      if (oldest !== undefined) this.playbackCache.delete(oldest);
    }
    this.playbackCache.set(compositeHash, { outputPath, expiresAt: now + this.PLAYBACK_CACHE_TTL_MS });
    return outputPath;
  }

  static playbackUrl(compositeHash: string, originalUrl: string): string {
    return this.getPlaybackPath(compositeHash)
      ? `${originalUrl}${originalUrl.includes('?') ? '&' : '?'}variant=optimized`
      : originalUrl;
  }

  private static async drain(): Promise<void> {
    while (!this.stopped && !SystemMaintenanceLockService.isExclusiveActive()) {
      const now = Date.now();
      db.prepare(`UPDATE generated_video_optimizations SET status = 'failed', last_error = 'Worker interrupted after final attempt'
          WHERE status = 'processing' AND lease_until <= ? AND attempts >= 3`).run(now);
      const job = db.prepare(`UPDATE generated_video_optimizations
          SET status = 'processing', attempts = attempts + 1, lease_until = ?
          WHERE composite_hash = (
            SELECT composite_hash FROM generated_video_optimizations
            WHERE status IN ('pending', 'processing') AND lease_until <= ? AND attempts < 3
            ORDER BY lease_until LIMIT 1
          ) RETURNING *`).get(now + this.LEASE_MS, now) as OptimizationJob | undefined;
      if (!job) break;
      await this.process(job);
    }
  }

  private static async process(job: OptimizationJob): Promise<void> {
    // Hashes are internal media identities; never use a supplied request path here.
    if (!/^[a-f0-9]+$/i.test(job.composite_hash)) {
      db.prepare("UPDATE generated_video_optimizations SET status = 'failed', last_error = 'Invalid media identity' WHERE composite_hash = ?").run(job.composite_hash);
      this.playbackCache.delete(job.composite_hash);
      return;
    }
    // An expired worker must never overwrite/delete a newer worker's successful rendition.
    const shutdownSignal = (this.shutdownController ??= new AbortController()).signal;
    const outputPath = path.join(this.outputDirectory(), `${job.composite_hash}.${job.attempts}.mp4`);
    const heartbeat = setInterval(() => {
      try {
        db.prepare("UPDATE generated_video_optimizations SET lease_until = ? WHERE composite_hash = ? AND status = 'processing' AND attempts = ?")
          .run(Date.now() + this.LEASE_MS, job.composite_hash, job.attempts);
      } catch (error) {
        console.warn('Generated video optimization heartbeat failed:', error);
      }
    }, 30_000);
    heartbeat.unref();
    try {
      const sourcePath = path.resolve(job.source_path);
      const isCurrent = async () => {
        const active = db.prepare(`SELECT 1 FROM image_files WHERE composite_hash = ?
          AND original_file_path = ? AND file_status = 'active' LIMIT 1`).get(job.composite_hash, sourcePath);
        const stat = await fs.promises.stat(sourcePath);
        return Boolean(active) && stat.size === job.source_size && stat.mtimeMs === job.source_mtime;
      };
      if (!await isCurrent()) throw new Error('Original media changed or was removed');
      const result = await VideoOptimizationService.transcodeToMp4(sourcePath, outputPath, {
        crf: job.crf, audioBitrateKbps: job.audio_bitrate, logLabel: 'background playback copy', signal: shutdownSignal,
      });
      if (!await isCurrent()) throw new Error('Original media changed during optimization');
      if (result.fileSize >= job.source_size) {
        await fs.promises.unlink(outputPath);
        db.prepare("UPDATE generated_video_optimizations SET status = 'skipped', lease_until = 0 WHERE composite_hash = ? AND attempts = ?").run(job.composite_hash, job.attempts);
        this.playbackCache.delete(job.composite_hash);
        return;
      }
      const written = db.prepare(`UPDATE generated_video_optimizations SET status = 'completed', output_path = ?, lease_until = 0, last_error = NULL
        WHERE composite_hash = ? AND status = 'processing' AND attempts = ?`).run(outputPath, job.composite_hash, job.attempts);
      this.playbackCache.delete(job.composite_hash);
      if (!written.changes) {
        await fs.promises.unlink(outputPath).catch(() => undefined);
        return;
      }
      QueryCacheService.invalidateMetadataCache(job.composite_hash);
      QueryCacheService.scheduleGalleryCacheInvalidation();
      // listChanged stays set for clients that predate playbackOnly.
      MediaPostprocessVisibilityService.notifyLibraryMediaChanged([job.composite_hash], { listChanged: true, playbackOnly: true });
      MediaPostprocessVisibilityService.publishLinkedGenerationHistoryEvents([job.composite_hash]);
    } catch (error) {
      await fs.promises.unlink(outputPath).catch(() => undefined);
      if (this.stopped || shutdownSignal.aborted) {
        // Shutdown is not an encoding failure: hand the attempt back for the next start.
        db.prepare(`UPDATE generated_video_optimizations SET status = 'pending', attempts = MAX(0, attempts - 1), lease_until = 0
          WHERE composite_hash = ? AND status = 'processing' AND attempts = ?`).run(job.composite_hash, job.attempts);
        return;
      }
      db.prepare(`UPDATE generated_video_optimizations SET status = ?, lease_until = ?, last_error = ? WHERE composite_hash = ? AND attempts = ?`)
        .run(job.attempts >= 3 ? 'failed' : 'pending', Date.now() + 30_000,
          (error instanceof Error ? error.message : String(error)).slice(0, 1000), job.composite_hash, job.attempts);
      this.playbackCache.delete(job.composite_hash);
      console.warn('Generated video optimization failed; original remains available:', error);
    } finally {
      clearInterval(heartbeat);
    }
  }
}

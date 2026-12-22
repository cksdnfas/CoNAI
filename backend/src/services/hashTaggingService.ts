import fs from 'fs';
import { db } from '../database/init';
import { resolveUploadsPath } from '../config/runtimePaths';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { imageTaggerService, ImageTaggerService } from './imageTaggerService';
import { TaggerResult } from './taggerDaemon';
import { AutoTagsComposeService, KaloscopeResult } from './autoTagsComposeService';
import { RatingScoreService } from './ratingScoreService';
import { settingsService } from './settingsService';
import { RatingData } from '../types/autoTag';
import { logger } from '../utils/logger';
import { saveMediaStyleVector } from './aiWorker/aiVisionService';
import type { AiWorkerPriority } from './aiWorker/aiWorkerClient';
import { libraryTaggingKey, runMediaTagging, type TaggingPhase } from './mediaTaggingRuns';
import { MediaPostprocessVisibilityService } from './mediaPostprocessVisibilityService';

/**
 * Tag one library item and persist the result. Shared by the tagging routes and the batch tagging job (moved out of
 * routes/images/tagging.mutation.routes.ts and tagging.shared.ts unchanged).
 */

export interface ImageTagRecord {
  composite_hash?: string;
  id?: string;
  original_file_path?: string;
  file_path?: string;
  file_mime_type?: string;
  mime_type?: string;
  auto_tags?: string | null;
  rating_score?: number | null;
  postprocess_status?: string | null;
}

export interface TaggingTarget {
  compositeHash: string;
  imagePath: string;
  mimeType?: string;
}

export interface FailedTaggingResult {
  composite_hash: string;
  success: false;
  error: string;
  error_type?: string;
}

export interface SuccessfulTaggingResult {
  composite_hash: string;
  success: true;
  auto_tags: unknown;
}

export type TaggingResultPayload = FailedTaggingResult | SuccessfulTaggingResult;

/** `all` runs every enabled model again; `missing` only those whose tags are not saved, or all of them when none is missing. */
export type TaggingMode = 'missing' | 'all';
export interface TaggingTasks {
  tagger: boolean;
  kaloscope: boolean;
}

interface AnalyzeOptions {
  verboseResult?: boolean;
  logRatingScore?: boolean;
  priority?: AiWorkerPriority;
  onPhase?: (phase: TaggingPhase) => void;
}

/** `merge` adds the run's tags to the saved ones; `ratingScore` is undefined when the tagger did not run. */
type TagAnalysis =
  | { success: false; error: string; error_type?: string }
  | { success: true; ratingScore: number | null | undefined; style?: number[]; merge: (current: string | null) => string };

export function extractRatingData(raw: unknown): RatingData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const rating = raw as Record<string, unknown>;
  const general = rating.general;
  const sensitive = rating.sensitive;
  const questionable = rating.questionable;
  const explicit = rating.explicit;

  if (
    typeof general !== 'number' ||
    typeof sensitive !== 'number' ||
    typeof questionable !== 'number' ||
    typeof explicit !== 'number'
  ) {
    return null;
  }

  return { general, sensitive, questionable, explicit };
}

export function buildMergedAutoTags(
  existingAutoTags: string | null,
  taggerResult: TaggerResult,
  kaloscopeResult?: KaloscopeResult,
): string {
  let autoTagsJson = AutoTagsComposeService.mergeTagger(existingAutoTags, taggerResult);

  if (kaloscopeResult?.success) {
    autoTagsJson = AutoTagsComposeService.mergeKaloscope(autoTagsJson, kaloscopeResult);
  } else if (kaloscopeResult) {
    logger.warn('[Kaloscope] Tagging skipped or failed:', kaloscopeResult.error || kaloscopeResult.error_type || 'unknown');
  }

  return autoTagsJson;
}

export function createFailedTaggingResult(compositeHash: string, error: string, errorType?: string): FailedTaggingResult {
  return errorType
    ? { composite_hash: compositeHash, success: false, error, error_type: errorType }
    : { composite_hash: compositeHash, success: false, error };
}

export function queryActiveImageRecord(compositeHash: string): ImageTagRecord | null {
  return db.prepare(`
    SELECT
      mm.*,
      if.original_file_path,
      if.mime_type as file_mime_type
    FROM media_metadata mm
    LEFT JOIN image_files if ON mm.composite_hash = if.composite_hash AND if.file_status = 'active'
    WHERE mm.composite_hash = ?
    LIMIT 1
  `).get(compositeHash) as ImageTagRecord | null;
}

function buildTargetFromRecord(
  record: ImageTagRecord,
  compositeHash: string,
  filePath: string,
  missingFileError: string,
): { target: TaggingTarget } | { failure: FailedTaggingResult } {
  const imagePath = resolveUploadsPath(filePath);

  if (!fs.existsSync(imagePath)) {
    return { failure: createFailedTaggingResult(compositeHash, missingFileError) };
  }

  return {
    target: {
      compositeHash,
      imagePath,
      mimeType: record.file_mime_type || record.mime_type,
    },
  };
}

function resolveHashTaggingTarget(
  compositeHash: string,
  errors: {
    notFound: string;
    noActiveFile: string;
    missingFile: string;
  },
): { target: TaggingTarget } | { failure: FailedTaggingResult } {
  const imageData = queryActiveImageRecord(compositeHash);

  if (!imageData) {
    return { failure: createFailedTaggingResult(compositeHash, errors.notFound) };
  }

  if (!imageData.original_file_path) {
    return { failure: createFailedTaggingResult(compositeHash, errors.noActiveFile) };
  }

  return buildTargetFromRecord(imageData, compositeHash, imageData.original_file_path, errors.missingFile);
}

function resolveRecordTaggingTarget(
  image: ImageTagRecord,
  noFilePathError: string,
  missingFileError: string,
): { target: TaggingTarget } | { failure: FailedTaggingResult } {
  const compositeHash = image.composite_hash || image.id || '';
  const filePath = image.original_file_path || image.file_path;

  if (!filePath) {
    return { failure: createFailedTaggingResult(compositeHash, noFilePathError) };
  }

  return buildTargetFromRecord(image, compositeHash, filePath, missingFileError);
}

/** The enabled models whose tags are not saved; a saved failure counts as missing. */
export function missingTasks(autoTags: string | null): TaggingTasks {
  const saved = AutoTagsComposeService.parse(autoTags) as { tagger?: { status?: string }; kaloscope?: { status?: string } };
  return {
    tagger: !AutoTagsComposeService.hasTagger(autoTags) || saved.tagger?.status === 'failed',
    kaloscope: settingsService.loadSettings().kaloscope.enabled
      && (!AutoTagsComposeService.hasKaloscope(autoTags) || saved.kaloscope?.status === 'failed'),
  };
}

export function taggingTasks(autoTags: string | null, mode: TaggingMode): TaggingTasks {
  const missing = missingTasks(autoTags);
  return mode === 'missing' && (missing.tagger || missing.kaloscope)
    ? missing
    : { tagger: true, kaloscope: settingsService.loadSettings().kaloscope.enabled };
}

/** The tagger and/or Kaloscope over one file in one worker request. Kaloscope failing beside the tagger is only logged. */
export async function analyzeTags(
  target: Pick<TaggingTarget, 'imagePath' | 'mimeType'>,
  tasks: TaggingTasks,
  logPrefix: string,
  options: AnalyzeOptions = {},
): Promise<TagAnalysis> {
  const isVideo = ImageTaggerService.isVideoFile(target.imagePath, target.mimeType);
  if (options.verboseResult && isVideo) {
    logger.debug('[ImageTag] Detected video file, extracting frames...');
  }

  const analysis = await imageTaggerService.analyze(target.imagePath, isVideo, tasks, { priority: options.priority, onPhase: options.onPhase });
  const kaloscopeResult = analysis.kaloscope;
  const style = kaloscopeResult?.success ? kaloscopeResult.style : undefined;
  if (!tasks.tagger) {
    return kaloscopeResult?.success
      ? { success: true, ratingScore: undefined, style, merge: (current) => AutoTagsComposeService.mergeKaloscope(current, kaloscopeResult) }
      : { success: false, error: kaloscopeResult?.error || 'Tagging failed', error_type: kaloscopeResult?.error_type };
  }
  const taggerResult: TaggerResult = analysis.tagger ?? { success: false, error: 'Tagger returned nothing', error_type: 'WorkerError' };

  if (options.verboseResult) {
    logger.debug(`${logPrefix} Tagger result details logged to file`);
    logger.verbose(`${logPrefix} Tagger result:`, {
      success: taggerResult.success,
      hasCaption: !!taggerResult.caption,
      hasGeneral: !!taggerResult.general,
      captionLength: taggerResult.caption?.length || 0,
    });
  }

  if (!taggerResult.success) {
    return { success: false, error: taggerResult.error || 'Tagging failed', error_type: taggerResult.error_type };
  }
  return {
    success: true,
    ratingScore: await calculateRatingScore(taggerResult, logPrefix, options.logRatingScore),
    style,
    merge: (current) => buildMergedAutoTags(current, taggerResult, kaloscopeResult),
  };
}

async function calculateRatingScore(taggerResult: TaggerResult, logPrefix: string, logSuccess = false): Promise<number | null> {
  const ratingData = extractRatingData(taggerResult.rating);
  if (!ratingData) {
    return null;
  }

  try {
    const scoreResult = await RatingScoreService.calculateScore(ratingData);
    if (logSuccess) {
      logger.debug(`${logPrefix} Calculated rating_score: ${scoreResult.score}`);
    }
    return scoreResult.score;
  } catch (error) {
    logger.error(`${logPrefix} Failed to calculate rating_score:`, error);
    return null;
  }
}

type PersistOptions = Omit<AnalyzeOptions, 'onPhase'> & { includeErrorType?: boolean; mode?: TaggingMode };

/** Tag one library item, or join the run already on it. */
export function tagAndPersistTarget(
  target: TaggingTarget,
  logPrefix: string,
  options: PersistOptions = {},
): Promise<TaggingResultPayload> {
  return runMediaTagging(libraryTaggingKey(target.compositeHash), (onPhase) => runAndPersist(target, logPrefix, { ...options, onPhase }));
}

async function runAndPersist(
  target: TaggingTarget,
  logPrefix: string,
  options: PersistOptions & Pick<AnalyzeOptions, 'onPhase'>,
): Promise<TaggingResultPayload> {
  const tasks = taggingTasks(MediaMetadataModel.findByHash(target.compositeHash)?.auto_tags ?? null, options.mode ?? 'all');
  const analysis = await analyzeTags(target, tasks, logPrefix, options);

  if (!analysis.success) {
    return createFailedTaggingResult(
      target.compositeHash,
      analysis.error,
      options.includeErrorType ? analysis.error_type : undefined,
    );
  }

  const autoTagsJson = MediaMetadataModel.mergeAutoTags(target.compositeHash, current => ({
    auto_tags: analysis.merge(current),
    rating_score: analysis.ratingScore,
  }));
  if (autoTagsJson === null) return createFailedTaggingResult(target.compositeHash, 'Image not found', 'NotFound');
  if (analysis.style?.length) saveMediaStyleVector(target.compositeHash, analysis.style);
  MediaPostprocessVisibilityService.finishAutoTagging(target.compositeHash);
  if (options.verboseResult) {
    logger.debug(`${logPrefix} Formatted JSON length: ${autoTagsJson?.length || 0}`);
    if (autoTagsJson) {
      logger.verbose(`${logPrefix} Formatted JSON preview: ${autoTagsJson.substring(0, 100)}`);
    }
  }

  return {
    composite_hash: target.compositeHash,
    success: true,
    auto_tags: autoTagsJson ? JSON.parse(autoTagsJson) : null,
  };
}

export async function processHashTaggingItem(
  compositeHash: string,
  logPrefix: string,
  options: PersistOptions = {},
): Promise<TaggingResultPayload> {
  const resolved = resolveHashTaggingTarget(compositeHash, {
    notFound: 'Image not found',
    noActiveFile: 'No active file found',
    missingFile: 'Image file not found',
  });

  if ('failure' in resolved) {
    return resolved.failure;
  }

  return await tagAndPersistTarget(resolved.target, logPrefix, options);
}

export async function processRecordTaggingItem(
  image: ImageTagRecord,
  logPrefix: string,
): Promise<TaggingResultPayload> {
  const resolved = resolveRecordTaggingTarget(image, 'No file path available', 'Image file not found');

  if ('failure' in resolved) {
    return resolved.failure;
  }

  return await tagAndPersistTarget(resolved.target, logPrefix);
}

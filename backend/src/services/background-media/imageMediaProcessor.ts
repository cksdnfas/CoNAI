import path from 'path';
import type { Sharp } from 'sharp';
import { recordPixelHash, resolveImageIdentity } from '../imageIdentityService';
import { db } from '../../database/init';
import { ThumbnailGenerator } from '../../utils/thumbnailGenerator';
import { ImageSimilarityService } from '../imageSimilarity';
import { MediaImageFeaturesModel } from '../../models/Image/MediaImageFeaturesModel';
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel';
import { MediaPostprocessVisibilityService } from '../mediaPostprocessVisibilityService';
import { MediaPostprocessCoordinator } from './mediaPostprocessCoordinator';
import {
  findExistingMediaMetadataSummary,
  isUnsupportedImageFormatError,
  linkMediaFileToHash,
  markFileAsProcessingFailed,
  shouldBackfillDuplicateMetadata,
  type ExistingMediaMetadataSummary,
} from './mediaProcessingSupport';
import {
  completedFileProcessing,
  completedStage,
  failedStage,
  stoppedFileProcessing,
  type MediaFileProcessingResult,
  type MediaProcessingStageResult,
  type ProcessFileOptions,
  type UnhashedMediaFile,
} from './mediaProcessingTypes';

/** File-level image hash, dedupe, metadata-row, thumbnail, and postprocess pipeline. */
export class ImageMediaProcessor {
  private static async decodeImage(file: UnhashedMediaFile, sourceImage: Sharp, stages: MediaProcessingStageResult[]) {
    let generated: Awaited<ReturnType<typeof ImageSimilarityService.generateImageHashes>>;
    try {
      // The colour histogram is only needed for a new row; a duplicate stops before it is decoded.
      generated = await ImageSimilarityService.generateImageHashes(
        file.original_file_path,
        sourceImage,
      );
      stages.push(completedStage('image-hash'));
    } catch (error) {
      if (isUnsupportedImageFormatError(error)) {
        markFileAsProcessingFailed(file.id, file.original_file_path, 'unsupported image format');
        return stoppedFileProcessing(
          failedStage('image-hash', 'unsupported image format', false),
          stages,
          { cause: error },
        );
      }

      return stoppedFileProcessing(failedStage('image-hash', error, true), stages, { cause: error });
    }

    const { metadata: imageInfo } = generated;
    // Identity is pixel-exact; the perceptual hashes stay on the row for similarity search.
    let identity: Awaited<ReturnType<typeof resolveImageIdentity>>;
    try {
      identity = await resolveImageIdentity({
        filePath: file.original_file_path,
        perceptualCompositeHash: generated.hashes.compositeHash,
        source: sourceImage,
      });
    } catch (error) {
      return stoppedFileProcessing(failedStage('image-hash', error, true), stages, { cause: error });
    }
    const hashes = { ...generated.hashes, compositeHash: identity.compositeHash };
    let existing;
    try {
      existing = findExistingMediaMetadataSummary(hashes.compositeHash);
    } catch (error) {
      return stoppedFileProcessing(failedStage('duplicate-link', error, true), stages, {
        compositeHash: hashes.compositeHash,
        cause: error,
      });
    }

    if (existing) return { hashes, identity, existing };

    try {
      // Thumbnail creation may still need to clone the source after the histogram fails.
      const [thumbnail, histogram] = await Promise.allSettled([
        ThumbnailGenerator.generateThumbnail(
          file.original_file_path,
          hashes.compositeHash,
          sourceImage,
        ),
        ImageSimilarityService.generateColorHistogram(file.original_file_path, sourceImage),
      ]);
      if (thumbnail.status === 'rejected') throw thumbnail.reason;
      if (histogram.status === 'rejected') throw histogram.reason;
      stages.push(completedStage('thumbnail'));
      return { hashes, identity, imageInfo, thumbnailPath: thumbnail.value, colorHistogram: histogram.value };
    } catch (error) {
      return stoppedFileProcessing(failedStage('thumbnail', error, true), stages, {
        compositeHash: hashes.compositeHash,
        cause: error,
      });
    }
  }

  static async process(
    file: UnhashedMediaFile,
    options: ProcessFileOptions = {},
    fileSize?: number,
  ): Promise<MediaFileProcessingResult> {
    const fileName = path.basename(file.original_file_path);
    const stages: MediaProcessingStageResult[] = [];
    let sourceImage: Sharp;
    try {
      sourceImage = await ImageSimilarityService.createSharedSourceImage(file.original_file_path, fileSize);
    } catch (error) {
      return stoppedFileProcessing(failedStage('image-hash', error, true), stages, { cause: error });
    }

    let decoded;
    try {
      decoded = await this.decodeImage(file, sourceImage, stages);
    } finally {
      sourceImage.destroy();
    }
    if ('status' in decoded) return decoded;
    const { hashes, identity, existing } = decoded;
    if (existing) {
      return this.linkToExistingMedia(file, hashes.compositeHash, identity.pixelHash, existing, stages, options);
    }

    const { imageInfo, thumbnailPath, colorHistogram } = decoded;
    let conflicting: ExistingMediaMetadataSummary | undefined;
    try {
      conflicting = db.transaction(() => {
        const admitted = MediaMetadataModel.admit(hashes.compositeHash, {
          perceptual_hash: hashes.perceptualHash,
          dhash: hashes.dHash,
          ahash: hashes.aHash,
          width: imageInfo.width,
          height: imageInfo.height,
          thumbnail_path: thumbnailPath,
          postprocess_status: 'pending',
          metadata_extraction_status: 'pending',
        });
        if (!admitted) return findExistingMediaMetadataSummary(hashes.compositeHash);
        MediaImageFeaturesModel.setHistogram(hashes.compositeHash, colorHistogram);
        return undefined;
      })();
      if (!conflicting) {
        recordPixelHash(hashes.compositeHash, identity.pixelHash);
        stages.push(completedStage('metadata-row'));
      }
    } catch (error) {
      return stoppedFileProcessing(failedStage('metadata-row', error, true), stages, {
        compositeHash: hashes.compositeHash,
        cause: error,
      });
    }
    if (conflicting) {
      // Another ingest path registered the same pixels after the duplicate check above (e.g. the
      // background batch processing this same row while the thumbnail was built): reuse it like any duplicate.
      return this.linkToExistingMedia(file, hashes.compositeHash, identity.pixelHash, conflicting, stages, options);
    }

    try {
      MediaPostprocessVisibilityService.markPending(hashes.compositeHash);
      stages.push(completedStage('visibility'));
    } catch (error) {
      return stoppedFileProcessing(failedStage('visibility', error, true), stages, {
        compositeHash: hashes.compositeHash,
        cause: error,
      });
    }

    try {
      linkMediaFileToHash(file.id, hashes.compositeHash);
      stages.push(completedStage('file-link'));
    } catch (error) {
      return stoppedFileProcessing(failedStage('file-link', error, true), stages, {
        compositeHash: hashes.compositeHash,
        cause: error,
      });
    }

    // Auto-collection runs once, after metadata extraction (BackgroundQueueService.extractAndPersistMetadata), where
    // every condition — prompts and model included — can match; running it here as well only repeated the work.
    if (options.metadataMode !== 'background') {
      stages.push(await MediaPostprocessCoordinator.processApiGenerationGroupAssignment(hashes.compositeHash));
    }
    stages.push(await MediaPostprocessCoordinator.extractMetadataForProcessedMedia(
      file.original_file_path,
      hashes.compositeHash,
      fileName,
      options,
    ));

    console.log(`  ✨ Processed image: ${fileName}`);
    return completedFileProcessing(hashes.compositeHash, false, stages);
  }

  private static async linkToExistingMedia(
    file: UnhashedMediaFile,
    compositeHash: string,
    pixelHash: string,
    existing: ExistingMediaMetadataSummary,
    stages: MediaProcessingStageResult[],
    options: ProcessFileOptions,
  ): Promise<MediaFileProcessingResult> {
    const fileName = path.basename(file.original_file_path);
    let linkedByOtherWriter: boolean;
    try {
      // The writer that inserted the row links its file in the same synchronous step and runs that
      // file's extraction itself; backfilling this same row again would extract and count prompts twice.
      linkedByOtherWriter = (db.prepare('SELECT composite_hash FROM image_files WHERE id = ?')
        .get(file.id) as { composite_hash: string | null } | undefined)?.composite_hash === compositeHash;
      linkMediaFileToHash(file.id, compositeHash);
      recordPixelHash(compositeHash, pixelHash);
      stages.push(completedStage('duplicate-link'));
    } catch (error) {
      return stoppedFileProcessing(failedStage('duplicate-link', error, true), stages, {
        compositeHash,
        duplicate: true,
        cause: error,
      });
    }

    if (!linkedByOtherWriter && shouldBackfillDuplicateMetadata(existing)) {
      stages.push(await MediaPostprocessCoordinator.extractMetadataForProcessedMedia(
        file.original_file_path,
        compositeHash,
        `duplicate backfill ${fileName}`,
        options,
      ));
    } else {
      try {
        stages.push(MediaPostprocessCoordinator.releaseVisibilityIfReady(compositeHash));
      } catch (error) {
        // The duplicate row is already linked, so the composite_hash NULL batch
        // cannot retry this stage. Preserve the partial result as terminal detail.
        return stoppedFileProcessing(failedStage('visibility', error, false), stages, {
          compositeHash,
          duplicate: true,
          cause: error,
        });
      }
    }

    stages.push(await MediaPostprocessCoordinator.processApiGenerationGroupAssignment(compositeHash));
    console.log(`  ♻️  Duplicate detected: ${fileName}`);
    return completedFileProcessing(compositeHash, true, stages);
  }
}

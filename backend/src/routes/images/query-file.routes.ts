import { GeneratedVideoOptimizationService } from '../../services/generatedVideoOptimizationService';
import { Router, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { asyncHandler } from '../../middleware/asyncHandler';
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel';
import { ImageFileModel } from '../../models/Image/ImageFileModel';
import { MediaMetadataFileQueries } from '../../models/Image/MediaMetadataFileQueries';
import { findGroupMembershipsForImageQuery } from '../../models/GroupImageQueries';
import { resolveUploadsPath } from '../../config/runtimePaths';
import { ImageSafetyService } from '../../services/imageSafetyService';
import { MediaPostprocessVisibilityService } from '../../services/mediaPostprocessVisibilityService';
import { libraryTaggingKey, mediaTaggingState } from '../../services/mediaTaggingRuns';
import { listVisibleImageApiReferenceHashes } from '../../services/imageApi/imageApiReferenceHashes';
import { parseImageApiGroundingMetadata } from '../../services/imageApi/imageApiProviders';
import { parseImageApiSvgMetadata, resolveImageApiSvgAbsolutePath } from '../../services/imageApi/imageApiSvgStore';
import { canAccessHistoryRecord } from '../generation-history/historyRouteHelpers';
import { sendSandboxedSvgAttachment } from '../generation-history/mediaRouteHandlers';
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository';
import { enrichImageWithFileView } from './utils';
import {
  BatchDownloadLimitError,
  MAX_BATCH_DOWNLOAD_FILE_COUNT,
  getActiveFileOrBlock,
  getCompositeHashOrBlock,
  getExistingActiveFilePathOrBlock,
  getMimeTypeFromFilePath,
  getVisibleMetadataOrBlock,
  pathExists,
  pipeFileToResponse,
  resolveDownloadFileForType,
  serveThumbnailOrOriginal,
  streamCacheableFile,
  streamRangeFile,
  streamBatchDownloadArchive,
  type ImageDownloadType,
} from './query-file-helpers';
import { routeParam } from '../routeParam';

const router = Router();

function parseImageDownloadType(value: unknown): ImageDownloadType {
  return value === 'thumbnail' ? 'thumbnail' : 'original';
}

async function handleTypedImageDownload(req: Request, res: Response, forcedType?: ImageDownloadType) {
  const compositeHash = getCompositeHashOrBlock(req, res);

  if (!compositeHash) {
    return;
  }

  const metadata = await getVisibleMetadataOrBlock(res, compositeHash);
  if (!metadata) {
    return;
  }

  const file = await getActiveFileOrBlock(res, compositeHash, 'Image file not found');
  if (!file) {
    return;
  }

  const downloadType = forcedType ?? parseImageDownloadType(req.query.type);
  const resolved = await resolveDownloadFileForType(compositeHash, metadata, file, downloadType);
  if (!resolved) {
    res.status(404).json({
      success: false,
      error: `Requested ${downloadType} file not found`
    });
    return;
  }

  const parsedOriginalName = path.parse(file.original_file_path);
  const filename = downloadType === 'thumbnail'
    ? `${parsedOriginalName.name || compositeHash}${resolved.extension || '.webp'}`
    : (parsedOriginalName.base || `${compositeHash}${resolved.extension || '.bin'}`);
  const encodedFilename = encodeURIComponent(filename);
  const contentType = downloadType === 'thumbnail' ? 'image/webp' : (file.mime_type || getMimeTypeFromFilePath(resolved.filePath));

  res.setHeader('Content-Disposition',
    `attachment; filename="${filename}"; filename*=UTF-8''${encodedFilename}`
  );
  res.setHeader('Content-Type', contentType);

  pipeFileToResponse(res, fs.createReadStream(resolved.filePath));
}

router.get('/:compositeHash', asyncHandler(async (req: Request, res: Response) => {
  const compositeHash = getCompositeHashOrBlock(req, res);

  if (!compositeHash) {
    return;
  }

  try {
    const image = MediaMetadataFileQueries.findByHashWithFile(compositeHash);

    if (!image) {
      const metadata = await MediaMetadataModel.findByHash(compositeHash);
      if (metadata && !MediaPostprocessVisibilityService.isReadyRecord(metadata)) {
        res.status(404).json({
          success: false,
          error: 'Metadata not found'
        });
        return;
      }

      if (metadata && ImageSafetyService.isHidden(metadata.rating_score)) {
        res.status(403).json({
          success: false,
          error: 'This image is hidden by the current safety policy'
        });
        return;
      }

      res.status(404).json({
        success: false,
        error: metadata ? 'File not found' : 'Metadata not found'
      });
      return;
    }

    const latestImageApiMeta = HistoryQueryRepository.findLatestImageApiMetadata(compositeHash);
    const referenceHashes = listVisibleImageApiReferenceHashes(latestImageApiMeta);
    const svgRecord = parseImageApiSvgMetadata(latestImageApiMeta);
    const hasSvg = Boolean(resolveImageApiSvgAbsolutePath(svgRecord));
    const grounding = parseImageApiGroundingMetadata(latestImageApiMeta);
    // The newest generation record this account may open, for its prompt and settings.
    const run = HistoryQueryRepository.findByCompositeHash(compositeHash).reverse().find((record) => canAccessHistoryRecord(req, record));
    res.json({
      success: true,
      data: {
        ...enrichImageWithFileView({ ...image, groups: findGroupMembershipsForImageQuery(compositeHash) }),
        tagging: mediaTaggingState(libraryTaggingKey(compositeHash)),
        generation_history_id: run?.id ?? null,
        graph_execution_id: run?.graph_execution_id ?? null,
        ...(referenceHashes.length > 0 ? { reference_hashes: referenceHashes } : {}),
        ...(hasSvg && svgRecord ? { svg_url: `/api/images/${compositeHash}/svg`, svg_file_name: svgRecord.file_name } : {}),
        ...(grounding ? { grounding } : {}),
      }
    });
    return;
  } catch (error) {
    console.error('Get image error:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to fetch image'
    });
    return;
  }
}));

router.get('/:compositeHash/svg', asyncHandler(async (req: Request, res: Response) => {
  const compositeHash = getCompositeHashOrBlock(req, res);
  if (!compositeHash) return;
  if (!(await getVisibleMetadataOrBlock(res, compositeHash))) return;
  const svgRecord = parseImageApiSvgMetadata(HistoryQueryRepository.findLatestImageApiMetadata(compositeHash));
  const absolutePath = resolveImageApiSvgAbsolutePath(svgRecord);
  if (!svgRecord || !absolutePath) {
    res.status(404).json({ success: false, error: 'Layered SVG not found for this image' });
    return;
  }
  sendSandboxedSvgAttachment(res, absolutePath, svgRecord.file_name);
}));

router.get('/:compositeHash/file', asyncHandler(async (req: Request, res: Response) => {
  const compositeHash = getCompositeHashOrBlock(req, res);

  if (!compositeHash) {
    return;
  }

  try {
    if (!(await getVisibleMetadataOrBlock(res, compositeHash))) {
      return;
    }

    const file = await getActiveFileOrBlock(res, compositeHash, 'File not found');

    if (!file) {
      return;
    }

    const originalPath = await getExistingActiveFilePathOrBlock(res, file, {
      missingError: 'File not found on disk',
      warnMessage: `[ImageServe] File missing on disk during raw file access: ${resolveUploadsPath(file.original_file_path)}`,
    });

    if (!originalPath) {
      return;
    }

    const mimeType = file.mime_type;

    if (mimeType && mimeType.startsWith('video/')) {
      const optimizedPath = req.query.variant === 'optimized' ? GeneratedVideoOptimizationService.getPlaybackPath(compositeHash) : null;
      if (req.query.variant === 'optimized' && !optimizedPath) {
        res.status(404).json({ success: false, error: 'Optimized video is unavailable' });
        return;
      }
      await streamRangeFile(req, res, optimizedPath || originalPath, optimizedPath ? 'video/mp4' : mimeType);
      return;
    }

    await streamCacheableFile(req, res, originalPath, mimeType);
    return;
  } catch (error) {
    console.error('File serve error:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to serve file'
    });
    return;
  }
}));

router.get('/:compositeHash/thumbnail', asyncHandler(async (req: Request, res: Response) => {
  const compositeHash = getCompositeHashOrBlock(req, res);

  if (!compositeHash) {
    return;
  }

  try {
    const metadata = await getVisibleMetadataOrBlock(res, compositeHash);

    if (!metadata) {
      return;
    }

    const file = await getActiveFileOrBlock(res, compositeHash, 'Image file not found');
    if (!file) {
      return;
    }

    await serveThumbnailOrOriginal(req, res, compositeHash, metadata, file);
    return;
  } catch (error) {
    console.error('Thumbnail error:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to serve thumbnail'
    });
    return;
  }
}));

router.post('/download/batch', asyncHandler(async (req: Request, res: Response) => {
  const compositeHashes = Array.isArray(req.body?.compositeHashes)
    ? req.body.compositeHashes.filter((value: unknown): value is string => typeof value === 'string')
    : [];
  const downloadType = parseImageDownloadType(req.body?.type);

  const uniqueHashes = Array.from(new Set<string>(compositeHashes)).filter((hash: string) => hash.length === 48 || hash.length === 32);

  if (uniqueHashes.length === 0) {
    return res.status(400).json({
      success: false,
      error: 'No valid composite hashes provided'
    });
  }

  if (uniqueHashes.length > MAX_BATCH_DOWNLOAD_FILE_COUNT) {
    return res.status(413).json({
      success: false,
      error: `Batch download is limited to ${MAX_BATCH_DOWNLOAD_FILE_COUNT} files`
    });
  }

  try {
    const streamed = await streamBatchDownloadArchive(res, uniqueHashes, downloadType);

    if (!streamed) {
      return res.status(404).json({
        success: false,
        error: `No downloadable ${downloadType} files were found`
      });
    }

    return;
  } catch (error) {
    if (res.headersSent) {
      res.end();
      return;
    }
    if (error instanceof BatchDownloadLimitError) {
      return res.status(413).json({
        success: false,
        error: error.message
      });
    }

    console.error('Batch download error:', error);
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to create download archive'
    });
  }
}));

router.get('/:compositeHash/download', asyncHandler(async (req: Request, res: Response) => {
  try {
    await handleTypedImageDownload(req, res);
    return;
  } catch (error) {
    console.error('Typed download error:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to download image'
    });
    return;
  }
}));

router.get('/:compositeHash/download/original', asyncHandler(async (req: Request, res: Response) => {
  try {
    await handleTypedImageDownload(req, res, 'original');
    return;
  } catch (error) {
    console.error('Original download error:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to download original image'
    });
    return;
  }
}));

router.get('/by-path/:encodedPath', asyncHandler(async (req: Request, res: Response) => {
  const encodedPath = routeParam(req.params.encodedPath);

  try {
    const filePath = decodeURIComponent(encodedPath);
    const fileRecord = ImageFileModel.findByPath(filePath);
    // Path fallback is only for known active library files, never arbitrary server or private-store paths.
    if (!fileRecord || fileRecord.file_status !== 'active') {
      return res.status(404).json({ success: false, error: 'File not found' });
    }

    if (fileRecord?.file_status === 'active' && fileRecord.composite_hash) {
      const metadata = await MediaMetadataModel.findByHash(fileRecord.composite_hash);
      if (metadata && !MediaPostprocessVisibilityService.isReadyRecord(metadata)) {
        return res.status(404).json({
          success: false,
          error: 'File not found'
        });
      }

      if (metadata && ImageSafetyService.isHidden(metadata.rating_score)) {
        return res.status(403).json({
          success: false,
          error: 'This image is hidden by the current safety policy'
        });
      }
    }

    const resolvedPath = resolveUploadsPath(filePath);
    if (!await pathExists(resolvedPath)) {
      return res.status(404).json({
        success: false,
        error: 'File not found'
      });
    }

    res.setHeader('Content-Type', getMimeTypeFromFilePath(filePath));
    res.setHeader('Cache-Control', 'private, no-cache');

    pipeFileToResponse(res, fs.createReadStream(resolvedPath));
    return;
  } catch (error) {
    console.error('Path-based image error:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to serve image'
    });
    return;
  }
}));

router.get('/placeholder', asyncHandler(async (req: Request, res: Response) => {
  try {
    const placeholderPath = resolveUploadsPath('placeholder-image.svg');

    if (!await pathExists(placeholderPath)) {
      return res.status(404).json({
        success: false,
        error: 'Placeholder image not found'
      });
    }

    res.setHeader('Content-Type', 'image/svg+xml');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    pipeFileToResponse(res, fs.createReadStream(placeholderPath));
    return;
  } catch (error) {
    console.error('Placeholder image error:', error);
    res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : 'Failed to serve placeholder image'
    });
    return;
  }
}));

export { router as queryFileRoutes };

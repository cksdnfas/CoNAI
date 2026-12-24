import path from 'path';
import fs from 'fs';
import sharp from 'sharp';
import { ImageMetadataWriteService, type ImageOutputFormat } from '../services/imageMetadataWriteService';
import type { AIMetadata } from '../services/metadata/types';
import { fitImageToPixelLimit, type ServiceType } from '@conai/shared';
import { runtimePaths } from '../config/runtimePaths';
import { getDateFolder, normalizeRelativePath } from './mediaStoragePaths';
import { exclusiveWrites, writeMediaFileWithUniqueName } from './mediaFileNames';
import { toWindowsLongPathIfNeeded } from './pathResolver';
import { moveFileWithoutReplacing } from './recycleBin';

export type GeneratedImageSaveOptions = {
  format?: 'original' | ImageOutputFormat;
  quality?: number;
  resizeEnabled?: boolean;
  /** Total pixel budget (width × height) when resizeEnabled. */
  maxPixels?: number;
  sourcePathForMetadata?: string;
  sourceMimeType?: string;
  /** Embedded source name for metadata only; never the stored name. */
  originalFileName?: string;
  /**
   * Stored name the user typed on the generation screen (no extension). Replaces the generated-name pattern; the
   * collision pattern still keeps it unique in the folder. Missing or blank: the generated-name pattern.
   */
  fileName?: string;
  metadataPatch?: Partial<AIMetadata>;
  /** Server-only integrity check, after final encoding/write and before library registration. */
  verifySavedFile?: (absolutePath: string) => Promise<void>;
};

/**
 * API 생성 이미지 파일 저장 유틸리티
 * 업로드 페이지와 동일한 파일 저장 로직 사용
 */
type SavedGeneratedMedia = {
  originalPath: string;
  fileSize: number;
  width: number;
  height: number;
  mimeType?: string;
};

export class FileSaver {
  /** Narrow a requested or Sharp-detected format to one the saver writes; anything else is null. */
  private static toOutputFormat(format: string | undefined): ImageOutputFormat | null {
    // The format becomes the file extension; queued payloads are untyped JSON, so only known formats pass.
    return format === 'png' || format === 'jpeg' || format === 'webp' ? format : null;
  }

  private static resolveMimeTypeFromPath(filePath: string): string {
    const extension = path.extname(filePath).toLowerCase();

    switch (extension) {
      case '.jpg':
      case '.jpeg':
        return 'image/jpeg';
      case '.png':
        return 'image/png';
      case '.webp':
        return 'image/webp';
      case '.gif':
        return 'image/gif';
      case '.mp4':
        return 'video/mp4';
      case '.webm':
        return 'video/webm';
      case '.mov':
        return 'video/quicktime';
      case '.mkv':
        return 'video/x-matroska';
      case '.avi':
        return 'video/x-msvideo';
      default:
        return 'application/octet-stream';
    }
  }

  private static isStaticImageMimeType(mimeType: string): boolean {
    return mimeType.startsWith('image/') && mimeType !== 'image/gif';
  }

  private static buildImageMimeType(format: ImageOutputFormat): string {
    if (format === 'jpeg') {
      return 'image/jpeg';
    }

    return `image/${format}`;
  }

  /**
   * API 생성 이미지를 uploads/API/images/YYYY-MM-DD/ 폴더에 저장
   *
   * @param imageBuffer - 이미지 버퍼
   * @param serviceType - 서비스 타입 ('comfyui' | 'novelai' | 'codex')
   * @returns 저장된 파일 정보
   */
  static async saveGeneratedImage(
    imageBuffer: Buffer,
    serviceType: ServiceType,
    options?: GeneratedImageSaveOptions,
  ): Promise<SavedGeneratedMedia> {
    return this.saveStaticImage(imageBuffer, serviceType, options);
  }

  private static async saveStaticImage(
    input: Buffer | string,
    serviceType: ServiceType,
    options?: GeneratedImageSaveOptions,
  ): Promise<SavedGeneratedMedia> {
    try {
      const dateFolder = getDateFolder();
      const dateFolderPath = path.join(runtimePaths.uploadsDir, 'API', 'images', dateFolder);

      await fs.promises.mkdir(dateFolderPath, { recursive: true });

      const source = await sharp(typeof input === 'string' ? toWindowsLongPathIfNeeded(input) : input).metadata();
      const sourceFormat = this.toOutputFormat(source.format);
      const requestedFormat = this.toOutputFormat(options?.format);
      const resizes = options?.resizeEnabled === true
        && typeof options.maxPixels === 'number' && Number.isFinite(options.maxPixels)
        && (source.width ?? 0) * (source.height ?? 0) > options.maxPixels;
      const targetSize = resizes && source.width && source.height && options?.maxPixels
        ? fitImageToPixelLimit(source.width, source.height, options.maxPixels)
        : { width: source.width ?? 0, height: source.height ?? 0 };
      // 'original' (or no format) keeps the source's own format; libwebp caps dimensions at 16383px (8K wide/tall ratios exceed it).
      const desiredFormat = requestedFormat ?? sourceFormat ?? 'png';
      const outputFormat: ImageOutputFormat = desiredFormat === 'webp' && Math.max(targetSize.width, targetSize.height) > 16383
        ? (sourceFormat === 'jpeg' && !source.hasAlpha ? 'jpeg' : 'png')
        : desiredFormat;
      const outputExtension = outputFormat === 'jpeg' ? 'jpg' : outputFormat;
      const naming = { directory: dateFolderPath, extension: outputExtension, kind: 'generated' as const, requestedName: options?.fileName, engine: serviceType };
      let fullPath: string;

      // Keep the original bytes and metadata when nothing would change. An explicit jpeg/webp request is
      // still re-encoded at its quality even if the source already has that format; only png is lossless.
      const keepsSourceEncoding = outputFormat === sourceFormat && (requestedFormat === null || requestedFormat === 'png');
      const needsTransform = !keepsSourceEncoding || resizes || options?.metadataPatch !== undefined;

      let output = input;
      let width = source.width || 0;
      let height = source.height || 0;

      if (needsTransform) {
        const imageBuffer = typeof input === 'string' ? await fs.promises.readFile(input) : input;
        const rewritten = await ImageMetadataWriteService.writeBufferAsFormatBuffer(imageBuffer, {
          format: outputFormat,
          quality: options?.quality,
          sourcePathForMetadata: options?.sourcePathForMetadata,
          // In-memory results (NovelAI) have no source file; their AI metadata is read from their own bytes.
          inputFormatForMetadata: sourceFormat ?? undefined,
          originalFileName: options?.originalFileName,
          mimeType: options?.sourceMimeType,
          metadataPatch: options?.metadataPatch,
          maxPixels: options?.resizeEnabled ? options.maxPixels : undefined,
        });

        output = rewritten.buffer;
        width = rewritten.info.width || 0;
        height = rewritten.info.height || 0;
      }

      if (options?.verifySavedFile) {
        // Never expose unverified output to the recursive uploads watcher.
        const relativeTemp = path.relative(runtimePaths.uploadsDir, runtimePaths.tempDir);
        if (relativeTemp !== '..' && !relativeTemp.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeTemp)) {
          throw new Error('Verified image staging must be outside the uploads directory');
        }
        await fs.promises.mkdir(runtimePaths.tempDir, { recursive: true });
        const stagingDirectory = await fs.promises.mkdtemp(path.join(runtimePaths.tempDir, 'verified-image-'));
        try {
          const stagedPath = path.join(stagingDirectory, `output.${outputExtension}`);
          if (typeof output === 'string') await fs.promises.copyFile(output, stagedPath);
          else await fs.promises.writeFile(stagedPath, output);
          await options.verifySavedFile(stagedPath);
          // The name is chosen only now, and the move never replaces a file that took it meanwhile. Temp and uploads
          // can sit on different volumes (configured data paths, Docker mounts): the move copies when it can't link.
          fullPath = await writeMediaFileWithUniqueName(naming, (target) => moveFileWithoutReplacing(stagedPath, target));
        } finally {
          await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
        }
      } else {
        fullPath = await writeMediaFileWithUniqueName(naming,
          typeof output === 'string' ? exclusiveWrites.copy(output) : exclusiveWrites.bytes(output));
      }

      const stats = await fs.promises.stat(fullPath);
      const relativePath = normalizeRelativePath(fullPath, runtimePaths.uploadsDir);

      return {
        originalPath: relativePath,
        fileSize: stats.size,
        width,
        height,
        mimeType: this.buildImageMimeType(outputFormat),
      };
    } catch (error) {
      console.error(`[FileSaver] ${serviceType} 이미지 저장 실패:`, error);
      throw new Error(`Failed to save generated image: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  /**
   * API 생성 결과 파일을 media 종류에 맞게 저장한다.
   * 정적 이미지는 저장 옵션을 적용하고 비디오는 원본을 먼저 보존한다.
   */
  static async saveGeneratedFile(
    sourceFilePath: string,
    serviceType: ServiceType,
    options?: GeneratedImageSaveOptions,
  ): Promise<SavedGeneratedMedia> {
    const sourceMimeType = (options?.sourceMimeType || this.resolveMimeTypeFromPath(sourceFilePath)).toLowerCase();

    if (this.isStaticImageMimeType(sourceMimeType)) {
      return this.saveStaticImage(sourceFilePath, serviceType, {
        ...options,
        sourcePathForMetadata: options?.sourcePathForMetadata || sourceFilePath,
        sourceMimeType,
        originalFileName: options?.originalFileName || path.basename(sourceFilePath),
      });
    }

    try {
      const dateFolder = getDateFolder();
      const targetDir = path.join(runtimePaths.uploadsDir, 'videos', 'API', dateFolder);
      await fs.promises.mkdir(targetDir, { recursive: true });

      const sourceExtension = path.extname(sourceFilePath) || '.bin';
      // Register and preview the original; optimization produces a separate background derivative.
      const finalPath = await writeMediaFileWithUniqueName(
        { directory: targetDir, extension: sourceExtension, kind: 'generated', requestedName: options?.fileName, engine: serviceType },
        exclusiveWrites.copy(sourceFilePath),
      );
      const finalMimeType = sourceMimeType;

      const stats = await fs.promises.stat(finalPath);
      const relativePath = normalizeRelativePath(finalPath, runtimePaths.uploadsDir);

      return {
        originalPath: relativePath,
        fileSize: stats.size,
        width: 0,
        height: 0,
        mimeType: finalMimeType,
      };
    } catch (error) {
      console.error(`[FileSaver] ${serviceType} media 저장 실패:`, error);
      throw new Error(`Failed to save generated media: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }
}

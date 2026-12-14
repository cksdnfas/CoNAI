import fs from 'fs';
import path from 'path';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { ImageFileModel } from '../models/Image/ImageFileModel';
import { HistoryQueryRepository } from '../repositories/history/HistoryQueryRepository';
import { HistoryCommandService } from './historyCommandService';
import { PromptCollectionService } from './promptCollectionService';
import { settingsService } from './settingsService';
import { deleteFile as recycleBinDeleteFile, recordLibraryRestoreData, recordRecycleBinCompanions, moveFileWithoutReplacing, forgetRecycleBinOrigins } from '../utils/recycleBin';
import { resolveUploadsPath } from '../config/runtimePaths';
import { db } from '../database/init';
import { ImageStatsModel } from '../models/Image/ImageStatsModel';
import { resolveThumbnailAbsolutePath } from '../utils/thumbnailGenerator';
import type { ImageMetadataRecord, ImageFileRecord } from '../types/image';
import type { GenerationHistoryRecord } from '../types/generationHistory';
import { QueryCacheService } from './QueryCacheService';
import { MediaImageFeaturesModel } from '../models/Image/MediaImageFeaturesModel';
import { GeneratedVideoOptimizationService } from './generatedVideoOptimizationService';
import { EmoticonService } from './emoticonService';
import { canConfirmMissingFiles } from './watchedFilePresence';
import { deleteImageApiSvg } from './imageApi/imageApiSvgStore';

interface RestorableImageModel {
  model_hash: string;
  model_role: string;
  weight: number | null;
  civitai_checked: number;
  civitai_failed: number;
  checked_at: string | null;
  created_at: string;
}

interface RestorableVideoOptimization {
  source_path: string;
  source_size: number;
  source_mtime: number;
  crf: number;
  audio_bitrate: number;
  status: string;
  output_path: string | null;
  attempts: number;
  lease_until: number;
  last_error: string | null;
}

/** The optimization state that rebuilds a playback copy which no longer exists. */
function asRebuildableOptimization(optimization: RestorableVideoOptimization): RestorableVideoOptimization {
  return { ...optimization, status: 'pending', output_path: null, attempts: 0, lease_until: 0, last_error: null };
}

interface LibraryRestoreData {
  metadata: ImageMetadataRecord;
  file: ImageFileRecord;
  groups: Array<{ group_id: number; added_date: string; order_index: number; collection_type: string; auto_collected_date: string | null; emote_keywords?: string | null }>;
  folderGroups: Array<{ group_id: number; added_date: string }>;
  /** Optional for entries created before side-table snapshots were supported. The BLOB is encoded losslessly. */
  colorHistogram?: string | null;
  models?: RestorableImageModel[];
  videoOptimization?: RestorableVideoOptimization | null;
  /** Generation-history rows the deletion removed (absent in older entries); rows no longer present come back on restore. */
  history?: GenerationHistoryRecord[];
}

/** Everything a restore of one file of a hash needs besides that file's own row. */
type LibrarySnapshot = Omit<LibraryRestoreData, 'file'>;

/**
 * 통합 삭제 서비스
 *
 * 모든 삭제 작업을 처리하는 중앙 집중형 서비스
 * - composite_hash 중복 검사
 * - RecycleBin 처리
 * - 일관된 에러 핸들링
 */
export class DeletionService {
  /** A disconnected drive must not turn an apparent deletion into an irreversible metadata-only deletion. */
  private static async resolveDeleteTarget(filePath: string, folderId?: number): Promise<string | undefined> {
    const absolutePath = resolveUploadsPath(filePath);
    try {
      await fs.promises.access(absolutePath);
      return absolutePath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (folderId !== undefined) {
        const folder = db.prepare('SELECT folder_path FROM watched_folders WHERE id = ?').pluck().get(folderId) as string | undefined;
        if (!folder || !await canConfirmMissingFiles(folder)) throw new Error('감시 폴더에 접근할 수 없어. 연결을 확인한 뒤 다시 삭제해줘.');
      }
      console.warn(`⚠️ File not found (skipping): ${absolutePath}`);
      return undefined;
    }
  }

  /**
   * Remove a thumbnail for good. Thumbnails are temp-relative (not uploads-relative) and regenerable, so they never
   * go to the RecycleBin.
   */
  private static async deleteThumbnailFile(thumbnailPath: string): Promise<void> {
    const absolutePath = resolveThumbnailAbsolutePath(thumbnailPath);
    if (!absolutePath) {
      console.warn(`⚠️ Thumbnail path outside the temp dir (skipping): ${thumbnailPath}`);
      return;
    }

    try {
      await fs.promises.unlink(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }

  /**
   * Delete one media row and every image_files row that points at it, in one transaction. The image_files FK is
   * ON DELETE SET NULL, so deleting only the metadata would leave active file rows with a NULL hash behind.
   */
  private static deleteMetadataWithFiles(compositeHash: string, originalFiles?: readonly ImageFileRecord[]): boolean {
    const deleted = db.transaction(() => {
      if (originalFiles) {
        const before = new Map(originalFiles.map(file => [file.id, file]));
        for (const file of ImageFileModel.findActiveByHash(compositeHash)) {
          const seen = before.get(file.id);
          if (!seen || seen.original_file_path !== file.original_file_path || seen.file_size !== file.file_size || seen.file_modified_date !== file.file_modified_date) {
            throw new Error('삭제 중 파일 등록이 바뀌었어. 목록을 새로고침한 뒤 다시 시도해줘.');
          }
        }
      }
      db.prepare('DELETE FROM image_files WHERE composite_hash = ?').run(compositeHash);
      return db.prepare('DELETE FROM media_metadata WHERE composite_hash = ?').run(compositeHash).changes > 0;
    }).immediate();

    if (deleted) {
      ImageStatsModel.invalidateAutoTagStatsCache();
    }

    return deleted;
  }

  /**
   * 프롬프트 수집 정리
   *
   * @param prompt - 정프롬프트
   * @param negativePrompt - 네거티브 프롬프트
   */
  private static async cleanupPromptCollection(
    prompt: string | null,
    negativePrompt: string | null,
    characterPromptText: string | null = null,
    autoTags: string | null = null,
  ): Promise<void> {
    try {
      console.log('🔍 Removing prompts from collection...');
      await PromptCollectionService.removeFromImage(prompt, negativePrompt, characterPromptText, autoTags);
      console.log('✅ Prompts removed from collection successfully');
    } catch (error) {
      console.warn('⚠️ Failed to remove prompts from collection (non-critical):', error);
    }
  }

  private static findVideoOptimization(compositeHash: string): RestorableVideoOptimization | undefined {
    return db.prepare(`SELECT source_path, source_size, source_mtime, crf, audio_bitrate, status, output_path, attempts, lease_until, last_error
      FROM generated_video_optimizations WHERE composite_hash = ?`).get(compositeHash) as RestorableVideoOptimization | undefined;
  }

  /** Remove generation-history rows linked to a hash and keep log wording consistent. */
  private static cleanupGenerationHistoryForHash(compositeHash: string, orphaned = false): number {
    const deletedHistoryCount = HistoryCommandService.deleteByCompositeHash(compositeHash);
    if (deletedHistoryCount > 0) {
      const label = orphaned ? 'orphaned generation history record(s) for' : 'generation history record(s) linked to';
      console.log(`🧹 Removed ${deletedHistoryCount} ${label} ${compositeHash}`);
    }

    return deletedHistoryCount;
  }

  /** Read while the hash is still in the library; shared by hash and per-file deletions. */
  private static readLibrarySnapshot(metadata: ImageMetadataRecord, history: GenerationHistoryRecord[]): LibrarySnapshot {
    const hash = metadata.composite_hash;
    return {
      metadata,
      groups: db.prepare('SELECT group_id, added_date, order_index, collection_type, auto_collected_date, emote_keywords FROM image_groups WHERE composite_hash = ?').all(hash) as LibraryRestoreData['groups'],
      folderGroups: db.prepare('SELECT group_id, added_date FROM auto_folder_group_images WHERE composite_hash = ?').all(hash) as LibraryRestoreData['folderGroups'],
      colorHistogram: MediaImageFeaturesModel.getHistogram(hash)?.toString('base64') ?? null,
      models: db.prepare('SELECT model_hash, model_role, weight, civitai_checked, civitai_failed, checked_at, created_at FROM image_models WHERE composite_hash = ?').all(hash) as RestorableImageModel[],
      videoOptimization: this.findVideoOptimization(hash),
      history,
    };
  }

  private static recordRestoreData(name: string, snapshot: LibrarySnapshot, file: ImageFileRecord, videoOptimization = snapshot.videoOptimization): void {
    recordLibraryRestoreData(name, JSON.stringify({ ...snapshot, file, videoOptimization } satisfies LibraryRestoreData));
  }

  /**
   * Sidecar SVGs of removed history rows follow their media: into the bin as companions of every entry the deletion
   * created (restored with them), or deleted. Each run keeps its SVG (a unique file) on its first row only, so no
   * surviving row shares it. The media is already gone, so failures only warn.
   */
  private static async removeHistorySidecars(history: readonly GenerationHistoryRecord[], useRecycleBin: boolean, primaries: readonly string[]): Promise<void> {
    const companions: string[] = [];
    for (const row of history) {
      try {
        const name = await deleteImageApiSvg(row.metadata, useRecycleBin);
        if (name) companions.push(name);
      } catch (error) {
        console.warn(`⚠️ Failed to remove the sidecar SVG of generation history ${row.id}:`, error);
      }
    }
    if (companions.length === 0) return;
    for (const primary of primaries) {
      try {
        recordRecycleBinCompanions(primary, companions);
      } catch (error) {
        console.warn(`⚠️ Could not link sidecar SVGs to RecycleBin entry ${primary}:`, error);
      }
    }
  }

  /**
   * 이미지/비디오 삭제
   *
   * - 연결된 원본 파일은 모두 RecycleBin(또는 즉시 삭제) 처리
   * - image_files / media_metadata 관련 DB 레코드는 함께 정리
   *
   * @param compositeHash - 삭제할 composite_hash (이미지: 48자, 비디오: 32자)
   * @returns 삭제 성공 여부
   */
  static async deleteImage(compositeHash: string): Promise<boolean> {
    await this.deleteImageWithRestoreEntries(compositeHash);
    return true;
  }

  /** Return only the exact files moved by this request; permanent/missing files have no undo entry. */
  static async deleteImageWithRestoreEntries(compositeHash: string): Promise<string[]> {
    console.log(`🔍 Starting deleteImage for: ${compositeHash}`);

    // 1. composite_hash 검증 (이미지: 48자, 비디오: 32자)
    if (!compositeHash || (compositeHash.length !== 48 && compositeHash.length !== 32)) {
      throw new Error('Invalid composite hash');
    }

    // 2. 메타데이터 조회
    const metadata = MediaMetadataModel.findByHash(compositeHash);
    if (!metadata) {
      // ✅ Idempotent: Already deleted images return success instead of error
      console.warn(`⚠️ Image already deleted or not found: ${compositeHash}`);
      const orphanedHistory = HistoryQueryRepository.findByCompositeHash(compositeHash);
      this.cleanupGenerationHistoryForHash(compositeHash, true);
      await this.removeHistorySidecars(orphanedHistory, settingsService.loadSettings().general.deleteProtection.enabled, []);
      return [];
    }

    // 3. 파일 목록 조회
    const files = ImageFileModel.findActiveByHash(compositeHash);
    if (files.length === 0) {
      console.warn(`⚠️ No active files found for composite_hash: ${compositeHash}`);
    }

    const settings = settingsService.loadSettings();
    const useRecycleBin = settings.general.deleteProtection.enabled;
    const history = HistoryQueryRepository.findByCompositeHash(compositeHash);
    const snapshot = useRecycleBin ? this.readLibrarySnapshot(metadata, history) : null;
    const videoOptimization = snapshot?.videoOptimization;
    const recycleBinEntries: string[] = [];
    const movedFiles: Array<{ name: string; binPath: string; original: string; file: ImageFileRecord }> = [];
    let deletedOptimization: RestorableVideoOptimization | undefined;

    console.log(`🗑️ Deleting image ${compositeHash}:`, {
      useRecycleBin,
      fileCount: files.length,
    });

    // 5. 물리적 파일 삭제
    // 원본 파일들 - RecycleBin 설정에 따라 백업 또는 삭제
    try {
      const targets: Array<{ file: ImageFileRecord; original: string }> = [];
      for (const file of files) {
        const original = await this.resolveDeleteTarget(file.original_file_path, file.folder_id);
        if (original) targets.push({ file, original });
      }
      for (const { file, original } of targets) {
        const binPath = await recycleBinDeleteFile(original, useRecycleBin, 'library');
        if (binPath) {
          const name = path.basename(binPath);
          movedFiles.push({ name, binPath, original, file });
          // A RecycleBin path only comes back with protection on, which is when the snapshot was read.
          this.recordRestoreData(name, snapshot!, file);
          recycleBinEntries.push(name);
        }
      }

      // Read in the same synchronous step as the delete: the worker may have finished a copy during the moves above.
      deletedOptimization = this.findVideoOptimization(compositeHash);
      if (!this.deleteMetadataWithFiles(compositeHash, files)) throw new Error('Failed to delete image from database');
    } catch (error) {
      // A failed protected deletion must not strand the first copies of a multi-file image in the bin.
      for (const moved of movedFiles) {
        await moveFileWithoutReplacing(moved.binPath, moved.original);
        forgetRecycleBinOrigins([moved.name]);
      }
      throw error;
    }

    if (metadata.thumbnail_path) {
      await this.deleteThumbnailFile(metadata.thumbnail_path).catch(error => console.warn('⚠️ Failed to delete thumbnail:', error));
    }
    // Like thumbnails, a removed playback copy is regenerable, so its bin entry queues it again on restore.
    // A copy that stays on disk keeps its row as it was, so a restore still points at it.
    const copyRemoved = await GeneratedVideoOptimizationService.removePlaybackCopy(deletedOptimization?.output_path);
    const restorableOptimization = copyRemoved && deletedOptimization?.status === 'completed'
      ? asRebuildableOptimization(deletedOptimization)
      : deletedOptimization;
    if (snapshot && JSON.stringify(restorableOptimization) !== JSON.stringify(videoOptimization)) {
      try {
        for (const moved of movedFiles) this.recordRestoreData(moved.name, snapshot, moved.file, restorableOptimization);
      } catch (error) {
        console.warn(`⚠️ Could not update video optimization restore data for ${compositeHash}:`, error);
      }
    }
    await this.cleanupPromptCollection(metadata.prompt, metadata.negative_prompt, metadata.character_prompt_text, metadata.auto_tags);
    this.cleanupGenerationHistoryForHash(compositeHash);
    await this.removeHistorySidecars(history, useRecycleBin, recycleBinEntries);

    console.log(`✅ Image ${compositeHash} deleted successfully`);
    return recycleBinEntries;
  }

  /** Reattach a restored file and its surviving groups without replacing newer library edits. */
  static restoreLibraryEntry(data: string, restoredTo: string): void {
    const snapshot = JSON.parse(data) as LibraryRestoreData;
    const { metadata, file, groups, folderGroups } = snapshot;
    db.transaction(() => {
      if (!MediaMetadataModel.findByHash(metadata.composite_hash)) {
        MediaMetadataModel.create(metadata);
        db.prepare(`UPDATE media_metadata SET first_seen_date = ?, metadata_updated_date = ?,
          postprocess_status = ?, postprocess_completed_at = ? WHERE composite_hash = ?`)
          .run(metadata.first_seen_date, metadata.metadata_updated_date, metadata.postprocess_status ?? 'ready', metadata.postprocess_completed_at ?? null, metadata.composite_hash);
        PromptCollectionService.restoreImageUsage(metadata.prompt, metadata.negative_prompt, metadata.character_prompt_text, metadata.auto_tags);
        if (snapshot.colorHistogram) MediaImageFeaturesModel.setHistogram(metadata.composite_hash, Buffer.from(snapshot.colorHistogram, 'base64'));
        const addModel = db.prepare(`INSERT INTO image_models
          (composite_hash, model_hash, model_role, weight, civitai_checked, civitai_failed, checked_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const model of snapshot.models ?? []) {
          addModel.run(metadata.composite_hash, model.model_hash, model.model_role, model.weight, model.civitai_checked, model.civitai_failed, model.checked_at, model.created_at);
        }
        // media_similarity_index and media_auto_tags are rebuilt by metadata creation / setHistogram.
      }
      const existing = ImageFileModel.findByPath(restoredTo);
      if (existing && existing.composite_hash !== metadata.composite_hash) {
        throw new Error('The restored path is already registered to another image');
      }
      if (!existing) ImageFileModel.create({ ...file, original_file_path: restoredTo, file_status: 'active' });
      else ImageFileModel.updateStatus(existing.id, 'active');
      // A completed copy can be gone (crash before the bin entry was rewritten, failed rewrite, older entries): rebuild it.
      const optimization = snapshot.videoOptimization?.status === 'completed'
        && !(snapshot.videoOptimization.output_path && fs.existsSync(snapshot.videoOptimization.output_path))
        ? asRebuildableOptimization(snapshot.videoOptimization)
        : snapshot.videoOptimization;
      const original = resolveUploadsPath(file.original_file_path);
      if (optimization && path.resolve(optimization.source_path) === path.resolve(original)) {
        db.prepare(`INSERT OR IGNORE INTO generated_video_optimizations
          (composite_hash, source_path, source_size, source_mtime, crf, audio_bitrate, status, output_path, attempts, lease_until, last_error)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(metadata.composite_hash, restoredTo, optimization.source_size, optimization.source_mtime, optimization.crf, optimization.audio_bitrate,
            optimization.status, optimization.output_path, optimization.attempts, optimization.lease_until, optimization.last_error);
      }
      const addGroup = db.prepare(`INSERT OR IGNORE INTO image_groups
        (group_id, composite_hash, added_date, order_index, collection_type, auto_collected_date)
        SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM groups WHERE id = ?)`);
      for (const group of groups) {
        const { changes } = addGroup.run(group.group_id, metadata.composite_hash, group.added_date, group.order_index, group.collection_type, group.auto_collected_date, group.group_id);
        if (changes && group.emote_keywords != null) {
          const result = EmoticonService.setKeywords(group.group_id, [{ compositeHash: metadata.composite_hash, keywords: JSON.parse(group.emote_keywords) }], db);
          if (result.conflicts.length) throw new Error('The original emoticon keywords are already in use');
        }
      }
      const addFolderGroup = db.prepare(`INSERT OR IGNORE INTO auto_folder_group_images (group_id, composite_hash, added_date)
        SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM auto_folder_groups WHERE id = ?)`);
      for (const group of folderGroups) addFolderGroup.run(group.group_id, metadata.composite_hash, group.added_date, group.group_id);
    })();
    QueryCacheService.invalidateImageCache(metadata.composite_hash, true);
    // History lives in user.db, outside this transaction; a lost card must not undo the restored media.
    if (snapshot.history?.length) {
      try {
        HistoryCommandService.restoreRows(snapshot.history);
      } catch (error) {
        console.warn(`⚠️ Could not restore generation history for ${metadata.composite_hash}:`, error);
      }
    }
  }

  /**
   * file_id 기반 개별 파일 삭제 (중복 파일 개별 삭제 지원)
   *
   * - 지정된 file_id의 파일만 정확히 삭제
   * - 물리 파일을 RecycleBin으로 이동 또는 완전 삭제
   * - 해당 composite_hash의 마지막 파일이면 메타데이터도 정리
   *
   * @param fileId - 삭제할 image_files.id
   * @param options.permanent - 시스템이 만든 중복 파일처럼 사용자 삭제가 아닌 정리: RecycleBin을 거치지 않는다
   * @returns 되돌릴 수 있는 RecycleBin 항목 이름 (보호 꺼짐·파일 없음이면 빈 배열), 파일 행이 없으면 null
   */
  static async deleteImageFile(fileId: number, options: { permanent?: boolean } = {}): Promise<string[] | null> {
    console.log(`🔍 Starting deleteImageFile for file_id: ${fileId}`);

    // 1. 파일 정보 조회
    const file = ImageFileModel.findById(fileId);
    if (!file) {
      console.warn(`⚠️ File not found: ${fileId}`);
      return null;
    }

    const { composite_hash, original_file_path } = file;
    console.log(`📁 File info: ${original_file_path}`);

    // 2. RecycleBin 설정 확인
    const useRecycleBin = !options.permanent && settingsService.loadSettings().general.deleteProtection.enabled;
    const history = composite_hash ? HistoryQueryRepository.findByCompositeHash(composite_hash) : [];
    const metadataBefore = useRecycleBin && composite_hash ? MediaMetadataModel.findByHash(composite_hash) : null;
    const snapshot = metadataBefore ? this.readLibrarySnapshot(metadataBefore, history) : null;

    console.log(`🗑️ Deleting file_id ${fileId}: {
  path: ${original_file_path},
  composite_hash: ${composite_hash},
  useRecycleBin: ${useRecycleBin}
}`);

    // 3. 물리 파일 삭제 (RecycleBin 또는 완전 삭제)
    const recycleBinEntries: string[] = [];
    let moved: { name: string; binPath: string; original: string } | undefined;
    let detached: { metadata: ImageMetadataRecord; optimization: RestorableVideoOptimization | undefined } | null;
    try {
      const target = await this.resolveDeleteTarget(original_file_path, file.folder_id);
      const binPath = target ? await recycleBinDeleteFile(target, useRecycleBin, 'library') : undefined;
      if (target && binPath) {
        moved = { name: path.basename(binPath), binPath, original: target };
        if (snapshot) {
          this.recordRestoreData(moved.name, snapshot, file);
          recycleBinEntries.push(moved.name);
        }
      }
      console.log(`✅ Physical file deleted: ${original_file_path}`);

      // Consume the last-copy decision under the same lock, before prompt or thumbnail cleanup can yield.
      detached = db.transaction(() => {
        const current = ImageFileModel.findById(fileId);
        if (current && (current.original_file_path !== original_file_path || current.composite_hash !== composite_hash
          || current.folder_id !== file.folder_id || current.file_size !== file.file_size || current.file_modified_date !== file.file_modified_date)) {
          throw new Error('삭제 중 파일 등록이 바뀌었어. 목록을 새로고침한 뒤 다시 시도해줘.');
        }
        ImageFileModel.delete(fileId);
        if (!composite_hash || db.prepare("SELECT 1 FROM image_files WHERE composite_hash = ? AND file_status = 'active' LIMIT 1").get(composite_hash)) return null;
        const metadata = MediaMetadataModel.findByHash(composite_hash);
        if (!metadata) return null;
        const optimization = this.findVideoOptimization(composite_hash);
        this.deleteMetadataWithFiles(composite_hash);
        return { metadata, optimization };
      }).immediate();
    } catch (error) {
      console.error(`❌ Failed to delete file: ${original_file_path}`, error);
      // Like a hash deletion, a failed protected deletion puts the file back instead of stranding it in the bin.
      if (moved) {
        await moveFileWithoutReplacing(moved.binPath, moved.original);
        forgetRecycleBinOrigins([moved.name]);
      }
      throw error;
    }
    if (detached && composite_hash) {
      const { metadata, optimization } = detached;
      this.cleanupGenerationHistoryForHash(composite_hash);
      await this.removeHistorySidecars(history, useRecycleBin, recycleBinEntries);
      await this.cleanupPromptCollection(metadata.prompt, metadata.negative_prompt, metadata.character_prompt_text, metadata.auto_tags);
      if (!MediaMetadataModel.findByHash(composite_hash)) {
        if (metadata.thumbnail_path) await this.deleteThumbnailFile(metadata.thumbnail_path).catch(error => console.warn('⚠️ Failed to delete thumbnail:', error));
        await GeneratedVideoOptimizationService.removePlaybackCopy(optimization?.output_path);
      }
    } else if (snapshot && recycleBinEntries.length) {
      // Another copy keeps the media, its groups and history in the library: undoing this copy only re-registers its file row.
      try {
        this.recordRestoreData(recycleBinEntries[0], { ...snapshot, history: [], groups: [], folderGroups: [] }, file);
      } catch (error) {
        console.warn(`⚠️ Could not update restore data for file ${fileId}:`, error);
      }
    }

    console.log(`✅ File ${fileId} deleted successfully`);
    return recycleBinEntries;
  }

  /**
   * 생성 히스토리만 삭제
   *
   * @param historyId - 삭제할 히스토리 ID
   * @returns 삭제 성공 여부
   */
  static async deleteGenerationHistoryOnly(historyId: number): Promise<boolean> {
    const history = HistoryQueryRepository.findById(historyId);

    if (!history) {
      throw new Error('Generation history not found');
    }

    console.log(`🗑️ Deleting generation history only: ${historyId}`);

    // 히스토리 DB에서만 삭제
    HistoryCommandService.delete(historyId);

    console.log(`✅ Generation history ${historyId} deleted successfully`);
    return true;
  }

  /**
   * 생성 히스토리 + 연결된 파일 삭제
   *
   * @param historyId - 삭제할 히스토리 ID
   * @returns 삭제 성공 여부
   */
  static async deleteGenerationHistoryWithFiles(historyId: number): Promise<boolean> {
    const history = HistoryQueryRepository.findById(historyId);

    if (!history) {
      throw new Error('Generation history not found');
    }

    console.log(`🗑️ Deleting generation history with files: ${historyId}`);

    // 1. 연결된 이미지 composite hash가 있으면 이미지 삭제 로직 실행
    if (history.composite_hash) {
      await this.deleteImage(history.composite_hash);
    }

    // 1b. 이미지 API가 함께 저장한 사이드카 SVG 파일 정리 (연결된 이미지가 있으면 위 삭제가 이미 옮겼다)
    await deleteImageApiSvg(history.metadata, settingsService.loadSettings().general.deleteProtection.enabled);

    // 2. 히스토리 레코드 삭제
    HistoryCommandService.delete(historyId);

    console.log(`✅ Generation history ${historyId} and files deleted successfully`);
    return true;
  }

  /**
   * 임시 파일 삭제 (RecycleBin 없이 즉시 삭제)
   *
   * @param tempFilePath - 임시 파일 경로
   */
  static async deleteTempFile(tempFilePath: string): Promise<void> {
    // 임시 파일은 RecycleBin 사용 안 함
    const target = await this.resolveDeleteTarget(tempFilePath);
    if (target) await recycleBinDeleteFile(target, false);
  }

  /**
   * 다중 이미지 삭제 (배치 처리)
   *
   * @param compositeHashes - 삭제할 composite_hash 배열
   * @returns 삭제 결과 (성공/실패 개수)
   */
  static async deleteMultipleImages(compositeHashes: string[]): Promise<{
    success: number;
    failed: number;
    errors: Array<{ hash: string; error: string }>;
    recycleBinEntries: string[];
  }> {
    let successCount = 0;
    let failedCount = 0;
    const errors: Array<{ hash: string; error: string }> = [];
    const recycleBinEntries: string[] = [];

    for (const hash of new Set(compositeHashes)) {
      try {
        recycleBinEntries.push(...await this.deleteImageWithRestoreEntries(hash));
        successCount++;
      } catch (error) {
        failedCount++;
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        errors.push({ hash, error: errorMessage });
        console.error(`❌ Failed to delete image ${hash}:`, error);
      }
    }

    console.log(`✅ Batch deletion completed: ${successCount} success, ${failedCount} failed`);
    return { success: successCount, failed: failedCount, errors, recycleBinEntries };
  }

}

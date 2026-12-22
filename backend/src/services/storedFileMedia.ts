import fs from 'fs';
import sharp from 'sharp';
import type { MediaTaggingState } from '@conai/shared';
import { getUserSettingsDb } from '../database/userSettingsDb';
import { extractedAiMetadata } from '../routes/images/uploadRouteHelpers';
import { statRevision } from '../utils/fileHash';
import type { AiWorkerPriority } from './aiWorker/aiWorkerClient';
import { storedFilePath } from './fileStorePaths';
import { filePreviewMime } from './fileStorePreview';
import { FileStoreError, FileStoreService, toEntry, type FileRow } from './fileStoreService';
import { analyzeTags, missingTasks, taggingTasks, type TaggingMode, type TaggingTasks } from './hashTaggingService';
import { imageTaggerService } from './imageTaggerService';
import { fileTaggingKey, mediaTaggingState, runMediaTagging, runningMediaTagging } from './mediaTaggingRuns';
import { MetadataExtractor } from './metadata';
import { settingsService } from './settingsService';
import { VideoProcessor } from './videoProcessor';

/** Images and videos of the shared file store: their embedded prompt metadata, auto tags and rating score. */

/** `artist`: the run asked the artist model too. */
type StoredTaggingResult = { success: true; artist: boolean } | { success: false; error: string; error_type?: string };
type TaggingTarget = { id: string; name: string; filePath: string; mimeType: string; revision: string };

/** Size and embedded prompt metadata; what cannot be read stays null. A video is only probed, never read whole. */
export async function readStoredMedia(filePath: string, mime: string | null) {
  if (mime?.startsWith('image/')) {
    const bytes = await fs.promises.readFile(filePath);
    const size = await sharp(bytes).metadata().catch(() => null);
    // The store names every file <id>.bin and the readers go by extension, so they get the bytes under their real type.
    const metadata = await MetadataExtractor.extractMetadata(`stored.${mime.slice('image/'.length)}`, bytes);
    return { width: size?.width || null, height: size?.height || null, ai_metadata: extractedAiMetadata(metadata) };
  }
  const size = mime?.startsWith('video/') ? await VideoProcessor.extractMetadata(filePath).catch(() => null) : null;
  return { width: size?.width || null, height: size?.height || null, ai_metadata: null };
}

/** The content's revision, or null when the bytes are gone. */
export function contentRevision(filePath: string) {
  const stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return stat ? statRevision(stat) : null;
}

export const savedAutoTags = (fileId: string) => getUserSettingsDb().prepare('SELECT auto_tags FROM stored_file_media_meta WHERE file_id = ?').pluck().get(fileId) as string | null | undefined ?? null;
const savedScore = (fileId: string) => getUserSettingsDb().prepare('SELECT rating_score FROM stored_file_entries WHERE id = ?').pluck().get(fileId) as number | null | undefined ?? null;

/** Saved tags and score, and the run on the current content. */
export function storedFileTags(fileId: string, filePath: string): { auto_tags: Record<string, unknown> | null; rating_score: number | null; tagging: MediaTaggingState | null } {
  const autoTags = savedAutoTags(fileId);
  const revision = contentRevision(filePath);
  return { auto_tags: autoTags ? JSON.parse(autoTags) : null, rating_score: savedScore(fileId), tagging: revision ? mediaTaggingState(fileTaggingKey(fileId, revision)) : null };
}

/** A stored file as the image viewer's record (frontend ImageRecord). */
export async function storedImageInfo(owner: string, fileId: string) {
  const { entry, filePath } = FileStoreService.resolveFile(owner, fileId);
  const mime = await filePreviewMime(entry, filePath);
  const media = await readStoredMedia(filePath, mime);
  // /api/files answers 404 for a chat attachment, even to the account that attached it.
  const base = `${entry.chatAttachment ? '/api/codex-chat/attachments' : '/api/files'}/${entry.id}`;
  return {
    id: entry.id,
    stored_file_id: entry.id,
    composite_hash: null,
    thumbnail_url: null,
    image_url: `${base}/view?v=${encodeURIComponent(entry.updatedAt)}`,
    detail_url: `${base}/image-info`,
    detail_scope_key: entry.chatAttachment ? 'chat-attachment' : 'file-store',
    original_file_path: entry.chatAttachment ? entry.name : `${FileStoreService.folderPath(owner, entry.parentId).replace(/\/$/, '')}/${entry.name}`,
    mime_type: mime,
    file_size: entry.size,
    first_seen_date: entry.createdAt,
    ...media,
    ...storedFileTags(entry.id, filePath),
  };
}

/** What a stored file and its library copy share (see fileLibraryTransfer.ts). */
export type StoredMediaMeta = { autoTags: string | null; ratingScore: number | null; libraryHash: string | null };

export function storedMediaMeta(fileId: string): StoredMediaMeta {
  const libraryHash = getUserSettingsDb().prepare('SELECT library_hash FROM stored_file_media_meta WHERE file_id = ?').pluck().get(fileId) as string | null | undefined ?? null;
  return { autoTags: savedAutoTags(fileId), ratingScore: savedScore(fileId), libraryHash };
}

/** Note the file's library copy, plus tags and score the file lacks. With `content`, only while the file still holds that revision. */
export function saveLibraryLink(fileId: string, meta: StoredMediaMeta, content?: { filePath: string; revision: string }) {
  const db = getUserSettingsDb();
  db.transaction(() => {
    if (content && contentRevision(content.filePath) !== content.revision) return;
    db.prepare(`INSERT INTO stored_file_media_meta (file_id, auto_tags, library_hash) VALUES (?, ?, ?)
      ON CONFLICT(file_id) DO UPDATE SET auto_tags = COALESCE(auto_tags, excluded.auto_tags), library_hash = excluded.library_hash`)
      .run(fileId, meta.autoTags, meta.libraryHash);
    db.prepare('UPDATE stored_file_entries SET rating_score = COALESCE(rating_score, ?) WHERE id = ?').run(meta.ratingScore, fileId);
  }).immediate();
}

/** What the models would read, or null when the file is gone or is no image or video. */
async function taggingTarget(fileId: string): Promise<TaggingTarget | null> {
  const row = getUserSettingsDb().prepare("SELECT * FROM stored_file_entries WHERE id = ? AND kind = 'file' AND deleted_at IS NULL").get(fileId) as FileRow | undefined;
  if (!row) return null;
  const filePath = storedFilePath(row.owner_key, fileId);
  const revision = contentRevision(filePath);
  if (!revision) return null;
  // The models open more formats (BMP, MKV) than the browser view names; for those the uploader's type picks the reader.
  const mimeType = await filePreviewMime(toEntry(row), filePath) ?? row.mime_type;
  return mimeType && /^(image|video)\//.test(mimeType) ? { id: fileId, name: row.name, filePath, mimeType, revision } : null;
}

function runTagging(target: TaggingTarget, tasks: TaggingTasks, priority: AiWorkerPriority): Promise<StoredTaggingResult> {
  return runMediaTagging<StoredTaggingResult>(fileTaggingKey(target.id, target.revision), async (onPhase) => {
    const analysis = await analyzeTags({ imagePath: target.filePath, mimeType: target.mimeType }, tasks, '[StoredFileTag]', { priority, onPhase });
    // The store names every file <id>.bin; people know it by its name.
    if (!analysis.success) return { ...analysis, error: analysis.error.split(`${target.id}.bin`).join(target.name) };
    const db = getUserSettingsDb();
    const saved = db.transaction(() => {
      // An overwrite swaps the bytes inside its own transaction, so tags of other bytes are never saved here.
      if (contentRevision(target.filePath) !== target.revision) return false;
      db.prepare('INSERT INTO stored_file_media_meta (file_id, auto_tags) VALUES (?, ?) ON CONFLICT(file_id) DO UPDATE SET auto_tags = excluded.auto_tags')
        .run(target.id, analysis.merge(savedAutoTags(target.id)));
      if (typeof analysis.ratingScore === 'number') db.prepare('UPDATE stored_file_entries SET rating_score = ? WHERE id = ?').run(analysis.ratingScore, target.id);
      return true;
    }).immediate();
    return saved
      ? { success: true, artist: tasks.kaloscope }
      : { success: false, error: '태그를 뽑는 동안 파일 내용이 바뀌었어. 다시 뽑아줘.', error_type: 'ContentChanged' };
  });
}

/** Files waiting for the background rating, one at a time; none of them counts as running. */
const waiting = new Set<string>();
let rating = false;
/** A little longer than a stopping worker is given (aiWorkerClient STOP_GRACE_MS). */
const WORKER_STOP_MS = 5_000;

/** Tag a file for someone who asked: it leaves the background line, and joins the run already on this content. */
export async function tagStoredFile(fileId: string, mode: TaggingMode, priority: AiWorkerPriority): Promise<StoredTaggingResult> {
  waiting.delete(fileId);
  const target = await taggingTarget(fileId);
  if (!target) throw new FileStoreError('이미지나 영상만 태그를 뽑을 수 있어.', 415);
  let tasks = taggingTasks(savedAutoTags(fileId), mode);
  const running = runningMediaTagging<StoredTaggingResult>(fileTaggingKey(fileId, target.revision));
  if (running) {
    const joined = await running;
    if (!joined.success || joined.artist) return joined;
    // The background rates with the tagger alone; what this request adds is the artist model.
    tasks = missingTasks(savedAutoTags(fileId));
    if (!tasks.tagger && !tasks.kaloscope) return joined;
  }
  return runTagging(target, tasks, priority);
}

/** Rate a file that has no score with the tagger alone; its tags are kept too. Null: nothing to run. */
export async function rateStoredFile(fileId: string, priority: AiWorkerPriority): Promise<StoredTaggingResult | null> {
  waiting.delete(fileId);
  const target = await taggingTarget(fileId);
  return target && savedScore(fileId) === null ? runTagging(target, { tagger: true, kaloscope: false }, priority) : null;
}

export function queueStoredFileRating(fileId: string) {
  waiting.add(fileId);
  if (!rating) void rateWaiting();
}

async function rateWaiting() {
  rating = true;
  for (const fileId of waiting) {
    if (imageTaggerService.shutDown) break;
    // First: an overwrite during this run puts the file back in line.
    waiting.delete(fileId);
    try {
      const result = settingsService.loadSettings().tagger.enabled ? await rateStoredFile(fileId, 'low') : null;
      if (result?.success === false && result.error_type === 'WorkerStopped') {
        // New settings or another AI runtime: the file goes back in line until the old worker is gone.
        waiting.add(fileId);
        await new Promise<void>((resolve) => setTimeout(resolve, WORKER_STOP_MS).unref());
      }
    } catch (error) {
      console.warn('[StoredFileTag] Background rating failed:', error instanceof Error ? error.message : error);
    }
  }
  rating = false;
}

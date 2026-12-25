import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import type { MediaTaggingState, StoredFileEntry } from '@conai/shared';
import { db } from '../database/init';
import { getUserSettingsDb } from '../database/userSettingsDb';
import { ALLOWED_MIME_TYPES } from '../middleware/upload';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { enrichImageWithFileView } from '../routes/images/utils';
import { generateFileHash, statRevision } from '../utils/fileHash';
import type { AiWorkerPriority } from './aiWorker/aiWorkerClient';
import { saveMediaStyleVector } from './aiWorker/aiVisionService';
import { AutoTagsComposeService } from './autoTagsComposeService';
import { determineMediaFileType, shouldBackfillDuplicateMetadata } from './background-media/mediaProcessingSupport';
import { BackgroundQueueService, metadataPersistenceFields } from './backgroundQueue';
import { storedFilePath } from './fileStorePaths';
import { filePreviewMime } from './fileStorePreview';
import { FileStoreError, FileStoreService, toEntry, type FileRow } from './fileStoreService';
import { FileDiscoveryService } from './folderScan/fileDiscoveryService';
import { analyzeTags, missingTasks, taggingTasks, type TaggingMode, type TaggingTasks } from './hashTaggingService';
import { recordPixelHash, resolveImageIdentity } from './imageIdentityService';
import { ImageSimilarityService } from './imageSimilarity';
import { imageTaggerService } from './imageTaggerService';
import { findMediaItem, finishedTags, schedulePruneUnheldMediaItems, type MediaItem } from './mediaItems';
import { MediaPostprocessVisibilityService } from './mediaPostprocessVisibilityService';
import { fileTaggingKey, mediaTaggingState, runMediaTagging, runningMediaTagging } from './mediaTaggingRuns';
import { MetadataExtractor } from './metadata';
import { yieldToEventLoop } from './maintenance/libraryBatch';
import { QueryCacheService } from './QueryCacheService';
import { publishRuntimeEvent } from './runtime-events/runtimeEventBus';
import { settingsService } from './settingsService';
import { SystemMaintenanceLockService } from './systemMaintenanceLockService';
import { VideoProcessor } from './videoProcessor';

/**
 * Images and videos of the file store and of chats. Their prompt, size, tags and score live in the media row their
 * bytes share with the library (mediaItems.ts); an entry only links to it by `composite_hash`.
 */

/** `artist`: the run asked the artist model too. */
type StoredTaggingResult = { success: true; artist: boolean } | { success: false; error: string; error_type?: string };
type TaggingTarget = { id: string; name: string; filePath: string; mimeType: string; revision: string; compositeHash: string };

/** Pictures and videos no reader here opens by their bytes; uploaders often send them without a type. */
const OTHER_MEDIA: Record<string, string> = {
  '.psd': 'image/vnd.adobe.photoshop', '.svg': 'image/svg+xml', '.heic': 'image/heic', '.heif': 'image/heif', '.mkv': 'video/x-matroska',
};
const isMedia = (mimeType: string | null | undefined): mimeType is string => Boolean(mimeType && /^(image|video)\//.test(mimeType));

/** Whether an entry is worth opening as a picture or video, by its uploaded type or its name. */
export const looksLikeMedia = (entry: { name: string; mime_type: string | null }) =>
  isMedia(entry.mime_type) || path.extname(entry.name).toLowerCase() in OTHER_MEDIA || isMedia(FileDiscoveryService.getMimeType(entry.name));

/** The content's revision, or null when the bytes are gone. */
export function contentRevision(filePath: string) {
  const stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  return stat ? statRevision(stat) : null;
}

/** `library`: a format the library takes, under this type and extension. */
type StoredFormat = { mimeType: string; extension: string; library: boolean };

/** What a stored picture or video is, or null for other files. A picture's bytes decide over its name, a video's name over its bytes. */
export async function storedMediaFormat(entry: StoredFileEntry, filePath: string): Promise<StoredFormat | null> {
  const nameExtension = path.extname(entry.name).toLowerCase();
  const byName = FileDiscoveryService.getMimeType(entry.name);
  const seen = await filePreviewMime(entry, filePath);
  const mimeType = seen?.startsWith('image/') || !isMedia(byName) ? seen : byName;
  if (isMedia(mimeType)) {
    return { mimeType, extension: mimeType === byName ? nameExtension.slice(1) : mimeType.split('/')[1], library: ALLOWED_MIME_TYPES.includes(mimeType) };
  }
  const other = OTHER_MEDIA[nameExtension] ?? (seen ? null : entry.mimeType);
  return isMedia(other) ? { mimeType: other, extension: nameExtension.slice(1), library: false } : null;
}

/** The most a still image is read into memory whole; the hashes and the generation info then share that one read. */
const SHARED_READ_MAX_BYTES = 64 * 1024 * 1024;
type ImageSize = { width: number; height: number };

/** A picture the library identifies by its pixels. The store names every file <id>.bin, and the type goes by extension. */
const isStillImage = ({ mimeType, extension, library }: StoredFormat) =>
  library && !mimeType.startsWith('video/') && determineMediaFileType(mimeType, `x.${extension}`) === 'image';

/**
 * The media hash of a file: the one the library gives the same bytes, or a hash of the bytes for what it does not take.
 * `bytes`: the file when it is already read. `size`: a still image's, learned on the way.
 */
async function mediaIdentity(filePath: string, format: StoredFormat, bytes: Buffer | null): Promise<{ compositeHash: string; pixelHash?: string; size?: ImageSize }> {
  const still = isStillImage(format);
  if (format.mimeType.startsWith('video/') || (format.library && !still)) return { compositeHash: await generateFileHash(filePath) };
  if (still) {
    const decoded = await (async () => {
      const source = bytes ? sharp(bytes) : await ImageSimilarityService.createSharedSourceImage(filePath);
      return { source, ...await ImageSimilarityService.generateImageHashes(filePath, source) };
    })().catch(() => null);
    if (decoded) {
      const { width, height } = decoded.metadata;
      return {
        ...await resolveImageIdentity({ filePath, perceptualCompositeHash: decoded.hashes.compositeHash, source: decoded.source }),
        size: width && height ? { width, height } : undefined,
      };
    }
  }
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk as Buffer);
  return { compositeHash: hash.digest('hex').slice(0, 48) };
}

/** Size and embedded generation info, as media row columns; what cannot be read is left out. A video is only probed, never read whole. */
async function readFacts(filePath: string, { mimeType, extension, library }: StoredFormat, bytes: Buffer | null, knownSize?: ImageSize) {
  if (mimeType.startsWith('video/')) {
    const video = await VideoProcessor.extractMetadata(filePath).catch(() => null);
    return { size: video && {
      width: video.width, height: video.height, duration: video.duration, fps: video.fps,
      video_codec: video.video_codec, audio_codec: video.audio_codec, bitrate: video.bitrate,
    }, info: null };
  }
  const readable = library || mimeType === 'image/avif';
  const source = readable ? bytes ?? await fs.promises.readFile(filePath) : filePath;
  const size = knownSize ?? await sharp(source).metadata().catch(() => null);
  // The readers go by extension, so they get the bytes under their real type.
  const metadata = typeof source === 'string' ? null : await MetadataExtractor.extractMetadata(`stored.${extension}`, source).catch(() => null);
  return { size: size && { width: size.width, height: size.height }, info: metadata?.ai_info ? metadataPersistenceFields(metadata.ai_info).updates : null };
}

/** The media row a stored file is linked to, or null while it has none. */
export function storedMedia(fileId: string): MediaItem | null {
  const hash = getUserSettingsDb().prepare('SELECT composite_hash FROM stored_file_entries WHERE id = ?').pluck().get(fileId) as string | null | undefined;
  return hash ? findMediaItem(hash) : null;
}

type LegacyMeta = { auto_tags: string | null; rating_score: number | null };
const hasLegacyMeta = () => Boolean(getUserSettingsDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stored_file_media_meta'").get());

/** Tags and score kept per file before files shared media rows (fileStoreSchema.ts); linking the file clears them. */
const legacyMeta = (fileId: string) => hasLegacyMeta()
  ? getUserSettingsDb().prepare(`SELECT m.auto_tags, e.rating_score FROM stored_file_entries e
      LEFT JOIN stored_file_media_meta m ON m.file_id = e.id WHERE e.id = ?`).get(fileId) as LegacyMeta | undefined
  : undefined;

/** Give a media row the tags and score a file kept for itself, where the row has none. */
function mergeLegacyMeta(media: MediaItem, legacy: LegacyMeta) {
  const tags = finishedTags(legacy.auto_tags);
  const kept = finishedTags(media.auto_tags);
  if (tags && !AutoTagsComposeService.hasTagger(kept)) {
    MediaMetadataModel.mergeAutoTags(media.composite_hash, () => ({
      auto_tags: JSON.stringify({ ...AutoTagsComposeService.parse(kept), ...JSON.parse(tags) }), rating_score: legacy.rating_score ?? undefined,
    }));
  } else if (legacy.rating_score !== null && media.rating_score === null) {
    MediaMetadataModel.update(media.composite_hash, { rating_score: legacy.rating_score });
  } else return;
  MediaPostprocessVisibilityService.finishAutoTagging(media.composite_hash);
}

const registering = new Map<string, Promise<MediaItem | null>>();

/** The media row of a stored picture or video, made first when it has none. Null: another kind of file, or its bytes are gone. */
export function ensureStoredMedia(fileId: string): Promise<MediaItem | null> {
  const linked = storedMedia(fileId);
  if (linked) return Promise.resolve(linked);
  let run = registering.get(fileId);
  if (!run) {
    run = registerFile(fileId).finally(() => registering.delete(fileId));
    registering.set(fileId, run);
  }
  return run;
}

async function registerFile(fileId: string): Promise<MediaItem | null> {
  const entry = getUserSettingsDb().prepare("SELECT * FROM stored_file_entries WHERE id = ? AND kind = 'file'").get(fileId) as FileRow | undefined;
  if (!entry) return null;
  const filePath = storedFilePath(entry.owner_key, fileId);
  const stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  const revision = stat ? statRevision(stat) : null;
  const format = stat && await storedMediaFormat(toEntry(entry), filePath);
  if (!format) return null;
  // Null leaves each reader to open the file itself.
  const bytes = isStillImage(format) && stat.size > 0n && stat.size <= SHARED_READ_MAX_BYTES ? await fs.promises.readFile(filePath).catch(() => null) : null;
  const { compositeHash, pixelHash, size } = await mediaIdentity(filePath, format, bytes);
  const seen = findMediaItem(compositeHash);
  const facts = !seen || shouldBackfillDuplicateMetadata(seen) ? await readFacts(filePath, format, bytes, size) : null;

  // From here on nothing yields. The row comes first: a link without one is registered again, a row without one is pruned.
  const known = findMediaItem(compositeHash);
  if (contentRevision(filePath) !== revision || (!known && !facts)) return registerFile(fileId);
  const info = facts?.info && !shouldBackfillDuplicateMetadata({ composite_hash: compositeHash, ...facts.info }) ? facts.info : null;
  const fills = Boolean(known && info && shouldBackfillDuplicateMetadata(known));
  const legacy = legacyMeta(fileId);
  db.transaction(() => {
    if (!known) {
      const columns = { ...facts?.size, ...info, metadata_extraction_status: 'completed' };
      const names = Object.keys(columns);
      db.prepare(`INSERT INTO media_items (composite_hash, in_library, ${names.join(', ')}) VALUES (?, 0, ${names.map(() => '?').join(', ')})`)
        .run(compositeHash, ...Object.values(columns));
    } else if (fills) MediaMetadataModel.update(compositeHash, info!);
    if (pixelHash) recordPixelHash(compositeHash, pixelHash);
    if (legacy) mergeLegacyMeta(findMediaItem(compositeHash)!, legacy);
  })();
  const linked = getUserSettingsDb().prepare('UPDATE stored_file_entries SET composite_hash = ? WHERE id = ?').run(compositeHash, fileId).changes > 0;
  if (!linked) {
    schedulePruneUnheldMediaItems([compositeHash]);
    return null;
  }
  if (fills && known!.in_library) {
    // An extraction still to come keeps the prompt and collects it itself (backgroundQueue.ts).
    if (known!.metadata_extraction_status === 'completed') BackgroundQueueService.addPromptCollectionTask(entry.name, compositeHash);
    QueryCacheService.invalidateImageCache(compositeHash, true);
  }
  return findMediaItem(compositeHash);
}

/** Unlink every stored file of a hash that is being recalculated; they are identified again in the background. */
export function reidentifyStoredMedia(compositeHash: string): void {
  if (getUserSettingsDb().prepare('UPDATE stored_file_entries SET composite_hash = NULL WHERE composite_hash = ?').run(compositeHash).changes > 0) void registerStoredMedia();
}

/** Files waiting to be registered by registerStoredMediaFiles. */
const written = new Set<string>();
let registeringWritten = false;

/**
 * Link these stored files in the background, one at a time and without rating them. They do not wait behind the full
 * pass (registerStoredMedia); one that fails is left to it.
 */
export function registerStoredMediaFiles(fileIds: Iterable<string>): void {
  for (const id of fileIds) written.add(id);
  if (!registeringWritten) void registerWritten();
}

async function registerWritten() {
  registeringWritten = true;
  // Entries added meanwhile join this loop.
  for (const fileId of written) {
    written.delete(fileId);
    try {
      await SystemMaintenanceLockService.waitUntilUnlocked();
      if (!db.open || !getUserSettingsDb().open) continue;
      const file = getUserSettingsDb().prepare("SELECT name, mime_type FROM stored_file_entries WHERE id = ? AND kind = 'file'").get(fileId) as Pick<FileRow, 'name' | 'mime_type'> | undefined;
      if (file && looksLikeMedia(file)) await ensureStoredMedia(fileId);
    } catch (error) {
      if (db.open) console.warn('[StoredFileMedia] Reading a stored file failed; the next start tries again:', fileId, error instanceof Error ? error.message : error);
    }
  }
  registeringWritten = false;
}

/** Between two files of the background pass, which has no reason to hurry. */
const REGISTER_PAUSE_MS = 100;
let registerPass = false;
let registerAgain = false;

/**
 * Link every stored picture and video that has no media row, trash and chats included, one at a time: files from before
 * migration 048, and any whose own registration failed. Then the storage they used to have goes away.
 */
export async function registerStoredMedia(): Promise<void> {
  registerAgain = true;
  if (registerPass) return;
  registerPass = true;
  try {
    while (registerAgain) {
      registerAgain = false;
      const next = getUserSettingsDb().prepare(`SELECT e.rowid AS cursor, e.id, e.name, e.mime_type FROM stored_file_entries e
        WHERE e.rowid > ? AND e.kind = 'file'
          AND (e.composite_hash IS NULL OR NOT EXISTS (SELECT 1 FROM main_db.media_items m WHERE m.composite_hash = e.composite_hash))
        ORDER BY e.rowid LIMIT 200`);
      let page: Array<{ cursor: number; id: string; name: string; mime_type: string | null }>;
      let cursor = 0;
      while ((page = next.all(cursor) as typeof page).length > 0) {
        cursor = page[page.length - 1].cursor;
        for (const file of page.filter(looksLikeMedia)) {
          await SystemMaintenanceLockService.waitUntilUnlocked();
          try {
            await ensureStoredMedia(file.id);
          } catch (error) {
            if (!db.open) return;
            console.warn('[StoredFileMedia] Reading a stored file failed; the next start tries again:', file.id, error instanceof Error ? error.message : error);
          }
          await new Promise<void>((resolve) => setTimeout(resolve, REGISTER_PAUSE_MS).unref());
          if (!db.open) return;
        }
        // A page without pictures awaits nothing above.
        await yieldToEventLoop();
        if (!db.open) return;
      }
    }
    dropLegacyMeta();
  } catch (error) {
    if (db.open) console.warn('[StoredFileMedia] Background registration stopped:', error instanceof Error ? error.message : error);
  } finally {
    registerPass = false;
  }
}

/** Once every saved tag and score sits on a media row. A file that could not be read keeps its own until it can. */
function dropLegacyMeta() {
  const user = getUserSettingsDb();
  if (!hasLegacyMeta() || user.prepare(`SELECT 1 FROM stored_file_entries e LEFT JOIN stored_file_media_meta m ON m.file_id = e.id
    WHERE e.rating_score IS NOT NULL OR m.auto_tags IS NOT NULL LIMIT 1`).get()) return;
  user.transaction(() => user.exec(`DROP TRIGGER IF EXISTS stored_file_media_meta_reset;
    DROP TABLE stored_file_media_meta;
    ALTER TABLE stored_file_entries DROP COLUMN rating_score;`)).immediate();
}

export const savedAutoTags = (fileId: string) => storedMedia(fileId)?.auto_tags ?? null;

/** What a stored file's media row knows, and the tagging run on its current content. Null fields: nothing known. */
export async function storedMediaInfo(fileId: string, filePath: string) {
  const media = await ensureStoredMedia(fileId);
  const shown = media && enrichImageWithFileView(media) as { ai_metadata: Record<string, unknown>; auto_tags: Record<string, unknown> | null };
  const revision = contentRevision(filePath);
  const tagging: MediaTaggingState | null = revision ? mediaTaggingState(fileTaggingKey(fileId, revision)) : null;
  return {
    width: media?.width || null,
    height: media?.height || null,
    ai_metadata: shown?.ai_metadata ?? null,
    auto_tags: shown?.auto_tags ?? null,
    rating_score: media?.rating_score ?? null,
    tagging,
  };
}

/** A stored file as the image viewer's record (frontend ImageRecord). */
export async function storedImageInfo(owner: string, fileId: string) {
  const { entry, filePath } = FileStoreService.resolveFile(owner, fileId);
  const mime = await filePreviewMime(entry, filePath);
  const media = await storedMediaInfo(entry.id, filePath);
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
  };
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
  const media = isMedia(mimeType) ? await ensureStoredMedia(fileId) : null;
  return media && { id: fileId, name: row.name, filePath, mimeType: mimeType!, revision, compositeHash: media.composite_hash };
}

function runTagging(target: TaggingTarget, tasks: TaggingTasks, priority: AiWorkerPriority): Promise<StoredTaggingResult> {
  return runMediaTagging<StoredTaggingResult>(fileTaggingKey(target.id, target.revision), async (onPhase) => {
    const analysis = await analyzeTags({ imagePath: target.filePath, mimeType: target.mimeType }, tasks, '[StoredFileTag]', { priority, onPhase });
    // The store names every file <id>.bin; people know it by its name.
    if (!analysis.success) return { ...analysis, error: analysis.error.split(`${target.id}.bin`).join(target.name) };
    // An overwrite swaps the bytes in one synchronous step, so tags of other bytes are never saved here.
    const saved = contentRevision(target.filePath) === target.revision && MediaMetadataModel.mergeAutoTags(target.compositeHash, (current) => ({
      auto_tags: analysis.merge(current), rating_score: analysis.ratingScore ?? undefined,
    })) !== null;
    if (!saved) return { success: false, error: '태그를 뽑는 동안 파일 내용이 바뀌었어. 다시 뽑아줘.', error_type: 'ContentChanged' };
    // Both leave rows outside the library alone.
    if (analysis.style?.length) saveMediaStyleVector(target.compositeHash, analysis.style);
    MediaPostprocessVisibilityService.finishAutoTagging(target.compositeHash);
    if (getUserSettingsDb().prepare(`SELECT 1 FROM stored_file_entries
      WHERE id = ? AND composite_hash = ? AND chat_owner_key IS NULL AND deleted_at IS NULL`).get(target.id, target.compositeHash)) {
      publishRuntimeEvent({ name: 'files.changed', topic: 'files', visibility: 'all', payload: { action: 'tag', ids: [target.id] } });
    }
    return { success: true, artist: tasks.kaloscope };
  });
}

/** Written files waiting to be registered and rated, one at a time, and when each may start; none of them counts as running. */
const waiting = new Map<string, number>();
/** A file is often written again right away, and Windows refuses to replace one that is being read. */
const QUIET_MS = 1_000;
let working = false;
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
  return target && (storedMedia(fileId)?.rating_score ?? null) === null ? runTagging(target, { tagger: true, kaloscope: false }, priority) : null;
}

/** Register a written picture or video in the background, and rate it when the tagger is on. */
export function queueStoredMedia(fileId: string) {
  waiting.set(fileId, Date.now() + QUIET_MS);
  if (!working) void workThroughWaiting();
}

async function workThroughWaiting() {
  working = true;
  for (const [fileId] of waiting) {
    for (let wait; (wait = (waiting.get(fileId) ?? 0) - Date.now()) > 0;) await new Promise<void>((resolve) => setTimeout(resolve, wait).unref());
    if (imageTaggerService.shutDown) break;
    // Someone asked for it meanwhile.
    if (!waiting.has(fileId)) continue;
    // First: an overwrite during this run puts the file back in line.
    waiting.delete(fileId);
    try {
      await ensureStoredMedia(fileId);
      const result = settingsService.loadSettings().tagger.enabled ? await rateStoredFile(fileId, 'low') : null;
      if (result?.success === false && result.error_type === 'WorkerStopped') {
        // New settings or another AI runtime: the file goes back in line until the old worker is gone.
        waiting.set(fileId, Date.now() + WORKER_STOP_MS);
      }
    } catch (error) {
      console.warn('[StoredFileMedia] Background work on a written file failed:', error instanceof Error ? error.message : error);
    }
  }
  working = false;
}

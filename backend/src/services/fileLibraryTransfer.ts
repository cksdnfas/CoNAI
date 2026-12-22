import fs from 'fs';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import type { FileToLibraryResult, FileWriteSource, LibraryToFileResult, StoredFileEntry } from '@conai/shared';
import { getUserSettingsDb } from '../database/userSettingsDb';
import { ALLOWED_MIME_TYPES } from '../middleware/upload';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { validateUploadedMediaFile } from '../routes/images/uploadSecurity';
import { generateFileHash } from '../utils/fileHash';
import { AutoTagsComposeService } from './autoTagsComposeService';
import { determineMediaFileType } from './background-media/mediaProcessingSupport';
import { ensureFileStoreDirectories, fileStoreIncoming } from './fileStorePaths';
import { filePreviewMime } from './fileStorePreview';
import { FileStoreError, FileStoreService, assertFileTypeAllowed, normalizeName, toEntry, type FileRow } from './fileStoreService';
import { withFileStoreWrites } from './fileStoreWriteTransaction';
import { FileDiscoveryService } from './folderScan/fileDiscoveryService';
import { assignGeneratedMediaToGroup } from './generationTargetGroupService';
import { GroupPathService } from './groupPathService';
import { resolveImageIdentity } from './imageIdentityService';
import { ImageSafetyService } from './imageSafetyService';
import { ImageSimilarityService } from './imageSimilarity';
import { saveMediaFileToLibrary } from './libraryMediaIngest';
import { MediaPostprocessVisibilityService } from './mediaPostprocessVisibilityService';
import { fileTaggingKey, runningMediaTagging } from './mediaTaggingRuns';
import { settingsService } from './settingsService';
import { findLibraryMedia } from './sprite/spriteLibrary';
import { contentRevision, saveLibraryLink, storedMediaMeta, type StoredMediaMeta } from './storedFileMedia';

/**
 * Copies between the shared file store and the library, for the buttons, MCP tools and Agent PC alike. What the other
 * side already holds is found before anything is copied, and tags and score travel along, so the tagger does not run
 * again on a copy.
 */

const FILE_BOX_GROUP = '파일함';
/** How long a save waits for tags being extracted from the same file. */
const TAGGING_WAIT_MS = 60_000;

/** Save bytes, or a copy of the file at `source`, as a stored file. `media` is saved in the same write, so the background rating sees it. */
export async function storeFile(input: {
  owner: string; parentId: string | null; name: string; mimeType: string; source: Buffer | string;
  allowAnyType: boolean; writeSource?: FileWriteSource | null;
  onTaken: 'fail' | 'overwrite' | 'rename'; media?: StoredMediaMeta;
}): Promise<StoredFileEntry> {
  const { owner, parentId, name, source, onTaken } = input;
  assertFileTypeAllowed(name, input.allowAnyType);
  FileStoreService.list(owner, parentId, 0, 1);
  const existing = onTaken === 'rename' ? null : FileStoreService.findChild(owner, parentId, name);
  if (existing && (onTaken === 'fail' || existing.kind !== 'file')) throw new FileStoreError(`Name is taken: ${name}. Choose another name or set overwrite: true for a file.`, 409);
  const size = typeof source === 'string' ? (await fs.promises.stat(source)).size : source.length;
  ensureFileStoreDirectories();
  const staging = await fs.promises.mkdtemp(path.join(fileStoreIncoming, 'copy-'));
  const stagedPath = path.join(staging, 'upload.part');
  try {
    if (typeof source === 'string') await fs.promises.copyFile(source, stagedPath);
    else await fs.promises.writeFile(stagedPath, source);
    return withFileStoreWrites(() => {
      const [entry] = FileStoreService.upload(owner, parentId, [{
        path: stagedPath, originalname: Buffer.from(name, 'utf8').toString('latin1'), mimetype: input.mimeType, size,
      } as Express.Multer.File], input.allowAnyType, existing ? { id: existing.id, source: input.writeSource } : undefined, undefined, onTaken === 'rename' ? 'rename' : 'fail');
      if (input.media) saveLibraryLink(entry.id, input.media);
      return entry;
    });
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

/** Saved tags without the parts whose model failed, which would hide a library item; null when none are left. */
function finishedTags(autoTags: string | null | undefined, withoutArtist = false): string | null {
  const tags = AutoTagsComposeService.parse(autoTags);
  if (withoutArtist) delete tags.kaloscope;
  for (const part of ['tagger', 'kaloscope']) {
    if ((tags[part] as { status?: string } | null | undefined)?.status === 'failed') delete tags[part];
  }
  const finished = JSON.stringify(tags);
  return AutoTagsComposeService.hasTagger(finished) || AutoTagsComposeService.hasKaloscope(finished) ? finished : null;
}

/** The type and extension the library stores the file under: a picture's bytes decide over its name, a video's name over its bytes. */
async function libraryFormat(entry: StoredFileEntry, filePath: string) {
  const byName = FileDiscoveryService.getMimeType(entry.name);
  const seen = await filePreviewMime(entry, filePath);
  const mimeType = seen?.startsWith('image/') || !/^(image|video)\//.test(byName) ? seen : byName;
  if (!mimeType || !ALLOWED_MIME_TYPES.includes(mimeType)) throw new FileStoreError('라이브러리가 받지 않는 형식이야.', 415);
  return { mimeType, extension: mimeType === byName ? path.extname(entry.name).slice(1).toLowerCase() : mimeType.split('/')[1] };
}

/** The hash the library would give these bytes, as background-media/{image,video}MediaProcessor.ts work it out. */
async function libraryIdentity(filePath: string, mimeType: string, extension: string): Promise<string> {
  // The store names every file <id>.bin, and the type goes by extension.
  if (determineMediaFileType(mimeType, `x.${extension}`) !== 'image') return generateFileHash(filePath);
  const source = await ImageSimilarityService.createSharedSourceImage(filePath);
  const { hashes } = await ImageSimilarityService.generateImageHashes(filePath, source);
  return (await resolveImageIdentity({ filePath, perceptualCompositeHash: hashes.compositeHash, source })).compositeHash;
}

/** Give a library item the stored file's tags and score where it has none. */
function handOverTags(compositeHash: string, { autoTags, ratingScore }: StoredMediaMeta) {
  const { enabled, autoTagOnUpload, styleVectors } = settingsService.loadSettings().kaloscope;
  // The artist run the library makes itself also stores the style vector, which a file does not keep.
  const tags = finishedTags(autoTags, enabled && autoTagOnUpload && styleVectors !== false);
  const changed = tags
    ? MediaMetadataModel.mergeAutoTags(compositeHash, (current) => {
      const kept = finishedTags(current);
      return AutoTagsComposeService.hasTagger(kept) ? null
        : { auto_tags: JSON.stringify({ ...AutoTagsComposeService.parse(kept), ...JSON.parse(tags) }), rating_score: ratingScore ?? undefined };
    }) !== null
    : ratingScore !== null && MediaMetadataModel.findByHash(compositeHash)?.rating_score == null && MediaMetadataModel.update(compositeHash, { rating_score: ratingScore });
  if (changed) MediaPostprocessVisibilityService.finishAutoTagging(compositeHash);
}

/** Copies being made, by the hash looked up for them: registration finds a duplicate only after it copied the file. */
const copying = new Map<string, Promise<{ hash: string; groupId: number }>>();

/**
 * Save a stored picture or video to the library, unless it is there already. `group` resolves the group to file it under
 * once the file is known to be valid; without it a new copy goes to FILE_BOX_GROUP and an existing item keeps its groups.
 */
export async function saveStoredFileToLibrary(owner: string, fileId: string, group?: () => number, tagWaitMs = TAGGING_WAIT_MS): Promise<FileToLibraryResult> {
  const { entry, filePath } = FileStoreService.resolveFile(owner, fileId);
  const revision = contentRevision(filePath);
  if (!revision) throw new FileStoreError('원본 파일을 찾을 수 없어.', 404);
  const { mimeType, extension } = await libraryFormat(entry, filePath);
  await validateUploadedMediaFile({ path: filePath, mimetype: mimeType });
  const tagging = runningMediaTagging(fileTaggingKey(fileId, revision));
  if (tagging) await Promise.race([tagging.catch(() => undefined), sleep(tagWaitMs, undefined, { ref: false })]);

  const known = storedMediaMeta(fileId).libraryHash;
  let hash = known && findLibraryMedia(known) ? known : await libraryIdentity(filePath, mimeType, extension);
  let groupId: number | null = null;
  // No await between this lookup and the set below.
  const running = copying.get(hash);
  const exists = !running && findLibraryMedia(hash) !== null;
  if (!exists) {
    let copy = running;
    if (!copy) {
      const identity = hash;
      const target = group ? group() : GroupPathService.resolveOrCreate(FILE_BOX_GROUP).groupId;
      copy = saveMediaFileToLibrary({ sourcePath: filePath, extension, mimeType, name: entry.name, groupId: target })
        .then((saved) => ({ hash: saved, groupId: target }))
        .finally(() => copying.delete(identity));
      copying.set(identity, copy);
    }
    ({ hash, groupId } = await copy);
  }
  // Before any other await: the library's own tagger starts on the next timer turn.
  if (contentRevision(filePath) === revision) handOverTags(hash, storedMediaMeta(fileId));
  if (group && (exists || running)) {
    groupId = group();
    assignGeneratedMediaToGroup(groupId, [hash]);
  }
  const media = MediaMetadataModel.findByHash(hash);
  const ratingScore = media?.rating_score ?? null;
  saveLibraryLink(fileId, { autoTags: finishedTags(media?.auto_tags), ratingScore, libraryHash: hash }, { filePath, revision });
  return { status: exists ? 'exists' : 'saved', compositeHash: hash, groupId, hidden: ImageSafetyService.isHidden(ratingScore) };
}

/** Save a library item the gallery shows as a stored file, unless this folder already holds a copy of it. */
export async function saveLibraryMediaToFiles(owner: string, compositeHash: string, parentId: string | null, options: { allowAnyType: boolean }): Promise<LibraryToFileResult> {
  const record = MediaMetadataModel.findByHash(compositeHash);
  if (!record || !MediaPostprocessVisibilityService.isReadyRecord(record)) throw new FileStoreError('라이브러리에서 찾을 수 없어.', 404);
  if (ImageSafetyService.isHidden(record.rating_score)) throw new FileStoreError('등급 때문에 숨겨진 그림이야.', 403);
  const media = findLibraryMedia(compositeHash);
  if (!media) throw new FileStoreError('라이브러리에서 찾을 수 없어.', 404);
  const copy = getUserSettingsDb().prepare(`SELECT e.* FROM stored_file_entries e JOIN stored_file_media_meta m ON m.file_id = e.id
    WHERE e.parent_id IS ? AND e.deleted_at IS NULL AND e.chat_owner_key IS NULL AND m.library_hash = ? LIMIT 1`).get(parentId, compositeHash) as FileRow | undefined;
  if (copy) return { status: 'exists', file: toEntry(copy) };
  let { name } = media;
  // The library may hold a name the store refuses.
  try { normalizeName(name); } catch { name = `${compositeHash}${path.extname(name).toLowerCase()}`; }
  const file = await storeFile({
    owner, parentId, name, mimeType: media.mimeType, source: media.filePath, allowAnyType: options.allowAnyType, onTaken: 'rename',
    media: { autoTags: finishedTags(record.auto_tags), ratingScore: record.rating_score ?? null, libraryHash: compositeHash },
  });
  return { status: 'saved', file };
}

/** The file's library copy when the gallery shows one, else null. */
export function libraryCopyOf(fileId: string): string | null {
  const { libraryHash } = storedMediaMeta(fileId);
  if (!libraryHash || !findLibraryMedia(libraryHash)) return null;
  const record = MediaMetadataModel.findByHash(libraryHash);
  return MediaPostprocessVisibilityService.isReadyRecord(record) && !ImageSafetyService.isHidden(record?.rating_score) ? libraryHash : null;
}

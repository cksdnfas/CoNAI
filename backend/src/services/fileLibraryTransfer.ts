import fs from 'fs';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';
import type { FileToLibraryResult, FileWriteSource, LibraryToFileResult, StoredFileEntry } from '@conai/shared';
import { getUserSettingsDb } from '../database/userSettingsDb';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { validateUploadedMediaFile } from '../routes/images/uploadSecurity';
import { ensureFileStoreDirectories, fileStoreIncoming } from './fileStorePaths';
import { FileStoreError, FileStoreService, assertFileTypeAllowed, normalizeName, toEntry, type FileRow } from './fileStoreService';
import { withFileStoreWrites } from './fileStoreWriteTransaction';
import { assignGeneratedMediaToGroup } from './generationTargetGroupService';
import { GroupPathService } from './groupPathService';
import { ImageSafetyService } from './imageSafetyService';
import { saveMediaFileToLibrary } from './libraryMediaIngest';
import { MediaPostprocessVisibilityService } from './mediaPostprocessVisibilityService';
import { fileTaggingKey, runningMediaTagging } from './mediaTaggingRuns';
import { findLibraryMedia } from './sprite/spriteLibrary';
import { contentRevision, ensureStoredMedia, storedMedia, storedMediaFormat } from './storedFileMedia';

/**
 * Copies between the shared file store and the library, for the buttons, MCP tools and Agent PC alike. Both sides know
 * a picture by one media row (mediaItems.ts), so what the other side already holds is found before anything is copied,
 * and its prompt, tags and score are the copy's too.
 */

const FILE_BOX_GROUP = '파일함';
/** How long a save waits for tags being extracted from the same file. */
const TAGGING_WAIT_MS = 60_000;

/** Save bytes, or a copy of the file at `source`, as a stored file. `compositeHash`: the media row those bytes are known to have. */
export async function storeFile(input: {
  owner: string; parentId: string | null; name: string; mimeType: string; source: Buffer | string;
  allowAnyType: boolean; writeSource?: FileWriteSource | null;
  onTaken: 'fail' | 'overwrite' | 'rename'; compositeHash?: string;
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
      if (input.compositeHash) getUserSettingsDb().prepare('UPDATE stored_file_entries SET composite_hash = ? WHERE id = ?').run(input.compositeHash, entry.id);
      return entry;
    });
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}

/** The type and extension the library stores the file under. */
async function libraryFormat(entry: StoredFileEntry, filePath: string) {
  const format = await storedMediaFormat(entry, filePath);
  if (!format?.library) throw new FileStoreError('라이브러리가 받지 않는 형식이야.', 415);
  return format;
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

  const media = await ensureStoredMedia(fileId);
  if (!media) throw new FileStoreError('원본 파일을 찾을 수 없어.', 404);
  let hash = media.composite_hash;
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
  if (group && (exists || running)) {
    groupId = group();
    assignGeneratedMediaToGroup(groupId, [hash]);
  }
  return { status: exists ? 'exists' : 'saved', compositeHash: hash, groupId, hidden: ImageSafetyService.isHidden(MediaMetadataModel.findByHash(hash)?.rating_score) };
}

/** Save a library item the gallery shows as a stored file, unless this folder already holds a copy of it. */
export async function saveLibraryMediaToFiles(owner: string, compositeHash: string, parentId: string | null, options: { allowAnyType: boolean }): Promise<LibraryToFileResult> {
  const record = MediaMetadataModel.findByHash(compositeHash);
  if (!record || !MediaPostprocessVisibilityService.isReadyRecord(record)) throw new FileStoreError('라이브러리에서 찾을 수 없어.', 404);
  if (ImageSafetyService.isHidden(record.rating_score)) throw new FileStoreError('등급 때문에 숨겨진 그림이야.', 403);
  const media = findLibraryMedia(compositeHash);
  if (!media) throw new FileStoreError('라이브러리에서 찾을 수 없어.', 404);
  const copy = getUserSettingsDb().prepare(`SELECT * FROM stored_file_entries
    WHERE composite_hash = ? AND parent_id IS ? AND deleted_at IS NULL AND chat_owner_key IS NULL LIMIT 1`).get(compositeHash, parentId) as FileRow | undefined;
  if (copy) return { status: 'exists', file: toEntry(copy) };
  let { name } = media;
  // The library may hold a name the store refuses.
  try { normalizeName(name); } catch { name = `${compositeHash}${path.extname(name).toLowerCase()}`; }
  const file = await storeFile({
    owner, parentId, name, mimeType: media.mimeType, source: media.filePath, allowAnyType: options.allowAnyType, onTaken: 'rename', compositeHash,
  });
  return { status: 'saved', file };
}

/** The file's library copy when the gallery shows one, else null. */
export function libraryCopyOf(fileId: string): string | null {
  const media = storedMedia(fileId);
  if (!media?.in_library || !findLibraryMedia(media.composite_hash)) return null;
  return MediaPostprocessVisibilityService.isReadyRecord(media) && !ImageSafetyService.isHidden(media.rating_score) ? media.composite_hash : null;
}

import fs from 'fs';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { requireRead, requireEdit, requireDelete } from '../middleware/authMiddleware';
import { createUploadStorage, wrapUploadMiddleware, MAX_UPLOAD_FILE_SIZE_BYTES, MAX_MULTIPLE_UPLOAD_FILES, MAX_MULTIPLE_UPLOAD_TOTAL_BYTES } from '../middleware/upload';
import { asyncHandler, cancellableAsyncHandler } from '../middleware/asyncHandler';
import { FileStoreError, FileStoreService, MAX_TEXT_DOCUMENT_BYTES, assertFileTypeAllowed, fileOwnerKey, parseFileId, type UploadConflict } from '../services/fileStoreService';
import { ensureFileStoreDirectories, fileStoreIncoming } from '../services/fileStorePaths';
import { getFileThumbnail } from '../services/fileStorePreview';
import { retryFileSearchIndex, searchStoredFiles } from '../services/fileStoreSearch';
import { addAudioMount, listAudioMounts, listAudioTracks, removeAudioMount, retryAudioMeta } from '../services/fileStoreAudio';
import { FileStoreRevisions } from '../services/fileStoreRevisions';
import { BATCH_TAG_IDS_MESSAGE, batchTagIds } from '../services/mediaBatchTag';
import { storedImageInfo, tagStoredFile } from '../services/storedFileMedia';
import { libraryCopyOf, saveLibraryMediaToFiles, saveStoredFileToLibrary } from '../services/fileLibraryTransfer';
import { ChatProfileStore } from '../services/codex-chat/chatProfiles';
import { settingsService } from '../services/settingsService';
import type { FileWriteSource } from '@conai/shared';
import { getRequesterAccountId, isAdminRequest } from './requester-session-helpers';
import { respondWithStartedJob } from './runtimeJobRouteHelpers';
import { sendStoredFileView } from './storedFileResponse';
import { UploadValidationError } from './images/uploadSecurity';

const router = Router();
router.use(requireRead);
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'private, no-store'); next(); });

// The account identifies the writer; it does not select a private file store.
const owner = (req: Request) => fileOwnerKey(getRequesterAccountId(req));
const id = (req: Request) => parseFileId(req.params.id) as string;
const editorSource = (req: Request): FileWriteSource => ({ via: 'editor', accountId: getRequesterAccountId(req) });
/** A listed writer with the chat character's name, when it was one. */
const named = (source: FileWriteSource | null): FileWriteSource | null => {
  const name = source?.profileId !== undefined ? ChatProfileStore.find(source.profileId)?.name : undefined;
  return source && name ? { ...source, profileName: name } : source;
};
/** Restricted types (executables and the like) are for administrators; bootstrap is the local administrator. */
const allowAnyType = (req: Request) => isAdminRequest(req);
/** A document body from the editor. */
const textBody = (req: Request) => {
  const text: unknown = req.body?.text;
  if (typeof text !== 'string') throw new FileStoreError('내용이 비었어.');
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_DOCUMENT_BYTES) throw new FileStoreError('문서는 2MB까지 저장할 수 있어. 더 큰 파일은 업로드해줘.', 413);
  return text;
};

/** GET /api/files?parentId=&offset=&limit=&sort=name|modified|size&direction=asc|desc — folders first; default name, asc. */
router.get('/', (req, res) => {
  res.json({ success: true, data: FileStoreService.list(owner(req), parseFileId(req.query.parentId, true), Number(req.query.offset ?? 0), Number(req.query.limit ?? 100), { sort: req.query.sort, direction: req.query.direction }) });
});
router.get('/folders', (req, res) => res.json({ success: true, data: FileStoreService.folders(owner(req)) }));
/**
 * GET /api/files/search?q=&limit=&folderId= — files and folders whose name or text contains every word ("quoted phrase" =
 * one term); with folderId, only that live shared folder and everything under it.
 */
router.get('/search', cancellableAsyncHandler(async (req, res, signal) => {
  const store = owner(req);
  const folderId = parseFileId(req.query.folderId, true);
  // Refuses a missing, deleted, non-folder or chat-private id before searching.
  if (folderId) FileStoreService.list(store, folderId, 0, 1);
  res.json({ success: true, data: await searchStoredFiles(store, req.query.q, Number(req.query.limit ?? 50), folderId ? [folderId] : undefined, { semantic: true, signal }) });
}));
router.post('/folders', requireEdit, (req, res) => {
  res.status(201).json({ success: true, data: FileStoreService.createFolder(owner(req), parseFileId(req.body?.parentId, true), req.body?.name) });
});
/** POST /api/files/text — a new text document (name must be free and end in a text extension). */
router.post('/text', requireEdit, (req, res) => {
  res.status(201).json({ success: true, data: FileStoreService.writeText(owner(req), parseFileId(req.body?.parentId, true), req.body?.name, textBody(req), { create: true, source: editorSource(req) }) });
});

const upload = wrapUploadMiddleware(multer({
  storage: createUploadStorage(MAX_MULTIPLE_UPLOAD_TOTAL_BYTES, fileStoreIncoming, false),
  // The one text field is a folder upload's `paths`. busboy refuses the request once the part count reaches `parts`,
  // so a full batch (every file plus `paths`) needs one more than it holds.
  limits: { fileSize: MAX_UPLOAD_FILE_SIZE_BYTES, files: MAX_MULTIPLE_UPLOAD_FILES, fields: 1, parts: MAX_MULTIPLE_UPLOAD_FILES + 2 },
  // Reject restricted extensions before their bytes are received; the service rechecks the decoded name on commit.
  fileFilter: (req, file, callback) => {
    try {
      assertFileTypeAllowed(file.originalname, req.res?.locals.allowAnyType === true);
      callback(null, true);
    } catch (error) {
      callback(error as Error);
    }
  },
}).array('files', MAX_MULTIPLE_UPLOAD_FILES));

/** A folder upload's `paths` field: a JSON array with one relative `a/b/name.ext` per file, checked by the service. */
const uploadPaths = (value: unknown): unknown => {
  if (value === undefined) return undefined;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { /* reported below */ }
  }
  throw new FileStoreError('업로드 경로는 파일마다 하나씩 담은 JSON 배열로 보내줘.');
};

/** `onConflict` query value of an upload (default fail); the multipart body carries no field for it. */
const uploadConflict = (value: unknown): UploadConflict => {
  if (value === undefined || value === 'fail' || value === 'skip' || value === 'rename') return value ?? 'fail';
  throw new FileStoreError('onConflict는 fail, skip, rename 중 하나여야 해.');
};

/** POST /api/files/upload/check-existing {parentId, paths} — which folder-upload paths (≤1000) already hold a file; read only. */
router.post('/upload/check-existing', (req, res) => {
  res.json({ success: true, data: FileStoreService.existingUploadPaths(owner(req), parseFileId(req.body?.parentId, true), req.body?.paths) });
});

/**
 * POST /api/files/upload?parentId=&onConflict=fail|skip|rename — `files` (1~20); optional `paths` recreates a folder tree under
 * parentId. `skip` leaves out files whose name is taken by a file and returns only the created entries (possibly none);
 * `rename` stores a file whose name is taken as `name-2`.
 */
router.post('/upload', requireEdit, (req, res, next) => {
  // Validate the destination before receiving bytes, then recheck it inside the commit transaction.
  res.locals.onConflict = uploadConflict(req.query.onConflict);
  FileStoreService.list(owner(req), parseFileId(req.query.parentId, true), 0, 1);
  ensureFileStoreDirectories();
  res.locals.allowAnyType = allowAnyType(req);
  next();
}, upload, asyncHandler(async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : [];
  try {
    if (files.length === 0) throw new FileStoreError('파일을 선택해줘.');
    const data = FileStoreService.upload(owner(req), parseFileId(req.query.parentId, true), files, res.locals.allowAnyType === true, undefined, uploadPaths(req.body?.paths), res.locals.onConflict as UploadConflict);
    FileStoreService.purgeDeleted();
    res.status(201).json({ success: true, data });
  } finally {
    await Promise.all(files.map((file) => fs.promises.rm(file.path, { force: true }).catch(() => undefined)));
  }
}));

// Audio library (before /:id routes, which would take `audio` as an ID). Reads are covered by router.use(requireRead).
/** GET /api/files/audio/mounts — pinned shared folders with audio and pending-probe counts. */
router.get('/audio/mounts', (_req, res) => res.json({ success: true, data: listAudioMounts() }));
/** POST /api/files/audio/mounts {folderId} — pin a shared folder (idempotent); returns the mounts. */
router.post('/audio/mounts', requireEdit, (req, res) => res.json({ success: true, data: addAudioMount(req.body?.folderId) }));
router.delete('/audio/mounts/:folderId', requireEdit, (req, res) => res.json({ success: true, data: removeAudioMount(req.params.folderId) }));
/** GET /api/files/audio/tracks?folderId=&recursive=&q=&ext=&sort=&direction=&offset=&limit= — see StoredAudioListing. */
router.get('/audio/tracks', (req, res) => {
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined);
  res.json({ success: true, data: listAudioTracks({
    folderId: req.query.folderId, recursive: req.query.recursive !== 'false', q: text(req.query.q), ext: text(req.query.ext),
    sort: text(req.query.sort), direction: text(req.query.direction), offset: Number(req.query.offset ?? 0), limit: Number(req.query.limit ?? 100),
  }) });
});
/** POST /api/files/audio/reindex {folderId?} — probe failed files again (below folderId, or everywhere). */
router.post('/audio/reindex', requireEdit, (req, res) => res.json({ success: true, data: retryAudioMeta(req.body?.folderId) }));

router.post('/move', requireEdit, (req, res) => {
  FileStoreService.move(owner(req), req.body?.ids, parseFileId(req.body?.parentId, true));
  res.json({ success: true });
});
/** POST /api/files/from-library {compositeHash, parentId} — copy a visible library item into a folder, or answer with the copy it holds (LibraryToFileResult). */
router.post('/from-library', requireEdit, asyncHandler(async (req, res) => {
  const compositeHash: unknown = req.body?.compositeHash;
  if (typeof compositeHash !== 'string') throw new FileStoreError('저장할 그림을 골라줘.');
  // A large file outlasts the server's 60 s socket limit (index.ts).
  res.socket?.setTimeout(0);
  res.status(201).json({ success: true, data: await saveLibraryMediaToFiles(owner(req), compositeHash, parseFileId(req.body?.parentId, true), { allowAnyType: allowAnyType(req) }) });
}));
router.post('/delete', requireDelete, (req, res) => {
  const trash = settingsService.loadSettings().general.deleteProtection.enabled;
  res.json({ success: true, data: FileStoreService.delete(owner(req), req.body?.ids, { trash, refuseLinked: true }) });
});
/** POST /api/files/tag {ids} (1-500) — 202 + a `media-batch-tag` job; counts are in its progress, failures in its errors. */
router.post('/tag', requireEdit, (req, res) => {
  const ids = batchTagIds(req.body?.ids);
  if (!ids) throw new FileStoreError(BATCH_TAG_IDS_MESSAGE);
  respondWithStartedJob(req, res, 'media-batch-tag', { target: 'files', ids, owner: owner(req) }, 'Tagging is already running');
});

// File-store trash (before /:id routes, which would take `trash` as an ID).
router.get('/trash', requireDelete, (req, res) => {
  res.json({ success: true, data: FileStoreService.listTrash(owner(req), Number(req.query.offset ?? 0), Number(req.query.limit ?? 100)) });
});
router.post('/trash/restore', requireDelete, (req, res) => {
  const conflict = req.body?.conflict === 'rename' ? 'rename' : 'fail';
  res.json({ success: true, data: FileStoreService.restoreTrash(owner(req), req.body?.ids, conflict) });
});
router.post('/trash/delete', requireDelete, (req, res) => {
  res.json({ success: true, data: FileStoreService.deleteTrashPermanently(owner(req), req.body?.ids) });
});
router.post('/trash/empty', requireDelete, (req, res) => {
  res.json({ success: true, data: FileStoreService.emptyTrash(owner(req)) });
});
router.get('/trash/:id/view', requireDelete, asyncHandler(async (req, res, next) => sendStoredFileView(res, next, FileStoreService.resolveTrashedFile(owner(req), id(req)))));
router.get('/trash/:id/thumbnail', requireDelete, asyncHandler(async (req, res) => {
  const store = owner(req);
  const fileId = id(req);
  const { entry, filePath } = FileStoreService.resolveTrashedFile(store, fileId);
  const cached = await getFileThumbnail(store, entry, filePath, () => FileStoreService.resolveTrashedFile(store, fileId));
  res.setHeader('Content-Type', 'image/webp');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-cache');
  res.sendFile(cached, { dotfiles: 'allow' });
}));
router.get('/trash/:id/download', requireDelete, asyncHandler(async (req, res, next) => {
  const { entry, filePath } = FileStoreService.resolveTrashedFile(owner(req), id(req));
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.download(filePath, entry.name, { dotfiles: 'allow' }, (error) => { if (error && !res.headersSent) next(error); });
}));
router.patch('/:id', requireEdit, (req, res) => {
  res.json({ success: true, data: FileStoreService.rename(owner(req), id(req), req.body?.name, allowAnyType(req)) });
});
router.get('/:id', (req, res) => res.json({ success: true, data: FileStoreService.get(owner(req), id(req)) }));
/** GET /api/files/:id/neighbors?sort=&direction=&kind=viewer|document — previous/next file (of that kind) in the listing order of GET /api/files. */
router.get('/:id/neighbors', (req, res) => res.json({ success: true, data: FileStoreService.neighbors(owner(req), id(req), { sort: req.query.sort, direction: req.query.direction, kind: req.query.kind }) }));
const viewerRecord = async (req: Request) => ({ ...await storedImageInfo(owner(req), id(req)), library_hash: libraryCopyOf(id(req)) });
/** GET /api/files/:id/image-info — the file as the image viewer's record: prompt metadata, auto tags, tagging state, library copy. */
router.get('/:id/image-info', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await viewerRecord(req) });
}));
/** POST /api/files/:id/tag {mode?: all|missing} — run the tag models (or join a run) and answer with image-info when done. */
router.post('/:id/tag', requireEdit, asyncHandler(async (req, res) => {
  const { entry } = FileStoreService.resolveFile(owner(req), id(req));
  // index.ts 의 server.setTimeout(60000) 은 모델을 처음 받거나 여는 동안 연결을 끊는다.
  res.socket?.setTimeout(0);
  const result = await tagStoredFile(entry.id, req.body?.mode === 'missing' ? 'missing' : 'all', 'high');
  if (!result.success) throw new FileStoreError(result.error, result.error_type === 'ContentChanged' ? 409 : 500);
  res.json({ success: true, data: await viewerRecord(req) });
}));
/** POST /api/files/:id/to-library — save the picture or video to the library, or find the copy it holds (FileToLibraryResult). */
router.post('/:id/to-library', requireEdit, asyncHandler(async (req, res) => {
  res.socket?.setTimeout(0);
  res.json({ success: true, data: await saveStoredFileToLibrary(owner(req), id(req)) });
}));
router.post('/:id/reindex', asyncHandler(async (req, res) => {
  res.json({ success: true, data: await retryFileSearchIndex(owner(req), id(req)) });
}));
router.get('/:id/text', asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: await FileStoreService.readText(owner(req), id(req), Number(req.query.offset ?? 0), Number(req.query.limit ?? 16000), { source: req.query.source === 'extracted' ? 'extracted' : 'original', revision: typeof req.query.revision === 'string' ? req.query.revision : undefined }) });
}));
/** The editor opens text and its revision together. */
router.get('/:id/edit', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: FileStoreService.readEditableText(owner(req), id(req)) });
});
/** PUT /api/files/:id/text — replace the revision the editor opened (same id). */
router.put('/:id/text', requireEdit, (req, res) => {
  const revision = req.body?.expectedRevision;
  if (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) throw new FileStoreError('최신 파일을 다시 연 뒤 저장해줘.', 428);
  res.json({ success: true, data: FileStoreService.updateText(owner(req), id(req), textBody(req), { source: editorSource(req), expectedRevision: revision }) });
});
/** GET /api/files/:id/revisions — the file's earlier texts, newest first, and who wrote the current one. */
router.get('/:id/revisions', (req, res) => {
  const fileOwner = owner(req);
  const entry = FileStoreService.get(fileOwner, id(req));
  res.json({ success: true, data: { current: { writtenAt: entry.updatedAt, writtenBy: named(FileStoreRevisions.writer(entry.id)) }, revisions: FileStoreRevisions.list(fileOwner, entry.id).map((revision) => ({ ...revision, writtenBy: named(revision.writtenBy), replacedBy: named(revision.replacedBy) })) } });
});
/** GET /api/files/:id/revisions/:revisionId — one earlier text. */
router.get('/:id/revisions/:revisionId', (req, res) => {
  const fileOwner = owner(req);
  const entry = FileStoreService.get(fileOwner, id(req));
  const text = FileStoreRevisions.readText(fileOwner, entry.id, String(req.params.revisionId));
  if (text === null) throw new FileStoreError('그 버전을 찾을 수 없어.', 404);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: { revision: FileStoreRevisions.find(fileOwner, entry.id, String(req.params.revisionId)), text } });
});
/** POST /api/files/:id/revisions/:revisionId/restore — put that text back (the current one is kept as a version). */
router.post('/:id/revisions/:revisionId/restore', requireEdit, (req, res) => {
  res.json({ success: true, data: FileStoreService.restoreRevision(owner(req), id(req), String(req.params.revisionId), { via: 'restore', accountId: getRequesterAccountId(req) }) });
});
/** GET /api/files/:id/view — inline media or inert text. */
router.get('/:id/view', asyncHandler(async (req, res, next) => sendStoredFileView(res, next, FileStoreService.resolveFile(owner(req), id(req)))));
/** GET /api/files/:id/thumbnail — cached, bounded image/video WebP for the icon view and picker. */
router.get('/:id/thumbnail', asyncHandler(async (req, res) => {
  const store = owner(req);
  const { entry, filePath } = FileStoreService.resolveFile(store, id(req));
  const cached = await getFileThumbnail(store, entry, filePath);
  res.setHeader('Content-Type', 'image/webp');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-cache');
  res.sendFile(cached, { dotfiles: 'allow' });
}));
router.get('/:id/download', asyncHandler(async (req, res, next) => {
  const { entry, filePath } = FileStoreService.resolveFile(owner(req), id(req));
  // Even HTML and SVG are inert downloads; never expose the private root with express.static.
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  res.download(filePath, entry.name, { dotfiles: 'allow' }, (error) => { if (error && !res.headersSent) next(error); });
}));
router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof FileStoreError) {
    res.status(error.status).json({ success: false, error: error.message });
    return;
  }
  if (error instanceof UploadValidationError) {
    res.status(error.statusCode).json({ success: false, error: '라이브러리에 넣을 수 없는 파일이야.' });
    return;
  }
  next(error);
});

export default router;

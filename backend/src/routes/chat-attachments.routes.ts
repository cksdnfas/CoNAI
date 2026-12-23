import fs from 'fs'
import { Router, type NextFunction, type Request, type Response } from 'express'
import multer from 'multer'
import { asyncHandler } from '../middleware/asyncHandler'
import { requireAttach, requireEdit } from '../middleware/authMiddleware'
import { createUploadStorage, wrapUploadMiddleware, MAX_UPLOAD_FILE_SIZE_BYTES, MAX_MULTIPLE_UPLOAD_FILES, MAX_MULTIPLE_UPLOAD_TOTAL_BYTES } from '../middleware/upload'
import { FileStoreError, FileStoreService, assertFileTypeAllowed, chatAttachmentOwner, fileOwnerKey, parseFileId } from '../services/fileStoreService'
import { storeFile } from '../services/fileLibraryTransfer'
import { registerStoredMediaFiles, storedImageInfo, storedMedia, tagStoredFile } from '../services/storedFileMedia'
import { ensureFileStoreDirectories, fileStoreIncoming } from '../services/fileStorePaths'
import { getRequesterAccountId, isAdminRequest } from './requester-session-helpers'
import { parseId, requireChatAccess } from './codex-chat-route-helpers'
import { sendStoredFileView } from './storedFileResponse'
import { CodexChatStore } from '../services/codex-chat/codexChatStore'
import { requirePrivateAttachmentDestination } from '../services/codex-chat/chatAttachmentPrivacy'

const router = Router()
router.use(requireChatAccess)
router.use((_req, res, next) => { res.setHeader('Cache-Control', 'private, no-store'); next() })
const owner = (req: Request) => chatAttachmentOwner(getRequesterAccountId(req))
/** The account's own attachment. Its owner key finds shared files too, which need the read right, so those are refused. */
const attachment = (req: Request) => {
  const file = FileStoreService.resolveFile(owner(req), parseFileId(req.params.id) as string)
  if (!file.entry.chatAttachment) throw new FileStoreError('채팅 첨부를 찾을 수 없어.', 404)
  return file
}
function requireUploadThread(req: Request) {
  const threadId = parseId(req.query.threadId)
  if (threadId === null) throw new FileStoreError('파일을 첨부할 채팅을 선택해줘.')
  if (!CodexChatStore.findThread(threadId, getRequesterAccountId(req))) throw new FileStoreError('채팅을 찾을 수 없어.', 404)
  requirePrivateAttachmentDestination(threadId)
}
const upload = wrapUploadMiddleware(multer({
  storage: createUploadStorage(MAX_MULTIPLE_UPLOAD_TOTAL_BYTES, fileStoreIncoming, false),
  limits: { fileSize: MAX_UPLOAD_FILE_SIZE_BYTES, files: MAX_MULTIPLE_UPLOAD_FILES, fields: 0, parts: MAX_MULTIPLE_UPLOAD_FILES },
  fileFilter: (req, file, callback) => {
    try { assertFileTypeAllowed(file.originalname, req.res?.locals.allowAnyType === true); callback(null, true) }
    catch (error) { callback(error as Error) }
  },
}).array('files', MAX_MULTIPLE_UPLOAD_FILES))

router.post('/upload', requireAttach, (req, res, next) => {
  requireUploadThread(req)
  ensureFileStoreDirectories()
  res.locals.allowAnyType = isAdminRequest(req)
  next()
}, upload, asyncHandler(async (req, res) => {
  const files = Array.isArray(req.files) ? req.files : []
  try {
    if (!files.length) throw new FileStoreError('파일을 선택해줘.')
    requireUploadThread(req)
    const data = FileStoreService.upload(owner(req), null, files, res.locals.allowAnyType === true)
    FileStoreService.purgeDeleted()
    registerStoredMediaFiles(data.map((entry) => entry.id))
    res.status(201).json({ success: true, data })
  } finally {
    await Promise.all(files.map(file => fs.promises.rm(file.path, { force: true })))
  }
}))

router.get('/:id/download', (req, res, next) => {
  const { entry, filePath } = attachment(req)
  res.setHeader('Content-Type', 'application/octet-stream')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', 'sandbox')
  res.download(filePath, entry.name, { dotfiles: 'allow' }, error => { if (error && !res.headersSent) next(error) })
})
// The /api/files/:id routes of the same names, for the account's own attachment.
router.get('/:id/view', asyncHandler(async (req, res, next) => sendStoredFileView(res, next, attachment(req))))
router.get('/:id/text', asyncHandler(async (req, res) => {
  const { entry } = attachment(req)
  res.json({ success: true, data: await FileStoreService.readText(owner(req), entry.id, Number(req.query.offset ?? 0), Number(req.query.limit ?? 16000), { source: 'original', revision: typeof req.query.revision === 'string' ? req.query.revision : undefined }) })
}))
router.get('/:id/image-info', asyncHandler(async (req, res) => {
  const { entry } = attachment(req)
  res.json({ success: true, data: await storedImageInfo(owner(req), entry.id) })
}))
router.post('/:id/tag', asyncHandler(async (req, res) => {
  const { entry } = attachment(req)
  // Loading a model outlasts the server's 60 s socket limit (index.ts).
  res.socket?.setTimeout(0)
  const result = await tagStoredFile(entry.id, req.body?.mode === 'missing' ? 'missing' : 'all', 'high')
  if (!result.success) throw new FileStoreError(result.error, result.error_type === 'ContentChanged' ? 409 : 500)
  res.json({ success: true, data: await storedImageInfo(owner(req), entry.id) })
}))
/** POST /:id/store {parentId} — copy the attachment, with its tags and score, into the shared file store; the attachment stays private. */
router.post('/:id/store', requireEdit, asyncHandler(async (req, res) => {
  const { entry, filePath } = attachment(req)
  res.socket?.setTimeout(0)
  res.status(201).json({ success: true, data: await storeFile({
    owner: fileOwnerKey(getRequesterAccountId(req)), parentId: parseFileId(req.body?.parentId, true), name: entry.name, mimeType: entry.mimeType ?? 'application/octet-stream',
    source: filePath, allowAnyType: isAdminRequest(req), onTaken: 'rename', compositeHash: storedMedia(entry.id)?.composite_hash,
  }) })
}))

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof FileStoreError) { res.status(error.status).json({ success: false, error: error.message }); return }
  next(error)
})
export default router

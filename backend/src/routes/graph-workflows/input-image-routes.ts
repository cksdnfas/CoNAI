import fs from 'fs'
import multer from 'multer'
import { requireAttachOrLibrary, requireRead } from '../../middleware/authMiddleware';
import { resolveUploadsPath, runtimePaths } from '../../config/runtimePaths'
import { createUploadStorage, wrapUploadMiddleware } from '../../middleware/upload'
import { importWorkflowInputAudioFromFileStore, storeWorkflowInputAudio } from '../../services/audio/audioGenerationOutputs'
import { AudioServiceError } from '../../services/audio/audioService'
import { AudioStoreError } from '../../services/audio/audioStore'
import { requesterHasRight } from '../../middleware/featureAccess'
import { orPublicWorkflow } from '../../middleware/publicWorkflowScope'
import { requireFileStoreOwner } from '../../services/fileStoreAccess'
import { FileStoreError, parseFileId } from '../../services/fileStoreService'
import { ImageUploadService } from '../../services/imageUploadService'
import { getRequester, getRequesterAccountId, getRequesterAccountType } from '../requester-session-helpers'
import { Router, type Request, type Response } from 'express'
import { asyncHandler } from '../../middleware/asyncHandler'
import { sendRouteBadRequest } from '../routeValidation'
import type { ModuleGraphResponse } from '../../types/moduleGraph'
import { WorkflowInputImageError, ingestWorkflowInputImage, ingestWorkflowInputMedia, isOwnInputImage, withInputImageGrant } from '../../services/workflowInputImages'

// shortcut: a video is read whole into memory to sniff and hash it; stream it if uploads near this cap become common.
const MAX_INPUT_MEDIA_BYTES = 500 * 1024 * 1024
const parseInputMedia = wrapUploadMiddleware(multer({
  // Browsers send multipart file names as UTF-8; multer's latin1 default turns Korean names into mojibake.
  defParamCharset: 'utf8',
  storage: createUploadStorage(MAX_INPUT_MEDIA_BYTES, runtimePaths.tempDir),
  limits: { fileSize: MAX_INPUT_MEDIA_BYTES, files: 1, fields: 4, parts: 5 },
}).single('file'))

/** Images for node values and run inputs: put into the library ("워크플로 입력"), answered with `{ composite_hash }`. */
export function createGraphWorkflowInputImageRoutes() {
  const router = Router()

  // A video file (multipart `file`) joins the library like an image; a sound (`kind=audio`) joins the audio library.
  router.post('/input-media', orPublicWorkflow(requireAttachOrLibrary), (_req, _res, next) => {
    fs.mkdirSync(runtimePaths.tempDir, { recursive: true })
    next()
  }, parseInputMedia, asyncHandler(async (req: Request, res: Response) => {
    const upload = req.file
    if (!upload) {
      return sendRouteBadRequest(res, 'file is required')
    }

    try {
      const ref = req.body?.kind === 'audio'
        ? { audio_candidate_id: (await storeWorkflowInputAudio(upload.path, upload.originalname, getRequesterAccountId(req))).id }
        : await ingestWorkflowInputMedia(await fs.promises.readFile(upload.path), 'video')
      const data = requesterHasRight(getRequester(req), 'read') ? ref : withInputImageGrant(ref, getRequesterAccountId(req))
      return res.status(201).json({ success: true, data } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof WorkflowInputImageError || error instanceof AudioStoreError || error instanceof AudioServiceError) {
        return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      }
      console.error('Error saving workflow input media:', error)
      return res.status(500).json({ success: false, error: 'Failed to save the file' } as ModuleGraphResponse)
    } finally {
      await fs.promises.rm(upload.path, { force: true }).catch(() => undefined)
    }
  }))

  // A sound from the shared file store ({ file_id }), copied like an upload. Readers only: public-workflow guests get no
  // file-store access, and requireFileStoreOwner's owner key never resolves private chat attachments.
  router.post('/input-media/file', requireRead, asyncHandler(async (req: Request, res: Response) => {
    try {
      const fileId = parseFileId(req.body?.file_id) as string
      const accountId = getRequesterAccountId(req)
      const owner = requireFileStoreOwner({ accountId, accountType: getRequesterAccountType(req) })
      const candidate = await importWorkflowInputAudioFromFileStore(owner, fileId, accountId)
      return res.status(201).json({ success: true, data: { audio_candidate_id: candidate.id } } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof FileStoreError || error instanceof AudioStoreError || error instanceof AudioServiceError) {
        return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      }
      console.error('Error importing workflow input audio:', error)
      return res.status(500).json({ success: false, error: 'Failed to import the file' } as ModuleGraphResponse)
    }
  }))

  router.post('/input-images', orPublicWorkflow(requireAttachOrLibrary), asyncHandler(async (req: Request, res: Response) => {
    const dataUrl = typeof req.body?.data_url === 'string' ? req.body.data_url : ''
    if (!dataUrl) {
      return sendRouteBadRequest(res, 'data_url is required')
    }

    try {
      const ref = await ingestWorkflowInputImage(dataUrl)
      const data = requesterHasRight(getRequester(req), 'read') ? ref : withInputImageGrant(ref, getRequesterAccountId(req))
      return res.status(201).json({ success: true, data } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof WorkflowInputImageError) {
        return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      }
      console.error('Error saving workflow input image:', error)
      return res.status(500).json({ success: false, error: 'Failed to save the image' } as ModuleGraphResponse)
    }
  }))

  // The preview of an image the account uploaded itself (its grant), for someone who may not read the library.
  router.get('/input-images/:compositeHash', asyncHandler(async (req: Request, res: Response) => {
    const ref = { composite_hash: String(req.params.compositeHash), grant: req.query.grant }
    const storedPath = isOwnInputImage(ref, getRequesterAccountId(req)) ? ImageUploadService.getActiveFilePath(ref.composite_hash) : null
    if (!storedPath) {
      return res.status(404).json({ success: false, error: 'Image not found' } as ModuleGraphResponse)
    }
    return res.sendFile(resolveUploadsPath(storedPath), { dotfiles: 'allow' }, (error) => {
      if (error && !res.headersSent) res.status(404).end()
    })
  }))

  return router
}

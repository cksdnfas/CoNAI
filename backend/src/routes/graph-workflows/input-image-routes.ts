import { requireAttachOrLibrary } from '../../middleware/authMiddleware';
import { resolveUploadsPath } from '../../config/runtimePaths'
import { requesterHasRight } from '../../middleware/featureAccess'
import { orPublicWorkflow } from '../../middleware/publicWorkflowScope'
import { ImageUploadService } from '../../services/imageUploadService'
import { getRequester, getRequesterAccountId } from '../requester-session-helpers'
import { Router, type Request, type Response } from 'express'
import { asyncHandler } from '../../middleware/asyncHandler'
import { sendRouteBadRequest } from '../routeValidation'
import type { ModuleGraphResponse } from '../../types/moduleGraph'
import { WorkflowInputImageError, ingestWorkflowInputImage, isOwnInputImage, withInputImageGrant } from '../../services/workflowInputImages'

/** Images for node values and run inputs: put into the library ("워크플로 입력"), answered with `{ composite_hash }`. */
export function createGraphWorkflowInputImageRoutes() {
  const router = Router()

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

import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { errorResponse, successResponse } from '@conai/shared'
import { asyncHandler } from '../../middleware/asyncHandler'
import { requireEdit, requireRead } from '../../middleware/authMiddleware'
import { startMediaEditJob, type MediaEditParams } from '../../services/mediaEdit/mediaEditService'
import { getRequesterAccountId } from '../requester-session-helpers'

/** A library hash, or `file:<id>` for a shared stored file (a bare file id looks like a video's hash). */
const source = z.string().regex(/^(?:[0-9a-f]{48}|(?:file:)?[0-9a-f]{32})$/)
const seconds = z.number().min(0)
const saveTo = z.strictObject({ parentId: z.string().regex(/^[0-9a-f]{32}$/).nullable() }).optional()
const bodySchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('save_video_frame'), source, seconds, saveTo }),
  z.strictObject({ operation: z.literal('clip_video'), source, startSeconds: seconds, endSeconds: seconds, format: z.literal('mp4').optional(), saveTo })
    .refine((body) => body.endSeconds > body.startSeconds),
  z.strictObject({ operation: z.literal('join_videos'), sources: z.array(source).min(2).max(500), saveTo }),
])

function editParams(body: z.infer<typeof bodySchema>, requestedByAccountId: number | null): MediaEditParams {
  const common = { saveTo: body.saveTo, requestedByAccountId, contentRatingLimit: null }
  if (body.operation === 'save_video_frame') return { ...common, operation: body.operation, compositeHash: body.source, atSeconds: [body.seconds], shown: true, format: 'png' }
  if (body.operation === 'clip_video') return { ...common, operation: body.operation, compositeHash: body.source, startSeconds: body.startSeconds, endSeconds: body.endSeconds, format: body.format, exact: true }
  return { ...common, operation: body.operation, compositeHashes: body.sources }
}

/**
 * POST /api/images/media-edit — save the frame a player shows, trim a video or join videos.
 * body: { operation: 'save_video_frame', source, seconds } | { operation: 'clip_video', source, startSeconds, endSeconds, format?: 'mp4' }
 *   | { operation: 'join_videos', sources }, each with saveTo?: { parentId } to save into a shared folder (needs edit)
 *   instead of new items in the default library group (reading is enough, as for batch-resize).
 * Answers 202 with the runtime job; progress and the result (MediaEditResult) come through /api/jobs/:id.
 */
const router = Router()

router.post('/', requireRead, (req, res, next) => (req.body?.saveTo === undefined ? next() : requireEdit(req, res, next)), asyncHandler(async (req: Request, res: Response) => {
  const body = bodySchema.safeParse(req.body)
  if (!body.success) {
    res.status(422).json(errorResponse('영상과 시간을 다시 확인해줘.'))
    return
  }
  res.status(202).json(successResponse(startMediaEditJob(editParams(body.data, getRequesterAccountId(req)))))
}))

export { router as mediaEditRoutes }

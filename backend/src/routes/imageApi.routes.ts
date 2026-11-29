import express, { type Request, type Response } from 'express'
import { IMAGE_API_DEFAULT_MODELS, IMAGE_API_PROVIDERS, type ImageApiProvider } from '@conai/shared'
import { requireAdmin } from '../middleware/authMiddleware'
import { asyncHandler } from '../middleware/asyncHandler'
import { sendRouteBadRequest } from './routeValidation'
import { deleteImageApiKey, hasImageApiKey, saveImageApiKey } from '../services/imageApi/imageApiKeys'
import { getImageApiModelOptions, invalidateImageApiModelOptions, listImageApiModels } from '../services/imageApi/imageApiProviders'

const router = express.Router()

function parseProvider(req: Request, res: Response): ImageApiProvider | null {
  const provider = String(req.params.provider)
  if ((IMAGE_API_PROVIDERS as readonly string[]).includes(provider)) return provider as ImageApiProvider
  sendRouteBadRequest(res, `provider must be one of ${IMAGE_API_PROVIDERS.join(', ')}`)
  return null
}

/** GET /api/image-api/status: which providers have a key. Never returns the key itself. */
router.get('/status', (_req, res) => {
  res.json({ success: true, data: Object.fromEntries(IMAGE_API_PROVIDERS.map((provider) => [provider, { configured: hasImageApiKey(provider) }])) })
})

/** GET /api/image-api/:provider/models: the account's image models, or the known defaults without a key. */
router.get('/:provider/models', asyncHandler(async (req: Request, res: Response) => {
  const provider = parseProvider(req, res)
  if (!provider) return
  res.json({ success: true, data: await getImageApiModelOptions(provider) })
}))

/** PUT /api/image-api/:provider/key { apiKey }: checked against the provider's model list before it is stored. */
router.put('/:provider/key', requireAdmin, asyncHandler(async (req: Request, res: Response) => {
  const provider = parseProvider(req, res)
  if (!provider) return
  const apiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : ''
  if (!apiKey) {
    sendRouteBadRequest(res, 'apiKey is required')
    return
  }
  try {
    await listImageApiModels(provider, apiKey)
  } catch (error) {
    res.status(400).json({ success: false, error: error instanceof Error ? error.message : 'API key check failed' })
    return
  }
  saveImageApiKey(provider, apiKey)
  invalidateImageApiModelOptions(provider)
  res.json({ success: true, data: { configured: true, models: await getImageApiModelOptions(provider) } })
}))

/** DELETE /api/image-api/:provider/key */
router.delete('/:provider/key', requireAdmin, (req: Request, res: Response) => {
  const provider = parseProvider(req, res)
  if (!provider) return
  deleteImageApiKey(provider)
  invalidateImageApiModelOptions(provider)
  res.json({ success: true, data: { configured: false, models: IMAGE_API_DEFAULT_MODELS[provider] } })
})

export default router

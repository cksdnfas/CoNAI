import { requireNativeEditRevision } from '../services/nativeEditRevision';
import { Router, Request, Response } from 'express';
import { routeParam } from './routeParam';
import { asyncHandler } from '../middleware/asyncHandler';
import { WildcardModel } from '../models/Wildcard';
import { WildcardService } from '../services/wildcardService';
import { requireEdit, requireDelete } from '../middleware/authMiddleware';

const router = Router();

router.post('/', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  try {
    const result = WildcardService.createWildcard(req.body);
    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error });
    }
    return res.status(201).json({ success: true, data: result.wildcard, ...(result.warning ? { warning: result.warning } : {}) });
  } catch (error) {
    console.error('Error creating wildcard:', error);
    return res.status(500).json({ success: false, error: 'Failed to create wildcard' });
  }
}));

router.put('/:id', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const id = parseInt(routeParam(req.params.id));

  if (isNaN(id)) {
    return res.status(400).json({ success: false, error: 'Invalid wildcard ID' });
  }

  try {
    const result = WildcardService.updateWildcard(id, req.body, (current) => requireNativeEditRevision(req, res, current));
    if (!result) return;
    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error });
    }
    return res.json({ success: true, data: result.wildcard, ...(result.warning ? { warning: result.warning } : {}) });
  } catch (error) {
    console.error('Error updating wildcard:', error);
    return res.status(500).json({ success: false, error: 'Failed to update wildcard' });
  }
}));

router.delete('/:id', requireDelete, asyncHandler(async (req: Request, res: Response) => {
  const id = parseInt(routeParam(req.params.id));
  const cascade = req.query.cascade === 'true';

  if (isNaN(id)) {
    return res.status(400).json({ success: false, error: 'Invalid wildcard ID' });
  }

  try {
    const deleted = WildcardModel.delete(id, cascade);

    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Wildcard not found' });
    }

    return res.json({
      success: true,
      message: cascade ? 'Wildcard and all children deleted successfully' : 'Wildcard deleted successfully'
    });
  } catch (error) {
    console.error('Error deleting wildcard:', error);
    return res.status(500).json({ success: false, error: 'Failed to delete wildcard' });
  }
}));

export { router as wildcardMutationRoutes };

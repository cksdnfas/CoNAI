import { requireNativeEditRevision, withNativeEditRevisions } from '../services/nativeEditRevision';
import { Router, Request, Response } from 'express';
import { routeParam } from './routeParam';
import { asyncHandler } from '../middleware/asyncHandler';
import { requireEdit, requireDelete } from '../middleware/authMiddleware';
import { PromptPresetModel } from '../models/PromptPreset';
import { createPromptPreset, updatePromptPreset } from '../services/promptPresetService';

const router = Router();


function parsePresetRouteId(value: string) {
  const id = parseInt(value, 10);
  return Number.isNaN(id) ? null : id;
}

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const withItems = req.query.withItems !== 'false';
  const hierarchical = req.query.hierarchical === 'true';
  const rootsOnly = req.query.rootsOnly === 'true';

  const presets = hierarchical
    ? PromptPresetModel.findHierarchy(null)
    : rootsOnly
      ? PromptPresetModel.findRoots()
      : withItems
        ? PromptPresetModel.findAllWithItems()
        : PromptPresetModel.findAll();

  return res.json({ success: true, data: withNativeEditRevisions(presets) });
}));

router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const id = parsePresetRouteId(routeParam(req.params.id));
  if (id === null) {
    return res.status(400).json({ success: false, error: 'Invalid prompt preset ID' });
  }

  const preset = PromptPresetModel.findByIdWithItems(id);
  if (!preset) {
    return res.status(404).json({ success: false, error: 'Prompt preset not found' });
  }

  return res.json({ success: true, data: withNativeEditRevisions([preset])[0] });
}));

router.post('/', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const result = createPromptPreset(req.body);
  if (!result.ok) {
    return res.status(result.status).json({ success: false, error: result.error });
  }
  return res.status(201).json({ success: true, data: result.preset });
}));

router.put('/:id', requireEdit, asyncHandler(async (req: Request, res: Response) => {
  const id = parsePresetRouteId(routeParam(req.params.id));
  if (id === null) {
    return res.status(400).json({ success: false, error: 'Invalid prompt preset ID' });
  }

  const result = updatePromptPreset(id, req.body, (current) => requireNativeEditRevision(req, res, current));
  if (!result) return;
  if (!result.ok) {
    return res.status(result.status).json({ success: false, error: result.error });
  }
  return res.json({ success: true, data: result.preset });
}));

router.delete('/:id', requireDelete, asyncHandler(async (req: Request, res: Response) => {
  const id = parsePresetRouteId(routeParam(req.params.id));
  if (id === null) {
    return res.status(400).json({ success: false, error: 'Invalid prompt preset ID' });
  }

  const deleted = PromptPresetModel.delete(id, req.query.cascade === 'true');
  if (!deleted) {
    return res.status(404).json({ success: false, error: 'Prompt preset not found' });
  }

  return res.json({ success: true });
}));

export { router as promptPresetRoutes };

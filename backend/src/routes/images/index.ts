import { Router, Request, Response, NextFunction } from 'express';
import { uploadRoutes } from './upload.routes';
import { queryRoutes } from './query.routes';
import { taggingRoutes } from './tagging.routes';
import { managementRoutes } from './management.routes';
import { similarityRoutes } from './similarity.routes';
import { semanticImageRoutes } from './semantic.routes';
import complexSearchRoutes from './complex-search.routes';
import metadataRoutes from './metadata.routes';
import promptSimilarityRoutes from './prompt-similarity.routes';
import { batchResizeRoutes } from './batch-resize.routes';
import { mediaEditRoutes } from './media-edit.routes';
import { logger } from '../../utils/logger';
import { requireDelete, requireEdit } from '../../middleware/authMiddleware';

const router = Router();

// Debug middleware - log all requests to /api/images
router.use((req: Request, res: Response, next: NextFunction) => {
  logger.debug('[ImageRoutes] Incoming request:', req.method, req.path);
  next();
});

// Upload routes
router.use('/', uploadRoutes);

// Tagging routes (must come before queryRoutes to avoid /:id catching /untagged-count)
router.use('/', taggingRoutes);

// Embedding search (/semantic-search, /:id/similar-content, /:id/similar-style); before queryRoutes' /:id
router.use('/', semanticImageRoutes);

// Metadata routes (composite_hash 기반 메타데이터 조회)
router.use('/metadata', metadataRoutes);

// Hash generation routes (안전장치: 해시 생성)

// Prompt similarity routes
router.use('/prompt-similarity', (req, res, next) => req.method === 'POST'
  ? requireEdit(req, res, next) : next(), promptSimilarityRoutes);

// Batch resize into new library items (guard inside: read)
router.use('/batch-resize', batchResizeRoutes);

// Video frame, trim and join (guard inside: read; edit to save into the file box)
router.use('/media-edit', mediaEditRoutes);

// Query and download routes
router.use('/', queryRoutes);

// Complex search routes (PoE-style AND/OR/NOT filtering)
router.use('/search/complex', complexSearchRoutes);

// Similarity search routes (must come before managementRoutes to avoid /:compositeHash catching /files/bulk)
router.use('/similarity', (req, res, next) => req.method === 'POST'
  ? requireEdit(req, res, next) : next());
router.use('/', similarityRoutes);

// Management routes (delete, update, etc.)
router.use('/', (req, res, next) => {
  if (req.method === 'DELETE') requireDelete(req, res, next);
  else if (req.method === 'PATCH' || req.path.endsWith('/rewrite-metadata/download')) requireEdit(req, res, next);
  else next();
}, managementRoutes);

export { router as imageRoutes };

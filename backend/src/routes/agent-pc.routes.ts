import fsp from 'fs/promises';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { asyncHandler } from '../middleware/asyncHandler';
import { requireAdmin } from '../middleware/authMiddleware';
import { createUploadStorage } from '../middleware/upload';
import {
  AgentPcError,
  agentPcInstanceView,
  agentPcInstanceViews,
  applyAgentPcSetup,
  deleteAgentPcInstance,
  getAgentPcInstance,
  probeAgentPcInstance,
  saveAgentPcInstance,
  type AgentPcInstanceInput,
  type AgentPcSetupInput,
} from '../services/agentPcService';
import {
  AGENT_PC_MAX_TRANSFER_BYTES,
  createAgentPcFolder,
  deleteAgentPcFile,
  listAgentPcFiles,
  moveAgentPcFile,
  pullAgentPcFileToConai,
  pushConaiFileToAgentPc,
  renderAgentPcThumbnail,
  streamAgentPcFileDownload,
  uploadLocalFileToAgentPc,
} from '../services/agentPcFiles';
import { proxyAgentPcDisplayHttp } from '../services/agentPcProxy';
import { ChatProfileError } from '../services/codex-chat/chatProfileError';
import { ExternalMcpError } from '../services/externalMcp/externalMcpServers';
import { FileStoreError } from '../services/fileStoreService';
import { getRequesterAccountId } from './requester-session-helpers';

/**
 * Isolated Agent PC management, file transfer bridge & embedded display proxy (/api/agent-pc), administrators only.
 */
const router = express.Router();
router.use(requireAdmin);

const agentPcFileUpload = multer({
  storage: createUploadStorage(AGENT_PC_MAX_TRANSFER_BYTES),
  limits: { fileSize: AGENT_PC_MAX_TRANSFER_BYTES, files: 1, fields: 2, parts: 4 },
}).single('file');

function adminRequesterOf(req: Request) {
  return {
    accountId: getRequesterAccountId(req),
    accountType: (req.session?.accountType ?? null) as 'admin' | 'guest' | null,
  };
}

router.get('/instances', (_req: Request, res: Response) => {
  res.json({ success: true, data: agentPcInstanceViews() });
});

router.get('/instances/:id', (req: Request, res: Response) => {
  const view = agentPcInstanceView(String(req.params.id));
  if (!view) {
    res.status(404).json({ success: false, error: '에이전트 PC를 찾을 수 없어.' });
    return;
  }
  res.json({ success: true, data: view });
});

router.put('/instances/:id', (req: Request, res: Response) => {
  const id = String(req.params.id);
  const body = (req.body ?? {}) as AgentPcInstanceInput;
  const view = saveAgentPcInstance({ ...body, id: body.id ?? id }, id);
  res.json({ success: true, data: view });
});

router.post('/instances', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as AgentPcInstanceInput;
  const view = saveAgentPcInstance(body);
  res.status(201).json({ success: true, data: view });
});

router.delete('/instances/:id', (req: Request, res: Response) => {
  deleteAgentPcInstance(String(req.params.id));
  res.json({ success: true });
});

router.post('/instances/:id/check', asyncHandler(async (req: Request, res: Response) => {
  const result = await probeAgentPcInstance(String(req.params.id));
  res.json({ success: true, data: result });
}));

router.post('/instances/:id/setup', asyncHandler(async (req: Request, res: Response) => {
  const result = await applyAgentPcSetup(
    String(req.params.id),
    (req.body ?? {}) as AgentPcSetupInput,
  );
  res.json({ success: true, data: result });
}));

router.get('/instances/:id/files', asyncHandler(async (req: Request, res: Response) => {
  const data = await listAgentPcFiles(String(req.params.id), {
    path: typeof req.query.path === 'string' ? req.query.path : undefined,
    depth: typeof req.query.depth === 'string' ? Number(req.query.depth) : undefined,
    limit: typeof req.query.limit === 'string' ? Number(req.query.limit) : undefined,
  });
  res.json({ success: true, data });
}));

router.get('/instances/:id/files/download', (req: Request, res: Response) => {
  const remotePath = typeof req.query.path === 'string' ? req.query.path : '';
  streamAgentPcFileDownload(String(req.params.id), remotePath, res, req.headers.range);
});

/** `v` is the file's size and time: with it the answer never goes stale, so the browser keeps it. */
router.get('/instances/:id/files/thumbnail', asyncHandler(async (req: Request, res: Response) => {
  const gone = new AbortController();
  res.on('close', () => gone.abort());
  const remotePath = typeof req.query.path === 'string' ? req.query.path : '';
  const image = await renderAgentPcThumbnail(String(req.params.id), remotePath, gone.signal);
  res.setHeader('Cache-Control', req.query.v ? 'private, max-age=604800, immutable' : 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type('image/webp').send(image);
}));

router.post('/instances/:id/files/mkdir', asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { path?: string };
  res.json({ success: true, data: await createAgentPcFolder(String(req.params.id), String(body.path ?? '')) });
}));

router.post('/instances/:id/files/move', asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { from?: string; to?: string; overwrite?: boolean };
  const data = await moveAgentPcFile(String(req.params.id), String(body.from ?? ''), String(body.to ?? ''), body.overwrite === true);
  res.json({ success: true, data });
}));

router.post('/instances/:id/files/upload', (req: Request, res: Response, next: NextFunction) => {
  agentPcFileUpload(req, res, (err) => {
    if (err) {
      res.status(400).json({ success: false, error: err instanceof Error ? err.message : '파일 업로드 실패' });
      return;
    }
    next();
  });
}, asyncHandler(async (req: Request, res: Response) => {
  const file = req.file;
  if (!file) {
    res.status(400).json({ success: false, error: '올릴 파일이 없어.' });
    return;
  }
  try {
    const decodedName = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const targetDir = typeof req.body?.dir === 'string' ? req.body.dir.trim().replace(/^\/+|\/+$/g, '') : '';
    const customPath = typeof req.body?.path === 'string' ? req.body.path : '';
    const remotePath = customPath || (targetDir ? `${targetDir}/${decodedName}` : `inbox/${decodedName}`);
    const data = await uploadLocalFileToAgentPc(String(req.params.id), remotePath, file.path, decodedName);
    res.json({ success: true, data });
  } finally {
    await fsp.rm(file.path, { force: true }).catch(() => {});
  }
}));

router.post('/instances/:id/files/pull', asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    remotePath?: string;
    folderId?: string | null;
    fileName?: string;
    overwrite?: boolean;
    importToLibrary?: boolean;
    groupPath?: string;
  };
  const data = await pullAgentPcFileToConai({
    instanceId: String(req.params.id),
    remotePath: String(body.remotePath ?? ''),
    requester: adminRequesterOf(req),
    folderId: body.folderId,
    fileName: body.fileName,
    overwrite: body.overwrite,
    importToLibrary: body.importToLibrary,
    groupPath: body.groupPath,
  });
  res.json({ success: true, data });
}));

router.post('/instances/:id/files/push', asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as {
    fileId?: string;
    compositeHash?: string;
    remotePath?: string;
    remoteDir?: string;
  };
  const data = await pushConaiFileToAgentPc({
    instanceId: String(req.params.id),
    remotePath: body.remotePath,
    remoteDir: typeof body.remoteDir === 'string' ? body.remoteDir : undefined,
    requester: adminRequesterOf(req),
    fileId: body.fileId,
    compositeHash: body.compositeHash,
  });
  res.json({ success: true, data });
}));

router.delete('/instances/:id/files', asyncHandler(async (req: Request, res: Response) => {
  const remotePath = typeof req.query.path === 'string' ? req.query.path : '';
  const data = await deleteAgentPcFile(String(req.params.id), remotePath, req.query.recursive === '1');
  res.json({ success: true, data });
}));

router.use('/instances/:id/display', (req: Request, res: Response) => {
  const instance = getAgentPcInstance(String(req.params.id));
  if (!instance) {
    res.status(404).json({ success: false, error: '에이전트 PC를 찾을 수 없어.' });
    return;
  }
  proxyAgentPcDisplayHttp(req, res, instance);
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof AgentPcError || error instanceof ExternalMcpError || error instanceof FileStoreError) {
    res.status(error.status).json({ success: false, error: error.message });
    return;
  }
  if (error instanceof ChatProfileError) {
    res.status(400).json({ success: false, error: error.message });
    return;
  }
  next(error);
});

export default router;

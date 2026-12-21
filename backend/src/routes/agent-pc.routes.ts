import express, { type NextFunction, type Request, type Response } from 'express';
import { asyncHandler } from '../middleware/asyncHandler';
import { requireAdmin } from '../middleware/authMiddleware';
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
import { proxyAgentPcDisplayHttp } from '../services/agentPcProxy';
import { ChatProfileError } from '../services/codex-chat/chatProfileError';
import { ExternalMcpError } from '../services/externalMcp/externalMcpServers';

/**
 * Isolated Agent PC management & embedded display proxy (/api/agent-pc), administrators only.
 */
const router = express.Router();
router.use(requireAdmin);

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

router.use('/instances/:id/display', (req: Request, res: Response) => {
  const instance = getAgentPcInstance(String(req.params.id));
  if (!instance) {
    res.status(404).json({ success: false, error: '에이전트 PC를 찾을 수 없어.' });
    return;
  }
  proxyAgentPcDisplayHttp(req, res, instance);
});

router.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (error instanceof AgentPcError || error instanceof ExternalMcpError) {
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

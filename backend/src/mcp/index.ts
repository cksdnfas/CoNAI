import { Router, Request, Response } from 'express';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpServer } from './server';
import type { McpRequestContext } from './context';
import { validateMcpRequestBody } from './requestSecurity';
import type { McpResponseLocals } from './httpAccess';
import { appendMcpAuditRecord } from '../services/mcpAuditService';
import { McpArtifactService } from '../services/mcpArtifactService';
import { unwrapCatalogCall } from './toolCatalog';

const router = Router();

router.use('/mcp', (req: Request, res: Response, next) => {
  const startedAt = Date.now();
  const auth = (res.locals as McpResponseLocals).mcpAuth;
  const rpcMethod = typeof req.body?.method === 'string' ? req.body.method : null;
  const toolName = rpcMethod === 'tools/call' && typeof req.body?.params?.name === 'string'
    ? unwrapCatalogCall(req.body.params.name, req.body.params.arguments).tool
    : null;
  res.on('finish', () => appendMcpAuditRecord({
    timestamp: new Date().toISOString(),
    keyId: auth?.keyId ?? null,
    keyName: auth?.keyName ?? null,
    ip: req.ip || null,
    rpcMethod,
    toolName,
    statusCode: res.statusCode,
    durationMs: Date.now() - startedAt,
  }));
  next();
});

router.use('/mcp', validateMcpRequestBody);

/**
 * POST /mcp
 * MCP Streamable HTTP 엔드포인트 (Stateless)
 * 2026-07-28 클라이언트(요청별 `_meta` 협상)와 2025년 클라이언트(initialize 핸드셰이크)를 같은 팩토리로 받는다.
 * 각 요청마다 새로운 McpServer 인스턴스를 생성한다.
 */
router.post('/mcp', async (req: Request, res: Response) => {
  // Long-wait tools (graph run, job wait, sprite job) outlive the server's default socket timeout.
  res.socket?.setTimeout(0);
  const auth = (res.locals as McpResponseLocals).mcpAuth;
  try {
    const baseUrl = `${req.protocol}://${req.get('host')}`;
    const context: McpRequestContext = {
      scopes: auth?.scopes ?? [],
      keyId: auth?.keyId,
      keyName: auth?.keyName,
      keyGroup: auth?.keyGroup,
      baseUrl,
      requester: auth?.requester,
      source: auth?.source ?? 'http',
      toolAllowlist: auth?.toolAllowlist ?? null,
      generationPresetIds: auth?.generationPresetIds ?? [],
      generationPresetSnapshot: auth?.generationPresetSnapshot,
      chatContext: auth?.chatContext,
      research: auth?.research,
      workspaces: auth?.workspaces,
    };
    const handler = createMcpHandler(() => createMcpServer(context), {
      onerror: (error) => console.error('[MCP] Request error:', error.message),
    });

    res.on('close', () => { void handler.close(); });

    await toNodeHandler(handler)(req, res, req.body);
  } catch (error) {
    console.error('[MCP] Error handling request:', error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: 'Internal server error' },
        id: null,
      });
    }
  }
});

router.get('/mcp/artifacts/:artifactId', async (req: Request, res: Response) => {
  const artifactId = Array.isArray(req.params.artifactId) ? req.params.artifactId[0] : req.params.artifactId;
  if (!McpArtifactService.verifyDownloadToken(artifactId, req.query.expires, req.query.token)) {
    res.status(401).json({ error: 'Invalid or expired artifact URL' });
    return;
  }

  const artifact = McpArtifactService.resolve(artifactId);
  if (!artifact) {
    res.status(404).json({ error: 'Artifact not found' });
    return;
  }

  res.setHeader('Content-Type', artifact.mimeType);
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(artifact.fileName)}`);
  if (artifact.mimeType.toLowerCase().includes('svg')) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
  }
  // The signed, resolved artifact may live under a hidden runtime directory.
  res.sendFile(artifact.absolutePath, { dotfiles: 'allow' });
});

/**
 * GET /mcp — Stateless 모드에서는 SSE 스트림 미지원
 */
router.get('/mcp', (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed. Use POST for stateless MCP requests.' },
    id: null,
  });
});

/**
 * DELETE /mcp — Stateless 모드에서는 세션 삭제 미지원
 */
router.delete('/mcp', (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: '2.0',
    error: { code: -32000, message: 'Method not allowed. Stateless mode does not support session deletion.' },
    id: null,
  });
});

export { router as mcpRoutes };

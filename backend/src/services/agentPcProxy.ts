import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import type { Request, RequestHandler, Response } from 'express';
import { hasAdminAccess } from '../middleware/authMiddleware';
import { resolveAllowedCorsOrigins } from '../startup/configureAppMiddleware';
import {
  agentPcBasicAuthHeader,
  getAgentPcInstance,
  type AgentPcInstanceConfig,
} from './agentPcService';

const DISPLAY_UPGRADE_PATTERN = /^\/api\/agent-pc\/instances\/([a-z][a-z0-9]{0,15})\/display(\/.*)?$/;
const UPSTREAM_REQUEST_TIMEOUT_MS = 30_000;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'host',
  'origin',
  'authorization',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'www-authenticate',
  'set-cookie',
  'x-frame-options',
  'content-security-policy',
]);

// KasmVNC's client uses an inline bootstrap script, WebAssembly/Worker decoders, and same-origin WebSocket.
const DISPLAY_IFRAME_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "worker-src 'self' blob:",
  "frame-ancestors 'self'",
].join('; ');

const activeTunnels = new Set<net.Socket>();

function trackSocket(socket: net.Socket): void {
  activeTunnels.add(socket);
  socket.once('close', () => {
    activeTunnels.delete(socket);
  });
}

export function closeAgentPcDisplayTunnels(): number {
  let count = 0;
  for (const socket of [...activeTunnels]) {
    try {
      socket.destroy();
      count += 1;
    } catch {
      // ignore already closed socket
    }
  }
  activeTunnels.clear();
  return count;
}

/** Reject path traversal tricks before appending a sub-path onto the configured display URL. */
function buildUpstreamUrl(displayBaseUrl: string, rawSubpath: string): URL | null {
  const [pathnamePart, searchPart = ''] = rawSubpath.split('?');
  const normalizedPath = pathnamePart.startsWith('/') ? pathnamePart : `/${pathnamePart}`;
  if (normalizedPath.includes('\\') || normalizedPath.includes('\0')) return null;
  for (const segment of normalizedPath.split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === '..' || decoded.includes('\\') || decoded.includes('\0')) return null;
  }

  const base = new URL(displayBaseUrl);
  const basePath = base.pathname.replace(/\/+$/, '');
  base.pathname = `${basePath}${normalizedPath}`;
  base.search = searchPart ? `?${searchPart}` : '';
  return base;
}

function writeRawUpgradeError(socket: net.Socket, statusCode: number, statusText: string): void {
  if (!socket.destroyed && socket.writable) {
    socket.end(
      `HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(statusText)}\r\n\r\n${statusText}`,
    );
  }
  socket.destroy();
}

/** Verify same-origin browser Origin header on WebSocket upgrade to block Cross-Site WebSocket Hijacking. */
export function isAllowedUpgradeOrigin(req: IncomingMessage): boolean {
  const originHeader = req.headers.origin;
  if (typeof originHeader !== 'string' || originHeader.trim().length === 0) return false;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  const hostHeader =
    (typeof req.headers['x-forwarded-host'] === 'string' && req.headers['x-forwarded-host'].split(',')[0]?.trim()) ||
    (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  if (hostHeader && parsedOrigin.host.toLowerCase() === hostHeader.toLowerCase()) {
    return true;
  }

  const allowedOrigins = resolveAllowedCorsOrigins(process.env);
  return allowedOrigins.has(parsedOrigin.origin);
}

/** Stream HTTP requests for an Agent PC KasmVNC display through CoNAI's authenticated admin boundary. */
export function proxyAgentPcDisplayHttp(
  req: Request,
  res: Response,
  instance: AgentPcInstanceConfig,
): void {
  // Ensure trailing slash on /display so KasmVNC's relative ./assets/ and websockify paths resolve inside /display/.
  const baseMount = req.baseUrl.replace(/\/+$/, '');
  const rawOriginalPath = req.originalUrl.split('?')[0];
  if (rawOriginalPath === baseMount) {
    const queryIdx = req.originalUrl.indexOf('?');
    const query = queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '';
    res.redirect(302, `${baseMount}/${query}`);
    return;
  }

  const upstreamUrl = buildUpstreamUrl(instance.displayUrl, req.url || '/');
  if (!upstreamUrl) {
    res.status(400).json({ success: false, error: '유효하지 않은 화면 경로야.' });
    return;
  }

  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    // Let KasmVNC send uncompressed bytes if needed to avoid proxy encoding mismatch.
    if (lower === 'accept-encoding') continue;
    headers[key] = value;
  }
  headers.host = upstreamUrl.host;
  const authHeader = agentPcBasicAuthHeader(instance);
  if (authHeader) {
    headers.authorization = authHeader;
  }

  const transport = upstreamUrl.protocol === 'https:' ? https : http;
  const upstreamReq = transport.request(
    upstreamUrl,
    {
      method: req.method,
      headers,
      timeout: UPSTREAM_REQUEST_TIMEOUT_MS,
    },
    (upstreamRes) => {
      const status = upstreamRes.statusCode ?? 502;
      if (status === 401) {
        upstreamRes.resume();
        if (!res.headersSent) {
          res.status(502).json({
            success: false,
            error: '에이전트 PC 화면 인증에 실패했어. 화면 아이디와 비밀번호를 확인해줘.',
          });
        }
        return;
      }

      const responseHeaders: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue;
        if (STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
        responseHeaders[key] = value;
      }
      responseHeaders['content-security-policy'] = DISPLAY_IFRAME_CSP;
      responseHeaders['x-content-type-options'] = 'nosniff';
      if ((req.url || '/').startsWith('/assets/')) {
        responseHeaders['cache-control'] = 'private, max-age=3600';
      } else {
        responseHeaders['cache-control'] = 'private, no-store';
      }

      res.writeHead(status, responseHeaders);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('에이전트 PC 화면 응답이 시간 초과됐어.'));
  });

  upstreamReq.on('error', (error) => {
    if (!res.headersSent) {
      res.status(502).json({
        success: false,
        error: `에이전트 PC 화면에 연결하지 못했어: ${error.message}`,
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!upstreamReq.destroyed) upstreamReq.destroy();
  });

  if (req.method === 'GET' || req.method === 'HEAD') {
    upstreamReq.end();
  } else {
    req.pipe(upstreamReq);
  }
}

/**
 * Attach raw WebSocket upgrade tunneling for `/api/agent-pc/instances/:id/display/*` on the HTTP(S) server.
 * Reuses CoNAI's express-session middleware + live `hasAdminAccess` check and enforces same-origin Origin.
 */
export function attachAgentPcDisplayUpgradeProxy(
  server: http.Server | https.Server,
  sessionMiddleware: RequestHandler,
): void {
  server.on('upgrade', (req: IncomingMessage, clientSocket: net.Socket, head: Buffer) => {
    const rawUrl = req.url || '';
    const [pathname, search = ''] = rawUrl.split('?');
    const match = DISPLAY_UPGRADE_PATTERN.exec(pathname);
    if (!match) return;

    if (!isAllowedUpgradeOrigin(req)) {
      writeRawUpgradeError(clientSocket, 403, 'Forbidden Origin');
      return;
    }

    const instanceId = match[1];
    const subpath = `${match[2] || '/'}${search ? `?${search}` : ''}`;

    const expressReq = req as unknown as Request;
    if (!expressReq.originalUrl) {
      expressReq.originalUrl = req.url || '/';
    }
    const dummyRes = new http.ServerResponse(req) as unknown as Response;

    sessionMiddleware(expressReq, dummyRes, (sessionError?: unknown) => {
      if (sessionError) {
        writeRawUpgradeError(clientSocket, 500, 'Session Error');
        return;
      }

      if (!hasAdminAccess(expressReq)) {
        const status = expressReq.session?.authenticated === true ? 403 : 401;
        writeRawUpgradeError(clientSocket, status, status === 403 ? 'Forbidden' : 'Unauthorized');
        return;
      }

      const instance = getAgentPcInstance(instanceId);
      if (!instance) {
        writeRawUpgradeError(clientSocket, 404, 'Not Found');
        return;
      }

      const upstreamUrl = buildUpstreamUrl(instance.displayUrl, subpath);
      if (!upstreamUrl) {
        writeRawUpgradeError(clientSocket, 400, 'Bad Request');
        return;
      }

      const headers: Record<string, string | string[]> = {
        host: upstreamUrl.host,
        // KasmVNC's WebSocket server validates the Origin / Sec-WebSocket-Origin header on /websockify.
        origin: upstreamUrl.origin,
        connection: 'Upgrade',
        upgrade: String(req.headers.upgrade || 'websocket'),
      };
      for (const name of [
        'sec-websocket-key',
        'sec-websocket-version',
        'sec-websocket-protocol',
        'sec-websocket-extensions',
      ]) {
        const val = req.headers[name];
        if (val !== undefined) headers[name] = val;
      }
      const authHeader = agentPcBasicAuthHeader(instance);
      if (authHeader) {
        headers.authorization = authHeader;
      }

      const transport = upstreamUrl.protocol === 'https:' ? https : http;
      const upstreamReq = transport.request(upstreamUrl, {
        method: 'GET',
        headers,
        timeout: UPSTREAM_REQUEST_TIMEOUT_MS,
      });

      upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
        trackSocket(clientSocket);
        trackSocket(upstreamSocket);

        clientSocket.setNoDelay(true);
        upstreamSocket.setNoDelay(true);
        clientSocket.setTimeout(0);
        upstreamSocket.setTimeout(0);

        const responseLines = [
          `HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage || 'Switching Protocols'}`,
        ];
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue;
          if (key.toLowerCase() === 'set-cookie' || key.toLowerCase() === 'www-authenticate') continue;
          if (Array.isArray(value)) {
            for (const item of value) responseLines.push(`${key}: ${item}`);
          } else {
            responseLines.push(`${key}: ${value}`);
          }
        }
        responseLines.push('', '');
        clientSocket.write(responseLines.join('\r\n'));

        if (upstreamHead.length > 0) clientSocket.write(upstreamHead);
        if (head.length > 0) upstreamSocket.write(head);

        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);

        const tearDown = () => {
          if (!upstreamSocket.destroyed) upstreamSocket.destroy();
          if (!clientSocket.destroyed) clientSocket.destroy();
        };
        upstreamSocket.on('error', tearDown);
        clientSocket.on('error', tearDown);
        upstreamSocket.on('close', tearDown);
        clientSocket.on('close', tearDown);
      });

      upstreamReq.on('response', (upstreamRes) => {
        upstreamRes.resume();
        const code = upstreamRes.statusCode === 401 ? 502 : (upstreamRes.statusCode ?? 502);
        writeRawUpgradeError(clientSocket, code, 'Upstream Rejected Upgrade');
      });

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy();
        writeRawUpgradeError(clientSocket, 504, 'Gateway Timeout');
      });

      upstreamReq.on('error', () => {
        writeRawUpgradeError(clientSocket, 502, 'Bad Gateway');
      });

      clientSocket.on('error', () => {
        if (!upstreamReq.destroyed) upstreamReq.destroy();
      });

      upstreamReq.end();
    });
  });
}

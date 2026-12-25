import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { FetchLike } from '@modelcontextprotocol/client';
import type { Request } from 'express';
import { runtimePaths } from '../config/runtimePaths';
import { MCP_HTTP_SCOPES, type McpHttpAuthentication } from '../services/mcpHttpSettingsService';
import { isDirectLoopbackRequest, isLoopbackAddress } from '../utils/bootstrapAccess';
import { writeJsonFileAtomic } from '../utils/jsonFile';

const endpointPath = path.join(runtimePaths.basePath, 'config', 'mcp-local-endpoint.json');
let activeToken: string | null = null;

export function registerLocalStdioEndpoint(protocol: 'http' | 'https', port: number): void {
  const token = `conai_stdio_${crypto.randomBytes(32).toString('base64url')}`;
  const url = `${protocol}://127.0.0.1:${port}/mcp`;
  try {
    fs.mkdirSync(path.dirname(endpointPath), { recursive: true, mode: 0o700 });
    writeJsonFileAtomic(endpointPath, { pid: process.pid, url, token }, { mode: 0o600 });
    activeToken = token;
  } catch (error) {
    console.warn('[MCP] Failed to register local stdio endpoint:', error);
  }
}

function readEndpoint(): { pid: number; url: string; token: string } | null {
  try {
    const record = JSON.parse(fs.readFileSync(endpointPath, 'utf8'));
    if (Number.isSafeInteger(record?.pid) && record.pid > 0
      && typeof record.url === 'string' && /^https?:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/mcp$/.test(record.url)
      && typeof record.token === 'string' && /^conai_stdio_[\w-]{43}$/.test(record.token)) return record;
  } catch {
    // Missing or stale records are normal when the backend is offline.
  }
  return null;
}

export function clearLocalStdioEndpoint(): void {
  activeToken = null;
  if (readEndpoint()?.pid !== process.pid) return;
  try {
    fs.rmSync(endpointPath, { force: true });
  } catch (error) {
    console.warn('[MCP] Failed to remove local stdio endpoint:', error);
  }
}

export function authenticateLocalStdioRequest(req: Request, candidate: string | null): McpHttpAuthentication | null {
  if (!activeToken || !candidate || !isLoopbackAddress(req.socket?.remoteAddress) || !isDirectLoopbackRequest(req)) return null;
  const provided = Buffer.from(candidate);
  if (provided.length !== activeToken.length || !crypto.timingSafeEqual(provided, Buffer.from(activeToken))) return null;

  return {
    keyId: 'local-stdio',
    keyName: 'Local stdio MCP',
    scopes: [...MCP_HTTP_SCOPES],
    source: 'stdio',
  };
}

export async function tryForwardStdioToRunningServer(): Promise<boolean> {
  const endpoint = readEndpoint();
  if (!endpoint) return false;

  // Pin every request to the validated loopback URL. Never follow redirects or use an environment proxy.
  const secure = endpoint.url.startsWith('https:');
  const request = secure ? https.request : http.request;
  const agent = secure ? new https.Agent({ rejectUnauthorized: false }) : new http.Agent();
  const fetchLocal: FetchLike = (_url, init = {}) => new Promise((resolve, reject) => {
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${endpoint.token}`);
    const req = request(endpoint.url, {
      agent, method: init.method, headers: Object.fromEntries(headers), signal: init.signal ?? undefined,
    }, (response) => {
      const status = response.statusCode!;
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) response.resume();
      const body = empty ? null : Readable.toWeb(response) as ReadableStream<Uint8Array>;
      resolve(new Response(body, {
        status, headers: { 'content-type': response.headers['content-type'] ?? '' },
      }));
    });
    req.on('error', reject);
    req.end(init.body);
  });

  try {
    process.kill(endpoint.pid, 0);
    // Authenticated GET /mcp returns 405 on CoNAI's stateless endpoint.
    const probe = await fetchLocal(endpoint.url, { method: 'GET', signal: AbortSignal.timeout(2000) });
    await probe.body?.cancel();
    if (probe.status !== 405 && probe.status !== 429 && !probe.ok) return false;
  } catch {
    return false;
  }

  // The SDK handles both JSON and SSE responses, empty notifications and per-request MCP headers.
  const { StreamableHTTPClientTransport, SdkHttpError, isJSONRPCRequest, isJSONRPCResponse, isJSONRPCErrorResponse } =
    await import('@modelcontextprotocol/client');
  const { StdioServerTransport } = await import('@modelcontextprotocol/server/stdio');
  const remote = new StreamableHTTPClientTransport(new URL(endpoint.url), { fetch: fetchLocal });
  const stdio = new StdioServerTransport();
  const pendingIds = new Map<string | number, true>();
  // The SDK's shared onerror lacks a request ID, even for a single failed POST stream.
  const requestId = new AsyncLocalStorage<string | number>();
  const closed = new Promise<void>((resolve) => {
    stdio.onclose = () => {
      pendingIds.clear();
      resolve();
    };
  });
  stdio.onerror = (error) => console.error('[MCP] stdio error:', error.message);
  const failPending = (id: string | number, error?: unknown) => {
    if (!pendingIds.delete(id)) return;
    let detail = { code: -32603, message: 'Local MCP server stream closed before response completed' };
    if (error instanceof SdkHttpError && typeof error.data.text === 'string') {
      try {
        const reply = JSON.parse(error.data.text);
        if (isJSONRPCErrorResponse(reply)) detail = reply.error;
      } catch {
        // Non-JSON transport failures have no RPC error to forward.
      }
    }
    void stdio.send({ jsonrpc: '2.0', id, error: detail }).catch(stdio.onerror);
  };
  remote.onmessage = (message) => {
    if (isJSONRPCResponse(message) && message.id != null && !pendingIds.delete(message.id)) return;
    void stdio.send(message).catch(stdio.onerror);
  };
  remote.onerror = (error) => {
    const id = requestId.getStore();
    if (id !== undefined) failPending(id, error);
  };
  remote.onclose = () => {
    for (const id of pendingIds.keys()) failPending(id);
  };
  stdio.onmessage = (message) => {
    if (!isJSONRPCRequest(message)) {
      void remote.send(message).catch(stdio.onerror);
      return;
    }
    const { id } = message;
    pendingIds.set(id, true);
    requestId.run(id, () => {
      // send() can resolve on SSE headers. Only a response or a terminal failure settles the request.
      void remote.send(message, { onRequestStreamEnd: () => failPending(id) }).catch((error) => failPending(id, error));
    });
  };
  try {
    await remote.start();
    await stdio.start();
    await closed;
  } finally {
    await remote.close();
    agent.destroy();
  }
  return true;
}

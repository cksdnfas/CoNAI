import crypto from 'crypto';
import compression from 'compression';
import cors from 'cors';
import type { Express, Request, RequestHandler, Response as ExpressResponse } from 'express';
import helmet from 'helmet';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createTieredBodyParsers, resolveRequestBodyLimitsMb } from '../middleware/requestBodyLimits';
import { logger } from '../utils/logger';
import { requireMcpHttpAccess, type McpResponseLocals } from '../mcp/httpAccess';
import { pluginAssetRoutes, pluginMediaRoutes } from '../routes/plugin-assets.routes';

type CorsMiddlewareOptions = Parameters<typeof cors<Request>>[0];

export interface AppMiddlewareConfiguration {
  isSecureContext: boolean;
  apiLimiter: RequestHandler;
  mcpLimiter: RequestHandler;
  uploadLimiter: RequestHandler;
  readOnlyLimiter: RequestHandler;
}

export interface AppMiddlewareDependencies {
  createBodyParsers(): ReturnType<typeof createTieredBodyParsers>;
  createCompression(options: Parameters<typeof compression>[0]): RequestHandler;
  createCors(options: CorsMiddlewareOptions): RequestHandler;
  createHelmet(options: Parameters<typeof helmet>[0]): RequestHandler;
  createRateLimiter(options: Parameters<typeof rateLimit>[0]): RequestHandler;
  defaultCompressionFilter: typeof compression.filter;
  log(message: string): void;
  randomNonce(): string;
  resolveBodyLimitsMb(): ReturnType<typeof resolveRequestBodyLimitsMb>;
}

/** Resolve the explicit browser origins allowed to send credentialed cross-origin requests. */
export function resolveAllowedCorsOrigins(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const configuredOrigins = [env.CORS_ORIGIN, env.FRONTEND_URL, env.PUBLIC_BASE_URL, env.BACKEND_ORIGIN]
    .flatMap((value) => value?.split(',') ?? [])
    .map((value) => value.trim())
    .filter(Boolean)
    .map((value) => {
      try {
        return new URL(value).origin;
      } catch {
        return value.replace(/\/$/, '');
      }
    });

  return new Set(configuredOrigins);
}

/** Accept browser Origin headers that match the address serving this request. */
function isSameRequestOrigin(req: Request, origin: string): boolean {
  const host = req.get('host');
  if (!host) {
    return false;
  }

  try {
    return new URL(origin).origin === new URL(`${req.protocol}://${host}`).origin;
  } catch {
    return false;
  }
}

const productionMiddlewareDependencies: AppMiddlewareDependencies = {
  createBodyParsers: () => createTieredBodyParsers(),
  createCompression: (options) => compression(options),
  createCors: (options) => cors(options),
  createHelmet: (options) => helmet(options),
  createRateLimiter: (options) => rateLimit(options),
  defaultCompressionFilter: compression.filter,
  log: (message) => console.log(message),
  randomNonce: () => crypto.randomBytes(16).toString('base64'),
  resolveBodyLimitsMb: () => resolveRequestBodyLimitsMb(),
};

/** Resolve the Express trust-proxy setting for direct and proxied deployments. */
export function resolveTrustProxySetting(env: NodeJS.ProcessEnv = process.env) {
  const configuredValue = env.TRUST_PROXY?.trim();

  if (!configuredValue) {
    const hasExternalOriginHint = Boolean(env.PUBLIC_BASE_URL || env.BACKEND_HOST || env.PUBLIC_HOST);
    const usesHttpsOrigin = (env.BACKEND_PROTOCOL || '').toLowerCase() === 'https';
    return hasExternalOriginHint || usesHttpsOrigin ? 1 : false;
  }

  if (configuredValue === 'true') {
    return true;
  }

  if (configuredValue === 'false') {
    return false;
  }

  const numericValue = Number(configuredValue);
  if (Number.isInteger(numericValue) && numericValue >= 0) {
    return numericValue;
  }

  return configuredValue;
}

/** Install request middleware in the order required by the runtime and return route-scoped limiters. */
export function configureAppMiddleware(
  app: Express,
  env: NodeJS.ProcessEnv = process.env,
  dependencies: AppMiddlewareDependencies = productionMiddlewareDependencies,
): AppMiddlewareConfiguration {
  const trustProxySetting = resolveTrustProxySetting(env);
  app.set('trust proxy', trustProxySetting);
  dependencies.log(`[Config] Express trust proxy: ${String(trustProxySetting)}`);

  const skipAdminRateLimit = (req: Request): boolean => req.session?.accountType === 'admin';

  // SSE 스트림은 연결 1건이 요청 1건으로 카운트된다. 재접속 백오프가 겹치면 일반 API 예산을
  // 갉아먹으므로 스트림 경로만 레이트 리밋에서 제외한다.
  const isRuntimeEventStreamRequest = (req: Request): boolean => req.originalUrl.startsWith('/api/events/');
  const skipApiRateLimit = (req: Request): boolean => skipAdminRateLimit(req) || isRuntimeEventStreamRequest(req);

  const apiLimiter = dependencies.createRateLimiter({
    windowMs: 1 * 60 * 1000,
    max: 5000,
    message: 'Too many requests from this IP',
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipApiRateLimit,
  });

  const uploadLimiter = dependencies.createRateLimiter({
    windowMs: 1 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipAdminRateLimit,
    handler: (req, res) => {
      logger.warn(`[UploadAudit] ${JSON.stringify({
        event: 'upload.denied',
        scope: 'rate-limit',
        method: req.method,
        path: req.originalUrl.split('?')[0],
        statusCode: 429,
        accountId: req.session?.accountId ?? null,
        accountType: req.session?.accountType ?? (req.session?.authenticated ? 'bootstrap' : 'anonymous'),
        ip: req.ip,
        fileCount: 0,
        totalBytes: 0,
        reason: 'rate_limit',
      })}`);
      res.status(429).json({ error: 'Too many upload requests, please slow down' });
    },
  });

  const readOnlyLimiter = dependencies.createRateLimiter({
    windowMs: 1 * 60 * 1000,
    max: 10000,
    message: 'Too many read requests from this IP',
    standardHeaders: true,
    legacyHeaders: false,
    skip: skipAdminRateLimit,
  });

  const mcpLimiter = dependencies.createRateLimiter({
    windowMs: 1 * 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    // Bucket per API key; unauthenticated paths (signed artifacts) fall back to the IP.
    keyGenerator: (req, res) => {
      const keyId = (res.locals as McpResponseLocals).mcpAuth?.keyId;
      return keyId ? `key:${keyId}` : ipKeyGenerator(req.ip ?? '');
    },
    handler: (_req, res) => {
      res.status(429).json({
        jsonrpc: '2.0',
        error: { code: -32002, message: 'Too many MCP requests' },
        id: null,
      });
    },
  });

  const isSecureContext = (env.BACKEND_PROTOCOL || '').toLowerCase() === 'https';
  const allowedCorsOrigins = resolveAllowedCorsOrigins(env);

  app.use((_req, res, next) => {
    res.locals.cspNonce = dependencies.randomNonce();
    next();
  });

  app.use(dependencies.createHelmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
    // Helmet's default no-referrer makes older embedded Chromium (Wallpaper Engine) send `Origin: null` on our own
    // same-origin POSTs; same-origin keeps the real origin on them and still sends nothing to other sites.
    referrerPolicy: { policy: 'same-origin' },
    crossOriginEmbedderPolicy: false,
    crossOriginOpenerPolicy: isSecureContext ? { policy: 'same-origin' } : false,
    originAgentCluster: isSecureContext,
    hsts: isSecureContext ? { maxAge: 60 * 60 * 24 * 365, includeSubDomains: true } : false,
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'script-src': [
          "'self'",
          (_req, res) => `'nonce-${(res as ExpressResponse).locals.cspNonce as string}'`,
        ],
        'upgrade-insecure-requests': null,
        'frame-src': ["'self'"],
        'connect-src': ["'self'", 'http://localhost:*', 'ws:', 'wss:'],
        'img-src': ["'self'", 'data:', 'blob:', 'http:', 'https:'],
        'media-src': ["'self'", 'blob:', 'http:', 'https:'],
      },
    },
  }));

  // Credential-free, terminal routes for sandboxed extensions. Never inherit the Wallpaper Engine exception.
  app.use('/api/plugin-assets', readOnlyLimiter, pluginAssetRoutes);
  app.use('/api/plugin-media', readOnlyLimiter, pluginMediaRoutes);

  app.use(dependencies.createCors((req, callback) => {
    const origin = req.get('Origin');

    // Embedded hosts (Wallpaper Engine's older Chromium) can send `Origin: null` on our own page's requests, without
    // Sec-Fetch-Site; a null origin from another site carries no session cookie (SameSite=Lax), so it reads nothing.
    const embeddedNullOrigin = origin === 'null' && !req.get('Sec-Fetch-Site');
    if (!origin || isSameRequestOrigin(req, origin) || allowedCorsOrigins.has(origin) || req.get('Sec-Fetch-Site') === 'same-origin' || embeddedNullOrigin) {
      callback(null, {
        origin: true,
        credentials: true,
      });
      return;
    }

    callback(new Error(`Cross-origin request is not allowed (Origin: ${origin}, Sec-Fetch-Site: ${req.get('Sec-Fetch-Site') ?? 'none'})`));
  }));

  app.use(dependencies.createCompression({
    threshold: 1024,
    filter: (req, res) => {
      // Proxied KasmVNC display and binary workspace downloads stream directly from the Agent PC container.
      if (
        req.originalUrl.startsWith('/api/agent-pc/instances/') &&
        (req.originalUrl.includes('/display') || req.originalUrl.includes('/files/download'))
      ) {
        return false;
      }
      const contentType = String(res.getHeader('Content-Type') ?? '');
      // Streams (SSE, Codex chat NDJSON) must reach the client as they are written, not after a gzip block fills.
      if (contentType.includes('event-stream') || contentType.includes('x-ndjson')) {
        return false;
      }
      return dependencies.defaultCompressionFilter(req, res);
    },
  }));

  // Authenticate and throttle MCP before its large JSON parser reads request bytes.
  app.use('/mcp', requireMcpHttpAccess, mcpLimiter);

  // 요청 바디 한도는 API 마운트별로 스코프된다. 50MB 전역 한도는 익명 접근 가능한 검색 라우트까지
  // 단일 이벤트 루프에서 50MB 버퍼링+동기 파싱을 하도록 허용했다. 상세 근거는 requestBodyLimits.ts 참고.
  const tieredBodyParsers = dependencies.createBodyParsers();
  app.use(tieredBodyParsers.json);
  app.use(tieredBodyParsers.urlencoded);
  app.use((error: unknown, req: Request, res: ExpressResponse, next: (error?: unknown) => void) => {
    const bodyError = error as { type?: string; status?: number };
    if (req.path.startsWith('/mcp') && (bodyError.type === 'entity.too.large' || bodyError.status === 413)) {
      res.status(413).json({
        jsonrpc: '2.0',
        error: { code: -32003, message: 'MCP request body exceeds the 70 MiB JSON limit.' },
        id: null,
      });
      return;
    }
    next(error);
  });
  dependencies.log(
    `[Config] JSON body limits (MB): ${Object.entries(dependencies.resolveBodyLimitsMb())
      .map(([tier, limitMb]) => `${tier}=${limitMb}`)
      .join(', ')}`,
  );

  return {
    isSecureContext,
    apiLimiter,
    mcpLimiter,
    uploadLimiter,
    readOnlyLimiter,
  };
}

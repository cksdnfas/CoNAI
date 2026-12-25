import BetterSqlite3Store from 'better-sqlite3-session-store';
import type { Express, RequestHandler } from 'express';
import session, { type Store as SessionStore } from 'express-session';
import { initializeAuthDb, getAuthDb } from '../database/authDb';
import { getUserSettingsDb, initializeUserSettingsDb } from '../database/userSettingsDb';
import { migrateChatPermissionsV3 } from '../database/chatPermissionsV3Migration';
import { hasAudioDb, initializeAudioDb } from '../database/audioDb';
import { recoverInterruptedRefModRecords } from '../services/comfyui/refmodRecords';
import { FileStoreService } from '../services/fileStoreService';
import { reconcileLorebookFolders } from '../services/codex-chat/chatLorebookFiles';
import { resolveSessionSecret } from '../utils/sessionSecret';
import { throttleSessionStoreTouch } from '../utils/sessionTouchThrottle';
import { pluginNativeCallSession, setPluginNativeApp } from '../services/plugins/pluginServerNative';

export interface SessionMiddlewareOptions {
  isSecureContext: boolean;
  isDevelopment: boolean;
}

export interface SessionApiRouteAssemblyOptions<TBeforeRoutes, TRouteRegistration, TSessionResult = void> {
  app: Express;
  apiLimiter: RequestHandler;
  initializeSession(): TSessionResult | Promise<TSessionResult>;
  beforeRoutes(): TBeforeRoutes | Promise<TBeforeRoutes>;
  registerRoutes(): TRouteRegistration;
}

/** Keep the authentication-dependent bootstrap order executable without importing the server entry point. */
export async function assembleSessionApiRoutes<TBeforeRoutes, TRouteRegistration, TSessionResult = void>({
  app,
  apiLimiter,
  initializeSession,
  beforeRoutes,
  registerRoutes,
}: SessionApiRouteAssemblyOptions<TBeforeRoutes, TRouteRegistration, TSessionResult>): Promise<{
  sessionResult: TSessionResult;
  beforeRoutesResult: TBeforeRoutes;
  routeRegistration: TRouteRegistration;
}> {
  const sessionResult = await initializeSession();
  app.use('/api', apiLimiter);
  const beforeRoutesResult = await beforeRoutes();
  return {
    sessionResult,
    beforeRoutesResult,
    routeRegistration: registerRoutes(),
  };
}

/** Initialize the databases backing sessions, then install session middleware before API routes. */
export async function initializeSessionMiddleware(
  app: Express,
  options: SessionMiddlewareOptions,
): Promise<RequestHandler> {
  initializeAuthDb();
  initializeUserSettingsDb();
  migrateChatPermissionsV3(getUserSettingsDb(), getAuthDb());
  await recoverInterruptedRefModRecords();
  if (hasAudioDb()) initializeAudioDb();
  const { moved } = FileStoreService.migrateLayout();
  if (moved) console.log(`[file-store] Moved ${moved} legacy item(s) into shared storage.`);
  // Lorebook folders may have been edited while the app was down: the files win over the cached entries.
  try {
    const { created, refreshed, removed } = reconcileLorebookFolders();
    if (created || refreshed || removed) console.log(`[lorebook] Reconciled book folders: ${created} new, ${refreshed} refreshed, ${removed} gone.`);
  } catch (error) {
    console.warn('[lorebook] Folder reconcile will retry on next start:', error instanceof Error ? error.message : error);
  }

  // A server module's app.fetch carries a one-time grant that becomes a request-only session; it must run first.
  app.use(pluginNativeCallSession);
  setPluginNativeApp(app);

  const SqliteStore = BetterSqlite3Store(session);
  const sessionSecret = resolveSessionSecret().secret;

  const sessionStore = new SqliteStore({
    client: getAuthDb(),
    expired: {
      clear: true,
      intervalMs: 900000,
    },
  }) as SessionStore;

  const sessionMiddleware = session({
    store: throttleSessionStoreTouch(sessionStore),
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      maxAge: 30 * 24 * 60 * 60 * 1000,
      httpOnly: true,
      secure: options.isSecureContext && !options.isDevelopment,
      sameSite: 'lax',
    },
    name: 'conai.sid',
  });
  app.use(sessionMiddleware);
  return sessionMiddleware;
}

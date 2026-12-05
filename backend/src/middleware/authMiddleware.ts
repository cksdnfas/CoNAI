import { Request, Response, NextFunction } from 'express';
import { AuthAccount } from '../models/AuthAccount';
import {
  hasConfiguredAuth,
  clearSessionAuthAccess,
  hasFreshSessionAccessCache,
  markSessionAccessCacheFresh,
  setTrustedBootstrapSession,
} from '../services/auth/sessionAccess';
import { AuthAccessControlService, getResolvedAuthAccessEpoch, isActiveAdminAccount, isActiveAdminRecord } from '../services/authAccessControlService';
import { isDirectLoopbackRequest } from '../utils/bootstrapAccess';
import { wallpaperRuntimeSessionGrantsImageView } from '../services/wallpaperRuntimeAccess';
import { ATTACH_PERMISSION, CONTENT_PERMISSIONS, LIBRARY_PERMISSION } from '@conai/shared';
import { RUN_ACCESS_PERMISSIONS } from './featureAccess';

/** Keep trusted bootstrap mode on the local console only. */
function allowLocalBootstrapOrReject(req: Request, res: Response, next: NextFunction): void {
  if (!isDirectLoopbackRequest(req)) {
    res.status(401).json({ error: 'Authentication setup required from a trusted local connection' });
    return;
  }

  setTrustedBootstrapSession(req, AuthAccessControlService.resolveBootstrapAccess());
  next();
}

/**
 * Require authentication middleware.
 * When local auth is not configured, treat the app as trusted personal/bootstrap mode.
 */
export const requireAuth = (req: Request, res: Response, next: NextFunction): void => {
  if (!hasConfiguredAuth()) {
    allowLocalBootstrapOrReject(req, res, next);
    return;
  }

  if (req.session?.authenticated === true) {
    if (typeof req.session.accountId !== 'number') {
      clearSessionAuthAccess(req);
      res.status(401).json({ error: 'Unauthorized' });
    } else next();
  } else {
    res.status(401).json({ error: 'Unauthorized' });
  }
};

/**
 * Require an authenticated admin account.
 * Returns 403 when the session is not an admin.
 */
export const requireAdmin = (req: Request, res: Response, next: NextFunction): void => {
  if (!hasConfiguredAuth()) {
    allowLocalBootstrapOrReject(req, res, next);
    return;
  }

  if (req.session?.authenticated !== true) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const accountId = req.session.accountId;
  if (typeof accountId === 'number') {
    const account = AuthAccount.findById(accountId);
    if (account && isActiveAdminRecord(account)) {
      req.session.accountType = 'admin';
      req.session.username = account.username;
      next();
      return;
    }
  }

  res.status(403).json({ error: 'Forbidden' });
};

/**
 * Check, without responding, whether the request would pass `requireAdmin`: the local owner in
 * bootstrap mode (no accounts yet, direct loopback) or an active admin account session.
 * Use it to trim admin-only details (server paths, env hints) from responses shared with other users.
 */
export function hasAdminAccess(req: Request): boolean {
  if (!hasConfiguredAuth()) {
    return isDirectLoopbackRequest(req);
  }

  if (req.session?.authenticated !== true) {
    return false;
  }

  const accountId = req.session.accountId;
  if (typeof accountId !== 'number') {
    return false;
  }

  return isActiveAdminAccount(accountId);
}

/**
 * Refresh cached access data for the current authenticated account session.
 * The freshness rule itself lives in services/auth/sessionAccess so this middleware and the SPA shell
 * payload builder share one definition of "this session's access cache is still current"; the TTL
 * is the steady-state optimization and the epoch makes explicit permission revocations invalidate
 * an already-open session on its very next request.
 */
function refreshSessionAccess(req: Request): string[] {
  const accountId = req.session?.accountId;
  if (typeof accountId !== 'number') {
    clearSessionAuthAccess(req);
    return [];
  }

  const account = AuthAccount.findById(accountId);
  if (!account || account.status !== 'active') {
    clearSessionAuthAccess(req);
    return [];
  }

  req.session.username = account.username;
  req.session.accountType = account.account_type;

  if (hasFreshSessionAccessCache(req, accountId)) {
    return req.session.permissionKeys ?? [];
  }

  // The epoch is captured before resolving so a concurrent invalidation can only make this stamp
  // look older than the data, which costs one extra re-resolve instead of hiding a revocation.
  const accessEpoch = getResolvedAuthAccessEpoch();
  const resolvedAccess = AuthAccessControlService.resolveForAccountId(accountId);
  req.session.groupKeys = resolvedAccess.groupKeys;
  req.session.permissionKeys = resolvedAccess.permissionKeys;
  req.session.accessCacheAccountId = accountId;
  req.session.accessCacheEpoch = accessEpoch;
  // The freshness stamp is process-local on purpose; see markSessionAccessCacheFresh. Everything
  // written above is either unchanged (so express-session writes nothing) or a real access change.
  delete req.session.accessCacheUpdatedAt;
  markSessionAccessCacheFresh(req);
  return resolvedAccess.permissionKeys;
}

/**
 * Refresh cached anonymous access data for the current session.
 * Mirrors the bootstrap freshness check so an unchanged anonymous session is left untouched and
 * express-session can skip its per-request store write. On a miss the resolved keys are written
 * back verbatim, so an anonymous session whose access did not actually change stays byte-identical
 * and still costs no write. The access epoch makes explicit permission changes land on the very
 * next request.
 */
function refreshAnonymousSessionAccess(req: Request): string[] {
  if (req.session.authenticated !== true && hasFreshSessionAccessCache(req, undefined)) {
    return req.session.permissionKeys ?? [];
  }

  const accessEpoch = getResolvedAuthAccessEpoch();
  const resolvedAccess = AuthAccessControlService.resolveForGroupKey('anonymous');
  req.session.groupKeys = resolvedAccess.groupKeys;
  req.session.permissionKeys = resolvedAccess.permissionKeys;
  delete req.session.accessCacheAccountId;
  req.session.accessCacheEpoch = accessEpoch;
  delete req.session.accessCacheUpdatedAt;
  markSessionAccessCacheFresh(req);
  return resolvedAccess.permissionKeys;
}

/**
 * A wallpaper runtime key session (e.g. Lively, not logged in) may read the library its widgets show;
 * only reads, and only while the key and its account still allow them.
 */
function withWallpaperRuntimeImageView(req: Request, permissionKeys: string[]): string[] {
  if (
    req.session?.wallpaperRuntimeTokenId === undefined
    || (req.method !== 'GET' && req.method !== 'HEAD')
    || permissionKeys.includes(CONTENT_PERMISSIONS.read)
    || !wallpaperRuntimeSessionGrantsImageView(req)
  ) {
    return permissionKeys;
  }
  return [...permissionKeys, CONTENT_PERMISSIONS.read];
}

/**
 * Keys a shared plugin page lends to this one request (middleware/pluginRouteLending), added on top of the account's
 * own; they never enter the session's access cache.
 */
function withPluginLentKeys(req: Request, permissionKeys: string[]): string[] {
  const lent = req.pluginLentKeys?.() ?? [];
  return lent.length ? [...new Set([...permissionKeys, ...lent])] : permissionKeys;
}

/** Resolve the current request as bootstrap, authenticated, or anonymous access. */
function resolveRequestPermissionKeys(req: Request): { permissionKeys: string[]; authenticated: boolean } {
  const hasCredentials = hasConfiguredAuth();

  if (!hasCredentials) {
    if (!isDirectLoopbackRequest(req)) {
      return { permissionKeys: withWallpaperRuntimeImageView(req, []), authenticated: false };
    }

    const resolvedAccess = AuthAccessControlService.resolveBootstrapAccess();
    setTrustedBootstrapSession(req, resolvedAccess);
    return { permissionKeys: resolvedAccess.permissionKeys, authenticated: true };
  }

  if (req.session?.authenticated === true) {
    const permissionKeys = withPluginLentKeys(req, refreshSessionAccess(req));
    return { permissionKeys, authenticated: req.session.authenticated === true };
  }

  return { permissionKeys: withWallpaperRuntimeImageView(req, refreshAnonymousSessionAccess(req)), authenticated: false };
}

/**
 * Require one of the given permission keys for the current account.
 * Returns 403 when the authenticated session holds none of them.
 */
export const requirePermission = (...anyOf: string[]) => (req: Request, res: Response, next: NextFunction): void => {
  const hasCredentials = hasConfiguredAuth();
  const held = (keys: readonly string[] = []) => anyOf.some((key) => keys.includes(key));

  if (!hasCredentials) {
    allowLocalBootstrapOrReject(req, res, () => {
      if (held(req.session.permissionKeys)) {
        next();
        return;
      }
      res.status(403).json({ error: 'Forbidden' });
    });
    return;
  }

  if (req.session?.authenticated !== true) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const permissionKeys = refreshSessionAccess(req);
  if (req.session.authenticated !== true) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  if (held(permissionKeys) || held(withPluginLentKeys(req, []))) {
    next();
    return;
  }

  res.status(403).json({ error: 'Forbidden' });
};

/**
 * Allow anonymous or bootstrap access when the resolved permission is present.
 * Returns 401 for unauthenticated requests without the permission.
 */
export const allowAnonymousPermission = (permissionKey: string) => (req: Request, res: Response, next: NextFunction): void => {
  const { permissionKeys, authenticated } = resolveRequestPermissionKeys(req);

  if (permissionKeys.includes(permissionKey)) {
    next();
    return;
  }

  if (authenticated) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  res.status(401).json({ error: 'Unauthorized' });
};

/** The three basic rights. Signed-out visitors can only be given reading (it opens the image routes using allowRead). */
export const requireRead = requirePermission(CONTENT_PERMISSIONS.read);
/** Saved workflows are there to be run: the generation page opens their list, inputs and runs, as reading does. */
export const requireRunAccess = requirePermission(...RUN_ACCESS_PERMISSIONS);
export const requireEdit = requirePermission(CONTENT_PERMISSIONS.edit);
export const requireDelete = requirePermission(CONTENT_PERMISSIONS.delete);
export const allowRead = allowAnonymousPermission(CONTENT_PERMISSIONS.read);

/** The attach window. A picked library item reaches a generation input through the same upload, so either right opens it. */
export const requireAttach = requirePermission(ATTACH_PERMISSION);
export const requireLibrary = requirePermission(LIBRARY_PERMISSION);
export const requireAttachOrLibrary = requirePermission(ATTACH_PERMISSION, LIBRARY_PERMISSION);

/**
 * Optional authentication middleware.
 * - If auth credentials are NOT configured: allow access freely.
 * - If auth credentials ARE configured: require authentication.
 */
export const optionalAuth = (req: Request, res: Response, next: NextFunction): void => {
  requireAuth(req, res, next);
};

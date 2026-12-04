import type { Request } from 'express';
import { requesterHasRight } from '../middleware/featureAccess';
import { getRequester } from './requester-session-helpers';

/** Someone who may only run workflows picks a server by name; its address is for readers. */
export function serverForViewer<T extends object>(req: Request, server: T): T {
  return requesterHasRight(getRequester(req), 'read') || !('endpoint' in server) ? server : { ...server, endpoint: '' };
}

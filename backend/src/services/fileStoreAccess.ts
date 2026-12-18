import { AuthAccount } from '../models/AuthAccount';
import { hasConfiguredAuth } from './auth/sessionAccess';
import { FileStoreError, fileOwnerKey } from './fileStoreService';
import type { McpRequestContext, McpRequester } from '../mcp/context';
import { isRequesterAdmin, requesterPermissionKeys, requireContextRight } from '../middleware/featureAccess';

export type FileStoreAction = 'upload' | 'organize' | 'delete';

export const FILE_STORE_ACTION_PERMISSIONS: Record<FileStoreAction, string> = {
  upload: 'content.edit',
  organize: 'content.edit',
  delete: 'content.delete',
};

const ACTION_DENIED: Record<FileStoreAction, string> = {
  upload: '파일을 올릴 권한이 없어.',
  organize: '파일을 정리할 권한이 없어.',
  delete: '파일을 삭제할 권한이 없어.',
};

/** Validate shared-file access and return the actor key for history and private chat bindings.
 * An unbound external key never means the local bootstrap actor; the account's read right decides. */
export function requireFileStoreOwner(requester: McpRequester | undefined): string {
  if (!requester) throw new FileStoreError('파일 접근에는 사용자 계정이 연결된 요청이 필요해.', 403);
  const id = requester.accountId;
  if (id === null) {
    if (hasConfiguredAuth()) throw new FileStoreError('로그인이 필요해.', 401);
    return fileOwnerKey(null);
  }
  if (AuthAccount.findById(id)?.status !== 'active' || !requesterPermissionKeys(requester).includes('content.read')) {
    throw new FileStoreError('파일 보관함 접근 권한이 없어.', 403);
  }
  return fileOwnerKey(id);
}

/**
 * Read access to the shared file store for an MCP request: an account as in requireFileStoreOwner, or an HTTP MCP key
 * through its permission group's read right. A key's actor never matches a chat-attachment owner, so it sees only shared
 * files; it never stands for the local bootstrap actor.
 */
export function requireFileStoreReader(context: Pick<McpRequestContext, 'requester' | 'keyGroup' | 'keyId'>): string {
  if (context.requester) return requireFileStoreOwner(context.requester);
  if (context.keyGroup === undefined) throw new FileStoreError('파일 접근에는 사용자 계정이나 권한 그룹이 연결된 HTTP MCP 키가 필요해.', 403);
  try { requireContextRight(context, 'read'); }
  catch { throw new FileStoreError('파일 보관함 접근 권한이 없어.', 403); }
  return `mcp-key:${context.keyId ?? 'unknown'}`;
}

/** Authorize a shared-file change; edit permission does not imply delete permission. */
export function requireFileStoreAction(requester: McpRequester | undefined, action: FileStoreAction): string {
  const owner = requireFileStoreOwner(requester);
  if (requester && requester.accountId !== null && !requesterPermissionKeys(requester).includes(FILE_STORE_ACTION_PERMISSIONS[action])) {
    throw new FileStoreError(ACTION_DENIED[action], 403);
  }
  return owner;
}

/** Restricted file types are for administrators; bootstrap (no credentials configured) is the local administrator. */
export function canStoreAnyFileType(requester: McpRequester | undefined): boolean {
  return isRequesterAdmin(requester ?? { accountId: null, accountType: null });
}

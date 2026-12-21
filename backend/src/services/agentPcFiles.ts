import fs from 'fs';
import fsp from 'fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import type { FileWriteSource } from '@conai/shared';
import type { McpRequester } from '../mcp/context';
import { AuthAccessControlService } from './authAccessControlService';
import { getUserSettingsDb } from '../database/userSettingsDb';
import {
  AgentPcError,
  getAgentPcInstance,
  loadAgentPcInstances,
  type AgentPcInstanceConfig,
} from './agentPcService';
import { loadExternalMcpServers } from './externalMcp/externalMcpServers';
import {
  FileStoreError,
  FileStoreService,
  assertFileTypeAllowed,
  chatAttachmentOwner,
} from './fileStoreService';
import {
  canStoreAnyFileType,
  requireFileStoreAction,
  requireFileStoreOwner,
} from './fileStoreAccess';
import { ensureFileStoreDirectories, fileStoreIncoming } from './fileStorePaths';
import { FileDiscoveryService } from './folderScan/fileDiscoveryService';
import { filePreviewMime } from './fileStorePreview';
import { validateUploadedMediaFile } from '../routes/images/uploadSecurity';
import { resolveMcpTargetGroup } from '../mcp/tools/mcpTargetGroup';
import { saveMediaFileToLibrary } from './libraryMediaIngest';
import { findLibraryMedia } from './sprite/spriteLibrary';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { MediaPostprocessVisibilityService } from './mediaPostprocessVisibilityService';
import { ImageSafetyService } from './imageSafetyService';
import { CONTENT_RATING_BLOCKED, libraryMediaAllowed, storedFileAllowed } from './contentRating';

/** Maximum single file transferred between CoNAI and an Agent PC (matches container limit). */
export const AGENT_PC_MAX_TRANSFER_BYTES = 50 * 1024 * 1024;
const TRANSFER_TIMEOUT_MS = 60_000;
const AGENT_PC_SHARED_FOLDER_NAME = '에이전트 PC';

export type AgentPcWorkspaceEntry = {
  path: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number | null;
  modifiedAt: string | null;
};

export type AgentPcFileListResult = {
  instanceId: string;
  root: string;
  entries: AgentPcWorkspaceEntry[];
  truncated: boolean;
};

export type AgentPcPullResult = {
  instance_id: string;
  remote_path: string;
  file_id: string;
  name: string;
  size: number;
  mime_type: string;
  folder_id: string | null;
  download_path: string;
  composite_hash: string | null;
  group_id: number | null;
  library_error: string | null;
};

export type AgentPcPushResult = {
  instance_id: string;
  path: string;
  size: number;
  mime_type: string;
  source_name: string;
};

function resolveInstance(instanceId?: string): AgentPcInstanceConfig {
  const trimmed = typeof instanceId === 'string' ? instanceId.trim() : '';
  if (trimmed) {
    const found = getAgentPcInstance(trimmed);
    if (!found) throw new AgentPcError(`Agent PC "${trimmed}" was not found.`, 404);
    return found;
  }
  const all = loadAgentPcInstances();
  if (all.length === 1) return all[0];
  if (all.length === 0) throw new AgentPcError('No Agent PC is configured yet.', 404);
  throw new AgentPcError(
    `Multiple Agent PCs are registered (${all.map((item) => item.id).join(', ')}). Specify instance_id.`,
    400,
  );
}

function mcpBaseUrlOf(mcpUrl: string): URL {
  const url = new URL(mcpUrl);
  url.pathname = url.pathname.replace(/\/mcp\/?$/, '');
  url.search = '';
  return url;
}

function mcpAuthHeaderOf(instance: AgentPcInstanceConfig): string | null {
  const mcpId = instance.externalMcpId ?? instance.id;
  const server = loadExternalMcpServers().find((entry) => entry.id === mcpId);
  if (!server) return null;
  const key = Object.keys(server.headers).find((name) => name.toLowerCase() === 'authorization');
  return key ? server.headers[key] : null;
}

function buildFilesEndpoint(instance: AgentPcInstanceConfig, pathname: string, query: Record<string, string>): URL {
  const base = mcpBaseUrlOf(instance.mcpUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  base.pathname = `${prefix}${pathname}`;
  for (const [key, value] of Object.entries(query)) {
    if (value !== '') base.searchParams.set(key, value);
  }
  return base;
}

function validateRemotePath(raw: string): string {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized.includes('\0')) {
    throw new AgentPcError('Provide a valid relative path inside /data/workspace.');
  }
  for (const seg of normalized.split('/')) {
    if (seg === '..') {
      throw new AgentPcError('Path must stay inside /data/workspace.');
    }
  }
  return normalized;
}

function sanitizeFileName(raw: string): string {
  const base = path.basename(raw.replace(/\\/g, '/')).trim();
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 200);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `file-${Date.now()}`;
  }
  return cleaned;
}

async function readUpstreamError(response: globalThis.Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const parsed = JSON.parse(text) as { error?: string };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
  } catch {
    // non-JSON upstream error
  }
  return text.trim().slice(0, 200) || `HTTP ${response.status}`;
}

export async function listAgentPcFiles(
  instanceId: string | undefined,
  options: { path?: string; depth?: number; limit?: number } = {},
): Promise<AgentPcFileListResult> {
  const instance = resolveInstance(instanceId);
  const url = buildFilesEndpoint(instance, '/files/list', {
    path: options.path?.trim() || '',
    depth: String(options.depth ?? 3),
    limit: String(options.limit ?? 200),
  });
  const auth = mcpAuthHeaderOf(instance);
  const response = await fetch(url, {
    method: 'GET',
    headers: auth ? { Authorization: auth } : undefined,
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new AgentPcError(
      `Failed to list Agent PC files: ${await readUpstreamError(response)}`,
      response.status === 401 ? 502 : response.status,
    );
  }
  const body = (await response.json()) as {
    root?: string;
    entries?: AgentPcWorkspaceEntry[];
    truncated?: boolean;
  };
  return {
    instanceId: instance.id,
    root: body.root ?? '.',
    entries: Array.isArray(body.entries) ? body.entries : [],
    truncated: Boolean(body.truncated),
  };
}

export async function deleteAgentPcFile(instanceId: string | undefined, remotePath: string): Promise<{ instanceId: string; path: string }> {
  const instance = resolveInstance(instanceId);
  const safePath = validateRemotePath(remotePath);
  const url = buildFilesEndpoint(instance, '/files', { path: safePath });
  const auth = mcpAuthHeaderOf(instance);
  const response = await fetch(url, {
    method: 'DELETE',
    headers: auth ? { Authorization: auth } : undefined,
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new AgentPcError(
      `Failed to delete Agent PC file: ${await readUpstreamError(response)}`,
      response.status === 401 ? 502 : response.status,
    );
  }
  return { instanceId: instance.id, path: safePath };
}

/** Stream a file from the Agent PC container straight to an authenticated admin HTTP response. */
export function streamAgentPcFileDownload(
  instanceId: string,
  remotePath: string,
  res: Response,
): void {
  const instance = resolveInstance(instanceId);
  const safePath = validateRemotePath(remotePath);
  const url = buildFilesEndpoint(instance, '/files/download', { path: safePath });
  const auth = mcpAuthHeaderOf(instance);
  const transport = url.protocol === 'https:' ? https : http;

  const upstreamReq = transport.request(
    url,
    {
      method: 'GET',
      headers: {
        host: url.host,
        ...(auth ? { authorization: auth } : {}),
      },
      timeout: TRANSFER_TIMEOUT_MS,
    },
    (upstreamRes) => {
      const status = upstreamRes.statusCode ?? 502;
      if (status !== 200) {
        const chunks: Buffer[] = [];
        upstreamRes.on('data', (c: Buffer) => chunks.push(c));
        upstreamRes.on('end', () => {
          if (res.headersSent) return;
          const raw = Buffer.concat(chunks).toString('utf8');
          let message = `HTTP ${status}`;
          try {
            const parsed = JSON.parse(raw) as { error?: string };
            if (parsed.error) message = parsed.error;
          } catch {
            if (raw.trim()) message = raw.trim().slice(0, 200);
          }
          res.status(status === 401 ? 502 : status).json({ success: false, error: message });
        });
        return;
      }

      const headers: Record<string, string> = {
        'Content-Type': String(upstreamRes.headers['content-type'] || 'application/octet-stream'),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (upstreamRes.headers['content-length']) {
        headers['Content-Length'] = String(upstreamRes.headers['content-length']);
      }
      if (upstreamRes.headers['content-disposition']) {
        headers['Content-Disposition'] = String(upstreamRes.headers['content-disposition']);
      }
      res.writeHead(200, headers);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Agent PC file download timed out.')));
  upstreamReq.on('error', (error) => {
    if (!res.headersSent) {
      res.status(502).json({ success: false, error: `Agent PC file download failed: ${error.message}` });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  res.on('close', () => {
    if (!upstreamReq.destroyed) upstreamReq.destroy();
  });
  upstreamReq.end();
}

/** Stream a local file on disk up to the Agent PC's `/data/workspace/<remotePath>`. */
export async function uploadLocalFileToAgentPc(
  instanceId: string | undefined,
  remotePath: string,
  localFilePath: string,
  sourceName?: string,
): Promise<AgentPcPushResult> {
  const instance = resolveInstance(instanceId);
  const safePath = validateRemotePath(remotePath);
  const stat = await fsp.stat(localFilePath);
  if (!stat.isFile()) throw new AgentPcError('Source path is not a regular file.', 400);
  if (stat.size > AGENT_PC_MAX_TRANSFER_BYTES) {
    throw new AgentPcError(`File exceeds the ${Math.round(AGENT_PC_MAX_TRANSFER_BYTES / (1024 * 1024))} MiB transfer limit.`, 413);
  }

  const url = buildFilesEndpoint(instance, '/files/upload', { path: safePath });
  const auth = mcpAuthHeaderOf(instance);
  const transport = url.protocol === 'https:' ? https : http;

  const uploaded = await new Promise<{ path: string; size: number; mimeType: string }>((resolve, reject) => {
    const upstreamReq = transport.request(
      url,
      {
        method: 'PUT',
        headers: {
          host: url.host,
          'content-type': 'application/octet-stream',
          'content-length': String(stat.size),
          ...(auth ? { authorization: auth } : {}),
        },
        timeout: TRANSFER_TIMEOUT_MS,
      },
      (upstreamRes) => {
        const chunks: Buffer[] = [];
        upstreamRes.on('data', (c: Buffer) => chunks.push(c));
        upstreamRes.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          const status = upstreamRes.statusCode ?? 502;
          let parsed: { path?: string; size?: number; mimeType?: string; error?: string } | null = null;
          try {
            parsed = JSON.parse(raw) as { path?: string; size?: number; mimeType?: string; error?: string };
          } catch {
            // ignore
          }
          if (status < 200 || status >= 300) {
            reject(new AgentPcError(parsed?.error || `Upload failed (HTTP ${status})`, status === 401 ? 502 : status));
            return;
          }
          resolve({
            path: parsed?.path ?? safePath,
            size: parsed?.size ?? stat.size,
            mimeType: parsed?.mimeType ?? 'application/octet-stream',
          });
        });
      },
    );
    upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Agent PC file upload timed out.')));
    upstreamReq.on('error', (error) => reject(new AgentPcError(`Agent PC file upload failed: ${error.message}`, 502)));

    const readStream = fs.createReadStream(localFilePath);
    readStream.on('error', (error) => {
      upstreamReq.destroy(error);
      reject(error);
    });
    readStream.pipe(upstreamReq);
  });

  return {
    instance_id: instance.id,
    path: uploaded.path,
    size: uploaded.size,
    mime_type: uploaded.mimeType,
    source_name: sourceName ?? path.basename(safePath),
  };
}

function ensureSharedAgentPcFolder(owner: string, instanceId: string): string {
  let rootFolder = FileStoreService.findChild(owner, null, AGENT_PC_SHARED_FOLDER_NAME);
  if (!rootFolder) {
    rootFolder = FileStoreService.createFolder(owner, null, AGENT_PC_SHARED_FOLDER_NAME);
  }
  if (rootFolder.kind !== 'folder') return rootFolder.parentId ?? '';
  let sub = FileStoreService.findChild(owner, rootFolder.id, instanceId);
  if (!sub) {
    sub = FileStoreService.createFolder(owner, rootFolder.id, instanceId);
  }
  return sub.kind === 'folder' ? sub.id : rootFolder.id;
}

function pickUniqueFileName(owner: string, parentId: string | null, desiredName: string): string {
  if (!FileStoreService.findChild(owner, parentId, desiredName)) return desiredName;
  const ext = path.extname(desiredName);
  const stem = ext ? desiredName.slice(0, -ext.length) : desiredName;
  for (let i = 2; i <= 50; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!FileStoreService.findChild(owner, parentId, candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/**
 * Pull a binary/text file from an Agent PC's `/data/workspace` straight into CoNAI's shared file store,
 * and optionally import images/videos into CoNAI's library so they display inline in chat.
 */
export async function pullAgentPcFileToConai(options: {
  instanceId?: string;
  remotePath: string;
  requester: McpRequester | undefined;
  folderId?: string | null;
  fileName?: string;
  overwrite?: boolean;
  importToLibrary?: boolean;
  groupPath?: string;
  writeSource?: FileWriteSource | null;
}): Promise<AgentPcPullResult> {
  const owner = requireFileStoreAction(options.requester, 'upload');
  const instance = resolveInstance(options.instanceId);
  const safePath = validateRemotePath(options.remotePath);
  const desiredName = sanitizeFileName(options.fileName?.trim() || path.basename(safePath));
  assertFileTypeAllowed(desiredName, canStoreAnyFileType(options.requester));

  const url = buildFilesEndpoint(instance, '/files/download', { path: safePath });
  const auth = mcpAuthHeaderOf(instance);
  const response = await fetch(url, {
    method: 'GET',
    headers: auth ? { Authorization: auth } : undefined,
    signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
  });
  if (!response.ok || !response.body) {
    throw new AgentPcError(
      `Failed to pull file from Agent PC: ${await readUpstreamError(response)}`,
      response.status === 401 ? 502 : response.status,
    );
  }
  const declaredLen = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > AGENT_PC_MAX_TRANSFER_BYTES) {
    throw new AgentPcError(`File exceeds the ${Math.round(AGENT_PC_MAX_TRANSFER_BYTES / (1024 * 1024))} MiB transfer limit.`, 413);
  }

  ensureFileStoreDirectories();
  const staging = await fsp.mkdtemp(path.join(fileStoreIncoming, 'agentpc-'));
  const stagedPath = path.join(staging, 'download.part');

  try {
    let totalBytes = 0;
    const nodeStream = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream);
    const out = fs.createWriteStream(stagedPath);
    nodeStream.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > AGENT_PC_MAX_TRANSFER_BYTES) {
        nodeStream.destroy(new AgentPcError('File exceeded transfer size limit.', 413));
      }
    });
    await pipeline(nodeStream, out);

    const parentId =
      options.folderId !== undefined
        ? options.folderId
        : (ensureSharedAgentPcFolder(owner, instance.id) || null);
    FileStoreService.list(owner, parentId, 0, 1);

    const existing = FileStoreService.findChild(owner, parentId, desiredName);
    const finalName =
      existing && !options.overwrite
        ? pickUniqueFileName(owner, parentId, desiredName)
        : desiredName;
    const replaceExisting =
      options.overwrite && existing && existing.kind === 'file' ? existing : null;
    const mimeType = FileDiscoveryService.getMimeType(finalName);

    const [entry] = FileStoreService.upload(
      owner,
      parentId,
      [
        {
          path: stagedPath,
          originalname: Buffer.from(finalName, 'utf8').toString('latin1'),
          mimetype: mimeType,
          size: totalBytes,
        } as Express.Multer.File,
      ],
      canStoreAnyFileType(options.requester),
      replaceExisting ? { id: replaceExisting.id, source: options.writeSource ?? null } : undefined,
    );

    let compositeHash: string | null = null;
    let groupId: number | null = null;
    let libraryError: string | null = null;

    if (options.importToLibrary) {
      if (!/^(image|video)\//.test(mimeType)) {
        libraryError = 'Only image or video files can be imported into the library (saved in shared file store).';
      } else {
        try {
          const { filePath } = FileStoreService.resolveFile(owner, entry.id);
          await validateUploadedMediaFile({
            path: filePath,
            originalname: entry.name,
            mimetype: mimeType,
            size: entry.size,
          } as Express.Multer.File);
          const resolvedGroup = resolveMcpTargetGroup(undefined, options.groupPath?.trim() || AGENT_PC_SHARED_FOLDER_NAME);
          compositeHash = await saveMediaFileToLibrary({
            sourcePath: filePath,
            extension: path.extname(entry.name).slice(1).toLowerCase(),
            mimeType,
            groupId: resolvedGroup ?? null,
          });
          groupId = resolvedGroup ?? null;
        } catch (error) {
          libraryError = error instanceof Error ? error.message : 'Library import failed.';
        }
      }
    }

    return {
      instance_id: instance.id,
      remote_path: safePath,
      file_id: entry.id,
      name: entry.name,
      size: entry.size,
      mime_type: mimeType,
      folder_id: parentId,
      download_path: `/api/files/${entry.id}/download`,
      composite_hash: compositeHash,
      group_id: groupId,
      library_error: libraryError,
    };
  } finally {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Push a CoNAI file (private chat attachment from the caller's thread, shared file store entry,
 * or library image/video) directly into the Agent PC's `/data/workspace`.
 */
export async function pushConaiFileToAgentPc(options: {
  instanceId?: string;
  remotePath?: string;
  requester: McpRequester | undefined;
  threadId?: number;
  contentLimit?: number | null;
  fileId?: string;
  compositeHash?: string;
}): Promise<AgentPcPushResult> {
  const hasFileId = Boolean(options.fileId?.trim());
  const hasHash = Boolean(options.compositeHash?.trim());
  if (hasFileId === hasHash) {
    throw new AgentPcError('Specify exactly one of file_id or composite_hash.');
  }

  let localPath: string;
  let sourceName: string;

  if (hasFileId) {
    const fileId = options.fileId!.trim();
    const sharedOwner = requireFileStoreOwner(options.requester);

    // 1. Check whether this file_id is a private attachment in the caller's current chat thread.
    let resolvedPrivate: { filePath: string; name: string } | null = null;
    if (options.threadId && options.threadId > 0) {
      const db = getUserSettingsDb();
      const thread = db
        .prepare('SELECT id, account_id FROM codex_chat_threads WHERE id = ?')
        .get(options.threadId) as { id: number; account_id: number | null } | undefined;
      if (thread) {
        const accountId = options.requester?.accountId ?? null;
        if (thread.account_id === null || accountId === null || thread.account_id === accountId) {
          const attached = db
            .prepare(
              `SELECT 1 FROM chat_file_attachments a
               JOIN codex_chat_messages m ON m.id = a.message_id
               WHERE m.thread_id = ? AND a.file_id = ?`,
            )
            .get(thread.id, fileId);
          if (attached) {
            const owner = chatAttachmentOwner(thread.account_id);
            const { entry, filePath } = FileStoreService.resolveFile(owner, fileId);
            if (entry.chatAttachment && entry.kind === 'file') {
              if (options.contentLimit !== undefined && !(await storedFileAllowed(fileId, options.contentLimit))) {
                throw new FileStoreError(CONTENT_RATING_BLOCKED, 403);
              }
              resolvedPrivate = { filePath, name: entry.name };
            }
          }
        }
      }
    }

    if (resolvedPrivate) {
      localPath = resolvedPrivate.filePath;
      sourceName = resolvedPrivate.name;
    } else {
      const { entry, filePath } = FileStoreService.resolveFile(sharedOwner, fileId);
      if (entry.kind !== 'file' || entry.chatAttachment) {
        throw new FileStoreError('File not found in shared file store or this chat.', 404);
      }
      const mime = await filePreviewMime(entry, filePath);
      if (mime && /^(image|video)\//.test(mime) && options.contentLimit !== undefined) {
        if (!(await storedFileAllowed(fileId, options.contentLimit))) {
          throw new FileStoreError(CONTENT_RATING_BLOCKED, 403);
        }
      }
      localPath = filePath;
      sourceName = entry.name;
    }
  } else {
    const hash = options.compositeHash!.trim();
    const accountId = options.requester?.accountId ?? null;
    if (accountId !== null && !AuthAccessControlService.hasPermission(accountId, 'content.read')) {
      throw new FileStoreError('Reading library media requires content.read permission.', 403);
    }
    const meta = MediaMetadataModel.findByHashes([hash])[0];
    if (
      !meta ||
      !MediaPostprocessVisibilityService.isReadyRecord(meta) ||
      ImageSafetyService.isHidden(meta.rating_score) ||
      (options.contentLimit !== undefined && !(await libraryMediaAllowed(hash, options.contentLimit)))
    ) {
      throw new FileStoreError('Library media is hidden, unavailable, or rating-restricted.', 403);
    }
    const media = findLibraryMedia(hash);
    if (!media) {
      throw new FileStoreError('Library original file was not found.', 404);
    }
    localPath = media.filePath;
    sourceName = `${hash.slice(0, 12)}${path.extname(media.name).toLowerCase() || '.png'}`;
  }

  const targetRemotePath = options.remotePath?.trim()
    ? validateRemotePath(options.remotePath)
    : `inbox/${sanitizeFileName(sourceName)}`;

  return uploadLocalFileToAgentPc(options.instanceId, targetRemotePath, localPath, sourceName);
}

import fs from 'fs';
import fsp from 'fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'path';
import pLimit from 'p-limit';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Response } from 'express';
import type { FileWriteSource } from '@conai/shared';
import type { McpRequester } from '../mcp/context';
import { AuthAccessControlService } from './authAccessControlService';
import { getUserSettingsDb } from '../database/userSettingsDb';
import {
  AgentPcError,
  describeAgentPcNetworkError,
  describeAgentPcRefusal,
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
  freeFileName,
} from './fileStoreService';
import {
  canStoreAnyFileType,
  requireFileStoreAction,
  requireFileStoreOwner,
} from './fileStoreAccess';
import { ensureFileStoreDirectories, fileStoreIncoming } from './fileStorePaths';
import { FileDiscoveryService } from './folderScan/fileDiscoveryService';
import { filePreviewMime, renderPreviewWebp } from './fileStorePreview';
import { resolveMcpTargetGroup } from '../mcp/tools/mcpTargetGroup';
import { saveStoredFileToLibrary } from './fileLibraryTransfer';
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

/** `profileId`: the chat profile asking; without an ID, its own PC is meant. */
function resolveInstance(instanceId?: string, profileId?: number): AgentPcInstanceConfig {
  const trimmed = typeof instanceId === 'string' ? instanceId.trim() : '';
  if (trimmed) {
    const found = getAgentPcInstance(trimmed);
    if (!found) throw new AgentPcError(`에이전트 PC "${trimmed}"를 찾을 수 없어.`, 404);
    return found;
  }
  const all = loadAgentPcInstances();
  const own = profileId === undefined ? [] : all.filter((item) => item.profileId === profileId);
  if (own.length === 1) return own[0];
  if (all.length === 1) return all[0];
  if (all.length === 0) throw new AgentPcError('아직 등록한 에이전트 PC가 없어.', 404);
  throw new AgentPcError(
    `에이전트 PC가 여러 대야 (${all.map((item) => item.id).join(', ')}). instance_id로 골라줘.`,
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

/** Spaces and backslashes are part of a Linux file name: changing them would reach another file. */
function validateRemotePath(raw: string): string {
  const normalized = raw.replace(/^\/+/, '');
  if (!normalized || normalized === '.' || normalized.includes('\0')) {
    throw new AgentPcError('/data/workspace 안의 상대 경로를 적어줘.');
  }
  for (const seg of normalized.split('/')) {
    if (seg === '..') {
      throw new AgentPcError('/data/workspace 밖의 경로는 쓸 수 없어.');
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

const MAX_TRANSFER_MB = Math.round(AGENT_PC_MAX_TRANSFER_BYTES / (1024 * 1024));
const TOO_LARGE = `파일은 한 개에 ${MAX_TRANSFER_MB}MB까지만 옮길 수 있어.`;

/** The Agent PC answers failures as `{ error }`; anything else at the address may answer with a page. */
function refusal(status: number, body: string): AgentPcError {
  let detail = body.trim().slice(0, 500);
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === 'string') detail = parsed.error;
  } catch {
    // not JSON: the body itself is the detail
  }
  return new AgentPcError(status === 413 ? TOO_LARGE : describeAgentPcRefusal(status, detail), status === 401 ? 502 : status);
}

/** `fetch` to the Agent PC's file API; a refusal or an unreachable PC throws one readable sentence. */
async function requestAgentPc(url: URL, method: 'GET' | 'POST' | 'DELETE', auth: string | null, signal?: AbortSignal): Promise<globalThis.Response> {
  const timeout = AbortSignal.timeout(TRANSFER_TIMEOUT_MS);
  let response: globalThis.Response;
  try {
    response = await fetch(url, {
      method,
      headers: auth ? { Authorization: auth } : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (error) {
    throw new AgentPcError(describeAgentPcNetworkError(error), 502);
  }
  if (!response.ok) throw refusal(response.status, await response.text().catch(() => ''));
  return response;
}

export async function listAgentPcFiles(
  instanceId: string | undefined,
  options: { path?: string; depth?: number; limit?: number } = {},
): Promise<AgentPcFileListResult> {
  const instance = resolveInstance(instanceId);
  const url = buildFilesEndpoint(instance, '/files/list', {
    path: options.path ?? '',
    depth: String(options.depth ?? 3),
    limit: String(options.limit ?? 200),
  });
  const response = await requestAgentPc(url, 'GET', mcpAuthHeaderOf(instance));
  const text = await response.text();
  let body: { root?: string; entries?: AgentPcWorkspaceEntry[]; truncated?: boolean };
  try {
    body = JSON.parse(text);
  } catch {
    throw refusal(502, text);
  }
  return {
    instanceId: instance.id,
    root: body.root ?? '.',
    entries: Array.isArray(body.entries) ? body.entries : [],
    truncated: Boolean(body.truncated),
  };
}

/** Deletes a file, or with `recursive` a folder and everything in it. */
export async function deleteAgentPcFile(
  instanceId: string | undefined,
  remotePath: string,
  recursive = false,
): Promise<{ instanceId: string; path: string }> {
  const instance = resolveInstance(instanceId);
  const safePath = validateRemotePath(remotePath);
  const url = buildFilesEndpoint(instance, '/files', { path: safePath, recursive: recursive ? '1' : '' });
  await requestAgentPc(url, 'DELETE', mcpAuthHeaderOf(instance));
  return { instanceId: instance.id, path: safePath };
}

export async function createAgentPcFolder(instanceId: string, remotePath: string): Promise<{ instanceId: string; path: string }> {
  const instance = resolveInstance(instanceId);
  const safePath = validateRemotePath(remotePath);
  await requestAgentPc(buildFilesEndpoint(instance, '/files/mkdir', { path: safePath }), 'POST', mcpAuthHeaderOf(instance));
  return { instanceId: instance.id, path: safePath };
}

/** Moves or renames a file or folder. A taken name is a 409; `overwrite` replaces a file with a file, never a folder. */
export async function moveAgentPcFile(
  instanceId: string,
  from: string,
  to: string,
  overwrite = false,
): Promise<{ instanceId: string; path: string }> {
  const instance = resolveInstance(instanceId);
  const target = validateRemotePath(to);
  const url = buildFilesEndpoint(instance, '/files/move', {
    from: validateRemotePath(from),
    to: target,
    overwrite: overwrite ? '1' : '',
  });
  await requestAgentPc(url, 'POST', mcpAuthHeaderOf(instance));
  return { instanceId: instance.id, path: target };
}

/** Stream a file from the Agent PC container straight to an authenticated admin HTTP response. `range` lets a player seek. */
export function streamAgentPcFileDownload(
  instanceId: string,
  remotePath: string,
  res: Response,
  range?: string,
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
        ...(range ? { range } : {}),
      },
      timeout: TRANSFER_TIMEOUT_MS,
    },
    (upstreamRes) => {
      const status = upstreamRes.statusCode ?? 502;
      if (status !== 200 && status !== 206) {
        const chunks: Buffer[] = [];
        upstreamRes.on('data', (c: Buffer) => chunks.push(c));
        upstreamRes.on('end', () => {
          if (res.headersSent) return;
          const failure = refusal(status, Buffer.concat(chunks).toString('utf8'));
          res.status(failure.status).json({ success: false, error: failure.message });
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
      if (upstreamRes.headers['accept-ranges']) headers['Accept-Ranges'] = String(upstreamRes.headers['accept-ranges']);
      if (upstreamRes.headers['content-range']) headers['Content-Range'] = String(upstreamRes.headers['content-range']);
      res.writeHead(status, headers);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on('timeout', () => upstreamReq.destroy(new Error('Agent PC file download timed out.')));
  upstreamReq.on('error', (error) => {
    if (!res.headersSent) {
      res.status(502).json({ success: false, error: describeAgentPcNetworkError(error) });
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
  if (!stat.isFile()) throw new AgentPcError('파일만 보낼 수 있어.', 400);
  if (stat.size > AGENT_PC_MAX_TRANSFER_BYTES) {
    throw new AgentPcError(TOO_LARGE, 413);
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
          if (status < 200 || status >= 300) {
            reject(refusal(status, raw));
            return;
          }
          let parsed: { path?: string; size?: number; mimeType?: string } | null = null;
          try {
            parsed = JSON.parse(raw) as { path?: string; size?: number; mimeType?: string };
          } catch {
            // ignore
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
    upstreamReq.on('error', (error) => reject(new AgentPcError(describeAgentPcNetworkError(error), 502)));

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

/** Downloads a file of the Agent PC into a new staging folder. The caller removes `staging`; a failed download removes it here. */
async function stageAgentPcFile(
  instance: AgentPcInstanceConfig,
  safePath: string,
  signal?: AbortSignal,
): Promise<{ staging: string; stagedPath: string; totalBytes: number }> {
  const url = buildFilesEndpoint(instance, '/files/download', { path: safePath });
  const response = await requestAgentPc(url, 'GET', mcpAuthHeaderOf(instance), signal);
  if (!response.body) throw refusal(502, '');
  const declaredLen = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declaredLen) && declaredLen > AGENT_PC_MAX_TRANSFER_BYTES) {
    throw new AgentPcError(TOO_LARGE, 413);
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
        nodeStream.destroy(new AgentPcError(TOO_LARGE, 413));
      }
    });
    await pipeline(nodeStream, out);
    return { staging, stagedPath, totalBytes };
  } catch (error) {
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

/** Opening a folder asks for a picture per row; each one copies its original here first. */
const thumbnailSlots = pLimit(4);

/** A small WebP picture of an image or video on the Agent PC. Nothing is kept: the browser caches it by the file's version. */
export function renderAgentPcThumbnail(instanceId: string, remotePath: string, signal: AbortSignal): Promise<Buffer> {
  const instance = resolveInstance(instanceId);
  const safePath = validateRemotePath(remotePath);
  return thumbnailSlots(async () => {
    signal.throwIfAborted();
    const { staging, stagedPath } = await stageAgentPcFile(instance, safePath, signal);
    try {
      const mime = await filePreviewMime({ name: path.basename(safePath), mimeType: null }, stagedPath);
      if (!mime || !/^(image|video)\//.test(mime)) throw new AgentPcError('썸네일을 만들 수 없는 파일이야.', 415);
      const output = path.join(staging, 'thumbnail.webp');
      await renderPreviewWebp(stagedPath, mime, output);
      return await fsp.readFile(output);
    } finally {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  });
}

/**
 * Pull a binary/text file from an Agent PC's `/data/workspace` straight into CoNAI's shared file store,
 * and optionally import images/videos into CoNAI's library so they display inline in chat.
 */
export async function pullAgentPcFileToConai(options: {
  instanceId?: string;
  profileId?: number;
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
  const instance = resolveInstance(options.instanceId, options.profileId);
  const safePath = validateRemotePath(options.remotePath);
  const desiredName = sanitizeFileName(options.fileName?.trim() || path.basename(safePath));
  assertFileTypeAllowed(desiredName, canStoreAnyFileType(options.requester));

  const { staging, stagedPath, totalBytes } = await stageAgentPcFile(instance, safePath);
  try {
    const parentId =
      options.folderId !== undefined
        ? options.folderId
        : (ensureSharedAgentPcFolder(owner, instance.id) || null);
    FileStoreService.list(owner, parentId, 0, 1);

    const existing = FileStoreService.findChild(owner, parentId, desiredName);
    const finalName = options.overwrite ? desiredName : freeFileName(owner, parentId, desiredName);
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
        libraryError = '이미지나 영상만 라이브러리에 넣을 수 있어. 파일함에는 저장했어.';
      } else {
        try {
          // No wait for the rating the upload just started: opening its model can outlast the caller's connection.
          const saved = await saveStoredFileToLibrary(owner, entry.id, () =>
            resolveMcpTargetGroup(undefined, options.groupPath?.trim() || AGENT_PC_SHARED_FOLDER_NAME)!, 0);
          compositeHash = saved.compositeHash;
          groupId = saved.groupId;
        } catch (error) {
          libraryError = error instanceof Error ? error.message : '라이브러리에 넣지 못했어.';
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
  profileId?: number;
  remotePath?: string;
  /** The folder for a file that keeps its own name ('' is /data/workspace); `inbox` when both are left out. */
  remoteDir?: string;
  requester: McpRequester | undefined;
  threadId?: number;
  contentLimit?: number | null;
  fileId?: string;
  compositeHash?: string;
}): Promise<AgentPcPushResult> {
  const hasFileId = Boolean(options.fileId?.trim());
  const hasHash = Boolean(options.compositeHash?.trim());
  if (hasFileId === hasHash) {
    throw new AgentPcError('file_id와 composite_hash 중 하나만 적어줘.');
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
        throw new FileStoreError('파일함이나 이 대화에서 그 파일을 찾을 수 없어.', 404);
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
      throw new FileStoreError('라이브러리를 읽을 권한이 없어.', 403);
    }
    const meta = MediaMetadataModel.findByHashes([hash])[0];
    if (
      !meta ||
      !MediaPostprocessVisibilityService.isReadyRecord(meta) ||
      ImageSafetyService.isHidden(meta.rating_score) ||
      (options.contentLimit !== undefined && !(await libraryMediaAllowed(hash, options.contentLimit)))
    ) {
      throw new FileStoreError('숨겨졌거나 등급 제한이 있거나 없어진 미디어야.', 403);
    }
    const media = findLibraryMedia(hash);
    if (!media) {
      throw new FileStoreError('라이브러리 원본 파일을 찾을 수 없어.', 404);
    }
    localPath = media.filePath;
    sourceName = `${hash.slice(0, 12)}${path.extname(media.name).toLowerCase() || '.png'}`;
  }

  const targetRemotePath = options.remotePath?.trim()
    ? validateRemotePath(options.remotePath)
    : validateRemotePath(`${options.remoteDir ?? 'inbox'}/${sanitizeFileName(sourceName)}`);

  return uploadLocalFileToAgentPc(resolveInstance(options.instanceId, options.profileId).id, targetRemotePath, localPath, sourceName);
}

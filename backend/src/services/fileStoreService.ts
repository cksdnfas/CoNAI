import { statRevision } from '../utils/fileHash';
import { WINDOWS_RESERVED_NAME } from '../utils/pathResolver';
import crypto from 'crypto';
import { publishRuntimeEvent } from './runtime-events/runtimeEventBus';
import fs from 'fs';
import { DOCUMENT_EXTENSIONS } from './fileDocumentExtraction';
import path from 'path';
import { VIEWER_MEDIA_EXTENSIONS } from '@conai/shared';
import type { FileStoreDeleteResult, FileStoreListing, FileStoreSortKey, FileStoreTrashBatchResult, FileStoreTrashListing, FileWriteSource, StoredFileEntry, StoredFileText, StoredFileTrashEntry } from '@conai/shared';
import { getUserSettingsDb } from '../database/userSettingsDb';
import { ensureFileOwnerDirectory, ensureFileStoreDirectories, fileStoreIncoming, migrateFileStoreLayout, storedFilePath, fileStoreThumbnailPath } from './fileStorePaths';
import { FileStoreRevisions } from './fileStoreRevisions';
import { afterFileStoreCommit, installStoredBlob, withFileStoreWrites } from './fileStoreWriteTransaction';
import { schedulePruneUnheldMediaItems } from './mediaItems';
import { settingsService } from './settingsService';
import { AuthAccount } from '../models/AuthAccount';
import { hasConfiguredAuth } from './auth/sessionAccess';

export class FileStoreError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export type FileRow = {
  id: string; owner_key: string; parent_id: string | null; name: string; name_key: string;
  kind: 'file' | 'folder'; mime_type: string | null; size: number; created_at: string; updated_at: string;
  deleted_at?: string | null;
  chat_owner_key?: string | null;
  composite_hash?: string | null;
  trash_root_id?: string | null;
  trash_original_parent_id?: string | null;
  trash_original_path?: string | null;
};

export const TEXT_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml', '.xml', '.html', '.htm', '.svg', '.css', '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.sh', '.sql', '.log', '.ini', '.toml', '.srt', '.vtt']);
/** Extensions anyone with `content.edit` may store. Everything else (executables, archives, unknown) is for administrators. */
export const DEFAULT_UPLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  ...TEXT_EXTENSIONS,
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp', '.tif', '.tiff', '.heic', '.heif', '.ico', '.psd',
  '.mp4', '.m4v', '.mov', '.webm', '.mkv', '.avi', '.wmv', '.ogv',
  '.mp3', '.wav', '.flac', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.weba',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.hwp', '.hwpx', '.odt', '.ods', '.odp', '.rtf', '.epub',
]);
const MAX_DEPTH = 64;
/** Text written through the editor; larger documents are uploaded instead. */
export const MAX_TEXT_DOCUMENT_BYTES = 2 * 1024 * 1024;
export const MAX_CHAT_ATTACHMENTS = 20;

export function fileOwnerKey(accountId: number | null): string {
  return accountId === null ? 'bootstrap' : `account:${accountId}`;
}

/** Internal scope for chat uploads; ordinary file-store actors never select this scope. */
export function chatAttachmentOwner(accountId: number | null): string {
  return `chat-attachment:${fileOwnerKey(accountId)}`;
}

function isChatAttachmentOwner(owner: string) {
  return /^chat-attachment:(bootstrap|account:[1-9]\d*)$/.test(owner);
}

/** Judged by extension only; the uploader's MIME is never trusted. A missing extension counts as restricted. */
export function isRestrictedFileName(name: string): boolean {
  const extension = path.extname(name).toLowerCase();
  return !extension || !DEFAULT_UPLOAD_EXTENSIONS.has(extension);
}

export function assertFileTypeAllowed(name: string, allowAnyType: boolean): void {
  if (!allowAnyType && isRestrictedFileName(name)) {
    throw new FileStoreError(`이 형식은 올릴 수 없어: ${name}. 텍스트·이미지·영상·오디오·문서만 가능하고, 그 외는 별도 권한이 필요해.`, 403);
  }
}

const utcTimestamp = (value: string) => `${value.replace(' ', 'T')}Z`;

export function toEntry(row: FileRow): StoredFileEntry {
  return { id: row.id, ...(row.chat_owner_key ? { chatAttachment: true as const } : {}), parentId: row.parent_id, name: row.name, kind: row.kind, mimeType: row.mime_type,
    size: row.size, createdAt: utcTimestamp(row.created_at), updatedAt: utcTimestamp(row.updated_at) };
}

/** The first `name` + `suffixOf(1, 2, …)` + extension free below `parentId`, its stem trimmed to the name limit. */
function freeSiblingName(owner: string, parentId: string | null, originalName: string, kind: FileRow['kind'], suffixOf: (n: number) => string): string {
  const dot = kind === 'file' ? originalName.lastIndexOf('.') : -1;
  const extension = dot > 0 && Buffer.byteLength(originalName.slice(dot), 'utf8') < 64 ? originalName.slice(dot) : '';
  const stem = extension ? originalName.slice(0, dot) : originalName;
  for (let index = 1; index < 1000; index += 1) {
    const suffix = suffixOf(index);
    let trimmed = stem;
    while (trimmed.length > 1 && Buffer.byteLength(trimmed + suffix + extension, 'utf8') > 240) {
      trimmed = Array.from(trimmed).slice(0, -1).join('');
    }
    const candidate = trimmed + suffix + extension;
    if (!FileStoreService.findChild(owner, parentId, candidate)) return candidate;
  }
  throw new FileStoreError('비어 있는 이름을 찾지 못했어.', 409);
}

/** `name` when it is free below `parentId`, else `name-2`, `name-3`, …; only sure within the write that takes it. */
export function freeFileName(owner: string, parentId: string | null, name: string): string {
  return FileStoreService.findChild(owner, parentId, name) ? freeSiblingName(owner, parentId, name, 'file', (n) => `-${n + 1}`) : name;
}

export type TextEdit = { old_text: string; new_text: string; replace_all?: boolean };

/**
 * How a text write is recorded: `source` names who wrote it (see FileStoreRevisions); `history: false` replaces the
 * file without keeping its earlier text (files the app regenerates itself, such as a lorebook's JSON).
 */
export type TextWriteRecord = { source?: FileWriteSource | null; history?: boolean; expectedRevision?: string };

/** Apply exact-text replacements in order; each must match once (or replace_all). Throws, saving nothing, when one fails. */
export function applyTextEdits(text: string, edits: TextEdit[]) {
  let replaced = 0;
  edits.forEach((edit, index) => {
    // Models write \n line ends; a CRLF file is matched and edited with its own.
    const crlf = !text.includes(edit.old_text) && text.includes('\r\n');
    const from = crlf ? edit.old_text.replace(/\r?\n/g, '\r\n') : edit.old_text;
    const to = crlf ? edit.new_text.replace(/\r?\n/g, '\r\n') : edit.new_text;
    const count = text.split(from).length - 1;
    if (count === 0) throw new FileStoreError(`edits[${index}]의 old_text를 파일에서 찾지 못했어. 다시 읽고 글자 그대로 옮겨줘.`, 409);
    if (count > 1 && !edit.replace_all) throw new FileStoreError(`edits[${index}]의 old_text가 ${count}군데 있어. 앞뒤 문장을 더 넣거나 replace_all을 켜줘.`, 409);
    text = edit.replace_all ? text.split(from).join(to) : text.replace(from, () => to);
    replaced += edit.replace_all ? count : 1;
  });
  return { text, replaced };
}

export function normalizeName(value: unknown): string {
  if (typeof value !== 'string') throw new FileStoreError('이름을 입력해줘.');
  const name = value.normalize('NFC').trim();
  if (!name || Buffer.byteLength(name, 'utf8') > 240 || /[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name)
    || /[. ]$/.test(name) || WINDOWS_RESERVED_NAME.test(name)) {
    throw new FileStoreError('사용할 수 없는 이름이야. 경로 문자 없이 240바이트 이내로 입력해줘.');
  }
  return name;
}

/** Browsers send UTF-8 multipart names, which Busboy exposes as Latin-1 by default. */
function uploadedName(value: string): string {
  if ([...value].every((char) => char.charCodeAt(0) <= 255)) {
    try { return normalizeName(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(value, 'latin1'))); }
    catch (error) { if (error instanceof FileStoreError) throw error; }
  }
  return normalizeName(value);
}

/**
 * A folder upload's paths, one `a/b/name.ext` per file below the target: each file's folder names, checked as the store
 * checks any name. The last name must be the file's own, so paths sent out of order are refused rather than misfiled.
 */
function uploadFolders(value: unknown, files: Express.Multer.File[]): string[][] {
  if (!Array.isArray(value) || value.length !== files.length) throw new FileStoreError('업로드 경로는 파일마다 하나씩 보내줘.');
  return value.map((item, index) => {
    const names = uploadPathNames(item);
    if (names.pop() !== uploadedName(files[index].originalname)) throw new FileStoreError(`업로드 경로의 마지막 이름이 파일 이름과 달라: ${item}`);
    return names;
  });
}

/** One upload path's names (folders, then the file), each checked as the store checks any name. */
function uploadPathNames(item: unknown): string[] {
  if (typeof item !== 'string') throw new FileStoreError('업로드 경로는 문자열이어야 해.');
  const segments = item.split('/');
  if (segments.length > MAX_DEPTH + 1) throw new FileStoreError('폴더는 최대 64단계까지 만들 수 있어.');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new FileStoreError(`잘못된 업로드 경로야: ${item}. 대상 폴더 기준의 a/b/파일 형식으로 보내줘.`);
  }
  return segments.map(normalizeName);
}

/** Paths one check-existing request may ask about. */
export const MAX_UPLOAD_PATH_CHECKS = 1000;
/** What an upload with `onConflict` does with a file whose name is taken: refuse the batch, leave it out (by a file), or number it. */
export type UploadConflict = 'fail' | 'skip' | 'rename';

/** SQL column per listing order; the requested key is looked up here, never interpolated. */
type ListColumn = 'name_key' | 'updated_at' | 'size';
const LIST_ORDER = new Map<string, ListColumn>([['name', 'name_key'], ['modified', 'updated_at'], ['size', 'size']] satisfies Array<[FileStoreSortKey, ListColumn]>);

/** The listing order of list and neighbors (see FileStoreListOrder); omitted fields keep name, ascending. */
function listOrder(order: { sort?: unknown; direction?: unknown }) {
  const sort = order.sort ?? 'name';
  const column = typeof sort === 'string' ? LIST_ORDER.get(sort) : undefined;
  const direction = order.direction ?? 'asc';
  if (!column || (direction !== 'asc' && direction !== 'desc')) throw new FileStoreError('잘못된 정렬이야. sort는 name·modified·size, direction은 asc·desc 중 하나야.');
  return { column, ascending: direction === 'asc' };
}

export function parseFileId(value: unknown, nullable = false): string | null {
  if (nullable && (value === null || value === undefined || value === '')) return null;
  if (typeof value !== 'string' || !/^[a-f0-9]{32}$/.test(value)) throw new FileStoreError('잘못된 파일 또는 폴더 ID야.');
  return value;
}

function requireRow(owner: string, id: string): FileRow {
  parseFileId(id);
  const row = getUserSettingsDb().prepare(`SELECT * FROM stored_file_entries WHERE id = ? AND deleted_at IS NULL
    AND (chat_owner_key IS NULL OR chat_owner_key = ?)`).get(id, isChatAttachmentOwner(owner) ? owner : null) as FileRow | undefined;
  if (!row) throw new FileStoreError('파일 또는 폴더를 찾을 수 없어.', 404);
  return row;
}

function requireFolder(owner: string, id: string | null) {
  if (id === null) return;
  if (requireRow(owner, id).kind !== 'folder') throw new FileStoreError('대상은 폴더여야 해.');
}

function assertUnique(owner: string, parentId: string | null, name: string, exceptId = '') {
  if (isChatAttachmentOwner(owner)) return;
  if (getUserSettingsDb().prepare(`SELECT 1 FROM stored_file_entries
    WHERE parent_id IS ? AND name_key = ? AND id <> ? AND deleted_at IS NULL AND chat_owner_key IS NULL`).get(parentId, name.toLowerCase(), exceptId)) {
    throw new FileStoreError(`같은 이름의 항목이 있어: ${name}`, 409);
  }
}

function assertNoneReferenced(rows: Array<Pick<FileRow, 'id' | 'kind' | 'name'>>) {
  const files = rows.filter((row) => row.kind === 'file');
  if (files.length === 0) return;
  const db = getUserSettingsDb();
  const ids = JSON.stringify(files.map((row) => row.id));
  const byId = new Map(files.map((row) => [row.id, row.name]));
  const attachment = db.prepare('SELECT file_id AS id FROM chat_file_attachments WHERE file_id IN (SELECT value FROM json_each(?)) LIMIT 1').get(ids) as { id: string } | undefined;
  if (attachment) throw new FileStoreError(`채팅에서 참조 중인 파일은 삭제할 수 없어: ${byId.get(attachment.id)}`, 409);
  const reference = db.prepare(`SELECT ref AS id FROM post_media_refs WHERE kind = 'file' AND ref IN (SELECT value FROM json_each(?))
    UNION ALL SELECT ref AS id FROM post_knowledge_media_refs WHERE kind = 'file' AND ref IN (SELECT value FROM json_each(?)) LIMIT 1`).get(ids, ids) as { id: string } | undefined;
  if (reference) throw new FileStoreError(`게시물에서 쓰는 파일은 삭제할 수 없어: ${byId.get(reference.id)}`, 409);
  for (const [table, copyOwner] of OWNED_COPY_TABLES) {
    const copy = db.prepare(`SELECT file_id AS id FROM ${table} WHERE file_id IN (SELECT value FROM json_each(?)) LIMIT 1`).get(ids) as { id: string } | undefined;
    if (copy) throw new FileStoreError(`${copyOwner}에서 쓰는 파일은 삭제할 수 없어: ${byId.get(copy.id)}`, 409);
  }
}

/** `a, b, c 외 2곳`: the first three different names, the rest counted. */
function firstNames(values: string[], unit: string) {
  const names = [...new Set(values)];
  return names.slice(0, 3).join(', ') + (names.length > 3 ? ` 외 ${names.length - 3}${unit}` : '');
}

/**
 * Refuses rows a chat or a profile uses directly, and lorebook folders (deleting one drops its book from every chat and
 * profile, and a restored folder comes back as a new book). A file that merely lies inside a linked folder is not linked.
 */
function assertNoneLinked(owner: string, rows: Array<Pick<FileRow, 'id' | 'name'>>) {
  // linked_files is [{ id, write }], so its text leaves are the linked ids.
  const links = (table: string) => `json_tree(CASE WHEN json_valid(${table}.linked_files) THEN ${table}.linked_files END)`;
  // Minutes go only to a folder the chat or its profile links (chatMinutes), so a leftover minutes_folder_id is no use of it.
  const found = getUserSettingsDb().prepare(`WITH doomed(id) AS (SELECT value FROM json_each(?)),
    linked(id, profile_id, thread_id) AS (
      SELECT l.atom, p.id, NULL FROM llm_chat_profiles p, ${links('p')} l WHERE l.atom IN (SELECT id FROM doomed)
      UNION ALL SELECT l.atom, NULL, t.id FROM codex_chat_threads t, ${links('t')} l WHERE l.atom IN (SELECT id FROM doomed)
    ),
    chats(id, thread_id) AS (
      SELECT id, thread_id FROM linked WHERE thread_id IS NOT NULL
      UNION SELECT minutes_folder_id, id FROM codex_chat_threads WHERE minutes_folder_id IN (SELECT id FROM linked WHERE profile_id IS NOT NULL)
      UNION SELECT a.file_id, m.thread_id FROM chat_file_attachments a JOIN codex_chat_messages m ON m.id = a.message_id WHERE a.file_id IN (SELECT id FROM doomed)
    )
    SELECT c.id, 'chat' AS kind, t.title AS name, t.id AS thread_id, t.account_id FROM chats c JOIN codex_chat_threads t ON t.id = c.thread_id
    UNION ALL SELECT l.id, 'profile', p.name, NULL, NULL FROM linked l JOIN llm_chat_profiles p ON p.id = l.profile_id
    UNION ALL SELECT b.folder_id, 'lorebook', NULL, b.thread_id, t.account_id FROM chat_lorebooks b LEFT JOIN codex_chat_threads t ON t.id = b.thread_id
      WHERE b.folder_id IN (SELECT id FROM doomed)`).all(JSON.stringify(rows.map((row) => row.id))) as Array<{
    id: string; kind: 'chat' | 'profile' | 'lorebook'; name: string | null; thread_id: number | null; account_id: number | null;
  }>;
  // Nobody can open the chats of a deleted account (or from before the first login) to unlink anything there.
  const closed = new Set([...new Set(found.map((use) => use.account_id))].filter((id) => (id === null ? hasConfiguredAuth() : !AuthAccount.findById(id))));
  const uses = found.filter((use) => use.thread_id === null || !closed.has(use.account_id));
  if (uses.length === 0) return;
  const names = new Map(rows.map((row) => [row.id, row.name]));
  const places = uses.map((use) => {
    if (use.kind === 'lorebook') return `로어북 "${names.get(use.id)}"`;
    if (use.kind === 'profile') return `프로필 "${use.name}"`;
    return fileOwnerKey(use.account_id) === owner ? `채팅 "${use.name || '새 채팅'}"` : '다른 계정의 채팅';
  });
  throw new FileStoreError(`${firstNames(places, '곳')}에서 쓰는 항목은 삭제할 수 없어: ${firstNames(uses.map((use) => names.get(use.id) as string), '개')}`, 409);
}

function assertUnreferenced(file: Pick<FileRow, 'id' | 'name'>, action: '삭제할' | '덮어쓸') {
  const db = getUserSettingsDb();
  if (db.prepare('SELECT 1 FROM chat_file_attachments WHERE file_id = ?').get(file.id)) {
    throw new FileStoreError(`채팅에서 참조 중인 파일은 ${action} 수 없어: ${file.name}`, 409);
  }
  if (db.prepare("SELECT 1 FROM post_media_refs WHERE kind = 'file' AND ref = ? UNION ALL SELECT 1 FROM post_knowledge_media_refs WHERE kind = 'file' AND ref = ? LIMIT 1").get(file.id, file.id)) {
    throw new FileStoreError(`게시물에서 쓰는 파일은 ${action} 수 없어: ${file.name}`, 409);
  }
  assertNotOwnedCopy(file, action);
}

/** Copies an owner keeps in the store: a RefMod entry's sources and an art style's images. */
const OWNED_COPY_TABLES = [['refmod_entry_files', 'RefMod'], ['art_style_files', '그림 스타일']] as const;

/** An owner's copy is never deleted or replaced here (its owner releases it); moving and renaming stay allowed. */
function assertNotOwnedCopy(file: Pick<FileRow, 'id' | 'name'>, action: '삭제할' | '덮어쓸') {
  for (const [table, copyOwner] of OWNED_COPY_TABLES) {
    if (getUserSettingsDb().prepare(`SELECT 1 FROM ${table} WHERE file_id = ? LIMIT 1`).get(file.id)) {
      throw new FileStoreError(`${copyOwner}에서 쓰는 파일은 ${action} 수 없어: ${file.name}`, 409);
    }
  }
}

function ancestors(owner: string, parentId: string | null): StoredFileEntry[] {
  const result: StoredFileEntry[] = [];
  const seen = new Set<string>();
  while (parentId !== null) {
    if (seen.has(parentId) || result.length >= MAX_DEPTH) throw new FileStoreError('폴더가 너무 깊거나 순환 관계가 있어.');
    seen.add(parentId);
    const entry = requireRow(owner, parentId);
    result.unshift(toEntry(entry));
    parentId = entry.parent_id;
  }
  return result;
}

function insert(owner: string, parentId: string | null, name: string, kind: FileRow['kind'], id: string, size = 0, mime: string | null = null) {
  const chatOwner = isChatAttachmentOwner(owner) ? owner : null;
  if (chatOwner && (parentId !== null || kind !== 'file')) throw new FileStoreError('채팅 첨부는 폴더에 넣을 수 없어.');
  requireFolder(owner, parentId);
  if (ancestors(owner, parentId).length >= MAX_DEPTH) throw new FileStoreError('폴더는 최대 64단계까지 만들 수 있어.');
  assertUnique(owner, parentId, name);
  getUserSettingsDb().prepare(`INSERT INTO stored_file_entries (id, owner_key, parent_id, name, name_key, kind, size, mime_type, chat_owner_key)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, owner, parentId, name, name.toLowerCase(), kind, size, mime, chatOwner);
  return toEntry(requireRow(owner, id));
}

/** A replaced file's earlier bytes as a new top-level trash item (restore puts them back beside the live file). */
function trashReplacedBytes(owner: string, previous: FileRow) {
  const source = storedFilePath(owner, previous.id);
  if (!fs.existsSync(source)) return;
  const id = crypto.randomBytes(16).toString('hex');
  const chain = ancestors(owner, previous.parent_id);
  getUserSettingsDb().prepare(`INSERT INTO stored_file_entries (id, owner_key, parent_id, name, name_key, kind, size, mime_type, composite_hash, created_at, updated_at,
    deleted_at, trash_root_id, trash_original_parent_id, trash_original_path) VALUES (?, ?, NULL, ?, ?, 'file', ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?)`)
    .run(id, previous.owner_key, previous.name, previous.name_key, previous.size, previous.mime_type, previous.composite_hash ?? null, previous.created_at, previous.updated_at,
      id, previous.parent_id, chain.length > 0 ? `/${chain.map((entry) => entry.name).join('/')}` : '/');
  const staged = path.join(fileStoreIncoming, `${crypto.randomBytes(16).toString('hex')}.tmp`);
  try {
    // Blobs are only ever swapped by rename, never written in place, so a hard link keeps the old bytes without copying them.
    try { fs.linkSync(source, staged); } catch { fs.copyFileSync(source, staged); }
    installStoredBlob(staged, id, false);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

/**
 * What changed in the shared store; owner identifies the initiating account, told after the change committed. `previousParentId` / `previousName`: where a
 * moved or renamed entry was. Deleted entries are already gone when this is told.
 */
export type FileStoreChange = {
  owner: string;
  action: 'write' | 'rename' | 'move' | 'delete';
  entries: Array<{ id: string; kind: FileRow['kind']; name: string; parentId: string | null; previousParentId?: string | null; previousName?: string }>;
};
type FileStoreListener = (change: FileStoreChange) => void;
const changeListeners = new Set<FileStoreListener>();
/** A text write with a known writer, told after it committed: `created` when the file is new. */
export type TextWriteEvent = { owner: string; entry: StoredFileEntry; source: FileWriteSource; created: boolean };
const textWriteListeners = new Set<(event: TextWriteEvent) => void>();

/** A failing listener never fails the change itself; it is logged. */
function notifyChange(change: FileStoreChange) {
  if (change.entries.length === 0 || isChatAttachmentOwner(change.owner)) return;
  afterFileStoreCommit(() => publishChange(change));
}

function publishChange(change: FileStoreChange) {
  publishRuntimeEvent({ name: 'files.changed', topic: 'files', visibility: 'all', payload: { action: change.action, ids: change.entries.slice(0, 200).map(entry => entry.id) } });
  for (const listener of changeListeners) {
    try { listener(change); }
    catch (error) { console.warn('[file-store] Change hook failed:', error instanceof Error ? error.message : error); }
  }
}

function changedEntry(row: Pick<FileRow, 'id' | 'kind' | 'name' | 'parent_id'>, previous?: FileRow): FileStoreChange['entries'][number] {
  return { id: row.id, kind: row.kind, name: row.name, parentId: row.parent_id,
    ...(previous ? { previousParentId: previous.parent_id, previousName: previous.name } : {}) };
}

let purgeScheduled = false;
let chatAttachmentCleanup: NodeJS.Timeout | undefined;

export function stopFileStoreMaintenance(): void {
  clearInterval(chatAttachmentCleanup);
  chatAttachmentCleanup = undefined;
}

function scheduleDeletedFilePurge() {
  if (purgeScheduled) return;
  const db = getUserSettingsDb();
  purgeScheduled = true;
  setImmediate(() => {
    purgeScheduled = false;
    if (!db.open) return;
    FileStoreService.purgeDeleted(32);
  }).unref();
}

function textMimeType(name: string) {
  const extension = path.extname(name).toLowerCase();
  if (extension === '.json') return 'application/json';
  if (extension === '.md' || extension === '.markdown') return 'text/markdown';
  return 'text/plain';
}

function idsInput(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) throw new FileStoreError('1~200개 항목을 선택해줘.');
  return [...new Set(value.map((id) => parseFileId(id) as string))];
}

export const FileStoreService = {
  attachmentsForThread(threadId: number, range?: { fromId: number; untilId: number }) {
    const rows = getUserSettingsDb().prepare(`SELECT e.*, a.message_id FROM chat_file_attachments a
      JOIN stored_file_entries e ON e.id = a.file_id AND e.deleted_at IS NULL
      JOIN codex_chat_messages m ON m.id = a.message_id
      JOIN codex_chat_threads t ON t.id = m.thread_id WHERE m.thread_id = ?
      AND (e.chat_owner_key IS NULL OR e.chat_owner_key = 'chat-attachment:' || CASE WHEN t.account_id IS NULL THEN 'bootstrap' ELSE 'account:' || t.account_id END)
      ${range ? 'AND m.id BETWEEN ? AND ?' : ''} ORDER BY a.rowid`)
      .all(threadId, ...(range ? [range.fromId, range.untilId] : [])) as Array<FileRow & { message_id: number }>;
    const result = new Map<number, StoredFileEntry[]>();
    for (const row of rows) result.set(row.message_id, [...(result.get(row.message_id) ?? []), toEntry(row)]);
    return result;
  },

  get(owner: string, id: string) { return toEntry(requireRow(owner, id)); },

  folderPath(owner: string, parentId: string | null) {
    requireFolder(owner, parentId);
    return `/${ancestors(owner, parentId).map(entry => entry.name).join('/')}`;
  },

  /** Stream shared names in the unique parent/name index order, including folders. */
  childNames(owner: string, folderId: string) {
    requireFolder(owner, folderId);
    return getUserSettingsDb().prepare(`SELECT id, name, kind FROM stored_file_entries
      WHERE COALESCE(parent_id, '') = ? AND deleted_at IS NULL AND chat_owner_key IS NULL ORDER BY name_key`)
      .iterate(folderId) as Iterable<Pick<FileRow, 'id' | 'name' | 'kind'>>;
  },

  /** Count direct children of already resolved shared folders, including empty ones. */
  childCounts(entries: readonly (Pick<FileRow, 'id' | 'kind'> | null)[]) {
    const ids = new Set(entries.flatMap(entry => entry?.kind === 'folder' ? [entry.id] : []));
    if (!ids.size) return new Map<string, number>();
    const rows = getUserSettingsDb().prepare(`SELECT f.id, COUNT(c.id) AS total FROM stored_file_entries f
      LEFT JOIN stored_file_entries c ON c.parent_id = f.id AND c.deleted_at IS NULL AND c.chat_owner_key IS NULL
      WHERE f.id IN (SELECT value FROM json_each(?)) AND f.kind = 'folder' AND f.deleted_at IS NULL AND f.chat_owner_key IS NULL
      GROUP BY f.id`).all(JSON.stringify([...ids])) as Array<{ id: string; total: number }>;
    if (rows.length !== ids.size) throw new FileStoreError('파일 또는 폴더를 찾을 수 없어.', 404);
    return new Map(rows.map(row => [row.id, row.total]));
  },

  /** The files before and after `id` in its folder's listing `order` (see list), of one `kind` (see StoredFileNeighborKind) or any; folders are skipped. */
  neighbors(owner: string, id: string, order: { sort?: unknown; direction?: unknown; kind?: unknown } = {}) {
    const row = requireRow(owner, id);
    const { column, ascending } = listOrder(order);
    if (order.kind !== undefined && order.kind !== 'viewer' && order.kind !== 'document') throw new FileStoreError('잘못된 종류야. kind는 viewer·document 중 하나야.');
    const ofKind = order.kind === undefined ? '' : `AND ${order.kind === 'viewer' ? '' : 'NOT '}(${VIEWER_MEDIA_EXTENSIONS.map((extension) => `name_key LIKE '%.${extension}'`).join(' OR ')})`;
    const find = (previous: boolean) => {
      // `step` walks the sort column, `tie` the name and ID that break its ties; previous walks the listing backwards.
      const step = ascending !== previous ? '>' : '<';
      const tie = column === 'name_key' ? step : previous ? '<' : '>';
      const by = (operator: string) => (operator === '>' ? 'ASC' : 'DESC');
      const after = column === 'name_key' ? `(name_key, id) ${tie} (?, ?)` : `(${column} ${step} ? OR (${column} = ? AND (name_key, id) ${tie} (?, ?)))`;
      const found = getUserSettingsDb().prepare(`SELECT * FROM stored_file_entries
        WHERE parent_id IS ? AND kind = 'file' AND deleted_at IS NULL AND chat_owner_key IS NULL ${ofKind}
        AND ${after} ORDER BY ${column === 'name_key' ? '' : `${column} ${by(step)}, `}name_key ${by(tie)}, id ${by(tie)} LIMIT 1`)
        .get(row.parent_id, ...(column === 'name_key' ? [] : [row[column], row[column]]), row.name_key, row.id) as FileRow | undefined;
      return found ? toEntry(found) : null;
    };
    return { previous: find(true), next: find(false) };
  },

  /** `order`: see FileStoreListOrder (folders first, name and ID break ties); omitted fields keep name, ascending. */
  list(owner: string, parentId: string | null, offset = 0, limit = 100, order: { sort?: unknown; direction?: unknown } = {}): FileStoreListing {
    requireFolder(owner, parentId);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new FileStoreError('잘못된 목록 범위야.');
    const { column, ascending } = listOrder(order);
    const dir = ascending ? 'ASC' : 'DESC';
    const db = getUserSettingsDb();
    // Every order is the parent-index lookup plus one sort, the same plan as the default name order.
    const rows = db.prepare(`SELECT * FROM stored_file_entries WHERE parent_id IS ? AND deleted_at IS NULL AND chat_owner_key IS NULL
      ORDER BY kind DESC, ${column === 'name_key' ? `name_key ${dir}, id ${dir}` : `${column} ${dir}, name_key, id`} LIMIT ? OFFSET ?`).all(parentId, limit, offset) as FileRow[];
    const { total } = db.prepare('SELECT COUNT(*) AS total FROM stored_file_entries WHERE parent_id IS ? AND deleted_at IS NULL AND chat_owner_key IS NULL').get(parentId) as { total: number };
    return { entries: rows.map(toEntry), breadcrumbs: ancestors(owner, parentId), total, offset, limit };
  },

  folders(owner: string) {
    return (getUserSettingsDb().prepare(`SELECT * FROM stored_file_entries WHERE kind = 'folder' AND deleted_at IS NULL AND chat_owner_key IS NULL ORDER BY name_key, id`).all() as FileRow[]).map(toEntry);
  },

  createFolder(owner: string, parentId: string | null, value: unknown) {
    const name = normalizeName(value);
    const entry = getUserSettingsDb().transaction(() => insert(owner, parentId, name, 'folder', crypto.randomBytes(16).toString('hex'))).immediate();
    notifyChange({ owner, action: 'write', entries: [entry] });
    return entry;
  },

  /**
   * The caller owns staged files; failed transactions remove all newly allocated blobs and created folders. `paths`
   * (a folder upload, refused with `replace`): one `a/b/name.ext` per file below `parentId` (see uploadFolders); missing
   * folders are created once per call by ensureFolder. `onConflict: 'skip'` leaves out each file whose destination already
   * holds a live file (a folder there still fails the batch); the result then lists only what was created. 'rename'
   * stores it under a free name (see freeFileName).
   */
  upload(owner: string, parentId: string | null, files: Express.Multer.File[], allowAnyType = false, replace?: { id: string; source?: FileWriteSource | null }, paths?: unknown, onConflict: UploadConflict = 'fail') {
    if (replace && files.length !== 1) throw new FileStoreError('교체할 파일 하나만 선택해줘.');
    if (replace && paths !== undefined) throw new FileStoreError('교체 업로드에는 폴더 경로를 붙일 수 없어.');
    if (onConflict !== 'fail' && (replace || isChatAttachmentOwner(owner))) throw new FileStoreError('교체 업로드와 채팅 첨부는 onConflict를 쓸 수 없어.');
    const folders = paths === undefined ? null : uploadFolders(paths, files);
    ensureFileStoreDirectories();
    ensureFileOwnerDirectory(owner);
    const created: StoredFileEntry[] = [];
    // Lowercased path below parentId → folder ID (names compare as the store compares them); used inside the transaction only.
    const resolved = new Map<string, string>();
    const folderOf = (names: string[]) => {
      let folderId = parentId;
      let key = '';
      for (const name of names) {
        key += `/${name.toLowerCase()}`;
        let next = resolved.get(key);
        if (next === undefined) resolved.set(key, next = this.ensureFolder(owner, folderId, name, created).id);
        folderId = next;
      }
      return folderId;
    };
    let kept: string | null = null;
    let previousHash: string | null | undefined;
    return withFileStoreWrites(() => {
      const entries = files.flatMap((file, index) => {
        const name = uploadedName(file.originalname);
        assertFileTypeAllowed(name, allowAnyType);
        const size = fs.statSync(file.path).size;
        if (replace) {
          const previous = requireRow(owner, replace.id);
          if (previous.kind !== 'file' || previous.parent_id !== parentId || previous.name_key !== name.toLowerCase()) {
            throw new FileStoreError('파일이 옮겨졌거나 이름이 바뀌었어. 다시 열어줘.', 409);
          }
          assertUnreferenced(previous, '덮어쓸');
          // Only an earlier editable text gets a text version; media and binary bytes never do.
          if (TEXT_EXTENSIONS.has(path.extname(name).toLowerCase()) && previous.size <= MAX_TEXT_DOCUMENT_BYTES) {
            try {
              this.readEditableText(owner, previous.id);
              kept = FileStoreRevisions.keep(owner, previous, storedFilePath(owner, previous.id), replace.source ?? null);
            } catch (error) { if (!(error instanceof FileStoreError) || error.status !== 415) throw error; }
          }
          // Bytes no version keeps go to the trash first while delete protection is on.
          if (!kept && !isChatAttachmentOwner(owner) && settingsService.loadSettings().general.deleteProtection.enabled) trashReplacedBytes(owner, previous);
          // Other bytes, other media; its prompt, tags and score belong to the old one.
          previousHash = previous.composite_hash;
          getUserSettingsDb().prepare('UPDATE stored_file_entries SET size = ?, mime_type = ?, composite_hash = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
            .run(size, /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(file.mimetype) ? file.mimetype : 'application/octet-stream', previous.id);
          getUserSettingsDb().prepare("DELETE FROM search_db.search_documents WHERE source = 'file' AND source_id = ?").run(previous.id);
          installStoredBlob(file.path, previous.id, true);
          return [toEntry(requireRow(owner, previous.id))];
        }
        const folderId = folders ? folderOf(folders[index]) : parentId;
        if (onConflict === 'skip' && this.findChild(owner, folderId, name)?.kind === 'file') return [];
        const id = crypto.randomBytes(16).toString('hex');
        const entry = insert(owner, folderId, onConflict === 'rename' ? freeFileName(owner, folderId, name) : name, 'file', id, size,
          /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/.test(file.mimetype) ? file.mimetype : 'application/octet-stream');
        const target = storedFilePath(owner, id);
        // The DB ID is reserved in this transaction, and staging shares the destination volume.
        if (fs.existsSync(target)) throw new FileStoreError('파일 저장 ID가 충돌했어. 다시 시도해줘.', 409);
        installStoredBlob(file.path, id, false);
        return [entry];
      });
      if (replace) {
        FileStoreRevisions.setWriter(replace.id, replace.source ?? null);
        if (kept) FileStoreRevisions.trim(replace.id);
        afterFileStoreCommit(() => fs.rmSync(fileStoreThumbnailPath(replace.id), { force: true }));
        const replacedHash = previousHash;
        if (replacedHash) afterFileStoreCommit(() => schedulePruneUnheldMediaItems([replacedHash]));
      }
      notifyChange({ owner, action: 'write', entries: [...created, ...entries].map((entry) => ({ id: entry.id, kind: entry.kind, name: entry.name, parentId: entry.parentId })) });
      return entries;
    });
  },

  /** Renaming is the other way a restricted extension could appear, so files obey the same type policy as uploads. */
  rename(owner: string, id: string, value: unknown, allowAnyType = false) {
    const name = normalizeName(value);
    const [previous, current] = getUserSettingsDb().transaction(() => {
      const row = requireRow(owner, id);
      if (row.kind === 'file' && name.toLowerCase() !== row.name_key) assertFileTypeAllowed(name, allowAnyType);
      assertUnique(owner, row.parent_id, name, id);
      getUserSettingsDb().prepare('UPDATE stored_file_entries SET name = ?, name_key = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(name, name.toLowerCase(), id);
      // The extension decides whether the text is searchable; a same-second rename would look unchanged to the cache.
      getUserSettingsDb().prepare("DELETE FROM search_db.search_documents WHERE source = 'file' AND source_id = ?").run(id);
      return [row, requireRow(owner, id)];
    }).immediate();
    notifyChange({ owner, action: 'rename', entries: [changedEntry(current, previous)] });
    return toEntry(current);
  },

  move(owner: string, value: unknown, parentId: string | null, rename?: { id: string; name: string }) {
    const ids = idsInput(value);
    const db = getUserSettingsDb();
    const moved = db.transaction(() => {
      requireFolder(owner, parentId);
      const destinationAncestors = ancestors(owner, parentId);
      const rows = ids.map((id) => requireRow(owner, id));
      const folderIds = new Set(rows.filter((row) => row.kind === 'folder').map((row) => row.id));
      if (destinationAncestors.some((entry) => folderIds.has(entry.id))) throw new FileStoreError('폴더를 자기 자신이나 하위 폴더로 옮길 수 없어.');
      // Only a selected folder can carry other entries with it. Siblings share the same answer before any row moves.
      const nestedParents = new Map<string, boolean>();
      const roots = folderIds.size === 0 ? rows : rows.filter(({ parent_id }) => {
        if (parent_id === null) return true;
        if (!nestedParents.has(parent_id)) nestedParents.set(parent_id, folderIds.has(parent_id) || ancestors(owner, parent_id).some((entry) => folderIds.has(entry.id)));
        return !nestedParents.get(parent_id);
      });
      const subtreeDepth = folderIds.size ? db.prepare(`WITH RECURSIVE tree(id, depth) AS (
        SELECT id, 1 FROM stored_file_entries WHERE id = ? UNION ALL
        SELECT e.id, tree.depth + 1 FROM stored_file_entries e JOIN tree ON e.parent_id = tree.id WHERE e.deleted_at IS NULL
      ) SELECT MAX(depth) AS depth FROM tree`) : null;
      const update = db.prepare('UPDATE stored_file_entries SET parent_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?');
      return roots.map(row => {
        const depth = row.kind === 'folder' && subtreeDepth ? (subtreeDepth.get(row.id) as { depth: number }).depth : 1;
        if (destinationAncestors.length + depth > MAX_DEPTH) throw new FileStoreError('폴더는 최대 64단계까지 이동할 수 있어.');
        const name = rename?.id === row.id ? normalizeName(rename.name) : row.name;
        assertUnique(owner, parentId, name, row.id);
        if (name === row.name) update.run(parentId, row.id);
        else {
          if (row.kind === 'file' && name.toLowerCase() !== row.name_key) assertFileTypeAllowed(name, false);
          db.prepare('UPDATE stored_file_entries SET parent_id = ?, name = ?, name_key = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(parentId, name, name.toLowerCase(), row.id);
          db.prepare("DELETE FROM search_db.search_documents WHERE source = 'file' AND source_id = ?").run(row.id);
        }
        return changedEntry({ ...row, name, parent_id: parentId }, row);
      });
    }).immediate();
    notifyChange({ owner, action: 'move', entries: moved });
    if (rename) notifyChange({ owner, action: 'rename', entries: moved.filter(entry => entry.previousName !== entry.name) });
  },

  /**
   * Delete files and folders (with everything inside each folder, unless `emptyFoldersOnly` is set).
   * With `trash: true`, items stay in the file-store trash for restore/purge instead of purging blobs immediately.
   * Protected references (chat attachments, posts, RefMod, art styles) refuse the whole batch atomically; `refuseLinked`
   * (a person's or the assistant's delete) also refuses what chats, profiles and lorebooks use (see assertNoneLinked).
   */
  delete(owner: string, value: unknown, options: { emptyFoldersOnly?: boolean; silent?: boolean; trash?: boolean; refuseLinked?: boolean } = {}): FileStoreDeleteResult {
    const ids = idsInput(value);
    const useTrash = options.trash === true && !isChatAttachmentOwner(owner);
    const db = getUserSettingsDb();
    const result = db.transaction(() => {
      const roots = ids.map((id) => requireRow(owner, id));
      if (options.emptyFoldersOnly) {
        for (const row of roots) {
          if (row.kind === 'folder' && db.prepare('SELECT 1 FROM stored_file_entries WHERE parent_id = ? AND deleted_at IS NULL').get(row.id)) {
            throw new FileStoreError('폴더를 비운 다음 삭제해줘.', 409);
          }
        }
      }
      if (useTrash) {
        // Deduplicate overlapping selections (e.g. a folder and its child) so each deleted subtree becomes one trash item.
        const folderIds = new Set(roots.filter((row) => row.kind === 'folder').map((row) => row.id));
        const nestedParents = new Map<string, boolean>();
        const topRoots = folderIds.size === 0 ? roots : roots.filter(({ parent_id }) => {
          if (parent_id === null) return true;
          if (!nestedParents.has(parent_id)) {
            nestedParents.set(parent_id, folderIds.has(parent_id) || ancestors(owner, parent_id).some((entry) => folderIds.has(entry.id)));
          }
          return !nestedParents.get(parent_id);
        });
        const subtreeQuery = db.prepare(`WITH RECURSIVE tree(id) AS (
          SELECT ?
          UNION
          SELECT e.id FROM stored_file_entries e JOIN tree ON e.parent_id = tree.id
          WHERE e.deleted_at IS NULL AND e.chat_owner_key IS NULL
        ) SELECT s.id, s.kind, s.name, s.parent_id FROM stored_file_entries s JOIN tree ON s.id = tree.id`);
        const groups = topRoots.map((root) => {
          const chain = ancestors(owner, root.parent_id);
          const originalPath = chain.length > 0 ? `/${chain.map((entry) => entry.name).join('/')}` : '/';
          const members = root.kind === 'folder' && !options.emptyFoldersOnly
            ? subtreeQuery.all(root.id) as Array<Pick<FileRow, 'id' | 'kind' | 'name' | 'parent_id'>>
            : [root];
          return { root, originalPath, members };
        });
        const allRows = groups.flatMap((group) => group.members);
        if (options.refuseLinked) assertNoneLinked(owner, allRows);
        assertNoneReferenced(allRows);
        const now = (db.prepare('SELECT CURRENT_TIMESTAMP AS now').get() as { now: string }).now;
        const markMembers = db.prepare('UPDATE stored_file_entries SET deleted_at = ?, trash_root_id = ? WHERE id IN (SELECT value FROM json_each(?))');
        // Detach the trashed root from its former parent so deleting/purging that parent later never hits parent_id RESTRICT.
        const detachRoot = db.prepare('UPDATE stored_file_entries SET parent_id = NULL, trash_original_parent_id = ?, trash_original_path = ? WHERE id = ?');
        for (const group of groups) {
          markMembers.run(now, group.root.id, JSON.stringify(group.members.map((row) => row.id)));
          detachRoot.run(group.root.parent_id, group.originalPath, group.root.id);
        }
        return { rows: allRows, trashedIds: topRoots.map((row) => row.id) };
      }

      let rows: Array<Pick<FileRow, 'id' | 'kind' | 'name' | 'parent_id'>>;
      if (options.emptyFoldersOnly) {
        rows = roots;
      } else if (roots.some((row) => row.kind === 'folder')) {
        // UNION deduplicates overlapping selections (e.g. a folder and its child) and stops on any cycle.
        rows = db.prepare(`WITH RECURSIVE tree(id) AS (
          SELECT value FROM json_each(?)
          UNION
          SELECT e.id FROM stored_file_entries e JOIN tree ON e.parent_id = tree.id
          WHERE e.deleted_at IS NULL AND e.chat_owner_key IS NULL
        ) SELECT s.id, s.kind, s.name, s.parent_id FROM stored_file_entries s JOIN tree ON s.id = tree.id`)
          .all(JSON.stringify(ids)) as Array<Pick<FileRow, 'id' | 'kind' | 'name' | 'parent_id'>>;
      } else {
        rows = roots;
      }
      if (options.refuseLinked) assertNoneLinked(owner, rows);
      assertNoneReferenced(rows);
      db.prepare('UPDATE stored_file_entries SET deleted_at = CURRENT_TIMESTAMP, trash_root_id = NULL, trash_original_parent_id = NULL, trash_original_path = NULL WHERE id IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(rows.map((row) => row.id)));
      return { rows, trashedIds: [] as string[] };
    }).immediate();
    if (!useTrash) {
      // Tombstones hide deleted trees immediately; purge small deletes inline and drain larger trees in batches.
      afterFileStoreCommit(result.rows.length <= 32 ? () => this.purgeDeleted(32) : scheduleDeletedFilePurge);
    }
    if (!options.silent) notifyChange({ owner, action: 'delete', entries: result.rows.map((row) => changedEntry(row)) });
    return { deleted: result.rows.length, trashed: useTrash, trashedIds: result.trashedIds };
  },

  /** Top-level items in the shared file-store trash, newest deleted first. */
  listTrash(_owner: string, offset = 0, limit = 100): FileStoreTrashListing {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new FileStoreError('잘못된 목록 범위야.');
    const db = getUserSettingsDb();
    const roots = db.prepare(`SELECT id, name, kind, mime_type, size, trash_original_parent_id, trash_original_path, deleted_at
      FROM stored_file_entries
      WHERE trash_root_id = id AND deleted_at IS NOT NULL AND chat_owner_key IS NULL
      ORDER BY deleted_at DESC, id DESC LIMIT ? OFFSET ?`).all(limit, offset) as Array<Pick<FileRow, 'id' | 'name' | 'kind' | 'mime_type' | 'size' | 'trash_original_parent_id' | 'trash_original_path'> & { deleted_at: string }>;
    const { total } = db.prepare('SELECT COUNT(*) AS total FROM stored_file_entries WHERE trash_root_id = id AND deleted_at IS NOT NULL AND chat_owner_key IS NULL').get() as { total: number };
    const folderIds = roots.filter((row) => row.kind === 'folder').map((row) => row.id);
    const stats = new Map<string, { itemCount: number; totalSize: number }>();
    if (folderIds.length > 0) {
      const summaries = db.prepare(`SELECT trash_root_id AS root_id, COUNT(*) - 1 AS item_count, COALESCE(SUM(CASE WHEN kind = 'file' THEN size ELSE 0 END), 0) AS total_size
        FROM stored_file_entries WHERE trash_root_id IN (SELECT value FROM json_each(?)) GROUP BY trash_root_id`).all(JSON.stringify(folderIds)) as Array<{ root_id: string; item_count: number; total_size: number }>;
      for (const row of summaries) stats.set(row.root_id, { itemCount: row.item_count, totalSize: row.total_size });
    }
    const entries: StoredFileTrashEntry[] = roots.map((row) => {
      const summary = stats.get(row.id);
      return {
        id: row.id,
        name: row.name,
        kind: row.kind,
        mimeType: row.mime_type,
        size: row.kind === 'folder' ? (summary?.totalSize ?? 0) : row.size,
        itemCount: row.kind === 'folder' ? (summary?.itemCount ?? 0) : 0,
        originalParentId: row.trash_original_parent_id ?? null,
        originalPath: row.trash_original_path ?? '/',
        deletedAt: utcTimestamp(row.deleted_at),
      };
    });
    return { entries, total, offset, limit };
  },

  /** Resolve a top-level trashed shared file for trash preview/download/thumbnail. */
  resolveTrashedFile(owner: string, id: string) {
    parseFileId(id);
    const row = getUserSettingsDb().prepare(`SELECT * FROM stored_file_entries
      WHERE id = ? AND trash_root_id = id AND deleted_at IS NOT NULL AND chat_owner_key IS NULL`).get(id) as FileRow | undefined;
    if (!row) throw new FileStoreError('휴지통에서 파일을 찾을 수 없어.', 404);
    if (row.kind !== 'file') throw new FileStoreError('파일을 선택해줘.');
    ensureFileStoreDirectories();
    const filePath = storedFilePath(owner, row.id);
    if (!fs.existsSync(filePath)) throw new FileStoreError('원본 파일을 찾을 수 없어.', 404);
    return { entry: toEntry(row), filePath };
  },

  /**
   * Restore top-level trashed items back to their original folder (or the store root when that folder is gone).
   * Name collisions fail the item with `code: 'conflict'`, or pick a free ` (복원 N)` name when `conflict === 'rename'`.
   */
  restoreTrash(owner: string, value: unknown, conflict: 'fail' | 'rename' = 'fail'): FileStoreTrashBatchResult {
    const ids = idsInput(value);
    const db = getUserSettingsDb();
    const result: FileStoreTrashBatchResult = { done: [], failed: [] };
    const restoredAll: Array<Pick<FileRow, 'id' | 'kind' | 'name' | 'parent_id'>> = [];
    const subtreeDepth = db.prepare(`WITH RECURSIVE tree(id, depth) AS (
      SELECT ?, 1 UNION ALL
      SELECT e.id, tree.depth + 1 FROM stored_file_entries e JOIN tree ON e.parent_id = tree.id WHERE e.trash_root_id = ? AND tree.depth < ${MAX_DEPTH + 1}
    ) SELECT MAX(depth) AS depth FROM tree`);

    for (const id of ids) {
      try {
        const restored = db.transaction(() => {
          const root = db.prepare(`SELECT * FROM stored_file_entries
            WHERE id = ? AND trash_root_id = id AND deleted_at IS NOT NULL AND chat_owner_key IS NULL`).get(id) as FileRow | undefined;
          if (!root) return { ok: false as const, error: '휴지통에서 항목을 찾을 수 없어.', code: 'not-found' as const };
          const originalParent = root.trash_original_parent_id ?? null;
          const parentLive = originalParent !== null && Boolean(db.prepare(`SELECT 1 FROM stored_file_entries
            WHERE id = ? AND kind = 'folder' AND deleted_at IS NULL AND chat_owner_key IS NULL`).get(originalParent));
          const targetParentId = parentLive ? originalParent : null;
          const restoredToRoot = originalParent !== null && !parentLive;
          const depth = root.kind === 'folder' ? ((subtreeDepth.get(root.id, root.id) as { depth: number } | undefined)?.depth ?? 1) : 1;
          if (ancestors(owner, targetParentId).length + depth > MAX_DEPTH) {
            return { ok: false as const, error: '폴더가 최대 64단계를 넘어 복원할 수 없어.', code: 'depth-limit' as const };
          }
          let name = root.name;
          if (this.findChild(owner, targetParentId, name)) {
            if (conflict !== 'rename') return { ok: false as const, error: '원래 위치에 같은 이름의 항목이 있어.', code: 'conflict' as const };
            name = freeSiblingName(owner, targetParentId, name, root.kind, (n) => ` (복원 ${n})`);
          }
          const members = db.prepare('SELECT id, kind, name, parent_id FROM stored_file_entries WHERE trash_root_id = ?').all(root.id) as Array<Pick<FileRow, 'id' | 'kind' | 'name' | 'parent_id'>>;
          db.prepare(`UPDATE stored_file_entries
            SET parent_id = ?, name = ?, name_key = ?, deleted_at = NULL, trash_root_id = NULL, trash_original_parent_id = NULL, trash_original_path = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`).run(targetParentId, name, name.toLowerCase(), root.id);
          db.prepare('UPDATE stored_file_entries SET deleted_at = NULL, trash_root_id = NULL WHERE trash_root_id = ?').run(root.id);
          const entries = members.map((member) => (member.id === root.id ? { ...member, name, parent_id: targetParentId } : member));
          return { ok: true as const, done: { id: root.id, name, parentId: targetParentId, ...(restoredToRoot ? { restoredToRoot: true } : {}) }, entries };
        }).immediate();
        if (!restored.ok) {
          result.failed.push({ id, error: restored.error, code: restored.code });
        } else {
          result.done.push(restored.done);
          restoredAll.push(...restored.entries);
        }
      } catch (error) {
        result.failed.push({ id, error: error instanceof Error ? error.message : '복원하지 못했어.' });
      }
    }
    if (restoredAll.length > 0) {
      notifyChange({ owner, action: 'write', entries: restoredAll.map((row) => changedEntry(row)) });
    }
    return result;
  },

  /** Permanently delete selected top-level items from the file-store trash. */
  deleteTrashPermanently(owner: string, value: unknown): { deleted: number; failed: Array<{ id: string; error: string }> } {
    const ids = idsInput(value);
    const db = getUserSettingsDb();
    const failed: Array<{ id: string; error: string }> = [];
    const removedIds: string[] = [];
    const count = db.transaction(() => {
      let total = 0;
      const findRoot = db.prepare('SELECT id FROM stored_file_entries WHERE id = ? AND trash_root_id = id AND deleted_at IS NOT NULL AND chat_owner_key IS NULL');
      const unmark = db.prepare('UPDATE stored_file_entries SET trash_root_id = NULL, trash_original_parent_id = NULL, trash_original_path = NULL WHERE trash_root_id = ?');
      for (const id of ids) {
        if (!findRoot.get(id)) {
          failed.push({ id, error: '휴지통에서 항목을 찾을 수 없어.' });
          continue;
        }
        total += unmark.run(id).changes;
        removedIds.push(id);
      }
      return total;
    }).immediate();
    if (count > 0) {
      afterFileStoreCommit(count <= 32 ? () => this.purgeDeleted(32) : scheduleDeletedFilePurge);
      afterFileStoreCommit(() => publishRuntimeEvent({ name: 'files.changed', topic: 'files', visibility: 'all', payload: { action: 'delete', ids: removedIds.slice(0, 200) } }));
    }
    return { deleted: count, failed };
  },

  /** Permanently delete every item currently in the shared file-store trash. */
  emptyTrash(_owner: string): { deletedRoots: number; deletedEntries: number } {
    const db = getUserSettingsDb();
    const summary = db.transaction(() => {
      const counts = db.prepare(`SELECT
        COALESCE(SUM(CASE WHEN trash_root_id = id THEN 1 ELSE 0 END), 0) AS roots,
        COUNT(*) AS entries
        FROM stored_file_entries WHERE trash_root_id IS NOT NULL AND deleted_at IS NOT NULL AND chat_owner_key IS NULL`).get() as { roots: number; entries: number };
      if (counts.entries > 0) {
        db.prepare(`UPDATE stored_file_entries
          SET trash_root_id = NULL, trash_original_parent_id = NULL, trash_original_path = NULL
          WHERE trash_root_id IS NOT NULL AND deleted_at IS NOT NULL AND chat_owner_key IS NULL`).run();
      }
      return { deletedRoots: counts.roots, deletedEntries: counts.entries };
    }).immediate();
    if (summary.deletedEntries > 0) {
      afterFileStoreCommit(scheduleDeletedFilePurge);
      afterFileStoreCommit(() => publishRuntimeEvent({ name: 'files.changed', topic: 'files', visibility: 'all', payload: { action: 'delete', ids: [] } }));
    }
    return summary;
  },

  /** Permanently purge file-store trash items deleted more than `retentionDays` ago. */
  purgeExpiredTrash(retentionDays: number, now = new Date()): { trashedRoots: number; deletedEntries: number; deletedBytes: number } {
    if (!Number.isInteger(retentionDays) || retentionDays <= 0) return { trashedRoots: 0, deletedEntries: 0, deletedBytes: 0 };
    const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const db = getUserSettingsDb();
    const summary = db.transaction(() => {
      const expired = db.prepare(`SELECT id FROM stored_file_entries
        WHERE trash_root_id = id AND deleted_at IS NOT NULL AND chat_owner_key IS NULL AND deleted_at < ?`).all(cutoff) as Array<{ id: string }>;
      if (expired.length === 0) return { trashedRoots: 0, deletedEntries: 0, deletedBytes: 0 };
      const rootIds = JSON.stringify(expired.map((row) => row.id));
      const stats = db.prepare(`SELECT COUNT(*) AS entries, COALESCE(SUM(CASE WHEN kind = 'file' THEN size ELSE 0 END), 0) AS bytes
        FROM stored_file_entries WHERE trash_root_id IN (SELECT value FROM json_each(?))`).get(rootIds) as { entries: number; bytes: number };
      db.prepare(`UPDATE stored_file_entries
        SET trash_root_id = NULL, trash_original_parent_id = NULL, trash_original_path = NULL
        WHERE trash_root_id IN (SELECT value FROM json_each(?))`).run(rootIds);
      return { trashedRoots: expired.length, deletedEntries: stats.entries, deletedBytes: stats.bytes };
    }).immediate();
    if (summary.deletedEntries > 0) {
      afterFileStoreCommit(scheduleDeletedFilePurge);
      afterFileStoreCommit(() => publishRuntimeEvent({ name: 'files.changed', topic: 'files', visibility: 'all', payload: { action: 'delete', ids: [] } }));
    }
    return summary;
  },

  /** Listen to writes, renames, moves and deletes (see FileStoreChange). Returns the unsubscribe. */
  onChange(listener: FileStoreListener) {
    changeListeners.add(listener);
    return () => { changeListeners.delete(listener); };
  },

  /** The live entry named `name` directly under `parentId`, or null. */
  findChild(owner: string, parentId: string | null, name: string): StoredFileEntry | null {
    // Written as idx_stored_files_shared_name's expression so the lookup uses that index.
    const row = getUserSettingsDb().prepare("SELECT * FROM stored_file_entries WHERE COALESCE(parent_id, '') = ? AND name_key = ? AND deleted_at IS NULL AND chat_owner_key IS NULL")
      .get(parentId ?? '', name.normalize('NFC').toLowerCase()) as FileRow | undefined;
    return row ? toEntry(row) : null;
  },

  /**
   * Before a folder upload (see upload's `paths`; read only): indexes into `paths` whose destination below `parentId`
   * already holds a live file (`existing`), and those that cannot be uploaded there (`invalid`: a bad path, too deep,
   * or a file where a folder must be or a folder where the file goes).
   */
  existingUploadPaths(owner: string, parentId: string | null, paths: unknown): { existing: number[]; invalid: number[] } {
    if (!Array.isArray(paths) || paths.length > MAX_UPLOAD_PATH_CHECKS) throw new FileStoreError(`확인할 경로는 ${MAX_UPLOAD_PATH_CHECKS}개까지 배열로 보내줘.`);
    requireFolder(owner, parentId);
    const room = MAX_DEPTH - ancestors(owner, parentId).length;
    // Lowercased path below parentId → the live entry there (null: none); paths share their folders.
    const seen = new Map<string, StoredFileEntry | null>();
    const existing: number[] = [];
    const invalid: number[] = [];
    paths.forEach((item, index) => {
      let names: string[];
      try { names = uploadPathNames(item); }
      catch (error) {
        if (!(error instanceof FileStoreError)) throw error;
        invalid.push(index);
        return;
      }
      if (names.length - 1 >= room) { invalid.push(index); return; }
      let at = parentId;
      let key = '';
      for (const [depth, name] of names.entries()) {
        key += `/${name.toLowerCase()}`;
        let child = seen.get(key);
        if (child === undefined) seen.set(key, child = this.findChild(owner, at, name));
        if (child === null) return;
        const last = depth === names.length - 1;
        if (child.kind !== (last ? 'file' : 'folder')) { invalid.push(index); return; }
        if (last) existing.push(index);
        else at = child.id;
      }
    });
    return { existing, invalid };
  },

  /** The folder `name` under `parentId`, created when missing (and then added to `created`). A file of that name is a conflict. */
  ensureFolder(owner: string, parentId: string | null, value: unknown, created?: StoredFileEntry[]): StoredFileEntry {
    const name = normalizeName(value);
    return getUserSettingsDb().transaction(() => {
      const existing = this.findChild(owner, parentId, name);
      if (existing && existing.kind !== 'folder') throw new FileStoreError(`같은 이름의 항목이 있어: ${name}`, 409);
      if (existing) return existing;
      const entry = insert(owner, parentId, name, 'folder', crypto.randomBytes(16).toString('hex'));
      created?.push(entry);
      return entry;
    }).immediate();
  },

  /**
   * Create a UTF-8 text file, or replace one in place: the blob is swapped in one rename and the id stays, so links
   * by id survive, and the text it had is kept as a version (see TextWriteRecord). `silent` keeps the change listeners
   * out (the caller already accounts for it). `create` refuses a name that is taken; `replaceId` refuses anything but
   * that file still being there.
   */
  writeText(owner: string, parentId: string | null, value: unknown, text: string, options: { silent?: boolean; create?: boolean; replaceId?: string } & TextWriteRecord = {}): StoredFileEntry {
    const name = normalizeName(value);
    if (!TEXT_EXTENSIONS.has(path.extname(name).toLowerCase())) throw new FileStoreError('텍스트 파일만 쓸 수 있어.', 415);
    ensureFileStoreDirectories();
    ensureFileOwnerDirectory(owner);
    const data = Buffer.from(text, 'utf8');
    const staged = path.join(fileStoreIncoming, `${crypto.randomBytes(16).toString('hex')}.tmp`);
    try {
      fs.writeFileSync(staged, data);
      return withFileStoreWrites(() => {
        const existing = this.findChild(owner, parentId, name);
        if (existing && (existing.kind !== 'file' || options.create)) throw new FileStoreError(`같은 이름의 항목이 있어: ${name}`, 409);
        if (options.replaceId !== undefined && existing?.id !== options.replaceId) throw new FileStoreError('파일이 옮겨졌거나 이름이 바뀌었어. 다시 열어줘.', 409);
        if (options.expectedRevision !== undefined && (!existing || options.expectedRevision !== statRevision(fs.statSync(storedFilePath(owner, existing.id), { bigint: true })))) {
          throw new FileStoreError('다른 곳에서 파일이 변경됐어. 초안을 보관하고 최신 파일을 다시 열어줘.', 409);
        }
        const id = existing?.id ?? crypto.randomBytes(16).toString('hex');
        const previousHash = existing && requireRow(owner, id).composite_hash;
        if (existing) {
          assertNotOwnedCopy(existing, '덮어쓸');
          if (options.history !== false) {
            if (FileStoreRevisions.keep(owner, requireRow(owner, id), storedFilePath(owner, id), options.source ?? null)) FileStoreRevisions.trim(id);
            // Too large for a version: keep the bytes in the trash instead while delete protection is on.
            else if (!isChatAttachmentOwner(owner) && settingsService.loadSettings().general.deleteProtection.enabled) trashReplacedBytes(owner, requireRow(owner, id));
          }
          getUserSettingsDb().prepare('UPDATE stored_file_entries SET size = ?, mime_type = ?, composite_hash = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(data.length, textMimeType(name), id);
          // A rewrite in the same second at the same size would look unchanged to the search cache.
          getUserSettingsDb().prepare("DELETE FROM search_db.search_documents WHERE source = 'file' AND source_id = ?").run(id);
        } else {
          insert(owner, parentId, name, 'file', id, data.length, textMimeType(name));
        }
        const target = installStoredBlob(staged, id, Boolean(existing));
        const revision = statRevision(fs.statSync(target, { bigint: true }));
        const row = requireRow(owner, id);
        FileStoreRevisions.setWriter(id, options.source ?? null);
        afterFileStoreCommit(() => fs.rmSync(fileStoreThumbnailPath(id), { force: true }));
        if (previousHash) afterFileStoreCommit(() => schedulePruneUnheldMediaItems([previousHash]));
        if (!options.silent) notifyChange({ owner, action: 'write', entries: [changedEntry(row)] });
        if (options.source) {
          const event = { owner, entry: toEntry(row), source: options.source, created: !existing };
          afterFileStoreCommit(() => {
            for (const listener of textWriteListeners) {
              try { listener(event); }
              catch (error) { console.warn('[file-store] Text write hook failed:', error instanceof Error ? error.message : error); }
            }
          });
        }
        return { ...toEntry(row), revision };
      });
    } finally {
      fs.rmSync(staged, { force: true });
    }
  },

  /** Listen to text writes whose writer is known (see TextWriteEvent). Returns the unsubscribe. */
  onTextWrite(listener: (event: TextWriteEvent) => void) {
    textWriteListeners.add(listener);
    return () => { textWriteListeners.delete(listener); };
  },

  /** Put an earlier version's text back (the current text becomes a version itself, so a restore can be undone). */
  restoreRevision(owner: string, id: string, revisionId: string, source: FileWriteSource | null = null): StoredFileEntry {
    return withFileStoreWrites(() => {
      const row = requireRow(owner, id);
      const text = FileStoreRevisions.readText(owner, id, revisionId);
      if (text === null) throw new FileStoreError('그 버전을 찾을 수 없어.', 404);
      return this.writeText(owner, row.parent_id, row.name, text, { replaceId: row.id, source: { ...(source ?? {}), via: 'restore' } });
    });
  },

  /** Replace the text of an existing text file in place (the editor's save). */
  updateText(owner: string, id: string, text: string, record: TextWriteRecord = {}): StoredFileEntry {
    const row = requireRow(owner, id);
    if (row.kind !== 'file') throw new FileStoreError('파일을 선택해줘.');
    return this.writeText(owner, row.parent_id, row.name, text, { replaceId: row.id, ...record });
  },

  /** One bounded editor snapshot: text and revision always come from the same open file. */
  readEditableText(owner: string, id: string): { text: string; revision: string } {
    const { entry, filePath } = this.resolveFile(owner, id);
    if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) throw new FileStoreError('텍스트 파일만 고칠 수 있어.', 415);
    const fd = fs.openSync(filePath, 'r');
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      if (stat.size > BigInt(MAX_TEXT_DOCUMENT_BYTES)) throw new FileStoreError('2MB가 넘는 파일은 고칠 수 없어.', 413);
      const data = fs.readFileSync(fd);
      if (data.includes(0)) throw new FileStoreError('바이너리 파일은 텍스트로 고칠 수 없어.', 415);
      try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), revision: statRevision(stat) }; }
      catch { throw new FileStoreError('UTF-8 텍스트 파일만 고칠 수 있어.', 415); }
    } finally { fs.closeSync(fd); }
  },

  /**
   * Read the recovered original under the writer lock, so another process's unfinished bytes never enter an edit.
   */
  editText(owner: string, id: string, transform: (text: string) => string, record: TextWriteRecord = {}): StoredFileEntry {
    return withFileStoreWrites(() => {
      const { entry, filePath } = this.resolveFile(owner, id);
      if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) throw new FileStoreError('텍스트 파일만 고칠 수 있어.', 415);
      if (entry.size > MAX_TEXT_DOCUMENT_BYTES) throw new FileStoreError('2MB가 넘는 파일은 고칠 수 없어.', 413);
      const data = fs.readFileSync(filePath);
      if (data.includes(0)) throw new FileStoreError('바이너리 파일은 텍스트로 고칠 수 없어.', 415);
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
      catch { throw new FileStoreError('UTF-8로 저장한 텍스트 파일만 고칠 수 있어.', 415); }
      const next = transform(text);
      if (Buffer.byteLength(next, 'utf8') > MAX_TEXT_DOCUMENT_BYTES) throw new FileStoreError('문서는 2MB까지 저장할 수 있어.', 413);
      return this.updateText(owner, id, next, record);
    });
  },

  /**
   * A copy of one of the owner's files as a new file `name` under `parentId` (a new id; the name must be free). The
   * blob is in place when this returns and follows the enclosing file-store transaction on rollback.
   */
  copyFile(owner: string, fileId: string, parentId: string | null, value: unknown, options: { silent?: boolean } = {}): StoredFileEntry {
    const name = normalizeName(value);
    ensureFileStoreDirectories();
    ensureFileOwnerDirectory(owner);
    const staged = path.join(fileStoreIncoming, `${crypto.randomBytes(16).toString('hex')}.tmp`);
    try {
      return withFileStoreWrites(() => {
        const source = requireRow(owner, fileId);
        if (source.kind !== 'file') throw new FileStoreError('파일을 선택해줘.');
        fs.copyFileSync(storedFilePath(owner, source.id), staged);
        const id = crypto.randomBytes(16).toString('hex');
        insert(owner, parentId, name, 'file', id, source.size, source.mime_type);
        installStoredBlob(staged, id, false);
        const row = requireRow(owner, id);
        if (!options.silent) notifyChange({ owner, action: 'write', entries: [changedEntry(row)] });
        return toEntry(row);
      });
    } finally {
      fs.rmSync(staged, { force: true });
    }
  },

  /** A folder and everything under it (into the trash with `trash`). Protected references are refused, as with delete. */
  deleteTree(owner: string, folderId: string, options: { silent?: boolean; trash?: boolean } = {}) {
    if (requireRow(owner, folderId).kind !== 'folder') throw new FileStoreError('대상은 폴더여야 해.');
    return this.delete(owner, [folderId], options);
  },

  /** `a/b/c`: the names from below `ancestorId` down to `id`, or null when `id` is not (live) inside that folder. */
  relativePath(owner: string, ancestorId: string, id: string): string | null {
    const lookup = getUserSettingsDb().prepare('SELECT parent_id, name FROM stored_file_entries WHERE id = ? AND deleted_at IS NULL AND chat_owner_key IS NULL');
    const names: string[] = [];
    let current: string | null = id;
    while (current !== null && current !== ancestorId) {
      if (names.length >= MAX_DEPTH) return null;
      const row = lookup.get(current) as { parent_id: string | null; name: string } | undefined;
      if (!row) return null;
      names.unshift(row.name);
      current = row.parent_id;
    }
    return current === ancestorId && names.length > 0 ? names.join('/') : null;
  },

  /** The live entry at `a/b/c` below `folderId` (names compared as the store does, case-insensitive), or null. */
  resolvePath(owner: string, folderId: string, relative: string): StoredFileEntry | null {
    let entry: StoredFileEntry | null = null;
    let parentId: string | null = folderId;
    for (const segment of relative.split('/')) {
      if (parentId === null || !segment) return null;
      entry = this.findChild(owner, parentId, segment);
      if (!entry) return null;
      parentId = entry.kind === 'folder' ? entry.id : null;
    }
    return entry;
  },

  /** Tombstones make interrupted filesystem deletion retryable without reviving a half-deleted file. */
  purgeDeleted(limit = 200) {
    const db = getUserSettingsDb();
    if (db.inTransaction) { scheduleDeletedFilePurge(); return 0; }
    db.prepare(`UPDATE stored_file_entries SET deleted_at = CURRENT_TIMESTAMP
      WHERE chat_owner_key IS NOT NULL AND deleted_at IS NULL AND created_at < datetime('now', '-1 day')
      AND NOT EXISTS (SELECT 1 FROM chat_file_attachments a WHERE a.file_id = stored_file_entries.id)`).run();
    // Settle a dead writer before removing committed tombstones; a later replay must not resurrect their bytes.
    const removedHashes: string[] = [];
    const removed = withFileStoreWrites(() => {
      const rows = db.prepare(`SELECT id, kind, owner_key, composite_hash FROM stored_file_entries e WHERE deleted_at IS NOT NULL AND trash_root_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM stored_file_entries child WHERE child.parent_id=e.id) LIMIT ?`).all(limit) as Array<{ id: string; kind: string; owner_key: string; composite_hash: string | null }>;
      let count = 0;
      for (const row of rows) {
        try {
          if (row.kind === 'file') {
            fs.rmSync(storedFilePath(row.owner_key, row.id), { force: true });
            fs.rmSync(fileStoreThumbnailPath(row.id), { force: true });
            FileStoreRevisions.purge(row.owner_key, row.id);
          }
          const { changes } = db.prepare('DELETE FROM stored_file_entries WHERE id = ? AND deleted_at IS NOT NULL AND trash_root_id IS NULL AND NOT EXISTS (SELECT 1 FROM stored_file_entries WHERE parent_id = ?)').run(row.id, row.id);
          count += changes;
          if (changes > 0 && row.composite_hash) removedHashes.push(row.composite_hash);
          if (row.kind === 'folder') db.prepare('DELETE FROM stored_audio_mounts WHERE folder_id = ?').run(row.id);
          db.prepare("DELETE FROM search_db.search_documents WHERE source = 'file' AND source_id = ?").run(row.id);
        } catch (error) {
          console.warn('[file-store] Deletion will retry:', row.id, error instanceof Error ? error.message : error);
        }
      }
      return count;
    });
    if (removed > 0) {
      if (removedHashes.length > 0) schedulePruneUnheldMediaItems(removedHashes);
      scheduleDeletedFilePurge();
    }
    return removed;
  },

  resolveFile(owner: string, id: string) {
    const entry = this.get(owner, id);
    if (entry.kind !== 'file') throw new FileStoreError('파일을 선택해줘.');
    ensureFileStoreDirectories();
    const filePath = storedFilePath(owner, id);
    if (!fs.existsSync(filePath)) throw new FileStoreError('원본 파일을 찾을 수 없어.', 404);
    return { entry, filePath };
  },

  /** Move legacy account folders to the instance-wide store before serving requests. */
  migrateLayout() {
    const result = migrateFileStoreLayout();
    scheduleDeletedFilePurge();
    chatAttachmentCleanup ??= setInterval(() => {
      if (getUserSettingsDb().open) FileStoreService.purgeDeleted();
    }, 60 * 60 * 1000).unref();
    return result;
  },

  async readText(owner: string, id: string, offset = 0, limit = 16000, options: { source?: 'original' | 'extracted'; revision?: string } = {}): Promise<StoredFileText> {
    const { entry, filePath } = this.resolveFile(owner, id);
    if (options.source === 'extracted' || DOCUMENT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) return (await import('./fileStoreSearch')).readExtractedDocument(owner, id, offset, limit, options.revision);
    if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) throw new FileStoreError('텍스트 읽기는 UTF-8 텍스트 파일만 지원해. 음성·문서는 별도 변환이 필요해.', 415);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > entry.size || !Number.isSafeInteger(limit) || limit < 4 || limit > 32000) throw new FileStoreError(`잘못된 읽기 범위야 (파일 크기 ${entry.size}바이트).`);
    // A bounded (at most 32 KB) snapshot: do not hold this read handle across event-loop turns while writers swap it.
    const handle = fs.openSync(filePath, 'r');
    try {
      const stat = fs.fstatSync(handle, { bigint: true });
      const revision = statRevision(stat);
      const size = Number(stat.size);
      if (options.revision !== undefined && options.revision !== revision) throw new FileStoreError('파일이 변경됐어. 다시 읽어줘.', 409);
      if (offset > size) throw new FileStoreError(`잘못된 읽기 범위야 (파일 크기 ${size}바이트).`);
      const buffer = Buffer.alloc(Math.min(limit, size - offset));
      const bytesRead = fs.readSync(handle, buffer, 0, buffer.length, offset);
      // Start on a character: an offset inside a UTF-8 codepoint moves forward past its continuation bytes.
      let skip = 0;
      while (skip < Math.min(bytesRead, 3) && (buffer[skip] & 0xc0) === 0x80) skip++;
      const start = offset + skip;
      // End only on a complete UTF-8 codepoint, so nextOffset can be used losslessly.
      let end = bytesRead;
      if (offset + bytesRead < size) {
        let lead = bytesRead - 1;
        while (lead >= skip && (buffer[lead] & 0xc0) === 0x80) lead--;
        if (lead >= skip) {
          const byte = buffer[lead];
          const width = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
          if (lead + width > bytesRead) end = lead;
        }
      }
      const data = buffer.subarray(skip, end);
      if (data.includes(0)) throw new FileStoreError('바이너리 파일은 텍스트로 읽을 수 없어.', 415);
      let text: string;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(data); }
      catch { throw new FileStoreError('UTF-8로 저장한 텍스트 파일만 읽을 수 있어.', 415); }
      const next = offset + end;
      return { offset: start, nextOffset: next < size ? next : null, size, text, revision };
    } finally { fs.closeSync(handle); }
  },

  validateAttachments(owner: string, value: unknown): StoredFileEntry[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_CHAT_ATTACHMENTS) throw new FileStoreError('첨부파일은 최대 20개까지 가능해.');
    return [...new Set(value.map((id) => parseFileId(id) as string))].map((id) => this.resolveFile(owner, id).entry);
  },
};

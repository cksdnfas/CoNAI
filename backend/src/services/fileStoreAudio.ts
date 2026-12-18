import fs from 'fs';
import path from 'path';
import type { StoredAudioListing, StoredAudioMount, StoredAudioSubfolder, StoredAudioTrack, StoredAudioTrackSortKey, StoredFileAudioMeta } from '@conai/shared';
import { buildAudioSearchText } from '../database/fileStoreSchema';
import { getUserSettingsDb } from '../database/userSettingsDb';
import { MediaProcessError, MediaRenderSlots, runMediaProcess } from '../utils/mediaProcess';
import { FileStoreError, FileStoreService, parseFileId, toEntry, type FileRow } from './fileStoreService';
import { storedFilePath } from './fileStorePaths';
import { publishRuntimeEvent } from './runtime-events/runtimeEventBus';
import { VideoProcessor } from './videoProcessor';

/** Audio files the library probes and lists; the same set uploads accept without administrator rights. */
export const AUDIO_EXTENSIONS = ['.mp3', '.wav', '.flac', '.ogg', '.oga', '.opus', '.m4a', '.aac', '.weba'] as const;
const AUDIO_EXTENSION_SET: ReadonlySet<string> = new Set(AUDIO_EXTENSIONS);
export const isAudioFileName = (name: string) => AUDIO_EXTENSION_SET.has(path.extname(name).toLowerCase());

const suffixes = (length: number) => AUDIO_EXTENSIONS.filter(ext => ext.length === length).map(ext => `'${ext}'`).join(', ');
/** Live shared audio files as `e`; suffix tests on name_key, so no per-row extension parsing. */
const AUDIO_FILE = `e.kind = 'file' AND e.deleted_at IS NULL AND e.chat_owner_key IS NULL
  AND (substr(e.name_key, -4) IN (${suffixes(4)}) OR substr(e.name_key, -5) IN (${suffixes(5)}))`;
const MAX_DEPTH = 64;

/**
 * `tree`: @folderId and (recursive) its live shared subfolders, with the path below @folderId as shown and as name_key.
 * A null @folderId is the store root; `IS` matches it (and is `=` for an id) and still seeks the parent index.
 */
const folderTree = (recursive: boolean) => `WITH RECURSIVE tree(id, rel_path, rel_key, depth) AS (
  SELECT @folderId, '', '', 0
  ${recursive ? `UNION ALL
  SELECT f.id, CASE WHEN tree.depth = 0 THEN f.name ELSE tree.rel_path || '/' || f.name END,
    CASE WHEN tree.depth = 0 THEN f.name_key ELSE tree.rel_key || '/' || f.name_key END, tree.depth + 1
  FROM tree CROSS JOIN stored_file_entries f INDEXED BY idx_stored_files_shared_folders
  WHERE f.parent_id IS tree.id AND f.kind = 'folder' AND f.deleted_at IS NULL AND f.chat_owner_key IS NULL AND tree.depth < ${MAX_DEPTH}` : ''}
)`;

type MetaRow = {
  status: 'ready' | 'error'; duration: number | null; codec: string | null; sample_rate: number | null; channels: number | null;
  bitrate: number | null; title: string | null; artist: string | null; album: string | null; album_artist: string | null;
  genre: string | null; track_number: number | null; year: number | null; has_cover: number;
};

const toMeta = (row: MetaRow): StoredFileAudioMeta => ({
  status: row.status, duration: row.duration, codec: row.codec, sampleRate: row.sample_rate, channels: row.channels, bitrate: row.bitrate,
  title: row.title, artist: row.artist, album: row.album, albumArtist: row.album_artist, genre: row.genre,
  trackNumber: row.track_number, year: row.year, hasCover: row.has_cover === 1,
});

const timestamp = (value: string) => `${value.replace(' ', 'T')}Z`;

/** A shared, non-attachment audio file's probed metadata; null when not probed yet (or not such a file). */
export function getStoredFileAudioMeta(fileId: string): StoredFileAudioMeta | null {
  const row = getUserSettingsDb().prepare(`SELECT m.* FROM stored_file_audio_meta m
    JOIN stored_file_entries e ON e.id = m.file_id AND e.deleted_at IS NULL AND e.chat_owner_key IS NULL
    WHERE m.file_id = ?`).get(fileId) as MetaRow | undefined;
  return row ? toMeta(row) : null;
}

// ── Probe ────────────────────────────────────────────────────────────────────

const probeSlots = new MediaRenderSlots(() => 2);
type ProbeOutput = {
  streams?: Array<{ codec_type?: string; codec_name?: string; sample_rate?: string; channels?: number; disposition?: { attached_pic?: number }; tags?: Record<string, unknown> }>;
  format?: { duration?: string; bit_rate?: string; format_name?: string; tags?: Record<string, unknown> };
};

const positive = (value: unknown) => { const number = Number(value); return Number.isFinite(number) && number > 0 ? number : null; };
const leadingInteger = (value: string | undefined, pattern: RegExp) => { const match = value?.match(pattern); return match ? Number(match[1]) : null; };

/** One ffprobe run (two at a time): stream facts, tags (format tags first, then the audio stream's) and cover presence. */
export async function probeStoredAudioFile(filePath: string, signal?: AbortSignal): Promise<Omit<StoredFileAudioMeta, 'status'>> {
  const { stdout } = await probeSlots.run(() => runMediaProcess([VideoProcessor.getFFprobePath(), 'ffprobe'], [
    '-v', 'error', '-protocol_whitelist', 'file,pipe',
    // ffprobe 4.0 prints no disposition for `stream=...,disposition`; stream_disposition= is required.
    '-show_entries', 'stream=index,codec_type,codec_name,sample_rate,channels:stream_disposition=attached_pic:stream_tags:format=duration,bit_rate,format_name:format_tags',
    '-of', 'json', filePath,
  ], { timeoutMs: 30_000, signal }), signal);
  const data = JSON.parse(stdout.toString('utf8')) as ProbeOutput;
  const streams = data.streams ?? [];
  const audio = streams.find(stream => stream.codec_type === 'audio');
  if (!audio) throw new Error('No audio stream');
  // MP3/M4A keep tags on the format, Ogg/Opus on the stream; FLAC writes upper-case keys.
  const tags = new Map<string, string>();
  for (const source of [data.format?.tags, audio.tags]) {
    for (const [key, value] of Object.entries(source ?? {})) {
      const text = typeof value === 'string' ? value.trim().slice(0, 500) : '';
      if (text && !tags.has(key.toLowerCase())) tags.set(key.toLowerCase(), text);
    }
  }
  return {
    duration: positive(data.format?.duration), codec: audio.codec_name ?? null,
    sampleRate: positive(audio.sample_rate), channels: positive(audio.channels), bitrate: positive(data.format?.bit_rate),
    title: tags.get('title') ?? null, artist: tags.get('artist') ?? null, album: tags.get('album') ?? null,
    albumArtist: tags.get('album_artist') ?? tags.get('albumartist') ?? tags.get('album artist') ?? null, genre: tags.get('genre') ?? null,
    trackNumber: leadingInteger(tags.get('track') ?? tags.get('tracknumber'), /^(\d+)/),
    year: leadingInteger(tags.get('date') ?? tags.get('year'), /^(\d{4})/),
    hasCover: streams.some(stream => stream.codec_type === 'video' && Number(stream.disposition?.attached_pic) === 1),
  };
}

// ── Background indexing ──────────────────────────────────────────────────────

const INDEX_BATCH = 64;
let indexingStopped = true;
let indexingDirty = false;
let indexingRunning: Promise<void> | null = null;
let indexingAbort: AbortController | null = null;
let unsubscribeAudio: (() => void) | null = null;

const blobSignature = async (filePath: string) => {
  try { const stat = await fs.promises.stat(filePath); return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`; }
  catch { return null; }
};

async function indexOne(row: { id: string; owner_key: string }, signal: AbortSignal): Promise<boolean> {
  const filePath = storedFilePath(row.owner_key, row.id);
  const before = await blobSignature(filePath);
  if (before === null) return false;
  let meta: Omit<StoredFileAudioMeta, 'status'> | null = null;
  let error: string | null = null;
  try { meta = await probeStoredAudioFile(filePath, signal); }
  catch (failure) {
    if (signal.aborted) return false;
    error = (failure instanceof MediaProcessError && failure.stderr.trim() ? failure.stderr.trim() : failure instanceof Error ? failure.message : String(failure)).slice(0, 500);
  }
  // A replaced blob is probed again on the next pass (its write event cleared the row and woke the loop).
  const db = getUserSettingsDb();
  if (signal.aborted || !db.open || before !== await blobSignature(filePath)) return false;
  return db.prepare(`INSERT OR REPLACE INTO stored_file_audio_meta (file_id, status, duration, codec, sample_rate, channels, bitrate,
      title, artist, album, album_artist, genre, track_number, year, has_cover, search_text, error, probed_at)
    SELECT @id, @status, @duration, @codec, @sampleRate, @channels, @bitrate, @title, @artist, @album, @albumArtist, @genre,
      @trackNumber, @year, @hasCover, @searchText, @error, datetime('now')
    WHERE EXISTS (SELECT 1 FROM stored_file_entries WHERE id = @id AND deleted_at IS NULL AND chat_owner_key IS NULL)`).run({
    id: row.id, status: meta ? 'ready' : 'error', duration: null, codec: null, sampleRate: null, channels: null, bitrate: null,
    title: null, artist: null, album: null, albumArtist: null, genre: null, trackNumber: null, year: null,
    ...meta, hasCover: meta?.hasCover ? 1 : 0, searchText: meta ? buildAudioSearchText(meta) : '', error,
  }).changes > 0;
}

/** Passes walk unprobed shared audio files by rowid, 64 at a time, two probes at once; a wake during a pass queues another. */
async function drainAudioIndex(signal: AbortSignal) {
  const db = getUserSettingsDb();
  const pending = db.prepare(`SELECT e.rowid AS cursor, e.id, e.owner_key FROM stored_file_entries e
    WHERE e.rowid > ? AND ${AUDIO_FILE} AND NOT EXISTS (SELECT 1 FROM stored_file_audio_meta m WHERE m.file_id = e.id)
    ORDER BY e.rowid LIMIT ${INDEX_BATCH}`);
  while (indexingDirty && !signal.aborted && db.open) {
    indexingDirty = false;
    for (let cursor = 0; ;) {
      if (signal.aborted || !db.open) return;
      const rows = pending.all(cursor) as Array<{ cursor: number; id: string; owner_key: string }>;
      if (rows.length === 0) break;
      cursor = rows[rows.length - 1].cursor;
      const queue = [...rows];
      const written: string[] = [];
      await Promise.all([0, 1].map(async () => {
        for (let row = queue.shift(); row; row = queue.shift()) {
          try { if (await indexOne(row, signal)) written.push(row.id); }
          catch (error) { console.warn('[FileAudio] probe failed:', row.id, error instanceof Error ? error.message : error); }
        }
      }));
      if (written.length > 0) publishRuntimeEvent({ name: 'files.changed', topic: 'files', visibility: 'all', payload: { action: 'audio', ids: written } });
    }
  }
}

function wakeAudioIndexing() {
  if (indexingStopped || !indexingAbort) return;
  indexingDirty = true;
  const signal = indexingAbort.signal;
  indexingRunning ??= drainAudioIndex(signal)
    .catch(error => console.warn('[FileAudio] indexing pass failed:', error instanceof Error ? error.message : error))
    .finally(() => {
      indexingRunning = null;
      if (indexingDirty && !signal.aborted) wakeAudioIndexing();
    });
}

/** Probe only files without a metadata row; replaced uploads drop their row and are probed again. */
export function startFileStoreAudioIndexing() {
  if (!indexingStopped) return;
  indexingStopped = false;
  indexingAbort = new AbortController();
  unsubscribeAudio ??= FileStoreService.onChange(change => {
    const written = change.action === 'write' ? change.entries.filter(entry => entry.kind === 'file').map(entry => entry.id) : [];
    if (written.length > 0) getUserSettingsDb().prepare('DELETE FROM stored_file_audio_meta WHERE file_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(written));
    if ((change.action === 'write' || change.action === 'rename') && change.entries.some(entry => entry.kind === 'file' && isAudioFileName(entry.name))) wakeAudioIndexing();
  });
  wakeAudioIndexing();
}

/** Abort running probes and resolve once the current pass has returned. */
export function stopFileStoreAudioIndexing(): Promise<void> {
  indexingStopped = true;
  indexingAbort?.abort();
  indexingAbort = null;
  unsubscribeAudio?.();
  unsubscribeAudio = null;
  return indexingRunning ?? Promise.resolve();
}

// ── Folders and mounts ───────────────────────────────────────────────────────

const LIVE_FOLDER = "kind = 'folder' AND deleted_at IS NULL AND chat_owner_key IS NULL";

/** The live shared folder and its ancestors, root first. */
function folderChain(folderId: unknown): FileRow[] {
  const id = parseFileId(folderId) as string;
  const lookup = getUserSettingsDb().prepare(`SELECT * FROM stored_file_entries WHERE id = ? AND ${LIVE_FOLDER}`);
  const chain: FileRow[] = [];
  for (let current: string | null = id; current !== null;) {
    const row = lookup.get(current) as FileRow | undefined;
    if (!row || chain.length >= MAX_DEPTH) throw new FileStoreError('폴더를 찾을 수 없어.', 404);
    chain.unshift(row);
    current = row.parent_id;
  }
  return chain;
}

function audioCounts(folderId: string) {
  return getUserSettingsDb().prepare(`${folderTree(true)}
    SELECT COUNT(*) AS total, COALESCE(SUM(m.file_id IS NULL), 0) AS pending
    FROM tree CROSS JOIN stored_file_entries e LEFT JOIN stored_file_audio_meta m ON m.file_id = e.id
    WHERE e.parent_id = tree.id AND ${AUDIO_FILE}`).get({ folderId }) as { total: number; pending: number };
}

export function listAudioMounts(): StoredAudioMount[] {
  const rows = getUserSettingsDb().prepare(`SELECT m.folder_id, m.created_at FROM stored_audio_mounts m
    JOIN stored_file_entries f ON f.id = m.folder_id AND f.kind = 'folder' AND f.deleted_at IS NULL AND f.chat_owner_key IS NULL
    ORDER BY f.name_key, f.id`).all() as Array<{ folder_id: string; created_at: string }>;
  return rows.flatMap(row => {
    let chain: FileRow[];
    try { chain = folderChain(row.folder_id); } catch { return []; }
    const counts = audioCounts(row.folder_id);
    return [{ folderId: row.folder_id, name: chain[chain.length - 1].name, path: `/${chain.map(folder => folder.name).join('/')}`,
      audioCount: counts.total, pendingCount: counts.pending, createdAt: timestamp(row.created_at) }];
  });
}

const publishMounts = (folderId: string) => publishRuntimeEvent({ name: 'files.changed', topic: 'files', visibility: 'all', payload: { action: 'audio', ids: [folderId] } });

export function addAudioMount(folderId: unknown): StoredAudioMount[] {
  const folder = folderChain(folderId).at(-1)!;
  if (getUserSettingsDb().prepare('INSERT OR IGNORE INTO stored_audio_mounts (folder_id) VALUES (?)').run(folder.id).changes > 0) publishMounts(folder.id);
  return listAudioMounts();
}

export function removeAudioMount(folderId: unknown): StoredAudioMount[] {
  const folder = folderChain(folderId).at(-1)!;
  if (getUserSettingsDb().prepare('DELETE FROM stored_audio_mounts WHERE folder_id = ?').run(folder.id).changes > 0) publishMounts(folder.id);
  return listAudioMounts();
}

/** Forget failed probes (below `folderId`, or everywhere) so the background loop tries them again. */
export function retryAudioMeta(folderId?: unknown): { cleared: number } {
  const db = getUserSettingsDb();
  const cleared = folderId === undefined || folderId === null || folderId === ''
    ? db.prepare("DELETE FROM stored_file_audio_meta WHERE status = 'error'").run().changes
    : db.prepare(`DELETE FROM stored_file_audio_meta WHERE status = 'error' AND file_id IN (${folderTree(true)}
        SELECT e.id FROM tree CROSS JOIN stored_file_entries e WHERE e.parent_id = tree.id AND ${AUDIO_FILE})`).run({ folderId: folderChain(folderId).at(-1)!.id }).changes;
  if (cleared > 0) wakeAudioIndexing();
  return { cleared };
}

// ── Track listing ────────────────────────────────────────────────────────────

const SORT_KEYS: ReadonlySet<string> = new Set<StoredAudioTrackSortKey>(['name', 'path', 'duration', 'artist', 'album', 'modified', 'size']);
const META_SORTS: ReadonlySet<string> = new Set<StoredAudioTrackSortKey>(['duration', 'artist', 'album']);

/** ORDER BY for a sort key; `e`/`t` are the entry and tree column prefixes. Name and ID settle ties. */
function trackOrder(sort: StoredAudioTrackSortKey, dir: 'ASC' | 'DESC', e: string, t: string) {
  const tie = `${e}name_key, ${e}id`;
  switch (sort) {
    case 'name': return `${e}name_key ${dir}, ${e}id ${dir}`;
    case 'path': return `${t}rel_key ${dir}, ${e}name_key ${dir}, ${e}id ${dir}`;
    case 'modified': return `${e}updated_at ${dir}, ${tie}`;
    case 'size': return `${e}size ${dir}, ${tie}`;
    case 'duration': return `m.duration IS NULL, m.duration ${dir}, ${tie}`;
    case 'artist': return `m.artist IS NULL, m.artist COLLATE NOCASE ${dir}, ${tie}`;
    case 'album': return `m.album IS NULL, m.album COLLATE NOCASE ${dir}, ${tie}`;
  }
}

export type AudioTrackQuery = {
  folderId: unknown; recursive?: boolean; q?: unknown; ext?: unknown; sort?: unknown; direction?: unknown; offset?: number; limit?: number;
  /** Probed-metadata filters (ready rows only): duration in seconds, exact channel count, minimum sample rate, codec name. */
  minDuration?: number; maxDuration?: number; channels?: number; minSampleRate?: number; codec?: string;
};

type TrackRow = MetaRow & { id: string; parent_id: string | null; name: string; size: number; created_at: string; updated_at: string; rel_path: string; file_id: string | null };
type AudioTrackPage = Omit<StoredAudioListing, 'folder' | 'breadcrumbs'>;

/** Audio files in a live shared folder (and, unless `recursive === false`, every live subfolder); see StoredAudioListing. */
export function listAudioTracks(query: AudioTrackQuery): StoredAudioListing {
  const chain = folderChain(query.folderId);
  return { folder: toEntry(chain[chain.length - 1]), breadcrumbs: chain.map(toEntry), ...audioTrackPage(chain[chain.length - 1].id, query) };
}

/** Every shared audio file: root-level files and (unless `recursive === false`) every live shared folder; folderPath is from the root. */
export function listAllAudioTracks(query: Omit<AudioTrackQuery, 'folderId'>): AudioTrackPage {
  return audioTrackPage(null, query);
}

/** SQL (on `m`) and parameters for the probed-metadata filters; only ready rows match. */
function audioMetaFilters(query: Pick<AudioTrackQuery, 'minDuration' | 'maxDuration' | 'channels' | 'minSampleRate' | 'codec'>) {
  const { minDuration, maxDuration, channels, minSampleRate } = query;
  const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
  if (minDuration !== undefined && (!finite(minDuration) || minDuration < 0)) throw new FileStoreError('최소 길이는 0 이상 숫자여야 해.');
  if (maxDuration !== undefined && (!finite(maxDuration) || maxDuration <= 0)) throw new FileStoreError('최대 길이는 0보다 큰 숫자여야 해.');
  if (minDuration !== undefined && maxDuration !== undefined && minDuration > maxDuration) throw new FileStoreError('최소 길이가 최대 길이보다 길어.');
  if (channels !== undefined && (!Number.isSafeInteger(channels) || channels < 1 || channels > 16)) throw new FileStoreError('채널 수는 1~16 정수여야 해.');
  if (minSampleRate !== undefined && (!Number.isSafeInteger(minSampleRate) || minSampleRate < 1)) throw new FileStoreError('최소 샘플레이트는 1 이상 정수여야 해.');
  const codec = query.codec === undefined ? undefined : typeof query.codec === 'string' ? query.codec.trim().toLowerCase() : null;
  if (codec !== undefined && (!codec || codec.length > 32)) throw new FileStoreError('코덱은 1~32자 문자열이어야 해.');
  const clauses: string[] = [];
  const params: Record<string, number | string> = {};
  if (minDuration !== undefined) { clauses.push('m.duration IS NOT NULL AND m.duration >= @minDuration'); params.minDuration = minDuration; }
  if (maxDuration !== undefined) { clauses.push('m.duration IS NOT NULL AND m.duration <= @maxDuration'); params.maxDuration = maxDuration; }
  if (channels !== undefined) { clauses.push('m.channels = @channels'); params.channels = channels; }
  if (minSampleRate !== undefined) { clauses.push('m.sample_rate >= @minSampleRate'); params.minSampleRate = minSampleRate; }
  if (codec) { clauses.push('lower(m.codec) = @codec'); params.codec = codec; }
  return { sql: clauses.length ? ` AND m.status = 'ready' AND ${clauses.join(' AND ')}` : '', params };
}

function audioTrackPage(folderId: string | null, query: Omit<AudioTrackQuery, 'folderId'>): AudioTrackPage {
  const offset = query.offset ?? 0;
  const limit = query.limit ?? 100;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new FileStoreError('잘못된 목록 범위야.');
  if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 200)) throw new FileStoreError('검색어는 200자 이하 문자열이어야 해.');
  // Every word (up to 8) must match the file name, the folder path below the folder, or the tags (search_text).
  const words = (query.q ?? '').normalize('NFC').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const rawExt = query.ext === undefined || query.ext === '' ? null : String(query.ext).toLowerCase();
  const ext = rawExt === null ? null : rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
  if (ext !== null && !AUDIO_EXTENSION_SET.has(ext)) throw new FileStoreError(`확장자는 ${AUDIO_EXTENSIONS.join(', ')} 중 하나여야 해.`);
  const sort = (query.sort ?? 'name') as StoredAudioTrackSortKey;
  if (!SORT_KEYS.has(sort)) throw new FileStoreError(`정렬은 ${[...SORT_KEYS].join(', ')} 중 하나여야 해.`);
  if (query.direction !== undefined && query.direction !== 'asc' && query.direction !== 'desc') throw new FileStoreError('방향은 asc 또는 desc여야 해.');
  const dir = query.direction === 'desc' ? 'DESC' : 'ASC';
  const meta = audioMetaFilters(query);

  const db = getUserSettingsDb();
  const tree = folderTree(query.recursive !== false);
  const where = `e.parent_id IS tree.id AND ${AUDIO_FILE}${ext ? ' AND substr(e.name_key, -length(@ext)) = @ext' : ''}${words.map((_, index) =>
    ` AND (instr(e.name_key, @q${index}) > 0 OR instr(tree.rel_key, @q${index}) > 0 OR instr(COALESCE(m.search_text, ''), @q${index}) > 0)`).join('')}${meta.sql}`;
  const params = { folderId, ...(ext ? { ext } : {}), ...Object.fromEntries(words.map((word, index) => [`q${index}`, word])), ...meta.params };
  const columns = 'e.id, e.parent_id, e.name, e.name_key, e.size, e.created_at, e.updated_at, tree.rel_path, tree.rel_key';
  // Entry-only orders without a search page first and join metadata onto at most `limit` rows; metadata orders and tag search must join everything.
  const rows = (META_SORTS.has(sort) || words.length > 0 || meta.sql
    ? db.prepare(`${tree} SELECT ${columns}, m.* FROM tree CROSS JOIN stored_file_entries e LEFT JOIN stored_file_audio_meta m ON m.file_id = e.id
        WHERE ${where} ORDER BY ${trackOrder(sort, dir, 'e.', 'tree.')} LIMIT @limit OFFSET @offset`)
    : db.prepare(`${tree} SELECT p.*, m.* FROM (SELECT ${columns} FROM tree CROSS JOIN stored_file_entries e
        WHERE ${where} ORDER BY ${trackOrder(sort, dir, 'e.', 'tree.')} LIMIT @limit OFFSET @offset) p
        LEFT JOIN stored_file_audio_meta m ON m.file_id = p.id ORDER BY ${trackOrder(sort, dir, 'p.', 'p.')}`)
  ).all({ ...params, limit, offset }) as TrackRow[];

  let total: number | null = null;
  let pendingCount: number | null = null;
  let subfolders: StoredAudioSubfolder[] = [];
  if (offset === 0) {
    const counts = db.prepare(`${tree} SELECT COUNT(*) AS total, COALESCE(SUM(m.file_id IS NULL), 0) AS pending
      FROM tree CROSS JOIN stored_file_entries e LEFT JOIN stored_file_audio_meta m ON m.file_id = e.id WHERE ${where}`).get(params) as { total: number; pending: number };
    total = counts.total;
    pendingCount = counts.pending;
    subfolders = (db.prepare(`WITH RECURSIVE sub(id, top, depth) AS (
        SELECT f.id, f.id, 1 FROM stored_file_entries f INDEXED BY idx_stored_files_shared_folders
          WHERE f.parent_id IS @folderId AND f.kind = 'folder' AND f.deleted_at IS NULL AND f.chat_owner_key IS NULL
        UNION ALL
        SELECT f.id, sub.top, sub.depth + 1 FROM sub CROSS JOIN stored_file_entries f INDEXED BY idx_stored_files_shared_folders
          WHERE f.parent_id = sub.id AND f.kind = 'folder' AND f.deleted_at IS NULL AND f.chat_owner_key IS NULL AND sub.depth < ${MAX_DEPTH}
      ), counts AS (
        SELECT sub.top AS id, COUNT(*) AS audio_count FROM sub CROSS JOIN stored_file_entries e WHERE e.parent_id = sub.id AND ${AUDIO_FILE} GROUP BY sub.top
      ) SELECT t.id, t.name, counts.audio_count FROM counts JOIN stored_file_entries t ON t.id = counts.id ORDER BY t.name_key, t.id`)
      .all({ folderId }) as Array<{ id: string; name: string; audio_count: number }>)
      .map(row => ({ id: row.id, name: row.name, audioCount: row.audio_count }));
  }

  const tracks: StoredAudioTrack[] = rows.map(row => ({
    id: row.id, parentId: row.parent_id, folderPath: row.rel_path, name: row.name, ext: path.extname(row.name).toLowerCase(), size: row.size,
    createdAt: timestamp(row.created_at), updatedAt: timestamp(row.updated_at), audio: row.file_id ? toMeta(row) : null,
  }));
  return { subfolders, tracks, total, pendingCount, offset, limit };
}

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { runtimePaths } from '../../config/runtimePaths';
import { getAudioDb } from '../../database/audioDb';
import { linkOrCopyFileWithoutReplacing } from '../../utils/recycleBin';
import { isPathInside } from '../../utils/pathResolver';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ffprobeStatic = require('ffprobe-static') as { path?: string };

/**
 * Content-addressed store for the audio workspace: `<uploads>/audio/<h0h1>/<h2h3>/<sha256>.<ext>`.
 *
 * Files only enter through `ingestAudioFile` (uploads, generation results, rendered edits) or `ingestAudioLink` (file-store imports). The
 * store is private to the audio routes: `/uploads/audio` is not served statically and the image scanner skips it.
 */

export const AUDIO_STORE_DIR = path.join(runtimePaths.uploadsDir, 'audio');
export const AUDIO_MAX_FILE_BYTES = 200 * 1024 * 1024;
export const AUDIO_EXTENSIONS = ['flac', 'wav', 'mp3', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'weba'] as const;
const AUDIO_EXTENSION_SET = new Set<string>(AUDIO_EXTENSIONS);
const HASH_PATTERN = /^[a-f0-9]{64}$/;
const FFPROBE_TIMEOUT_MS = 30_000;

export const AUDIO_MIME_BY_EXTENSION: Record<string, string> = {
  flac: 'audio/flac', wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  m4a: 'audio/mp4', aac: 'audio/aac', weba: 'audio/webm',
};

export class AudioStoreError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface AudioFileRecord {
  hash: string;
  ext: string;
  size: number;
  duration: number | null;
  sample_rate: number | null;
  channels: number | null;
  codec: string | null;
  created_at: string;
}

export interface AudioProbe {
  format: string;
  duration: number | null;
  sampleRate: number | null;
  channels: number | null;
  codec: string | null;
}

function within(root: string, candidate: string): boolean {
  return isPathInside(root, candidate);
}

/** True for anything inside the audio store, so library scanners and watchers can leave it alone. */
export function isAudioStorePath(candidate: string): boolean {
  return within(path.resolve(AUDIO_STORE_DIR), path.resolve(candidate));
}

export function isAudioHash(value: unknown): value is string {
  return typeof value === 'string' && HASH_PATTERN.test(value);
}

export function normalizeAudioExtension(fileName: string): string {
  return path.extname(fileName).replace(/^\./, '').toLowerCase();
}

export function isAllowedAudioExtension(ext: string): boolean {
  return AUDIO_EXTENSION_SET.has(ext.toLowerCase());
}

/** Absolute path of a blob; the hash and extension are validated, never taken from user input as a path. */
export function audioBlobPath(hash: string, ext: string): string {
  if (!isAudioHash(hash)) throw new AudioStoreError('잘못된 오디오 해시야.');
  if (!isAllowedAudioExtension(ext)) throw new AudioStoreError('지원하지 않는 오디오 형식이야.');
  return path.join(AUDIO_STORE_DIR, hash.slice(0, 2), hash.slice(2, 4), `${hash}.${ext.toLowerCase()}`);
}

/** Parse `<hash>.<ext>` from a store file name, or null when it is not a store blob name. */
export function parseAudioBlobName(fileName: string): { hash: string; ext: string } | null {
  const match = /^([a-f0-9]{64})\.([a-z0-9]+)$/.exec(fileName.toLowerCase());
  if (!match || !isAllowedAudioExtension(match[2])) return null;
  return { hash: match[1], ext: match[2] };
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');
  await new Promise<void>((resolve, reject) => {
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve());
  });
  return hash.digest('hex');
}

function ffprobePath(): string {
  return ffprobeStatic?.path && fs.existsSync(ffprobeStatic.path) ? ffprobeStatic.path : 'ffprobe';
}

/** ffprobe the first audio stream; throws AudioStoreError when the file has none or cannot be read. */
export async function probeAudioFile(filePath: string): Promise<AudioProbe> {
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(ffprobePath(), [
      '-v', 'error',
      '-protocol_whitelist', 'file,pipe',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration,format_name',
      '-of', 'json',
      filePath,
    ], { timeout: FFPROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, out) => {
      if (error) reject(new AudioStoreError('오디오 파일을 읽을 수 없어.'));
      else resolve(out);
    });
  });
  let data: { streams?: Array<{ codec_name?: string; sample_rate?: string; channels?: number }>; format?: { duration?: string; format_name?: string } };
  try { data = JSON.parse(stdout); } catch { throw new AudioStoreError('오디오 파일을 읽을 수 없어.'); }
  const stream = data.streams?.[0];
  if (!stream) throw new AudioStoreError('오디오 스트림이 없는 파일이야.');
  const number = (value: unknown) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  return {
    format: data.format?.format_name ?? '',
    duration: number(data.format?.duration),
    sampleRate: number(stream.sample_rate),
    channels: number(stream.channels),
    codec: stream.codec_name ?? null,
  };
}

export function getAudioFile(hash: string): AudioFileRecord | null {
  return (getAudioDb().prepare('SELECT * FROM audio_files WHERE hash = ?').get(hash) as AudioFileRecord | undefined) ?? null;
}

export interface IngestedAudio {
  file: AudioFileRecord;
  /** False when the same bytes were already stored. */
  created: boolean;
}

/** Runs synchronously inside the audio.db transaction, before a concurrent purge can release these bytes. */
type AttachAudio<T> = (audio: IngestedAudio) => T;
const mutations = new Map<string, Promise<unknown>>();

/** Serialize only publication, attachment and release of the same bytes; probes and unrelated sounds run freely. */
export async function withAudioBlobMutation<T>(hash: string, action: () => Promise<T>): Promise<T> {
  const previous = mutations.get(hash) ?? Promise.resolve();
  const current = previous.then(action, action);
  mutations.set(hash, current);
  try { return await current; }
  finally { if (mutations.get(hash) === current) mutations.delete(hash); }
}

/**
 * Move a staged file into the store under its content hash and register it. The staged file is consumed: moved into
 * place, or removed when the same content is already stored. `originalName` only decides the extension.
 */
export function ingestAudioFile(stagedPath: string, originalName: string): Promise<IngestedAudio>;
export function ingestAudioFile<T>(stagedPath: string, originalName: string, attach: AttachAudio<T>): Promise<T>;
export async function ingestAudioFile<T>(stagedPath: string, originalName: string, attach?: AttachAudio<T>): Promise<T | IngestedAudio> {
  try {
    return await publishAudio(stagedPath, originalName, attach);
  } finally {
    await fs.promises.rm(stagedPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Register a file-store blob without copying it: same-volume hard link, copy only across volumes. The source is never
 * removed. Only for sources replaced by rename (file-store blobs); a file rewritten in place needs ingestAudioCopy.
 */
export function ingestAudioLink(sourcePath: string, originalName: string): Promise<IngestedAudio>;
export function ingestAudioLink<T>(sourcePath: string, originalName: string, attach: AttachAudio<T>): Promise<T>;
export async function ingestAudioLink<T>(sourcePath: string, originalName: string, attach?: AttachAudio<T>): Promise<T | IngestedAudio> {
  return publishAudio(sourcePath, originalName, attach);
}

/** Validate, probe and hash `sourcePath`, publish it under its hash (link or copy, the source stays) and register it. */
async function publishAudio<T>(sourcePath: string, originalName: string, attach?: AttachAudio<T>): Promise<T | IngestedAudio> {
  const ext = normalizeAudioExtension(originalName);
  if (!isAllowedAudioExtension(ext)) throw new AudioStoreError(`지원하지 않는 오디오 형식이야: .${ext || '?'}`);
  const stat = await fs.promises.stat(sourcePath);
  if (!stat.isFile() || stat.size === 0) throw new AudioStoreError('빈 파일이야.');
  if (stat.size > AUDIO_MAX_FILE_BYTES) throw new AudioStoreError('오디오 파일은 200MB까지 올릴 수 있어.', 413);
  const probe = await probeAudioFile(sourcePath);
  const hash = await sha256File(sourcePath);

  return await withAudioBlobMutation(hash, async () => {
    const existing = getAudioFile(hash);
    const storedExt = existing?.ext ?? ext;
    const target = audioBlobPath(hash, storedExt);
    if (!existing || !fs.existsSync(target)) {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      try {
        await linkOrCopyFileWithoutReplacing(sourcePath, target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (!(await fs.promises.lstat(target)).isFile() || await sha256File(target) !== hash) {
          throw new AudioStoreError('오디오 저장 위치에 내용이 다른 파일이 있어.', 409);
        }
      }
    }
    return getAudioDb().transaction(() => {
      const created = !existing && getAudioDb().prepare(`INSERT INTO audio_files (hash, ext, size, duration, sample_rate, channels, codec, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(hash) DO NOTHING`)
        .run(hash, storedExt, stat.size, probe.duration, probe.sampleRate, probe.channels, probe.codec, new Date().toISOString()).changes === 1;
      const stored = { file: existing ?? getAudioFile(hash)!, created };
      return attach ? attach(stored) : stored;
    }).immediate();
  });
}

/** Copy a file (that must stay where it is) into the staging area, then ingest the copy. */
export function ingestAudioCopy(sourcePath: string, originalName: string): Promise<IngestedAudio>;
export function ingestAudioCopy<T>(sourcePath: string, originalName: string, attach: AttachAudio<T>): Promise<T>;
export async function ingestAudioCopy<T>(sourcePath: string, originalName: string, attach?: AttachAudio<T>): Promise<T | IngestedAudio> {
  const staged = await stageAudioPath(normalizeAudioExtension(originalName));
  await fs.promises.copyFile(sourcePath, staged, fs.constants.COPYFILE_EXCL);
  return attach ? ingestAudioFile(staged, originalName, attach) : ingestAudioFile(staged, originalName);
}

/** Write bytes (a decoded data URL) to staging, then ingest them. */
export function ingestAudioBuffer(data: Buffer, originalName: string): Promise<IngestedAudio>;
export function ingestAudioBuffer<T>(data: Buffer, originalName: string, attach: AttachAudio<T>): Promise<T>;
export async function ingestAudioBuffer<T>(data: Buffer, originalName: string, attach?: AttachAudio<T>): Promise<T | IngestedAudio> {
  if (data.length > AUDIO_MAX_FILE_BYTES) throw new AudioStoreError('오디오 파일은 200MB까지 올릴 수 있어.', 413);
  const staged = await stageAudioPath(normalizeAudioExtension(originalName));
  await fs.promises.writeFile(staged, data, { flag: 'wx' });
  return attach ? ingestAudioFile(staged, originalName, attach) : ingestAudioFile(staged, originalName);
}

async function stageAudioPath(ext: string): Promise<string> {
  const directory = path.join(runtimePaths.tempDir, 'audio-incoming');
  await fs.promises.mkdir(directory, { recursive: true });
  return path.join(directory, `${crypto.randomUUID()}.${/^[a-z0-9]{1,8}$/.test(ext) ? ext : 'bin'}`);
}

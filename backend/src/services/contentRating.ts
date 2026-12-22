import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { db } from '../database/init';
import { getUserSettingsDb } from '../database/userSettingsDb';
import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { RatingScoreModel } from '../models/RatingScore';
import { EmoticonService } from './emoticonService';
import { FileStoreService } from './fileStoreService';
import { extractRatingData } from './hashTaggingService';
import { imageTaggerService, ImageTaggerService } from './imageTaggerService';
import { RatingScoreService } from './ratingScoreService';
import { settingsService } from './settingsService';
import { ensureStoredMedia, looksLikeMedia, queueStoredMedia, rateStoredFile, storedMedia } from './storedFileMedia';

/**
 * Content rating ceilings for what a model is shown. Some models refuse (or error on) sensitive media, so a model row
 * or a chat profile can cap the rating tier of the images, videos and animations sent to it. A ceiling is one of the
 * rating tiers (rating_tiers.id, the tiers the feed uses): media whose weighted rating score falls in that tier or one
 * ordered before it passes; null is no ceiling. A ceiling whose tier was deleted lets nothing through.
 *
 * Media not rated yet (the auto-tagger has not reached it, or a stored file) is rated on the spot with the tagger and
 * the score kept. Media that cannot be rated (tagger off, failed) never reaches a model with a ceiling.
 */
export type ContentRatingLimit = number | null;

/** What a tool or a request says about media held back by the ceiling. */
export const CONTENT_RATING_BLOCKED = 'above the content rating this model may be shown';

/** How long a caller waits for a rating; the run itself goes on and keeps what it finds. */
const RATING_WAIT_MS = 90_000;

/** Whether `score` is within `limit`: true / false, or null when the score is unknown (not rated). */
export function scoreWithinLimit(score: number | null | undefined, limit: ContentRatingLimit): boolean | null {
  if (limit === null) return true;
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  const ceiling = RatingScoreModel.getAllTiers().find((tier) => tier.id === limit);
  const tier = RatingScoreModel.getTierByScore(score);
  return ceiling !== undefined && tier !== null && tier.tier_order <= ceiling.tier_order;
}

function taggerEnabled() {
  try {
    return settingsService.loadSettings().tagger.enabled === true;
  } catch {
    return false;
  }
}

/** `run`'s result, or null when it fails or takes longer than a caller waits. */
async function withinWait<T>(run: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), RATING_WAIT_MS); });
  try {
    return await Promise.race([run.catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** One rating run per item at a time: a second caller waits for the first. */
const inflight = new Map<string, Promise<number | null>>();
function once(key: string, run: () => Promise<number | null>) {
  let running = inflight.get(key);
  if (!running) {
    running = run().catch(() => null).finally(() => inflight.delete(key));
    inflight.set(key, running);
  }
  return withinWait(running);
}

/** A file's weighted rating score from the tagger, or null when it cannot be rated (tagger off, failed). */
async function rateFile(filePath: string, mimeType: string | null): Promise<number | null> {
  if (!taggerEnabled()) return null;
  const result = await (ImageTaggerService.isVideoFile(filePath, mimeType ?? undefined)
    ? imageTaggerService.tagVideo(filePath)
    : imageTaggerService.tagImage(filePath));
  const rating = result.success ? extractRatingData(result.rating) : null;
  return rating ? (await RatingScoreService.calculateScore(rating)).score : null;
}

/**
 * A library item's rating score, rated now when it has none. Only the score is written: the auto-tag pipeline still
 * tags the item in full later and settles the same score.
 */
export async function libraryRatingScore(compositeHash: string): Promise<number | null> {
  const score = MediaMetadataModel.findByHash(compositeHash)?.rating_score;
  if (typeof score === 'number') return score;
  const file = EmoticonService.activeFile(compositeHash);
  if (!file || !fs.existsSync(file.path)) return null;
  return once(`media:${compositeHash}`, async () => {
    const rated = await rateFile(file.path, file.mimeType);
    if (rated !== null) db.prepare('UPDATE media_items SET rating_score = ? WHERE composite_hash = ? AND rating_score IS NULL').run(rated, compositeHash);
    return rated;
  });
}

/** Whether a library item may be shown to a model with `limit`. */
export async function libraryMediaAllowed(compositeHash: string, limit: ContentRatingLimit): Promise<boolean> {
  if (limit === null) return true;
  const known = scoreWithinLimit(MediaMetadataModel.findByHash(compositeHash)?.rating_score, limit);
  return known ?? scoreWithinLimit(await libraryRatingScore(compositeHash), limit) === true;
}

/** A live stored file with its media row's score. */
function storedRatingRow(fileId: string) {
  const row = getUserSettingsDb().prepare('SELECT kind, name, mime_type FROM stored_file_entries WHERE id = ? AND deleted_at IS NULL').get(fileId) as { kind: string; name: string; mime_type: string | null } | undefined;
  return row && { ...row, rating_score: storedMedia(fileId)?.rating_score ?? null };
}

function ratesAsMedia(mimeType: string | null) {
  return Boolean(mimeType && (mimeType.startsWith('image/') || mimeType.startsWith('video/')));
}

/** A stored file's rating score (images and videos), rated now when it has none. */
export async function storedFileRatingScore(fileId: string): Promise<number | null> {
  const row = storedRatingRow(fileId);
  if (!row || row.kind !== 'file' || !ratesAsMedia(row.mime_type)) return null;
  // The library may have rated the same picture already.
  const known = row.rating_score ?? (await ensureStoredMedia(fileId).catch(() => null))?.rating_score;
  if (typeof known === 'number') return known;
  if (!taggerEnabled()) return null;
  await withinWait(rateStoredFile(fileId, 'normal'));
  return storedRatingRow(fileId)?.rating_score ?? null;
}

/** Whether a stored file may be shown to a model with `limit` (the caller has already checked file access). */
export async function storedFileAllowed(fileId: string, limit: ContentRatingLimit): Promise<boolean> {
  if (limit === null) return true;
  const known = scoreWithinLimit(storedRatingRow(fileId)?.rating_score, limit);
  return known ?? scoreWithinLimit(await storedFileRatingScore(fileId), limit) === true;
}

/** Scores of images that came as bytes (workflow inputs), by content hash; a workflow often sends the same image again. */
const bufferScores = new Map<string, number>();
const BUFFER_SCORES_MAX = 256;

/** Whether an image data URL (a workflow input, no library record) may be sent to a model with `limit`. */
export async function imageDataUrlAllowed(dataUrl: string, limit: ContentRatingLimit): Promise<boolean> {
  if (limit === null) return true;
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!match) return false;
  const bytes = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  const key = crypto.createHash('sha256').update(bytes).digest('hex');
  const cached = bufferScores.get(key);
  if (cached !== undefined) return scoreWithinLimit(cached, limit) === true;
  const score = await once(`bytes:${key}`, async () => {
    const tempPath = path.join(os.tmpdir(), `conai-rating-${crypto.randomBytes(8).toString('hex')}.${match[1].split('/')[1].replace(/[^a-z0-9]/gi, '') || 'img'}`);
    await fs.promises.writeFile(tempPath, bytes);
    try {
      const rated = await rateFile(tempPath, match[1]);
      if (rated !== null) {
        if (bufferScores.size >= BUFFER_SCORES_MAX) bufferScores.delete(bufferScores.keys().next().value as string);
        bufferScores.set(key, rated);
      }
      return rated;
    } finally {
      await fs.promises.rm(tempPath, { force: true });
    }
  });
  return scoreWithinLimit(score, limit) === true;
}

/**
 * Written pictures and videos get their media row in the background as they land (upload, copy, rewrite), and a rating
 * when it has none, so a model with a ceiling rarely waits. The store itself unlinks rewritten bytes from their old row.
 */
let unsubscribeHook: (() => void) | null = null;
export function registerStoredFileRatingHook() {
  unsubscribeHook ??= FileStoreService.onChange((change) => {
    if (change.action !== 'write') return;
    for (const entry of change.entries) {
      if (entry.kind !== 'file') continue;
      const row = storedRatingRow(entry.id);
      if (row && looksLikeMedia(row) && (!storedMedia(entry.id) || (row.rating_score === null && ratesAsMedia(row.mime_type) && taggerEnabled()))) queueStoredMedia(entry.id);
    }
  });
}
registerStoredFileRatingHook();

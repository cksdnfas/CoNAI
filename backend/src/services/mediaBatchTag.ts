import { MediaMetadataModel } from '../models/Image/MediaMetadataModel';
import { FileStoreService } from './fileStoreService';
import { missingTasks, processHashTaggingItem } from './hashTaggingService';
import { ImageSafetyService } from './imageSafetyService';
import { QueryCacheService } from './QueryCacheService';
import { RuntimeJobRunner, type RuntimeJobContext } from './runtimeJobs/runtimeJobRunner';
import { ensureStoredMedia, tagStoredFile } from './storedFileMedia';

/**
 * Tag extraction over a selection of library items or stored files. Finished items are left as they are, unless every
 * one is: then all are extracted again.
 */

const MAX_BATCH_TAG_ITEMS = 500;
export const BATCH_TAG_IDS_MESSAGE = `한 번에 1개에서 ${MAX_BATCH_TAG_ITEMS}개까지 태그를 뽑을 수 있어.`;

type MediaBatchTagParams =
  | { target: 'library'; ids: string[] }
  | { target: 'files'; ids: string[]; owner: string };

/** Both are about library items: the scores saved by this job, and how many of them the gallery hides. */
interface MediaBatchTagResult {
  ratings: Record<string, number | null>;
  hidden: number;
}

/** Distinct library hashes or file ids, 1-500; otherwise null. */
export function batchTagIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids = [...new Set<unknown>(value)];
  return ids.length >= 1 && ids.length <= MAX_BATCH_TAG_ITEMS && ids.every((id): id is string => typeof id === 'string' && /^[a-f0-9]{32,64}$/.test(id)) ? ids : null;
}

async function runMediaBatchTag(ctx: RuntimeJobContext<MediaBatchTagParams>): Promise<MediaBatchTagResult> {
  const { params, signal } = ctx;
  // A started model run cannot be interrupted and others may have joined it: a cancel stops the wait, not the run.
  const cancelled = new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  cancelled.catch(() => undefined);

  const isPending = async (id: string) => {
    // A file that cannot be read stays pending, and its run says why.
    const media = params.target === 'files' ? await ensureStoredMedia(id).catch(() => null) : MediaMetadataModel.findByHash(id);
    const tasks = missingTasks(media?.auto_tags ?? null);
    return tasks.tagger || tasks.kaloscope;
  };
  const pending: string[] = [];
  for (const id of params.ids) {
    if (await isPending(id)) pending.push(id);
    await ctx.yield();
  }
  const work = pending.length ? pending : params.ids;
  const mode = pending.length ? 'missing' : 'all';

  const tag = async (id: string) => {
    if (params.target === 'files') {
      // Refuses a missing file and a chat's private one.
      FileStoreService.resolveFile(params.owner, id);
      return tagStoredFile(id, mode, 'normal');
    }
    try {
      return await processHashTaggingItem(id, '[BatchTag]', { priority: 'normal', mode });
    } finally {
      QueryCacheService.invalidateImageCache(id);
    }
  };

  const result: MediaBatchTagResult = { ratings: {}, hidden: 0 };
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let skipped = params.ids.length - work.length;
  ctx.flush({ total: work.length, processed, skipped });
  for (const id of work) {
    ctx.throwIfCancelled();
    if (mode === 'missing' && !await isPending(id)) {
      // Another run finished it since the scan.
      skipped += 1;
    } else {
      try {
        const tagged = await Promise.race([tag(id), cancelled]);
        if (!tagged.success) throw new Error(tagged.error);
        succeeded += 1;
        if (params.target === 'library') {
          const score = MediaMetadataModel.findByHash(id)?.rating_score ?? null;
          result.ratings[id] = score;
          if (ImageSafetyService.isHidden(score)) result.hidden += 1;
        }
      } catch (error) {
        ctx.throwIfCancelled();
        failed += 1;
        ctx.recordError(id, error);
      }
    }
    processed += 1;
    ctx.report({ processed, succeeded, failed, skipped });
    await ctx.yield();
  }
  return result;
}

export function registerMediaBatchTagJobHandler(): void {
  RuntimeJobRunner.register<MediaBatchTagParams, MediaBatchTagResult>({
    kind: 'media-batch-tag',
    singletonKey: () => null,
    handler: runMediaBatchTag,
  });
}

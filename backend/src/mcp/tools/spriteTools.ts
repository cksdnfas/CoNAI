import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel';
import { McpArtifactService } from '../../services/mcpArtifactService';
import { contextContentLimit, mediaWithinContextRating } from '../../services/codex-chat/chatContentRating';
import { ImageSafetyService } from '../../services/imageSafetyService';
import { readableMedia } from '../../services/mediaEdit/mediaEditService';
import { RuntimeJobStore } from '../../services/runtimeJobs/runtimeJobStore';
import { findLibraryMedia, ingestVideoDataUrl, type SpriteGroupTarget } from '../../services/sprite/spriteLibrary';
import {
  buildFramesZip,
  isSpriteJobKind,
  probeLibraryVideo,
  requireBuild,
  startAnimationJob,
  startExtractBatchJob,
  startExtractJob,
  startNormalizeJob,
  startSourceNormalizeJob,
  waitForRuntimeJob,
  type AnimationJobResult,
  type ExtractBatchItem,
  type ExtractBatchJobResult,
  type ExtractJobResult,
  type NormalizeJobResult,
  type SpriteRequester,
} from '../../services/sprite/spriteService';
import type { SpriteExtractOptionsInput } from '../../services/sprite/spriteOptions';
import type { RuntimeJobRecord } from '../../types/runtimeJob';
import { isChatMcpSource, resolveMcpInlineWaitMs, type McpRequestContext } from '../context';
import { refreshMcpRequester } from '../toolAccess';
import { errorResult, textResult } from '../toolResults';

/**
 * Sprite sheets from library videos (the video-sprite-extractor port): extract, batch extract, normalise sheets and
 * turn a sheet into an animation. Everything runs as a runtime job; outputs are saved to the library (group
 * "스프라이트" unless the caller picks one) so results come back as composite hashes.
 */

function requesterOf(context: McpRequestContext): SpriteRequester {
  if (!context.requester) return { accountId: null, accountType: null };
  refreshMcpRequester(context.requester);
  return { accountId: context.requester.accountId, accountType: context.requester.accountType };
}

const hashSchema = z.string().trim().regex(/^[0-9a-f]{32,48}$/i, 'composite_hash must be a library media hash');
const groupIdSchema = z.number().int().positive().optional().describe('Save into this custom image group (default: group "스프라이트")');
const groupPathSchema = z.string().trim().min(1).max(1024).optional().describe("Save into this group path, created when missing, e.g. '스프라이트/Kona'. Use instead of group_id.");
const waitSchema = z.number().min(0).max(120).optional().describe('Seconds to wait for the result before returning the job id (default 60; chat max 30)');

const extractOptionShape = {
  start_time: z.number().min(0).optional().describe('Start time in seconds (default 0)'),
  end_time: z.number().positive().nullable().optional().describe('End time in seconds (default: end of video)'),
  interval_seconds: z.number().positive().optional().describe('Take one frame every N seconds (default 0.1); used when sample_count is 0'),
  sample_count: z.number().int().min(0).max(256).optional().describe('0 = interval sampling, 2..256 = this many evenly spread frames'),
  background_mode: z.enum(['none', 'key']).optional().describe("'key' removes a key-colour background (default), 'none' keeps it"),
  key_colors: z.array(z.string().regex(/^#?[0-9a-fA-F]{6}$/)).min(1).max(8).optional().describe("Background colours as #RRGGBB (default ['#FF00FF'] magenta). Despill takes exactly one."),
  despill: z.boolean().optional().describe('Remove key-colour spill from edges (default true with one key colour)'),
  tolerance: z.number().min(0).max(1).optional().describe('Key tolerance 0..1 (default 0.10, or 0.08 with despill)'),
  softness: z.number().min(0).max(1).optional().describe('Edge softness 0..1 (default 0.05, or 0.92 with despill)'),
  edge_cleanup: z.boolean().optional().describe('Despill edge refinement (default true)'),
  auto_crop: z.boolean().optional().describe('Crop every frame to the union of visible pixels (default true)'),
  alpha_threshold: z.number().int().min(0).max(255).optional().describe('Alpha counted as visible for auto crop (default 20)'),
  crop: z.object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().positive(), height: z.number().int().positive() }).optional()
    .describe('Pre-crop in source video pixels'),
  resize_mode: z.enum(['none', 'contain', 'cover', 'stretch']).optional().describe('Frame resize mode (default none)'),
  output_width: z.number().int().min(0).max(4096).optional().describe('Frame width for resize (0 = keep aspect)'),
  output_height: z.number().int().min(0).max(4096).optional().describe('Frame height for resize (0 = keep aspect)'),
  remove_duplicate_frames: z.boolean().optional().describe('Drop near-identical consecutive frames (default false)'),
  frame_similarity_threshold: z.number().min(0).max(1).optional().describe('Similarity treated as duplicate (default 0.99)'),
  columns: z.number().int().min(0).max(64).optional().describe('Sheet columns 1..64 (0 = most square layout)'),
  spacing: z.number().int().min(0).max(64).optional().describe('Pixels between cells (default 0)'),
  output_format: z.enum(['png', 'webp']).optional().describe('Sheet format (default png)'),
  output_quality: z.number().int().min(1).max(100).optional().describe('WebP quality (default 90)'),
};
const extractOptionsSchema = z.object(extractOptionShape).optional().describe('Extraction options; omit for the web defaults');

type ExtractOptionsArgs = z.infer<z.ZodObject<typeof extractOptionShape>>;

function toExtractOptions(args: ExtractOptionsArgs | undefined): SpriteExtractOptionsInput {
  if (!args) return {};
  const options: SpriteExtractOptionsInput = {
    startTime: args.start_time,
    endTime: args.end_time,
    intervalSeconds: args.interval_seconds,
    sampleCount: args.sample_count,
    backgroundMode: args.background_mode,
    keyColors: args.key_colors,
    despill: args.despill,
    tolerance: args.tolerance,
    softness: args.softness,
    edgeCleanup: args.edge_cleanup,
    autoCrop: args.auto_crop,
    alphaThreshold: args.alpha_threshold,
    cropX: args.crop?.x,
    cropY: args.crop?.y,
    cropWidth: args.crop?.width,
    cropHeight: args.crop?.height,
    resizeMode: args.resize_mode,
    outputWidth: args.output_width,
    outputHeight: args.output_height,
    removeDuplicateFrames: args.remove_duplicate_frames,
    frameSimilarityThreshold: args.frame_similarity_threshold,
    columns: args.columns,
    spacing: args.spacing,
    outputFormat: args.output_format,
    outputQuality: args.output_quality,
  };
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as SpriteExtractOptionsInput;
}

function groupTarget(groupId: number | undefined, groupPath: string | undefined): SpriteGroupTarget {
  if (groupId !== undefined && groupPath !== undefined) throw new Error('Specify at most one of group_id or group_path');
  return { groupId, groupPath };
}

/** Output hashes of a finished sprite job (sheets, normalised sheets, animation). */
function outputHashes(result: unknown): string[] {
  if (!result || typeof result !== 'object') return [];
  const record = result as { saved?: { compositeHash?: string } | null; items?: Array<{ compositeHash?: string }>; sheets?: Array<{ compositeHash?: string }> };
  return [record.saved?.compositeHash, ...(record.items ?? []).map((item) => item.compositeHash), ...(record.sheets ?? []).map((sheet) => sheet.compositeHash)]
    .filter((hash): hash is string => typeof hash === 'string');
}

/** Library inputs the model picks by hash must be ready, not hidden and within its content rating (as media edits). */
async function requireReadableInputs(context: McpRequestContext, hashes: string[]) {
  const limit = contextContentLimit(context);
  for (const hash of hashes) {
    await readableMedia(hash, limit).catch((error: Error) => { throw new Error(`${hash}: ${error.message}`); });
  }
}

/** Whether every listed media may reach the model behind `context` bundled in a ZIP: not hidden, within its rating. */
async function allShareable(context: McpRequestContext, hashes: string[]) {
  for (const hash of hashes) {
    if (!await mediaWithinContextRating(context, hash) || ImageSafetyService.isHidden(MediaMetadataModel.findByHash(hash)?.rating_score)) return false;
  }
  return true;
}

/** Above this many outputs, links are not signed inline; the caller asks get_media_download for the ones it needs. */
const INLINE_DOWNLOAD_MAX = 5;
const DOWNLOAD_HINT = 'More than 5 outputs: call get_media_download with the composite_hashes you need (up to 50 per call).';

/** A download descriptor for a saved library file; null without the HTTP transport (no URL to give) or when it is gone. */
async function mediaDownload(context: McpRequestContext, compositeHash: string) {
  if (!context.baseUrl || !await mediaWithinContextRating(context, compositeHash)) return null;
  return McpArtifactService.createMediaDescriptor(compositeHash, context.baseUrl, context.requester).catch(() => null);
}

/**
 * Downloads for a finished job's outputs. A batch pairs every source video with its sheet (or why it has none), in
 * request order, with the video's library file name, so callers can match sheets to their own files.
 */
async function jobDownloads(context: McpRequestContext, job: RuntimeJobRecord, result: Record<string, unknown> | null) {
  if (!result) return {};
  if (job.kind === 'sprite-extract-batch') {
    const items = Array.isArray(result.items) ? result.items as ExtractBatchItem[] : [];
    const zip = result.zip as { workspaceId: string; fileName: string } | null | undefined;
    const inline = items.filter((item) => item.compositeHash).length <= INLINE_DOWNLOAD_MAX;
    return {
      ...(inline ? {} : { download_hint: DOWNLOAD_HINT }),
      items: await Promise.all(items.map(async (item) => ({
        video_hash: item.videoHash,
        video_name: findLibraryMedia(item.videoHash)?.name ?? null,
        status: item.status,
        sheet_hash: item.compositeHash ?? null,
        ...(item.frameCount !== undefined ? { frame_count: item.frameCount } : {}),
        ...(item.error ? { error: item.error } : {}),
        ...(item.compositeHash && inline ? { download: await mediaDownload(context, item.compositeHash) } : {}),
      }))),
      ...(zip && context.baseUrl && await allShareable(context, items.flatMap((item) => item.compositeHash ? [item.compositeHash] : [])) ? { zip_download: await McpArtifactService.createSpriteFramesDescriptor(zip.workspaceId, zip.fileName, context.baseUrl, context.requester).catch(() => null) } : {}),
    };
  }
  const hashes = outputHashes(result);
  return {
    ...(hashes.length > INLINE_DOWNLOAD_MAX ? { download_hint: DOWNLOAD_HINT }
      : hashes.length ? { downloads: await Promise.all(hashes.map(async (hash) => ({ composite_hash: hash, download: await mediaDownload(context, hash) }))) } : {}),
    ...(typeof result.workspaceId === 'string' && typeof result.zipFileName === 'string' && context.baseUrl && await allShareable(context, hashes)
      ? { zip_download: await McpArtifactService.createSpriteFramesDescriptor(result.workspaceId, result.zipFileName, context.baseUrl, context.requester).catch(() => null) } : {}),
  };
}

/** Kind-specific facts of a finished job, instead of its raw result (internal workspace IDs, hashes listed elsewhere). */
function jobSummary(kind: string, result: Record<string, unknown> | null) {
  if (!result) return {};
  if (kind === 'sprite-extract') {
    const extract = result as unknown as ExtractJobResult;
    return { frame_count: extract.frameCount, removed_frame_count: extract.removedFrameCount, frame_size: [extract.frameWidth, extract.frameHeight], sheet: extract.sheet, ...(extract.saved ? { group_id: extract.saved.groupId } : {}) };
  }
  if (kind === 'sprite-extract-batch') {
    const { total, succeeded, failed, skipped, stopped } = result as unknown as ExtractBatchJobResult;
    return { total, succeeded, failed, skipped, stopped };
  }
  if (kind === 'sprite-normalize') {
    const normalized = result as unknown as NormalizeJobResult;
    return {
      sheets: normalized.sheets.map((sheet) => ({
        source: sheet.source, output_filename: sheet.outputFilename, width: sheet.width, height: sheet.height,
        ...(sheet.compositeHash ? { composite_hash: sheet.compositeHash } : {}),
        ...(sheet.report ? { report: sheet.report } : {}),
        ...(Array.isArray(sheet.warnings) && sheet.warnings.length ? { warnings: sheet.warnings } : {}),
      })),
      failures: normalized.failures,
      ...(normalized.common ? { common: normalized.common } : {}),
    };
  }
  if (kind === 'sprite-animation') {
    const animation = result as unknown as AnimationJobResult;
    return { mime_type: animation.mimeType, frame_count: animation.frameCount, frame_size: [animation.frameWidth, animation.frameHeight], ...(animation.saved ? { group_id: animation.saved.groupId } : {}) };
  }
  return {};
}

async function describeJob(context: McpRequestContext, job: RuntimeJobRecord) {
  const done = job.status === 'completed';
  if (done && job.kind === 'sprite-normalize') job = RuntimeJobStore.get(job.jobId, { includeResultFile: true }) ?? job;
  const result = done ? job.result as Record<string, unknown> | null : null;
  return {
    job_id: job.jobId,
    kind: job.kind,
    status: job.status,
    phase: job.phase,
    progress: job.progress,
    ...(job.message ? { message: job.message } : {}),
    ...(job.failureMessage ? { error: job.failureMessage } : {}),
    ...(job.errors.length > 0 ? { item_errors: job.errors } : {}),
    ...(done ? { composite_hashes: outputHashes(result), ...jobSummary(job.kind, result), ...(await jobDownloads(context, job, result)) } : { next: 'Call get_sprite_job with job_id and wait_seconds (it waits for the job, up to 30 in chat) until status is completed.' }),
    ...(done && job.kind === 'sprite-extract' && result?.buildId ? { build_id: result.buildId, frames_download: 'download_sprite_frames with build_id (kept about 1 hour)' } : {}),
  };
}

function requireSpriteJob(jobId: string, requester: SpriteRequester): RuntimeJobRecord {
  const ownership = RuntimeJobStore.getOwnership(jobId);
  const job = ownership ? RuntimeJobStore.get(jobId) : null;
  if (!ownership || !job || !isSpriteJobKind(job.kind)) throw new Error(`Sprite job not found: ${jobId}`);
  if (requester.accountType !== 'admin' && ownership.requestedByAccountId !== requester.accountId) throw new Error('Resource is not accessible to this account.');
  return job;
}

async function startAndWait(context: McpRequestContext, start: () => RuntimeJobRecord | Promise<RuntimeJobRecord>, waitSeconds: number | undefined) {
  const job = await start();
  const finished = await waitForRuntimeJob(job.jobId, resolveMcpInlineWaitMs(context.source, waitSeconds));
  return textResult(await describeJob(context, finished ?? job));
}

export function registerSpriteTools(server: McpServer, context: McpRequestContext): void {
  server.registerTool(
    'get_video_info',
    { description: 'Probe a library video (or animated GIF/WebP) for sprite extraction: size, fps, duration, frame count.', inputSchema: z.object({ composite_hash: hashSchema }) },
    async ({ composite_hash }) => {
      try {
        await requireReadableInputs(context, [composite_hash]);
        return textResult(await probeLibraryVideo(composite_hash));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'extract_sprite_sheet',
    { description: 'Extract video frames into a sprite sheet with background removal, crop and resize. Returns a saved hash/download or job_id for get_sprite_job. On frame/range errors, check get_video_info and adjust options.', inputSchema: z.object({
      composite_hash: hashSchema.optional().describe('Library video hash; use exactly one of composite_hash or data_url'),
      data_url: z.string().optional().describe('Video as a base64 data URL (video/*, image/gif, image/webp) when it is not in the library yet; it is uploaded to group "스프라이트/원본 영상" first'),
      options: extractOptionsSchema,
      frame_indices: z.array(z.number().int().min(0)).min(1).max(256).optional().describe('Exact source frame numbers (strictly increasing); overrides interval/count sampling'),
      save: z.boolean().optional().describe('Save the sheet to the library (default true)'),
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      wait_seconds: waitSchema,
    }) },
    async ({ composite_hash, data_url, options, frame_indices, save, group_id, group_path, wait_seconds }) => {
      try {
        if ((composite_hash === undefined) === (data_url === undefined)) throw new Error('Specify exactly one of composite_hash or data_url');
        const target = groupTarget(group_id, group_path);
        const requester = requesterOf(context);
        if (composite_hash) await requireReadableInputs(context, [composite_hash]);
        const videoHash = composite_hash ?? await ingestVideoDataUrl(data_url as string);
        return await startAndWait(context, () => startExtractJob({
          videoHash,
          options: toExtractOptions(options),
          frameIndices: frame_indices,
          save: save === false ? null : target,
          requester,
        }), wait_seconds);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'extract_sprite_sheets_batch',
    { description: 'Extract and save one sheet per video using shared options. Returns job_id for get_sprite_job; finished items pair source hash/name with sheet hash/download or error in request order. Retry only failed sources after correcting their errors.', inputSchema: z.object({
      composite_hashes: z.array(hashSchema).min(1).max(100).describe('Library video hashes (1..100, no duplicates)'),
      options: extractOptionsSchema,
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      zip: z.boolean().optional().describe('Also pack the saved sheets and a manifest into one ZIP (zip_download in the finished job; default false)'),
      wait_seconds: waitSchema,
    }) },
    async ({ composite_hashes, options, group_id, group_path, zip, wait_seconds }) => {
      try {
        const target = groupTarget(group_id, group_path);
        const requester = requesterOf(context);
        await requireReadableInputs(context, composite_hashes);
        return await startAndWait(context, () => startExtractBatchJob({ videoHashes: composite_hashes, options: toExtractOptions(options), save: target, zip: zip === true, requester }), wait_seconds ?? 0);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'normalize_sprite_sheets',
    { description: 'Normalise sprite sheets; returns saved hashes/downloads or job_id for get_sprite_job. Delivery rejects clipping rather than losing pixels: adjust cell size, scale or pivot on failure.', inputSchema: z.object({
      sheets: z.array(z.object({
        composite_hash: hashSchema,
        columns: z.number().int().min(1).max(256),
        rows: z.number().int().min(1).max(256),
        frame_count: z.number().int().min(1).max(256).describe('Frames actually used (the last row may be partial)'),
        input_spacing: z.number().int().min(0).max(64).optional().describe('Pixels between input cells (default 0)'),
        output_columns: z.number().int().min(1).max(256).optional().describe('Output columns (default: same as input, at most frame_count)'),
        read_order: z.enum(['row_major', 'column_major']).optional(),
        custom_anchor_x: z.number().min(0).optional().describe("Anchor X in input cell pixels (anchor_policy 'custom')"),
        custom_anchor_y: z.number().min(0).optional().describe("Anchor Y in input cell pixels (anchor_policy 'custom')"),
      })).min(1).max(500),
      mode: z.enum(['per_sheet', 'group', 'delivery']).optional().describe('Default per_sheet; per_sheet/group preserve pixels around the original anchor; delivery requires fixed-cell, body-height and pivot options in delivery'),
      delivery: z.object({
        frame_size: z.tuple([z.number().int().positive(), z.number().int().positive()]).describe('[width, height] of each output cell'),
        body_height: z.number().positive(),
        bottom_margin: z.number().int().nonnegative().optional(),
        pivot: z.enum(['feet', 'center']).optional().describe('Default feet; center keeps offsets from the first frame box centre'),
        foot_band: z.number().int().nonnegative().optional().describe('Lowest opaque rows used for planted-foot X (default 3)'),
        pivot_alpha_threshold: z.number().int().min(1).max(255).optional().describe('Default 200'),
        scale_by_frame: z.boolean().optional().describe('Scale each frame by its own box height instead of reference heights'),
        reference_height: z.number().positive().optional(),
        reference_height_end: z.number().positive().optional().describe('Linear interpolation from reference_height'),
        reference_height_curve: z.array(z.number().positive()).min(1).optional().describe('Evenly spaced reference heights; two or more points override linear interpolation, one point uses reference_height/end'),
      }).optional(),
      alpha_threshold: z.number().int().min(0).max(255).optional().describe('Alpha counted as visible (default 20)'),
      padding: z.number().int().min(0).max(256).optional().describe('Transparent padding around the content (default 2)'),
      output_spacing: z.number().int().min(0).max(64).optional().describe('Pixels between output cells (default 0)'),
      anchor_policy: z.enum(['center', 'bottom_center', 'custom']).optional().describe('Default bottom_center'),
      output_format: z.enum(['png', 'webp']).optional(),
      output_quality: z.number().int().min(1).max(100).optional(),
      save: z.boolean().optional().describe('Save the normalised sheets to the library (default true)'),
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      wait_seconds: waitSchema,
    }) },
    async (args) => {
      try {
        const target = groupTarget(args.group_id, args.group_path);
        const requester = requesterOf(context);
        await requireReadableInputs(context, args.sheets.map((sheet) => sheet.composite_hash));
        const options = Object.fromEntries(Object.entries({
          mode: args.mode,
          delivery: args.delivery ? {
            frameWidth: args.delivery.frame_size[0], frameHeight: args.delivery.frame_size[1],
            bodyHeight: args.delivery.body_height, bottomMargin: args.delivery.bottom_margin ?? 0,
            pivot: args.delivery.pivot ?? 'feet', footBand: args.delivery.foot_band ?? 3,
            pivotAlphaThreshold: args.delivery.pivot_alpha_threshold ?? 200, scaleByFrame: args.delivery.scale_by_frame ?? false,
            referenceHeight: args.delivery.reference_height, referenceHeightEnd: args.delivery.reference_height_end,
            referenceHeightCurve: args.delivery.reference_height_curve,
          } : undefined,
          alphaThreshold: args.alpha_threshold,
          padding: args.padding,
          outputSpacing: args.output_spacing,
          anchorPolicy: args.anchor_policy,
          outputFormat: args.output_format,
          outputQuality: args.output_quality,
        }).filter(([, value]) => value !== undefined));
        return await startAndWait(context, () => startNormalizeJob({
          sheets: args.sheets.map((sheet) => ({
            imageHash: sheet.composite_hash,
            options: Object.fromEntries(Object.entries({
              columns: sheet.columns,
              rows: sheet.rows,
              frameCount: sheet.frame_count,
              inputSpacing: sheet.input_spacing,
              outputColumns: sheet.output_columns,
              readOrder: sheet.read_order,
              customAnchorX: sheet.custom_anchor_x,
              customAnchorY: sheet.custom_anchor_y,
            }).filter(([, value]) => value !== undefined)) as never,
          })),
          options,
          save: args.save === false ? null : target,
          requester,
        }), args.wait_seconds);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'normalize_sprite_sources',
    { description: 'Make opaque key-colour motion sources, not transparent sprites; originals stay. Returns hashes, borderExact/nearKeyCount/passed reports and ZIP, or job_id for get_sprite_job. On clipping, reduce scale or offsets.', inputSchema: z.object({
      composite_hashes: z.array(hashSchema).min(1).max(500),
      input: z.enum(['image', 'last_frame']).optional().describe('Default image: flatten alpha, snap near-key pixels, square-pad without stretching, LANCZOS resize and expand to canvas. last_frame: final video frame directly to canvas; video/* only, not GIF/WebP.'),
      key_color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe('Opaque background colour; default #FF00FF, any #RRGGBB'),
      tolerance: z.number().nonnegative().optional().describe('Euclidean RGB snap distance (default 40)'),
      work_size: z.number().int().positive().optional().describe('Default 1024; image mode only'),
      canvas_size: z.number().int().positive().optional().describe('Default 1600'),
      bottom_margin: z.number().int().nonnegative().optional().describe('Image bottom anchor only; default 0'),
      anchor: z.enum(['bottom', 'center']).optional().describe('Image canvas placement, default bottom'),
      keep: z.enum(['both', 'work', 'canvas']).optional().describe('Default both; last_frame always returns canvas only'),
      scale: z.number().positive().max(1).optional().describe('Last-frame uniform scale, centred (default 1)'),
      offset_x: z.number().int().optional().describe('Last-frame horizontal offset; rejects visible clipping'),
      offset_y: z.number().int().optional().describe('Last-frame vertical offset; rejects visible clipping'),
      save: z.boolean().optional().describe('Save PNGs to library (default true)'),
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      wait_seconds: waitSchema,
    }) },
    async (args) => {
      try {
        const options = Object.fromEntries(Object.entries({
          input: args.input, keyColor: args.key_color, tolerance: args.tolerance,
          workSize: args.work_size, canvasSize: args.canvas_size, bottomMargin: args.bottom_margin,
          anchor: args.anchor, keep: args.keep, scale: args.scale, offsetX: args.offset_x, offsetY: args.offset_y,
        }).filter(([, value]) => value !== undefined));
        await requireReadableInputs(context, args.composite_hashes);
        return await startAndWait(context, () => startSourceNormalizeJob({
          hashes: args.composite_hashes, options, requester: requesterOf(context),
          save: args.save === false ? null : groupTarget(args.group_id, args.group_path),
        }), args.wait_seconds);
      } catch (error) { return errorResult(error); }
    },
  );

  server.registerTool(
    'create_sprite_animation',
    { description: 'Animate sprite-sheet cells in row order; returns a saved hash/download or job_id for get_sprite_job. If the grid is invalid, correct columns, rows and frame_count before retrying.', inputSchema: z.object({
      composite_hash: hashSchema.describe('Library sprite sheet hash'),
      columns: z.number().int().min(1).max(256),
      rows: z.number().int().min(1).max(256),
      frame_count: z.number().int().min(1).max(256).describe('Frames to play (the last row may be partial)'),
      spacing: z.number().int().min(0).max(64).optional().describe('Pixels between cells (default 0)'),
      fps: z.number().min(1).max(60).optional().describe('Frames per second (default 12)'),
      output_format: z.enum(['webp', 'gif', 'mp4']).optional().describe('Default webp'),
      background_color: z.string().regex(/^#?[0-9a-fA-F]{6}$/).optional().describe('MP4 only: colour behind transparent pixels'),
      save: z.boolean().optional().describe('Save the animation to the library (default true)'),
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      wait_seconds: waitSchema,
    }) },
    async (args) => {
      try {
        const target = groupTarget(args.group_id, args.group_path);
        const requester = requesterOf(context);
        await requireReadableInputs(context, [args.composite_hash]);
        const options = Object.fromEntries(Object.entries({
          columns: args.columns,
          rows: args.rows,
          frameCount: args.frame_count,
          spacing: args.spacing,
          fps: args.fps,
          outputFormat: args.output_format,
          backgroundColor: args.background_color,
        }).filter(([, value]) => value !== undefined)) as Parameters<typeof startAnimationJob>[0]['options'];
        return await startAndWait(context, () => startAnimationJob({ sheetHash: args.composite_hash, options, save: args.save === false ? null : target, requester }), args.wait_seconds);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'get_sprite_job',
    { description: 'Get or wait for a sprite job; returns status, progress, a result summary and saved hashes, with downloads for up to 5 outputs (more: get_media_download). Wait instead of repeated checks. If missing, verify the returned job_id; do not restart a pending job.', inputSchema: z.object({ job_id: z.string().uuid(), wait_seconds: z.number().min(0).max(600).optional().describe('Seconds to wait for the job to finish before answering (default 0; external max 600, chat max 30)') }) },
    async ({ job_id, wait_seconds }) => {
      try {
        const job = requireSpriteJob(job_id, requesterOf(context));
        if (!wait_seconds) return textResult(await describeJob(context, job));
        return textResult(await describeJob(context, (await waitForRuntimeJob(job_id, Math.min(wait_seconds, isChatMcpSource(context.source) ? 30 : 600) * 1000)) ?? job));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'download_sprite_frames',
    { description: 'Download extracted sprite frames as a ZIP; requires Streamable HTTP. If the build expired, extract again to obtain a new build_id.', inputSchema: z.object({
      build_id: z.string().uuid().describe('Finished extract_sprite_sheet build ID; kept about 1 hour'),
      format: z.enum(['png', 'webp']).optional().describe('Frame image format (default png)'),
      quality: z.number().int().min(1).max(100).optional().describe('WebP quality (default 90)'),
      crop: z.object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().positive(), height: z.number().int().positive() }).optional()
        .describe('Crop inside each frame cell'),
    }) },
    async ({ build_id, format, quality, crop }) => {
      try {
        if (!context.baseUrl) throw new Error('Artifact downloads require the Streamable HTTP transport');
        const source = requireBuild(build_id, requesterOf(context)).meta.source.compositeHash;
        if (source && !await allShareable(context, [source])) throw new Error('Frames ZIP is not available');
        const zip = await buildFramesZip(build_id, { format, quality, crop }, requesterOf(context));
        const artifact = await McpArtifactService.createSpriteFramesDescriptor(zip.workspaceId, zip.file.split(/[\\/]/).pop() as string, context.baseUrl, context.requester);
        if (!artifact) throw new Error('Frames ZIP is not available');
        return textResult({ build_id, frame_count: zip.frameCount, artifact });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

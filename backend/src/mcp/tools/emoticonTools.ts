import fs from 'fs';
import type { McpServer } from '@modelcontextprotocol/server';
import { previewImage } from '../../services/imagePreview';
import { requireContextRight } from '../../middleware/featureAccess';
import { z } from 'zod';
import { db } from '../../database/init';
import { GroupModel } from '../../models/Group';
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel';
import { MEDIA_ROW_ID_COLUMN } from '../../services/autoTagIndexService';
import { EMOTICON_PROMPT_BUDGET, EmoticonService } from '../../services/emoticonService';
import { requireFileStoreOwner } from '../../services/fileStoreAccess';
import { FileStoreService } from '../../services/fileStoreService';
import { GroupPathService } from '../../services/groupPathService';
import { placeholdersFor, sortedUniqueChunks } from '../../utils/sqlInChunks';
import { FRAMES_PER_SHEET_DEFAULT, FRAMES_PER_SHEET_MAX, MEDIA_FRAMES_DEFAULT, MEDIA_FRAMES_MAX, extractMediaFrames, frameSheets } from '../../services/mediaFrames';
import { MediaPostprocessVisibilityService } from '../../services/mediaPostprocessVisibilityService';
import { ImageSafetyService } from '../../services/imageSafetyService';
import { CONTENT_RATING_BLOCKED, libraryMediaAllowed, storedFileAllowed } from '../../services/contentRating';
import { contextContentLimit, RATING_RESTRICTED_TEXT, ratingRestrictedHashes } from '../../services/codex-chat/chatContentRating';
import { isChatMcpSource, type McpRequestContext } from '../context';
import { errorResult, textResult } from '../toolResults';

const VIEW_MAX_IMAGES = 6;

const groupIdSchema = z.number().int().positive().optional().describe('Custom image group ID');
const groupPathSchema = z.string().trim().min(1).max(1024).optional().describe("Existing custom group path, e.g. 'Emoticons/Kona'. Use instead of group_id.");

function resolveGroup(groupId?: number, groupPath?: string) {
  if ((groupId !== undefined) === (groupPath !== undefined)) throw new Error('Specify exactly one of group_id or group_path');
  const id = groupPath !== undefined ? GroupPathService.resolve(groupPath, { create: false })?.groupId : groupId;
  if (id === undefined || !GroupModel.findById(id)) throw new Error(`Group not found: ${groupPath ?? groupId}`);
  return id;
}

/** Up to 10 tags per image (characters first, then by score), for a whole page in one query per chunk. */
function topTags(compositeHashes: string[]) {
  const tags = new Map<string, string[]>();
  for (const chunk of sortedUniqueChunks(compositeHashes)) {
    const rows = db.prepare(`
      SELECT composite_hash, tag_key FROM (
        SELECT m.composite_hash, t.tag_key, ROW_NUMBER() OVER (
          PARTITION BY m.composite_hash ORDER BY CASE t.tag_type WHEN 'character' THEN 0 ELSE 1 END, mat.score DESC
        ) AS rank
        FROM media_metadata m
        JOIN media_auto_tags mat ON mat.media_id = m.${MEDIA_ROW_ID_COLUMN}
        JOIN auto_tag_terms t ON t.term_id = mat.term_id
        WHERE m.composite_hash IN (${placeholdersFor(chunk)}) AND t.tag_type IN ('general', 'character')
      ) WHERE rank <= 10 ORDER BY composite_hash, rank
    `).all(...chunk) as Array<{ composite_hash: string; tag_key: string }>;
    for (const row of rows) tags.set(row.composite_hash, [...(tags.get(row.composite_hash) ?? []), row.tag_key]);
  }
  return tags;
}

export function registerEmoticonTools(server: McpServer, context: McpRequestContext): void {
  const chat = isChatMcpSource(context.source);
  server.registerTool(
    'list_emoticon_groups',
    { description: 'List chat emoticon groups (custom groups whose images carry keywords a chat writes as &*keyword*&), with image and keyword counts.', inputSchema: z.object({}) },
    () => {
      try {
        return textResult({ groups: EmoticonService.listGroups(), promptBudget: EMOTICON_PROMPT_BUDGET });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'list_emoticons',
    { description: `List group images, keywords and filenames; explicit=false means filename-derived keywords. include_tags adds top tags (default ${chat ? 'false' : 'true'}; one image's full tags: get_image_metadata). Above the model content rating, rating_restricted hides tags. Use view_images to inspect; if the group is missing, list_image_groups.`, inputSchema: z.object({
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).optional().describe(`Default ${chat ? 25 : 100}`),
      include_tags: z.boolean().optional(),
    }) },
    ({ group_id, group_path, offset, limit = chat ? 25 : 100, include_tags = !chat }) => {
      try {
        const groupId = resolveGroup(group_id, group_path);
        const group = EmoticonService.findGroup(groupId);
        const entries = EmoticonService.listEntries(groupId, undefined, { visibleOnly: true });
        const page = entries.slice(offset, offset + limit);
        const restricted = ratingRestrictedHashes(context, page.map((entry) => entry.compositeHash));
        const tags = include_tags ? topTags(page.flatMap((entry) => restricted.has(entry.compositeHash) ? [] : [entry.compositeHash])) : null;
        return textResult({
          group: { id: groupId, name: group?.name, emoticon_enabled: group?.emoticon_enabled === 1 },
          total: entries.length,
          offset,
          entries: page.map((entry) => ({
            composite_hash: entry.compositeHash,
            keywords: entry.keywords,
            explicit: entry.explicit,
            file_name: entry.fileName,
            mime_type: entry.mimeType,
            ...(restricted.has(entry.compositeHash) ? { ...(tags ? { tags: RATING_RESTRICTED_TEXT } : {}), rating_restricted: true } : tags ? { tags: tags.get(entry.compositeHash) ?? [] } : {}),
          })),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'set_emoticon_keywords',
    { description: 'Set group image emoticon keywords; returns per-item results. To set up a group: list_emoticons for it, look at the images with view_images in small batches when available (otherwise judge from file names and tags), then give each image a few short keywords. Each keyword belongs to one image per group: clashes are skipped. Choose distinct keywords and retry only clashing items.', inputSchema: z.object({
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      items: z.array(z.object({
        composite_hash: z.string().trim().min(1),
        keywords: z.array(z.string().trim().min(1).max(40)).max(12).nullable().describe('Short natural words; first is main. null restores filename-derived keyword; [] removes all.'),
      })).min(1).max(200),
    }) },
    ({ group_id, group_path, items }) => {
      try {
        const groupId = resolveGroup(group_id, group_path);
        return textResult(EmoticonService.setKeywords(groupId, items.map((item) => ({ compositeHash: item.composite_hash, keywords: item.keywords }))));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'set_emoticon_group',
    { description: 'Enable/disable a custom group for chat emoticons; returns its new state. Profiles can link only enabled groups. If missing, select a group from list_image_groups.', inputSchema: z.object({
      group_id: groupIdSchema,
      group_path: groupPathSchema,
      enabled: z.boolean(),
    }) },
    ({ group_id, group_path, enabled }) => {
      try {
        const groupId = resolveGroup(group_id, group_path);
        GroupModel.update(groupId, { emoticon_enabled: enabled });
        return textResult({ group_id: groupId, emoticon_enabled: enabled });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'view_images',
    { description: 'View small image previews, using the first frame for animations; requires a vision model. Returns per-image errors for unavailable sources; select another source rather than retrying an inaccessible image.', inputSchema: z.object({
      composite_hashes: z.array(z.string().trim().min(1)).max(VIEW_MAX_IMAGES).optional().describe(`Library images; provide hashes and/or file_ids, at most ${VIEW_MAX_IMAGES} combined`),
      file_ids: z.array(z.string().regex(/^[a-f0-9]{32}$/)).max(VIEW_MAX_IMAGES).optional().describe('Shared stored image files; may combine with library hashes'),
    }) },
    async ({ composite_hashes = [], file_ids = [] }) => {
      if (composite_hashes.length + file_ids.length === 0) return errorResult(new Error('Give composite_hashes or file_ids'));
      if (composite_hashes.length + file_ids.length > VIEW_MAX_IMAGES) return errorResult(new Error(`At most ${VIEW_MAX_IMAGES} images at a time`));
      const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];
      const limit = contextContentLimit(context);
      for (const hash of composite_hashes) {
        try {
          const metadata = MediaMetadataModel.findByHash(hash);
          const file = metadata && MediaPostprocessVisibilityService.isReadyRecord(metadata) && !ImageSafetyService.isHidden(metadata.rating_score) ? EmoticonService.activeFile(hash) : null;
          if (!file || !fs.existsSync(file.path) || file.mimeType?.startsWith('video/')) throw new Error('not an available image');
          if (!await libraryMediaAllowed(hash, limit)) throw new Error(CONTENT_RATING_BLOCKED);
          content.push({ type: 'text', text: `composite_hash ${hash}:` });
          content.push({ type: 'image', data: await previewImage(file.path), mimeType: 'image/jpeg' });
        } catch (error) {
          content.push({ type: 'text', text: `composite_hash ${hash}: ${error instanceof Error ? error.message : 'unavailable'}` });
        }
      }
      for (const id of file_ids) {
        try {
          const { entry, filePath } = FileStoreService.resolveFile(requireFileStoreOwner(context.requester), id);
          if (!entry.mimeType?.startsWith('image/')) throw new Error('not an image file');
          if (!await storedFileAllowed(id, limit)) throw new Error(CONTENT_RATING_BLOCKED);
          content.push({ type: 'text', text: `file_id ${id} (${entry.name}):` });
          content.push({ type: 'image', data: await previewImage(filePath), mimeType: 'image/jpeg' });
        } catch (error) {
          content.push({ type: 'text', text: `file_id ${id}: ${error instanceof Error ? error.message : 'unavailable'}` });
        }
      }
      return { content };
    },
  );

  server.registerTool(
    'view_media_frames',
    { description: 'View video or animated GIF/WebP as numbered frame sheets with time labels; requires a vision model. Narrow the range or reduce frames_per_image for detail. On range/source errors, correct the range or select an available source.', inputSchema: z.object({
      composite_hash: z.string().trim().min(1).optional().describe('Library media; use exactly one of composite_hash or file_id; requires content.read'),
      file_id: z.string().regex(/^[a-f0-9]{32}$/).optional().describe('Shared stored media file; use instead of composite_hash'),
      count: z.number().int().min(1).max(MEDIA_FRAMES_MAX).optional().describe(`Frames spread evenly over the clip or selected range (default ${MEDIA_FRAMES_DEFAULT})`),
      frames_per_image: z.number().int().min(1).max(FRAMES_PER_SHEET_MAX).optional().describe(`Frames tiled into one picture (default ${FRAMES_PER_SHEET_DEFAULT}); 1 sends each frame alone and larger`),
      start_seconds: z.number().min(0).optional().describe('Range start in seconds; omit for clip start'),
      end_seconds: z.number().positive().optional().describe('Range end in seconds; omit for clip end'),
    }) },
    async ({ composite_hash, file_id, count, frames_per_image, start_seconds, end_seconds }) => {
      try {
        if (!composite_hash === !file_id) throw new Error('Give exactly one of composite_hash or file_id');
        let filePath: string;
        let mimeType: string | null;
        let label: string;
        if (composite_hash) {
          // The tool itself needs no permission in a chat; library media still needs what viewing it on the web needs.
          requireContextRight(context, 'read');
          const metadata = MediaMetadataModel.findByHash(composite_hash);
          const file = metadata && MediaPostprocessVisibilityService.isReadyRecord(metadata) && !ImageSafetyService.isHidden(metadata.rating_score) ? EmoticonService.activeFile(composite_hash) : null;
          if (!file || !fs.existsSync(file.path)) throw new Error('not an available media item');
          if (!await libraryMediaAllowed(composite_hash, contextContentLimit(context))) throw new Error(CONTENT_RATING_BLOCKED);
          ({ path: filePath, mimeType } = file);
          label = `composite_hash ${composite_hash}`;
        } else {
          const { entry, filePath: storedPath } = FileStoreService.resolveFile(requireFileStoreOwner(context.requester), file_id!);
          if (!await storedFileAllowed(file_id!, contextContentLimit(context))) throw new Error(CONTENT_RATING_BLOCKED);
          filePath = storedPath;
          mimeType = entry.mimeType;
          label = `file_id ${file_id} (${entry.name})`;
        }
        const result = await extractMediaFrames(filePath, mimeType, { count, start: start_seconds, end: end_seconds });
        const sheets = await frameSheets(result.frames, frames_per_image);
        // The pictures carry only the frame numbers; the times (and animation frame indices) travel here as text.
        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [{
          type: 'text',
          text: `${label}: ${JSON.stringify({
            kind: result.kind,
            duration_seconds: result.duration,
            total_frames: result.totalFrames,
            frames: result.frames.map((frame, position) => ({ number: position + 1, time_seconds: frame.time, ...(frame.index === null ? {} : { animation_frame: frame.index }) })),
          })}\nEach picture tiles numbered frames in time order, left to right then top to bottom; the number is in each frame's top-left corner.`,
        }];
        for (const sheet of sheets) {
          content.push({ type: 'text', text: sheet.count === 1 ? `frame ${sheet.first}:` : `frames ${sheet.first}-${sheet.first + sheet.count - 1} (${sheet.columns}x${sheet.rows}):` });
          content.push({ type: 'image', data: sheet.data, mimeType: 'image/jpeg' });
        }
        return { content };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

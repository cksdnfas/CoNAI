import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { SERVICE_TYPES } from '@conai/shared';
import { ImageSearchModel } from '../../models/Image/ImageSearchModel';
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel';
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository';
import { AutoTagSearchService } from '../../services/autoTagSearchService';
import { MediaPostprocessVisibilityService } from '../../services/mediaPostprocessVisibilityService';
import { AutoTagSearchParams, TagFilter } from '../../types/autoTag';
import { isChatMcpSource, type McpRequestContext } from '../context';
import { McpArtifactService } from '../../services/mcpArtifactService';
import { ImageSafetyService } from '../../services/imageSafetyService';
import { CONTENT_RATING_BLOCKED, libraryMediaAllowed } from '../../services/contentRating';
import { contextContentLimit, hideRatingRestrictedRows, hideRatingRestrictedText, historyWithinContextRating, ratingRestrictedHashes } from '../../services/codex-chat/chatContentRating';
import { AuthAccount } from '../../models/AuthAccount';
import { db } from '../../database/init';
import { searchImagesByText, similarImagesByVector, type ImageVectorHit } from '../../services/embeddings/imageIndex';
import { embeddingFeatureOn } from '../../services/aiWorker/textEmbeddingService';
import { errorResult, textResult } from '../toolResults';

function sanitizeMetadata(metadata: Record<string, unknown>, includeHeavyFields: boolean) {
  const excluded = new Set(['original_file_path', 'thumbnail_path', 'storage_path', 'path']);
  // Raw dumps plus search/dedup index columns: same data as the prompt fields, or internal state.
  const heavy = new Set([
    'color_histogram', 'raw_metadata', 'raw_exif', 'metadata_json', 'raw_nai_parameters',
    'pos_prompt_normalized', 'neg_prompt_normalized', 'auto_prompt_normalized',
    'pos_prompt_fingerprint', 'neg_prompt_fingerprint', 'auto_prompt_fingerprint',
    'perceptual_hash', 'dhash', 'ahash', 'pixel_hash', 'auto_tag_state', 'metadata_extraction_status', 'media_id',
  ]);
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => (
    !excluded.has(key) && (includeHeavyFields || !(heavy.has(key) || /^(?:prompt_similarity|postprocess)_/.test(key)))
  )));
}

/** Descriptive text of a media_metadata row (prompts, captions, generation parameters, auto tags). */
const METADATA_TEXT_FIELDS = [
  'prompt', 'negative_prompt', 'character_prompt_text', 'raw_nai_parameters', 'auto_tags', 'lora_models', 'model_references',
  'pos_prompt_normalized', 'neg_prompt_normalized', 'auto_prompt_normalized', 'raw_metadata', 'raw_exif', 'metadata_json',
];

/** Said in the descriptions of tools that hide text above the caller's content rating. */
const RATING_RESTRICTED_NOTE = ' Above the model content rating, rating_restricted hides prompts/tags/metadata text, not IDs or sizes.';

/** Said in the descriptions of searches that leave out media above the caller's content rating. */
const RATING_EXCLUDED_NOTE = ' Unrated media and media above the model content rating are excluded.';

export function registerImageTools(server: McpServer, context: McpRequestContext): void {
  // 이미지 고급 검색
  server.registerTool(
    'search_images',
    { description: 'Search library metadata; returns paged media summaries with hashes and media_type. For visual subject matter use search_images_by_meaning.' + RATING_EXCLUDED_NOTE, inputSchema: z.object({
      search_text: z.string().optional().describe('Search in positive prompts'),
      negative_text: z.string().optional().describe('Search in negative prompts'),
      ai_tool: z.string().optional().describe('Filter by AI tool (e.g., "ComfyUI", "NovelAI", "Stable Diffusion")'),
      model_name: z.string().optional().describe('Filter by model name'),
      min_width: z.number().int().optional().describe('Minimum image width'),
      max_width: z.number().int().optional().describe('Maximum image width'),
      min_height: z.number().int().optional().describe('Minimum image height'),
      max_height: z.number().int().optional().describe('Maximum image height'),
      start_date: z.string().optional().describe('Start date filter (YYYY-MM-DD)'),
      end_date: z.string().optional().describe('End date filter (YYYY-MM-DD)'),
      group_id: z.number().int().optional().describe('Filter by group ID'),
      media_type: z.enum(['image', 'video', 'animated']).optional().describe('Only still images, videos, or animated GIFs'),
      page: z.number().int().min(1).default(1).describe('Page number'),
      limit: z.number().int().min(1).max(100).default(20).describe('Results per page'),
      sort_by: z.enum(['upload_date', 'filename', 'file_size', 'width', 'height']).default('upload_date').describe('Sort field'),
      sort_order: z.enum(['ASC', 'DESC']).default('DESC').describe('Sort order'),
    }) },
    async (params) => {
      try {
        const { page, limit, sort_by, sort_order, ...searchParams } = params;

        const result = await ImageSearchModel.advancedSearch(
          searchParams,
          page,
          limit,
          sort_by,
          sort_order,
          undefined,
          contextContentLimit(context)
        );

        // 응답 크기를 줄이기 위해 핵심 필드만 추출
        const images = result.images.map((img: any) => ({
          composite_hash: img.composite_hash,
          media_type: img.mime_type?.startsWith('video/') ? 'video' : img.mime_type === 'image/gif' ? 'animated' : 'image',
          mime_type: img.mime_type ?? null,
          duration: img.duration ?? null,
          width: img.width,
          height: img.height,
          ai_tool: img.ai_tool,
          model_name: img.model_name,
          prompt: img.prompt ? (img.prompt.length > 200 ? img.prompt.substring(0, 200) + '...' : img.prompt) : null,
          negative_prompt: img.negative_prompt ? (img.negative_prompt.length > 100 ? img.negative_prompt.substring(0, 100) + '...' : img.negative_prompt) : null,
          seed: img.seed,
          steps: img.steps,
          cfg_scale: img.cfg_scale,
          sampler: img.sampler,
          first_seen_date: img.first_seen_date,
          file_size: img.file_size,
        }));

        return textResult({
          images,
          total: result.total,
          page,
          limit,
        });
      } catch (error) {
        return errorResult(`Error searching images: ${(error as Error).message}`);
      }
    }
  );

  server.registerTool(
    'get_media_download',
    { description: 'Get original library media download links; requires Streamable HTTP and permitted content ratings. Links expire in about 15 minutes; call again to refresh. If missing, confirm the hash with search_images.', inputSchema: z.object({
      composite_hashes: z.array(z.string().trim().regex(/^(?:[0-9a-f]{48}|[0-9a-f]{32})$/, 'composite_hash must be a library media hash')).min(1).max(50),
    }) },
    async ({ composite_hashes }) => {
      try {
        if (!context.baseUrl) throw new Error('Artifact downloads require the Streamable HTTP transport');
        const baseUrl = context.baseUrl;
        // A model that fetches the link could look at the file, so the content rating ceiling applies here too.
        const limit = contextContentLimit(context);
        const items = await Promise.all([...new Set(composite_hashes)].map(async (hash) => {
          if (!await libraryMediaAllowed(hash, limit)) return { composite_hash: hash, error: CONTENT_RATING_BLOCKED };
          const artifact = await McpArtifactService.createMediaDescriptor(hash, baseUrl, context.requester);
          return artifact ? { composite_hash: hash, artifact } : { composite_hash: hash, error: 'not found or not available' };
        }));
        return textResult({ items });
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: (error as Error).message }] };
      }
    }
  );

  // 이미지 메타데이터 상세 조회
  server.registerTool(
    'get_image_metadata',
    { description: 'Get library metadata, including auto_tags tagger confidence and Kaloscope artist scores. If missing, confirm the hash with search_images.' + RATING_RESTRICTED_NOTE, inputSchema: z.object({
      composite_hash: z.string().describe('The 48-character composite hash of the image'),
      include_heavy_fields: z.boolean().default(false).describe('Also include raw NAI parameters, raw metadata, histogram, normalized prompts and internal hashes/index state'),
    }) },
    async ({ composite_hash, include_heavy_fields }) => {
      try {
        const metadata = MediaMetadataModel.findByHash(composite_hash);

        if (!metadata || !MediaPostprocessVisibilityService.isReadyRecord(metadata) || ImageSafetyService.isHidden(metadata.rating_score)) {
          return errorResult(`Image with hash ${composite_hash} not found`);
        }

        const shown = sanitizeMetadata(metadata as unknown as Record<string, unknown>, include_heavy_fields);
        return textResult(ratingRestrictedHashes(context, [composite_hash]).size ? hideRatingRestrictedText(shown, METADATA_TEXT_FIELDS) : shown);
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  // 이미지 생성 이력 조회
  server.registerTool(
    'get_generation_history',
    { description: `Get paged generation history summaries${isChatMcpSource(context.source) ? '; lists omit download artifacts, pass history_id for one record\'s artifact' : ' and artifacts'}. Use get_generation_history_request for reusable settings.` + RATING_RESTRICTED_NOTE, inputSchema: z.object({
      service_type: z.enum(SERVICE_TYPES).optional().describe('Filter by service type'),
      generation_status: z.enum(['pending', 'processing', 'completed', 'failed']).optional().describe('Filter by generation status'),
      history_id: z.number().int().positive().optional().describe('Return one history record by ID'),
      workflow_id: z.number().int().positive().optional().describe('Filter by workflow ID'),
      workflow_name: z.string().optional().describe('Filter by workflow name'),
      created_after: z.string().optional().describe('Filter by inclusive creation timestamp'),
      created_before: z.string().optional().describe('Filter by inclusive creation timestamp'),
      limit: z.number().int().min(1).max(100).default(20).describe('Number of records to return'),
      offset: z.number().int().min(0).default(0).describe('Offset for pagination'),
    }) },
    async ({ service_type, generation_status, history_id, workflow_id, workflow_name, created_after, created_before, limit, offset }) => {
      try {
        const filters: any = { limit, offset };
        if (context.requester?.accountId !== null && context.requester) {
          const account = AuthAccount.findById(context.requester.accountId);
          if (!account || account.status !== 'active') throw new Error('History requires an active account');
          if (account.account_type !== 'admin') {
            filters.requested_by_account_id = account.id;
            filters.requested_by_account_type = account.account_type;
          }
        }
        if (history_id) filters.ids = [history_id];
        if (service_type) filters.service_type = service_type;
        if (generation_status) filters.generation_status = generation_status;
        if (workflow_id) filters.workflow_id = workflow_id;
        if (workflow_name) filters.workflow_name = workflow_name;
        if (created_after) filters.created_after = created_after;
        if (created_before) filters.created_before = created_before;

        const records = HistoryQueryRepository.findAllWithMetadata(filters);
        const total = HistoryQueryRepository.countListRecords(filters);

        // 응답 크기를 줄이기 위해 핵심 필드만 추출; 채팅 목록은 행마다 서명 링크를 만들지 않는다(history_id 단건 조회에서 제공)
        const chatList = !history_id && isChatMcpSource(context.source);
        const summary = await Promise.all(records.map(async (r) => {
          const workflowDeleted = r.workflow_deleted === true || r.workflow_deleted === 1;
          const artifact = !chatList && r.id && context.baseUrl && await historyWithinContextRating(context, r.id)
            ? await McpArtifactService.createHistoryDescriptor(r.id, context.baseUrl, context.requester)
            : null;
          return {
            id: r.id,
            queue_job_id: r.queue_job_id,
            service_type: r.service_type,
            generation_status: r.generation_status,
            created_at: r.created_at,
            completed_at: r.completed_at,
            workflow_id: r.workflow_id,
            workflow_name: r.workflow_name,
            workflow_deleted: workflowDeleted,
            positive_prompt: r.positive_prompt ? (r.positive_prompt.length > 200 ? r.positive_prompt.substring(0, 200) + '...' : r.positive_prompt) : null,
            negative_prompt: r.negative_prompt ? (r.negative_prompt.length > 100 ? r.negative_prompt.substring(0, 100) + '...' : r.negative_prompt) : null,
            width: r.actual_width ?? r.width,
            height: r.actual_height ?? r.height,
            nai_model: r.nai_model,
            nai_seed: r.nai_seed,
            composite_hash: r.actual_composite_hash ?? r.composite_hash,
            ...(chatList ? {} : { artifact }),
            error_message: r.error_message,
          };
        }));

        return textResult({
          records: hideRatingRestrictedRows(context, summary, ['positive_prompt', 'negative_prompt']),
          total,
          limit,
          offset,
        });
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  // 자동 태그 기반 이미지 검색
  server.registerTool(
    'search_images_by_tags',
    { description: 'Searches library images only (use search_danbooru for the Danbooru tag dictionary). Returns paged image summaries for automatic tags. Use search_images_by_meaning for plain descriptions. Correct reported filter errors before retrying.' + RATING_EXCLUDED_NOTE, inputSchema: z.object({
      tags: z.string().optional().describe('Comma-separated tag names to search (e.g. "long_hair, blue_eyes, school_uniform")'),
      min_tag_score: z.number().min(0).max(1).optional().describe('Minimum confidence score for tag matching (0-1)'),
      character: z.string().optional().describe('Character name to search for'),
      rating: z.enum(['general', 'sensitive', 'questionable', 'explicit']).optional().describe('Filter by dominant rating category'),
      min_rating_score: z.number().optional().describe('Minimum weighted rating score'),
      max_rating_score: z.number().optional().describe('Maximum weighted rating score'),
      has_auto_tags: z.boolean().optional().describe('Filter by auto-tag existence (true=tagged only, false=untagged only)'),
      search_text: z.string().optional().describe('Search in positive prompts'),
      ai_tool: z.string().optional().describe('Filter by AI tool (e.g. "ComfyUI", "NovelAI")'),
      model_name: z.string().optional().describe('Filter by model name'),
      page: z.number().int().min(1).default(1).describe('Page number'),
      limit: z.number().int().min(1).max(100).default(20).describe('Results per page'),
      sort_by: z.enum(['upload_date', 'filename', 'file_size', 'width', 'height']).default('upload_date').describe('Sort field'),
      sort_order: z.enum(['ASC', 'DESC']).default('DESC').describe('Sort order'),
    }) },
    async (params) => {
      try {
        // 평면 파라미터 → AutoTagSearchParams 변환
        const autoTagParams: AutoTagSearchParams = {
          has_auto_tags: params.has_auto_tags,
          page: params.page,
          limit: params.limit,
          sortBy: params.sort_by,
          sortOrder: params.sort_order,
        };

        // 태그 파싱
        if (params.tags) {
          const tagNames = params.tags.split(',').map(t => t.trim()).filter(t => t.length > 0);
          autoTagParams.general_tags = tagNames.map(tag => {
            const filter: TagFilter = { tag };
            if (params.min_tag_score !== undefined) {
              filter.min_score = params.min_tag_score;
            }
            return filter;
          });
        }

        // 캐릭터 필터
        if (params.character) {
          autoTagParams.character = { name: params.character };
        }

        // 레이팅 필터
        if (params.rating) {
          autoTagParams.rating = {
            [params.rating]: { min: 0.5 },
          };
        }

        // 레이팅 스코어 필터
        if (params.min_rating_score !== undefined || params.max_rating_score !== undefined) {
          autoTagParams.rating_score = {
            min_score: params.min_rating_score,
            max_score: params.max_rating_score,
          };
        }

        // 유효성 검증
        const validation = AutoTagSearchService.validateSearchParams(autoTagParams);
        if (!validation.valid) {
          return errorResult(`Invalid parameters: ${validation.errors.join(', ')}`);
        }

        // 기본 검색 파라미터
        const basicSearchParams = {
          search_text: params.search_text,
          ai_tool: params.ai_tool,
          model_name: params.model_name,
        };

        const result = await ImageSearchModel.searchByAutoTags(autoTagParams, basicSearchParams, contextContentLimit(context));

        const images = result.images.map((img: any) => ({
          composite_hash: img.composite_hash,
          width: img.width,
          height: img.height,
          ai_tool: img.ai_tool,
          model_name: img.model_name,
          prompt: img.prompt ? (img.prompt.length > 200 ? img.prompt.substring(0, 200) + '...' : img.prompt) : null,
          seed: img.seed,
          first_seen_date: img.first_seen_date,
          rating_score: img.rating_score,
        }));

        return textResult({
          images,
          total: result.total,
          page: params.page,
          limit: params.limit,
        });
      } catch (error) {
        return errorResult(`Error searching by tags: ${(error as Error).message}`);
      }
    }
  );

  // 뜻(설명)으로 이미지 검색 — 이미지 임베딩
  server.registerTool(
    'search_images_by_meaning',
    { description: 'Find images by visual meaning, ranked by similarity (cosine × 100; about 64+ matches). Use search_images for prompt text. If disabled, ask an admin to enable 이미지 임베딩 in Settings › 자동 › 임베딩.' + RATING_EXCLUDED_NOTE, inputSchema: z.object({
      text: z.string().trim().min(1).max(MEANING_QUERY_MAX_CHARS).describe('What the image shows, in plain words (English matches best)'),
      limit: z.number().int().min(1).max(VECTOR_TOOL_MAX_LIMIT).default(20).describe('Results to return'),
    }) },
    async ({ text, limit }, ctx) => {
      try {
        if (!embeddingFeatureOn('imageSearch')) return errorResult(IMAGE_SEARCH_OFF);
        const hits = await searchImagesByText(text, limit, { signal: ctx?.mcpReq?.signal, ratingLimit: contextContentLimit(context) });
        if (!hits) return errorResult('The embedding model did not answer (the AI runtime may not be installed or is still loading). Try again in a moment.');
        const images = vectorHitSummaries(hits);
        return textResult({ images, total: images.length, query: text });
      } catch (error) {
        return errorResult(`Error searching by meaning: ${(error as Error).message}`);
      }
    }
  );

  // 한 이미지와 내용·화풍이 비슷한 이미지 — 상세 화면의 내용 유사 / 화풍 유사
  server.registerTool(
    'find_similar_images',
    { description: 'Find similar library images, ranked by similarity (cosine × 100). Missing vector: wait for image indexing or run Kaloscope with style vectors enabled, according to basis.' + RATING_EXCLUDED_NOTE, inputSchema: z.object({
      composite_hash: z.string().trim().regex(/^(?:[0-9a-f]{48}|[0-9a-f]{32})$/, 'composite_hash must be a library media hash').describe('The image to compare against'),
      basis: z.enum(['content', 'style']).describe('content: similar subject matter, requires image embeddings enabled; style: similar drawing style, requires saved Kaloscope style vectors'),
      limit: z.number().int().min(1).max(VECTOR_TOOL_MAX_LIMIT).default(20).describe('Results to return'),
    }) },
    async ({ composite_hash, basis, limit }) => {
      try {
        const target = MediaMetadataModel.findByHash(composite_hash);
        if (!target || !MediaPostprocessVisibilityService.isReadyRecord(target) || ImageSafetyService.isHidden(target.rating_score)) {
          return errorResult(`Image with hash ${composite_hash} not found`);
        }
        if (basis === 'content' && !embeddingFeatureOn('imageSearch')) return errorResult(IMAGE_SEARCH_OFF);
        const hits = similarImagesByVector(composite_hash, basis, limit, contextContentLimit(context));
        if (!hits) {
          return errorResult(basis === 'style'
            ? 'This image has no style vector yet (Kaloscope with style vectors on has to run on it first; Settings › 자동 › Kaloscope › 화풍 벡터 저장).'
            : 'This image has no image vector yet (it is still waiting to be indexed).');
        }
        const images = vectorHitSummaries(hits);
        return textResult({ images, total: images.length, basis, composite_hash });
      } catch (error) {
        return errorResult(`Error finding similar images: ${(error as Error).message}`);
      }
    }
  );
}

const MEANING_QUERY_MAX_CHARS = 500;
const VECTOR_TOOL_MAX_LIMIT = 50;
const IMAGE_SEARCH_OFF = 'Image search by meaning is off. An administrator turns it on in Settings › 자동 › 임베딩 (이미지 임베딩); the library is then indexed in the background.';

/** The hits as short library rows, in hit order (hits are already limited to images the library shows). */
function vectorHitSummaries(hits: ImageVectorHit[]) {
  if (hits.length === 0) return [];
  const rows = db.prepare(`
    SELECT im.composite_hash, im.width, im.height, im.ai_tool, im.model_name, im.prompt, im.first_seen_date, f.mime_type
    FROM media_metadata im
    LEFT JOIN image_files f ON im.composite_hash = f.composite_hash AND f.file_status = 'active'
    WHERE im.composite_hash IN (${hits.map(() => '?').join(', ')})
    GROUP BY im.composite_hash
  `).all(...hits.map((hit) => hit.compositeHash)) as Array<{ composite_hash: string; width: number | null; height: number | null; ai_tool: string | null; model_name: string | null; prompt: string | null; first_seen_date: string | null; mime_type: string | null }>;
  const byHash = new Map(rows.map((row) => [row.composite_hash, row]));
  return hits.flatMap((hit) => {
    const row = byHash.get(hit.compositeHash);
    if (!row) return [];
    return [{
      composite_hash: row.composite_hash,
      similarity: Math.round(hit.score * 1000) / 10,
      media_type: row.mime_type?.startsWith('video/') ? 'video' : row.mime_type === 'image/gif' ? 'animated' : 'image',
      width: row.width,
      height: row.height,
      ai_tool: row.ai_tool,
      model_name: row.model_name,
      prompt: row.prompt ? (row.prompt.length > 200 ? `${row.prompt.substring(0, 200)}...` : row.prompt) : null,
      first_seen_date: row.first_seen_date,
    }];
  });
}

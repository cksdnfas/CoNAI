import crypto from 'crypto';
import { stringifyRequestJson } from '../../utils/stableRequestJson';
import { IMAGE_API_MAX_REFERENCES, IMAGE_API_PROVIDERS, SERVICE_TYPES, getGeminiImageModelCapabilities, type ChatAssetOwner, type ServiceType } from '@conai/shared';
import { chatAssetOwner } from '../../services/codex-chat/chatAssetOwner';
import { linkChatGeneration, requireActiveChatReply } from '../../services/codex-chat/chatReplyRegistry';
import { audioCandidatesByQueueJob } from '../../services/audio/audioJobCandidates';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { GenerationQueueModel } from '../../models/GenerationQueue';
import { WorkflowModel } from '../../models/Workflow';
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository';
import { externalizeQueueInputDataUrls } from '../../services/generation-queue/queueInputStore';
import { GenerationQueueService } from '../../services/generationQueueService';
import { enqueueGenerationJobs, type EnqueueGenerationJobsOptions } from '../../services/generation-queue/queueEnqueue';
import { hasRefModEntryRunKey } from '../../services/generation-queue/queueRefModEntryLink';
import { codexGenerationRequestSchema, getCodexModelSuggestions, parseCodexGenerationRequest } from '../../services/codexGenerationOptions';
import { imageApiGenerationRequestSchema, parseImageApiGenerationRequest, validateImageApiMediaInputs } from '../../services/imageApi/imageApiRequest';
import { getImageApiModelOptions } from '../../services/imageApi/imageApiProviders';
import { hasImageApiKey } from '../../services/imageApi/imageApiKeys';
import { buildGenerationHistoryRequestSnapshot } from '../../services/generationHistoryRequestSnapshot';
import { McpArtifactService } from '../../services/mcpArtifactService';
import { hideRatingRestrictedText, historyWithinContextRating, RATING_RESTRICTED_TEXT, ratingRestrictedHashes } from '../../services/codex-chat/chatContentRating';
import { normalizeWorkflowNumericPromptValues } from '../../services/workflowNumericFieldPolicy';
import { parseGenerationQueueRoutingTag } from '../../services/generationQueueRouting';
import { assertChatNaiSampleCount, isChatMcpSource, type McpRequestContext } from '../context';
import { normalizeMcpWorkflowInputs, parseMcpMarkedFields, requireChatWorkflowInputs } from '../../services/comfyui/comfyWorkflowInputs';
import { validateComfyPromptData } from '../../services/prepareComfyPromptData';
import { createMcpQueueImageGrant, createPluginPublicQueueImageGrant, createTrustedQueueImageGrant, MCP_QUEUE_IMAGE_GRANT_KEY, requireCurrentMcpKeyImagePermission } from '../../services/generation-queue/queueMcpImageGrant';
import { mcpGroupPathSchema, resolveMcpTargetGroup } from './mcpTargetGroup';
import { requireMcpResourceOwner, requireMcpToolAccess } from '../toolAccess';
import { requesterHasRight, requireContextRight, requireRequesterRight } from '../../middleware/featureAccess';
import { validateMcpToolArguments } from '../requestSecurity';
import { requireChatAssetGeneration } from '../../services/codex-chat/chatAssetAccess';
import { COMFY_SEED_RULE } from '../../services/comfyui/seedControl';
import type { McpRequester } from '../context';
import { errorResult, textResult } from '../toolResults';
import {
  describeMcpGenerationJobRouting,
  getMcpGenerationRoutingOptions,
  getMcpGenerationRoutingRules,
  resolveMcpGenerationRoutingInput,
} from '../../services/generation-queue/generationJobRouting';

/** Build the semantic request hash used to detect conflicting idempotent retries. */
export function buildIdempotencyRequestHash(value: Record<string, unknown>) {
  return crypto.createHash('sha256').update(stringifyRequestJson(value, 'legacy-locale')).digest('hex');
}

/** Scope idempotency to the authenticated MCP key, with one local transport fallback. */
export function resolveIdempotencyScope(context: McpRequestContext) {
  if (isChatMcpSource(context.source) && context.requester) return `chat-account:${context.requester.accountId ?? 'bootstrap'}`;
  return context.keyId ? `mcp-key:${context.keyId}` : 'mcp-local';
}


async function describeJob(jobId: number, context: McpRequestContext) {
  const job = GenerationQueueModel.findListRecordById(jobId);
  if (!job) return null;
  requireMcpResourceOwner(context, job);
  const histories = !context.requester || requesterHasRight(context.requester, 'read')
    ? HistoryQueryRepository.findAllWithMetadata({ queue_job_id: jobId, limit: 100 }) : [];
  const artifacts = context.baseUrl
    ? (await Promise.all(histories.map(async (history) => {
        if (!history.id || !(await historyWithinContextRating(context, history.id))) return [];
        const base = await McpArtifactService.createHistoryDescriptor(history.id, context.baseUrl as string, context.requester);
        const svg = await McpArtifactService.createHistorySvgDescriptor(history.id, context.baseUrl as string, context.requester);
        return [base, svg].filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
      }))).flat()
    : [];
  const audioIds = audioCandidatesByQueueJob([jobId]).get(jobId) ?? [];
  const workflow = job.workflow_id ? WorkflowModel.findByIdIncludingDeleted(job.workflow_id) : null;
  const workflowDeleted = Boolean(job.workflow_id && (!workflow || workflow.deleted_at));
  // The queue summary may hold the start of the prompt (the UI saves it there), so it follows the results' rating.
  const restricted = ratingRestrictedHashes(context, histories.map((history) => history.actual_composite_hash ?? history.composite_hash)).size > 0;
  return {
    ...job,
    ...(restricted ? { request_summary: RATING_RESTRICTED_TEXT, rating_restricted: true } : {}),
    routing: describeMcpGenerationJobRouting(job),
    workflow_deleted: workflowDeleted,
    workflow_availability: workflowDeleted ? '삭제된 워크플로우(사용 불가)' : 'available',
    history_ids: histories.map((history) => history.id),
    artifacts,
    // Sounds the run saved (audio workspace, 생성 탭 project): playable in the reply and the generation history.
    ...(audioIds.length ? { audio_candidate_ids: audioIds } : {}),
  };
}

/** Wait until one job finishes or the timeout passes, then describe it; `finished` false means it is still going. */
export async function waitForMcpGenerationJob(context: McpRequestContext, jobId: number, timeoutMs: number) {
  const record = GenerationQueueModel.findListRecordById(jobId);
  if (!record) return null;
  requireMcpResourceOwner(context, record);
  const finished = Boolean(await GenerationQueueService.waitForTerminalJob(jobId, { timeoutMs }));
  const job = await describeJob(jobId, context);
  return job ? { finished, ...job } : null;
}

export type McpGenerationJobInput = {
  service_type: ServiceType;
  workflow_id?: number;
  server_id?: number;
  server_tag?: string;
  inputs?: Record<string, unknown>;
  request_payload?: Record<string, unknown>;
  group_id?: number;
  group_path?: string;
  priority?: number;
  idempotency_key?: string;
  /** Shown in the queue; the default names the service. */
  request_summary?: string;
};

/**
 * Create one durable generation job for an MCP caller (submit_generation_job and the chat generation presets):
 * routing, ComfyUI input normalization, idempotent retries and ownership. Returns the job as the tools describe it.
 */
/** `afterReply`: a picture an `after` generation preset writes once its reply is finished (chatGenerationPrompting). */
export async function enqueueMcpGenerationJob(context: McpRequestContext, input: McpGenerationJobInput, toolName = 'submit_generation_job', options: { maxPayloadBytes?: number; afterReply?: boolean } = {}) {
  return enqueueGenerationJob(context, input, toolName, options);
}

/** Admin asset jobs use the same normalization/routing without claiming an active chat reply. */
export async function enqueueProfileAssetGenerationJob(requester: McpRequester, profileId: ChatAssetOwner | number, input: McpGenerationJobInput, recordJob: (jobId: number) => void, maxPayloadBytes?: number) {
  requireChatAssetGeneration(requester, profileId, input.service_type);
  return enqueueGenerationJob({ scopes: ['generate'], requester }, input, 'profile_assets', { assetOwner: chatAssetOwner(profileId), recordJob, maxPayloadBytes });
}

async function enqueueGenerationJob(context: McpRequestContext, input: McpGenerationJobInput, toolName: string, options: { maxPayloadBytes?: number; assetOwner?: ChatAssetOwner; recordJob?: (jobId: number) => void; afterReply?: boolean }) {
  // An `after` picture is queued once its reply ended; the tool call that asked for it ran while the reply did.
  if (context.chatContext && !options.afterReply) requireActiveChatReply(context.chatContext);
  if (isChatMcpSource(context.source)) requireMcpToolAccess(context, toolName, input, options.afterReply ? 'after-reply' : 'reply');
  const { service_type, workflow_id, server_id, server_tag, inputs, request_payload, group_id, group_path, priority = 100, idempotency_key, request_summary } = input;
  if (request_payload && Object.prototype.hasOwnProperty.call(request_payload, MCP_QUEUE_IMAGE_GRANT_KEY)) {
    throw new Error('MCP queue image authorization is server-issued');
  }
  if (hasRefModEntryRunKey(request_payload)) throw new Error('RefMod entry link is server-issued');
  let usesImages = false;
  let usesComfyLibrary = false;
  const requireManagedMedia = () => { usesImages = true; requireRequesterRight(context.requester, 'read'); };
  if (isChatMcpSource(context.source)) validateMcpToolArguments(input, requireManagedMedia);
  const normalizedServerTag = parseGenerationQueueRoutingTag(server_tag, 'server_tag');
  if (server_id != null && normalizedServerTag !== undefined) {
    throw new Error('server_id and server_tag cannot be combined');
  }
  if (service_type !== 'comfyui' && (server_id != null || normalizedServerTag !== undefined)) {
    throw new Error('server_id and server_tag are only valid for comfyui jobs');
  }
  const idempotencyScope = idempotency_key ? options.assetOwner ? 'chat-assets' : resolveIdempotencyScope(context) : null;
  const requestHash = idempotency_key
    ? buildIdempotencyRequestHash({
        service_type,
        workflow_id: workflow_id ?? null,
        server_id: server_id ?? null,
        server_tag: normalizedServerTag ?? null,
        inputs: inputs ?? null,
        request_payload: request_payload ?? null,
        group_id: group_id ?? null,
        ...(group_path ? { group_path } : {}),
        priority,
      })
    : null;

  if (idempotency_key && idempotencyScope && requestHash) {
    const existing = GenerationQueueModel.findIdempotentJob(idempotencyScope, idempotency_key);
    if (existing) {
      const ownedJob = GenerationQueueModel.findById(existing.job_id);
      if (isChatMcpSource(context.source) && ownedJob?.requested_by_account_id !== context.requester?.accountId) throw new Error('Idempotent generation job ownership mismatch');
      if (existing.request_hash !== requestHash) {
        throw new Error(`idempotency_key "${idempotency_key}" was already used with a different request payload`);
      }
      const job = await describeJob(existing.job_id, context);
      if (!job) throw new Error(`Idempotent queue job ${existing.job_id} no longer exists`);
      return { ...job, idempotency_key, idempotency_reused: true };
    }
  }

  let workflowName: string | null = null;
  let roleLimitWorkflow: EnqueueGenerationJobsOptions['roleLimitWorkflow'] = null;
  // ComfyUI jobs keep `inputs` only as the source of `prompt_data`: spreading the raw inputs into the payload
  // used to copy every node input (with its inline base64 media) next to the externalized prompt_data.
  let payload = request_payload ?? (service_type === 'comfyui' ? {} : inputs ?? {});
  let routing: ReturnType<typeof resolveMcpGenerationRoutingInput>;
  if (service_type === 'comfyui') {
    if (!workflow_id) throw new Error('workflow_id is required for ComfyUI jobs');
    const workflow = WorkflowModel.findByIdIncludingDeleted(workflow_id);
    if (!workflow || workflow.deleted_at) {
      const reference = HistoryQueryRepository.findWorkflowReference(workflow_id);
      if (!workflow && !reference) throw new Error(`Workflow with ID ${workflow_id} not found`);
      throw new Error(`삭제된 워크플로우(사용 불가): ${reference?.workflow_name ?? workflow?.name ?? `ID ${workflow_id}`}`);
    }
    if (!workflow.is_active) throw new Error(`Workflow with ID ${workflow_id} is inactive`);
    workflowName = workflow.name;
    roleLimitWorkflow = workflow;
    routing = resolveMcpGenerationRoutingInput({
      serviceType: service_type,
      workflowId: workflow_id,
      serverId: server_id,
      serverTag: normalizedServerTag,
    });
    const markedFields = parseMcpMarkedFields(workflow);
    if (isChatMcpSource(context.source)) validateMcpToolArguments(markedFields.map((field) => field.default_value), requireManagedMedia);
    const rawInputs = (inputs ?? payload.prompt_data ?? {}) as Record<string, unknown>;
    requireChatWorkflowInputs(context, markedFields, rawInputs);
    const suppliedInputs = normalizeWorkflowNumericPromptValues(
      markedFields,
      rawInputs,
    );
    // Externalized as a whole: a caller's request_payload may carry base64 outside prompt_data too.
    const normalizedInputs = normalizeMcpWorkflowInputs(markedFields, suppliedInputs);
    usesComfyLibrary = validateComfyPromptData(markedFields, normalizedInputs);
    if (usesComfyLibrary) {
      usesImages = true;
      if (!context.requester && context.keyGroup !== undefined) {
        if (!context.keyId) throw new Error('Invalid MCP key authorization for queued image input');
        requireCurrentMcpKeyImagePermission(context.keyId);
      } else {
        requireContextRight(context, 'read');
      }
    }
    payload = externalizeQueueInputDataUrls({
      ...payload,
      prompt_data: normalizedInputs,
    }).value;
    if (usesComfyLibrary && !context.requester && context.keyGroup !== undefined) {
      payload = { ...payload, [MCP_QUEUE_IMAGE_GRANT_KEY]: createMcpQueueImageGrant(context, workflow_id, payload.prompt_data as Record<string, unknown>) };
    } else if (usesComfyLibrary && !context.requester && context.keyGroup === undefined
      && (context.source === undefined || context.source === 'stdio')) {
      payload = { ...payload, [MCP_QUEUE_IMAGE_GRANT_KEY]: createTrustedQueueImageGrant('stdio', workflow_id, payload.prompt_data as Record<string, unknown>) };
    } else if (usesComfyLibrary && context.requester && context.source === 'plugin' && context.pluginPublicScope
      && !requesterHasRight({ accountId: context.requester.accountId, accountType: context.requester.accountType }, 'read')) {
      // A shared plugin page lent content.read for this submit; the queue re-checks the share when the job runs.
      payload = { ...payload, [MCP_QUEUE_IMAGE_GRANT_KEY]: createPluginPublicQueueImageGrant(context.pluginPublicScope, context.requester.accountId, workflow_id, payload.prompt_data as Record<string, unknown>) };
    }
  } else {
    routing = resolveMcpGenerationRoutingInput({
      serviceType: service_type,
      workflowId: workflow_id,
      serverId: server_id,
      serverTag: normalizedServerTag,
    });
    if (Object.keys(payload).length === 0) {
      throw new Error('request_payload is required for NovelAI, Codex and image API jobs');
    }
  }

  if (service_type === 'codex') {
    payload = await parseCodexGenerationRequest(payload);
  }
  if (service_type === 'image_api') {
    const parsedImageApi = parseImageApiGenerationRequest(payload);
    await validateImageApiMediaInputs(parsedImageApi);
    payload = parsedImageApi;
    if (!hasImageApiKey(parsedImageApi.provider)) throw new Error(`No ${parsedImageApi.provider} API key is configured on this server`);
  }
  if (service_type === 'novelai') {
    assertChatNaiSampleCount(context, (payload as Record<string, unknown>).n_samples);
  }

  // 경로는 없는 그룹을 만들기 때문에 다른 검증을 모두 통과한 뒤에 해석한다.
  const targetGroupId = resolveMcpTargetGroup(group_id, group_path);

  if (isChatMcpSource(context.source)) {
    requireMcpToolAccess(context, toolName, input, options.afterReply ? 'after-reply' : 'reply');
    // Delayed jobs recheck this server-issued grant before dispatch, rather than retaining submission authority.
    payload = { ...payload, __conaiChatGrant: { toolName, context, usesImages } };
  }
  if (options.assetOwner) {
    requireChatAssetGeneration(context.requester!, options.assetOwner, service_type);
    if (service_type === 'novelai' && payload.n_samples !== 1) throw new Error('자산 생성은 n_samples: 1이어야 해.');
    payload = { ...payload, __conaiAssetGrant: options.assetOwner.kind === 'profile' ? { profileId: options.assetOwner.id } : { settingId: options.assetOwner.id } };
  }
  if (options.maxPayloadBytes && Buffer.byteLength(JSON.stringify(payload)) > options.maxPayloadBytes) {
    throw new Error('NAI 기준 이미지가 포함된 작업 입력은 8MB까지 쓸 수 있어.');
  }
  if (service_type !== 'comfyui') {
    payload = externalizeQueueInputDataUrls(payload).value;
  }

  const createData = {
    service_type,
    // HTTP keys and chats may not jump ahead of the website queue (default 100); the hash above keeps the requested value.
    priority: (context.source === 'http' && !context.requester) || isChatMcpSource(context.source) ? Math.max(100, priority) : priority,
    workflow_id: workflow_id ?? null,
    workflow_name: workflowName,
    requested_group_id: targetGroupId ?? null,
    requested_server_id: routing.requestedServerId,
    requested_server_tag: routing.requestedServerTag,
    request_payload: payload,
    request_summary: request_summary ?? `MCP ${service_type} generation`,
    requested_by_account_id: context.requester?.accountId ?? null,
    requested_by_account_type: context.requester?.accountType ?? null,
  };
  // Same per-role workflow limit as the website queue; the chat's own account is the requester.
  const creation = enqueueGenerationJobs(createData, {
    idempotency: idempotency_key && idempotencyScope && requestHash ? { scope: idempotencyScope, key: idempotency_key, requestHash } : undefined,
    roleLimitWorkflow,
    withinTransaction: (created) => {
      if (requestHash && created.requestHash !== requestHash) {
        throw new Error(`idempotency_key "${idempotency_key}" was already used with a different request payload`);
      }
      options.recordJob?.(created.jobIds[0]);
    },
  });
  const jobId = creation.jobIds[0];
  if (!creation.reused) linkChatGeneration(context.chatContext, jobId);
  const job = await describeJob(jobId, context);
  return idempotency_key ? { ...job, idempotency_key, idempotency_reused: creation.reused } : job;
}

export function registerGenerationJobTools(server: McpServer, context: McpRequestContext): void {
  server.registerTool(
    'get_codex_generation_options',
    { description: 'Get the Codex request schema, model suggestions, attachment limits and size policy before submitting a Codex job. Includes editing, references and strict infill examples. If a model is unlisted, a custom ID is accepted.', inputSchema: z.object({}) },
    async () => textResult({
      ...await getCodexModelSuggestions(),
      request_schema: z.toJSONSchema(codexGenerationRequestSchema),
      default_model: 'Server Codex CLI default when model is omitted or empty',
      example: { service_type: 'codex', request_payload: { prompt: 'Create a blue ceramic teapot', model: '', operation: 'generate', size: '1024x1024', count: 1 } },
      edit_example: { service_type: 'codex', request_payload: { prompt: 'Change only the footwear to match the item', operation: 'edit', image: 'data:image/png;base64,...', references: [{ role: 'item', label: 'Footwear', data_url: 'data:image/png;base64,...' }], count: 1 } },
      strict_example: { service_type: 'codex', request_payload: { prompt: 'Edit only the white region', operation: 'infill', image: 'data:image/png;base64,...', mask: 'data:image/png;base64,...', preserve: 'strict', count: 1 } },
      limits: { attachments: 5, decoded_bytes_each: 10 * 1024 * 1024, decoded_bytes_total: 32 * 1024 * 1024, max_side: 4096 },
      size_policy: 'Size is requested, not guaranteed for advisory jobs. Strict infill replaces size with the measured source dimensions, rejects differently sized output, and saves verified lossless PNG without resizing. Its PNG mask must be opaque and contain black protected pixels; white edits and gray blends.',
    }),
  );

  server.registerTool(
    'get_image_api_generation_options',
    { description: 'Get the image API (OpenAI Images, Gemini/Nano Banana 3) request schema, configured providers, per-model capabilities, and limits before submitting service_type image_api. Every image is billed; Nano Banana 3 multi-layer, upscale, and svg_layering tasks can produce multiple outputs/artifacts.', inputSchema: z.object({}) },
    async () => textResult({
      providers: Object.fromEntries(await Promise.all(IMAGE_API_PROVIDERS.map(async (provider) => {
        const models = await getImageApiModelOptions(provider);
        return [provider, {
          configured: hasImageApiKey(provider),
          models: provider === 'gemini'
            ? models.map((model) => ({ ...model, capabilities: getGeminiImageModelCapabilities(model.id) }))
            : models,
          default_model: models[0]?.id,
          max_references: IMAGE_API_MAX_REFERENCES[provider],
        }];
      }))),
      request_schema: z.toJSONSchema(imageApiGenerationRequestSchema),
      example: { service_type: 'image_api', request_payload: { provider: 'openai', prompt: 'A blue ceramic teapot on a wooden table, soft daylight', size: '1536x1024', quality: 'medium' } },
      edit_example: { service_type: 'image_api', request_payload: { provider: 'gemini', model: 'gemini-nano-banana-3', prompt: 'Put the character from the first image into the scene of the second', references: [{ data_url: 'data:image/png;base64,...' }, { data_url: 'data:image/png;base64,...' }], aspect_ratio: '16:9', image_size: '2K', background: 'auto', thinking_level: 'medium' } },
      special_examples: {
        transparent: { service_type: 'image_api', request_payload: { provider: 'gemini', model: 'gemini-nano-banana-3', prompt: 'A brass compass icon, crisp silhouette edges', aspect_ratio: '1:1', image_size: '2K', background: 'transparent', output_format: 'png' } },
        upscale: { service_type: 'image_api', request_payload: { provider: 'gemini', model: 'gemini-nano-banana-3', task: 'upscale', references: [{ data_url: 'data:image/png;base64,...' }], image_size: '4K' } },
        mask_edit: { service_type: 'image_api', request_payload: { provider: 'gemini', model: 'gemini-nano-banana-3', task: 'mask_edit', prompt: 'Replace the mug inside the white mask area with a ceramic teapot', image: 'data:image/png;base64,...', mask: 'data:image/png;base64,...', image_size: '2K', thinking_level: 'medium' } },
        layer_decomposition: { service_type: 'image_api', request_payload: { provider: 'gemini', model: 'gemini-nano-banana-3', task: 'layer_decomposition', prompt: 'Decompose into 3 full-canvas registered layers: (1) background, (2) hero subject, (3) title text', references: [{ data_url: 'data:image/png;base64,...' }], aspect_ratio: '3:4', image_size: '2K', thinking_level: 'high' } },
        svg_layering: { service_type: 'image_api', request_payload: { provider: 'gemini', model: 'gemini-nano-banana-3', task: 'svg_layering', prompt: 'Minimalist mid-century jazz poster with editable title', aspect_ratio: '3:4', image_size: '2K', thinking_level: 'medium' } },
        grounding: { service_type: 'image_api', request_payload: { provider: 'gemini', model: 'gemini-nano-banana-3', prompt: 'Clean modern 5-day weather forecast chart for Seoul', aspect_ratio: '16:9', image_size: '2K', google_search: 'web_and_image' } },
      },
      notes: 'Prompts are natural language, not tag lists (omit prompt and aspect_ratio for Gemini task="upscale"). Options of the other provider are dropped. Nano Banana 3 supports 14 aspect ratios (including 1:4, 4:1, 1:8, 8:1), up to 8K (~$0.34/image), transparent RGBA PNG, thinking_level (minimal/medium/high), google_search grounding (web / web_and_image; not supported on upscale or 3.1 Flash Lite; billed per search query after free monthly quota), and special tasks (upscale, mask_edit, layer_decomposition, svg_layering). Ask before submitting many or 8K jobs: each costs money.',
    }),
  );

  server.registerTool(
    'get_generation_history_request',
    { description: 'Read saved generation request settings and result prompts; pruned requests may retain only prompts (image API: references with source_composite_hash/sha256). Reattach sources, masks and references when reusing: bytes and paths are omitted. rating_restricted hides prompts/payload. If missing, find another ID in get_generation_history.', inputSchema: z.object({ history_id: z.number().int().positive() }) },
    async ({ history_id }) => {
      const record = HistoryQueryRepository.findAllWithMetadata({ ids: [history_id], limit: 1 })[0];
      if (!record) return errorResult('Generation history not found');
      requireMcpResourceOwner(context, record, true);
      const snapshot = buildGenerationHistoryRequestSnapshot(record);
      const restricted = ratingRestrictedHashes(context, [record.actual_composite_hash ?? record.composite_hash]).size > 0;
      return textResult(restricted ? hideRatingRestrictedText(snapshot, ['request_payload', 'result_prompt', 'result_negative_prompt']) : snapshot);
    },
  );

  server.registerTool(
    'submit_generation_job',
    { description: `Queue generation asynchronously (durable; generate_comfyui waits instead); returns a job ID immediately. NovelAI: keep n_samples=1 to avoid extra Anlas cost. ${isChatMcpSource(context.source) ? 'Results attach to your reply automatically; do not wait or poll. ' : 'Use wait_generation_job, not polling. '}On validation failure, fix the named fields before resubmitting.`, inputSchema: z.object({
      service_type: z.enum(SERVICE_TYPES),
      workflow_id: z.number().int().positive().optional().describe('Required for ComfyUI; get_workflow_details provides marked-field inputs.'),
      server_id: z.number().int().positive().optional().describe('ComfyUI only: one active workflow-eligible server. Excludes server_tag; omit both for automatic queue distribution.'),
      server_tag: z.string().trim().min(1).max(64).optional().describe('ComfyUI only. Route to an active workflow-eligible server with this exact normalized tag. Cannot be combined with server_id.'),
      inputs: z.record(z.string(), z.unknown()).optional().describe(`ComfyUI marked-field inputs, or a NovelAI/Codex payload alias. ${COMFY_SEED_RULE}`),
      request_payload: z.record(z.string(), z.unknown()).optional().describe('Required for NovelAI/Codex/image_api unless supplied via inputs. Codex: schema in get_codex_generation_options. image_api (OpenAI/Gemini Nano Banana, billed per image): schema in get_image_api_generation_options. NovelAI needs no lookup: prompt (required, comma-separated Danbooru-style tags), negative_prompt; quality_toggle (default false): true appends model quality tags; uc_preset=none (none/heavy/light/human_focus) prepends model UC tags; unsupported quality/UC presets fail. model=nai-diffusion-4-5-curated; also nai-diffusion-4-5-full, nai-diffusion-5-curated, nai-diffusion-5-full, nai-diffusion-5-full-medium (economy: fixed 14 steps, k_euler_ancestral, Heavy UC; ignores negative_prompt and character uc). width/height: multiples of 64 (832x1216 portrait, 1216x832 landscape, 1024x1024 square); steps=28 (1..50), scale=5 (0..30); sampler=k_euler_ancestral (also k_euler, k_dpmpp_2s_ancestral, k_dpmpp_2m, k_dpmpp_2m_sde, k_dpmpp_sde); noise_schedule: karras/native/exponential/polyexponential; n_samples: keep 1. characters: [{prompt, uc, center_x, center_y}], each character\'s own look/pose tags (prompt keeps shared scene tags). center_x/center_y: 0.1..0.9, default 0.5; uc: per-character negative tags. action: generate/img2img; image: source base64 data URL; enhance: 1x/1.5x/max, requires img2img + image, max requires V5; strength (img2img default 0.3, enhance 0.5), noise=0. character_refs: [{image, type, strength, fidelity?, prefer_same_outfit?}] uses base64 image data URLs and costs 5 Anlas/reference/output. V5 generate/img2img supports character, style, character&style and outfit, strength 0..5, prefer_same_outfit on character types. V4.5 supports the first three types, strength and fidelity 0..1. V5 does not support Vibe Transfer.'),
      group_id: z.number().int().positive().optional(),
      group_path: mcpGroupPathSchema,
      priority: z.number().int().min(0).max(100000).default(100),
      idempotency_key: z.string().trim().min(1).max(200).optional().describe('Optional retry key. The same MCP key and request return the original job; a different request conflicts.'),
    }) },
    async (args) => {
      try {
        return textResult(await enqueueMcpGenerationJob(context, args));
      } catch (error) {
        return errorResult(`Generation job error: ${(error as Error).message}`);
      }
    },
  );

  server.registerTool(
    'get_generation_routing_options',
    { description: 'Get ComfyUI queue routing rules, eligible targets and submission examples. If the workflow is missing or deleted, choose another from list_workflows.', inputSchema: z.object({
      workflow_id: z.number().int().positive().optional().describe('Optional workflow ID. When supplied, explicit workflow-server links constrain the returned targets.'),
    }) },
    async ({ workflow_id }) => {
      try {
        let workflow: { id: number; name: string; is_active: boolean } | null = null;
        if (workflow_id) {
          const record = WorkflowModel.findByIdIncludingDeleted(workflow_id);
          if (!record || record.deleted_at) {
            throw new Error(`Workflow with ID ${workflow_id} not found or deleted`);
          }
          workflow = { id: record.id, name: record.name, is_active: record.is_active };
        }

        const options = getMcpGenerationRoutingOptions(workflow_id);
        return textResult({
          workflow,
          routing_rules: getMcpGenerationRoutingRules(),
          ...options,
          examples: {
            automatic: { service_type: 'comfyui', workflow_id: workflow_id ?? '<workflow_id>', inputs: {} },
            fixed_server: { service_type: 'comfyui', workflow_id: workflow_id ?? '<workflow_id>', server_id: '<server_id>', inputs: {} },
            server_tag: { service_type: 'comfyui', workflow_id: workflow_id ?? '<workflow_id>', server_tag: '<routing_tag>', inputs: {} },
          },
        });
      } catch (error) {
        return errorResult(`Generation routing error: ${(error as Error).message}`);
      }
    },
  );

  server.registerTool(
    'get_generation_job',
    { description: `Get job status, workflow availability, history IDs and artifacts. Above the model content rating, rating_restricted hides request_summary. ${isChatMcpSource(context.source) ? 'Results attach automatically; do not wait or poll.' : 'For unfinished work, use wait_generation_job instead of polling.'} If missing, check the submitted ID.`, inputSchema: z.object({ job_id: z.number().int().positive() }) },
    async ({ job_id }) => {
      const job = await describeJob(job_id, context);
      return job
        ? textResult(job)
        : errorResult(`Queue job ${job_id} not found`);
    },
  );

  server.registerTool(
    'wait_generation_job',
    { description: 'Wait for job completion or timeout; returns status, history IDs and artifacts. Use instead of polling; repeat if finished=false. Above the model content rating, rating_restricted hides request_summary. If missing, check the submitted ID.', inputSchema: z.object({
      job_id: z.number().int().positive(),
      timeout_seconds: z.number().int().min(5).max(180).default(90).describe('Longest wait before returning an unfinished job'),
    }) },
    async ({ job_id, timeout_seconds }) => {
      const job = await waitForMcpGenerationJob(context, job_id, timeout_seconds * 1000);
      return job
        ? textResult(job)
        : errorResult(`Queue job ${job_id} not found`);
    },
  );

  server.registerTool(
    'get_generation_artifacts',
    { description: `Get a job's artifacts with fresh signed download URLs. ${isChatMcpSource(context.source) ? 'Results attach automatically; do not wait or poll.' : 'If still running, use wait_generation_job.'} If missing, check the submitted job ID.`, inputSchema: z.object({ job_id: z.number().int().positive() }) },
    async ({ job_id }) => {
      const job = await describeJob(job_id, context);
      return job
        ? textResult({ job_id, status: job.status, artifacts: job.artifacts })
        : errorResult(`Queue job ${job_id} not found`);
    },
  );

  server.registerTool(
    'refresh_artifact_download',
    { description: 'Refresh a signed download URL using a stable artifact ID; requires Streamable HTTP. If unavailable, obtain a current artifact ID from the source job.', inputSchema: z.object({ artifact_id: z.string().min(1) }) },
    async ({ artifact_id }) => {
      if (!context.baseUrl) {
        return errorResult('Artifact downloads require the Streamable HTTP transport');
      }
      if (context.requester) {
        const identity = McpArtifactService.identity(artifact_id);
        // Sprite frame ZIPs and audio exports check their owner (audio files: content.read) inside refreshDescriptor.
        if (!identity || !['history', 'history-svg', 'sprite-frames', 'audio', 'audio-export'].includes(identity.kind)) return errorResult('Artifact not accessible to this account');
        if (identity.kind === 'history' || identity.kind === 'history-svg') requireMcpResourceOwner(context, HistoryQueryRepository.findAllWithMetadata({ ids: [identity.id], limit: 1 })[0], true);
      }
      const artifact = await McpArtifactService.refreshDescriptor(artifact_id, context.baseUrl, context.requester).catch((error: Error) => {
        if (error.message === 'Resource is not accessible to this account.') return null;
        throw error;
      });
      return artifact
        ? textResult(artifact)
        : errorResult('Artifact not found or artifact ID is invalid');
    },
  );

  server.registerTool(
    'cancel_generation_job',
    { description: 'Request generation cancellation and return the job state. If cancellation fails, inspect get_generation_job before taking further action.', inputSchema: z.object({ job_id: z.number().int().positive() }) },
    async ({ job_id }) => {
      try {
        requireMcpResourceOwner(context, GenerationQueueModel.findListRecordById(job_id));
        await GenerationQueueService.requestCancellation(job_id, { origin: 'user' });
        return textResult(await describeJob(job_id, context));
      } catch (error) {
        return errorResult(`Cancellation error: ${(error as Error).message}`);
      }
    },
  );
}

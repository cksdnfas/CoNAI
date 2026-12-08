import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { isAudioOrderFieldType } from '@conai/shared';
import { isChatMcpSource, type McpRequestContext } from '../context';
import { runToolResult as run } from '../toolResults';
import { requireMcpResourceOwner } from '../toolAccess';
import { requireActiveChatReply } from '../../services/codex-chat/chatReplyRegistry';
import {
  audioOrderOwner,
  cancelAudioOrder,
  createAudioOrder,
  getAudioOrder,
  retryAudioOrderJob,
  type AudioOrder,
  type AudioOrderActor,
} from '../../services/audio/audioOrders';
import { getAudioWorkflowCustomFields, listAudioWorkflows } from '../../services/audio/audioWorkflows';
import { describeMcpMarkedField } from '../../services/comfyui/comfyWorkflowInputs';

/**
 * Audio generation: an order makes `count` sound candidates in one audio group, one ComfyUI job each (seed base + i).
 * Results land in the audio workspace as candidates (`audio_candidate_ids`); a person reviews them in the web app.
 *
 * The order tool takes `audio_group_id`, not `group_id`: generate-scope tools with a `group_id` are image-library
 * group writes in the shared access check.
 */

/** What a bot needs: status per job and the candidate ids, which the chat shows as players. */
function orderSummary(order: AudioOrder) {
  return {
    order_id: order.id,
    audio_group_id: order.group_id,
    workflow_id: order.workflow_id,
    text: order.text,
    seconds: order.seconds,
    ...(Object.keys(order.inputs).length > 0 ? { inputs: order.inputs } : {}),
    count: order.count,
    base_seed: order.base_seed,
    status: order.status,
    counts: order.counts,
    jobs: order.jobs.map((job) => ({ idx: job.idx, seed: job.seed, attempt: job.attempt, job_id: job.job_id, status: job.status, failure_message: job.failure_message, audio_candidate_ids: job.candidate_ids })),
    job_ids: order.job_ids,
    audio_candidate_ids: order.audio_candidate_ids,
    created_at: order.created_at,
  };
}

/** Idempotency keys are per account (chat) or per MCP key, like generation jobs. */
function orderScope(context: McpRequestContext): string {
  if (isChatMcpSource(context.source) && context.requester) return `chat-account:${context.requester.accountId ?? 'bootstrap'}`;
  return context.keyId ? `mcp-key:${context.keyId}` : 'mcp-local';
}

function actorOf(context: McpRequestContext, toolName: string): AudioOrderActor {
  const chat = isChatMcpSource(context.source) && context.chatContext ? { context, toolName } : undefined;
  if (chat) requireActiveChatReply(context.chatContext);
  return {
    accountId: context.requester?.accountId ?? null,
    accountType: context.requester?.accountType ?? null,
    scope: orderScope(context),
    chat,
  };
}

const WAIT_POLL_MS = 1000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function registerAudioGenerationTools(server: McpServer, context: McpRequestContext): void {
  const chat = isChatMcpSource(context.source);

  server.registerTool('list_audio_workflows', { description: 'List audio-only ComfyUI workflows for order_audio: IDs/names, active/default/usable flags, role fields (prompt/seconds/seed; null = not supported), custom input count and last compatibility check with maximum seconds. Pass workflow_id to also get its custom input fields for order_audio inputs (audio fields take { audio_candidate_id }). If unusable or incompatible, follow unusable_reason or have an administrator check the workflow/servers.', inputSchema: z.object({
    workflow_id: z.number().int().positive().optional().describe('Also list this workflow\'s custom input fields'),
  }) }, ({ workflow_id }) => run(() => {
    const listed = listAudioWorkflows().filter((workflow) => workflow_id === undefined || workflow.id === workflow_id);
    if (workflow_id !== undefined && listed.length === 0) throw new Error(`Audio workflow ${workflow_id} not found`);
    return listed.map((workflow) => {
      const roleIds = new Set(Object.values(workflow.roles));
      const customFieldCount = workflow.fields.filter((field) => isAudioOrderFieldType(field.type) && !roleIds.has(field.id)).length;
      return {
        workflow_id: workflow.id,
        name: workflow.name,
        is_active: workflow.is_active,
        is_default: workflow.is_default,
        bound: workflow.usable,
        usable: workflow.usable,
        ...(workflow.unusable_reason ? { unusable_reason: workflow.unusable_reason } : {}),
        roles: workflow.roles,
        custom_field_count: customFieldCount,
        compatible: workflow.compat?.ok ?? null,
        seconds_max: workflow.compat?.seconds_max ?? null,
        compat_checked_at: workflow.compat_checked_at,
        ...(workflow_id !== undefined ? {
          custom_fields: getAudioWorkflowCustomFields(workflow.id).map((field) => ({
            ...describeMcpMarkedField(field),
            ...(field.type === 'audio' ? { value_format: { audio_candidate_id: '<audio candidate uuid>' } } : {}),
          })),
        } : {}),
      };
    });
  }));

  server.registerTool('order_audio', { description: `Generate sound candidates in an audio group; returns an order with jobs for human review. ${chat ? 'Results attach automatically; do not wait or poll.' : 'Use wait_audio_order with order_id.'} If incompatible, check list_audio_workflows.`, inputSchema: z.object({
    audio_group_id: z.string().trim().min(1).max(64).describe('Target audio group id (list_audio_groups)'),
    text: z.string().trim().min(1).max(8000).describe('Sound description prompt in English; start from the group\'s representative prompt (list_audio_groups `prompt`), not its description'),
    seconds: z.number().min(0.1).max(1200).optional().describe('Length in seconds when the workflow has a seconds role (default: its field default, else 3); ignored otherwise'),
    count: z.number().int().min(1).max(50).default(4).describe('Separate candidate jobs.'),
    seed: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER).optional().describe('Base seed; jobs use seed, seed+1, ...; omit or -1 for a random base.'),
    workflow_id: z.number().int().positive().optional().describe('Audio workflow; omit for the default one'),
    server_tag: z.string().trim().min(1).max(64).optional().describe('Route to servers with this exact routing tag'),
    request_key: z.string().trim().min(8).max(128).optional().describe('Retry key: the same key and request return the original order; a different request conflicts'),
    inputs: z.record(z.string(), z.unknown()).optional().describe('Custom fields by id (list_audio_workflows with workflow_id), e.g. lyrics or bpm; a reference-audio field takes { audio_candidate_id } of a sound in the audio workspace; not the prompt/seconds/seed fields'),
  }) }, ({ audio_group_id, text, seconds, count, seed, workflow_id, server_tag, request_key, inputs }) => run(async () => orderSummary(await createAudioOrder({
    group_id: audio_group_id, text, seconds, count, seed, workflow_id, server_tag, request_key, inputs,
  }, actorOf(context, 'order_audio')))));

  server.registerTool('get_audio_order', { description: 'Read an audio order: per-job status, failure messages and the candidate ids made so far.', inputSchema: z.object({
    order_id: z.string().trim().min(1).max(64),
  }) }, ({ order_id }) => run(() => {
    requireMcpResourceOwner(context, audioOrderOwner(order_id));
    return orderSummary(getAudioOrder(order_id));
  }));

  server.registerTool('wait_audio_order', { description: 'Wait until an audio order has no queued or running jobs (or the timeout passes), then return it. Re-call it to keep waiting.', inputSchema: z.object({
    order_id: z.string().trim().min(1).max(64),
    timeout_seconds: z.number().int().min(5).max(180).default(90),
  }) }, ({ order_id, timeout_seconds }) => run(async () => {
    requireMcpResourceOwner(context, audioOrderOwner(order_id));
    const deadline = Date.now() + timeout_seconds * 1000;
    let order = getAudioOrder(order_id);
    while (order.status === 'active' && Date.now() < deadline) {
      await sleep(WAIT_POLL_MS);
      order = getAudioOrder(order_id);
    }
    return { finished: order.status !== 'active', ...orderSummary(order) };
  }));

  server.registerTool('cancel_audio_order', { description: 'Cancel every job of an audio order that has not finished. Candidates already made stay.', inputSchema: z.object({
    order_id: z.string().trim().min(1).max(64),
  }) }, ({ order_id }) => run(async () => {
    requireMcpResourceOwner(context, audioOrderOwner(order_id));
    return orderSummary(await cancelAudioOrder(order_id));
  }));

  server.registerTool('retry_audio_order_job', { description: 'Run one failed or cancelled job of an audio order again with the same seed.', inputSchema: z.object({
    order_id: z.string().trim().min(1).max(64),
    idx: z.number().int().min(0).max(49).describe('Job index within the order (jobs[].idx)'),
  }) }, ({ order_id, idx }) => run(() => {
    requireMcpResourceOwner(context, audioOrderOwner(order_id));
    return orderSummary(retryAudioOrderJob(order_id, idx, { chat: actorOf(context, 'retry_audio_order_job').chat }));
  }));
}

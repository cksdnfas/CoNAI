import crypto from 'crypto';
import { stringifyRequestJson } from '../../utils/stableRequestJson';
import { getAudioDb, hasAudioDb } from '../../database/audioDb';
import { getUserSettingsDb } from '../../database/userSettingsDb';
import { GenerationQueueModel } from '../../models/GenerationQueue';
import type { GenerationQueueJobRecord, GenerationQueueJobStatus } from '../../types/generationQueue';
import type { McpRequestContext } from '../../mcp/context';
import { resolveMcpGenerationRoutingInput } from '../generation-queue/generationJobRouting';
import { normalizeMcpWorkflowInputs, requireChatWorkflowInputs } from '../comfyui/comfyWorkflowInputs';
import { normalizeWorkflowNumericPromptValues } from '../workflowNumericFieldPolicy';
import { GenerationQueueService } from '../generationQueueService';
import { enqueueGenerationJobs } from '../generation-queue/queueEnqueue';
import { linkChatGeneration } from '../codex-chat/chatReplyRegistry';
import { publishAudioChanged } from './audioEvents';
import { ingestGeneratedAudioOutputs } from './audioGenerationOutputs';
import { AudioServiceError, audioCandidateFile, audioListBounds, getAudioGroupInfo, getAudioProjectInfo, type AudioListOptions } from './audioService';
import { PROJECT_ORDER_STATES, readWithAudioQueue } from './audioOrderStatus';
import { audioBlobPath } from './audioStore';
import { isLibraryAudioRef, type LibraryAudioRef } from '../workflowInputImages';
import { discardUnclaimedWorkflowInputAssetCopies, storeWorkflowInputAssetCopy, type WorkflowInputAssetRef } from '../workflowInputAssetStore';
import { isAudioOrderFieldType } from '@conai/shared';
import {
  AUDIO_SEED_LIMIT,
  audioCustomFields,
  freshAudioWorkflowCompatibility,
  requireAudioWorkflow,
  requireRunnableAudioWorkflow,
  type AudioWorkflowRoles,
} from './audioWorkflows';
import type { MarkedField } from '../../types/workflow';
import type { ComfyCollectedOutputFile } from '../comfyGenerationExecutor';

/**
 * Audio orders: "make `count` sounds for this group". Each sound is one ComfyUI queue job with its own seed
 * (base_seed + idx, or a fresh random one per run when the workflow has no seed role), so a failure or a retry concerns
 * one candidate only, and every job's result lands in the audio store through the queue executor's output sink (never
 * the image library). Custom inputs (lyrics, bpm, ...) are validated before anything is stored, and the resolved
 * prompt data is kept on the order (`inputs_json`) so queueing and retries run exactly what was ordered.
 *
 * Durability: the order and all its rows are written to audio.db before anything is queued; each row then gets its
 * queue job through an idempotency key `audio:<order>:<idx>:<attempt>`. A crash in between leaves rows without a
 * job id that `reconcileAllAudioOrders` (startup) queues again — the key makes that safe to repeat.
 */

export const AUDIO_ORDER_QUEUE_SCOPE = 'audio-orders';
export const AUDIO_ORDER_MAX_COUNT = 50;
export const AUDIO_ORDER_MAX_TEXT = 8000;
/** Upper bound when no server reports one (the original app's limit). */
export const AUDIO_ORDER_DEFAULT_MAX_SECONDS = 1200;
export const AUDIO_ORDER_INPUT_MAX_CHARS = 16000;
/** Seed of a job whose workflow has no seed role: ComfyUI rolls its own per run. */
export const AUDIO_NO_SEED = -1;
const RANDOM_SEED_SPAN = 2 ** 31;

export type AudioOrderJobStatus = 'pending' | GenerationQueueJobStatus;

export interface AudioOrderJob {
  idx: number;
  seed: number;
  attempt: number;
  job_id: number | null;
  status: AudioOrderJobStatus;
  failure_message: string | null;
  candidate_ids: string[];
}

export interface AudioOrder {
  id: string;
  request_key: string;
  group_id: string;
  workflow_id: number;
  text: string;
  /** Null when the workflow has no seconds role. */
  seconds: number | null;
  count: number;
  base_seed: number;
  server_id: number | null;
  server_tag: string | null;
  created_by_account_id: number | null;
  created_at: string;
  /** Custom workflow inputs as ordered (role fields excluded). */
  inputs: Record<string, unknown>;
  /** False when the workflow had no seed role: base_seed and job seeds are -1. */
  has_seed: boolean;
  status: 'active' | 'completed' | 'partial' | 'failed' | 'cancelled';
  counts: Record<AudioOrderJobStatus, number>;
  jobs: AudioOrderJob[];
  /** Every queue job id of the order (handy for waiting and chat references). */
  job_ids: number[];
  audio_candidate_ids: string[];
}

export interface AudioOrderInput {
  group_id?: unknown;
  text?: unknown;
  seconds?: unknown;
  count?: unknown;
  seed?: unknown;
  workflow_id?: unknown;
  request_key?: unknown;
  server_id?: unknown;
  server_tag?: unknown;
  /** Custom fields of the workflow by marked-field id (not the prompt / seconds / seed fields); audio fields take `{ audio_candidate_id }`. */
  inputs?: unknown;
}

/** Who places the order. `scope` separates idempotency keys (one account / MCP key cannot reuse another's key). */
export interface AudioOrderActor {
  accountId: number | null;
  accountType: string | null;
  scope: string;
  /** Set for orders placed by a chat bot: links the jobs to the reply and records the dispatch-time grant. */
  chat?: { context: McpRequestContext; toolName: string };
}

const db = () => getAudioDb();
const now = () => new Date().toISOString();
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/* ------------------------------------------------------------------------------------------------ helpers */

const orderRequestHash = (value: unknown) => crypto.createHash('sha256').update(stringifyRequestJson(value, 'legacy-locale')).digest('hex');

function optionalInt(value: unknown, field: string, min: number, max: number): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new AudioServiceError(`${field}은(는) ${min}~${max} 사이의 정수여야 해.`);
  return parsed;
}

type OrderRow = Omit<AudioOrder, 'status' | 'counts' | 'jobs' | 'job_ids' | 'audio_candidate_ids' | 'inputs' | 'has_seed' | 'seconds'>
  & { seconds: number; request_scope: string; request_hash: string; created_by_account_type: string | null; inputs_json: string | null };

/** What an order stored about its inputs: queueing and retries read it instead of the workflow's current roles. */
interface OrderInputsSnapshot {
  custom: Record<string, unknown>;
  /** Normalized prompt data without the seed (added per job). */
  prompt_data_base: Record<string, unknown>;
  prompt_field_id: string;
  seconds_field_id: string | null;
  seed_field_id: string | null;
}

function parseSnapshot(row: Pick<OrderRow, 'inputs_json'>): OrderInputsSnapshot | null {
  if (!row.inputs_json) return null;
  try {
    const parsed = JSON.parse(row.inputs_json) as OrderInputsSnapshot;
    return parsed && typeof parsed === 'object' && parsed.prompt_data_base && typeof parsed.prompt_field_id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** A reference sound an order may use: an existing audio candidate that is not deleted. */
function referenceAudioFile(ref: LibraryAudioRef, key: string) {
  const found = audioCandidateFile(ref.audio_candidate_id);
  if (found.candidate.deleted_at) throw new AudioServiceError(`${key}: 삭제된 오디오 후보야.`, 404);
  return found;
}

/**
 * Shape check of an order's custom inputs: a flat object of the workflow's visible non-role fields an order can fill,
 * with plain values; an audio field takes `{ audio_candidate_id }` of an existing sound (kept as just that ref). null
 * drops a key (the field's default runs). Full value rules (required, dropdown, numbers) come after.
 */
function readCustomInputs(value: unknown, fields: MarkedField[], roles: AudioWorkflowRoles): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (!isPlainObject(value)) throw new AudioServiceError('inputs는 {필드 id: 값} 객체여야 해.');
  const custom = new Map(audioCustomFields(fields, roles).map((field) => [field.id, field]));
  const roleIds = new Set(Object.values(roles).filter((id): id is string => id !== null));
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const entry = value[key];
    if (roleIds.has(key)) throw new AudioServiceError(`${key}는 역할 필드야. inputs 대신 text / seconds / seed로 보내줘.`);
    const field = fields.find((candidate) => candidate.id === key);
    if (field && field.hidden !== true && !isAudioOrderFieldType(field.type)) {
      throw new AudioServiceError(`${field.label || key}(${field.type}) 입력은 오디오 탭에서 채울 수 없어. 생성 탭에서 실행해줘.`);
    }
    if (!custom.has(key)) throw new AudioServiceError(`inputs에 이 워크플로의 입력이 아닌 필드가 있어: ${key}`);
    if (entry === null) continue;
    if (custom.get(key)!.type === 'audio') {
      if (!isLibraryAudioRef(entry)) throw new AudioServiceError(`${key}: 참조 음성은 오디오 후보 { audio_candidate_id }로 보내줘.`);
      referenceAudioFile(entry, key);
      result[key] = { audio_candidate_id: entry.audio_candidate_id };
      continue;
    }
    if (typeof entry === 'string') {
      if (/^\s*data:/i.test(entry)) throw new AudioServiceError(`${key}: 데이터 URL은 보낼 수 없어.`);
      if (entry.length > AUDIO_ORDER_INPUT_MAX_CHARS) throw new AudioServiceError(`${key}는 ${AUDIO_ORDER_INPUT_MAX_CHARS}자 이하여야 해.`);
    } else if (!(typeof entry === 'number' && Number.isFinite(entry)) && typeof entry !== 'boolean') {
      throw new AudioServiceError(`${key}: 값은 문자열이나 숫자여야 해.`);
    }
    result[key] = entry;
  }
  return result;
}
type OrderJobRow = { order_id: string; idx: number; seed: number; attempt: number; job_id: number | null; status_cache: string; candidate_id: string | null; error: string | null; updated_at: string };

function findOrderRow(id: string): OrderRow {
  const row = db().prepare('SELECT * FROM audio_orders WHERE id = ?').get(id) as OrderRow | undefined;
  if (!row) throw new AudioServiceError('주문을 찾을 수 없어.', 404);
  return row;
}

function orderJobRows(orderId: string): OrderJobRow[] {
  return db().prepare('SELECT * FROM audio_order_jobs WHERE order_id = ? ORDER BY idx').all(orderId) as OrderJobRow[];
}

/* ------------------------------------------------------------------------------------------------ create */

/** Validate, store the order + rows, then queue one job per row. Same request_key + same body returns the order. */
export async function createAudioOrder(input: AudioOrderInput, actor: AudioOrderActor): Promise<AudioOrder> {
  if (typeof input.group_id !== 'string' || !input.group_id) throw new AudioServiceError('group_id가 필요해.');
  const group = getAudioGroupInfo(input.group_id);
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || [...text].length > AUDIO_ORDER_MAX_TEXT) throw new AudioServiceError(`text는 1~${AUDIO_ORDER_MAX_TEXT}자여야 해.`);
  const count = optionalInt(input.count ?? 1, 'count', 1, AUDIO_ORDER_MAX_COUNT) ?? 1;
  const requestedSeed = input.seed === -1 || input.seed === '-1' ? null : optionalInt(input.seed, 'seed', 0, AUDIO_SEED_LIMIT);
  const workflowId = optionalInt(input.workflow_id, 'workflow_id', 1, Number.MAX_SAFE_INTEGER);
  const serverId = optionalInt(input.server_id, 'server_id', 1, Number.MAX_SAFE_INTEGER);
  const serverTag = typeof input.server_tag === 'string' && input.server_tag.trim() ? input.server_tag.trim() : null;
  if (serverId !== null && serverTag !== null) throw new AudioServiceError('server_id와 server_tag는 같이 쓸 수 없어.');
  const requestKey = typeof input.request_key === 'string' && input.request_key.trim()
    ? input.request_key.trim()
    : crypto.randomUUID();
  if (requestKey.length < 8 || requestKey.length > 128) throw new AudioServiceError('request_key는 8~128자여야 해.');

  const { workflow, fields, roles } = requireAudioWorkflow(workflowId);
  const custom = readCustomInputs(input.inputs, fields, roles);
  if (actor.chat) {
    try { requireChatWorkflowInputs(actor.chat.context, fields, custom); } catch (error) { throw new AudioServiceError((error as Error).message); }
  }
  // Seconds only exist when the workflow has a seconds role; graph nodes always send one, so without a role it is ignored.
  const secondsField = roles.seconds ? fields.find((field) => field.id === roles.seconds) ?? null : null;
  let seconds: number | null = null;
  if (secondsField) {
    seconds = Number(input.seconds ?? (typeof secondsField.default_value === 'number' ? secondsField.default_value : 3));
    if (!Number.isFinite(seconds) || seconds < 0.1) throw new AudioServiceError('seconds는 0.1 이상이어야 해.');
  }
  const requestHash = orderRequestHash({
    group_id: group.id, workflow_id: workflow.id, text, seconds, count, seed: requestedSeed, server_id: serverId, server_tag: serverTag,
    ...(Object.keys(custom).length > 0 ? { inputs: custom } : {}),
  });
  const existing = db().prepare('SELECT id, request_hash FROM audio_orders WHERE request_scope = ? AND request_key = ?')
    .get(actor.scope, requestKey) as { id: string; request_hash: string } | undefined;
  if (existing) {
    if (existing.request_hash !== requestHash) throw new AudioServiceError(`request_key "${requestKey}"는 다른 주문에 이미 쓰였어.`, 409);
    return getAudioOrder(existing.id);
  }

  // Routing first (a bad server_id/tag must fail before anything is stored); modal servers cannot return audio.
  const routing = resolveMcpGenerationRoutingInput({ serviceType: 'comfyui', workflowId: workflow.id, serverId, serverTag });
  if (routing.eligibleServers.length > 0 && routing.eligibleServers.every((server) => server.backend_type === 'modal')) {
    throw new AudioServiceError('오디오 생성은 Modal 서버에서 돌릴 수 없어. 일반 ComfyUI 서버를 골라줘.');
  }

  const compat = await freshAudioWorkflowCompatibility(workflow.id);
  const scopedServers = serverId !== null ? compat.servers.filter((entry) => entry.server_id === serverId) : compat.servers;
  if (scopedServers.length > 0 && scopedServers.every((entry) => entry.status === 'incompatible')) {
    throw new AudioServiceError(`이 워크플로를 돌릴 수 있는 서버가 없어: ${scopedServers.flatMap((entry) => entry.issues).slice(0, 3).join(' / ')}`, 409);
  }
  if (secondsField && seconds !== null) {
    const secondsMax = compat.seconds_max ?? AUDIO_ORDER_DEFAULT_MAX_SECONDS;
    if (seconds > secondsMax) throw new AudioServiceError(`seconds는 ${secondsMax} 이하여야 해 (서버 한도).`);
    if (typeof secondsField.max === 'number' && seconds > secondsField.max) throw new AudioServiceError(`seconds는 ${secondsField.max} 이하여야 해 (워크플로 필드 한도).`);
    if (typeof secondsField.min === 'number' && seconds < secondsField.min) throw new AudioServiceError(`seconds는 ${secondsField.min} 이상이어야 해 (워크플로 필드 한도).`);
  }
  let baseSeed = AUDIO_NO_SEED;
  if (roles.seed) {
    // The queue clamps numeric fields to their marked min/max at run time, so the marked max bounds the seed too.
    const seedFieldMax = fields.find((field) => field.id === roles.seed)?.max;
    const fieldMax = typeof seedFieldMax === 'number' && Number.isFinite(seedFieldMax) ? seedFieldMax : AUDIO_SEED_LIMIT;
    const seedMax = Math.min(compat.seed_max ?? AUDIO_SEED_LIMIT, fieldMax, AUDIO_SEED_LIMIT);
    if (requestedSeed === null) {
      baseSeed = crypto.randomInt(0, Math.max(1, Math.min(RANDOM_SEED_SPAN, seedMax + 1) - count + 1));
    } else {
      if (requestedSeed + count - 1 > seedMax) throw new AudioServiceError(`seed + count - 1이 seed 최대값 ${seedMax}을 넘어.`);
      baseSeed = requestedSeed;
    }
  }

  // Every input rule (required custom fields, dropdown choices, types) is checked here, before anything is stored.
  const supplied: Record<string, unknown> = { ...custom, [roles.prompt!]: text };
  if (roles.seconds) supplied[roles.seconds] = seconds;
  if (roles.seed) supplied[roles.seed] = baseSeed;
  let promptDataBase: Record<string, unknown>;
  try {
    promptDataBase = normalizeMcpWorkflowInputs(fields, normalizeWorkflowNumericPromptValues(fields, supplied));
  } catch (error) {
    throw new AudioServiceError((error as Error).message);
  }
  if (roles.seed) delete promptDataBase[roles.seed];
  const snapshot: OrderInputsSnapshot = {
    custom, prompt_data_base: promptDataBase, prompt_field_id: roles.prompt!, seconds_field_id: roles.seconds, seed_field_id: roles.seed,
  };

  const id = crypto.randomUUID();
  const at = now();
  // Reference sounds run from their own input copies (claimed by the queue jobs), made only for an order that is stored.
  const copies: WorkflowInputAssetRef[] = [];
  try {
    for (const [key, value] of Object.entries(custom)) {
      if (!isLibraryAudioRef(value)) continue;
      const { candidate, file } = referenceAudioFile(value, key);
      const copy = await storeWorkflowInputAssetCopy(audioBlobPath(file.hash, file.ext), { fileName: `${candidate.name}.${file.ext}`, mimeType: candidate.file.mime_type });
      copies.push(copy);
      promptDataBase[key] = copy;
    }
    db().transaction(() => {
      db().prepare(`
        INSERT INTO audio_orders (id, request_scope, request_key, request_hash, group_id, workflow_id, text, seconds, count, base_seed,
          server_id, server_tag, created_by_account_id, created_by_account_type, created_at, inputs_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, actor.scope, requestKey, requestHash, group.id, workflow.id, text, seconds ?? 0, count, baseSeed,
        serverId, serverTag, actor.accountId, actor.accountType, at, JSON.stringify(snapshot));
      const insertRow = db().prepare(`INSERT INTO audio_order_jobs (order_id, idx, seed, attempt, status_cache, updated_at) VALUES (?, ?, ?, 1, 'pending', ?)`);
      for (let idx = 0; idx < count; idx += 1) insertRow.run(id, idx, roles.seed ? baseSeed + idx : AUDIO_NO_SEED, at);
    }).immediate();
  } catch (error) {
    discardUnclaimedWorkflowInputAssetCopies(copies);
    // A concurrent request with the same key won the insert: answer like a repeat.
    const winner = db().prepare('SELECT id, request_hash FROM audio_orders WHERE request_scope = ? AND request_key = ?')
      .get(actor.scope, requestKey) as { id: string; request_hash: string } | undefined;
    if (winner?.request_hash === requestHash) return getAudioOrder(winner.id);
    throw error;
  }

  queuePendingRows(id, { chat: actor.chat });
  return getAudioOrder(id);
}

/* ------------------------------------------------------------------------------------------------ queueing */

/** How each row of an order becomes prompt data: from its snapshot, or (orders stored before snapshots) the current roles. */
function orderPromptData(order: OrderRow): { workflowName: string; promptFor: (seed: number) => Record<string, unknown> } {
  const workflow = requireRunnableAudioWorkflow(order.workflow_id);
  const snapshot = parseSnapshot(order);
  if (snapshot) {
    return {
      workflowName: workflow.name,
      promptFor: (seed) => (snapshot.seed_field_id ? { ...snapshot.prompt_data_base, [snapshot.seed_field_id]: seed } : { ...snapshot.prompt_data_base }),
    };
  }
  const { fields, roles } = requireAudioWorkflow(order.workflow_id);
  return {
    workflowName: workflow.name,
    promptFor: (seed) => {
      const inputs: Record<string, unknown> = { [roles.prompt!]: order.text };
      if (roles.seconds) inputs[roles.seconds] = order.seconds;
      if (roles.seed) inputs[roles.seed] = seed;
      const promptData = normalizeMcpWorkflowInputs(fields, normalizeWorkflowNumericPromptValues(fields, inputs));
      // The numeric policy clamps to the field's min/max: the seed must reach ComfyUI exactly as recorded.
      if (roles.seed) promptData[roles.seed] = seed;
      return promptData;
    },
  };
}

/** Mark one still unqueued row (or, without `idx`, all of them) as failed. */
function failPendingRows(orderId: string, error: unknown, idx: number | null = null): void {
  const message = (error as Error).message;
  db().prepare("UPDATE audio_order_jobs SET status_cache = 'failed', error = ?, updated_at = ? WHERE order_id = ? AND idx = COALESCE(?, idx) AND job_id IS NULL AND status_cache = 'pending'")
    .run(message, now(), orderId, idx);
  console.warn(`⚠️ Audio order ${orderId}${idx === null ? '' : ` #${idx + 1}`} could not be queued:`, message);
}

const orderJobKey = (orderId: string, idx: number, attempt: number) => `audio:${orderId}:${idx}:${attempt}`;

/**
 * Queue every row of an order that has no job yet. Safe to repeat: the idempotency key returns the same job. A row that
 * cannot be queued is marked failed (with the message), so an order never stays active without jobs; a row whose job
 * exists but could not be linked stays pending until `findAudioOrderJobByQueueJob` or the startup pass links it.
 */
function queuePendingRows(orderId: string, options: { chat?: AudioOrderActor['chat'] } = {}): number {
  const order = findOrderRow(orderId);
  const rows = orderJobRows(orderId).filter((row) => row.job_id === null && row.status_cache === 'pending');
  if (rows.length === 0) return 0;
  let plan: ReturnType<typeof orderPromptData>;
  let group: ReturnType<typeof getAudioGroupInfo>;
  try {
    plan = orderPromptData(order);
    group = getAudioGroupInfo(order.group_id);
  } catch (error) {
    failPendingRows(orderId, error);
    return 0;
  }
  const usesImages = Object.values(parseSnapshot(order)?.custom ?? {}).some(isLibraryAudioRef);
  let queued = 0;
  for (const row of rows) {
    const key = orderJobKey(orderId, row.idx, row.attempt);
    let jobId: number;
    let reused = false;
    try {
      const payload: Record<string, unknown> = {
        prompt_data: plan.promptFor(row.seed),
        __conaiAudioOrder: { order_id: orderId, idx: row.idx, attempt: row.attempt },
      };
      // A reference sound is library content: the queue checks the chat's read right again when it runs.
      if (options.chat) payload.__conaiChatGrant = { toolName: options.chat.toolName, context: options.chat.context, usesImages };
      const routing = resolveMcpGenerationRoutingInput({ serviceType: 'comfyui', workflowId: order.workflow_id, serverId: order.server_id, serverTag: order.server_tag });
      const created = enqueueGenerationJobs({
        service_type: 'comfyui',
        priority: 100,
        workflow_id: order.workflow_id,
        workflow_name: plan.workflowName,
        requested_group_id: null,
        requested_server_id: routing.requestedServerId,
        requested_server_tag: routing.requestedServerTag,
        request_payload: payload,
        request_summary: `오디오 · ${group.name} · ${row.seed === AUDIO_NO_SEED ? `#${row.idx + 1}` : `seed ${row.seed}`}`,
        requested_by_account_id: order.created_by_account_id,
        requested_by_account_type: (order.created_by_account_type ?? null) as GenerationQueueJobRecord['requested_by_account_type'],
      }, {
        idempotency: { scope: AUDIO_ORDER_QUEUE_SCOPE, key, requestHash: orderRequestHash({ order: orderId, idx: row.idx, attempt: row.attempt, seed: row.seed }) },
      });
      jobId = created.jobIds[0];
      reused = created.reused;
    } catch (error) {
      // Announcing the job can fail after it was committed; that job runs, so its row must not be failed.
      const committed = GenerationQueueModel.findIdempotentJob(AUDIO_ORDER_QUEUE_SCOPE, key);
      if (!committed) {
        failPendingRows(orderId, error, row.idx);
        continue;
      }
      jobId = committed.job_id;
    }
    // Only after user.db committed: a rolled-back enqueue must not leave its job id here, where a later job could reuse it.
    try {
      db().prepare("UPDATE audio_order_jobs SET job_id = ?, status_cache = 'queued', error = NULL, updated_at = ? WHERE order_id = ? AND idx = ?")
        .run(jobId, now(), orderId, row.idx);
    } catch (error) {
      console.warn(`⚠️ Audio order ${orderId} #${row.idx + 1} is not linked to queue job ${jobId} yet:`, (error as Error).message);
    }
    if (reused) continue;
    queued += 1;
    try {
      if (options.chat) linkChatGeneration(options.chat.context.chatContext, jobId);
    } catch (error) {
      console.warn(`⚠️ Audio queue job ${jobId} could not be linked to its chat reply:`, (error as Error).message);
    }
  }
  // The created events went out before the rows were linked, so they carry no audio scope: refresh open pages here.
  if (queued > 0) publishAudioChanged([order.group_id]);
  return queued;
}

/** Re-queue rows a crash left without a job. Called at startup, never by a read. */
export function reconcileAudioOrder(orderId: string): number {
  return queuePendingRows(orderId);
}

/** Startup pass over every order that still has unqueued rows. */
export function reconcileAllAudioOrders(): number {
  if (!hasAudioDb()) return 0;
  const ids = (db().prepare("SELECT DISTINCT order_id FROM audio_order_jobs WHERE job_id IS NULL AND status_cache = 'pending'").all() as Array<{ order_id: string }>)
    .map((row) => row.order_id);
  let queued = 0;
  for (const id of ids) {
    try { queued += reconcileAudioOrder(id); } catch (error) { console.warn(`⚠️ Audio order ${id} could not be re-queued:`, (error as Error).message); }
  }
  return queued;
}

/* ------------------------------------------------------------------------------------------------ reading */

function readQueueJobs(jobIds: number[]): Map<number, { status: GenerationQueueJobStatus; failure_message: string | null }> {
  const result = new Map<number, { status: GenerationQueueJobStatus; failure_message: string | null }>();
  if (jobIds.length === 0) return result;
  const rows = getUserSettingsDb().prepare(`SELECT id, status, failure_message FROM generation_queue_jobs WHERE id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(jobIds)) as Array<{ id: number; status: GenerationQueueJobStatus; failure_message: string | null }>;
  rows.forEach((row) => result.set(row.id, { status: row.status, failure_message: row.failure_message }));
  return result;
}

function readOrderBatch(orderIds: string[]) {
  const jobs = new Map<string, OrderJobRow[]>();
  const candidates = new Map<string, Map<string, string[]>>();
  if (!orderIds.length) return { jobs, candidates, queue: readQueueJobs([]) };
  const ids = JSON.stringify(orderIds);
  const jobRows = db().prepare('SELECT * FROM audio_order_jobs WHERE order_id IN (SELECT value FROM json_each(?)) ORDER BY order_id, idx').all(ids) as OrderJobRow[];
  for (const row of jobRows) {
    const items = jobs.get(row.order_id) ?? [];
    items.push(row);
    jobs.set(row.order_id, items);
  }
  const rows = db().prepare(`SELECT id, order_id, job_id FROM audio_candidates
    WHERE order_id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL ORDER BY created_at, id`)
    .all(ids) as Array<{ id: string; order_id: string; job_id: string | null }>;
  for (const row of rows) if (row.job_id) {
    const byJob = candidates.get(row.order_id) ?? new Map<string, string[]>();
    const items = byJob.get(row.job_id) ?? [];
    items.push(row.id);
    byJob.set(row.job_id, items);
    candidates.set(row.order_id, byJob);
  }
  const queue = readQueueJobs(jobRows.flatMap(row => row.job_id === null ? [] : [row.job_id]));
  return { jobs, candidates, queue };
}

function buildOrder(row: OrderRow, batch = readOrderBatch([row.id])): AudioOrder {
  const rows = batch.jobs.get(row.id) ?? [];
  const queue = batch.queue;
  const candidates = batch.candidates.get(row.id);
  const jobs: AudioOrderJob[] = rows.map((entry) => {
    const queued = entry.job_id !== null ? queue.get(entry.job_id) : undefined;
    const status: AudioOrderJobStatus = entry.job_id === null
      ? (entry.status_cache === 'failed' || entry.status_cache === 'cancelled' ? entry.status_cache : 'pending')
      : queued?.status ?? (entry.status_cache as AudioOrderJobStatus);
    return {
      idx: entry.idx, seed: entry.seed, attempt: entry.attempt, job_id: entry.job_id, status,
      failure_message: queued?.failure_message ?? entry.error ?? null,
      candidate_ids: entry.job_id !== null ? candidates?.get(String(entry.job_id)) ?? [] : [],
    };
  });
  const counts = { pending: 0, queued: 0, dispatching: 0, running: 0, completed: 0, failed: 0, cancelled: 0 } as Record<AudioOrderJobStatus, number>;
  jobs.forEach((job) => { counts[job.status] = (counts[job.status] ?? 0) + 1; });
  const active = counts.pending + counts.queued + counts.dispatching + counts.running;
  const status: AudioOrder['status'] = active > 0 ? 'active'
    : counts.completed === jobs.length ? 'completed'
      : counts.completed > 0 ? 'partial'
        : counts.failed > 0 ? 'failed' : 'cancelled';
  const { request_scope: _scope, request_hash: _hash, created_by_account_type: _type, inputs_json: _inputs, ...order } = row;
  const snapshot = parseSnapshot(row);
  return {
    ...order,
    seconds: snapshot && snapshot.seconds_field_id === null ? null : row.seconds,
    inputs: snapshot?.custom ?? {},
    has_seed: snapshot ? snapshot.seed_field_id !== null : true,
    status,
    counts,
    jobs,
    job_ids: jobs.map((job) => job.job_id).filter((value): value is number => value !== null),
    audio_candidate_ids: jobs.flatMap((job) => job.candidate_ids),
  };
}

export function getAudioOrder(id: string): AudioOrder {
  return buildOrder(findOrderRow(id));
}

export function listAudioOrders(options: { groupId?: unknown; limit?: unknown; offset?: unknown } = {}): { items: AudioOrder[]; total: number } {
  const limit = Math.min(200, Math.max(1, Math.floor(Number(options.limit) || 50)));
  const offset = Math.max(0, Math.floor(Number(options.offset) || 0));
  const groupId = typeof options.groupId === 'string' && options.groupId ? options.groupId : null;
  if (groupId) getAudioGroupInfo(groupId);
  const where = groupId ? 'WHERE group_id = ?' : '';
  const params = groupId ? [groupId] : [];
  const rows = db().prepare(`SELECT * FROM audio_orders ${where} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`).all(...params, limit, offset) as OrderRow[];
  const total = (db().prepare(`SELECT count(*) AS n FROM audio_orders ${where}`).get(...params) as { n: number }).n;
  const batch = readOrderBatch(rows.map(row => row.id));
  return { items: rows.map(row => buildOrder(row, batch)), total };
}

const HISTORY_STATUSES = ['all', 'active', 'completed', 'failed', 'cancelled'] as const;
type HistoryStatus = (typeof HISTORY_STATUSES)[number];
type HistoryOptions = AudioListOptions & { search?: unknown; group_id?: unknown; status?: unknown };

export function listAudioHistory(projectId: string, options: HistoryOptions = {}) {
  const { limit, offset } = audioListBounds(options);
  const status = options.status ?? 'all';
  const search = options.search ?? '';
  const groupId = options.group_id ?? null;
  if (typeof status !== 'string' || !(HISTORY_STATUSES as readonly string[]).includes(status)) throw new AudioServiceError('잘못된 생성 상태야.');
  if (typeof search !== 'string' || [...search].length > 200) throw new AudioServiceError('검색어는 200자까지야.');
  if (groupId !== null && (typeof groupId !== 'string' || !groupId.trim() || groupId.length > 128)) throw new AudioServiceError('작업 ID를 확인해 줘.');
  const project = getAudioProjectInfo(projectId);
  const result = readWithAudioQueue(() => db().prepare(`WITH ${PROJECT_ORDER_STATES},
    matching AS MATERIALIZED (
      SELECT s.id, s.created_at, s.state, g.name AS group_name, coalesce(s.recorded_name, w.name) AS workflow_name
      FROM order_states s JOIN audio_groups g ON g.id = s.group_id
      LEFT JOIN audio_queue.workflows w ON w.id = s.workflow_id AND w.kind = 'audio' AND w.deleted_at IS NULL
      JOIN audio_orders o ON o.id = s.id
      WHERE (@groupId IS NULL OR s.group_id = @groupId)
        AND (@search = '' OR audio_search_match(g.name, o.text, coalesce(s.recorded_name, w.name), @search))
    ), totals AS (
      SELECT json_object('all', count(*), 'active', count(*) FILTER (WHERE state = 'active'),
        'completed', count(*) FILTER (WHERE state = 'completed'), 'failed', count(*) FILTER (WHERE state = 'failed'),
        'cancelled', count(*) FILTER (WHERE state = 'cancelled')) AS summary FROM matching
    ), visible AS (
      SELECT * FROM matching WHERE @status = 'all' OR state = @status ORDER BY created_at DESC, id LIMIT @limit OFFSET @offset
    )
    SELECT totals.summary, o.*, v.group_name, v.workflow_name FROM totals
    LEFT JOIN visible v ON 1 LEFT JOIN audio_orders o ON o.id = v.id ORDER BY v.created_at DESC, v.id`)
    .all({ projectId: project.id, groupId, search: search.trim().toLowerCase(), status, limit, offset })) as Array<OrderRow & {
      summary: string; group_name: string; workflow_name: string | null;
    }>;
  const counts = JSON.parse(result[0].summary) as Record<HistoryStatus, number>;
  const rows = result.filter(row => row.id !== null);
  const batch = readOrderBatch(rows.map(row => row.id));
  const items = rows.map(({ summary: _summary, group_name, workflow_name, ...row }) => ({ ...buildOrder(row, batch), group_name, workflow_name }));
  return { items, total: counts[status as HistoryStatus], counts };
}

/** Owner of an order, for MCP ownership checks (shaped like a queue job). */
export function audioOrderOwner(id: string): { requested_by_account_id: number | null } {
  return { requested_by_account_id: findOrderRow(id).created_by_account_id };
}

/* ------------------------------------------------------------------------------------------------ control */

/** Cancel every row that has not finished: unqueued rows are marked, queued/running jobs get a cancellation request. */
export async function cancelAudioOrder(id: string): Promise<AudioOrder> {
  findOrderRow(id);
  db().prepare("UPDATE audio_order_jobs SET status_cache = 'cancelled', updated_at = ? WHERE order_id = ? AND job_id IS NULL AND status_cache = 'pending'").run(now(), id);
  for (const row of orderJobRows(id)) {
    if (row.job_id === null) continue;
    const job = GenerationQueueModel.findListRecordById(row.job_id);
    if (job && !TERMINAL.has(job.status)) await GenerationQueueService.requestCancellation(row.job_id, { origin: 'user' });
  }
  return buildOrder(findOrderRow(id));
}

/** Run one failed or cancelled row again with the same seed and inputs (the order's snapshot), as a new queue job (attempt + 1). */
export function retryAudioOrderJob(id: string, idx: number, actor?: Pick<AudioOrderActor, 'chat'>): AudioOrder {
  findOrderRow(id);
  const row = orderJobRows(id).find((entry) => entry.idx === idx);
  if (!row) throw new AudioServiceError('그 순번의 작업이 없어.', 404);
  const status = row.job_id !== null ? GenerationQueueModel.findListRecordById(row.job_id)?.status ?? row.status_cache : row.status_cache;
  if (status !== 'failed' && status !== 'cancelled') throw new AudioServiceError('실패했거나 취소된 작업만 다시 돌릴 수 있어.', 409);
  db().prepare("UPDATE audio_order_jobs SET job_id = NULL, attempt = attempt + 1, status_cache = 'pending', error = NULL, updated_at = ? WHERE order_id = ? AND idx = ?")
    .run(now(), id, idx);
  queuePendingRows(id, { chat: actor?.chat });
  return buildOrder(findOrderRow(id));
}

/** Before a group (or its project) is deleted: stop whatever its orders still have in the queue. */
export async function cancelAudioOrdersInGroups(groupIds: string[]): Promise<void> {
  if (groupIds.length === 0) return;
  const orders = db().prepare(`SELECT id FROM audio_orders WHERE group_id IN (${groupIds.map(() => '?').join(',')})`).all(...groupIds) as Array<{ id: string }>;
  for (const order of orders) {
    try { await cancelAudioOrder(order.id); } catch (error) { console.warn(`⚠️ Audio order ${order.id} could not be cancelled:`, (error as Error).message); }
  }
}

/* ------------------------------------------------------------------------------------------------ results */

export interface AudioOrderJobBinding {
  order: OrderRow;
  row: OrderJobRow;
}

/** The order row a queue job belongs to, or null. Links the row first when the job was queued but not linked yet. */
export function findAudioOrderJobByQueueJob(jobId: number): AudioOrderJobBinding | null {
  if (!hasAudioDb()) return null;
  const linkedRow = () => db().prepare('SELECT * FROM audio_order_jobs WHERE job_id = ?').get(jobId) as OrderJobRow | undefined;
  const row = linkedRow() ?? (linkUnlinkedOrderJob(jobId) ? linkedRow() : undefined);
  if (!row) return null;
  return { order: findOrderRow(row.order_id), row };
}

/** A job can run before audio.db recorded its id (crash or failed write in between): link it from its payload marker. */
function linkUnlinkedOrderJob(jobId: number): boolean {
  const job = getUserSettingsDb().prepare('SELECT request_payload FROM generation_queue_jobs WHERE id = ?').get(jobId) as { request_payload: string } | undefined;
  let marker: { order_id?: unknown; idx?: unknown; attempt?: unknown } | undefined;
  try { marker = JSON.parse(job?.request_payload ?? 'null')?.__conaiAudioOrder; } catch { return false; }
  if (typeof marker?.order_id !== 'string' || !Number.isInteger(marker.idx) || !Number.isInteger(marker.attempt)) return false;
  const { order_id: orderId, idx, attempt } = marker as { order_id: string; idx: number; attempt: number };
  // The marker is only a pointer; the idempotency claim, which callers cannot write, proves the order queued this job.
  if (GenerationQueueModel.findIdempotentJob(AUDIO_ORDER_QUEUE_SCOPE, orderJobKey(orderId, idx, attempt))?.job_id !== jobId) return false;
  db().prepare(`UPDATE audio_order_jobs SET job_id = ?, status_cache = CASE WHEN status_cache = 'pending' THEN 'queued' ELSE status_cache END, updated_at = ?
    WHERE order_id = ? AND idx = ? AND attempt = ? AND job_id IS NULL`).run(jobId, now(), orderId, idx, attempt);
  return true;
}

export interface AudioOrderSinkContext {
  queueJobId: number;
  promptId: string;
  serverId: number | null;
  serverName: string | null;
  workflow: { id: number; name: string; updated_date: string };
}

/**
 * Output sink for one audio-order job: every audio output becomes a candidate in the order's group. The temp files
 * are consumed (moved into the audio store). Throws when nothing usable came back, so the job fails.
 */
export async function storeAudioOrderOutputs(binding: AudioOrderJobBinding, outputs: ComfyCollectedOutputFile[], context: AudioOrderSinkContext): Promise<{ order_id: string; candidate_ids: string[] }> {
  const { order, row } = binding;
  const group = getAudioGroupInfo(order.group_id);
  const snapshot = parseSnapshot(order);
  const take = row.seed === AUDIO_NO_SEED ? `#${row.idx + 1}` : String(row.seed);
  const { candidates, failures } = await ingestGeneratedAudioOutputs(outputs, context, {
    groupId: group.id, accountId: order.created_by_account_id, orderId: order.id,
    name: (index) => outputs.length > 1 ? `${group.name} · ${take} · ${index + 1}` : `${group.name} · ${take}`,
    provenance: {
      source: 'generation', prompt: order.text,
      seconds: snapshot && snapshot.seconds_field_id === null ? null : order.seconds,
      seed: row.seed === AUDIO_NO_SEED ? null : row.seed,
      ...(snapshot && Object.keys(snapshot.custom).length > 0 ? { inputs: snapshot.custom } : {}),
      order_id: order.id, order_idx: row.idx, attempt: row.attempt,
    },
  });
  if (candidates.length === 0) {
    throw new Error(`Audio order job produced no usable audio${failures.length ? `: ${failures.join('; ')}` : ''}`);
  }
  db().prepare("UPDATE audio_order_jobs SET candidate_id = COALESCE(candidate_id, ?), status_cache = 'running', updated_at = ? WHERE order_id = ? AND idx = ?")
    .run(candidates[0].id, now(), order.id, row.idx);
  return { order_id: order.id, candidate_ids: candidates.map((candidate) => candidate.id) };
}

export { audioCandidatesByQueueJob } from './audioJobCandidates';

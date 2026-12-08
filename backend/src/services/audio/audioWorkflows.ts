import { getAudioDb } from '../../database/audioDb';
import { WorkflowModel } from '../../models/Workflow';
import type { AudioWorkflowFieldRole, AudioWorkflowRole, MarkedField, WorkflowRecord } from '../../types/workflow';
import { getGenerationRoutingServers } from '../generation-queue/generationJobRouting';
import { isMissingRequiredWorkflowInput } from '../comfyui/comfyWorkflowInputs';
import { fetchComfyNodeInfo, specOf, specOptions, type ComfyObjectInfoNode } from '../comfyui/uiWorkflowConversion';
import { checkComfyWorkflowNodes, type ApiNode } from '../comfyui/workflowServerCheck';
import { AudioServiceError } from './audioService';

/**
 * Audio workflows are ordinary generation-side workflows (user.db `workflows`, kind = 'audio'). Every active one is
 * offered in the audio tab without a separate binding: its marked fields carry the roles (`audio_role`: prompt,
 * seconds, seed), and a field without one is inferred. Seconds and seed are optional; every other visible scalar field
 * is a custom input (lyrics, bpm, ...). audio.db only keeps the default workflow and the last server check
 * (`audio_settings`).
 */

export type { AudioWorkflowRole, AudioWorkflowFieldRole } from '../../types/workflow';

export const AUDIO_WORKFLOW_ROLES: readonly AudioWorkflowRole[] = ['prompt', 'seconds', 'seed'];
const FIELD_ROLES: readonly AudioWorkflowFieldRole[] = [...AUDIO_WORKFLOW_ROLES, 'custom'];
const ROLE_TYPES: Record<AudioWorkflowRole, readonly MarkedField['type'][]> = { prompt: ['text', 'textarea'], seconds: ['number'], seed: ['number'] };
/** Field types the audio tab can fill (first scope); media and node fields run from the generation tab. */
const SCALAR_TYPES: ReadonlySet<MarkedField['type']> = new Set(['text', 'textarea', 'number', 'select']);

export type AudioWorkflowRoles = Record<AudioWorkflowRole, string | null>;
export type AudioWorkflowRoleSources = Partial<Record<AudioWorkflowRole, 'explicit' | 'auto'>>;

export interface AudioServerCompat {
  server_id: number;
  server_name: string;
  /** ok: every check passed; incompatible: a definite problem; unreachable: object_info could not be read. */
  status: 'ok' | 'incompatible' | 'unreachable';
  issues: string[];
  seconds_max: number | null;
  seed_max: number | null;
}

export interface AudioWorkflowCompat {
  checked_at: string;
  /** True when at least one eligible server is compatible. */
  ok: boolean;
  servers: AudioServerCompat[];
  /** Smallest maximum among compatible servers (null = unknown / no limit reported). */
  seconds_max: number | null;
  seed_max: number | null;
  issues: string[];
}

/** What the custom-field renderer needs of a visible marked field. */
export interface AudioWorkflowField {
  id: string;
  label: string;
  description?: string;
  type: MarkedField['type'];
  json_path: string;
  default_value?: unknown;
  placeholder?: string;
  options?: string[];
  dropdown_list_name?: string;
  required?: boolean;
  min?: number;
  max?: number;
  step?: number;
  default_collapsed?: boolean;
  source_node_id?: string;
  source_node_title?: string;
  node_class_type: string | null;
  node_editor?: MarkedField['node_editor'];
  audio_role?: AudioWorkflowFieldRole;
}

/** Former manual-binding shape, kept while the frontend moves to `roles` (null when the workflow is not usable). */
export interface AudioWorkflowBindingCompat {
  workflow_id: number;
  prompt_field_id: string;
  seconds_field_id: string | null;
  seed_field_id: string | null;
  is_default: boolean;
  compat: AudioWorkflowCompat | null;
  compat_checked_at: string | null;
  updated_at: string;
}

export interface AudioWorkflowSummary {
  id: number;
  name: string;
  description: string | null;
  is_active: boolean;
  updated_date: string;
  /** Visible marked fields (hidden ones are fixed values, not inputs). */
  fields: AudioWorkflowField[];
  roles: AudioWorkflowRoles;
  role_sources: AudioWorkflowRoleSources;
  is_default: boolean;
  usable: boolean;
  unusable_reason: string | null;
  compat: AudioWorkflowCompat | null;
  compat_checked_at: string | null;
  /** What inference alone would pick, ignoring explicit roles. */
  suggested: Partial<Record<AudioWorkflowRole, string>>;
  binding: AudioWorkflowBindingCompat | null;
}

const COMPAT_STALE_MS = 10 * 60_000;
export const AUDIO_SEED_LIMIT = Number.MAX_SAFE_INTEGER;
const DEFAULT_WORKFLOW_KEY = 'default_workflow_id';
const BINDINGS_MIGRATED_KEY = 'audio_workflow_bindings_migrated';
const COMPAT_KEY_PREFIX = 'workflow_compat:';

const db = () => getAudioDb();
const now = () => new Date().toISOString();

function getSetting(key: string): string | null {
  return (db().prepare('SELECT value FROM audio_settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
}

function setSetting(key: string, value: string | null): void {
  if (value === null) db().prepare('DELETE FROM audio_settings WHERE key = ?').run(key);
  else db().prepare('INSERT INTO audio_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}

/* ------------------------------------------------------------------------------------------- default workflow */

export const DEFAULT_STABLE_AUDIO_WORKFLOW_NAME = 'Stable Audio 3 · Medium Base';

/**
 * The original SFX manager's default graph (API format). batch_size stays 1 in the graph (one job = one candidate),
 * the seed node gets a concrete integer per job, and the save prefix no longer matters (outputs are fetched by /view).
 */
export const DEFAULT_STABLE_AUDIO_GRAPH: Record<string, unknown> = {
  '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'stable_audio_3_medium_base.safetensors' } },
  '2': { class_type: 'CLIPLoader', inputs: { clip_name: 't5gemma_b_b_ul2.safetensors', type: 'stable_audio', device: 'default' } },
  '3': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
  '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
  '5': { class_type: 'EmptyLatentAudio', inputs: { seconds: 3.0, batch_size: 1 } },
  '6': {
    class_type: 'KSampler',
    inputs: {
      model: ['1', 0], seed: ['9', 0], steps: 50, cfg: 7.0, sampler_name: 'lcm', scheduler: 'simple',
      positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0], denoise: 1.0,
    },
  },
  '7': { class_type: 'VAEDecodeAudio', inputs: { samples: ['6', 0], vae: ['1', 2] } },
  '8': { class_type: 'SaveAudioAdvanced', inputs: { audio: ['7', 0], filename_prefix: 'audio/conai_sfx/sfx', format: 'flac' } },
  '9': { class_type: 'Seed (rgthree)', inputs: { seed: 0 } },
};

export const DEFAULT_STABLE_AUDIO_FIELDS: MarkedField[] = [
  { id: 'prompt', label: '효과음 설명', jsonPath: '3.inputs.text', type: 'textarea', required: true, default_value: '', source_node_id: '3', node_class_type: 'CLIPTextEncode', audio_role: 'prompt' },
  { id: 'seconds', label: '길이(초)', jsonPath: '5.inputs.seconds', type: 'number', default_value: 3, min: 0.1, max: 47, step: 0.1, source_node_id: '5', node_class_type: 'EmptyLatentAudio', audio_role: 'seconds' },
  { id: 'seed', label: 'seed', jsonPath: '9.inputs.seed', type: 'number', default_value: 0, min: 0, max: 1125899906842624, step: 1, source_node_id: '9', node_class_type: 'Seed (rgthree)', audio_role: 'seed' },
];

/* ---------------------------------------------------------------------------------------------- reading */

type Graph = Record<string, { class_type?: string; inputs?: Record<string, unknown> }>;

function parseFields(workflow: Pick<WorkflowRecord, 'marked_fields'>): MarkedField[] {
  if (!workflow.marked_fields) return [];
  try {
    const parsed = JSON.parse(workflow.marked_fields);
    return Array.isArray(parsed) ? parsed as MarkedField[] : [];
  } catch {
    return [];
  }
}

function parseGraph(workflow: Pick<WorkflowRecord, 'workflow_json'>): Graph {
  try {
    const parsed = JSON.parse(workflow.workflow_json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function nodeOfPath(jsonPath: string): { nodeId: string; input: string } | null {
  const match = /^([^.]+)\.inputs\.([^.]+)$/.exec(String(jsonPath ?? ''));
  return match ? { nodeId: match[1], input: match[2] } : null;
}

function fieldClassType(field: MarkedField, graph: Graph): string | null {
  const location = nodeOfPath(field.jsonPath);
  return field.node_class_type ?? (location ? graph[location.nodeId]?.class_type ?? null : null);
}

/* ---------------------------------------------------------------------------------------------- roles */

/** Workflow save check (POST/PUT /api/workflows): known roles, visible fields, matching types, one field per role. */
export function validateWorkflowAudioRoles(markedFields: unknown): string | null {
  if (!Array.isArray(markedFields)) return null;
  const taken = new Map<AudioWorkflowRole, string>();
  for (const candidate of markedFields) {
    if (!candidate || typeof candidate !== 'object') continue;
    const field = candidate as MarkedField;
    const role = field.audio_role as unknown;
    if (role === undefined || role === null) continue;
    if (!FIELD_ROLES.includes(role as AudioWorkflowFieldRole)) return `필드 ${field.id}: audio_role은 ${FIELD_ROLES.join(', ')} 중 하나여야 해.`;
    if (role === 'custom') continue;
    const audioRole = role as AudioWorkflowRole;
    if (field.hidden === true) return `필드 ${field.id}: 숨긴 필드에는 오디오 ${audioRole} 역할을 줄 수 없어.`;
    if (!ROLE_TYPES[audioRole].includes(field.type)) return `필드 ${field.id}: 오디오 ${audioRole} 역할은 ${ROLE_TYPES[audioRole].join('/')} 필드만 가능해 (지금: ${field.type}).`;
    const other = taken.get(audioRole);
    if (other !== undefined) return `오디오 ${audioRole} 역할이 ${other}, ${field.id} 두 필드에 있어. 하나만 골라줘.`;
    taken.set(audioRole, field.id);
  }
  return null;
}

const NOT_A_PROMPT = /neg(ative)?|lyric|네거티브|부정|가사/i;
const SECONDS_PATH = /\.(seconds|duration|audio_duration|length_seconds|clip_length)$/i;
const SEED_PATH = /\.inputs\.(noise_)?seed$/;

/** Node ids wired into some node's `positive` / `negative` input. */
function conditioningNodes(graph: Graph, input: 'positive' | 'negative'): Set<string> {
  const ids = new Set<string>();
  for (const node of Object.values(graph)) {
    const link = node?.inputs?.[input];
    if (Array.isArray(link) && (typeof link[0] === 'string' || typeof link[0] === 'number')) ids.add(String(link[0]));
  }
  return ids;
}

/**
 * Roles of a workflow's visible marked fields: an explicit `audio_role` wins, the rest are inferred among fields with
 * no role ('custom' fields never are). The prompt skips negative / lyrics text; a marked `.seed` field becomes the seed
 * so count > 1 never runs every job with its fixed default.
 */
export function resolveAudioWorkflowRoles(fields: MarkedField[], graph: Graph): { roles: AudioWorkflowRoles; role_sources: AudioWorkflowRoleSources } {
  const visible = fields.filter((field) => field.hidden !== true);
  const roles: AudioWorkflowRoles = { prompt: null, seconds: null, seed: null };
  const sources: AudioWorkflowRoleSources = {};
  for (const role of AUDIO_WORKFLOW_ROLES) {
    const explicit = visible.find((field) => field.audio_role === role && ROLE_TYPES[role].includes(field.type));
    if (explicit) { roles[role] = explicit.id; sources[role] = 'explicit'; }
  }
  const free = () => visible.filter((field) => (field.audio_role === undefined || field.audio_role === null) && !Object.values(roles).includes(field.id));
  const pick = (role: AudioWorkflowRole, field: MarkedField | undefined) => {
    if (roles[role] !== null || !field) return;
    roles[role] = field.id;
    sources[role] = 'auto';
  };

  const negative = conditioningNodes(graph, 'negative');
  const positive = conditioningNodes(graph, 'positive');
  const nodeId = (field: MarkedField) => nodeOfPath(field.jsonPath)?.nodeId ?? field.source_node_id ?? '';
  const texts = free().filter((field) => ROLE_TYPES.prompt.includes(field.type)
    && !NOT_A_PROMPT.test(`${field.id} ${field.label ?? ''} ${field.source_node_title ?? ''}`)
    && !(negative.has(nodeId(field)) && !positive.has(nodeId(field))));
  pick('prompt', texts.find((field) => positive.has(nodeId(field)))
    ?? texts.find((field) => /cliptextencode|textencode/i.test(fieldClassType(field, graph) ?? '') && /\.inputs\.text$/.test(field.jsonPath))
    ?? texts.find((field) => /prompt|caption|tags|style|text/i.test(`${field.id} ${field.label ?? ''}`))
    ?? texts[0]);

  const numbers = () => free().filter((field) => field.type === 'number');
  pick('seconds', numbers().find((field) => SECONDS_PATH.test(field.jsonPath))
    ?? numbers().find((field) => /seconds|duration/i.test(`${field.id} ${field.label ?? ''}`)));
  const seeds = numbers().filter((field) => SEED_PATH.test(field.jsonPath));
  pick('seed', seeds.find((field) => fieldClassType(field, graph) === 'Seed (rgthree)') ?? seeds[0]);
  return { roles, role_sources: sources };
}

/** Visible scalar fields that are no role: what an order's `inputs` may fill. */
export function audioCustomFields(fields: MarkedField[], roles: AudioWorkflowRoles): MarkedField[] {
  const roleIds = new Set(Object.values(roles));
  return fields.filter((field) => field.hidden !== true && SCALAR_TYPES.has(field.type) && !roleIds.has(field.id));
}

export function isAudioScalarField(field: MarkedField): boolean {
  return SCALAR_TYPES.has(field.type);
}

function usabilityOf(fields: MarkedField[], roles: AudioWorkflowRoles): { usable: boolean; unusable_reason: string | null } {
  if (!roles.prompt) {
    return { usable: false, unusable_reason: '프롬프트로 쓸 텍스트 필드가 없어. 워크플로 편집에서 text/textarea 필드를 마킹해줘.' };
  }
  const blocking = fields.filter((field) => !SCALAR_TYPES.has(field.type) && isMissingRequiredWorkflowInput(field, field.default_value));
  if (blocking.length > 0) {
    return { usable: false, unusable_reason: `필수 입력 ${blocking.map((field) => field.label || field.id).join(', ')}(${[...new Set(blocking.map((field) => field.type))].join('/')})은 오디오 탭에서 채울 수 없어. 생성 탭에서 실행해줘.` };
  }
  return { usable: true, unusable_reason: null };
}

interface AudioWorkflowState {
  workflow: WorkflowRecord;
  fields: MarkedField[];
  graph: Graph;
  roles: AudioWorkflowRoles;
  role_sources: AudioWorkflowRoleSources;
  usable: boolean;
  unusable_reason: string | null;
}

function stateOf(workflow: WorkflowRecord): AudioWorkflowState {
  const fields = parseFields(workflow);
  const graph = parseGraph(workflow);
  const { roles, role_sources } = resolveAudioWorkflowRoles(fields, graph);
  return { workflow, fields, graph, roles, role_sources, ...usabilityOf(fields, roles) };
}

/** Pick a likely field for each role from the marked fields alone (explicit roles ignored). */
export function suggestAudioWorkflowRoles(workflow: Pick<WorkflowRecord, 'marked_fields' | 'workflow_json'>): Partial<Record<AudioWorkflowRole, string>> {
  const fields = parseFields(workflow).map(({ audio_role: _role, ...field }) => field as MarkedField);
  const { roles } = resolveAudioWorkflowRoles(fields, parseGraph(workflow));
  return Object.fromEntries(Object.entries(roles).filter(([, id]) => id !== null)) as Partial<Record<AudioWorkflowRole, string>>;
}

/* ---------------------------------------------------------------------------------------------- migration */

/**
 * One-time move of the former manual bindings (audio_workflow_bindings) onto the workflows' marked fields, and of the
 * default flag into audio_settings. A workflow whose fields already carry a role is left as it is. Idempotent.
 */
export function migrateAudioWorkflowBindings(): void {
  if (getSetting(BINDINGS_MIGRATED_KEY)) return;
  const rows = db().prepare('SELECT workflow_id, prompt_field_id, seconds_field_id, seed_field_id, is_default FROM audio_workflow_bindings ORDER BY workflow_id')
    .all() as Array<{ workflow_id: number; prompt_field_id: string; seconds_field_id: string; seed_field_id: string; is_default: number }>;
  for (const row of rows) {
    const workflow = WorkflowModel.findById(row.workflow_id);
    if (!workflow) continue;
    const fields = parseFields(workflow);
    if (!fields.some((field) => field.audio_role)) {
      const bound: Record<AudioWorkflowRole, string> = { prompt: row.prompt_field_id, seconds: row.seconds_field_id, seed: row.seed_field_id };
      let changed = false;
      const next = fields.map((field) => {
        const role = AUDIO_WORKFLOW_ROLES.find((entry) => bound[entry] === field.id && ROLE_TYPES[entry].includes(field.type) && field.hidden !== true);
        if (!role) return field;
        changed = true;
        return { ...field, audio_role: role };
      });
      if (changed && validateWorkflowAudioRoles(next) === null) WorkflowModel.update(workflow.id, { marked_fields: next });
    }
    if (row.is_default === 1 && !getSetting(DEFAULT_WORKFLOW_KEY)) setSetting(DEFAULT_WORKFLOW_KEY, String(row.workflow_id));
  }
  setSetting(BINDINGS_MIGRATED_KEY, now());
}

/* ---------------------------------------------------------------------------------------------- listing */

function audioWorkflowStates(): AudioWorkflowState[] {
  migrateAudioWorkflowBindings();
  return WorkflowModel.findAll(false, 'audio').map(stateOf);
}

/** The stored default when it is active and usable, otherwise the first active usable audio workflow. */
function defaultWorkflowId(states: AudioWorkflowState[]): number | null {
  const runnable = states.filter((state) => state.workflow.is_active && state.usable);
  const stored = Number(getSetting(DEFAULT_WORKFLOW_KEY));
  return (runnable.find((state) => state.workflow.id === stored) ?? runnable[0])?.workflow.id ?? null;
}

type CompatCacheEntry = { workflow_updated_date: string; compat: AudioWorkflowCompat };

function readCompatCache(workflow: WorkflowRecord, entries?: Map<string, string>): AudioWorkflowCompat | null {
  const raw = entries ? entries.get(COMPAT_KEY_PREFIX + workflow.id) : getSetting(COMPAT_KEY_PREFIX + workflow.id);
  if (!raw) return null;
  try {
    const entry = JSON.parse(raw) as CompatCacheEntry;
    // A saved workflow (graph, fields or roles) invalidates its check.
    return entry.workflow_updated_date === workflow.updated_date ? entry.compat : null;
  } catch {
    return null;
  }
}

function toField(field: MarkedField, graph: Graph): AudioWorkflowField {
  return {
    id: field.id, label: field.label, description: field.description, type: field.type, json_path: field.jsonPath,
    default_value: field.default_value, placeholder: field.placeholder, options: field.options, dropdown_list_name: field.dropdown_list_name,
    required: field.required, min: field.min, max: field.max, step: field.step, default_collapsed: field.default_collapsed,
    source_node_id: field.source_node_id, source_node_title: field.source_node_title, node_class_type: fieldClassType(field, graph),
    node_editor: field.node_editor, audio_role: field.audio_role,
  };
}

function summarize(state: AudioWorkflowState, isDefault: boolean, compat: AudioWorkflowCompat | null): AudioWorkflowSummary {
  const { workflow, roles } = state;
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description ?? null,
    is_active: workflow.is_active,
    updated_date: workflow.updated_date,
    fields: state.fields.filter((field) => field.hidden !== true).map((field) => toField(field, state.graph)),
    roles,
    role_sources: state.role_sources,
    is_default: isDefault,
    usable: state.usable,
    unusable_reason: state.unusable_reason,
    compat,
    compat_checked_at: compat?.checked_at ?? null,
    suggested: suggestAudioWorkflowRoles(workflow),
    binding: state.usable && roles.prompt ? {
      workflow_id: workflow.id, prompt_field_id: roles.prompt, seconds_field_id: roles.seconds, seed_field_id: roles.seed,
      is_default: isDefault, compat, compat_checked_at: compat?.checked_at ?? null, updated_at: workflow.updated_date,
    } : null,
  };
}

export function listAudioWorkflows(): AudioWorkflowSummary[] {
  const states = audioWorkflowStates();
  const defaultId = defaultWorkflowId(states);
  const entries = new Map((db().prepare(`SELECT key, value FROM audio_settings WHERE key LIKE '${COMPAT_KEY_PREFIX}%'`).all() as Array<{ key: string; value: string }>)
    .map((row) => [row.key, row.value]));
  return states.map((state) => summarize(state, state.workflow.id === defaultId, readCompatCache(state.workflow, entries)));
}

function requireAudioKind(workflowId: number): WorkflowRecord {
  const workflow = WorkflowModel.findById(workflowId);
  if (!workflow) throw new AudioServiceError('워크플로를 찾을 수 없어.', 404);
  if (workflow.kind !== 'audio') throw new AudioServiceError('오디오 종류 워크플로가 아니야. 워크플로 편집에서 종류를 오디오로 바꿔줘.');
  return workflow;
}

/** An existing, active audio workflow (queueing an already stored order needs no more than this). */
export function requireRunnableAudioWorkflow(workflowId: number): WorkflowRecord {
  const workflow = requireAudioKind(workflowId);
  if (!workflow.is_active) throw new AudioServiceError('비활성 워크플로야.');
  return workflow;
}

/** The workflow behind a new order (the default one when no id is given): active, kind audio and usable. */
export function requireAudioWorkflow(workflowId?: number | null): { workflow: WorkflowRecord; fields: MarkedField[]; roles: AudioWorkflowRoles } {
  migrateAudioWorkflowBindings();
  let id = workflowId ?? null;
  if (id === null) {
    id = defaultWorkflowId(audioWorkflowStates());
    if (id === null) throw new AudioServiceError('쓸 수 있는 오디오 워크플로가 없어. 오디오 설정에서 기본 워크플로를 추가하거나 생성 탭에서 오디오 워크플로를 만들어줘.', 409);
  }
  const state = stateOf(requireRunnableAudioWorkflow(id));
  if (!state.usable) throw new AudioServiceError(state.unusable_reason ?? '이 워크플로는 오디오 탭에서 쓸 수 없어.');
  return { workflow: state.workflow, fields: state.fields, roles: state.roles };
}

/** Custom input fields of an audio workflow (MCP field listing). */
export function getAudioWorkflowCustomFields(workflowId: number): MarkedField[] {
  const state = stateOf(requireAudioKind(workflowId));
  return audioCustomFields(state.fields, state.roles);
}

/* ---------------------------------------------------------------------------------------------- roles (save) */

export interface AudioWorkflowRolesInput {
  prompt_field_id?: unknown;
  seconds_field_id?: unknown;
  seed_field_id?: unknown;
  is_default?: unknown;
}

function roleFieldOf(fields: MarkedField[], value: unknown, role: AudioWorkflowRole): string {
  if (typeof value !== 'string' || !value.trim()) throw new AudioServiceError(`${role} 필드를 골라줘.`);
  const field = fields.find((entry) => entry.id === value.trim());
  if (!field) throw new AudioServiceError(`${role} 필드 ${value}가 워크플로에 없어.`);
  if (field.hidden === true) throw new AudioServiceError(`${role} 필드 ${field.id}는 숨긴 필드야.`);
  if (!ROLE_TYPES[role].includes(field.type)) throw new AudioServiceError(`${role} 필드는 ${ROLE_TYPES[role].join('/')} 형식이어야 해 (지금: ${field.type}).`);
  return field.id;
}

/**
 * Save the role fields picked in the audio settings onto the workflow's marked fields (the former binding endpoint).
 * seconds / seed: undefined keeps the current role, null or '' means none — the field inference would pick is marked
 * 'custom' so "none" sticks. Then the default flag and a fresh server check.
 */
export async function saveAudioWorkflowRoles(workflowId: number, input: AudioWorkflowRolesInput): Promise<AudioWorkflowSummary> {
  migrateAudioWorkflowBindings();
  const workflow = requireAudioKind(workflowId);
  const fields = parseFields(workflow);
  const graph = parseGraph(workflow);
  const assign: Partial<Record<AudioWorkflowRole, string | null>> = { prompt: roleFieldOf(fields, input.prompt_field_id, 'prompt') };
  for (const role of ['seconds', 'seed'] as const) {
    const value = input[`${role}_field_id`];
    if (value === undefined) continue;
    assign[role] = value === null || value === '' ? null : roleFieldOf(fields, value, role);
  }
  const picked = Object.values(assign).filter((id): id is string => typeof id === 'string');
  if (new Set(picked).size !== picked.length) throw new AudioServiceError('역할마다 서로 다른 필드를 골라줘.');

  let next = fields.map((field) => {
    let role = field.audio_role;
    for (const [entry, id] of Object.entries(assign) as Array<[AudioWorkflowRole, string | null]>) {
      if (field.id === id) role = entry;
      else if (role === entry) role = undefined;
    }
    const { audio_role: _old, ...rest } = field;
    return role ? { ...rest, audio_role: role } : rest as MarkedField;
  });
  for (const [role, id] of Object.entries(assign) as Array<[AudioWorkflowRole, string | null]>) {
    if (id !== null) continue;
    for (let auto = resolveAudioWorkflowRoles(next, graph).roles[role]; auto !== null; auto = resolveAudioWorkflowRoles(next, graph).roles[role]) {
      const target = auto;
      next = next.map((field) => (field.id === target ? { ...field, audio_role: 'custom' } : field));
    }
  }
  const error = validateWorkflowAudioRoles(next);
  if (error) throw new AudioServiceError(error);
  if (JSON.stringify(next) !== JSON.stringify(fields)) WorkflowModel.update(workflowId, { marked_fields: next });

  if (input.is_default === true) setSetting(DEFAULT_WORKFLOW_KEY, String(workflowId));
  else if (input.is_default === false && getSetting(DEFAULT_WORKFLOW_KEY) === String(workflowId)) setSetting(DEFAULT_WORKFLOW_KEY, null);
  await checkAudioWorkflowCompatibility(workflowId, { force: true }).catch(() => undefined);
  return listAudioWorkflows().find((entry) => entry.id === workflowId)!;
}

/** Register the original app's Stable Audio 3 graph on the generation side (its fields carry the roles). */
export async function addDefaultStableAudioWorkflow(): Promise<AudioWorkflowSummary> {
  let name = DEFAULT_STABLE_AUDIO_WORKFLOW_NAME;
  for (let suffix = 2; WorkflowModel.existsByName(name); suffix += 1) name = `${DEFAULT_STABLE_AUDIO_WORKFLOW_NAME} (${suffix})`;
  const id = WorkflowModel.create({
    name,
    description: 'Stable Audio 3 효과음 생성 (원래 SFX 매니저 기본 그래프)',
    workflow_json: JSON.stringify(DEFAULT_STABLE_AUDIO_GRAPH, null, 2),
    marked_fields: DEFAULT_STABLE_AUDIO_FIELDS,
    is_active: true,
    kind: 'audio',
    color: '#7c4dff',
  });
  await checkAudioWorkflowCompatibility(id, { force: true }).catch(() => undefined);
  return listAudioWorkflows().find((entry) => entry.id === id)!;
}

/* ---------------------------------------------------------------------------------------------- compatibility */

function numericBounds(spec: unknown[] | null): { min: number | null; max: number | null } | null {
  if (!spec || (spec[0] !== 'INT' && spec[0] !== 'FLOAT')) return null;
  const { min, max } = specOptions(spec);
  const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return { min: num(min), max: num(max) };
}

/** The shared node check, plus what audio orders need: the seconds / seed limits and marked numeric defaults in range. */
async function checkServer(
  server: { id: number; name: string; endpoint: string },
  graph: Graph,
  roles: AudioWorkflowRoles,
  fields: MarkedField[],
  force: boolean,
): Promise<AudioServerCompat> {
  const result: AudioServerCompat = { server_id: server.id, server_name: server.name, status: 'ok', issues: [], seconds_max: null, seed_max: null };
  const classTypes = [...new Set(Object.values(graph).map((node) => node?.class_type).filter((value): value is string => typeof value === 'string'))];
  let infos: Map<string, ComfyObjectInfoNode | null>;
  try {
    infos = new Map(await Promise.all(classTypes.map(async (type) => [type, await fetchComfyNodeInfo(server.endpoint, type, { force })] as const)));
  } catch (error) {
    return { ...result, status: 'unreachable', issues: [`object_info를 읽지 못했어: ${(error as Error).message}`] };
  }
  result.issues.push(...checkComfyWorkflowNodes(graph as Record<string, ApiNode>, infos).map((issue) => `노드 ${issue.node_id}: ${issue.message}`));

  const boundsOfField = (fieldId: string | null | undefined) => {
    const field = fields.find((entry) => entry.id === fieldId);
    const location = field ? nodeOfPath(field.jsonPath) : null;
    const classType = location ? graph[location.nodeId]?.class_type : undefined;
    const info = classType ? infos.get(classType) : null;
    return info && location ? numericBounds(specOf(info, location.input)) : null;
  };
  result.seconds_max = boundsOfField(roles.seconds)?.max ?? null;
  result.seed_max = boundsOfField(roles.seed)?.max ?? null;
  for (const field of fields) {
    if (field.type !== 'number' || typeof field.default_value !== 'number') continue;
    if (field.id === roles.seconds || field.id === roles.seed) continue;
    const bounds = boundsOfField(field.id);
    if (bounds?.max !== null && bounds?.max !== undefined && field.default_value > bounds.max) result.issues.push(`필드 ${field.id}: 기본값 ${field.default_value} > 최대 ${bounds.max}`);
    if (bounds?.min !== null && bounds?.min !== undefined && field.default_value < bounds.min) result.issues.push(`필드 ${field.id}: 기본값 ${field.default_value} < 최소 ${bounds.min}`);
  }
  if (result.issues.length > 0) result.status = 'incompatible';
  return result;
}

/** The non-modal servers this workflow may run on (its links, or every active server when it has none). */
export function audioWorkflowServers(workflowId: number): Array<{ id: number; name: string; endpoint: string }> {
  const { eligibleServers } = getGenerationRoutingServers(workflowId);
  return eligibleServers
    .filter((server) => server.backend_type !== 'modal')
    .map((server) => ({ id: server.id, name: server.name, endpoint: server.endpoint }));
}

/** Check a workflow against every server that may run it and remember the result until the workflow changes. */
export async function checkAudioWorkflowCompatibility(workflowId: number, options: { force?: boolean } = {}): Promise<AudioWorkflowCompat> {
  const workflow = WorkflowModel.findById(workflowId);
  if (!workflow) throw new AudioServiceError('워크플로를 찾을 수 없어.', 404);
  const state = stateOf(workflow);
  const servers = audioWorkflowServers(workflowId);
  const results: AudioServerCompat[] = [];
  for (const server of servers) results.push(await checkServer(server, state.graph, state.roles, state.fields, options.force === true));
  const compatible = results.filter((entry) => entry.status === 'ok');
  const minOf = (values: Array<number | null>) => {
    const known = values.filter((value): value is number => value !== null);
    return known.length ? Math.min(...known) : null;
  };
  const compat: AudioWorkflowCompat = {
    checked_at: now(),
    ok: compatible.length > 0,
    servers: results,
    seconds_max: minOf(compatible.map((entry) => entry.seconds_max)),
    seed_max: minOf(compatible.map((entry) => entry.seed_max)),
    issues: servers.length === 0 ? ['이 워크플로를 돌릴 수 있는 ComfyUI 서버가 없어.'] : [],
  };
  const entry: CompatCacheEntry = { workflow_updated_date: workflow.updated_date, compat };
  setSetting(COMPAT_KEY_PREFIX + workflowId, JSON.stringify(entry));
  return compat;
}

/** The stored check when it is recent enough and the workflow has not changed since, otherwise a new one. */
export async function freshAudioWorkflowCompatibility(workflowId: number): Promise<AudioWorkflowCompat> {
  const workflow = WorkflowModel.findById(workflowId);
  const cached = workflow ? readCompatCache(workflow) : null;
  const checkedAt = cached ? Date.parse(cached.checked_at) : NaN;
  if (cached && Number.isFinite(checkedAt) && Date.now() - checkedAt < COMPAT_STALE_MS) return cached;
  return checkAudioWorkflowCompatibility(workflowId);
}

import crypto from 'crypto';
import path from 'path';
import { getAudioDb } from '../../database/audioDb';
import { FileStoreService } from '../fileStoreService';
import { nativeEditRevision } from '../nativeEditRevision';
import { audioLabelStem, validateAudioLabel } from './audioNaming';
import { PROJECT_ORDER_STATES, readWithAudioQueue } from './audioOrderStatus';
import {
  AUDIO_MIME_BY_EXTENSION,
  getAudioFile,
  ingestAudioBuffer,
  ingestAudioFile,
  ingestAudioLink,
  normalizeAudioExtension,
  type AudioFileRecord,
} from './audioStore';
import { releaseUnreferencedAudioBlobs } from './audioMaintenance';
import { parseJsonOr } from '../../utils/json';

/**
 * The sound-effect workspace: projects → groups → candidates (generated takes, uploads, edits), group comments.
 * Business rules live here; the REST routes and MCP tools are thin callers.
 *
 * Both the web and authorized assistant tools can record review decisions and comments.
 */

export const AUDIO_INBOX_GROUP_NAME = '받은 파일';
export const AUDIO_REVIEW_STATES = ['pending', 'selected', 'rejected'] as const;
export const AUDIO_CANDIDATE_ORIGINS = ['generated', 'uploaded', 'edited', 'imported'] as const;
export const AUDIO_COMMENT_STATES = ['pending', 'completed'] as const;
export type AudioReview = (typeof AUDIO_REVIEW_STATES)[number];
export type AudioCandidateOrigin = (typeof AUDIO_CANDIDATE_ORIGINS)[number];
export type AudioCommentStatus = (typeof AUDIO_COMMENT_STATES)[number];
/** Who acted, decided by the server: MCP tools are 'ai', the web is 'user' unless a page-assistant action applied it. */
export type AudioActorKind = 'user' | 'ai';
export interface AudioActor { kind: AudioActorKind; accountId: number | null }
export type AudioGroupFilter = 'unselected' | 'has_comments' | 'pending_comments' | 'completed_comments';

export class AudioServiceError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface AudioProject {
  id: string;
  name: string;
  description: string;
  created_by_account_id: number | null;
  created_at: string;
  updated_at: string;
  group_count: number;
  candidate_count: number;
  inbox_group_id: string | null;
}

export interface AudioGroup {
  id: string;
  project_id: string;
  /** Project heading for workspace-wide search without loading the project directory. */
  project_name?: string;
  name: string;
  label: string | null;
  /** What the sound is for, in a person's words. */
  description: string;
  /** The representative generation prompt (the generate bar starts from it). */
  prompt: string;
  /** The folder (그룹 in the UI) the effect sits in; null = directly under the project. */
  folder_id: string | null;
  /** Custom workflow inputs remembered for this effect (lyrics, bpm, ...) by marked-field id; kept across workflows. */
  inputs: Record<string, string>;
  is_inbox: boolean;
  created_at: string;
  updated_at: string;
  candidate_count: number;
  selected_count: number;
  pending_review_count: number;
  comment_count: number;
  pending_comment_count: number;
  completed_comment_count: number;
}

export interface AudioFolder {
  id: string;
  project_id: string;
  name: string;
  created_at: string;
  updated_at: string;
  group_count: number;
}

export interface AudioCandidate {
  id: string;
  group_id: string;
  project_id: string;
  file_hash: string;
  parent_id: string | null;
  origin: AudioCandidateOrigin;
  name: string;
  review: AudioReview;
  notes: string;
  edit: unknown;
  provenance: unknown;
  order_id: string | null;
  job_id: string | null;
  created_by_account_id: number | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
  /** When the take was last adopted; null while not adopted, or when an old adoption's time is unknown. */
  adopted_at: string | null;
  /** When a person confirmed the adoption; an AI never sets it. */
  confirmed_at: string | null;
  confirmed_by_account_id: number | null;
  reviewed_by: AudioActorKind | null;
  review_reason: string;
  revision: string;
  file: {
    ext: string;
    mime_type: string;
    size: number;
    duration: number | null;
    sample_rate: number | null;
    channels: number | null;
    codec: string | null;
  };
}

export interface AudioComment {
  id: string;
  group_id: string;
  text: string;
  status: AudioCommentStatus;
  revision: number;
  completion_note: string;
  completed_at: string | null;
  author_account_id: number | null;
  created_at: string;
  updated_at: string;
  /** The take the comment is about; null = the whole task. */
  candidate_id: string | null;
  position_seconds: number | null;
  author_kind: AudioActorKind | null;
  completed_by: AudioActorKind | null;
}

/** Where an import lands: a group, or a project's 받은 파일 inbox. */
export type AudioImportTarget = { groupId: string } | { projectId: string };

export const now = () => new Date().toISOString();
const newId = () => crypto.randomUUID();
const db = () => getAudioDb();

export function text(value: unknown, field: string, max: number, required = true): string {
  if (value === undefined || value === null) {
    if (required) throw new AudioServiceError(`${field}을(를) 입력해줘.`);
    return '';
  }
  if (typeof value !== 'string') throw new AudioServiceError(`${field} 형식이 잘못됐어.`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new AudioServiceError(`${field}을(를) 입력해줘.`);
  if ([...trimmed].length > max) throw new AudioServiceError(`${field}은(는) ${max}자까지야.`);
  return trimmed;
}

function intInRange(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

function isUniqueViolation(error: unknown): boolean {
  return String((error as { code?: string })?.code ?? '').startsWith('SQLITE_CONSTRAINT');
}

export interface AudioListOptions {
  limit?: unknown;
  cursor?: unknown;
  offset?: unknown;
}

export interface AudioListPage<T> {
  items: T[];
  limit: number;
  offset: number;
  next_cursor: string | null;
  has_more: boolean;
}

export function audioListBounds(options: AudioListOptions): { limit: number; offset: number } {
  const limit = options.limit === undefined ? 200 : Number(options.limit);
  const rawOffset = options.cursor ?? options.offset ?? 0;
  const offset = Number(rawOffset);
  if ((options.limit !== undefined && typeof options.limit !== 'number' && typeof options.limit !== 'string')
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new AudioServiceError('limit은 1~200 정수여야 해.');
  if ((typeof rawOffset !== 'string' && typeof rawOffset !== 'number') || !Number.isSafeInteger(offset) || offset < 0
    || (typeof rawOffset === 'string' && !/^\d+$/.test(rawOffset))) {
    throw new AudioServiceError('cursor/offset은 0 이상의 정수여야 해.');
  }
  return { limit, offset };
}

function listPage<T>(rows: T[], limit: number, offset: number): AudioListPage<T> {
  const has_more = rows.length > limit;
  return { items: rows.slice(0, limit), limit, offset, has_more, next_cursor: has_more ? String(offset + limit) : null };
}

type AudioProjectInfo = Omit<AudioProject, 'group_count' | 'candidate_count' | 'inbox_group_id'>;
type AudioGroupInfo = Omit<AudioGroup, 'candidate_count' | 'selected_count' | 'pending_review_count' | 'comment_count' | 'pending_comment_count' | 'completed_comment_count'>;

/** Internal identity/metadata lookups deliberately do not calculate directory counts. */
export function getAudioProjectInfo(id: string): AudioProjectInfo {
  const row = db().prepare('SELECT * FROM audio_projects WHERE id = ?').get(String(id)) as AudioProjectInfo | undefined;
  if (!row) throw new AudioServiceError('프로젝트를 찾을 수 없어.', 404);
  return row;
}

export function getAudioGroupInfo(id: string): AudioGroupInfo {
  const row = db().prepare('SELECT * FROM audio_groups WHERE id = ?').get(String(id)) as (Omit<AudioGroupInfo, 'is_inbox' | 'inputs'> & { is_inbox: number; inputs_json: string }) | undefined;
  if (!row) throw new AudioServiceError('효과음을 찾을 수 없어.', 404);
  const { inputs_json: inputs, ...rest } = row;
  return { ...rest, inputs: parseGroupInputs(inputs), is_inbox: row.is_inbox === 1 };
}

export const AUDIO_GROUP_INPUT_MAX_KEYS = 64;
export const AUDIO_GROUP_INPUT_MAX_CHARS = 16000;

function parseGroupInputs(value: string | null | undefined): Record<string, string> {
  try {
    const parsed = JSON.parse(value || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Merge a patch into a group's remembered inputs: a string sets the key ('' is kept as an intentional empty value),
 * null removes it (the workflow default applies again). Keys the patch does not name stay, including ones of other
 * workflows.
 */
function mergeGroupInputs(current: Record<string, string>, patch: unknown): Record<string, string> {
  if (patch === undefined) return current;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new AudioServiceError('inputs는 {필드 id: 문자열 | null} 객체여야 해.');
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (key.length < 1 || key.length > 128) throw new AudioServiceError('inputs 키는 1~128자여야 해.');
    if (value === null) { delete next[key]; continue; }
    if (typeof value !== 'string') throw new AudioServiceError(`inputs.${key}: 값은 문자열이나 null이어야 해.`);
    if (value.length > AUDIO_GROUP_INPUT_MAX_CHARS) throw new AudioServiceError(`inputs.${key}는 ${AUDIO_GROUP_INPUT_MAX_CHARS}자 이하여야 해.`);
    next[key] = value;
  }
  if (Object.keys(next).length > AUDIO_GROUP_INPUT_MAX_KEYS) throw new AudioServiceError(`inputs는 효과음마다 ${AUDIO_GROUP_INPUT_MAX_KEYS}개까지야.`);
  return next;
}


/* ---------------------------------------------------------------- projects */

const PROJECT_SELECT = `
  SELECT p.*,
    (SELECT count(*) FROM audio_groups g WHERE g.project_id = p.id) AS group_count,
    (SELECT count(*) FROM audio_candidates c JOIN audio_groups g ON g.id = c.group_id
      WHERE g.project_id = p.id AND c.deleted_at IS NULL) AS candidate_count,
    (SELECT g.id FROM audio_groups g WHERE g.project_id = p.id AND g.is_inbox = 1) AS inbox_group_id
  FROM audio_projects p`;

export function listAudioProjects(options: AudioListOptions = {}): AudioListPage<AudioProject> {
  const { limit, offset } = audioListBounds(options);
  const rows = db().prepare(`
    WITH page AS MATERIALIZED (
      SELECT * FROM audio_projects ORDER BY created_at, id LIMIT ? OFFSET ?
    ), groups AS MATERIALIZED (
      SELECT g.id, g.project_id, g.is_inbox FROM page p JOIN audio_groups g ON g.project_id = p.id
    ), group_counts AS (
      SELECT project_id, count(*) AS group_count, max(CASE WHEN is_inbox = 1 THEN id END) AS inbox_group_id
      FROM groups GROUP BY project_id
    ), candidate_counts AS (
      SELECT g.project_id, count(*) AS candidate_count FROM groups g
      JOIN audio_candidates c ON c.group_id = g.id AND c.deleted_at IS NULL GROUP BY g.project_id
    )
    SELECT p.*, coalesce(g.group_count, 0) AS group_count, coalesce(c.candidate_count, 0) AS candidate_count, g.inbox_group_id
    FROM page p LEFT JOIN group_counts g ON g.project_id = p.id LEFT JOIN candidate_counts c ON c.project_id = p.id
    ORDER BY p.created_at, p.id
  `).all(limit + 1, offset) as AudioProject[];
  return listPage(rows, limit, offset);
}

export function getAudioProject(id: string): AudioProject {
  const row = db().prepare(`${PROJECT_SELECT} WHERE p.id = ?`).get(String(id)) as AudioProject | undefined;
  if (!row) throw new AudioServiceError('프로젝트를 찾을 수 없어.', 404);
  return row;
}

/** Create a project together with its 받은 파일 inbox group. */
export function createAudioProject(input: { name?: unknown; description?: unknown }, accountId: number | null): AudioProject {
  const name = text(input.name, '프로젝트 이름', 120);
  const description = text(input.description, '설명', 4000, false);
  const id = newId();
  const at = now();
  try {
    db().transaction(() => {
      db().prepare(`INSERT INTO audio_projects (id, name, description, created_by_account_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(id, name, description, accountId, at, at);
      db().prepare(`INSERT INTO audio_groups (id, project_id, name, label, description, is_inbox, created_at, updated_at) VALUES (?, ?, ?, NULL, '', 1, ?, ?)`)
        .run(newId(), id, AUDIO_INBOX_GROUP_NAME, at, at);
    }).immediate();
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudioServiceError('같은 이름의 프로젝트가 이미 있어.', 409);
    throw error;
  }
  return getAudioProject(id);
}

export function updateAudioProject(id: string, input: { name?: unknown; description?: unknown }): AudioProject {
  const current = getAudioProjectInfo(id);
  const name = input.name === undefined ? current.name : text(input.name, '프로젝트 이름', 120);
  const description = input.description === undefined ? current.description : text(input.description, '설명', 4000, false);
  try {
    db().prepare('UPDATE audio_projects SET name = ?, description = ?, updated_at = ? WHERE id = ?').run(name, description, now(), current.id);
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudioServiceError('같은 이름의 프로젝트가 이미 있어.', 409);
    throw error;
  }
  return getAudioProject(current.id);
}

/** Delete a project with its groups, candidates and comments; blobs nothing else uses go to the RecycleBin. */
export async function deleteAudioProject(id: string): Promise<{ deleted: true; released: number }> {
  const project = getAudioProjectInfo(id);
  const hashes = db().prepare(`
    SELECT DISTINCT c.file_hash FROM audio_candidates c JOIN audio_groups g ON g.id = c.group_id WHERE g.project_id = ?
  `).all(project.id) as Array<{ file_hash: string }>;
  const snapshot = snapshotCandidatesForRelease(hashes.map((row) => row.file_hash));
  await cancelOrdersOf((db().prepare('SELECT id FROM audio_groups WHERE project_id = ?').all(project.id) as Array<{ id: string }>).map((row) => row.id));
  db().prepare('DELETE FROM audio_projects WHERE id = ?').run(project.id);
  const released = await releaseUnreferencedAudioBlobs(hashes.map((row) => row.file_hash), snapshot);
  return { deleted: true, released: released.released };
}

/* ---------------------------------------------------------------- groups */

/** Aggregate each relation once for the bounded page; joining raw candidates and comments would multiply counts. */
export const GROUP_AGGREGATES = `
  , candidate_counts AS (
    SELECT c.group_id, count(*) AS candidate_count, sum(c.review = 'selected') AS selected_count,
      sum(c.review = 'pending') AS pending_review_count,
      sum(c.review = 'selected' AND c.confirmed_at IS NULL) AS unconfirmed_count, max(c.updated_at) AS activity_at
    FROM page g CROSS JOIN audio_candidates c ON c.group_id = g.id AND c.deleted_at IS NULL GROUP BY c.group_id
  ), comment_counts AS (
    SELECT m.group_id, count(*) AS comment_count, sum(m.status = 'pending') AS pending_comment_count,
      sum(m.status = 'completed') AS completed_comment_count, max(m.updated_at) AS activity_at
    FROM page g CROSS JOIN audio_group_comments m ON m.group_id = g.id GROUP BY m.group_id
  )`;
const GROUP_COUNT_FIELDS = `
    coalesce(c.candidate_count, 0) AS candidate_count, coalesce(c.selected_count, 0) AS selected_count,
    coalesce(c.pending_review_count, 0) AS pending_review_count, coalesce(m.comment_count, 0) AS comment_count,
    coalesce(m.pending_comment_count, 0) AS pending_comment_count, coalesce(m.completed_comment_count, 0) AS completed_comment_count`;
const GROUP_COUNT_JOINS = `
  LEFT JOIN candidate_counts c ON c.group_id = g.id LEFT JOIN comment_counts m ON m.group_id = g.id`;
const GROUP_COUNTS = `${GROUP_AGGREGATES}
  SELECT g.*, p.name AS project_name, ${GROUP_COUNT_FIELDS}
  FROM page g JOIN audio_projects p ON p.id = g.project_id ${GROUP_COUNT_JOINS}`;

type GroupRow = Omit<AudioGroup, 'is_inbox' | 'inputs'> & { is_inbox: number; inputs_json: string };
const toGroup = <Row extends GroupRow>(row: Row) => {
  const { inputs_json: inputs, is_inbox, ...rest } = row;
  return { ...rest, inputs: parseGroupInputs(inputs), is_inbox: is_inbox === 1 };
};
type AudioGroupListOptions = AudioListOptions & { search?: unknown; filter?: unknown };

export function listAudioGroups(projectId: string, options: AudioGroupListOptions = {}): AudioListPage<AudioGroup> {
  const project = getAudioProjectInfo(projectId);
  return queryAudioGroups(project.id, options);
}

/** Same group search across the workspace; shared by the page and MCP. */
export function searchAudioGroups(options: AudioGroupListOptions = {}): AudioListPage<AudioGroup> {
  return queryAudioGroups(null, options);
}

function queryAudioGroups(projectId: string | null, options: AudioGroupListOptions): AudioListPage<AudioGroup> {
  const { limit, offset } = audioListBounds(options);
  const filter = options.filter === undefined || options.filter === null || options.filter === '' ? null : String(options.filter);
  if (filter !== null && !['unselected', 'has_comments', 'pending_comments', 'completed_comments'].includes(filter)) {
    throw new AudioServiceError('그룹 필터는 unselected, has_comments, pending_comments, completed_comments 중 하나야.');
  }
  const search = typeof options.search === 'string' ? options.search.trim().toLowerCase() : '';
  const clauses: string[] = [];
  const params: string[] = [];
  if (projectId !== null) { clauses.push('g.project_id = ?'); params.push(projectId); }
  if (search) { clauses.push('audio_search_match(g.name, g.label, g.description, ?) = 1'); params.push(search); }
  const filters: Record<AudioGroupFilter, string> = {
    unselected: `EXISTS (SELECT 1 FROM audio_candidates c WHERE c.group_id = g.id AND c.deleted_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM audio_candidates c WHERE c.group_id = g.id AND c.deleted_at IS NULL AND c.review = 'selected')`,
    has_comments: 'EXISTS (SELECT 1 FROM audio_group_comments m WHERE m.group_id = g.id)',
    pending_comments: "EXISTS (SELECT 1 FROM audio_group_comments m WHERE m.group_id = g.id AND m.status = 'pending')",
    completed_comments: "EXISTS (SELECT 1 FROM audio_group_comments m WHERE m.group_id = g.id AND m.status = 'completed')",
  };
  if (filter) clauses.push(`(${filters[filter as AudioGroupFilter]})`);
  const rows = db().prepare(`WITH page AS MATERIALIZED (
    SELECT g.* FROM audio_groups g ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    ORDER BY g.is_inbox DESC, g.created_at, g.id LIMIT ? OFFSET ?
  ) ${GROUP_COUNTS} ORDER BY g.is_inbox DESC, g.created_at, g.id`).all(...params, limit + 1, offset) as GroupRow[];
  return listPage(rows.map(toGroup), limit, offset);
}

export function getAudioGroup(id: string): AudioGroup {
  const row = db().prepare(`WITH page AS MATERIALIZED (SELECT * FROM audio_groups WHERE id = ?) ${GROUP_COUNTS}`)
    .get(String(id)) as GroupRow | undefined;
  if (!row) throw new AudioServiceError('효과음을 찾을 수 없어.', 404);
  return toGroup(row);
}

const WORK_FILTERS = {
  all: '1',
  pending: 's.pending_review_count > 0',
  empty: 's.candidate_count = 0',
  selected: 's.selected_count > 0',
  unselected: 's.selected_count = 0',
  pending_comments: 's.pending_comment_count > 0',
};
const WORK_SORTS = {
  recent: 's.activity_at DESC, s.task_position',
  name: 's.name COLLATE NOCASE, s.id',
  pending: 's.pending_review_count DESC, s.id',
  count: 's.candidate_count DESC, s.id',
};
type WorkOptions = AudioGroupListOptions & { folder_id?: unknown; sort?: unknown; group_ids?: unknown };
type WorkSummary = Record<keyof typeof WORK_FILTERS, number> & {
  inbox: number; pending_candidates: number; selected_candidates: number; active_orders: number; failed_orders: number;
};

function workIds(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 200) throw new AudioServiceError('작업을 1~200개 골라줘.');
  const ids = value.map(id => text(id, '작업 ID', 128));
  if (new Set(ids).size !== ids.length) throw new AudioServiceError('작업 ID가 중복됐어.');
  return ids;
}

/** Matches a group `g` (its folder joined as `f`) by its own text, takes, comments or orders. */
export const WORK_SEARCH = `(
      audio_search_match(g.name, g.label, g.description, @search)
      OR audio_search_match(g.prompt, f.name, NULL, @search)
      OR EXISTS (SELECT 1 FROM audio_candidates t WHERE t.group_id = g.id AND t.deleted_at IS NULL
        AND (audio_search_match(t.name, t.notes, NULL, @search) OR CASE WHEN json_valid(t.provenance_json) THEN
          audio_search_match(json_extract(t.provenance_json, '$.original_name'), json_extract(t.provenance_json, '$.output_filename'),
            json_extract(t.provenance_json, '$.prompt'), @search) END))
      OR EXISTS (SELECT 1 FROM audio_group_comments m WHERE m.group_id = g.id AND audio_search_match(m.text, m.completion_note, NULL, @search))
      OR EXISTS (SELECT 1 FROM audio_orders o WHERE o.group_id = g.id AND audio_search_match(o.text, NULL, NULL, @search))
    )`;

/** Count tasks separately from candidates. The inbox contributes files, never a task or a review queue entry. */
function workScope(projectId: string, options: WorkOptions, queue: boolean) {
  const { limit, offset } = audioListBounds(options);
  const filter = options.filter ?? 'all';
  const sort = options.sort ?? 'recent';
  if (typeof filter !== 'string' || !Object.prototype.hasOwnProperty.call(WORK_FILTERS, filter)) throw new AudioServiceError('잘못된 작업 필터야.');
  if (typeof sort !== 'string' || !Object.prototype.hasOwnProperty.call(WORK_SORTS, sort)) throw new AudioServiceError('잘못된 작업 정렬이야.');
  const params: Record<string, string | number | null> = { projectId: getAudioProjectInfo(projectId).id, limit, offset };
  const scope = ['s.project_id = @projectId'];
  const conditions = ['s.is_inbox = 0', WORK_FILTERS[filter as keyof typeof WORK_FILTERS]];
  if (options.folder_id !== undefined) {
    params.folder = text(options.folder_id, '그룹 ID', 128, false) || null;
    (queue ? scope : conditions).push('s.folder_id IS @folder');
  }
  if (options.group_ids !== undefined) {
    if (!queue || typeof options.group_ids !== 'string') throw new AudioServiceError('검수할 작업 ID 목록을 확인해 줘.');
    params.ids = JSON.stringify(workIds(options.group_ids.split(',')));
    scope.push('s.id IN (SELECT value FROM json_each(@ids))');
  }
  const search = text(options.search, '검색어', 200, false).toLowerCase();
  if (search) {
    params.search = search;
    conditions.push(WORK_SEARCH);
  }
  // Stable order while decisions change counts and timestamps, unless an explicit sort was requested.
  const order = queue && options.sort === undefined ? 's.created_at, s.task_position' : WORK_SORTS[sort as keyof typeof WORK_SORTS];
  const sql = `WITH page AS MATERIALIZED (
      SELECT id, is_inbox, name, folder_id, created_at, updated_at, rowid AS task_position FROM audio_groups s WHERE ${scope.join(' AND ')}
    ) ${GROUP_AGGREGATES},
    stats AS MATERIALIZED (
      SELECT g.*, ${GROUP_COUNT_FIELDS}, max(g.updated_at, coalesce(c.activity_at, ''), coalesce(m.activity_at, ''),
        coalesce((SELECT max(o.created_at) FROM audio_orders o WHERE o.group_id = g.id), '')) AS activity_at
      FROM page g ${GROUP_COUNT_JOINS}
    ), matching AS MATERIALIZED (
      SELECT s.* FROM stats s ${search ? 'JOIN audio_groups g ON g.id = s.id LEFT JOIN audio_folders f ON f.id = s.folder_id' : ''}
      WHERE ${conditions.join(' AND ')}
    )`;
  return { sql, order, params };
}

type WorkPreview = {
  activity_at: string; preview_candidate_id: string | null; preview_file_hash: string | null;
  preview_size: number | null; preview_duration: number | null; order_alert: 'active' | 'failed' | null;
};

export function listAudioWork(projectId: string, options: WorkOptions = {}): { items: Array<AudioGroup & WorkPreview>; total: number; summary: WorkSummary } {
  const { sql, order, params } = workScope(projectId, options, false);
  const result = readWithAudioQueue(() => db().prepare(`${sql}, ${PROJECT_ORDER_STATES}, totals AS (
    SELECT (SELECT count(*) FROM matching) AS total, json_object(
      'all', count(*) FILTER (WHERE is_inbox = 0),
      'pending', count(*) FILTER (WHERE is_inbox = 0 AND pending_review_count > 0),
      'empty', count(*) FILTER (WHERE is_inbox = 0 AND candidate_count = 0),
      'selected', count(*) FILTER (WHERE is_inbox = 0 AND selected_count > 0),
      'unselected', count(*) FILTER (WHERE is_inbox = 0 AND selected_count = 0),
      'pending_comments', count(*) FILTER (WHERE is_inbox = 0 AND pending_comment_count > 0),
      'inbox', coalesce(sum(candidate_count) FILTER (WHERE is_inbox = 1), 0),
      'pending_candidates', coalesce(sum(pending_review_count) FILTER (WHERE is_inbox = 0), 0),
      'selected_candidates', coalesce(sum(selected_count), 0),
      'active_orders', (SELECT count(*) FROM order_states WHERE state = 'active'),
      'failed_orders', (SELECT count(*) FROM order_states WHERE state = 'failed')
    ) AS summary FROM stats
  ), visible AS (
    SELECT * FROM matching s ORDER BY ${order} LIMIT @limit OFFSET @offset
  )
  SELECT totals.*, s.*, g.project_id, g.description, g.label, g.prompt, g.inputs_json,
    CASE WHEN o.state IN ('active', 'failed') THEN o.state END AS order_alert,
    t.id AS preview_candidate_id, t.file_hash AS preview_file_hash, f.size AS preview_size, f.duration AS preview_duration
  FROM totals LEFT JOIN visible s ON 1 LEFT JOIN audio_groups g ON g.id = s.id
  LEFT JOIN order_states o ON o.id = (SELECT id FROM audio_orders WHERE group_id = s.id ORDER BY created_at DESC, id LIMIT 1)
  LEFT JOIN audio_candidates t ON t.id = (
    SELECT id FROM audio_candidates WHERE group_id = s.id AND deleted_at IS NULL
      AND review = CASE WHEN s.selected_count > 0 THEN 'selected' WHEN s.pending_review_count > 0 THEN 'pending' ELSE 'rejected' END
    ORDER BY created_at DESC, id DESC LIMIT 1
  )
  LEFT JOIN audio_files f ON f.hash = t.file_hash ORDER BY ${order}`).all(params)) as Array<GroupRow & WorkPreview & { summary: string; total: number; task_position: number }>;
  const { total, summary } = result[0];
  const items = result.filter(row => row.id !== null).map(({ summary: _summary, total: _total, task_position: _position, ...row }) => toGroup(row));
  return { items, total, summary: JSON.parse(summary) as WorkSummary };
}

export function getAudioInboxGroup(projectId: string): AudioGroup {
  return getAudioGroup(audioInboxGroupId(projectId));
}

function audioInboxGroupId(projectId: string): string {
  const row = db().prepare('SELECT id FROM audio_groups WHERE project_id = ? AND is_inbox = 1').get(String(projectId)) as { id: string } | undefined;
  if (!row) {
    getAudioProjectInfo(projectId);
    // A project always has an inbox; recreate it if an older row lost it.
    const at = now();
    const id = newId();
    db().prepare(`INSERT INTO audio_groups (id, project_id, name, label, description, is_inbox, created_at, updated_at) VALUES (?, ?, ?, NULL, '', 1, ?, ?)`)
      .run(id, String(projectId), AUDIO_INBOX_GROUP_NAME, at, at);
    return id;
  }
  return row.id;
}

/** A folder of the same project, or null; an empty value takes the effect out of its folder. */
function folderOf(projectId: string, value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const folder = getAudioFolder(String(value));
  if (folder.project_id !== projectId) throw new AudioServiceError('다른 프로젝트의 그룹으로는 옮길 수 없어.');
  return folder.id;
}

type AudioGroupInput = { name?: unknown; label?: unknown; description?: unknown; prompt?: unknown; folder_id?: unknown; inputs?: unknown };

function insertGroups(projectId: string, items: AudioGroupInput[], autoLabel: boolean): string[] {
  const project = getAudioProjectInfo(projectId);
  const folderIds = items.map(item => autoLabel ? text(item.folder_id, '그룹 ID', 128, false) || null : folderOf(project.id, item.folder_id));
  const folders = [...new Set(folderIds.filter(Boolean))];
  if (autoLabel && folders.length) {
    const count = db().prepare('SELECT count(*) FROM audio_folders WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))')
      .pluck().get(project.id, JSON.stringify(folders));
    if (count !== folders.length) throw new AudioServiceError('이 프로젝트에 없는 그룹이야.', 404);
  }
  // Walk only occupied names through the project's unique label index, including earlier inserts in this batch.
  const available = autoLabel ? db().prepare(`WITH RECURSIVE labels(n, value) AS (
    SELECT 1, @stem || '_[00]'
    UNION ALL
    SELECT n + 1, @stem || '_' || (n + 1) || '_[00]' FROM labels l
    JOIN audio_groups g ON g.project_id = @project AND g.label = l.value COLLATE NOCASE
  ) SELECT value FROM labels ORDER BY n DESC LIMIT 1`).pluck() : null;
  const insert = db().prepare(`INSERT INTO audio_groups (id, project_id, name, label, description, prompt, folder_id, inputs_json, is_inbox, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`);
  const at = now();
  try {
    return items.map((input, i) => {
      const name = text(input.name, '효과음 이름', 120);
      const label = validateAudioLabel(input.label === undefined && available
        ? available.get({ stem: audioLabelStem(name), project: project.id }) as string
        : text(input.label, '파일명 규칙', 120));
      const description = text(input.description, '설명', 4000, false);
      const prompt = text(input.prompt, '대표 프롬프트', 8000, false);
      const inputs = mergeGroupInputs({}, input.inputs);
      const id = newId();
      insert.run(id, project.id, name, label, description, prompt, folderIds[i], JSON.stringify(inputs), at, at);
      return id;
    });
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudioServiceError('이 프로젝트에 같은 파일명의 효과음이 이미 있어.', 409);
    throw error;
  }
}

export function createAudioGroup(projectId: string, input: AudioGroupInput): AudioGroup {
  return getAudioGroup(insertGroups(projectId, [input], false)[0]);
}

export function createAudioWork(projectId: string, items: unknown): AudioGroup[] {
  if (!Array.isArray(items) || items.length < 1 || items.length > 40 || items.some(item => !item || typeof item !== 'object' || Array.isArray(item))) {
    throw new AudioServiceError('새 작업을 1~40개 입력해 줘.');
  }
  return db().transaction(() => {
    const ids = insertGroups(projectId, items, true);
    const rows = db().prepare(`WITH page AS MATERIALIZED (
      SELECT * FROM audio_groups WHERE id IN (SELECT value FROM json_each(?))
    ) ${GROUP_COUNTS}`).all(JSON.stringify(ids)) as GroupRow[];
    const created = new Map(rows.map(row => [row.id, toGroup(row)]));
    return ids.map(id => created.get(id)!);
  }).immediate();
}

export function moveAudioWork(projectId: string, groupIds: unknown, target: unknown): { moved: number } {
  const ids = workIds(groupIds);
  const folder = target === null ? null : text(target, '그룹 ID', 128);
  return db().transaction(() => {
    const project = getAudioProjectInfo(projectId);
    const folderId = folderOf(project.id, folder);
    const where = 'project_id = ? AND is_inbox = 0 AND id IN (SELECT value FROM json_each(?))';
    const args = [project.id, JSON.stringify(ids)];
    if (db().prepare(`SELECT count(*) FROM audio_groups WHERE ${where}`).pluck().get(...args) !== ids.length) {
      throw new AudioServiceError('이 프로젝트에서 이동할 수 없는 작업이 있어.', 404);
    }
    const info = db().prepare(`UPDATE audio_groups SET folder_id = ?, updated_at = ? WHERE ${where} AND folder_id IS NOT ?`)
      .run(folderId, now(), ...args, folderId);
    return { moved: info.changes };
  }).immediate();
}

export function updateAudioGroup(id: string, input: AudioGroupInput): AudioGroup {
  const current = getAudioGroupInfo(id);
  if (current.is_inbox && input.label !== undefined && input.label !== null) {
    throw new AudioServiceError('받은 파일에는 파일명을 붙일 수 없어.');
  }
  if (current.is_inbox && input.folder_id !== undefined && input.folder_id !== null && input.folder_id !== '') {
    throw new AudioServiceError('받은 파일은 그룹에 넣을 수 없어.');
  }
  const name = input.name === undefined ? current.name : text(input.name, '효과음 이름', 120);
  const label = current.is_inbox ? null : input.label === undefined ? current.label : validateAudioLabel(text(input.label, '파일명 규칙', 120));
  const description = input.description === undefined ? current.description : text(input.description, '설명', 4000, false);
  const prompt = input.prompt === undefined ? current.prompt : text(input.prompt, '대표 프롬프트', 8000, false);
  const folderId = input.folder_id === undefined ? current.folder_id : folderOf(current.project_id, input.folder_id);
  const inputs = mergeGroupInputs(current.inputs, input.inputs);
  try {
    db().prepare('UPDATE audio_groups SET name = ?, label = ?, description = ?, prompt = ?, folder_id = ?, inputs_json = ?, updated_at = ? WHERE id = ?')
      .run(name, label, description, prompt, folderId, JSON.stringify(inputs), now(), current.id);
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudioServiceError('이 프로젝트에 같은 파일명의 효과음이 이미 있어.', 409);
    throw error;
  }
  return getAudioGroup(current.id);
}

/* ---------------------------------------------------------------- folders */

const FOLDER_SELECT = `
  SELECT f.*, (SELECT count(*) FROM audio_groups g WHERE g.folder_id = f.id) AS group_count
  FROM audio_folders f`;

export function listAudioFolders(projectId: string): AudioFolder[] {
  const project = getAudioProjectInfo(projectId);
  return db().prepare(`${FOLDER_SELECT} WHERE f.project_id = ? ORDER BY f.name COLLATE NOCASE, f.id`).all(project.id) as AudioFolder[];
}

export function getAudioFolder(id: string): AudioFolder {
  const row = db().prepare(`${FOLDER_SELECT} WHERE f.id = ?`).get(String(id)) as AudioFolder | undefined;
  if (!row) throw new AudioServiceError('그룹을 찾을 수 없어.', 404);
  return row;
}

export function createAudioFolder(projectId: string, input: { name?: unknown }): AudioFolder {
  const project = getAudioProjectInfo(projectId);
  const name = text(input.name, '그룹 이름', 120);
  const id = newId();
  const at = now();
  try {
    db().prepare('INSERT INTO audio_folders (id, project_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(id, project.id, name, at, at);
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudioServiceError('이 프로젝트에 같은 이름의 그룹이 이미 있어.', 409);
    throw error;
  }
  return getAudioFolder(id);
}

export function updateAudioFolder(id: string, input: { name?: unknown }): AudioFolder {
  const current = getAudioFolder(id);
  const name = input.name === undefined ? current.name : text(input.name, '그룹 이름', 120);
  try {
    db().prepare('UPDATE audio_folders SET name = ?, updated_at = ? WHERE id = ?').run(name, now(), current.id);
  } catch (error) {
    if (isUniqueViolation(error)) throw new AudioServiceError('이 프로젝트에 같은 이름의 그룹이 이미 있어.', 409);
    throw error;
  }
  return getAudioFolder(current.id);
}

/** Delete a folder; its effects stay, directly under the project. */
export function deleteAudioFolder(id: string): { deleted: true; released_groups: number } {
  const folder = getAudioFolder(id);
  let released = 0;
  db().transaction(() => {
    released = db().prepare('UPDATE audio_groups SET folder_id = NULL, updated_at = ? WHERE folder_id = ?').run(now(), folder.id).changes;
    db().prepare('DELETE FROM audio_folders WHERE id = ?').run(folder.id);
  }).immediate();
  return { deleted: true, released_groups: released };
}

/** Queued or running generation of these groups' orders stops before the order rows cascade away. */
async function cancelOrdersOf(groupIds: string[]): Promise<void> {
  const { cancelAudioOrdersInGroups } = await import('./audioOrders');
  await cancelAudioOrdersInGroups(groupIds);
}

/** Delete a group with its candidates and comments (never the inbox); unused blobs go to the RecycleBin. */
export async function deleteAudioGroup(id: string): Promise<{ deleted: true; released: number }> {
  const group = getAudioGroupInfo(id);
  if (group.is_inbox) throw new AudioServiceError('받은 파일은 지울 수 없어.');
  const hashes = (db().prepare('SELECT DISTINCT file_hash FROM audio_candidates WHERE group_id = ?').all(group.id) as Array<{ file_hash: string }>)
    .map((row) => row.file_hash);
  const snapshot = snapshotCandidatesForRelease(hashes);
  await cancelOrdersOf([group.id]);
  db().prepare('DELETE FROM audio_groups WHERE id = ?').run(group.id);
  const released = await releaseUnreferencedAudioBlobs(hashes, snapshot);
  return { deleted: true, released: released.released };
}

/* ---------------------------------------------------------------- candidates */

type CandidateRow = {
  id: string; group_id: string; project_id: string; file_hash: string; parent_id: string | null; origin: AudioCandidateOrigin;
  name: string; review: AudioReview; notes: string; edit_json: string | null; provenance_json: string | null;
  order_id: string | null; job_id: string | null; created_by_account_id: number | null; created_at: string;
  updated_at: string; deleted_at: string | null; adopted_at: string | null; confirmed_at: string | null;
  confirmed_by_account_id: number | null; reviewed_by: AudioActorKind | null; review_reason: string;
  f_ext: string; f_size: number; f_duration: number | null; f_sample_rate: number | null; f_channels: number | null; f_codec: string | null;
};

const CANDIDATE_FIELDS = `c.*, g.project_id AS project_id,
    f.ext AS f_ext, f.size AS f_size, f.duration AS f_duration, f.sample_rate AS f_sample_rate, f.channels AS f_channels, f.codec AS f_codec`;
const CANDIDATE_SELECT = `
  SELECT ${CANDIDATE_FIELDS}
  FROM audio_candidates c
  JOIN audio_groups g ON g.id = c.group_id
  JOIN audio_files f ON f.hash = c.file_hash`;

function toCandidate(row: CandidateRow): AudioCandidate {
  return {
    id: row.id, group_id: row.group_id, project_id: row.project_id, file_hash: row.file_hash, parent_id: row.parent_id,
    origin: row.origin, name: row.name, review: row.review, notes: row.notes,
    edit: parseJsonOr<unknown>(row.edit_json, null), provenance: parseJsonOr<unknown>(row.provenance_json, null),
    order_id: row.order_id, job_id: row.job_id, created_by_account_id: row.created_by_account_id,
    created_at: row.created_at, updated_at: row.updated_at, deleted_at: row.deleted_at,
    adopted_at: row.adopted_at, confirmed_at: row.confirmed_at, confirmed_by_account_id: row.confirmed_by_account_id,
    reviewed_by: row.reviewed_by, review_reason: row.review_reason, revision: audioCandidateRevision(row),
    file: {
      ext: row.f_ext, mime_type: AUDIO_MIME_BY_EXTENSION[row.f_ext] ?? 'application/octet-stream', size: row.f_size,
      duration: row.f_duration, sample_rate: row.f_sample_rate, channels: row.f_channels, codec: row.f_codec,
    },
  };
}

export function listAudioCandidates(groupId: string, options: { review?: unknown; deleted?: unknown; limit?: unknown; offset?: unknown } = {}): { items: AudioCandidate[]; total: number; limit: number; offset: number } {
  const group = getAudioGroupInfo(groupId);
  const review = options.review === undefined || options.review === null || options.review === '' ? null : String(options.review);
  if (review !== null && !(AUDIO_REVIEW_STATES as readonly string[]).includes(review)) {
    throw new AudioServiceError('검수 상태는 pending, selected, rejected 중 하나야.');
  }
  const deleted = options.deleted === undefined || options.deleted === null || options.deleted === '' ? 'exclude' : String(options.deleted);
  if (!['exclude', 'only', 'include'].includes(deleted)) throw new AudioServiceError('deleted는 exclude, only, include 중 하나야.');
  const limit = intInRange(options.limit, 50, 1, 200);
  const offset = intInRange(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const where = ['c.group_id = ?'];
  const params: unknown[] = [group.id];
  if (review) { where.push('c.review = ?'); params.push(review); }
  if (deleted === 'exclude') where.push('c.deleted_at IS NULL');
  if (deleted === 'only') where.push('c.deleted_at IS NOT NULL');
  const clause = where.join(' AND ');
  const total = (db().prepare(`SELECT count(*) AS n FROM audio_candidates c WHERE ${clause}`).get(...params) as { n: number }).n;
  const items = (db().prepare(`${CANDIDATE_SELECT} WHERE ${clause} ORDER BY c.created_at DESC, c.id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as CandidateRow[]).map(toCandidate);
  return { items, total, limit, offset };
}

export function getAudioCandidate(id: string): AudioCandidate {
  const row = db().prepare(`${CANDIDATE_SELECT} WHERE c.id = ?`).get(String(id)) as CandidateRow | undefined;
  if (!row) throw new AudioServiceError('후보를 찾을 수 없어.', 404);
  return toCandidate(row);
}

export function listAudioReviewQueue(projectId: string, options: WorkOptions = {}) {
  const { sql, order, params } = workScope(projectId, options, true);
  const byCandidate = `${order}, c.created_at DESC, c.id DESC`;
  const rows = db().prepare(`${sql}, visible AS (
    SELECT s.*, c.id AS candidate_id FROM matching s
    JOIN audio_candidates c ON c.group_id = s.id AND c.deleted_at IS NULL AND c.review = 'pending'
    ORDER BY ${byCandidate} LIMIT @limit OFFSET @offset
  )
  SELECT totals.total, ${CANDIDATE_FIELDS}, g.name AS group_name, g.folder_id, g.label
  FROM (SELECT coalesce(sum(pending_review_count), 0) AS total FROM matching) totals
  LEFT JOIN visible s ON 1 LEFT JOIN audio_candidates c ON c.id = s.candidate_id
  LEFT JOIN audio_groups g ON g.id = c.group_id LEFT JOIN audio_files f ON f.hash = c.file_hash
  ORDER BY ${byCandidate}`).all(params) as Array<CandidateRow & { total: number; group_name: string; folder_id: string | null; label: string | null }>;
  const items = rows.filter(row => row.id !== null).map(row => ({
    ...toCandidate(row), group_name: row.group_name, folder_id: row.folder_id, label: row.label,
  }));
  return { items, total: rows[0].total };
}

function candidateIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new AudioServiceError('후보를 하나 이상 골라줘.');
  if (value.length > 500) throw new AudioServiceError('한 번에 500개까지 처리할 수 있어.');
  const ids = [...new Set(value.map((item) => String(item)))];
  return ids;
}

function requireCandidates(ids: string[]): Array<{ id: string; group_id: string; project_id: string; deleted_at: string | null }> {
  const rows = db().prepare(`
    SELECT c.id, c.group_id, g.project_id, c.deleted_at FROM audio_candidates c JOIN audio_groups g ON g.id = c.group_id
    WHERE c.id IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(ids)) as Array<{ id: string; group_id: string; project_id: string; deleted_at: string | null }>;
  if (rows.length !== ids.length) throw new AudioServiceError('없는 후보가 섞여 있어.', 404);
  return rows;
}

/** Move candidates to another group of the same project; comments about them follow. */
export function moveAudioCandidates(ids: unknown, targetGroupId: string): { moved: number; group_id: string } {
  const list = candidateIds(ids);
  const target = getAudioGroupInfo(targetGroupId);
  const rows = requireCandidates(list);
  if (rows.some((row) => row.project_id !== target.project_id)) {
    throw new AudioServiceError('다른 프로젝트의 효과음으로는 옮길 수 없어.');
  }
  const at = now();
  const moved = db().transaction(() => {
    db().prepare('UPDATE audio_group_comments SET group_id = ? WHERE candidate_id IN (SELECT value FROM json_each(?))').run(target.id, JSON.stringify(list));
    return rows.reduce((sum, row) => sum + db().prepare(
      'UPDATE audio_candidates SET group_id = ?, updated_at = ? WHERE id = ? AND group_id != ?',
    ).run(target.id, at, row.id, target.id).changes, 0);
  }).immediate();
  return { moved, group_id: target.id };
}

/** Soft delete; the file stays until the retention purge or an orphan cleanup releases it. */
export function deleteAudioCandidates(ids: unknown): { deleted: number } {
  const list = candidateIds(ids);
  requireCandidates(list);
  const at = now();
  const info = db().prepare(`UPDATE audio_candidates SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`)
    .run(at, at, JSON.stringify(list));
  return { deleted: info.changes };
}

/** Bring soft-deleted candidates back; with `groupId` every id must belong to that group. */
export function restoreAudioCandidates(ids: unknown, groupId?: string): { restored: number } {
  const list = candidateIds(ids);
  const rows = requireCandidates(list);
  if (groupId !== undefined) {
    const group = getAudioGroupInfo(groupId);
    if (rows.some((row) => row.group_id !== group.id)) throw new AudioServiceError('이 효과음에 속하지 않는 후보가 있어.', 404);
  }
  const info = db().prepare(`UPDATE audio_candidates SET deleted_at = NULL, updated_at = ? WHERE deleted_at IS NOT NULL AND id IN (SELECT value FROM json_each(?))`)
    .run(now(), JSON.stringify(list));
  return { restored: info.changes };
}

/** A revision covers the candidate's identity, location, review, confirmation, memo and deletion state. */
export function audioCandidateRevision(candidate: Pick<AudioCandidate, 'id' | 'group_id' | 'name' | 'review' | 'notes' | 'deleted_at' | 'updated_at' | 'adopted_at' | 'confirmed_at' | 'review_reason'>): string {
  return nativeEditRevision({
    id: candidate.id, group_id: candidate.group_id, name: candidate.name, review: candidate.review, notes: candidate.notes, deleted_at: candidate.deleted_at,
    updated_at: candidate.updated_at, adopted_at: candidate.adopted_at, confirmed_at: candidate.confirmed_at, review_reason: candidate.review_reason,
  });
}

export function requireCandidateRevision(candidate: AudioCandidate, expected: unknown) {
  if (expected !== undefined && expected !== candidate.revision) throw new AudioServiceError('후보가 변경됐어. 다시 읽고 요청해줘.', 409);
}

/** Soft-delete one explicitly selected candidate, rejecting a changed review or location. */
export function deleteAudioCandidate(id: string, expectedRevision: string): { deleted: number } {
  return db().transaction(() => {
    requireCandidateRevision(getAudioCandidate(id), expectedRevision);
    return deleteAudioCandidates([id]);
  }).immediate();
}

export type AudioReviewState = Pick<AudioCandidate, 'review' | 'adopted_at' | 'confirmed_at' | 'confirmed_by_account_id' | 'reviewed_by' | 'review_reason'>;

const reviewStateOf = ({ review, adopted_at, confirmed_at, confirmed_by_account_id, reviewed_by, review_reason }: AudioReviewState): AudioReviewState =>
  ({ review, adopted_at, confirmed_at, confirmed_by_account_id, reviewed_by, review_reason });

/** The state after `actor` sets `review`. Only a person's adoption confirms; setting the same state again keeps who decided and when. */
export function nextAudioReview(candidate: AudioCandidate, review: AudioReview, reason: string | undefined, actor: AudioActor): AudioReviewState {
  const at = now();
  const state: AudioReviewState = review === candidate.review
    ? { ...reviewStateOf(candidate), review_reason: reason ?? candidate.review_reason }
    : { review, adopted_at: review === 'selected' ? at : null, confirmed_at: null, confirmed_by_account_id: null, reviewed_by: actor.kind, review_reason: reason ?? '' };
  return review === 'selected' && actor.kind === 'user' && !state.confirmed_at
    ? { ...state, confirmed_at: at, confirmed_by_account_id: actor.accountId }
    : state;
}

/** Write a review state. `previous` is what one undo goes back to; undefined leaves the remembered one alone. */
export function saveAudioReviewState(candidate: AudioCandidate, state: AudioReviewState, previous: AudioReviewState | null | undefined, notes = candidate.notes): AudioCandidate {
  db().prepare(`UPDATE audio_candidates SET review = @review, adopted_at = @adopted_at, confirmed_at = @confirmed_at,
    confirmed_by_account_id = @confirmed_by_account_id, reviewed_by = @reviewed_by, review_reason = @review_reason, notes = @notes,
    review_prev_json = CASE WHEN @keep THEN review_prev_json ELSE @previous END, updated_at = @at WHERE id = @id`)
    .run({ ...state, notes, keep: previous === undefined ? 1 : 0, previous: previous ? JSON.stringify(reviewStateOf(previous)) : null, at: now(), id: candidate.id });
  return getAudioCandidate(candidate.id);
}

export function setAudioCandidateReview(id: string, input: { review?: unknown; notes?: unknown; reason?: unknown; expected_revision?: unknown; expected_review?: unknown }, actor: AudioActor): AudioCandidate {
  return db().transaction(() => {
    const candidate = getAudioCandidate(id);
    requireCandidateRevision(candidate, input.expected_revision);
    if (candidate.deleted_at) throw new AudioServiceError('지운 후보는 검수할 수 없어.', 409);
    const review = input.review === undefined ? candidate.review : input.review;
    const expected = input.expected_review;
    if ([review, expected].some(value => value !== undefined && !(AUDIO_REVIEW_STATES as readonly unknown[]).includes(value))) {
      throw new AudioServiceError('검수 상태는 pending, selected, rejected 중 하나야.');
    }
    if (expected !== undefined && expected !== candidate.review) throw new AudioServiceError('검수 상태가 변경됐어. 다시 확인해 줘.', 409);
    const notes = input.notes === undefined ? candidate.notes : text(input.notes, '메모', 4000, false);
    const reason = input.reason === undefined ? undefined : text(input.reason, '이유', 500, false);
    const state = input.review === undefined
      ? { ...reviewStateOf(candidate), review_reason: reason ?? candidate.review_reason }
      : nextAudioReview(candidate, review as AudioReview, reason, actor);
    const changed = state.review !== candidate.review || state.confirmed_at !== candidate.confirmed_at;
    return saveAudioReviewState(candidate, state, changed ? candidate : undefined, notes);
  }).immediate();
}

/* ---------------------------------------------------------------- imports */

function resolveImportGroup(target: AudioImportTarget): AudioGroupInfo {
  if ('groupId' in target && target.groupId) return getAudioGroupInfo(target.groupId);
  if ('projectId' in target && target.projectId) return getAudioGroupInfo(audioInboxGroupId(target.projectId));
  throw new AudioServiceError('넣을 효과음이나 프로젝트를 골라줘.');
}

function candidateNameFrom(fileName: string): string {
  const stem = path.basename(String(fileName || ''), path.extname(String(fileName || ''))).trim();
  return [...(stem || '오디오')].slice(0, 200).join('');
}

interface CandidateInsert {
  groupId: string;
  file: AudioFileRecord;
  origin: AudioCandidateOrigin;
  name: string;
  accountId: number | null;
  sourceKey?: string | null;
  parentId?: string | null;
  provenance?: unknown;
  orderId?: string | null;
  jobId?: number | null;
}

function insertCandidate(input: CandidateInsert): AudioCandidate {
  if (input.sourceKey) {
    const existing = db().prepare('SELECT id FROM audio_candidates WHERE source_key = ?').get(input.sourceKey) as { id: string } | undefined;
    if (existing) return getAudioCandidate(existing.id);
  }
  const id = newId();
  const at = now();
  db().prepare(`
    INSERT INTO audio_candidates (id, group_id, file_hash, parent_id, origin, name, review, notes, provenance_json, source_key,
      order_id, job_id, created_by_account_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', '', ?, ?, ?, ?, ?, ?, ?)
  `).run(id, input.groupId, input.file.hash, input.parentId ?? null, input.origin, input.name,
    input.provenance === undefined ? null : JSON.stringify(input.provenance), input.sourceKey ?? null,
    input.orderId ?? null, input.jobId == null ? null : String(input.jobId), input.accountId, at, at);
  return getAudioCandidate(id);
}

/** A generation result of an audio order (already ingested). `sourceKey` makes a re-collected output a no-op. */
export function registerGeneratedAudioCandidate(input: Omit<CandidateInsert, 'origin' | 'parentId'>): AudioCandidate {
  return insertCandidate({ ...input, origin: 'generated' });
}

/** Register an uploaded (multer-staged) file as a new candidate. The staged file is consumed. */
export async function importAudioUpload(target: AudioImportTarget, stagedPath: string, originalName: string, accountId: number | null): Promise<AudioCandidate> {
  const group = resolveImportGroup(target);
  return ingestAudioFile(stagedPath, originalName, ({ file }) => insertCandidate({
    groupId: group.id, file, origin: 'uploaded', name: candidateNameFrom(originalName), accountId,
    provenance: { source: 'upload', original_name: originalName },
  }));
}

/**
 * Link one shared file-store file into a group (hard link, never moved or copied on the same volume). `owner` is a resolved
 * file-store owner key. The same sound already active in the group is returned instead of a duplicate candidate.
 */
export async function importAudioFromFileStore(target: AudioImportTarget, owner: string, fileId: string, accountId: number | null): Promise<AudioCandidate> {
  const group = resolveImportGroup(target);
  const { entry, filePath } = FileStoreService.resolveFile(owner, fileId);
  return ingestAudioLink(filePath, entry.name, ({ file }) => {
    const existing = db().prepare(`SELECT id FROM audio_candidates WHERE group_id = ? AND file_hash = ? AND deleted_at IS NULL
      ORDER BY created_at ASC, id ASC LIMIT 1`).get(group.id, file.hash) as { id: string } | undefined;
    if (existing) return getAudioCandidate(existing.id);
    return insertCandidate({
      groupId: group.id, file, origin: 'imported', name: candidateNameFrom(entry.name), accountId,
      provenance: { source: 'file-store', mode: 'link', file_id: fileId, original_name: entry.name },
    });
  });
}

/** Decode a `data:audio/...;base64,` URL (already checked by the MCP request validator) and import it. */
export async function importAudioDataUrl(target: AudioImportTarget, dataUrl: string, fileName: string | undefined, accountId: number | null): Promise<AudioCandidate> {
  const match = /^data:(audio\/[a-z0-9.+-]+);base64,([\s\S]*)$/i.exec(String(dataUrl ?? ''));
  if (!match) throw new AudioServiceError('data_url은 data:audio/...;base64, 형식이어야 해.');
  const mime = match[1].toLowerCase();
  const fallbackExt = Object.entries(AUDIO_MIME_BY_EXTENSION).find(([, value]) => value === mime)?.[0]
    ?? (mime === 'audio/x-wav' || mime === 'audio/wave' ? 'wav' : mime === 'audio/mp3' ? 'mp3' : mime === 'audio/x-flac' ? 'flac' : null);
  const name = fileName && normalizeAudioExtension(fileName) ? fileName : `audio.${fallbackExt ?? 'bin'}`;
  const group = resolveImportGroup(target);
  return ingestAudioBuffer(Buffer.from(match[2].replace(/\s/g, ''), 'base64'), name, ({ file }) => insertCandidate({
    groupId: group.id, file, origin: 'imported', name: candidateNameFrom(name), accountId,
    provenance: { source: 'data-url', original_name: fileName ?? null },
  }));
}

/** Path data for streaming a candidate's file. */
export function audioCandidateFile(id: string): { candidate: AudioCandidate; file: AudioFileRecord } {
  const candidate = getAudioCandidate(id);
  const file = getAudioFile(candidate.file_hash);
  if (!file) throw new AudioServiceError('파일 기록이 없어.', 404);
  return { candidate, file };
}

/* ---------------------------------------------------------------- edits */

export function audioEditsMatch(stored: unknown, edit: unknown): boolean {
  if (!stored || !edit || typeof stored !== 'object' || typeof edit !== 'object') return false;
  const left = stored as Record<string, unknown>;
  const right = edit as Record<string, unknown>;
  const keys = Object.keys(right);
  return Object.keys(left).length === keys.length && keys.every((key) => left[key] === right[key]);
}

export function findEditedAudioCandidate(sourceKey: string): AudioCandidate | null {
  const row = db().prepare('SELECT id FROM audio_candidates WHERE source_key = ?').get(sourceKey) as { id: string } | undefined;
  return row ? getAudioCandidate(row.id) : null;
}

/**
 * A rendered edit of `sourceId` (already ingested): same group, `parent_id` = source, the source's order/job and
 * provenance plus `edited_from`, review pending. Fails when the source was deleted while rendering.
 */
export function registerEditedAudioCandidate(input: {
  sourceId: string;
  file: AudioFileRecord;
  edit: unknown;
  accountId: number | null;
  sourceKey: string | null;
}): AudioCandidate {
  const id = newId();
  const at = now();
  try {
    db().transaction(() => {
      const source = db().prepare('SELECT * FROM audio_candidates WHERE id = ?').get(input.sourceId) as CandidateRow | undefined;
      if (!source || source.deleted_at) throw new AudioServiceError('편집하는 동안 원본 후보가 삭제됐어.', 409);
      const inherited = parseJsonOr<unknown>(source.provenance_json, null);
      const provenance = {
        ...(inherited && typeof inherited === 'object' && !Array.isArray(inherited) ? inherited as Record<string, unknown> : {}),
        edited_from: source.id,
      };
      db().prepare(`
        INSERT INTO audio_candidates (id, group_id, file_hash, parent_id, origin, name, review, notes, edit_json, provenance_json,
          source_key, order_id, job_id, created_by_account_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, 'edited', ?, 'pending', '', ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(id, source.group_id, input.file.hash, source.id, `${source.name} · 편집`, JSON.stringify(input.edit), JSON.stringify(provenance),
        input.sourceKey, source.order_id, source.job_id, input.accountId, at, at);
    }).immediate();
  } catch (error) {
    if (input.sourceKey && isUniqueViolation(error)) {
      const existing = findEditedAudioCandidate(input.sourceKey);
      if (existing) {
        if (!audioEditsMatch(existing.edit, input.edit)) throw new AudioServiceError('같은 request_key로 다른 편집을 저장할 수 없어.', 409);
        return existing;
      }
    }
    throw error;
  }
  return getAudioCandidate(id);
}

/* ---------------------------------------------------------------- deletion plan */

/** Freeze the ids a "delete unselected / delete all" confirmation is about; later arrivals are not part of it. */
export function audioDeletionPlan(groupId: string, scope: unknown, candidateId?: unknown): { candidate_ids: string[]; count: number; selected_count: number } {
  const group = getAudioGroupInfo(groupId);
  const value = String(scope ?? '');
  if (value !== 'all' && value !== 'unselected') throw new AudioServiceError('삭제 범위는 all 또는 unselected야.', 422);
  const only = candidateId === undefined || candidateId === null || candidateId === '' ? null : String(candidateId);
  const rows = db().prepare(`
    SELECT id, review FROM audio_candidates
    WHERE group_id = ? AND deleted_at IS NULL AND (? = 'all' OR review != 'selected') AND (? IS NULL OR id = ?)
    ORDER BY created_at, id
  `).all(group.id, value, only, only) as Array<{ id: string; review: string }>;
  return { candidate_ids: rows.map((row) => row.id), count: rows.length, selected_count: rows.filter((row) => row.review === 'selected').length };
}

/**
 * Soft-delete a frozen list of a group's candidates. Without `includeSelected` a candidate that became selected in the
 * meantime stops the whole delete (409), so a confirmation never removes a take someone just adopted.
 */
export function deleteAudioGroupCandidates(groupId: string, ids: unknown, includeSelected: boolean): { deleted: number; deleted_ids: string[] } {
  const group = getAudioGroupInfo(groupId);
  const list = candidateIds(ids);
  return db().transaction(() => {
    const rows = db().prepare(`SELECT id, group_id, review, deleted_at FROM audio_candidates WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(list)) as Array<{ id: string; group_id: string; review: string; deleted_at: string | null }>;
    if (rows.length !== list.length || rows.some((row) => row.group_id !== group.id)) {
      throw new AudioServiceError('이 효과음에 속하지 않는 후보가 있어.', 404);
    }
    if (!includeSelected && rows.some((row) => row.review === 'selected' && !row.deleted_at)) {
      throw new AudioServiceError('채택 상태가 바뀌었어. 삭제 대상을 다시 확인해줘.', 409);
    }
    const at = now();
    const info = db().prepare(`UPDATE audio_candidates SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`)
      .run(at, at, JSON.stringify(list));
    // Already-deleted ids are skipped, so an undo restores only what this call deleted.
    const live = new Set(rows.filter((row) => !row.deleted_at).map((row) => row.id));
    return { deleted: info.changes, deleted_ids: list.filter((id) => live.has(id)) };
  }).immediate();
}

export interface AudioProjectCleanupOptions {
  /** Skip non-inbox effects that have zero live selected takes (default true). */
  excludeUnadoptedGroups?: boolean;
  /** Skip the project's 받은 파일 inbox group (default true). */
  excludeInbox?: boolean;
}

export interface AudioProjectCleanupPlan {
  project_id: string;
  exclude_unadopted_groups: boolean;
  exclude_inbox: boolean;
  /** Opaque revision over the options and sorted candidate IDs; required when executing the delete. */
  plan_revision: string;
  count: number;
  group_count: number;
  skipped_unadopted_group_count: number;
  skipped_inbox_count: number;
}

const PROJECT_CLEANUP_UNDO_LIMIT = 5_000;

function computeProjectCleanupPlan(projectId: string, options: AudioProjectCleanupOptions = {}): { plan: AudioProjectCleanupPlan; ids: string[]; groupIds: string[] } {
  const project = getAudioProjectInfo(projectId);
  const excludeUnadoptedGroups = options.excludeUnadoptedGroups !== false;
  const excludeInbox = options.excludeInbox !== false;
  const rows = db().prepare(`
    SELECT c.id, c.group_id FROM audio_candidates c
    JOIN audio_groups g ON g.id = c.group_id
    WHERE g.project_id = ?
      AND c.deleted_at IS NULL
      AND c.review != 'selected'
      AND (
        (g.is_inbox = 1 AND ? = 0)
        OR (
          g.is_inbox = 0
          AND (? = 0 OR EXISTS (
            SELECT 1 FROM audio_candidates s
            WHERE s.group_id = g.id AND s.deleted_at IS NULL AND s.review = 'selected'
          ))
        )
      )
    ORDER BY c.id
  `).all(project.id, excludeInbox ? 1 : 0, excludeUnadoptedGroups ? 1 : 0) as Array<{ id: string; group_id: string }>;
  const skippedUnadoptedGroupCount = excludeUnadoptedGroups
    ? (db().prepare(`
      SELECT count(*) AS n FROM audio_groups g
      WHERE g.project_id = ?
        AND g.is_inbox = 0
        AND EXISTS (SELECT 1 FROM audio_candidates c WHERE c.group_id = g.id AND c.deleted_at IS NULL AND c.review != 'selected')
        AND NOT EXISTS (SELECT 1 FROM audio_candidates s WHERE s.group_id = g.id AND s.deleted_at IS NULL AND s.review = 'selected')
    `).get(project.id) as { n: number }).n
    : 0;
  const skippedInboxCount = excludeInbox
    ? (db().prepare(`
      SELECT count(*) AS n FROM audio_candidates c
      JOIN audio_groups g ON g.id = c.group_id
      WHERE g.project_id = ? AND g.is_inbox = 1 AND c.deleted_at IS NULL AND c.review != 'selected'
    `).get(project.id) as { n: number }).n
    : 0;
  const ids = rows.map((row) => row.id);
  const groupIds = [...new Set(rows.map((row) => row.group_id))];
  const plan: AudioProjectCleanupPlan = {
    project_id: project.id,
    exclude_unadopted_groups: excludeUnadoptedGroups,
    exclude_inbox: excludeInbox,
    plan_revision: nativeEditRevision({
      project_id: project.id,
      exclude_unadopted_groups: excludeUnadoptedGroups,
      exclude_inbox: excludeInbox,
      ids,
    }),
    count: ids.length,
    group_count: groupIds.length,
    skipped_unadopted_group_count: skippedUnadoptedGroupCount,
    skipped_inbox_count: skippedInboxCount,
  };
  return { plan, ids, groupIds };
}

/** Preview unselected candidates to soft-delete across a project, returning a compact revision instead of raw IDs. */
export function audioProjectCleanupPlan(projectId: string, options: AudioProjectCleanupOptions = {}): AudioProjectCleanupPlan {
  return computeProjectCleanupPlan(projectId, options).plan;
}

/**
 * Soft-delete unselected candidates across a project only if the matched set still matches `expectedRevision`.
 * Existing retention rules move unreferenced blobs to the RecycleBin when `recycleBinRetentionDays > 0`.
 */
export function deleteAudioProjectUnselectedCandidates(
  projectId: string,
  expectedRevision: unknown,
  options: AudioProjectCleanupOptions = {},
): { deleted: number; group_count: number; deleted_ids: string[]; affected_group_ids: string[] } {
  if (typeof expectedRevision !== 'string' || !/^[a-f0-9]{64}$/.test(expectedRevision)) {
    throw new AudioServiceError('정리 확인용 plan_revision이 필요해.', 422);
  }
  return db().transaction(() => {
    const { plan, ids, groupIds } = computeProjectCleanupPlan(projectId, options);
    if (plan.plan_revision !== expectedRevision) {
      throw new AudioServiceError('정리 대상이 바뀌었어. 다시 확인해줘.', 409);
    }
    if (ids.length === 0) return { deleted: 0, group_count: 0, deleted_ids: [], affected_group_ids: [] };
    const at = now();
    const info = db().prepare(`UPDATE audio_candidates SET deleted_at = ?, updated_at = ? WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?))`)
      .run(at, at, JSON.stringify(ids));
    return {
      deleted: info.changes,
      group_count: groupIds.length,
      deleted_ids: ids.length <= PROJECT_CLEANUP_UNDO_LIMIT ? ids : [],
      affected_group_ids: groupIds,
    };
  }).immediate();
}

/* ---------------------------------------------------------------- comments */

export function listAudioGroupComments(groupId: string, options: { status?: unknown; limit?: unknown; offset?: unknown } = {}): AudioComment[] {
  const group = getAudioGroupInfo(groupId);
  const status = options.status === undefined || options.status === null || options.status === '' ? null : String(options.status);
  if (status !== null && !(AUDIO_COMMENT_STATES as readonly string[]).includes(status)) {
    throw new AudioServiceError('코멘트 상태는 pending 또는 completed를 사용해 주세요.');
  }
  return db().prepare(`
    SELECT * FROM audio_group_comments WHERE group_id = ? AND (? IS NULL OR status = ?)
    ORDER BY created_at, id LIMIT ? OFFSET ?
  `).all(group.id, status, status, intInRange(options.limit, 100, 1, 200), intInRange(options.offset, 0, 0, Number.MAX_SAFE_INTEGER)) as AudioComment[];
}

function getComment(groupId: string, commentId: string): AudioComment {
  const row = db().prepare('SELECT * FROM audio_group_comments WHERE id = ?').get(String(commentId)) as AudioComment | undefined;
  if (!row) throw new AudioServiceError('코멘트를 찾을 수 없어.', 404);
  if (row.group_id !== groupId) throw new AudioServiceError('이 그룹의 코멘트가 아니야.', 404);
  return row;
}

export function createAudioGroupComment(
  groupId: string, input: { text?: unknown; candidate_id?: unknown; position_seconds?: unknown }, accountId: number | null, author: AudioActorKind = 'user',
): AudioComment {
  const group = getAudioGroupInfo(groupId);
  const body = text(input.text, '코멘트', 4000);
  const candidate = input.candidate_id == null ? null : getAudioCandidate(String(input.candidate_id));
  if (candidate && (candidate.group_id !== group.id || candidate.deleted_at)) throw new AudioServiceError('이 작업의 후보가 아니야.', 404);
  const position = input.position_seconds ?? null;
  if (position !== null && (!candidate || typeof position !== 'number' || !Number.isFinite(position) || position < 0)) {
    throw new AudioServiceError('position_seconds는 candidate_id와 함께 0 이상의 숫자로 보내줘.');
  }
  const id = newId();
  const at = now();
  db().prepare(`INSERT INTO audio_group_comments (id, group_id, text, status, revision, completion_note, author_account_id, created_at, updated_at,
    candidate_id, position_seconds, author_kind) VALUES (?, ?, ?, 'pending', 1, '', ?, ?, ?, ?, ?, ?)`)
    .run(id, group.id, body, accountId, at, at, candidate?.id ?? null, position, author);
  return getComment(group.id, id);
}

/** Editing the text reopens the comment and bumps its revision, as in the original app. */
export function updateAudioGroupComment(groupId: string, commentId: string, input: { text?: unknown; expected_revision?: unknown }): AudioComment {
  const body = text(input.text, '코멘트', 4000);
  return db().transaction(() => {
    const current = getComment(groupId, commentId);
    if (input.expected_revision !== undefined && input.expected_revision !== current.revision) throw new AudioServiceError('코멘트가 변경됐어. 다시 읽고 요청해줘.', 409);
    if (current.text !== body) {
      db().prepare(`UPDATE audio_group_comments SET text = ?, status = 'pending', completion_note = '', completed_at = NULL, completed_by = NULL,
        revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(body, now(), current.id);
    }
    return getComment(groupId, commentId);
  }).immediate();
}

export function deleteAudioGroupComment(groupId: string, commentId: string, expectedRevision?: number): { deleted: true } {
  return db().transaction(() => {
    const current = getComment(groupId, commentId);
    if (expectedRevision !== undefined && expectedRevision !== current.revision) throw new AudioServiceError('코멘트가 변경됐어. 다시 읽고 요청해줘.', 409);
    db().prepare('DELETE FROM audio_group_comments WHERE id = ?').run(current.id);
    return { deleted: true as const };
  }).immediate();
}

/**
 * Optimistic lock: a comment changed since the caller read it (revision differs) is not completed blindly. Reopening
 * clears the completion; completing an already completed comment only saves a different note.
 */
export function setAudioGroupCommentStatus(
  groupId: string, commentId: string, input: { status?: unknown; expected_revision?: unknown; completion_note?: unknown }, by: AudioActorKind = 'user',
): AudioComment {
  const status = String(input.status ?? '');
  if (!(AUDIO_COMMENT_STATES as readonly string[]).includes(status)) throw new AudioServiceError('코멘트 상태는 pending 또는 completed를 사용해 주세요.');
  const expected = Number(input.expected_revision);
  if (!Number.isInteger(expected)) throw new AudioServiceError('expected_revision이 필요해.');
  const note = text(input.completion_note, '완료 메모', 2000, false);
  return db().transaction(() => {
    const current = getComment(groupId, commentId);
    const same = current.status === status;
    if (same && (status === 'pending' || input.completion_note === undefined || note === current.completion_note)) return current;
    if (current.revision !== expected) {
      throw new AudioServiceError('코멘트가 변경됐습니다. 최신 내용과 처리 상태를 다시 확인해 주세요.', 409);
    }
    const at = now();
    db().prepare(`
      UPDATE audio_group_comments SET status = ?, revision = revision + 1, updated_at = ?, completed_at = ?, completed_by = ?, completion_note = ?
      WHERE id = ?
    `).run(status, at, ...(status === 'pending' ? [null, null, ''] : same ? [current.completed_at, current.completed_by, note] : [at, by, note]), current.id);
    return getComment(groupId, commentId);
  }).immediate();
}

/* ---------------------------------------------------------------- release helpers */

/** Rows of every candidate pointing at these blobs, captured before a cascade delete removes them. */
function snapshotCandidatesForRelease(hashes: string[]): Map<string, unknown[]> {
  const snapshot = new Map<string, unknown[]>();
  if (hashes.length === 0) return snapshot;
  const rows = db().prepare(`
    SELECT c.*, g.project_id AS project_id FROM audio_candidates c JOIN audio_groups g ON g.id = c.group_id
    WHERE c.file_hash IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(hashes)) as Array<Record<string, unknown> & { file_hash: string }>;
  for (const row of rows) {
    const list = snapshot.get(row.file_hash) ?? [];
    list.push(row);
    snapshot.set(row.file_hash, list);
  }
  return snapshot;
}

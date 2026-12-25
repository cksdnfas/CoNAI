import { getAudioDb } from '../../database/audioDb';
import {
  AUDIO_COMMENT_STATES,
  AudioServiceError,
  GROUP_AGGREGATES,
  WORK_SEARCH,
  audioCandidateRevision,
  getAudioCandidate,
  getAudioGroupInfo,
  getAudioProjectInfo,
  nextAudioReview,
  now,
  requireCandidateRevision,
  saveAudioReviewState,
  text,
  type AudioActor,
  type AudioCandidate,
  type AudioComment,
  type AudioReviewState,
} from './audioService';

/**
 * The review board: one row per task (non-inbox group with a live take), confirmation of adoptions, single adoption,
 * one-step undo and the comment list across tasks. An AI may adopt; only a person's action confirms.
 */

const db = () => getAudioDb();

export interface AudioBoardTake extends Pick<AudioCandidate, 'id' | 'revision' | 'name' | 'review' | 'file_hash' | 'created_at' | 'adopted_at' | 'confirmed_at' | 'reviewed_by' | 'review_reason'> {
  size: number;
  duration: number | null;
  ext: string;
}

export interface AudioBoardItem {
  group_id: string;
  group_name: string;
  label: string;
  project_id: string;
  project_name: string;
  folder_id: string | null;
  folder_name: string | null;
  date: string | null;
  take: AudioBoardTake;
  selected: Array<{ id: string; revision: string; confirmed_at: string | null }>;
  take_count: number;
  selected_count: number;
  unconfirmed: boolean;
  pending_comment_count: number;
  comment_count: number;
}

export interface AudioBoardPage {
  items: AudioBoardItem[];
  next_cursor: string | null;
  counts: { unconfirmed: number; all: number; pending_comments: number };
}

export interface AudioBoardProject { id: string; name: string; unconfirmed: number; pending_comments: number }

export interface AudioCommentItem extends AudioComment {
  group_name: string;
  project_id: string;
  project_name: string;
  folder_name: string | null;
  /** Name of the take in `candidate`. */
  candidate_name: string | null;
  /** The live take the comment is about, else the task's representative take. */
  candidate: { id: string; file_hash: string; size: number; duration: number | null; ext: string } | null;
}

export interface AudioCommentPage {
  items: AudioCommentItem[];
  next_cursor: string | null;
  counts: { pending: number; completed: number };
}

export interface AudioReviewChange { candidate_id: string; revision: string }

/* ---------------------------------------------------------------- lists */

/** Newest adopted take, else newest pending, else newest rejected. */
const representativeTake = (groupId: string) => `(SELECT id FROM audio_candidates WHERE group_id = ${groupId} AND deleted_at IS NULL
  ORDER BY CASE review WHEN 'selected' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, created_at DESC, id DESC LIMIT 1)`;

type Params = Record<string, string | number | null>;
type Scope = { where: string[]; params: Params };

function pageLimit(value: unknown, fallback: number, max: number): number {
  const limit = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw new AudioServiceError(`limit은 1~${max} 정수여야 해.`);
  return limit;
}

/** Keyset cursors are opaque: the sort position of the last row, so rows leaving the list never shift the next page. */
const encodeCursor = (values: Array<string | null>) => Buffer.from(JSON.stringify(values)).toString('base64url');
function decodeCursor(value: unknown, length: number): Array<string | null> | null {
  if (value === undefined || value === null) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    if (Array.isArray(parsed) && parsed.length === length && parsed.every((item) => item === null || typeof item === 'string')) return parsed;
  } catch { /* refused below */ }
  throw new AudioServiceError('cursor가 잘못됐어.');
}

function instant(value: unknown, field: string): string | null {
  if (value === undefined || value === '') return null;
  const time = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.+Z$/.test(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) throw new AudioServiceError(`${field}은(는) UTC ISO 시각이어야 해.`);
  return new Date(time).toISOString();
}

/** Project and folder of a group `g`; no folder_id = every folder, an empty one = tasks outside folders. */
function groupScope(options: { project_id?: unknown; folder_id?: unknown }): Scope {
  const scope: Scope = { where: ['1'], params: {} };
  if (options.project_id !== undefined && options.project_id !== '') {
    scope.where.push('g.project_id = @project');
    scope.params.project = getAudioProjectInfo(String(options.project_id)).id;
  }
  if (options.folder_id !== undefined) {
    scope.where.push('g.folder_id IS @folder');
    scope.params.folder = text(options.folder_id, '그룹 ID', 128, false) || null;
  }
  return scope;
}

const searchText = (value: unknown) => text(value, '검색어', 200, false).toLowerCase();

type CommentOptions = { project_id?: unknown; group_id?: unknown; folder_id?: unknown; search?: unknown };

const COMMENT_FROM = `FROM audio_group_comments m JOIN audio_groups g ON g.id = m.group_id
  JOIN audio_projects p ON p.id = g.project_id LEFT JOIN audio_folders f ON f.id = g.folder_id`;

function commentScope(options: CommentOptions): Scope {
  const scope = groupScope(options);
  if (options.group_id !== undefined && options.group_id !== '') {
    scope.where.push('m.group_id = @group');
    scope.params.group = getAudioGroupInfo(String(options.group_id)).id;
  }
  const search = searchText(options.search);
  if (search) {
    scope.where.push('(audio_search_match(m.text, m.completion_note, NULL, @search) OR audio_search_match(g.name, g.label, f.name, @search))');
    scope.params.search = search;
  }
  return scope;
}

function countComments({ where, params }: Scope): { pending: number; completed: number } {
  return db().prepare(`SELECT count(*) FILTER (WHERE m.status = 'pending') AS pending, count(*) FILTER (WHERE m.status = 'completed') AS completed
    ${COMMENT_FROM} WHERE ${where.join(' AND ')}`).get(params) as { pending: number; completed: number };
}

export type AudioBoardOptions = Partial<Record<'project_id' | 'state' | 'date_basis' | 'from' | 'to' | 'folder_id' | 'search' | 'limit' | 'cursor', unknown>>;

export function listAudioReviewBoard(options: AudioBoardOptions = {}): AudioBoardPage {
  const state = options.state ?? 'unconfirmed';
  if (state !== 'unconfirmed' && state !== 'all') throw new AudioServiceError('state는 unconfirmed 또는 all이야.');
  const basis = options.date_basis ?? 'created';
  if (basis !== 'created' && basis !== 'adopted') throw new AudioServiceError('date_basis는 created 또는 adopted야.');
  const limit = pageLimit(options.limit, 60, 100);
  const cursor = decodeCursor(options.cursor, 2);
  const { where, params } = groupScope(options);
  const search = searchText(options.search);
  if (search) { where.push(WORK_SEARCH); params.search = search; }
  Object.assign(params, { from: instant(options.from, 'from'), to: instant(options.to, 'to'), limit: limit + 1 });
  const conditions = [state === 'unconfirmed' ? 'unconfirmed = 1' : '1'];
  if (cursor) {
    const [date, id] = cursor;
    Object.assign(params, { date, id });
    conditions.push(date === null ? 'date IS NULL AND group_id < @id' : '(date < @date OR (date = @date AND group_id < @id) OR date IS NULL)');
  }
  type Row = Omit<AudioBoardItem, 'take' | 'selected' | 'unconfirmed'> & { take_id: string; unconfirmed: number; all_count: number; unconfirmed_total: number };
  // One read transaction, so the takes always belong to the rows just read.
  return db().transaction((): AudioBoardPage => {
    const rows = db().prepare(`WITH page AS MATERIALIZED (
        SELECT g.id, g.name AS group_name, g.label, g.project_id, p.name AS project_name, g.folder_id, f.name AS folder_name
        FROM audio_groups g JOIN audio_projects p ON p.id = g.project_id LEFT JOIN audio_folders f ON f.id = g.folder_id
        WHERE g.is_inbox = 0 AND ${where.join(' AND ')}
      ) ${GROUP_AGGREGATES}, board AS MATERIALIZED (
        SELECT g.id AS group_id, g.group_name, g.label, g.project_id, g.project_name, g.folder_id, g.folder_name, t.${basis}_at AS date, t.id AS take_id,
          c.candidate_count AS take_count, c.selected_count, (c.selected_count = 0 OR c.unconfirmed_count > 0) AS unconfirmed,
          coalesce(m.pending_comment_count, 0) AS pending_comment_count, coalesce(m.comment_count, 0) AS comment_count
        FROM page g JOIN candidate_counts c ON c.group_id = g.id LEFT JOIN comment_counts m ON m.group_id = g.id
        JOIN audio_candidates t ON t.id = ${representativeTake('g.id')}
        WHERE (@from IS NULL OR t.${basis}_at >= @from) AND (@to IS NULL OR t.${basis}_at < @to)
      )
      SELECT totals.*, v.* FROM (SELECT count(*) AS all_count, coalesce(sum(unconfirmed), 0) AS unconfirmed_total FROM board) totals
      LEFT JOIN (SELECT * FROM board WHERE ${conditions.join(' AND ')} ORDER BY date DESC, group_id DESC LIMIT @limit) v ON 1
      ORDER BY v.date DESC, v.group_id DESC`).all(params) as Row[];
    const page = rows.filter((row) => row.group_id !== null).slice(0, limit);
    const takes = db().prepare(`
      SELECT c.id, c.group_id, c.file_hash, c.name, c.review, c.notes, c.created_at, c.updated_at, c.deleted_at, c.adopted_at, c.confirmed_at,
        c.reviewed_by, c.review_reason, f.size, f.duration, f.ext
      FROM audio_candidates c JOIN audio_files f ON f.hash = c.file_hash
      WHERE c.group_id IN (SELECT value FROM json_each(@groups)) AND c.deleted_at IS NULL
        AND (c.review = 'selected' OR c.id IN (SELECT value FROM json_each(@takes)))
      ORDER BY c.created_at DESC, c.id DESC
    `).all({ groups: JSON.stringify(page.map((row) => row.group_id)), takes: JSON.stringify(page.map((row) => row.take_id)) }) as Array<
      Omit<AudioBoardTake, 'revision'> & Pick<AudioCandidate, 'group_id' | 'notes' | 'updated_at' | 'deleted_at'>>;
    const byGroup = new Map<string, typeof takes>();
    for (const take of takes) byGroup.set(take.group_id, [...(byGroup.get(take.group_id) ?? []), take]);
    const items = page.map(({ take_id: takeId, unconfirmed, all_count: _all, unconfirmed_total: _unconfirmed, ...row }): AudioBoardItem => {
      const group = byGroup.get(row.group_id) ?? [];
      const take = group.find((entry) => entry.id === takeId)!;
      return {
        ...row, unconfirmed: unconfirmed === 1,
        take: {
          id: take.id, revision: audioCandidateRevision(take), name: take.name, review: take.review, file_hash: take.file_hash, size: take.size,
          duration: take.duration, ext: take.ext, created_at: take.created_at, adopted_at: take.adopted_at, confirmed_at: take.confirmed_at,
          reviewed_by: take.reviewed_by, review_reason: take.review_reason,
        },
        selected: group.filter((entry) => entry.review === 'selected')
          .map((entry) => ({ id: entry.id, revision: audioCandidateRevision(entry), confirmed_at: entry.confirmed_at })),
      };
    });
    const last = page.at(-1);
    return {
      items,
      next_cursor: rows.length > limit && last ? encodeCursor([last.date, last.group_id]) : null,
      counts: { unconfirmed: rows[0].unconfirmed_total, all: rows[0].all_count, pending_comments: countComments(commentScope(options)).pending },
    };
  })();
}

export function listAudioReviewBoardProjects(): AudioBoardProject[] {
  return db().prepare(`
    WITH tasks AS (
      SELECT g.project_id, (sum(c.review = 'selected') = 0 OR sum(c.review = 'selected' AND c.confirmed_at IS NULL) > 0) AS unconfirmed
      FROM audio_groups g JOIN audio_candidates c ON c.group_id = g.id AND c.deleted_at IS NULL WHERE g.is_inbox = 0 GROUP BY g.id
    ), reviews AS (
      SELECT project_id, sum(unconfirmed) AS unconfirmed FROM tasks GROUP BY project_id
    ), comments AS (
      SELECT g.project_id, count(*) AS pending FROM audio_group_comments m JOIN audio_groups g ON g.id = m.group_id
      WHERE m.status = 'pending' GROUP BY g.project_id
    )
    SELECT p.id, p.name, coalesce(r.unconfirmed, 0) AS unconfirmed, coalesce(m.pending, 0) AS pending_comments
    FROM audio_projects p LEFT JOIN reviews r ON r.project_id = p.id LEFT JOIN comments m ON m.project_id = p.id
    ORDER BY p.created_at, p.id
  `).all() as AudioBoardProject[];
}

/** Comments across tasks: pending ones oldest first, then completed ones latest completion first. */
export function listAudioComments(options: CommentOptions & { status?: unknown; limit?: unknown; cursor?: unknown } = {}): AudioCommentPage {
  const status = options.status === undefined || options.status === '' ? null : options.status;
  if (status !== null && !(AUDIO_COMMENT_STATES as readonly unknown[]).includes(status)) throw new AudioServiceError('코멘트 상태는 pending 또는 completed야.');
  const limit = pageLimit(options.limit, 60, 200);
  const cursor = decodeCursor(options.cursor, 3);
  const scope = commentScope(options);
  const where = [...scope.where];
  const params: Params = { ...scope.params, limit: limit + 1 };
  if (status) { where.push('m.status = @status'); params.status = status as string; }
  const key = "CASE m.status WHEN 'pending' THEN m.created_at ELSE coalesce(m.completed_at, m.updated_at) END";
  if (cursor) {
    const [group, at, id] = cursor;
    Object.assign(params, { at, id });
    where.push(group === 'pending'
      ? `(m.status = 'completed' OR (${key}, m.id) > (@at, @id))`
      : `m.status = 'completed' AND (${key}, m.id) < (@at, @id)`);
  }
  type Row = Omit<AudioCommentItem, 'candidate'> & { sort_at: string; take_id: string | null; file_hash: string; size: number; duration: number | null; ext: string };
  const rows = db().prepare(`
    SELECT m.*, ${key} AS sort_at, g.name AS group_name, g.project_id, p.name AS project_name, f.name AS folder_name,
      t.id AS take_id, t.name AS candidate_name, t.file_hash, a.size, a.duration, a.ext
    ${COMMENT_FROM}
    LEFT JOIN audio_candidates t ON t.id = coalesce(
      (SELECT id FROM audio_candidates WHERE id = m.candidate_id AND deleted_at IS NULL), ${representativeTake('m.group_id')})
    LEFT JOIN audio_files a ON a.hash = t.file_hash
    WHERE ${where.join(' AND ')}
    ORDER BY m.status DESC, CASE m.status WHEN 'pending' THEN m.created_at END, CASE m.status WHEN 'pending' THEN m.id END, sort_at DESC, m.id DESC
    LIMIT @limit
  `).all(params) as Row[];
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(({ sort_at: _sort, take_id: takeId, file_hash, size, duration, ext, ...comment }) => ({
      ...comment, candidate: takeId ? { id: takeId, file_hash, size, duration, ext } : null,
    })),
    next_cursor: rows.length > limit && last ? encodeCursor([last.status, last.sort_at, last.id]) : null,
    counts: countComments(scope),
  };
}

/* ---------------------------------------------------------------- decisions */

function reviewItems(value: unknown): AudioReviewChange[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 200
    || value.some((item) => typeof item?.candidate_id !== 'string' || typeof item?.revision !== 'string')) {
    throw new AudioServiceError('items는 {candidate_id, revision} 1~200개여야 해.');
  }
  return value;
}

const changeOf = (candidate: AudioCandidate): AudioReviewChange => ({ candidate_id: candidate.id, revision: candidate.revision });

/** A person confirms (or takes back) adoptions they listened to. Items that moved on are skipped, never overwritten. */
export function confirmAudioAdoptions(input: { items?: unknown; confirmed?: unknown }, accountId: number | null): {
  updated: Array<AudioReviewChange & { confirmed_at: string | null }>;
  skipped: Array<{ candidate_id: string; reason: 'changed' | 'not_selected' | 'missing' }>;
} {
  const items = reviewItems(input.items);
  const { confirmed } = input;
  if (typeof confirmed !== 'boolean') throw new AudioServiceError('confirmed는 true 또는 false여야 해.');
  return db().transaction(() => {
    const result: ReturnType<typeof confirmAudioAdoptions> = { updated: [], skipped: [] };
    const live = db().prepare('SELECT 1 FROM audio_candidates WHERE id = ? AND deleted_at IS NULL');
    for (const { candidate_id: id, revision } of items) {
      const candidate = live.get(id) ? getAudioCandidate(id) : null;
      const reason = !candidate ? 'missing' : candidate.revision !== revision ? 'changed' : candidate.review !== 'selected' ? 'not_selected' : null;
      if (!candidate || reason) { result.skipped.push({ candidate_id: id, reason: reason! }); continue; }
      const state = !confirmed ? { ...candidate, confirmed_at: null, confirmed_by_account_id: null }
        : candidate.confirmed_at ? candidate : { ...candidate, confirmed_at: now(), confirmed_by_account_id: accountId };
      const saved = saveAudioReviewState(candidate, state, candidate);
      result.updated.push({ ...changeOf(saved), confirmed_at: saved.confirmed_at });
    }
    return result;
  }).immediate();
}

/** Make one take the task's only adopted take; the others that were adopted become rejected. */
export function adoptAudioCandidate(groupId: string, input: { candidate_id?: unknown; revision?: unknown }, actor: AudioActor): { changed: AudioReviewChange[]; candidate: AudioCandidate } {
  const [{ candidate_id: id, revision }] = reviewItems([input]);
  return db().transaction(() => {
    const group = getAudioGroupInfo(groupId);
    if (group.is_inbox) throw new AudioServiceError('받은 파일은 작업으로 옮긴 뒤 채택해줘.');
    const candidate = getAudioCandidate(id);
    if (candidate.group_id !== group.id) throw new AudioServiceError('이 작업의 후보가 아니야.', 404);
    requireCandidateRevision(candidate, revision);
    if (candidate.deleted_at) throw new AudioServiceError('지운 후보는 채택할 수 없어.', 409);
    const others = db().prepare("SELECT id FROM audio_candidates WHERE group_id = ? AND id != ? AND review = 'selected' AND deleted_at IS NULL")
      .pluck().all(group.id, candidate.id) as string[];
    const changed = others.map(getAudioCandidate).map((other) => changeOf(saveAudioReviewState(other, nextAudioReview(other, 'rejected', undefined, actor), other)));
    const state = nextAudioReview(candidate, 'selected', undefined, actor);
    if (state.review === candidate.review && state.confirmed_at === candidate.confirmed_at) return { changed, candidate };
    const adopted = saveAudioReviewState(candidate, state, candidate);
    return { changed: [...changed, changeOf(adopted)], candidate: adopted };
  }).immediate();
}

/** Put back the review state each take had before its last review or confirmation change: all of them, or none (409). */
export function undoAudioReviews(value: unknown): { changed: AudioReviewChange[] } {
  const items = reviewItems(value);
  return db().transaction(() => ({
    changed: items.map(({ candidate_id: id, revision }) => {
      const candidate = getAudioCandidate(id);
      requireCandidateRevision(candidate, revision);
      const previous = db().prepare('SELECT review_prev_json FROM audio_candidates WHERE id = ?').pluck().get(id) as string | null;
      if (candidate.deleted_at || !previous) throw new AudioServiceError('되돌릴 검수가 없어. 다시 확인해줘.', 409);
      return changeOf(saveAudioReviewState(candidate, JSON.parse(previous) as AudioReviewState, null));
    }),
  })).immediate();
}

import type { AudioCandidate, AudioChangeSource, AudioComment, AudioCommentStatus } from './api-audio'
import { requestApiData } from './api-request'

type TakeKeys = 'id' | 'revision' | 'name' | 'review' | 'file_hash' | 'created_at' | 'adopted_at' | 'confirmed_at' | 'reviewed_by' | 'review_reason'
export interface AudioBoardTake extends Pick<AudioCandidate, TakeKeys> { size: number; duration: number | null; ext: string }

/** One task on the review board with the take that stands for it. */
export interface AudioBoardItem {
  group_id: string
  group_name: string
  label: string | null
  project_id: string
  project_name: string
  folder_id: string | null
  folder_name: string | null
  /** The day basis asked for; null when the take was never adopted or its adoption time is unknown. */
  date: string | null
  take: AudioBoardTake
  selected: Array<{ id: string; revision: string; confirmed_at: string | null }>
  take_count: number
  selected_count: number
  unconfirmed: boolean
  pending_comment_count: number
  comment_count: number
}
export interface AudioBoardPage {
  items: AudioBoardItem[]
  next_cursor: string | null
  counts: { unconfirmed: number; all: number; pending_comments: number }
}
export interface AudioBoardProject { id: string; name: string; unconfirmed: number; pending_comments: number }
export interface AudioBoardScope { project_id?: string; folder_id?: string; search?: string }
export interface AudioBoardFilters extends AudioBoardScope {
  state: 'unconfirmed' | 'all'
  date_basis: 'created' | 'adopted'
  /** UTC instants, from inclusive and to exclusive. */
  from?: string
  to?: string
}
/** A comment with its task and the take it plays: its own, else the task's representative one. */
export interface AudioFeedComment extends AudioComment {
  group_name: string
  project_id: string
  project_name: string
  folder_name: string | null
  candidate_name: string | null
  candidate: Pick<AudioBoardTake, 'id' | 'file_hash' | 'size' | 'duration' | 'ext'> | null
}
export interface AudioTakeRevision { candidate_id: string; revision: string }

const post = (data: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
function query(values: object) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) if (value) params.set(key, String(value))
  return params
}

export const listAudioBoard = (filters: AudioBoardFilters, cursor: string | null, signal?: AbortSignal) =>
  requestApiData<AudioBoardPage>(`/api/audio/review-board?${query({ ...filters, cursor })}`, { signal })
export const listAudioBoardProjects = (signal?: AbortSignal) => requestApiData<AudioBoardProject[]>('/api/audio/review-board/projects', { signal })
export const listAudioFeedComments = (scope: AudioBoardScope, status: AudioCommentStatus, cursor: string | null, signal?: AbortSignal) =>
  requestApiData<{ items: AudioFeedComment[]; next_cursor: string | null; counts: Record<AudioCommentStatus, number> }>(
    `/api/audio/comments?${query({ ...scope, status, cursor })}`, { signal })

/** Up to 200 takes; one that changed meanwhile comes back in `skipped`. */
export const confirmAudioAdoptions = (items: AudioTakeRevision[], confirmed: boolean) =>
  requestApiData<{ updated: Array<AudioTakeRevision & { confirmed_at: string | null }>; skipped: Array<{ candidate_id: string; reason: 'changed' | 'not_selected' | 'missing' }> }>(
    '/api/audio/review-board/confirm', post({ items, confirmed }))
/** Make one take the task's only adopted one. */
export const adoptAudioTake = (groupId: string, take: AudioTakeRevision, source?: AudioChangeSource) =>
  requestApiData<{ changed: AudioTakeRevision[]; candidate: AudioCandidate }>(`/api/audio/groups/${encodeURIComponent(groupId)}/adopt`, post({ ...take, source }))
/** Put the reviews back exactly as they were before their last change; refused as a whole if one changed since. */
export const undoAudioReviews = (items: AudioTakeRevision[]) => requestApiData<{ changed: AudioTakeRevision[] }>('/api/audio/candidates/review-undo', post({ items }))

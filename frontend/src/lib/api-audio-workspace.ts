import type { AudioCandidate, AudioExportOptions, AudioGroup, AudioOrder } from './api-audio'
import { requestApiData } from './api-request'

export type AudioWorkFilter = 'all' | 'pending' | 'empty' | 'selected' | 'unselected' | 'pending_comments'
export type AudioWorkSort = 'recent' | 'name' | 'pending' | 'count'
export type AudioHistoryStatus = 'all' | 'active' | 'completed' | 'failed' | 'cancelled'

interface AudioPageOptions { limit?: number; offset?: number; search?: string }
export interface AudioWorkOptions extends AudioPageOptions {
  /** Unset = the whole project. Null = only tasks outside folders. */
  folderId?: string | null
  filter?: AudioWorkFilter
  sort?: AudioWorkSort
}
export interface AudioHistoryOptions extends AudioPageOptions { groupId?: string; status?: AudioHistoryStatus }
export type AudioWorkSummary = Record<AudioWorkFilter, number> & {
  inbox: number
  pending_candidates: number
  selected_candidates: number
  active_orders: number
  failed_orders: number
}
export interface AudioWorkItem extends AudioGroup {
  activity_at: string
  order_alert: 'active' | 'failed' | null
  preview_candidate_id: string | null
  preview_file_hash: string | null
  preview_size: number | null
  preview_duration: number | null
}
export interface AudioReviewItem extends AudioCandidate { group_name: string; folder_id: string | null; label: string | null }
export interface AudioHistoryItem extends AudioOrder { group_name: string; workflow_name: string | null; created_by_account_id: number | null }
export interface AudioWorkInput {
  name: string
  label?: string
  folder_id?: string | null
  description?: string
  prompt?: string
  inputs?: Record<string, string | null>
}
export interface AudioExportPreview {
  count: number
  files: Array<{ id: string; group_id: string; group_name: string; label: string | null; filename: string }>
  options: AudioExportOptions
}

const base = (id: string) => `/api/audio/projects/${encodeURIComponent(id)}`
const post = (data: unknown) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
function workParams(options: AudioWorkOptions) {
  const params = new URLSearchParams({ limit: String(options.limit ?? 40), offset: String(options.offset ?? 0) })
  if (options.folderId !== undefined) params.set('folder_id', options.folderId ?? '')
  if (options.search?.trim()) params.set('search', options.search.trim())
  if (options.filter) params.set('filter', options.filter)
  if (options.sort) params.set('sort', options.sort)
  return params
}

export function listAudioWork(projectId: string, options: AudioWorkOptions = {}, signal?: AbortSignal) {
  return requestApiData<{ items: AudioWorkItem[]; total: number; summary: AudioWorkSummary }>(
    `${base(projectId)}/work?${workParams(options)}`, { signal })
}

export function listAudioReviewQueue(projectId: string, options: AudioWorkOptions & { groupIds?: string[] } = {}, signal?: AbortSignal) {
  const params = workParams(options)
  if (options.groupIds) params.set('group_ids', options.groupIds.join(','))
  return requestApiData<{ items: AudioReviewItem[]; total: number }>(`${base(projectId)}/review?${params}`, { signal })
}

export function listAudioHistory(projectId: string, options: AudioHistoryOptions = {}, signal?: AbortSignal) {
  const params = workParams(options)
  if (options.status) params.set('status', options.status)
  if (options.groupId) params.set('group_id', options.groupId)
  return requestApiData<{ items: AudioHistoryItem[]; total: number; counts: Record<AudioHistoryStatus, number> }>(
    `${base(projectId)}/orders?${params}`, { signal })
}

export const createAudioWork = (projectId: string, items: AudioWorkInput[]) =>
  requestApiData<AudioGroup[]>(`${base(projectId)}/groups/batch`, post({ items }))

export const moveAudioWork = (projectId: string, groupIds: string[], folderId: string | null) =>
  requestApiData<{ moved: number }>(`${base(projectId)}/groups/move`, post({ group_ids: groupIds, folder_id: folderId }))

export function getAudioExportPreview(projectId: string, options: { groupId?: string; limit?: number; offset?: number; format?: AudioExportOptions['format'] } = {}, signal?: AbortSignal) {
  const params = workParams(options)
  if (options.groupId) params.set('group_id', options.groupId)
  if (options.format) params.set('format', options.format)
  return requestApiData<AudioExportPreview>(`${base(projectId)}/export/manifest?${params}`, { signal })
}

import type { GraphWorkflowSchedulePreviewPage } from '@conai/shared'
import { requestApiData, requestJson } from '@/lib/api-request'
import { buildApiUrl } from '@/lib/api-url'
import type { LibraryAudioRef, LibraryImageRef } from '@/lib/library-image-ref'
import { withPublicWorkflowScope } from '@/lib/public-workflow-scope'

import type {
  CreateComfyModuleFromWorkflowPayload,
  CreateEnvelope,
  GraphNodeRunState,
  GraphExecutionRecord,
  GraphExecutionStatus,
  GraphWorkflowDeleteResult,
  GraphWorkflowDocument,
  GraphWorkflowExportPayload,
  GraphWorkflowFolderRecord,
  GraphWorkflowImportResult,
  GraphWorkflowPublicPage,
  GraphWorkflowRecord,
  GraphWorkflowReservationContentRecord,
  GraphWorkflowScheduleEnqueueResult,
  GraphWorkflowScheduleFailurePolicy,
  GraphWorkflowScheduleRecord,
  GraphWorkflowScheduleStatus,
  GraphWorkflowScheduleType,
  GraphWorkflowSummaryRecord,
  GraphWorkflowUpdateResult,
  ModuleDefinitionRecord
} from './api-module-graph-types'

export type {
  GraphNodeRunState,
  CreateCodexModuleFromSnapshotPayload,
  CreateComfyModuleFromWorkflowPayload,
  CreateNaiModuleFromSnapshotPayload,
  GraphExecutionOutput,
  GraphExecutionRecord,
  GraphExecutionStatus,
  GraphExecutionTriggerType,
  GraphWorkflowDeleteResult,
  GraphWorkflowDocument,
  GraphWorkflowEdge,
  GraphWorkflowExposedInput,
  GraphWorkflowExportPayload,
  GraphWorkflowFolderRecord,
  GraphWorkflowImportResult,
  GraphWorkflowMetadata,
  GraphWorkflowNameRecord,
  GraphWorkflowNode,
  GraphWorkflowRecord,
  GraphWorkflowReservationContentRecord,
  GraphWorkflowScheduleFailurePolicy,
  GraphWorkflowScheduleMaintenanceResult,
  GraphWorkflowScheduleRecord,
  GraphWorkflowScheduleStatus,
  GraphWorkflowScheduleType,
  GraphWorkflowSummaryRecord,
  GraphWorkflowUpdateResult,
  GraphWorkflowVersionSummaryRecord,
  ModuleAuthoringSource,
  ModuleDefinitionRecord,
  ModuleEngineType,
  ModulePortDataType,
  ModulePortDefinition,
  ModulePortDirection,
  ModuleSelectOption,
  ModuleUiFieldDefinition
} from './api-module-graph-types'

/** List reusable module definitions for the graph editor. */
export async function getModuleDefinitions(activeOnly = true) {
  const searchParams = new URLSearchParams()
  if (activeOnly) {
    searchParams.set('active', 'true')
  }

  return requestApiData<ModuleDefinitionRecord[]>(`/api/module-definitions${searchParams.size > 0 ? `?${searchParams.toString()}` : ''}`)
}

/** Wrap an existing ComfyUI workflow as a reusable module definition. */
export async function createComfyModuleFromWorkflow(workflowId: number, payload: CreateComfyModuleFromWorkflowPayload) {
  return requestApiData<CreateEnvelope>(`/api/module-definitions/from-comfy-workflow/${workflowId}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/**
 * List saved graph workflows as summaries (WF-1).
 * 그래프 문서는 포함되지 않는다. 편집/실행에 필요한 전체 그래프는 `getGraphWorkflow(id)` 로 받는다.
 */
export async function getGraphWorkflows(activeOnly = true) {
  const searchParams = new URLSearchParams()
  if (activeOnly) {
    searchParams.set('active', 'true')
  }

  return requestApiData<GraphWorkflowSummaryRecord[]>(`/api/graph-workflows${searchParams.size > 0 ? `?${searchParams.toString()}` : ''}`)
}

/** Load one saved graph workflow with its full graph document. */
export async function getGraphWorkflow(workflowId: number) {
  return requestApiData<GraphWorkflowRecord>(`/api/graph-workflows/${workflowId}`)
}

/** List workflow explorer folders for the graph editor. */
export async function getGraphWorkflowFolders() {
  return requestApiData<GraphWorkflowFolderRecord[]>('/api/graph-workflows/folders')
}

/** Create one workflow explorer folder. */
export async function createGraphWorkflowFolder(payload: {
  name: string
  description?: string
  parent_id?: number | null
  assign_to?: { workflow_id: number; expected_revision: number }
}) {
  return requestApiData<CreateEnvelope & { workflow_revision?: number }>('/api/graph-workflows/folders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** Rename one workflow explorer folder. */
export async function updateGraphWorkflowFolder(folderId: number, payload: {
  name?: string
  description?: string | null
  parent_id?: number | null
}) {
  return requestApiData<{ message: string }>(`/api/graph-workflows/folders/${folderId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

export type GraphWorkflowFolderDeleteMode = 'move_children' | 'delete_tree'

/** Delete one workflow explorer folder. */
export async function deleteGraphWorkflowFolder(folderId: number, mode: GraphWorkflowFolderDeleteMode = 'move_children') {
  return requestApiData<{ message: string }>(`/api/graph-workflows/folders/${folderId}?mode=${mode}`, {
    method: 'DELETE',
  })
}

/** Save a graph workflow document. */
export async function createGraphWorkflow(payload: Partial<GraphWorkflowPublicPage> & {
  name: string
  description?: string
  graph: GraphWorkflowDocument
  folder_id?: number | null
  version?: number
  is_active?: boolean
}) {
  return requestApiData<CreateEnvelope>('/api/graph-workflows', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** One choice of a node select whose ui field names an `options_source`. */
export type GraphNodeOption = {
  value: string
  label: string
  disabled?: boolean
  is_default?: boolean
}

/** Live choices for a node select (model rows, chat profiles, presets…). */
export async function getGraphNodeOptions(source: string) {
  return requestApiData<GraphNodeOption[]>(`/api/graph-workflows/node-options/${encodeURIComponent(source)}`)
}

/** Put an image for a node value or run input into the library ("워크플로 입력") and get its ref back. */
export async function uploadWorkflowInputImage(dataUrl: string) {
  return requestApiData<LibraryImageRef>(withPublicWorkflowScope('/api/graph-workflows/input-images'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ data_url: dataUrl }),
  })
}

/** Upload one video into the library, or one sound into the audio library, for a node value or a run input. */
export async function uploadWorkflowInputMedia(file: File, kind: 'video' | 'audio') {
  const formData = new FormData()
  formData.append('kind', kind)
  formData.append('file', file, file.name)
  return requestApiData<LibraryImageRef | LibraryAudioRef>(withPublicWorkflowScope('/api/graph-workflows/input-media'), {
    method: 'POST',
    body: formData,
  })
}

/** Sound files the audio library ingests: the 파일함 tab of a reference-sound picker offers only these. */
export const WORKFLOW_INPUT_AUDIO_EXTENSIONS = ['.wav', '.mp3', '.flac', '.ogg', '.opus', '.m4a', '.aac', '.weba'] as const

/** Copy one shared file-store sound into the audio library ("워크플로 입력") for a node value or a run input. */
export async function importWorkflowInputAudioFromFile(fileId: string) {
  return requestApiData<LibraryAudioRef>('/api/graph-workflows/input-media/file', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file_id: fileId }),
  })
}

/** Update a saved graph workflow document in place. */
export async function updateGraphWorkflow(workflowId: number, payload: Partial<GraphWorkflowPublicPage> & {
  name?: string
  description?: string | null
  graph?: GraphWorkflowDocument
  folder_id?: number | null
  version?: number
  is_active?: boolean
  expected_revision?: number
}) {
  return requestApiData<GraphWorkflowUpdateResult>(`/api/graph-workflows/${workflowId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** Export one saved graph workflow with the module definitions it references. */
export async function exportGraphWorkflow(workflowId: number) {
  return requestApiData<GraphWorkflowExportPayload>(`/api/graph-workflows/${workflowId}/export`)
}

/** Import one graph workflow export payload. Missing modules become placeholder modules. */
export async function importGraphWorkflow(payload: {
  payload: GraphWorkflowExportPayload
  name?: string
  folder_id?: number | null
}) {
  return requestApiData<GraphWorkflowImportResult>('/api/graph-workflows/import', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** Delete one saved graph workflow document. */
export async function deleteGraphWorkflow(workflowId: number) {
  return requestApiData<GraphWorkflowDeleteResult>(`/api/graph-workflows/${workflowId}`, {
    method: 'DELETE',
  })
}

/** Enqueue a saved graph workflow for background execution, `count` times; `file_name` is the stored name of its images. */
export async function executeGraphWorkflow(workflowId: number, payload?: { input_values?: Record<string, unknown>; output_group_path?: string; file_name?: string; count?: number }) {
  return requestApiData<{
    executionId: number
    status: GraphExecutionStatus
    executionIds: number[]
  }>(`/api/graph-workflows/${workflowId}/execute`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload ?? {}),
  })
}

/** Enqueue one selected graph node and its required upstream closure for execution. */
export async function executeGraphNode(workflowId: number, nodeId: string, payload?: { input_values?: Record<string, unknown>; force_rerun?: boolean; output_group_path?: string }) {
  return requestApiData<{
    executionId: number
    status: GraphExecutionStatus
  }>(`/api/graph-workflows/${workflowId}/nodes/${encodeURIComponent(nodeId)}/execute`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload ?? {}),
  })
}

/** Request cancellation for a queued or running graph execution. */
export async function cancelGraphExecution(executionId: number) {
  return requestApiData<{
    success: boolean
    status?: GraphExecutionStatus | 'not_found'
    message: string
  }>(`/api/graph-workflows/executions/${executionId}/cancel`, {
    method: 'POST',
  })
}

export function getActiveGraphWorkflowScheduleCount(signal?: AbortSignal) {
  return requestApiData<number>('/api/graph-workflows/schedules/active-count', { signal })
}

export function getGraphWorkflowSchedulePreview(page: number, signal?: AbortSignal) {
  return requestApiData<GraphWorkflowSchedulePreviewPage>(`/api/graph-workflows/schedules/preview?page=${page}`, { signal })
}

/** List saved workflow autorun schedules. */
export async function getGraphWorkflowSchedules(params?: { workflowId?: number | null; folderId?: number | null }) {
  const searchParams = new URLSearchParams()
  if (typeof params?.workflowId === 'number') {
    searchParams.set('workflow_id', String(params.workflowId))
  }
  if (typeof params?.folderId === 'number') {
    searchParams.set('folder_id', String(params.folderId))
  }

  return requestApiData<GraphWorkflowScheduleRecord[]>(`/api/graph-workflows/schedules${searchParams.size > 0 ? `?${searchParams.toString()}` : ''}`)
}

/** Create one saved workflow autorun schedule. */
export async function createGraphWorkflowSchedule(payload: {
  graph_workflow_id: number
  name: string
  schedule_type: GraphWorkflowScheduleType
  status?: GraphWorkflowScheduleStatus
  timezone?: string | null
  run_at?: string | null
  interval_minutes?: number | null
  daily_time?: string | null
  max_run_count?: number | null
  run_enqueue_count?: number | null
  failure_policy?: GraphWorkflowScheduleFailurePolicy | null
  input_values?: Record<string, unknown> | null
  expected_graph_version?: number
}) {
  return requestApiData<CreateEnvelope>('/api/graph-workflows/schedules', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** Update one saved workflow autorun schedule. */
export async function updateGraphWorkflowSchedule(scheduleId: number, payload: {
  name?: string
  schedule_type?: GraphWorkflowScheduleType
  status?: GraphWorkflowScheduleStatus
  timezone?: string | null
  run_at?: string | null
  interval_minutes?: number | null
  daily_time?: string | null
  max_run_count?: number | null
  run_enqueue_count?: number | null
  failure_policy?: GraphWorkflowScheduleFailurePolicy | null
  input_values?: Record<string, unknown> | null
  expected_revision?: number
  expected_graph_version?: number
}) {
  return requestApiData<CreateEnvelope>(`/api/graph-workflows/schedules/${scheduleId}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** Pause one workflow autorun schedule. */
export async function pauseGraphWorkflowSchedule(scheduleId: number, expected?: { expected_revision?: number; expected_graph_version?: number }) {
  return requestApiData<{ message: string }>(`/api/graph-workflows/schedules/${scheduleId}/pause`, {
    method: 'POST',
    ...(expected ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(expected) } : {}),
  })
}

/** Resume one workflow autorun schedule after review. */
export async function resumeGraphWorkflowSchedule(scheduleId: number, expected?: { expected_revision?: number; expected_graph_version?: number }) {
  return requestApiData<{ message: string }>(`/api/graph-workflows/schedules/${scheduleId}/resume`, {
    method: 'POST',
    ...(expected ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(expected) } : {}),
  })
}

/** Enqueue one or more immediate runs from a saved schedule definition. */
export async function runGraphWorkflowScheduleNow(scheduleId: number, enqueueCount = 1) {
  return requestApiData<{
    executionId: number | null
    status: GraphExecutionStatus
    message: string
    enqueue?: GraphWorkflowScheduleEnqueueResult
  }>(`/api/graph-workflows/schedules/${scheduleId}/run-now`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ enqueue_count: enqueueCount }),
  })
}

/** Delete one workflow autorun schedule. */
export async function deleteGraphWorkflowSchedule(scheduleId: number) {
  return requestApiData<{ message: string }>(`/api/graph-workflows/schedules/${scheduleId}`, {
    method: 'DELETE',
  })
}

/**
 * Load the reservation-tab snapshot (WF-2).
 * 예약 탭 폴링이 워크플로우 그래프 전체를 다시 받지 않도록, 서버가 라벨/일정/실행만 담아 돌려준다.
 */
export async function getGraphWorkflowReservations() {
  return requestApiData<GraphWorkflowReservationContentRecord>('/api/graph-workflows/reservations')
}

/** A run's result that is a library image: its runner sees it without reading the library. */
export function graphRunMediaUrl(executionId: number, compositeHash: string) {
  return buildApiUrl(`/api/graph-workflows/executions/${executionId}/media/${encodeURIComponent(compositeHash)}`)
}

/** The file itself, which a video plays from (the address above answers with its poster frame). */
export function graphRunMediaFileUrl(executionId: number, compositeHash: string) {
  return buildApiUrl(`/api/graph-workflows/executions/${executionId}/media/${encodeURIComponent(compositeHash)}/file`)
}

export function graphRunAudioUrl(executionId: number, candidateId: string) {
  return buildApiUrl(`/api/graph-workflows/executions/${executionId}/audio/${encodeURIComponent(candidateId)}`)
}

export const GRAPH_WORKFLOW_COVERS_QUERY_KEY = ['graph-workflow-covers'] as const

/** Each workflow's newest library image result: workflow id → thumbnail address (workflows without one are left out). */
export async function getGraphWorkflowCovers() {
  return requestApiData<Record<string, string>>('/api/graph-workflows/covers')
}

/** Whole-workflow run counts returned beside one page of the execution list. */
export interface GraphExecutionListMeta {
  total: number
  queued_count: number
  running_count: number
  limit: number
  offset: number
  has_more: boolean
}

export interface GraphExecutionListPage {
  executions: GraphExecutionRecord[]
  meta: GraphExecutionListMeta
}

/** List recent executions for a saved graph workflow, newest first, with whole-workflow counts. */
export async function getGraphWorkflowExecutions(workflowId: number, options: { limit?: number; offset?: number; signal?: AbortSignal } = {}): Promise<GraphExecutionListPage> {
  const searchParams = new URLSearchParams()
  if (options.limit !== undefined) {
    searchParams.set('limit', String(options.limit))
  }
  if (options.offset !== undefined) {
    searchParams.set('offset', String(options.offset))
  }
  const query = searchParams.toString()
  const payload = await requestJson<{ success: boolean; data: GraphExecutionRecord[]; meta?: GraphExecutionListMeta; error?: string }>(
    `/api/graph-workflows/${workflowId}/executions${query ? `?${query}` : ''}`,
    { signal: options.signal },
  )
  if (!payload.success) {
    throw new Error(payload.error || 'Request failed')
  }

  const executions = payload.data ?? []
  return {
    executions,
    meta: payload.meta ?? {
      total: executions.length,
      queued_count: executions.filter((execution) => execution.status === 'queued').length,
      running_count: executions.filter((execution) => execution.status === 'running').length,
      limit: executions.length,
      offset: 0,
      has_more: false,
    },
  }
}

/** Node states of one run, from server memory: empty for runs older than the kept window or from before a restart. */
export interface GraphExecutionProgress {
  execution: Pick<GraphExecutionRecord, 'execution_plan'>
  nodes: Record<string, GraphNodeRunState>
}

export function getGraphExecutionProgress(executionId: number, signal?: AbortSignal) {
  return requestApiData<GraphExecutionProgress>(`/api/graph-workflows/executions/${executionId}/progress`, { signal })
}

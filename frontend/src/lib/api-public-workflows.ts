import { requestJson } from './api-image-generation-request'
import { appendDirectoryListingParams, type DirectoryListingParams, type DirectoryPage } from './api-directory-listing'
import { requestApiData } from './api-request'
import type { GenerationHistoryRecord, PublicComfyWorkflow, PublicGraphWorkflow, PublicWorkflow, WorkflowArtifactListing } from './api-image-generation-types'
import type { GraphExecutionStatus } from './api-module-graph-types'

interface PublicWorkflowListResponse {
  success: boolean
  data: Array<PublicComfyWorkflow | Omit<PublicGraphWorkflow, 'workflow'>>
}

interface PublicWorkflowDetailResponse {
  success: boolean
  data: PublicWorkflow
}

interface PublicWorkflowHistoryResponse {
  success: boolean
  records: GenerationHistoryRecord[]
  total: number
}

interface PublicWorkflowArtifactsResponse {
  success: boolean
  data: WorkflowArtifactListing
}

interface PublicWorkflowQueueResponse {
  success: boolean
  message: string
  record?: {
    id: number
  } | null
  records?: Array<{
    id: number
  } | null>
  enqueued_count?: number
}

interface PublicWorkflowCleanupResponse {
  success: boolean
  message: string
  deleted: number
}

export async function getPublicGenerationWorkflows() {
  const response = await requestJson<PublicWorkflowListResponse>('/api/public-workflows')
  return response.data
}

export async function getPublicWorkflow(publicSlug: string) {
  const response = await requestJson<PublicWorkflowDetailResponse>(`/api/public-workflows/${encodeURIComponent(publicSlug)}`)
  return response.data
}

export function getPublicGenerationWorkflowArtifacts(publicSlug: string, path: string, params: DirectoryListingParams): Promise<WorkflowArtifactListing & DirectoryPage>
export function getPublicGenerationWorkflowArtifacts(publicSlug: string, path?: string): Promise<WorkflowArtifactListing>
export async function getPublicGenerationWorkflowArtifacts(publicSlug: string, path?: string, params?: DirectoryListingParams) {
  const searchParams = new URLSearchParams()
  if (path) {
    searchParams.set('path', path)
  }
  if (params) appendDirectoryListingParams(searchParams, params)

  const suffix = searchParams.size > 0 ? `?${searchParams.toString()}` : ''
  const response = await requestJson<PublicWorkflowArtifactsResponse & { data: WorkflowArtifactListing & DirectoryPage }>(`/api/public-workflows/${encodeURIComponent(publicSlug)}/artifacts${suffix}`)
  return response.data
}

export async function getPublicGenerationWorkflowHistory(publicSlug: string, params?: { limit?: number; offset?: number }) {
  const searchParams = new URLSearchParams()
  if (params?.limit !== undefined) {
    searchParams.set('limit', String(params.limit))
  }
  if (params?.offset !== undefined) {
    searchParams.set('offset', String(params.offset))
  }

  const suffix = searchParams.size > 0 ? `?${searchParams.toString()}` : ''
  return requestJson<PublicWorkflowHistoryResponse>(`/api/public-workflows/${encodeURIComponent(publicSlug)}/history${suffix}`)
}

export async function queuePublicGenerationWorkflowJob(publicSlug: string, payload: {
  request_payload: Record<string, unknown>
  request_summary?: string | null
  /** Group path for the results; needs the edit right. */
  requested_group_path?: string
  enqueue_count?: number
}) {
  return requestJson<PublicWorkflowQueueResponse>(`/api/public-workflows/${encodeURIComponent(publicSlug)}/queue`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** Queue runs of a published node workflow. */
export async function runPublicGraphWorkflow(publicSlug: string, payload: { input_values: Record<string, unknown>; output_group_path?: string; file_name?: string; count?: number }) {
  return requestApiData<{ executionId: number; status: GraphExecutionStatus; executionIds: number[] }>(`/api/public-workflows/${encodeURIComponent(publicSlug)}/run`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
}

/** Remove the requester's failed public-workflow history rows; `dryRun` only counts them. */
export async function cleanupPublicGenerationWorkflowFailedHistory(publicSlug: string, options: { dryRun?: boolean } = {}) {
  const suffix = options.dryRun ? '?dry_run=true' : ''
  return requestJson<PublicWorkflowCleanupResponse>(`/api/public-workflows/${encodeURIComponent(publicSlug)}/cleanup-failed${suffix}`, {
    method: 'POST',
  })
}

/** Clear only the current requester's public-workflow history while preserving media. */
export async function clearPublicGenerationWorkflowHistory(publicSlug: string) {
  return requestJson<PublicWorkflowCleanupResponse>(`/api/public-workflows/${encodeURIComponent(publicSlug)}/history`, {
    method: 'DELETE',
  })
}

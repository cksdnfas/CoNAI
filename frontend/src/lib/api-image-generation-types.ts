import type { GraphWorkflowRecord } from './api-module-graph-types'
import type { GenerationQueueJobStatus, GenerationQueueLiveProgress, GenerationQueueProviderSubmitState, NaiCharacterReference, NaiCharacterReferenceType, ServiceType, WorkflowFieldRole, WorkflowNodeNumericBounds } from '@conai/shared'

export type GenerationServiceType = ServiceType
export type { GenerationQueueJobStatus, GenerationQueueLiveProgress, GenerationQueueProgressPhase, GenerationQueueProviderSubmitState } from '@conai/shared'

export interface GenerationQueueJobRecord {
  id: number
  service_type: GenerationServiceType
  status: GenerationQueueJobStatus
  priority: number
  requested_by_account_id?: number | null
  requested_by_username?: string | null
  requested_by_account_type?: 'admin' | 'guest' | null
  workflow_id?: number | null
  workflow_name?: string | null
  workflow_deleted?: number | boolean
  requested_group_id?: number | null
  requested_server_id?: number | null
  requested_server_tag?: string | null
  assigned_server_id?: number | null
  provider_job_id?: string | null
  request_summary?: string | null
  failure_code?: string | null
  failure_message?: string | null
  cancel_requested: number
  cancel_requested_at?: string | null
  cancel_origin?: 'user' | 'graph' | 'system' | 'reconcile' | null
  provider_submit_state?: GenerationQueueProviderSubmitState
  provider_submit_started_at?: string | null
  provider_cancel_state?: string | null
  submit_attempt_count?: number
  queued_at: string
  started_at?: string | null
  completed_at?: string | null
  created_date: string
  updated_date: string
  queue_position?: number | null
  queue_position_scope?: 'service' | 'server' | 'tag' | 'auto' | null
  queue_position_server_id?: number | null
  queue_position_server_tag?: string | null
  estimated_start_at?: string | null
  estimated_wait_seconds?: number | null
  estimated_total_seconds?: number | null
  estimated_duration_seconds?: number | null
  live_progress?: GenerationQueueLiveProgress | null
  is_mine?: boolean
}

export interface CreateGenerationQueueJobPayload {
  service_type: GenerationServiceType
  priority?: number
  workflow_id?: number | null
  workflow_name?: string | null
  requested_group_id?: number | null
  /** 'Project/Effects' 같은 그룹 경로. 없는 그룹은 서버가 만든다. requested_group_id 와 함께 쓸 수 없다. */
  requested_group_path?: string | null
  requested_server_id?: number | null
  requested_server_tag?: string | null
  request_payload: Record<string, unknown>
  request_summary?: string | null
  /** Expand one request into N identical jobs server-side (1-32). Avoids re-uploading base64 inputs per copy. */
  enqueue_count?: number
}

export interface CodexGenerationStatus {
  installed: boolean
  authenticated: boolean
  available: boolean
  authMode: string | null
  command: string
  rawOutput: string
  message: string
  exitCode: number | null
}

/** Installed vs npm-latest Codex CLI version (admin only). */
export interface CodexCliVersionInfo {
  current: string | null
  latest: string | null
  updateAvailable: boolean
  updating: boolean
  installTarget: 'prefix' | 'global'
  message: string | null
}

/** Server-side `codex login --device-auth` progress (admin only). */
export interface CodexDeviceLoginState {
  status: 'idle' | 'starting' | 'pending' | 'succeeded' | 'failed' | 'cancelled'
  verificationUrl: string | null
  userCode: string | null
  expiresAt: string | null
  message: string | null
}

export interface GenerationHistoryRecord {
  id: number
  service_type: GenerationServiceType
  generation_status: 'pending' | 'processing' | 'completed' | 'failed'
  queue_status?: GenerationQueueJobStatus | null
  queue_cancel_requested?: number | null
  provider_job_id?: string | null
  /** Queue timing for the generation log (server timestamps). */
  queue_queued_at?: string | null
  queue_started_at?: string | null
  queue_completed_at?: string | null
  /** 1 for a first run; a retry carries its source's number + 1. */
  queue_attempt_number?: number | null
  /** JSON {phase, node_id?, node_label?}: where a failed job stopped. */
  queue_failure_stage?: string | null

  // Core result-index / operations fields
  workflow_id?: number | null
  workflow_name?: string | null
  workflow_deleted?: number | boolean
  queue_job_id?: number | null
  /** A graph workflow run's failure row: it has no image and no queue job. */
  graph_workflow_id?: number | null
  graph_execution_id?: number | null
  requested_by_account_id?: number | null
  requested_by_account_type?: 'admin' | 'guest' | null
  server_id?: number | null
  requested_server_id?: number | null
  requested_server_name?: string | null
  requested_server_tag?: string | null
  assigned_server_id?: number | null
  assigned_server_name?: string | null
  nai_model?: string | null
  error_message?: string | null
  composite_hash?: string | null
  postprocess_status?: string | null
  actual_composite_hash?: string | null
  created_at?: string | null
  completed_at?: string | null

  // Main-DB resolved display fields
  actual_width?: number | null
  actual_height?: number | null
  actual_mime_type?: string | null
  actual_file_name?: string | null
  result_file_status?: 'active' | 'missing' | 'deleted' | null
  rating_score?: number | null

  // Detail/compat-only legacy fields
  width?: number | null
  height?: number | null
  original_path?: string | null

  // Legacy compatibility fields, not preferred for result-focused history UI
  nai_sampler?: string | null
  nai_seed?: number | null
  nai_steps?: number | null
  nai_scale?: number | null
  positive_prompt?: string | null
  negative_prompt?: string | null
  actual_thumbnail_path?: string | null

  /** Sounds a ComfyUI run saved, with or without a picture (audio workspace candidates of its queue job). */
  audio_results?: GenerationHistoryAudioResult[]
  /** Bundle name a MiniMax H3 RefMod export run saved on the ComfyUI server (such a run has no picture). */
  refmod_name?: string | null
}

export interface GenerationHistoryAudioResult {
  id: string
  name: string
  file_hash: string
  mime_type: string
  duration: number | null
  group_id: string
}

export interface WorkflowMarkedField {
  id: string
  label: string
  description?: string
  jsonPath: string
  source_node_id?: string
  source_node_title?: string
  /** audio / video: the value is an uploaded workflow input (WorkflowInputAssetRef), sent to ComfyUI's input folder at run time. */
  type: 'text' | 'number' | 'select' | 'textarea' | 'image' | 'audio' | 'video' | 'node'
  default_collapsed?: boolean
  /** A fixed value: never shown or sent by a generation form; runs with default_value (text/textarea/number/select only). */
  hidden?: boolean
  /**
   * Pictures come from a plain file upload only. An image field defaults to the full picker (true narrows it); a
   * SnapRef or Director node field defaults to plain upload (false opens the in-app picker).
   */
  simple_upload_only?: boolean
  default_value?: string | number | boolean | Record<string, unknown> | null
  placeholder?: string
  dropdown_list_name?: string
  model_preview_folder?: string
  options?: string[]
  required?: boolean
  min?: number
  max?: number
  step?: number
  node_class_type?: string
  /** Field role (@conai/shared workflowFieldRole); absent = inferred by each feature, 'custom' = never inferred or seed-rolled. */
  role?: WorkflowFieldRole
  node_editor?: 'power_lora_loader_rgthree' | 'minimax_h3_director_dasiwa' | 'snapref_simple'
  node_visible_fields?: string[]
  node_hidden_controls?: string[]
  node_numeric_bounds?: WorkflowNodeNumericBounds
  node_items?: Array<{
    key: string
    label: string
    lora?: string
  }>
}

export type { WorkflowNodeNumericBound, WorkflowNodeNumericBounds } from '@conai/shared'

export type WorkflowResultViewMode = 'history' | 'artifact_explorer'
export type WorkflowArtifactDirectoryMode = 'shared' | 'per_run'
/** image = library media; audio = audio workspace orders only (hidden from the image generation lists). */
export type WorkflowKind = 'image' | 'audio'

/** 등급(권한 그룹 key)별 회원 1인당 동시 대기열 제한. 항목이 없는 등급은 무제한. */
export type WorkflowRoleQueueLimits = Record<string, number>

export interface GenerationWorkflow {
  id: number
  name: string
  description?: string
  api_endpoint: string
  is_active: boolean
  is_public_page?: boolean
  public_slug?: string | null
  public_queue_max_count?: number | null
  public_queue_role_limits?: WorkflowRoleQueueLimits | null
  result_view_mode: WorkflowResultViewMode
  artifact_root_path?: string | null
  artifact_directory_mode: WorkflowArtifactDirectoryMode
  kind?: WorkflowKind
  color: string
  marked_fields: WorkflowMarkedField[]
}

export interface GenerationWorkflowDetail extends GenerationWorkflow {
  assistant_revision?: string
  /** Empty for someone who may only run the workflow. */
  workflow_json: string
  /** The graph saves a RefMod. */
  refmod_export: boolean
}

export type ComfyUIBackendType = 'comfyui' | 'modal'

export interface ComfyUIServer {
  id: number
  name: string
  endpoint: string
  backend_type: ComfyUIBackendType
  capacity: number
  description?: string
  routing_tags?: string[]
  is_active: boolean
  is_default: boolean
}

export interface CustomDropdownList {
  id: number
  name: string
  description?: string | null
  items: string[]
  is_auto_collected: boolean
  source_path?: string | null
  created_date?: string
  updated_date?: string
}

export interface CreateComfyUIServerPayload {
  name: string
  endpoint: string
  backend_type?: ComfyUIBackendType
  capacity?: number
  description?: string
  routing_tags?: string[]
  is_active?: boolean
  is_default?: boolean
}

export interface UpdateComfyUIServerPayload {
  name?: string
  endpoint?: string
  backend_type?: ComfyUIBackendType
  capacity?: number
  description?: string
  routing_tags?: string[]
  is_active?: boolean
  is_default?: boolean
}

export interface ComfyUIServerConnectionStatus {
  server_id: number
  server_name: string
  endpoint: string
  backend_type?: ComfyUIBackendType
  capacity?: number
  available_count?: number
  is_connected: boolean
  response_time?: number
  error_message?: string
  is_idle?: boolean
  pending_count?: number
  running_count?: number
  observed_at?: string
}

export interface NAIUserData {
  connected: boolean
  reason?: 'missing_token' | 'invalid_token'
  subscription: {
    tier: number
    active: boolean
    tierName: string
  }
  anlasBalance: number
  opusRemainingPercent: number | null
  opusExtraPercent?: number | null
}

export interface NAICostEstimate {
  estimatedCost: number
  maxSamples: number
  canAfford: boolean
  isOpusFree: boolean
  breakdown: {
    baseCost: number
    smeaMultiplier: number
    samplesMultiplier: number
  }
}

export interface NAILoginResponse {
  accessToken: string
  expiresAt: string
}

export interface NAIImageGenerationPayload {
  prompt: string
  imageSaveOptions?: GenerationImageSaveOptions
  negative_prompt?: string
  model?: string
  action?: 'generate' | 'img2img' | 'infill'
  width?: number
  height?: number
  steps?: number
  scale?: number
  sampler?: string
  noise_schedule?: string
  n_samples?: number
  seed?: number
  use_coords?: boolean
  variety_plus?: boolean
  transparent_background?: boolean
  image?: string
  mask?: string
  strength?: number
  noise?: number
  add_original_image?: boolean
  characters?: Array<{
    prompt: string
    uc?: string
    center_x?: number
    center_y?: number
  }>
  vibes?: Array<{
    encoded: string
    strength?: number
    information_extracted?: number
  }>
  character_refs?: NaiCharacterReference[]
}

export interface NAIImageGenerationResponse {
  historyIds: number[]
  count: number
  metadata: {
    prompt: string
    negative_prompt?: string
    seed?: number
    resolution: string
    steps?: number
    scale?: number
    sampler?: string
    scheduler?: string
    model?: string
  }
}

export interface NAIEncodeVibePayload {
  image: string
  model?: string
  information_extracted?: number
}

export interface NAIEncodeVibeResponse {
  encoded: string
}

export interface NAIUpscalePayload {
  image: string
  scale?: number
}

export interface NAIUpscaleResponse {
  image: string
  filename: string
  sourceBytes: number
}

export interface StoredNaiVibeAsset {
  id: string
  label: string
  description?: string | null
  model: string
  image_data_url?: string
  image_url?: string
  thumbnail_url?: string
  encoded?: string
  strength: number
  information_extracted: number
  created_date: string
}

export interface StoredNaiCharacterReferenceAsset {
  id: string
  label: string
  description?: string | null
  image_data_url?: string
  image_url?: string
  thumbnail_url?: string
  type: NaiCharacterReferenceType
  strength: number
  fidelity: number
  prefer_same_outfit?: boolean
  created_date: string
  has_letterbox: boolean
}

export interface SaveBrowserImageRecord {
  id: string
  relative_path: string
  file_name: string
  url: string
  mime_type: string
  file_size: number
  modified_at: string
}

export interface ComfyUIImageFieldValue {
  fileName: string
  dataUrl: string
}

export interface GenerationImageSaveOptions {
  format?: 'original' | 'png' | 'jpeg' | 'webp'
  quality?: number
  resizeEnabled?: boolean
  maxPixels?: number
  /** Stored name typed on the generation screen (no extension); the server keeps it unique in the folder. */
  fileName?: string
}

export interface ComfyUIGenerationPayload {
  prompt_data: Record<string, string | number | Record<string, unknown> | ComfyUIImageFieldValue>
  server_id?: number
  imageSaveOptions?: GenerationImageSaveOptions
}

export interface ComfyUIGenerationResponse {
  success: boolean
  data: {
    history_id?: number
    status: 'pending' | 'processing' | 'completed' | 'failed'
    message: string
  }
}

/** A workflow with a public page, of either kind. */
interface PublicWorkflowBase {
  id: number
  name: string
  description?: string | null
  public_slug?: string | null
  public_queue_max_count?: number | null
  /** 조회한 회원의 등급에 걸린 동시 대기열 한도(없으면 null). */
  viewer_queue_role_limit?: number | null
  /** 조회 시점에 그 회원이 이 워크플로우에 갖고 있던 활성 대기열 수. */
  viewer_queue_role_active?: number | null
  /** 한도가 적용된 등급의 표시 이름. */
  viewer_queue_role_label?: string | null
}

export interface PublicComfyWorkflow extends PublicWorkflowBase {
  engine: 'comfyui'
  color: string
  is_active: boolean
  is_public_page: boolean
  result_view_mode: WorkflowResultViewMode
  artifact_directory_mode: WorkflowArtifactDirectoryMode
  marked_fields: WorkflowMarkedField[]
}

export interface PublicGraphWorkflow extends PublicWorkflowBase {
  engine: 'graph'
  /** Its run inputs, never its nodes. */
  workflow: GraphWorkflowRecord
}

export type PublicWorkflow = PublicComfyWorkflow | PublicGraphWorkflow

export interface CreateGenerationWorkflowPayload {
  name: string
  description?: string
  workflow_json: string
  marked_fields?: WorkflowMarkedField[]
  api_endpoint?: string
  is_active?: boolean
  is_public_page?: boolean
  public_slug?: string | null
  public_queue_max_count?: number | null
  public_queue_role_limits?: WorkflowRoleQueueLimits | null
  result_view_mode?: WorkflowResultViewMode
  artifact_root_path?: string | null
  artifact_directory_mode?: WorkflowArtifactDirectoryMode
  kind?: WorkflowKind
  color?: string
}

export interface WorkflowArtifactEntry {
  name: string
  relativePath: string
  kind: 'directory' | 'file'
  size: number
  modifiedAt: string
  mimeType: string | null
  fileUrl?: string
  downloadUrl?: string
  thumbnailUrl?: string
}

export interface WorkflowArtifactListing {
  workflowId: number
  resultViewMode: WorkflowResultViewMode
  artifactDirectoryMode: WorkflowArtifactDirectoryMode
  relativePath: string
  entries: WorkflowArtifactEntry[]
}

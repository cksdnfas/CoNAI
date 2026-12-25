/**
 * 모듈 그래프 와이어 계약 중 백엔드와 프론트엔드가 똑같이 쓰는 모양.
 * 저장 형식이 갈리는 레코드(ModuleDefinitionRecord, GraphWorkflowRecord, GraphExecutionRecord)는 각 쪽에 남는다.
 */

export interface WorkflowNodeNumericBound {
  min?: number
  max?: number
}

export type WorkflowNodeNumericBounds = Record<string, WorkflowNodeNumericBound>

export type ModuleEngineType = 'nai' | 'codex' | 'comfyui' | 'system' | 'custom_js'

export type ModuleAuthoringSource = 'nai_form_snapshot' | 'codex_form_snapshot' | 'comfyui_workflow_wrap' | 'manual' | 'custom_node_fs'

export type ModulePortDirection = 'input' | 'output'

export type ModulePortDataType = 'image' | 'video' | 'audio' | 'mask' | 'prompt' | 'text' | 'number' | 'boolean' | 'json' | 'any'

export type ModuleSelectOption = string | { value: string; label: string }

export type GraphExecutionStatus = 'draft' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type GraphExecutionTriggerType = 'manual' | 'schedule'

export type GraphWorkflowScheduleType = 'once' | 'interval' | 'daily'

export type GraphWorkflowScheduleStatus = 'active' | 'paused' | 'error_stopped' | 'overlap_stopped' | 'completed'

export type GraphWorkflowScheduleFailurePolicy = 'stop' | 'continue'

/** Stored schedule fields and optional response decorations shared by the API and UI. */
export interface GraphWorkflowScheduleRecord {
  id: number
  revision: number
  graph_workflow_id: number
  workflow_version?: number | null
  name: string
  schedule_type: GraphWorkflowScheduleType
  status: GraphWorkflowScheduleStatus
  timezone?: string | null
  run_at?: string | null
  interval_minutes?: number | null
  daily_time?: string | null
  max_run_count?: number | null
  run_enqueue_count?: number | null
  failure_policy?: GraphWorkflowScheduleFailurePolicy | null
  input_values?: string | null
  confirmed_graph_version?: number | null
  confirmed_input_signature?: string | null
  stop_reason_code?: string | null
  stop_reason_message?: string | null
  last_execution_id?: number | null
  next_run_at?: string | null
  last_enqueued_at?: string | null
  run_as_account_id?: number | null
  run_as_account_name?: string | null
  completed_run_count?: number
  queued_run_count?: number
  running_run_count?: number
  failed_run_count?: number
  reserved_run_count?: number
  remaining_run_count?: number | null
  created_date: string
  updated_date: string
}

/** Read-only schedule rows for the queue popup. Stored inputs and execution outputs stay on the server. */
export interface GraphWorkflowSchedulePreviewPage {
  items: Array<GraphWorkflowScheduleRecord & { workflow_name: string | null }>
  hasMore: boolean
}

export interface ModulePortDefinition {
  key: string
  label: string
  direction: ModulePortDirection
  data_type: ModulePortDataType
  description?: string
  required?: boolean
  multiple?: boolean
  default_value?: unknown
  ui_hint?: string
  source_path?: string
  node_binding?: {
    node_editor: 'minimax_h3_director_dasiwa'
    field_key: string
    input_key: string
    active_modes?: string[]
  }
}

export interface ModuleUiFieldDefinition {
  key: string
  label: string
  data_type: ModulePortDataType | 'select'
  description?: string
  default_value?: unknown
  options?: ModuleSelectOption[]
  dropdown_list_name?: string
  min?: number
  max?: number
  /** Amount one ◀ ▶ press, arrow key or scrub notch moves a number (default 1). */
  step?: number
  placeholder?: string
  ui_hint?: string
  node_editor?: 'power_lora_loader_rgthree' | 'minimax_h3_director_dasiwa' | 'snapref_simple'
  node_visible_fields?: string[]
  node_hidden_controls?: string[]
  node_numeric_bounds?: WorkflowNodeNumericBounds
  node_items?: Array<{
    key: string
    label: string
    lora?: string
  }>
  /** Pick the value from a live list (model rows, chat profiles, presets…) served by GET /api/graph-workflows/node-options/:source. */
  options_source?: string
  /** A select that also takes a typed value outside `options` (an image size as WIDTHxHEIGHT); the node checks it when it runs. */
  allow_custom_value?: boolean
  /** A new node starts on this entry of `options_source`: `first` (lists put the newest first) or the list's `default`. */
  initial_option?: 'first' | 'default'
  /** The editor shows the field only while field `key` (its default while unset) holds one of `values`, or a link feeds either; runs ignore it. */
  visible_when?: { key: string; values: string[] }
}

export interface GraphWorkflowNode {
  id: string
  module_id: number
  label?: string
  disabled?: boolean
  position: {
    x: number
    y: number
  }
  input_values?: Record<string, unknown>
}

export interface GraphWorkflowEdge {
  id: string
  source_node_id: string
  source_port_key: string
  target_node_id: string
  target_port_key: string
}

export interface GraphWorkflowExposedInput {
  id: string
  node_id: string
  port_key: string
  label: string
  data_type: ModulePortDataType
  ui_data_type?: ModulePortDataType | 'select'
  description?: string
  required?: boolean
  placeholder?: string
  default_value?: unknown
  options?: string[]
  /** The picker of the port the input feeds (a character list for `profile_id`), copied when the workflow is saved. */
  options_source?: string
  /** The field's `allow_custom_value`, copied when saved: the run accepts values outside `options`. */
  allow_custom_value?: boolean
  /** Special input hint of the port the input feeds (e.g. 'group_path'), copied when saved. */
  ui_hint?: string
  min?: number
  max?: number
  step?: number
  module_id?: number
  module_name?: string
}

export interface GraphWorkflowMetadata {
  exposed_inputs?: GraphWorkflowExposedInput[]
}

export interface GraphWorkflowDocument {
  nodes: GraphWorkflowNode[]
  edges: GraphWorkflowEdge[]
  viewport?: {
    x: number
    y: number
    zoom: number
  }
  metadata?: GraphWorkflowMetadata
}

/** A workflow's public page, with the same meaning as a ComfyUI workflow's. */
export interface GraphWorkflowPublicPage {
  is_public_page: boolean
  public_slug: string | null
  public_queue_max_count: number | null
  /** Role key → runs one member may have active at once (missing: unlimited, 0: not allowed). */
  public_queue_role_limits: Record<string, number> | null
}

/**
 * List projection for saved graph workflows.
 *
 * WF-1: 목록 응답은 그래프 문서를 절대 담지 않는다. 전체 그래프는 `GET /api/graph-workflows/:id`
 * 한 곳에서만 내려간다. 노드/엣지/최종결과 개수는 SQL(`json_array_length`, `json_each`)로 계산해
 * 요청 경로에서 JSON.parse 가 돌지 않게 한다.
 */
export interface GraphWorkflowSummaryRecord {
  id: number
  name: string
  description?: string | null
  folder_id?: number | null
  version: number
  is_active: boolean
  created_date: string
  updated_date: string
  node_count: number
  edge_count: number
  final_result_node_count: number
}

/** Name-only projection used by reservation/header surfaces that just label a workflow id. */
export interface GraphWorkflowNameRecord {
  id: number
  name: string
}

export interface GraphWorkflowFolderRecord {
  id: number
  name: string
  description?: string | null
  parent_id?: number | null
  created_date: string
  updated_date: string
}

export interface GraphWorkflowVersionSummaryRecord {
  id: number
  workflow_id: number
  version: number
  changelog?: string | null
  created_date: string
  node_count: number
  edge_count: number
  exposed_input_count: number
  previous_version?: number | null
  node_delta: number
  edge_delta: number
  exposed_input_delta: number
}

/**
 * What one final-result node of a run produced; a run keeps only these (`graph_executions.outputs`).
 * Media lives in the library (`composite_hash`), other values are stored inline, and `error` says why nothing was kept.
 */
export interface GraphExecutionOutput {
  /** The final-result node. */
  node_id: string
  source_node_id: string
  source_port_key: string
  type: ModulePortDataType | 'file'
  composite_hash?: string | null
  history_id?: number | null
  /** The library group the result was actually assigned to; absent when none. */
  group_id?: number | null
  group_path?: string | null
  /** A sound result: its candidate in the audio library. */
  audio_candidate_id?: string | null
  /** That sound as the history's audio rows show it, added when the run is read; null once it is deleted. */
  audio?: { name: string; file_hash: string; duration: number | null; group_id: string } | null
  mime_type?: string | null
  value?: unknown
  error?: string | null
}

/** Where one node of a run stands. Kept in server memory, so only recent runs of the current process have it. */
export type GraphNodeRunState = 'running' | 'completed' | 'failed' | 'skipped' | 'aborted' | 'reused'

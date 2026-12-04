import type { GraphExecutionOutput, GraphExecutionStatus, GraphExecutionTriggerType, GraphWorkflowDocument, GraphWorkflowNameRecord, GraphWorkflowPublicPage, GraphWorkflowScheduleRecord, GraphWorkflowSummaryRecord, ModuleAuthoringSource, ModuleEngineType, ModulePortDefinition, ModuleUiFieldDefinition } from '@conai/shared'

export type {
  GraphExecutionOutput,
  GraphNodeRunState,
  GraphExecutionStatus,
  GraphExecutionTriggerType,
  GraphWorkflowDocument,
  GraphWorkflowEdge,
  GraphWorkflowExposedInput,
  GraphWorkflowFolderRecord,
  GraphWorkflowMetadata,
  GraphWorkflowNameRecord,
  GraphWorkflowNode,
  GraphWorkflowPublicPage,
  GraphWorkflowScheduleFailurePolicy,
  GraphWorkflowScheduleRecord,
  GraphWorkflowScheduleStatus,
  GraphWorkflowScheduleType,
  GraphWorkflowSummaryRecord,
  GraphWorkflowVersionSummaryRecord,
  ModuleAuthoringSource,
  ModuleEngineType,
  ModulePortDataType,
  ModulePortDefinition,
  ModulePortDirection,
  ModuleSelectOption,
  ModuleUiFieldDefinition,
} from '@conai/shared'

export interface ModuleDefinitionRecord {
  id: number
  name: string
  description?: string | null
  engine_type: ModuleEngineType
  authoring_source: ModuleAuthoringSource
  category?: string | null
  source_workflow_id?: number | null
  template_defaults: Record<string, unknown>
  exposed_inputs: ModulePortDefinition[]
  output_ports: ModulePortDefinition[]
  internal_fixed_values?: Record<string, unknown> | null
  ui_schema?: ModuleUiFieldDefinition[] | null
  version: number
  is_active: boolean
  color?: string | null
  external_key?: string | null
  source_path?: string | null
  source_hash?: string | null
  created_date: string
  updated_date: string
}

export interface GraphWorkflowRecord extends GraphWorkflowSummaryRecord, Partial<GraphWorkflowPublicPage> {
  revision: number
  graph: GraphWorkflowDocument
  /** The viewer may only run it: `graph` holds its run inputs, never its nodes. */
  run_only?: boolean
}

export interface GraphWorkflowExportPayload {
  schema: 'conai.graph-workflow.export'
  schema_version: 1
  exported_at: string
  workflow: {
    name: string
    description?: string | null
    graph: GraphWorkflowDocument
    version: number
    is_active: boolean
  }
  module_definitions: Array<Omit<ModuleDefinitionRecord, 'id' | 'created_date' | 'updated_date'> & {
    original_id: number
  }>
}

export interface GraphWorkflowImportResult {
  id: number
  placeholder_module_ids: number[]
  placeholder_module_count: number
  message: string
}

export interface GraphExecutionRecord {
  id: number
  graph_workflow_id: number
  graph_version: number
  status: GraphExecutionStatus
  trigger_type?: GraphExecutionTriggerType
  schedule_id?: number | null
  execution_plan?: string | null
  started_at?: string | null
  completed_at?: string | null
  failed_node_id?: string | null
  error_message?: string | null
  /** What the run's final-result nodes produced. */
  outputs?: GraphExecutionOutput[]
  queue_position?: number | null
  cancel_requested?: boolean
  created_date: string
  updated_date: string
}

/**
 * Reservation-tab payload returned by `GET /api/graph-workflows/reservations` (WF-2).
 *
 * 예약 탭은 워크플로우 이름 라벨과 일정/실행 상태만 필요하다. 그래프 문서·아티팩트 목록은
 * 이 응답에 들어가지 않으므로 2초 폴링 비용이 상수 수준으로 내려간다.
 */
export interface GraphWorkflowReservationContentRecord {
  scope: {
    revision: string
    workflow_count: number
    schedule_count: number
    execution_count: number
  }
  workflows: GraphWorkflowNameRecord[]
  schedules: GraphWorkflowScheduleRecord[]
  executions: GraphExecutionRecord[]
}

export interface CreateNaiModuleFromSnapshotPayload {
  name: string
  description?: string
  category?: string
  color?: string
  snapshot: Record<string, unknown>
  exposed_fields?: Array<string | Partial<ModulePortDefinition> & { key: string }>
  output_ports?: ModulePortDefinition[]
  ui_schema?: ModuleUiFieldDefinition[]
  is_active?: boolean
  target_module_id?: number | null
}

export interface CreateCodexModuleFromSnapshotPayload {
  name: string
  description?: string
  category?: string
  color?: string
  snapshot: Record<string, unknown>
  exposed_fields?: Array<string | Partial<ModulePortDefinition> & { key: string }>
  output_ports?: ModulePortDefinition[]
  ui_schema?: ModuleUiFieldDefinition[]
  is_active?: boolean
  target_module_id?: number | null
}

export interface CreateComfyModuleFromWorkflowPayload {
  name?: string
  description?: string
  category?: string
  color?: string
  exposed_field_ids?: string[]
  output_ports?: ModulePortDefinition[]
  ui_schema?: ModuleUiFieldDefinition[]
  is_active?: boolean
  target_module_id?: number | null
}

export interface ApiEnvelope<T> {
  success: boolean
  data: T
  error?: string
}

export interface GraphWorkflowScheduleMaintenanceResult {
  pausedScheduleCount?: number
  deletedScheduleCount?: number
  cancelled: number
  runningCancellationRequested: number
}

export interface GraphWorkflowScheduleEnqueueResult {
  requested_count: number
  enqueued_count: number
  execution_ids: number[]
}

export interface CreateEnvelope {
  id: number
  message: string
  enqueue?: GraphWorkflowScheduleEnqueueResult
}

export interface GraphWorkflowUpdateResult extends CreateEnvelope {
  revision: number
  schedule_maintenance?: GraphWorkflowScheduleMaintenanceResult | null
}

export interface GraphWorkflowDeleteResult {
  message: string
  schedule_maintenance?: GraphWorkflowScheduleMaintenanceResult | null
}

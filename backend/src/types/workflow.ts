/**
 * 워크플로우 데이터베이스 레코드
 */
export type WorkflowResultViewMode = 'history' | 'artifact_explorer';
export type WorkflowArtifactDirectoryMode = 'shared' | 'per_run';
/** What a workflow produces: image-library media, or sounds for the audio workspace (bound and ordered in the audio tab; generation-tab runs also work). */
export type WorkflowKind = 'image' | 'audio';
export const WORKFLOW_KINDS: readonly WorkflowKind[] = ['image', 'audio'];

export function normalizeWorkflowKind(value: unknown): WorkflowKind {
  return value === 'audio' ? 'audio' : 'image';
}

import type { WorkflowNodeNumericBounds } from '@conai/shared';

export type { WorkflowNodeNumericBound, WorkflowNodeNumericBounds } from '@conai/shared';

/**
 * 등급(권한 그룹)별 회원 1인당 동시 대기열 제한.
 * key = auth_permission_groups.group_key, value = 허용 개수(0 = 등록 금지).
 * 항목이 없는 등급은 무제한.
 */
export type WorkflowRoleQueueLimits = Record<string, number>;

export interface WorkflowRecord {
  id: number;
  name: string;
  description?: string;
  workflow_json: string;
  marked_fields?: string; // JSON string: MarkedField[]
  api_endpoint: string;
  is_active: boolean;
  is_public_page: boolean;
  public_slug?: string | null;
  public_queue_max_count?: number | null;
  public_queue_role_limits?: string | null; // JSON string: WorkflowRoleQueueLimits
  result_view_mode: WorkflowResultViewMode;
  artifact_root_path?: string | null;
  artifact_directory_mode: WorkflowArtifactDirectoryMode;
  kind: WorkflowKind;
  color: string;
  created_date: string;
  updated_date: string;
  deleted_at?: string | null;
}

/** 오디오·비디오 필드: 값은 업로드한 파일(workflow input asset)·라이브러리 해시·data URL이고, 실행 전에 ComfyUI input 폴더로 올린다. */
export function isWorkflowMediaFieldType(type: unknown): type is 'audio' | 'video' {
  return type === 'audio' || type === 'video';
}

/** Audio tab roles a marked field can carry (kind = 'audio'); 'custom' keeps a field out of role inference. */
export type AudioWorkflowRole = 'prompt' | 'seconds' | 'seed';
export type AudioWorkflowFieldRole = AudioWorkflowRole | 'custom';

/**
 * 워크플로우 JSON에서 마킹된 필드 정보
 */
export interface MarkedField {
  id: string; // 고유 식별자 (예: "positive_prompt")
  label: string; // 사용자에게 표시될 라벨 (예: "Positive Prompt")
  description?: string; // 필드 사용 가이드 (MCP 및 사용자용)
  jsonPath: string; // JSON 경로 (예: "6.inputs.text")
  source_node_id?: string;
  source_node_title?: string;
  type: 'text' | 'number' | 'select' | 'textarea' | 'image' | 'audio' | 'video' | 'node';
  default_collapsed?: boolean;
  /** 숨김: 생성 화면·입력 스키마·모듈 포트에 내보내지 않고 실행은 항상 default_value로 (text/textarea/number/select만, workflowHiddenFieldPolicy) */
  hidden?: boolean;
  /** 간단 업로드: 이미지 필드는 기본 꺼짐(전체 선택창), SnapRef·Director 노드 필드는 기본 켜짐(false면 앱 내부 선택창 허용) */
  simple_upload_only?: boolean;
  default_value?: any;
  placeholder?: string;
  dropdown_list_name?: string; // 커스텀 드롭다운 목록 이름 (참조)
  options?: string[]; // select 타입인 경우 선택 옵션 (직접 입력 또는 폴백용)
  required?: boolean;
  min?: number; // number 타입인 경우 최소값
  max?: number; // number 타입인 경우 최대값
  step?: number; // number 타입인 경우 증감 단위
  node_class_type?: string;
  /** 오디오 탭 역할(오디오 워크플로 단일 원본). 없으면 자동 추론, 'custom'은 추론 제외 (audioWorkflows) */
  audio_role?: AudioWorkflowFieldRole;
  node_editor?: 'power_lora_loader_rgthree' | 'minimax_h3_director_dasiwa' | 'snapref_simple';
  node_visible_fields?: string[];
  node_hidden_controls?: string[];
  node_numeric_bounds?: WorkflowNodeNumericBounds;
  node_items?: Array<{
    key: string;
    label: string;
    lora?: string;
  }>;
}

/**
 * 워크플로우 생성 데이터
 */
export interface WorkflowCreateData {
  name: string;
  description?: string;
  workflow_json: string;
  marked_fields?: MarkedField[];
  api_endpoint?: string;
  is_active?: boolean;
  is_public_page?: boolean;
  public_slug?: string | null;
  public_queue_max_count?: number | null;
  public_queue_role_limits?: WorkflowRoleQueueLimits | null;
  result_view_mode?: WorkflowResultViewMode;
  artifact_root_path?: string | null;
  artifact_directory_mode?: WorkflowArtifactDirectoryMode;
  kind?: WorkflowKind;
  color?: string;
}

/**
 * 워크플로우 업데이트 데이터
 */
export interface WorkflowUpdateData {
  name?: string;
  description?: string;
  workflow_json?: string;
  marked_fields?: MarkedField[];
  api_endpoint?: string;
  is_active?: boolean;
  is_public_page?: boolean;
  public_slug?: string | null;
  public_queue_max_count?: number | null;
  public_queue_role_limits?: WorkflowRoleQueueLimits | null;
  result_view_mode?: WorkflowResultViewMode;
  artifact_root_path?: string | null;
  artifact_directory_mode?: WorkflowArtifactDirectoryMode;
  kind?: WorkflowKind;
  color?: string;
}

/**
 * 이미지 생성 요청 데이터
 */
export interface GenerationRequest {
  workflow_id: number;
  prompt_data: Record<string, any>; // {field_id: value}
}

/**
 * ComfyUI API 응답 타입
 */
export interface ComfyUIPromptResponse {
  prompt_id: string;
  number: number;
  node_errors?: Record<string, any>;
}

export interface ComfyUIOutputFile {
  filename: string;
  subfolder: string;
  type: string;
  format?: string;
}

export interface ComfyUIHistoryItem {
  prompt: any[];
  outputs: Record<string, {
    images?: ComfyUIOutputFile[];
    gifs?: ComfyUIOutputFile[];
    videos?: ComfyUIOutputFile[];
    files?: ComfyUIOutputFile[];
    /** SaveAudio / SaveAudioAdvanced outputs (audio orders, and generation-tab runs that also make a sound). */
    audio?: ComfyUIOutputFile[];
    dasiwa_refmod_export?: Array<{ name: string; members?: unknown[]; counts?: Record<string, number>; warnings?: unknown[]; message?: string }>;
  }>;
  status: {
    status_str: string;
    completed: boolean;
    messages?: any[];
  };
}

export interface ComfyUIHistoryResponse {
  [promptId: string]: ComfyUIHistoryItem;
}

/**
 * API 응답 타입
 */
export interface WorkflowResponse {
  success: boolean;
  data?: any;
  error?: string;
}

export interface GenerationStatusResponse {
  id: number;
  status: 'pending' | 'processing' | 'completed' | 'failed';
  provider_job_id?: string; // Preferred runtime-owned upstream job id (e.g. ComfyUI prompt id)
  comfyui_prompt_id?: string; // Legacy alias for compatibility
  generated_image_id?: string; // composite_hash (48-character string)
  generated_image?: any; // enriched image record
  error_message?: string;
  execution_time?: number; // Deprecated, not used in api_generation_history
  created_date: string;
}

import type { ChatWorkflowModule, ChatWorkflowOperation, ChatWorkflowSnapshot } from './chatWorkflow'
import type { ChatPageAction, ChatPageData } from './chatPageAction'

/** Only explicitly registered CoNAI form state is shared with a chat. */
export type ChatPageValue = string | number | boolean | string[]

export type ChatPageField = {
  id: string
  label: string
  type: 'text' | 'number' | 'select' | 'boolean'
  value: ChatPageValue
  /** False for visible context that may be read but never changed by a proposal. */
  editable?: false
  /** Editable view control, not an input consumed by commit actions. */
  viewOnly?: true
  min?: number
  max?: number
  integer?: boolean
  multipleOf?: number
  allowEmpty?: boolean
  options?: string[]
  /** What the input does, for the model only (never shown on screen); labels stay short. */
  hint?: string
}

/** Page kinds a chat page link may declare; the snapshot validator reads this same list. */
export const CHAT_PAGE_KINDS = ['page', 'nai', 'codex', 'image_api', 'comfyui', 'comfy_author', 'library', 'prompt_search', 'presets', 'wildcards', 'metadata', 'workflow', 'workflow_runner', 'groups', 'files', 'upload', 'settings', 'page_settings', 'wallpaper', 'image_detail', 'image_editor', 'audio', 'sprite', 'posts', 'extension'] as const

export type ChatPageSnapshot = {
  instanceId: string
  connectionId: string
  path: string
  title: string
  kind: typeof CHAT_PAGE_KINDS[number]
  resourceId: string | null
  fields: ChatPageField[]
  workflow?: ChatWorkflowSnapshot
  revision?: string
  /** Opaque revision of native inputs not represented by the exposed fields (e.g. image bytes). */
  inputRevision?: string
  actions?: ChatPageAction[]
  data?: Record<string, ChatPageData>
  /** The active editor holds unsaved changes; actions that leave it are refused until the person saves or discards. */
  dirty?: true
}

export type ChatPageTarget = Pick<ChatPageSnapshot, 'instanceId' | 'connectionId' | 'path' | 'title' | 'kind' | 'resourceId'>

export type ChatPageChange = {
  fieldId: string
  label: string
  before: ChatPageValue
  value: ChatPageValue
}

export type ChatPageProposal = {
  kind: 'page_fields'
  page: ChatPageTarget
  changes: ChatPageChange[]
  expiresAt: number
  saved?: boolean
}

/** One page operation the chat runs in the connected browser tab (see backend chatPageBridge). A save (`commit`) travels this way only while the person's auto-approve is on, and the tab checks its own toggle before running it. */
export type ChatPageCommand =
  | { type: 'capture' }
  /** A `commit` carries what a review card would: `before` and `revisionScope` let an action-scoped save survive unrelated screen updates (progress, lists). */
  | { type: 'action'; actionId: string; label: string; tier: 'view' | 'draft' | 'direct' | 'commit'; revision?: string; nativeRevision?: string; revisionScope?: 'action'; before?: ChatPageData; arguments: Record<string, ChatPageData> }
  | { type: 'fields'; changes: ChatPageChange[] }
  /** A node-graph transaction already checked against the editor's revision; the editor re-checks it before writing. */
  | { type: 'workflow'; revision: string; operations: ChatWorkflowOperation[]; modules: ChatWorkflowModule[]; label: string }

export type ChatPageCommandEvent = (ChatPageCommand | { type: 'cancel' }) & { commandId: string; connectionId: string; instanceId: string; threadId: number; expiresAt: number; requiresClaim?: true }

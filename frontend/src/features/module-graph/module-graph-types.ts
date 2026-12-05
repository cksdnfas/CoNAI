import type { Edge, Node } from '@xyflow/react'
import type {
  GraphExecutionOutput,
  ModuleDefinitionRecord,
} from '@/lib/api-module-graph'

export type ModuleGraphExecutionStatus = 'idle' | 'running' | 'completed' | 'failed' | 'skipped'

export type ModuleGraphNodeData = {
  module: ModuleDefinitionRecord
  /** The saved module is gone: `module` is a stand-in that keeps the node's values and links through a save. */
  missingModule?: true
  label?: string
  disabled?: boolean
  inputValues: Record<string, unknown>
  executionStatus?: ModuleGraphExecutionStatus
  executionReuseState?: 'reused' | null
  /** A final-result node's outputs from the newest finished run. */
  resultOutputs?: GraphExecutionOutput[]
  connectedInputKeys?: string[]
  connectedOutputKeys?: string[]
}

export type ModuleGraphNode = Node<ModuleGraphNodeData, 'module'>
export type ModuleGraphEdge = Edge

export type WorkflowValidationIssue = {
  id: string
  nodeId?: string
  portKey?: string
  nodeLabel: string
  severity: 'error' | 'warning'
  activationState?: 'definition-missing' | 'missing-required-input' | 'runtime-input-waiting' | 'system-capability-disabled'
  title: string
  detail: string
}

export type ModuleGraphClipboardNode = {
  id: string
  moduleId: number
  position: { x: number; y: number }
  label?: string
  disabled?: boolean
  inputValues: Record<string, unknown>
}

export type ModuleGraphClipboardEdge = {
  source: string
  target: string
  sourceHandle?: string | null
  targetHandle?: string | null
}

export type ModuleGraphClipboardPayload = {
  kind: 'conai/module-graph-selection'
  version: 1
  nodes: ModuleGraphClipboardNode[]
  edges: ModuleGraphClipboardEdge[]
}

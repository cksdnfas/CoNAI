import crypto from 'crypto'
import type { AuthAccountType } from '../../types/authAccount'
import { hydrateMiniMaxDirectorModulePorts } from '../moduleDefinitions/minimaxDirectorPorts'
import { type GraphAbortReason } from './execution-abort'
import { isOptionalRunInputNode } from './validate'
import { normalizeGraphRunInputValues } from './graphRunInputKeys'
export { normalizeOptionalString, parsePositiveIntegerish } from '../../utils/valueNormalization'
export { resolveSystemOperationKey } from './operation-key'
// abort 타입은 leaf 모듈이 원본이다. 노드 엔진이 shared 하나만 import 해도 되도록 여기서 재노출한다.
export { GraphAbortError, type GraphAbortReason, type GraphAbortReasonKind } from './execution-abort'
import {
  type GraphWorkflowDocument,
  type GraphWorkflowEdge,
  type GraphWorkflowExposedInput,
  type GraphWorkflowNode,
  type ModuleDefinitionRecord,
  type ModulePortDefinition,
  type ModulePortDataType,
} from '../../types/moduleGraph'

export type ParsedModuleDefinition = Omit<ModuleDefinitionRecord, 'template_defaults' | 'exposed_inputs' | 'output_ports' | 'internal_fixed_values' | 'ui_schema'> & {
  template_defaults: Record<string, any>
  exposed_inputs: ModulePortDefinition[]
  output_ports: ModulePortDefinition[]
  internal_fixed_values: Record<string, any>
  ui_schema: any[]
}

export type ParsedGraphWorkflow = {
  id: number
  name: string
  version: number
  graph: GraphWorkflowDocument
  /** See GraphWorkflowRecord.saved_by_account_id. */
  savedByAccountId?: number | null
}

export type RuntimeArtifact = {
  type: ModulePortDataType | 'file'
  value: any
  storagePath?: string
  metadata?: Record<string, unknown>
}

export type ExecutionGraphIndex = {
  nodeById: Map<string, GraphWorkflowNode>
  edgesByTarget: Map<string, GraphWorkflowEdge[]>
  edgesBySource: Map<string, GraphWorkflowEdge[]>
}

export type ExecutionContext = {
  executionId: number
  workflow: ParsedGraphWorkflow
  modulesById: Map<number, ParsedModuleDefinition>
  artifactsByNode: Map<string, Record<string, RuntimeArtifact>>
  disabledOutputPorts?: Set<string>
  skippedNodeIds?: Set<string>
  /** 실행 단위 abort 신호. 모든 노드 엔진이 공유한다. */
  signal: AbortSignal
  /** 노드 엔진은 abort 하지 않는다. 스케줄러/레지스트리 전용. */
  abort: (reason: GraphAbortReason) => void
  /** abort 사유(관측용). abort 전에는 null. */
  getAbortReason: () => GraphAbortReason | null
  /** 폴링형 취소 채널. 실행기에서 signal 과 OR 합성되어 하위 호환을 유지한다. */
  shouldCancel?: () => boolean
  graphIndex?: ExecutionGraphIndex
  /** 실행 단위 기본 결과 그룹. 최종 결과 노드의 그룹 경로가 비었을 때 쓴다. */
  outputGroupId?: number | null
  /** The stored-file name typed on the run screen; images the run's nodes generate are saved under it. */
  fileName?: string
  /** The account that started the run (a schedule: the one it runs as); null for MCP keys and while no accounts are configured. */
  requestedByAccountId?: number | null
  requestedByAccountType?: AuthAccountType | null
  /** Ids of the workflows whose call nodes led to this run, outermost first; a run called no other way has none. */
  workflowCallChain?: number[]
}

/** Queue jobs and history rows of a run belong to the account that started it. */
export function graphRunOwner(context: ExecutionContext) {
  return {
    requested_by_account_id: context.requestedByAccountId ?? null,
    requested_by_account_type: context.requestedByAccountType ?? null,
  }
}

/** Build once per execution and reuse node/edge lookup maps for hot-loop graph traversal. */
export function getExecutionGraphIndex(context: ExecutionContext): ExecutionGraphIndex {
  if (context.graphIndex) {
    return context.graphIndex
  }

  const nodeById = new Map(context.workflow.graph.nodes.map((node) => [node.id, node]))
  const edgesByTarget = new Map<string, GraphWorkflowEdge[]>()
  const edgesBySource = new Map<string, GraphWorkflowEdge[]>()

  for (const edge of context.workflow.graph.edges) {
    const targetEdges = edgesByTarget.get(edge.target_node_id)
    if (targetEdges) {
      targetEdges.push(edge)
    } else {
      edgesByTarget.set(edge.target_node_id, [edge])
    }

    const sourceEdges = edgesBySource.get(edge.source_node_id)
    if (sourceEdges) {
      sourceEdges.push(edge)
    } else {
      edgesBySource.set(edge.source_node_id, [edge])
    }
  }

  context.graphIndex = { nodeById, edgesByTarget, edgesBySource }
  return context.graphIndex
}

const GRAPH_EXECUTION_STOPPED_MESSAGE = '__GRAPH_EXECUTION_STOPPED__'

/** Signal an intentional workflow stop requested by a system node. */
export class GraphWorkflowStoppedError extends Error {
  constructor(public readonly reason?: string) {
    super(GRAPH_EXECUTION_STOPPED_MESSAGE)
    this.name = 'GraphWorkflowStoppedError'
  }
}

/** Parse a stored definition column: empty means `fallback`, malformed throws so a corrupt graph fails instead of running empty. */
export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) {
    return fallback
  }

  return JSON.parse(value) as T
}

/** A finite number from a node value; null, blank text and non-numbers read as no value (Number('') would be 0). */
export function normalizeOptionalNumber(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return parsed
    }
  }

  return null
}

/** Decode a stored module definition row into executable shapes. */
export function parseModuleDefinition(record: ModuleDefinitionRecord): ParsedModuleDefinition {
  return hydrateMiniMaxDirectorModulePorts({
    ...record,
    template_defaults: parseJson(record.template_defaults as unknown as string, {}),
    exposed_inputs: parseJson(record.exposed_inputs as unknown as string, []),
    output_ports: parseJson(record.output_ports as unknown as string, []),
    internal_fixed_values: parseJson(record.internal_fixed_values as unknown as string, {}),
    ui_schema: parseJson(record.ui_schema as unknown as string, []),
  })
}

/** Decode a stored graph workflow row into an executable document. */
export function parseGraphWorkflowRecord(record: any): ParsedGraphWorkflow {
  return {
    id: record.id,
    name: record.name,
    version: record.version,
    graph: parseJson(record.graph_json, { nodes: [], edges: [] }),
    savedByAccountId: record.saved_by_account_id ?? null,
  }
}

/** Apply workflow runtime inputs onto node input overrides without mutating stored graph data. */
export function applyWorkflowRuntimeInputs(
  graph: GraphWorkflowDocument,
  exposedInputs: GraphWorkflowExposedInput[],
  suppliedInputValues?: Record<string, unknown>,
) {
  if (!suppliedInputValues || Object.keys(suppliedInputValues).length === 0 || exposedInputs.length === 0) {
    return graph
  }
  // Values stored before an input got its own key (schedules, queued runs) name it by node_id:port_key.
  const runtimeInputValues = normalizeGraphRunInputValues(exposedInputs, suppliedInputValues)

  const overridesByNode = new Map<string, Record<string, unknown>>()

  for (const exposedInput of exposedInputs) {
    if (!(exposedInput.id in runtimeInputValues)) {
      continue
    }

    const value = runtimeInputValues[exposedInput.id]
    const node = graph.nodes.find((candidate) => candidate.id === exposedInput.node_id)
    // An empty value keeps the saved one, unless the input is optional: then it clears it.
    if (value === undefined || ((value === null || value === '') && !(node && isOptionalRunInputNode(node)))) {
      continue
    }

    const currentNodeOverrides = overridesByNode.get(exposedInput.node_id) ?? {}
    currentNodeOverrides[exposedInput.port_key] = value ?? ''
    overridesByNode.set(exposedInput.node_id, currentNodeOverrides)
  }

  if (overridesByNode.size === 0) {
    return graph
  }

  return {
    ...graph,
    nodes: graph.nodes.map((node) => ({
      ...node,
      input_values: {
        ...(node.input_values ?? {}),
        ...(overridesByNode.get(node.id) ?? {}),
      },
    })),
  }
}

/** Build a deterministic JSON string so execution signatures stay stable across key order. */
function buildStableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => buildStableJson(item)).join(',')}]`
  }

  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
      .map(([key, entryValue]) => `${JSON.stringify(key)}:${buildStableJson(entryValue)}`)

    return `{${entries.join(',')}}`
  }

  return JSON.stringify(value)
}

/** Build one hash signature for workflow runtime inputs. */
export function buildRuntimeInputSignature(runtimeInputValues?: Record<string, unknown>) {
  const stableJson = buildStableJson(runtimeInputValues ?? {})
  return crypto.createHash('sha256').update(stableJson).digest('hex')
}

export { normalizeBase64ImageData } from '../../utils/base64ImageData'

/** Convert an image buffer into a data URL for downstream graph nodes. */
export function bufferToDataUrl(buffer: Buffer, mimeType = 'image/png') {
  return `data:${mimeType};base64,${buffer.toString('base64')}`
}

/** Normalize file-name segments for temp artifact writes. */
export function sanitizeFileSegment(value: string) {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_')
}

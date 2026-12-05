import type { GraphWorkflowEdge, GraphWorkflowNode, ModulePortDataType, ModulePortDefinition } from '../types/moduleGraph'

/** The parts of a module definition the graph checks read: the server's parsed module and the editor's record both fit. */
export interface GraphValidationModule {
  exposed_inputs: ModulePortDefinition[]
  output_ports: ModulePortDefinition[]
  ui_schema?: Array<{ key: string; default_value?: unknown; node_editor?: string }> | null
  internal_fixed_values?: Record<string, unknown> | null
  template_defaults?: Record<string, unknown> | null
}

/** What a node's inputs miss beyond each port's own `required`: two that exclude each other, or one of a pair. */
export type GraphInputRule = 'profile-or-setting' | 'room-id' | 'profile-id' | 'choices' | 'text-or-image' | 'reference-or-hash'

export type GraphValidationIssue =
  | { code: 'missing-module'; nodeId: string; moduleId: number }
  | { code: 'missing-node'; edgeId: string }
  | { code: 'missing-port'; edgeId: string; nodeId: string; portKey: string }
  | { code: 'port-type-mismatch'; edgeId: string; nodeId: string; portKey: string; sourceType: ModulePortDataType; targetType: ModulePortDataType }
  | { code: 'single-input-taken'; edgeId: string; nodeId: string; portKey: string }
  | { code: 'cycle' }
  | { code: 'input-rule'; nodeId: string; portKey: string; rule: GraphInputRule }

export type GraphValidationIssueCode = GraphValidationIssue['code']

const DIRECTOR_NODE_EDITOR = 'minimax_h3_director_dasiwa'
const DIRECTOR_MODES = ['T2VA', 'I2VA', 'FL2VA', 'L2VA', 'REF2VA', 'Image Inpaint']

/** Key-value fields whose named rows are input ports of their own (`values.prompt`); the field itself takes no link. */
export const GRAPH_ROW_PORT_FIELDS: Readonly<Record<string, Readonly<Record<string, ModulePortDataType>>>> = {
  'system.random_text_choice': { options: 'any' },
  'system.api_request': { values: 'any', headers: 'text' },
  'system.text_template': { values: 'any' },
  'system.json_build': { values: 'any' },
}

/** How an output feeds an input: text and prompt bridge, and a JSON file reference ({ composite_hash }) names a video or audio file. */
export function getModulePortCompatibility(sourceType?: string | null, targetType?: string | null): 'exact' | 'string-bridge' | 'incompatible' {
  if (!sourceType || !targetType) return 'incompatible'
  if (sourceType === targetType || sourceType === 'any' || targetType === 'any') return 'exact'
  const stringBridge = (sourceType === 'text' && targetType === 'prompt') || (sourceType === 'prompt' && targetType === 'text')
  const mediaReference = sourceType === 'json' && (targetType === 'video' || targetType === 'audio')
  return stringBridge || mediaReference ? 'string-bridge' : 'incompatible'
}

function operationKeyOf(module: GraphValidationModule) {
  const fixed = module.internal_fixed_values?.operation_key
  const key = typeof fixed === 'string' && fixed ? fixed : module.template_defaults?.operation_key
  return typeof key === 'string' && key ? key : null
}

/** Row names of a key-value field: a row list or an object, either one possibly as JSON text. */
function rowNames(value: unknown): string[] {
  if (typeof value === 'string') {
    try {
      return value.trim() ? rowNames(JSON.parse(value)) : []
    } catch {
      return []
    }
  }
  if (Array.isArray(value)) return value.map((entry) => (entry && typeof entry.key === 'string' ? entry.key : ''))
  return value && typeof value === 'object' ? Object.keys(value) : []
}

/** One port per named row the node has now: a removed or renamed row's port is gone. */
export function listGraphRowInputPorts(module: GraphValidationModule, inputValues?: Record<string, unknown>): ModulePortDefinition[] {
  return Object.entries(GRAPH_ROW_PORT_FIELDS[operationKeyOf(module) ?? ''] ?? {}).flatMap(([fieldKey, dataType]) => {
    const parent = module.exposed_inputs.find((port) => port.key === fieldKey)
    if (!parent) return []
    const value = inputValues?.[fieldKey] ?? parent.default_value ?? module.ui_schema?.find((field) => field.key === fieldKey)?.default_value
    return rowNames(value).map((name) => name.trim()).filter(Boolean).map((name) => ({
      ...parent,
      key: `${fieldKey}.${name}`,
      label: name,
      data_type: dataType,
      required: false,
      multiple: false,
      default_value: undefined,
    }))
  })
}

/** A MiniMax Director port takes a link only in the modes its field is set to (FL2VA when unset). */
export function isGraphInputPortActive(module: GraphValidationModule, inputValues: Record<string, unknown> | undefined, port: ModulePortDefinition) {
  const binding = port.node_binding
  if (binding?.node_editor !== DIRECTOR_NODE_EDITOR || !binding.active_modes?.length) return true
  const fieldDefault = module.ui_schema?.find((field) => field.key === binding.field_key)?.default_value
  const modeOf = (value: unknown) => {
    const mode = value && typeof value === 'object' ? (value as { mode?: unknown }).mode : undefined
    return typeof mode === 'string' ? mode : undefined
  }
  const mode = modeOf(inputValues?.[binding.field_key] ?? module.internal_fixed_values?.[binding.field_key] ?? fieldDefault) ?? modeOf(fieldDefault)
  return binding.active_modes.includes(mode && DIRECTOR_MODES.includes(mode) ? mode : 'FL2VA')
}

/** The input port a link lands on: an active declared input or a live row; null for a gone or inactive port. */
export function findGraphInputPort(module: GraphValidationModule, inputValues: Record<string, unknown> | undefined, portKey: string) {
  const direct = module.exposed_inputs.find((port) => port.key === portKey)
  if (direct) return isGraphInputPortActive(module, inputValues, direct) ? direct : null
  return listGraphRowInputPorts(module, inputValues).find((port) => port.key === portKey) ?? null
}

function findOutputPort(module: GraphValidationModule, portKey: string) {
  const port = module.output_ports.find((entry) => entry.key === portKey)
  if (port || (portKey !== 'image' && portKey !== 'video')) return port ?? null
  // Director modules saved before the mixed-media output still link `image`/`video`; a run reads them as `media`.
  const isDirector = module.ui_schema?.some((field) => field.node_editor === DIRECTOR_NODE_EDITOR) === true
  return isDirector ? module.output_ports.find((entry) => entry.key === 'media' && entry.data_type === 'any') ?? null : null
}

/** Node ids in an order where every link points forward; null when the links form a cycle. Links to unknown nodes are ignored. */
export function sortGraphNodeIds(nodeIds: string[], edges: Array<Pick<GraphWorkflowEdge, 'source_node_id' | 'target_node_id'>>) {
  const inDegree = new Map(nodeIds.map((nodeId) => [nodeId, 0]))
  const targets = new Map<string, string[]>()
  for (const edge of edges) {
    if (!inDegree.has(edge.source_node_id) || !inDegree.has(edge.target_node_id)) continue
    inDegree.set(edge.target_node_id, inDegree.get(edge.target_node_id)! + 1)
    targets.set(edge.source_node_id, [...(targets.get(edge.source_node_id) ?? []), edge.target_node_id])
  }
  const ordered = [...inDegree].filter(([, degree]) => degree === 0).map(([nodeId]) => nodeId)
  for (let index = 0; index < ordered.length; index += 1) {
    for (const target of targets.get(ordered[index]) ?? []) {
      const degree = inDegree.get(target)! - 1
      inDegree.set(target, degree)
      if (degree === 0) ordered.push(target)
    }
  }
  return ordered.length === inDegree.size ? ordered : null
}

/** Outputs of which a run delivers only one, so links from different ones never both arrive. */
const EXCLUSIVE_BRANCH_OUTPUTS: Readonly<Record<string, readonly string[]>> = {
  'system.logic_if_branch': ['true_value', 'false_value'],
  'system.logic_switch': ['case_1', 'case_2', 'case_3', 'case_4', 'case_5', 'default'],
}

/** The IF or Switch branch output an edge's value comes from: the edge itself, or through nodes fed by that one edge alone. */
function findBranchOfEdge(edges: GraphWorkflowEdge[], moduleOfNode: (nodeId: string) => GraphValidationModule | undefined, edge: GraphWorkflowEdge) {
  const visitedNodeIds = new Set<string>()
  let current: GraphWorkflowEdge | undefined = edge
  while (current && !visitedNodeIds.has(current.source_node_id)) {
    const sourceNodeId: string = current.source_node_id
    const sourcePortKey: string = current.source_port_key
    const sourceModule = moduleOfNode(sourceNodeId)
    if (sourceModule && EXCLUSIVE_BRANCH_OUTPUTS[operationKeyOf(sourceModule) ?? '']?.includes(sourcePortKey)) {
      return { branchNodeId: sourceNodeId, port: sourcePortKey }
    }

    visitedNodeIds.add(sourceNodeId)
    const feedingEdges: GraphWorkflowEdge[] = edges.filter((candidate) => candidate.target_node_id === sourceNodeId)
    current = feedingEdges.length === 1 ? feedingEdges[0] : undefined
  }

  return null
}

type NodeInputs = {
  /** A link reaches the input: its value is known only when the run gets there. */
  linked: (key: string) => boolean
  value: (key: string) => unknown
  given: (key: string) => boolean
}
type InputRuleMiss = { portKey: string; rule: GraphInputRule } | null

const isFilled = (value: unknown) => value !== undefined && value !== null && !(typeof value === 'string' && !value.trim())
const needsReference = ({ given }: NodeInputs): InputRuleMiss => (given('reference') || given('composite_hash') ? null : { portKey: 'reference', rule: 'reference-or-hash' })

/** Node inputs needed together or apart, as each node's run checks them; a linked input is left to the run. */
const INPUT_RULES: Readonly<Record<string, (inputs: NodeInputs) => InputRuleMiss>> = {
  'system.generate_with_chat_preset': ({ linked, value }) => (
    !linked('profile_id') && !linked('character_setting_id') && isFilled(value('profile_id')) && isFilled(value('character_setting_id'))
      ? { portKey: 'character_setting_id', rule: 'profile-or-setting' }
      : null
  ),
  'system.wake_chat_room': ({ linked, value, given }) => {
    if (linked('target')) return null
    if (value('target') === 'room') return given('room_id') ? null : { portKey: 'room_id', rule: 'room-id' }
    return given('profile_id') ? null : { portKey: 'profile_id', rule: 'profile-id' }
  },
  'system.judge_text': ({ linked, value }) => (
    !linked('mode') && value('mode') === 'choice' && !linked('choices')
      && new Set(String(value('choices') ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)).size < 2
      ? { portKey: 'choices', rule: 'choices' }
      : null
  ),
  'system.post_to_chat_room': ({ given }) => (given('text') || given('image') ? null : { portKey: 'text', rule: 'text-or-image' }),
  'system.load_prompt_from_reference': needsReference,
  'system.load_image_from_reference': needsReference,
}

/**
 * Every reason a run of this graph is refused before it starts, for the editor and the server alike. Disabled nodes and
 * their links are left out, as a run skips them.
 */
export function validateGraphWorkflow(
  graph: { nodes: GraphWorkflowNode[]; edges: GraphWorkflowEdge[] },
  modulesById: ReadonlyMap<number, GraphValidationModule>,
): GraphValidationIssue[] {
  const issues: GraphValidationIssue[] = []
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  const moduleOfNode = (nodeId: string) => {
    const node = nodeById.get(nodeId)
    return node ? modulesById.get(node.module_id) : undefined
  }
  const activeNodes = graph.nodes.filter((node) => node.disabled !== true)
  for (const node of activeNodes) {
    if (!modulesById.has(node.module_id)) issues.push({ code: 'missing-module', nodeId: node.id, moduleId: node.module_id })
  }

  const edges = graph.edges.filter((edge) => nodeById.get(edge.source_node_id)?.disabled !== true && nodeById.get(edge.target_node_id)?.disabled !== true)
  const edgesBySingleInput = new Map<string, GraphWorkflowEdge[]>()
  for (const edge of edges) {
    const sourceNode = nodeById.get(edge.source_node_id)
    const targetNode = nodeById.get(edge.target_node_id)
    if (!sourceNode || !targetNode) {
      issues.push({ code: 'missing-node', edgeId: edge.id })
      continue
    }

    const sourceModule = modulesById.get(sourceNode.module_id)
    const targetModule = modulesById.get(targetNode.module_id)
    if (!sourceModule || !targetModule) continue

    const sourcePort = findOutputPort(sourceModule, edge.source_port_key)
    const targetPort = findGraphInputPort(targetModule, targetNode.input_values, edge.target_port_key)
    if (!sourcePort || !targetPort) {
      issues.push(sourcePort
        ? { code: 'missing-port', edgeId: edge.id, nodeId: targetNode.id, portKey: edge.target_port_key }
        : { code: 'missing-port', edgeId: edge.id, nodeId: sourceNode.id, portKey: edge.source_port_key })
      continue
    }

    if (getModulePortCompatibility(sourcePort.data_type, targetPort.data_type) === 'incompatible') {
      issues.push({ code: 'port-type-mismatch', edgeId: edge.id, nodeId: targetNode.id, portKey: edge.target_port_key, sourceType: sourcePort.data_type, targetType: targetPort.data_type })
      continue
    }

    if (!targetPort.multiple) {
      const inputKey = `${edge.target_node_id}:${edge.target_port_key}`
      edgesBySingleInput.set(inputKey, [...(edgesBySingleInput.get(inputKey) ?? []), edge])
    }
  }

  // Several edges may share a single input only as different branches of one IF or Switch: at most one of them ever delivers.
  for (const inputEdges of edgesBySingleInput.values()) {
    if (inputEdges.length < 2) continue
    const branches = inputEdges.map((edge) => findBranchOfEdge(edges, moduleOfNode, edge))
    const exclusive = branches.every((branch) => branch !== null && branch.branchNodeId === branches[0]?.branchNodeId)
      && new Set(branches.map((branch) => branch?.port)).size === branches.length
    if (!exclusive) {
      issues.push({ code: 'single-input-taken', edgeId: inputEdges[1].id, nodeId: inputEdges[1].target_node_id, portKey: inputEdges[1].target_port_key })
    }
  }

  if (!sortGraphNodeIds(activeNodes.map((node) => node.id), edges)) issues.push({ code: 'cycle' })

  for (const node of activeNodes) {
    const module = modulesById.get(node.module_id)
    const check = module && INPUT_RULES[operationKeyOf(module) ?? '']
    if (!check) continue
    // Links from a disabled node count: a run skips a node such a link feeds instead of failing it.
    const linked = (key: string) => graph.edges.some((edge) => edge.target_node_id === node.id && edge.target_port_key === key)
    const value = (key: string) => node.input_values?.[key] ?? module.exposed_inputs.find((port) => port.key === key)?.default_value
    const miss = check({ linked, value, given: (key) => linked(key) || isFilled(value(key)) })
    if (miss) issues.push({ code: 'input-rule', nodeId: node.id, ...miss })
  }

  return issues
}

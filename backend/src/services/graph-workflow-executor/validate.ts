import { sortGraphNodeIds, validateGraphWorkflow, type GraphInputRule, type GraphValidationIssue } from '@conai/shared'
import {
  type GraphWorkflowDocument,
  type GraphWorkflowNode,
} from '../../types/moduleGraph'
// Type-only: shared.ts pulls in database modules at load time, and validate.ts must stay side-effect free for
// contract scripts that set env overrides first.
import { type ParsedModuleDefinition } from './shared'

/** A value node whose run input the maker left optional: it may run empty, and then it gives no output. */
export function isOptionalRunInputNode(node: GraphWorkflowNode) {
  const values = node.input_values ?? {}
  return String(values.__workflow_input_enabled) === 'true' && String(values.__workflow_input_required) === 'false'
}

/** Ensure every required module input has a resolved value. */
export function validateRequiredInputs(node: GraphWorkflowNode, moduleDefinition: ParsedModuleDefinition, resolvedInputs: Record<string, any>) {
  if (isOptionalRunInputNode(node)) return

  const missing = moduleDefinition.exposed_inputs
    .filter((port) => port.required)
    .filter((port) => resolvedInputs[port.key] === undefined || resolvedInputs[port.key] === null || resolvedInputs[port.key] === '')

  if (missing.length > 0) {
    throw new Error(`Node ${node.id} is missing required inputs: ${missing.map((port) => port.key).join(', ')}`)
  }
}

/** Order graph nodes for execution and reject cyclic graphs. A disabled node takes no input, so links into it order nothing. */
function topologicalSort(graph: GraphWorkflowDocument) {
  const disabledNodeIds = new Set(graph.nodes.filter((node) => node.disabled === true).map((node) => node.id))
  const ordered = sortGraphNodeIds(graph.nodes.map((node) => node.id), graph.edges.filter((edge) => !disabledNodeIds.has(edge.target_node_id)))
  if (!ordered) {
    throw new Error('Graph contains a cycle and cannot be executed')
  }

  return ordered
}

/** Collect one target node and every recursive upstream dependency node id. */
function collectUpstreamClosure(graph: GraphWorkflowDocument, targetNodeId: string) {
  const targetNode = graph.nodes.find((node) => node.id === targetNodeId)
  if (!targetNode) {
    throw new Error(`Node ${targetNodeId} not found in graph workflow`)
  }

  const requiredNodeIds = new Set<string>()
  const pendingNodeIds = [targetNodeId]

  while (pendingNodeIds.length > 0) {
    const nodeId = pendingNodeIds.pop() as string
    if (requiredNodeIds.has(nodeId)) {
      continue
    }

    requiredNodeIds.add(nodeId)

    const upstreamNodeIds = graph.edges
      .filter((edge) => edge.target_node_id === nodeId)
      .map((edge) => edge.source_node_id)

    pendingNodeIds.push(...upstreamNodeIds)
  }

  return requiredNodeIds
}

/** Resolve the node execution order for a whole run or one selected-node partial run. */
export function buildExecutionOrder(graph: GraphWorkflowDocument, targetNodeId?: string | null) {
  const orderedNodeIds = topologicalSort(graph)
  if (!targetNodeId) {
    return orderedNodeIds
  }

  const requiredNodeIds = collectUpstreamClosure(graph, targetNodeId)
  return orderedNodeIds.filter((nodeId) => requiredNodeIds.has(nodeId))
}

const INPUT_RULE_MESSAGES: Record<GraphInputRule, string> = {
  'profile-or-setting': 'profile_id와 character_setting_id 중 하나만 골라줘.',
  'room-id': '채팅방으로 보내려면 room_id를 넣어줘.',
  'profile-id': '전용 대화방으로 깨우려면 profile_id를 넣어줘.',
  choices: '선택지를 두 줄 이상 적어줘',
  'text-or-image': '올릴 내용이나 이미지를 넣어줘.',
  'reference-or-hash': 'reference나 composite_hash 중 하나를 넣어줘.',
}

function describeGraphIssue(issue: GraphValidationIssue) {
  switch (issue.code) {
    case 'missing-module': return `Module definition ${issue.moduleId} not found`
    case 'missing-node': return `Invalid edge ${issue.edgeId}: source or target node not found`
    case 'missing-port': return `Invalid edge ${issue.edgeId}: source or target port not found`
    case 'port-type-mismatch': return `Invalid edge ${issue.edgeId}: port type mismatch (${issue.sourceType} -> ${issue.targetType})`
    case 'single-input-taken': return `Invalid edge ${issue.edgeId}: input ${issue.portKey} of node ${issue.nodeId} takes one connection`
    case 'cycle': return 'Graph contains a cycle and cannot be executed'
    case 'input-rule': return `Node ${issue.nodeId}: ${INPUT_RULE_MESSAGES[issue.rule]}`
  }
}

/**
 * Refuse a graph whose run cannot start, with the first problem the shared validator (the editor's too) finds; the
 * error's `code` names it. A selected-node run checks node inputs only on its way to the target.
 */
export function validateGraphTypes(graph: GraphWorkflowDocument, modulesById: Map<number, ParsedModuleDefinition>, targetNodeId?: string | null) {
  const runNodeIds = targetNodeId ? collectUpstreamClosure(graph, targetNodeId) : null
  const issue = validateGraphWorkflow(graph, modulesById)
    .find((entry) => entry.code !== 'input-rule' || !runNodeIds || runNodeIds.has(entry.nodeId))
  if (issue) {
    throw Object.assign(new Error(describeGraphIssue(issue)), { code: issue.code })
  }
}

import type { GraphWorkflowDocument, GraphWorkflowExposedInput } from '../types/moduleGraph'
import { GRAPH_NODE_META } from './graphNodeMeta'

/** The table's guest-blocked ports, on any node: a custom node may give a port the same name for the same thing. */
const MAKER_ONLY_PORTS: ReadonlySet<string> = new Set(Object.values(GRAPH_NODE_META).flatMap((meta) => meta.guestBlockedPorts ?? []))

export interface GraphPublishBlocker {
  /** The run input that reaches the port: its value node and label. */
  inputNodeId: string
  label: string
  /** The node and port it reaches. */
  nodeId: string
  portKey: string
}

/**
 * The ports a value set on one node port may reach: that port, and every input port downstream of its node. Any output
 * counts, so a node that changes the value on its way still passes it on.
 */
export function findReachedPorts(
  graph: Pick<GraphWorkflowDocument, 'edges'> | null | undefined,
  start: Pick<GraphWorkflowExposedInput, 'node_id' | 'port_key'>,
): Array<{ nodeId: string; portKey: string }> {
  const ports = [{ nodeId: start.node_id, portKey: start.port_key }]
  const reached = new Set([start.node_id])
  for (const nodeId of reached) {
    for (const edge of graph?.edges ?? []) {
      if (edge.source_node_id !== nodeId) continue
      ports.push({ nodeId: edge.target_node_id, portKey: edge.target_port_key })
      reached.add(edge.target_node_id)
    }
  }
  return ports
}

/**
 * Run inputs that keep a workflow from being published: whoever runs it could pick the address the server calls, the
 * room it writes to, or whose character, lorebook or library image it uses, directly or through the nodes between. A
 * value the maker stored is fine.
 */
export function findGraphPublishBlockers(graph: Pick<GraphWorkflowDocument, 'edges' | 'metadata'> | null | undefined): GraphPublishBlocker[] {
  return (graph?.metadata?.exposed_inputs ?? []).flatMap((input) => findReachedPorts(graph, input)
    .filter((port) => MAKER_ONLY_PORTS.has(port.portKey))
    .map((port) => ({ inputNodeId: input.node_id, label: input.label, nodeId: port.nodeId, portKey: port.portKey })))
}

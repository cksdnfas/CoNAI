import type { GraphWorkflowDocument } from '../types/moduleGraph'

/** Ports whose value decides where the server goes: an address it calls, a chat room it writes to. */
const MAKER_ONLY_PORTS: ReadonlySet<string> = new Set(['url', 'room_id'])

export interface GraphPublishBlocker {
  /** The run input that reaches the port, by its label. */
  label: string
  portKey: string
}

/**
 * Run inputs that keep a workflow from being published: whoever runs it could pick the address the server calls or the
 * chat room it writes to, directly or through the nodes between. A value the maker stored is fine.
 */
export function findGraphPublishBlockers(graph: Pick<GraphWorkflowDocument, 'edges' | 'metadata'> | null | undefined): GraphPublishBlocker[] {
  const blockers: GraphPublishBlocker[] = []
  for (const input of graph?.metadata?.exposed_inputs ?? []) {
    if (MAKER_ONLY_PORTS.has(input.port_key)) blockers.push({ label: input.label, portKey: input.port_key })
    const reached = new Set([input.node_id])
    for (const nodeId of reached) {
      for (const edge of graph?.edges ?? []) {
        if (edge.source_node_id !== nodeId) continue
        if (MAKER_ONLY_PORTS.has(edge.target_port_key)) blockers.push({ label: input.label, portKey: edge.target_port_key })
        reached.add(edge.target_node_id)
      }
    }
  }
  return blockers
}

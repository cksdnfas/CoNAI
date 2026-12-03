import type { GraphWorkflowNode } from '../../types/moduleGraph'
import { type ExecutionContext, type RuntimeArtifact } from './shared'

/** One non-file node output, held in memory for downstream nodes until the run ends. */
export function buildRuntimeArtifact(
  artifactType: 'prompt' | 'text' | 'json' | 'number' | 'boolean' | 'any',
  value: unknown,
  metadata?: Record<string, unknown>,
): RuntimeArtifact {
  return { type: artifactType, value, metadata }
}

/** Hand a system node's outputs to the nodes downstream. */
export function completeSystemNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  nodeArtifacts: Record<string, RuntimeArtifact>,
) {
  context.artifactsByNode.set(node.id, nodeArtifacts)
}

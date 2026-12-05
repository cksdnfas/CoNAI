import { ComfyUIServerModel } from '../../models/ComfyUIServer'
import { GenerationQueueModel } from '../../models/GenerationQueue'
import type { GraphWorkflowNode } from '../../types/moduleGraph'
import { getComfyUIServerRuntimeStatuses } from '../comfyui/runtimeStatusService'
import { createGenerationQueueRoutingContext, getGenerationQueueEligibleServerIds, normalizeGenerationQueueRoutingTag } from '../generationQueueRouting'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import type { ExecutionContext, ParsedModuleDefinition } from './shared'

/**
 * Read the ComfyUI servers' live occupancy and the generation queue's backlog. A server counts as idle when it is
 * connected, has nothing running or waiting upstream, and no CoNAI job is queued for ComfyUI.
 */
export async function executeReadRuntimeStatusNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const operationKey = 'system.read_runtime_status'
  const tag = typeof resolvedInputs.server_tag === 'string' && resolvedInputs.server_tag.trim()
    ? normalizeGenerationQueueRoutingTag(resolvedInputs.server_tag)
    : null
  const activeServers = ComfyUIServerModel.findActiveServers()
  const servers = activeServers
    .filter((server) => !tag || (server.routing_tags ?? []).some((entry: string) => normalizeGenerationQueueRoutingTag(entry) === tag))
  const statuses = await getComfyUIServerRuntimeStatuses(servers)
  const routing = createGenerationQueueRoutingContext(activeServers)
  const taggedIds = new Set(servers.map((server) => server.id))
  // With a tag, only jobs that can run on the tagged servers hold them up.
  const queueWaiting = tag
    ? GenerationQueueModel.findAllListRecords({ statuses: ['queued', 'dispatching'], serviceType: 'comfyui' })
      .filter((job) => getGenerationQueueEligibleServerIds(job, routing).some((id) => taggedIds.has(id))).length
    : (({ queued, dispatching }) => queued + dispatching)(GenerationQueueModel.getStatusCounts({ serviceType: 'comfyui' }))
  const list = statuses.map((status) => ({
    id: status.server_id,
    name: status.server_name,
    connected: status.is_connected,
    running: status.running_count ?? 0,
    pending: status.pending_count ?? 0,
    free_slots: status.available_count ?? 0,
    idle: Boolean(status.is_connected && status.is_idle),
    error: status.error_message ?? null,
  }))
  const idleIds = queueWaiting > 0 ? [] : list.filter((server) => server.idle).map((server) => server.id)

  const meta = { kind: 'system-runtime-status', operationKey }
  completeSystemNode(context, node, {
    has_idle: buildRuntimeArtifact('boolean', idleIds.length > 0, meta),
    idle_count: buildRuntimeArtifact('number', idleIds.length, meta),
    queue_waiting: buildRuntimeArtifact('number', queueWaiting, meta),
    idle_server_ids: buildRuntimeArtifact('json', idleIds, meta),
    servers: buildRuntimeArtifact('json', list, meta),
  })
}

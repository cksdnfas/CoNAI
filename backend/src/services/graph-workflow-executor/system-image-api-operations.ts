import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { parseJsonishInput } from '../../utils/jsonishInput'
import { GenerationQueueModel } from '../../models/GenerationQueue'
import { enqueueGenerationJobs } from '../generation-queue/queueEnqueue'
import { externalizeQueueInputDataUrls } from '../generation-queue/queueInputStore'
import { hasImageApiKey } from '../imageApi/imageApiKeys'
import { parseImageApiGenerationRequest } from '../imageApi/imageApiRequest'
import { normalizeOptionalString, writeExecutionLog, type ExecutionContext, type ParsedModuleDefinition } from './shared'
import { buildQueueImageSaveOptions, resolveQueueBackedGenerationOutput } from './system-codex-operations'
import { GRAPH_EXECUTION_CANCELLED_MESSAGE, waitForGraphQueueCompletion } from './queue-wait'
import { throwIfExecutionAborted } from './execution-abort'

const REQUEST_OPTION_KEYS = ['model', 'size', 'quality', 'background', 'output_format', 'aspect_ratio', 'image_size'] as const

/**
 * One OpenAI / Gemini image through the generation queue (one paid image per run). Takes the node's inputs or a chat
 * preset's built request: provider, prompt, the options of either provider (the other provider's are dropped), an
 * optional `image` and ordered `references` ([{label?, data_url}]).
 */
export async function executeImageApiGenerationNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const prompt = normalizeOptionalString(resolvedInputs.prompt)
  if (!prompt) throw new Error('Image API generation requires a prompt input')
  const references = parseJsonishInput(resolvedInputs.references, undefined)
  const image = normalizeOptionalString(resolvedInputs.image)
  const allReferences = [
    ...(image ? [{ label: 'Reference', data_url: image }] : []),
    ...(Array.isArray(references) ? references : []),
  ]
  // Empty node fields mean "provider default", not an invalid value.
  const options = Object.fromEntries(REQUEST_OPTION_KEYS.flatMap((key) => {
    const value = normalizeOptionalString(resolvedInputs[key])
    return value ? [[key, value]] : []
  }))
  const imageSaveOptions = buildQueueImageSaveOptions()
  const requestPayload = parseImageApiGenerationRequest({
    provider: normalizeOptionalString(resolvedInputs.provider) ?? 'openai',
    prompt,
    ...options,
    ...(allReferences.length > 0 ? { references: allReferences } : {}),
    imageSaveOptions,
  })
  if (!hasImageApiKey(requestPayload.provider)) throw new Error(`No ${requestPayload.provider} API key is configured on this server`)

  writeExecutionLog({
    executionId: context.executionId,
    nodeId: node.id,
    eventType: 'node_engine_start',
    message: `Image API module start: ${moduleDefinition.name}`,
    details: {
      engine: 'image_api',
      executionPath: 'generation_queue',
      provider: requestPayload.provider,
      model: requestPayload.model ?? null,
      size: requestPayload.size ?? null,
      aspectRatio: requestPayload.aspect_ratio ?? null,
      imageSize: requestPayload.image_size ?? null,
      referenceCount: requestPayload.references?.length ?? 0,
    },
  })

  try {
    throwIfExecutionAborted(context, node.id)
    const [jobId] = enqueueGenerationJobs({
      service_type: 'image_api',
      workflow_name: moduleDefinition.name,
      requested_by_account_id: context.requestedByAccountId ?? null,
      request_payload: externalizeQueueInputDataUrls({
        ...requestPayload,
        _debug: { graph_execution_id: context.executionId, workflow_debug_mode: context.debugMode },
      }).value,
      request_summary: `${context.workflow.name} · ${node.label || moduleDefinition.name}`,
    }, {
      withinTransaction: ({ jobIds }) => jobIds.forEach((id) => GenerationQueueModel.markGraphOrigin(id)),
    }).jobIds

    writeExecutionLog({
      executionId: context.executionId,
      nodeId: node.id,
      eventType: 'node_queue_registered',
      message: `Queue-backed Image API module registered: ${moduleDefinition.name}`,
      details: { queueJobId: jobId, provider: requestPayload.provider },
    })

    const completedJob = await waitForGraphQueueCompletion({
      context,
      nodeId: node.id,
      jobId,
      cancellationMessage: `Queue cancellation requested for Image API node job ${jobId}`,
    })
    const size = /^(\d+)x(\d+)$/.exec(requestPayload.size ?? '')
    await resolveQueueBackedGenerationOutput({
      context,
      node,
      moduleDefinition,
      completedJobId: completedJob.id,
      requestedSize: {
        width: size ? Number(size[1]) : null,
        height: size ? Number(size[2]) : null,
        aspectRatio: requestPayload.aspect_ratio ?? null,
        resolution: requestPayload.image_size ?? null,
      },
      serviceType: 'image_api',
    })
  } catch (error) {
    if (error instanceof Error && error.message === GRAPH_EXECUTION_CANCELLED_MESSAGE) {
      throw new Error('__GRAPH_EXECUTION_CANCELLED__')
    }
    throw error
  }
}

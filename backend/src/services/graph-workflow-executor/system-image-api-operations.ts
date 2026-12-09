import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { parseJsonishInput } from '../../utils/jsonishInput'
import { GenerationQueueModel } from '../../models/GenerationQueue'
import { enqueueGenerationJobs } from '../generation-queue/queueEnqueue'
import { externalizeQueueInputDataUrls } from '../generation-queue/queueInputStore'
import { hasImageApiKey } from '../imageApi/imageApiKeys'
import { parseImageApiGenerationRequest, validateImageApiMediaInputs } from '../imageApi/imageApiRequest'
import { isLibraryImageRef } from '../workflowInputImages'
import { getSourceArtifact } from './artifacts'
import { getExecutionGraphIndex, graphRunOwner, normalizeOptionalString, type ExecutionContext, type ParsedModuleDefinition, type RuntimeArtifact } from './shared'
import { buildQueueImageSaveOptions } from './queue-image-save-options'
import { resolveQueueBackedGenerationOutput } from './system-codex-operations'
import { waitForGraphQueueCompletion } from './queue-wait'
import { throwIfExecutionAborted } from './execution-abort'

const REQUEST_OPTION_KEYS = ['model', 'task', 'size', 'quality', 'background', 'output_format', 'aspect_ratio', 'image_size', 'thinking_level', 'google_search'] as const

function artifactCompositeHash(artifact: RuntimeArtifact) {
  const metadata = artifact.metadata && typeof artifact.metadata === 'object' ? artifact.metadata as Record<string, unknown> : {}
  return normalizeOptionalString(metadata.actualCompositeHash) ?? normalizeOptionalString(metadata.compositeHash)
}

/**
 * The `image` port's pictures in order (one value or a list), each with the library image it came from when known:
 * the edges' artifacts when edges fed the port, else the node's own `{ composite_hash }` values.
 */
function collectImageInputs(context: ExecutionContext, node: GraphWorkflowNode, value: unknown) {
  const edgeArtifacts = (getExecutionGraphIndex(context).edgesByTarget.get(node.id) ?? [])
    .filter((edge) => edge.target_port_key === 'image')
    .flatMap((edge) => getSourceArtifact(context, edge) ?? [])
  const ownValue = node.input_values?.image
  const sources = edgeArtifacts.length > 0
    ? edgeArtifacts.map(artifactCompositeHash)
    : (Array.isArray(ownValue) ? ownValue : [ownValue]).map((item) => (isLibraryImageRef(item) ? item.composite_hash : null))
  return (Array.isArray(value) ? value : [value]).flatMap((item, index) => {
    const dataUrl = normalizeOptionalString(item)
    return dataUrl ? [{ data_url: dataUrl, source_composite_hash: sources[index] ?? null }] : []
  })
}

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
  const provider = normalizeOptionalString(resolvedInputs.provider) ?? 'openai'
  const task = provider === 'gemini' ? (normalizeOptionalString(resolvedInputs.task) ?? 'generate') : undefined
  const prompt = normalizeOptionalString(resolvedInputs.prompt) ?? ''
  if (!prompt && !(provider === 'gemini' && task === 'upscale')) {
    throw new Error('Image API generation requires a prompt input')
  }
  const references = parseJsonishInput(resolvedInputs.references, undefined)
  const images = collectImageInputs(context, node, resolvedInputs.image)
  const mask = provider === 'gemini' && task === 'mask_edit' ? normalizeOptionalString(resolvedInputs.mask) : null
  const baseImage = provider === 'gemini' && task === 'mask_edit' ? images[0] : undefined
  const referenceImages = baseImage ? images.slice(1) : images
  const allReferences = [
    ...referenceImages.map((image, index) => ({
      label: referenceImages.length === 1 ? 'Reference' : `Reference ${index + 1}`,
      data_url: image.data_url,
      ...(image.source_composite_hash ? { source_composite_hash: image.source_composite_hash } : {}),
    })),
    ...(Array.isArray(references) ? references : []),
  ]
  // Empty node fields mean "provider default", not an invalid value.
  const options: Record<string, string> = Object.fromEntries(REQUEST_OPTION_KEYS.flatMap((key) => {
    const value = normalizeOptionalString(resolvedInputs[key])
    return value ? [[key, value]] : []
  }))
  if (provider === 'gemini' && (task === 'upscale' || task === 'mask_edit')) {
    // Node default aspect_ratio ('1:1') must not leak into upscale or mask_edit requests.
    delete options.aspect_ratio
  }
  if (provider === 'gemini' && task === 'upscale') {
    delete options.thinking_level
    delete options.google_search
    if (options.background === 'auto') delete options.background
  }
  if (options.google_search === 'off') {
    delete options.google_search
  }
  // Lossless PNG at full size (chroma key cut-outs), as Codex's strict preserve keeps its result.
  const imageSaveOptions = resolvedInputs.preserve_png === true
    ? { ...buildQueueImageSaveOptions(context), format: 'png' as const, resizeEnabled: false }
    : buildQueueImageSaveOptions(context)
  const requestPayload = parseImageApiGenerationRequest({
    provider,
    ...(prompt ? { prompt } : {}),
    ...options,
    ...(baseImage ? {
      image: baseImage.data_url,
      ...(baseImage.source_composite_hash ? { image_source_composite_hash: baseImage.source_composite_hash } : {}),
    } : {}),
    ...(mask ? { mask } : {}),
    ...(allReferences.length > 0 ? { references: allReferences } : {}),
    imageSaveOptions,
  })
  await validateImageApiMediaInputs(requestPayload)
  if (!hasImageApiKey(requestPayload.provider)) throw new Error(`No ${requestPayload.provider} API key is configured on this server`)

  throwIfExecutionAborted(context, node.id)
  const [jobId] = enqueueGenerationJobs({
    service_type: 'image_api',
    workflow_name: moduleDefinition.name,
    ...graphRunOwner(context),
    request_payload: externalizeQueueInputDataUrls({
      ...requestPayload,
      _debug: { graph_execution_id: context.executionId },
    }).value,
    request_summary: `${context.workflow.name} · ${node.label || moduleDefinition.name}`,
  }, {
    withinTransaction: ({ jobIds }) => jobIds.forEach((id) => GenerationQueueModel.markGraphOrigin(id)),
  }).jobIds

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
}

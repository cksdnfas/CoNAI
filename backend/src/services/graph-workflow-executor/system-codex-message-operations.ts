import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { slotContentLimit } from '../codex-chat/chatContentRating'
import { ModelSlotStore } from '../codex-chat/modelSlots'
import { executeCodexMessageRequest } from '../codexMessageService'
import { imageDataUrlAllowed } from '../contentRating'
import { runNodeLlmRequest } from './system-llm-operations'
import { buildRuntimeArtifact } from './system-module-artifacts'
import {
  normalizeOptionalString,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'

function resolveOptionalJsonText(value: unknown) {
  if (typeof value === 'string') {
    return value.trim().length > 0 ? value : null
  }

  if (value && typeof value === 'object') {
    return JSON.stringify(value, null, 2)
  }

  return null
}

export async function executeCallCodexMessageNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const model = normalizeOptionalString(resolvedInputs.model)
  const imageDataUrl = normalizeOptionalString(resolvedInputs.image)
  const structuredOutputJson = resolveOptionalJsonText(resolvedInputs.structured_output_json)
  const responseMode = structuredOutputJson ? 'json' : 'text'

  // No profile or model row names a ceiling here, so the default chat model's applies, as for an LLM node left on default.
  if (imageDataUrl && /^data:image\//i.test(imageDataUrl) && !await imageDataUrlAllowed(imageDataUrl, slotContentLimit(ModelSlotStore.routeId('chat')))) {
    throw new Error('이미지가 이 모델의 허용 등급을 넘어서 보낼 수 없어')
  }

  // A cancel kills the Codex process, which the service reports as a plain error; this turns it into the run's abort.
  const result = await runNodeLlmRequest(context, node, () => executeCodexMessageRequest({
    prompt: typeof resolvedInputs.prompt === 'string' ? resolvedInputs.prompt : '',
    systemPrompt: normalizeOptionalString(resolvedInputs.system_prompt),
    context: normalizeOptionalString(resolvedInputs.context),
    image: imageDataUrl,
    model,
    reasoningEffort: normalizeOptionalString(resolvedInputs.reasoning_effort),
    cleanup: true,
    responseMode,
    structuredOutputJson,
    shouldCancel: () => context.signal.aborted || context.shouldCancel?.() === true,
    usage: { purpose: 'workflow' },
  }))

  const metadataValue = {
    ...result.metadata,
    model: result.model,
    response_mode: result.responseMode,
    prompt_length: typeof resolvedInputs.prompt === 'string' ? resolvedInputs.prompt.length : 0,
    system_prompt_length: typeof resolvedInputs.system_prompt === 'string' ? resolvedInputs.system_prompt.length : 0,
    context_length: typeof resolvedInputs.context === 'string' ? resolvedInputs.context.length : 0,
    structured_output_json_length: structuredOutputJson?.length ?? 0,
    has_image: Boolean(imageDataUrl),
  }

  const nodeArtifacts: Record<string, RuntimeArtifact> = {
    text: buildRuntimeArtifact('text', result.text, {
      kind: 'system-codex-message-text',
      operationKey: 'system.call_codex_message',
      model: result.model,
    }),
    metadata: buildRuntimeArtifact('json', metadataValue, {
      kind: 'system-codex-message-metadata',
      operationKey: 'system.call_codex_message',
      model: result.model,
    }),
  }

  if (result.json !== null) {
    nodeArtifacts.json = buildRuntimeArtifact('json', result.json, {
      kind: 'system-codex-message-json',
      operationKey: 'system.call_codex_message',
      model: result.model,
      responseMode: result.responseMode,
    })
  }

  context.artifactsByNode.set(node.id, nodeArtifacts)
}

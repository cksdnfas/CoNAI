import { ExternalApiProvider } from '../../models/ExternalApiProvider'
import { ChatProfileStore, profileGenerationOptions, type ChatProfile } from '../codex-chat/chatProfiles'
import { resolveChatAccess } from '../codex-chat/codexChatAccess'
import { resolveProfileModel } from '../codex-chat/chatModelRoles'
import { slotContentLimit } from '../codex-chat/chatContentRating'
import { imageDataUrlAllowed } from '../contentRating'
import { DEFAULT_REPLY_RESERVE_TOKENS, stripThinking } from '../codex-chat/llmChatContext'
import { cachedServerContextLimit, MIN_FITTED_REPLY_TOKENS } from '../codex-chat/serverContextLimit'
import {
  resolveChatCompletionTarget,
  streamChatCompletion,
  type ChatCompletionMessage,
  type ChatCompletionTarget,
  type ChatContentPart,
} from '../codex-chat/llmChatCompletion'
import { LLM_CONNECTION_TYPES, ModelSlotStore } from '../codex-chat/modelSlots'
import { executeCodexMessageRequest, type ExecuteCodexMessageRequest } from '../codexMessageService'
import {
  isClaudeReasoningEffort,
  isLlmReasoningEffort,
  type LlmGenerationOptions,
  type LlmThinkingSwitch,
} from '../llmGenerationOptions'
import {
  buildJsonInstruction,
  buildUserPrompt,
  normalizeStructuredOutputJson,
  normalizeVisionImageDataUrl,
  LlmJsonTruncatedError,
  parseRequestedJson,
  type LlmResponseMode,
} from '../llmProviderService'
import { normalizeOptionalString, parsePositiveIntegerish } from '../../utils/valueNormalization'
import type { LlmUsageTag } from '../llmUsage'

/**
 * How workflow nodes talk to a model, the same way chat does. A node names a model row (★ default when empty), a chat
 * profile, or both: the profile brings its engine (API LLM, Claude Code, Codex), model and generation options, a row
 * replaces an API profile's model, and the node's own temperature / output limit / reasoning win over both. Graphs
 * saved before rows still name a connection + model (`legacy`). Every request goes into the usage ledger as
 * `workflow`, with the profile when there is one.
 */

export type WorkflowLlmRole = 'chat' | 'translation' | 'summary'

export type WorkflowLlmTarget = {
  profileId?: number | null
  /** Plugin calls: a profile limited to some groups has to be usable by this account. Workflow runs do not name one. */
  requesterAccountId?: number | null
  modelSlotId?: number | null
  /** The profile's model role to use (its translation / summary row; the chat model when it has none). */
  role?: WorkflowLlmRole
  legacy?: { providerName: string | null; model: string | null } | null
}

export type WorkflowLlmOverrides = {
  temperature?: number | null
  maxTokens?: number | null
  reasoningEffort?: string | null
}

export type ResolvedWorkflowLlm =
  | {
    engine: 'api' | 'claude-code'
    providerName: string
    model: string
    label: string
    via: 'slot' | 'profile' | 'default' | 'legacy'
    profile: ChatProfile | null
    modelSlotId: number | null
    /** The profile's generation options (empty without a profile). */
    profileGeneration: LlmGenerationOptions
  }
  | {
    engine: 'codex'
    model: string | null
    reasoningEffort: string | null
    label: string
    via: 'profile'
    profile: ChatProfile
    modelSlotId: null
  }

function apiTargetOfRow(slotId: number, profile: ChatProfile | null, via: 'slot' | 'default'): ResolvedWorkflowLlm {
  const row = ModelSlotStore.target(slotId)
  if (!row) throw new Error(`모델을 찾을 수 없어 (지워졌을 수 있어): ${slotId}`)
  const type = ExternalApiProvider.findByName(row.providerName)?.provider_type
  if (type && !LLM_CONNECTION_TYPES.includes(type)) throw new Error(`판단 전용 모델은 여기서 쓸 수 없어: ${row.label}`)
  return {
    engine: 'api',
    providerName: row.providerName,
    model: row.model,
    label: row.label,
    via,
    profile,
    // The representative model when it came through one (its content rating ceiling applies).
    modelSlotId: row.routeId ?? row.id,
    // A Claude Code / Codex profile's options belong to its engine, not to an API row it borrows for a role.
    profileGeneration: profile && profile.engine === 'llm' ? profileGenerationOptions(profile) : {},
  }
}

function defaultTarget(profile: ChatProfile | null): ResolvedWorkflowLlm {
  const routeId = ModelSlotStore.routeId('chat')
  if (routeId === null || !ModelSlotStore.target(routeId)) throw new Error('대화 대표모델이 없어. 설정 › LLM에서 대표모델을 정하거나 노드에서 모델을 골라줘.')
  return apiTargetOfRow(routeId, profile, 'default')
}

/** The chat role of a profile: Claude Code, Codex, or its API model row (the default row when it has none). */
function profileChatTarget(profile: ChatProfile): ResolvedWorkflowLlm {
  if (profile.engine === 'codex') {
    return {
      engine: 'codex',
      model: normalizeOptionalString(profile.model),
      reasoningEffort: normalizeOptionalString(profile.reasoningEffort),
      label: `Codex · ${profile.model || '기본 모델'}`,
      via: 'profile',
      profile,
      modelSlotId: null,
    }
  }
  const resolved = resolveProfileModel(profile, 'chat')
  if (!resolved) throw new Error(`프로필에 모델이 없어: ${profile.name}`)
  return {
    engine: resolved.via === 'engine' ? 'claude-code' : 'api',
    providerName: resolved.providerName,
    model: resolved.model,
    label: resolved.label,
    via: 'profile',
    profile,
    modelSlotId: resolved.routeId ?? resolved.slotId,
    profileGeneration: profileGenerationOptions(profile),
  }
}

/**
 * Whether the run's account may use a profile limited to some groups (administrators always may). Runs without an
 * account (schedules, or no accounts configured) are not group-checked.
 */
export function isProfileAllowedForRun(profile: ChatProfile, requesterAccountId: number | null | undefined) {
  if (requesterAccountId === null || requesterAccountId === undefined || profile.allowedGroupKeys.length === 0) return true
  const access = resolveChatAccess(requesterAccountId)
  return access.isAdmin || profile.allowedGroupKeys.some((key) => access.groupKeys.includes(key))
}

/**
 * A chat character a node names: it has to exist, be on, and be usable by the account when one is given. Nodes pass
 * none: the run rules checked the character when the workflow was saved or the runner picked it.
 */
export function requireWorkflowProfile(value: unknown, requesterAccountId: number | null = null): ChatProfile {
  const profileId = parsePositiveIntegerish(value)
  if (profileId === null) throw new Error('캐릭터를 골라줘.')
  const profile = ChatProfileStore.find(profileId)
  if (!profile) throw new Error(`캐릭터를 찾을 수 없어: ${profileId}`)
  if (!profile.isEnabled) throw new Error(`꺼진 캐릭터야: ${profile.name}`)
  if (!isProfileAllowedForRun(profile, requesterAccountId)) throw new Error(`이 프로필은 실행한 계정이 쓸 수 없어: ${profile.name}`)
  return profile
}

/** Which model a node request goes to (see the module comment); throws a readable error when there is none. */
export function resolveWorkflowLlm(target: WorkflowLlmTarget): ResolvedWorkflowLlm {
  const profile = target.profileId !== null && target.profileId !== undefined ? requireWorkflowProfile(target.profileId, target.requesterAccountId ?? null) : null

  // A row replaces an API profile's model; Claude Code / Codex profiles keep their engine's own model.
  if (target.modelSlotId !== null && target.modelSlotId !== undefined && (!profile || profile.engine === 'llm')) {
    return apiTargetOfRow(target.modelSlotId, profile, 'slot')
  }

  if (profile) {
    const role = target.role ?? 'chat'
    if (role !== 'chat') {
      const resolved = resolveProfileModel(profile, role)
      if (resolved && resolved.via !== 'engine' && resolved.slotId !== null) {
        return { ...apiTargetOfRow(resolved.routeId ?? resolved.slotId, profile, 'slot'), via: 'profile' }
      }
    }
    return profileChatTarget(profile)
  }

  const legacyProvider = normalizeOptionalString(target.legacy?.providerName)
  if (legacyProvider) {
    const model = normalizeOptionalString(target.legacy?.model)
    const resolved = resolveChatCompletionTarget(legacyProvider, { model })
    return {
      engine: 'api',
      providerName: resolved.providerName,
      model: resolved.model,
      label: `${resolved.displayName} · ${resolved.model}`,
      via: 'legacy',
      profile: null,
      modelSlotId: null,
      profileGeneration: {},
    }
  }

  return defaultTarget(null)
}

export type WorkflowLlmRequest = {
  /** Shared callers can attribute requests without creating a workflow or chat thread. */
  usage?: Pick<LlmUsageTag, 'purpose' | 'replyId'>
  target: WorkflowLlmTarget
  systemPrompt?: string | null
  prompt?: string | null
  context?: string | null
  /** An image data URL sent with the prompt (any model; one that cannot see images refuses it). */
  image?: string | null
  /** An example / schema the answer should match; turns the answer into JSON (text or an object). */
  structuredOutputJson?: unknown
  /** The node's own options; they win over the profile's and over `generation`. */
  overrides?: WorkflowLlmOverrides
  /**
   * Generation options for this kind of request instead of the profile's (e.g. translation runs cool and without
   * thinking); gets the profile's options and the connection's thinking switch.
   */
  generation?: (context: { profileGeneration: LlmGenerationOptions; thinkingSwitch?: LlmThinkingSwitch }) => LlmGenerationOptions
  /** A conversation built by the caller instead of system prompt + context + prompt (character replies). */
  messages?: ChatCompletionMessage[]
  /** Codex engine: the first line of its prompt (what the run is for). */
  task?: string
  signal?: AbortSignal
  /** Explicit caller deadline for the Codex one-shot transport; omitted keeps its native timeout. */
  timeoutMs?: number
}

/** Stateless callers share native context discovery without probing a server on every preview. */
export function workflowLlmBudget(resolved: ResolvedWorkflowLlm, maxTokens?: number) {
  // The profile's 최대 컨텍스트 (API LLM, direct or pi); Claude Code and Codex hold their own, so a stale value counts for nothing.
  const declared = resolved.profile?.engine === 'llm' ? resolved.profile.contextTokens : null
  const learned = resolved.engine === 'api' ? cachedServerContextLimit(resolved) : null
  const contextTokens = declared === null ? learned : learned === null ? declared : Math.min(declared, learned)
  const maxOutputTokens = resolved.engine === 'codex' ? null : resolved.profileGeneration.maxTokens ?? null
  const effectiveMaxTokens = resolved.engine === 'codex' ? undefined
    : maxTokens === undefined ? maxOutputTokens ?? undefined : Math.min(maxTokens, maxOutputTokens ?? maxTokens)
  const outputReserve = effectiveMaxTokens ?? DEFAULT_REPLY_RESERVE_TOKENS
  // A planning reserve is not a configured cap and must never become provider policy or an admission veto.
  const admissionReserve = maxOutputTokens === null ? 0 : Math.min(effectiveMaxTokens ?? 0, MIN_FITTED_REPLY_TOKENS)
  return { contextTokens, maxOutputTokens, outputReserve, effectiveMaxTokens, admissionReserve }
}

export type WorkflowLlmResult = {
  text: string
  json: unknown | null
  engine: 'api' | 'claude-code' | 'codex'
  providerName: string
  model: string
  metadata: Record<string, unknown>
}

function structuredOutputText(value: unknown) {
  if (value && typeof value === 'object') return JSON.stringify(value, null, 2)
  return normalizeStructuredOutputJson(value)
}

function applyOverrides(base: LlmGenerationOptions, engine: 'api' | 'claude-code', overrides: WorkflowLlmOverrides | undefined): LlmGenerationOptions {
  const next = { ...base }
  if (typeof overrides?.temperature === 'number' && Number.isFinite(overrides.temperature)) next.temperature = overrides.temperature
  if (typeof overrides?.maxTokens === 'number' && Number.isFinite(overrides.maxTokens) && overrides.maxTokens > 0) next.maxTokens = Math.round(overrides.maxTokens)
  const effort = normalizeOptionalString(overrides?.reasoningEffort)
  if (effort && (engine === 'claude-code' ? isClaudeReasoningEffort(effort) : isLlmReasoningEffort(effort))) next.reasoningEffort = effort as LlmGenerationOptions['reasoningEffort']
  return next
}

/**
 * A caller-built conversation as one Codex prompt: the system part, the earlier turns as context, the last user turn
 * (with its image, when it has one).
 */
function flattenForCodex(messages: ChatCompletionMessage[]) {
  const textOf = (content: ChatCompletionMessage['content']) => {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.filter((part): part is Extract<ChatContentPart, { type: 'text' }> => part.type === 'text').map((part) => part.text).join('\n')
  }
  const system = messages.filter((message) => message.role === 'system').map((message) => textOf(message.content)).join('\n\n')
  const turns = messages.filter((message) => message.role === 'user' || message.role === 'assistant')
  const last = turns.at(-1)
  const lastUser = last?.role === 'user' ? textOf(last.content) : ''
  const image = last?.role === 'user' && Array.isArray(last.content)
    ? last.content.find((part): part is Extract<ChatContentPart, { type: 'image_url' }> => part.type === 'image_url')?.image_url.url ?? null
    : null
  const earlier = (last?.role === 'user' ? turns.slice(0, -1) : turns)
    .map((message) => `${message.role === 'user' ? 'User' : 'Assistant'}: ${textOf(message.content)}`)
    .join('\n\n')
  return { systemPrompt: system || null, context: earlier || null, prompt: lastUser || earlier, image }
}

/** The same flattened request is used by admission estimates and the actual Codex transport. */
export function workflowCodexRequest(request: WorkflowLlmRequest, resolved: Extract<ResolvedWorkflowLlm, { engine: 'codex' }>): ExecuteCodexMessageRequest {
  const flat = request.messages ? flattenForCodex(request.messages) : null
  const structuredOutputJson = structuredOutputText(request.structuredOutputJson)
  return {
    prompt: flat ? flat.prompt : normalizeOptionalString(request.prompt) ?? '',
    systemPrompt: flat ? flat.systemPrompt : normalizeOptionalString(request.systemPrompt),
    context: flat ? flat.context : normalizeOptionalString(request.context),
    image: flat ? flat.image : normalizeOptionalString(request.image),
    model: resolved.model,
    reasoningEffort: normalizeOptionalString(request.overrides?.reasoningEffort) ?? resolved.reasoningEffort,
    task: request.task ?? null,
    cleanup: true,
    responseMode: structuredOutputJson ? 'json' : 'text',
    structuredOutputJson,
    shouldCancel: () => request.signal?.aborted === true,
    timeoutMs: request.timeoutMs,
    usage: { purpose: 'workflow', ...request.usage, profileId: resolved.profile.id },
  }
}

/**
 * Refuses a request whose images are above the target model's content rating ceiling: the profile's own when it sets
 * one, else the model row's. Workflow images are bytes without a library record, so they are rated here.
 */
async function assertImagesWithinRating(resolved: ResolvedWorkflowLlm, request: WorkflowLlmRequest) {
  const profile = resolved.profile
  const limit = profile && (profile.contentRatingMode === 'custom' || profile.engine !== 'llm') ? profile.contentRatingTierId : slotContentLimit(resolved.modelSlotId)
  if (limit === null) return
  // Only data URLs are ever sent (the request drops anything else).
  const images = [
    normalizeOptionalString(request.image),
    ...(request.messages ?? []).flatMap((message) => Array.isArray(message.content)
      ? message.content.filter((part): part is Extract<ChatContentPart, { type: 'image_url' }> => part.type === 'image_url').map((part) => part.image_url.url)
      : []),
  ].filter((url): url is string => Boolean(url && /^data:image\//i.test(url.trim())))
  for (const image of images) {
    if (!await imageDataUrlAllowed(image, limit)) throw new Error('이미지가 이 모델의 허용 등급을 넘어서 보낼 수 없어')
  }
}

/** One request through the chat completion path (or Codex exec for Codex profiles). */
export async function runWorkflowLlmText(request: WorkflowLlmRequest): Promise<WorkflowLlmResult> {
  const resolved = resolveWorkflowLlm(request.target)
  await assertImagesWithinRating(resolved, request)
  const structuredOutputJson = structuredOutputText(request.structuredOutputJson)
  const responseMode: LlmResponseMode = structuredOutputJson ? 'json' : 'text'
  const prompt = normalizeOptionalString(request.prompt) ?? ''
  if (!request.messages && !prompt) throw new Error('LLM 프롬프트가 비어 있어')
  const usageProfileId = resolved.profile?.id ?? null

  if (resolved.engine === 'codex') {
    const result = await executeCodexMessageRequest(workflowCodexRequest(request, resolved))
    request.signal?.throwIfAborted()
    return {
      text: result.text,
      json: result.json,
      engine: 'codex',
      providerName: 'codex',
      model: resolved.model ?? '',
      metadata: {
        engine: 'codex',
        model: resolved.model,
        model_label: resolved.label,
        profile_id: usageProfileId,
        response_mode: result.responseMode,
        session_id: result.metadata.session_id ?? null,
      },
    }
  }

  const base = resolveChatCompletionTarget(resolved.providerName, { model: resolved.model })
  const generation = applyOverrides(
    request.generation ? request.generation({ profileGeneration: resolved.profileGeneration, thinkingSwitch: base.thinkingSwitch }) : resolved.profileGeneration,
    resolved.engine,
    request.overrides,
  )
  const target: ChatCompletionTarget = { ...base, generation }

  const image = await normalizeVisionImageDataUrl(request.image)
  let messages: ChatCompletionMessage[]
  if (request.messages) {
    messages = request.messages
  } else {
    const system = [normalizeOptionalString(request.systemPrompt), buildJsonInstruction(responseMode, structuredOutputJson)].filter(Boolean).join('\n\n')
    const userText = buildUserPrompt(prompt, normalizeOptionalString(request.context))
    messages = [
      ...(system ? [{ role: 'system' as const, content: system }] : []),
      { role: 'user', content: image ? [{ type: 'text', text: userText }, { type: 'image_url', image_url: { url: image } }] : userText },
    ]
  }

  const signal = request.signal ?? new AbortController().signal
  const result = await streamChatCompletion({
    target,
    messages,
    signal,
    // A stuck loop is cut like in chat; JSON answers are left whole (a list may legitimately repeat an item).
    stopLoops: responseMode === 'text',
    usage: { purpose: 'workflow', ...request.usage, profileId: usageProfileId },
  })
  const text = stripThinking(result.content).trim()
  if (!text) throw new Error(`LLM이 빈 답을 보냈어: ${resolved.label}`)
  let parsed: ReturnType<typeof parseRequestedJson>
  try { parsed = parseRequestedJson(text, responseMode) } catch (error) {
    if (result.finishReason === 'length') throw new LlmJsonTruncatedError('LLM 답이 출력 토큰 한도에서 끊겼어. 답변 한도를 늘리거나 요청 범위를 줄여줘.')
    throw error
  }

  return {
    text,
    json: parsed.value,
    engine: resolved.engine,
    providerName: target.providerName,
    model: target.model,
    metadata: {
      engine: resolved.engine,
      provider_name: target.providerName,
      provider_display_name: target.displayName,
      model: target.model,
      model_label: resolved.label,
      model_via: resolved.via,
      model_slot_id: resolved.modelSlotId,
      profile_id: usageProfileId,
      response_mode: responseMode,
      has_json: parsed.value !== null,
      json_parse_strategy: parsed.strategy,
      structured_output_json: structuredOutputJson,
      has_image: Boolean(image),
      finish_reason: result.finishReason,
      usage: result.usage ?? null,
    },
  }
}

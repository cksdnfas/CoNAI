import { ExternalApiProvider } from '../../models/ExternalApiProvider'
import { acquireLlmRequestSlot } from '../llmRequestScheduler'
import { buildOpenAiGenerationFields, readLlmConnectionConfig, type LlmGenerationOptions, type LlmThinkingSwitch } from '../llmGenerationOptions'
import { normalizeOptionalString } from '../../utils/valueNormalization'
import { LlmRequestError, retryLlmRequest } from '../llmRequestRetry'
import { recordRequestOutcome } from './connectionHealthState'
import { CLAUDE_CHAT_PROVIDER, streamClaudeChatCompletion, type ClaudeChatSession } from './claudeChatCompletion'
import type { ChatMcpToolResult } from './chatMcpBridge'
import { streamPiChatCompletion, type PiChatSession, type PiRequestUsage } from './piChatCompletion'
import { primaryModelOf } from './modelSlots'
import { createRepetitionWatch, withoutRepetition } from './repetitionGuard'
import { promptPrefixHash, rawMessagesEstimate, rawTokenEstimate, readUsageCounts, recordLlmUsage, takeReplyPrepMs, type LlmTokenCounts, type LlmUsageTag } from '../llmUsage'
import { learnServerContextLimit, MIN_FITTED_REPLY_TOKENS, replyRoomFromRefusal } from './serverContextLimit'
import { contextPartsOf } from './chatContextDiagnostics'
import { setTimeout as delay } from 'node:timers/promises'

export type ChatCompletionToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }

/** OpenAI-style multimodal user content (images only for profiles marked as able to see them). */
export type ChatContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }

export type ChatCompletionMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatCompletionToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export type ChatCompletionTool = { type: 'function'; function: { name: string; description?: string; parameters: unknown } }

export type ChatCompletionTarget = {
  providerName: string
  displayName: string
  endpoint: string
  apiKey: string | null
  model: string
  /** Explicit connection limit for the whole request, including any cache-mark fallback and response body. */
  timeoutMs?: number | null
  maxConcurrentRequests?: number
  /** What the request asks for; unset options are not sent. */
  generation: LlmGenerationOptions
  /** Put `cache_control` breakpoints on the stable parts of the request (Anthropic through LiteLLM; off by default). */
  promptCacheMarks: boolean
  /** 'pi': an API LLM chat run through the pi agent (piChatCompletion.ts), on this connection and model. */
  transport?: 'claude-code' | 'pi'
  /** Claude Code chats that keep their memory: the session this request continues (see ClaudeChatSession). */
  claudeSession?: ClaudeChatSession
  /** pi chats: the session this request continues, the context window pi folds its memory by, and image input. */
  piSession?: PiChatSession
  contextWindow?: number | null
  piVision?: boolean
  /** How `reasoningEffort: 'none'` reaches the server (the connection's setting; default `reasoning_effort`). */
  thinkingSwitch?: LlmThinkingSwitch
}

/** How conversation-time reference material (keyword lore, author's note) starts, in both engines' inputs. */
export const REFERENCE_BLOCK_START = '[Reference]'
export const REFERENCE_BLOCK_END = '[/Reference]'

export type ChatCompletionResult = {
  content: string
  reasoning: string
  toolCalls: ChatCompletionToolCall[]
  finishReason: string | null
  /** Prompt tokens the server reported, when it reports usage. */
  promptTokens: number | null
  /** Everything the server reported about this request's tokens, when it reports usage. */
  usage?: LlmTokenCounts | null
  /**
   * finishReason 'repetition': the model was looping, so the stream was stopped and this many characters were cut off
   * the end of the content (they had already gone out through onContent).
   */
  loopCut?: number
}

function readPromptTokens(json: unknown) {
  const value = (json as { usage?: { prompt_tokens?: unknown } } | null)?.usage?.prompt_tokens
  return typeof value === 'number' && value > 0 ? value : null
}

/**
 * Models whose server refused `tools` (Ollama "does not support tools", llama-server without --jinja), by connection
 * and model, until when: their requests go without tools instead of failing first every time. Expires so a server
 * restarted with tool support gets them back.
 */
const toolsRefused = new Map<string, number>()
const TOOLS_REFUSED_TTL_MS = 10 * 60_000
const toolsKey = (target: ChatCompletionTarget) => `${target.providerName}\u0000${target.model}`
export function toolsRefusedBy(target: ChatCompletionTarget) {
  const until = toolsRefused.get(toolsKey(target))
  if (until !== undefined && until < Date.now()) toolsRefused.delete(toolsKey(target))
  return until !== undefined && until >= Date.now()
}
/**
 * Connections that failed to connect twice in a row (within a minute): for a while every request to them fails at once
 * instead of each waiting out its own connect timeout — the reply, the judge, the translation and the summary would
 * otherwise wait ~10 s apiece on a server that is off. The first request after the pause tries again.
 */
const unreachable = new Map<string, { failures: number; last: number; until: number }>()
const UNREACHABLE_PAUSE_MS = 30_000
const CONNECT_FAILURES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])
export function assertLlmReachable(target: Pick<ChatCompletionTarget, 'providerName' | 'displayName'>) {
  const state = unreachable.get(target.providerName)
  if (state && state.until > Date.now()) throw new LlmRequestError(`LLM 서버에 연결되지 않아서 잠시 보내지 않아: ${target.displayName} (${Math.ceil((state.until - Date.now()) / 1000)}초 뒤 다시 시도해)`)
}
export function noteLlmConnectFailure(target: Pick<ChatCompletionTarget, 'providerName'>, code: string | undefined) {
  if (!code || !CONNECT_FAILURES.has(code)) return
  const now = Date.now()
  const previous = unreachable.get(target.providerName)
  const failures = previous && now - previous.last < 60_000 ? previous.failures + 1 : 1
  unreachable.set(target.providerName, { failures, last: now, until: failures >= 2 ? now + UNREACHABLE_PAUSE_MS : 0 })
}
/** A request that never reached the connection's server. Node's fetch only says "fetch failed"; the cause (ECONNREFUSED, ENOTFOUND…) is what the user can act on. */
export function llmConnectError(target: Pick<ChatCompletionTarget, 'providerName' | 'endpoint'>, error: unknown) {
  const cause = (error as { cause?: { code?: string; message?: string } })?.cause
  noteLlmConnectFailure(target, cause?.code)
  return new LlmRequestError(`LLM 서버에 연결하지 못했어: ${target.endpoint} (${cause?.code ?? cause?.message ?? (error instanceof Error ? error.message : String(error))})`, undefined, { cause: error })
}

/** Servers that refused cache marks, by connection and model (marks are an optimization: remembered, not retried). */
const marksRefused = new Map<string, number>()
const MARKS_REFUSED_MS = 60 * 60_000
/** A server that does not know cache_control rejects the whole request, naming the field. */
export const isCacheMarksRefusal = (status: number, errorText: string) => status === 400 && /cache_control|cache.control|cache marks|prompt.cache/i.test(errorText)
export const cacheMarksRefusedBy = (target: ChatCompletionTarget) => (marksRefused.get(toolsKey(target)) ?? 0) > Date.now()
export const noteCacheMarksRefused = (target: ChatCompletionTarget) => { marksRefused.set(toolsKey(target), Date.now() + MARKS_REFUSED_MS) }
const streamUsageRefused = new Map<string, number>()

/** A 400 that says the server or model cannot take tool definitions (not a broken call or schema of ours). */
export function isToolsRefusal(errorText: string) {
  return /does not support tools|tools? (?:are|is) not supported|not support(?:ed)? (?:for )?tool|--jinja|tool[_ ]?(?:calling|use) (?:is )?not (?:supported|enabled)|unrecognized (?:request )?argument.{0,20}tools|extra_forbidden.{0,40}tools/i.test(errorText)
}

function parseConfig(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

/** An enabled LLM connection with its OpenAI-compatible API base, defaults and key. */
function resolveConnection(providerName: string) {
  const provider = ExternalApiProvider.findByName(providerName)
  if (!provider) {
    throw new Error(`LLM 연결을 찾을 수 없어: ${providerName}`)
  }
  if (!provider.is_enabled) {
    throw new Error(`LLM 연결이 꺼져 있어: ${provider.display_name}`)
  }
  if (provider.provider_type !== 'llm_openai_compatible' && provider.provider_type !== 'llm_ollama') {
    throw new Error(`LLM 연결이 아니야: ${provider.display_name}`)
  }
  const baseUrl = normalizeOptionalString(provider.base_url)?.replace(/\/+$/, '')
  if (!baseUrl) {
    throw new Error(`LLM 연결에 주소가 없어: ${provider.display_name}`)
  }

  return {
    provider,
    config: parseConfig(provider.additional_config),
    apiBase: toOpenAiApiBase(provider.provider_type, baseUrl),
    apiKey: ExternalApiProvider.getDecryptedKey(provider.provider_name, true),
  }
}

/** The OpenAI-compatible API base of a connection: Ollama serves it under `/v1`, the rest at the URL itself. */
export function toOpenAiApiBase(providerType: string, baseUrl: string) {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  return providerType === 'llm_ollama' ? `${trimmed.replace(/\/(api|v1)$/, '')}/v1` : trimmed
}

/**
 * Resolve an LLM connection (Settings → LLM connections) to its chat-completions endpoint and defaults.
 * Ollama connections use Ollama's OpenAI-compatible `/v1` API so both types speak one protocol.
 */
export function resolveChatCompletionTarget(providerName: string, overrides: { model?: string | null; generation?: LlmGenerationOptions } = {}): ChatCompletionTarget {
  if (providerName === CLAUDE_CHAT_PROVIDER) return { providerName, displayName: 'Claude Code', endpoint: 'claude-code://local', apiKey: null, model: overrides.model?.trim() || 'sonnet', generation: overrides.generation ?? {}, promptCacheMarks: false, transport: 'claude-code', maxConcurrentRequests: 1 }
  const { provider, config, apiBase, apiKey } = resolveConnection(providerName)
  const connectionConfig = readLlmConnectionConfig(config)
  const model = normalizeOptionalString(overrides.model) ?? primaryModelOf(provider.provider_name)
  if (!model) {
    throw new Error(`LLM 모델이 정해지지 않았어: ${provider.display_name}`)
  }

  return {
    providerName: provider.provider_name,
    displayName: provider.display_name,
    endpoint: `${apiBase}/chat/completions`,
    apiKey,
    model,
    timeoutMs: connectionConfig.timeoutMs,
    maxConcurrentRequests: connectionConfig.maxConcurrentRequests,
    generation: overrides.generation ?? {},
    // Claude models (through OpenRouter, LiteLLM, …) cache only marked prefixes: on unless the connection turns it off.
    // A server that refuses the marks gets the request again without them (streamChatCompletion).
    promptCacheMarks: connectionConfig.promptCacheMarks || (config.prompt_cache_marks !== false && /claude/i.test(model)),
    thinkingSwitch: connectionConfig.thinkingSwitch,
  }
}

/** Whether a request could be sent: the connection exists, is on, is an LLM with an address, and a model applies. */
export function isChatTargetReady(providerName: string, model?: string | null) {
  try {
    resolveChatCompletionTarget(providerName, { model })
    return true
  } catch {
    return false
  }
}

/** Model ids the connection lists at `GET {base}/models`, plus its primary model row. */
export async function listChatCompletionModels(providerName: string) {
  const { provider, apiBase, apiKey } = resolveConnection(providerName)
  return { models: await fetchOpenAiCompatibleModels(apiBase, apiKey), defaultModel: primaryModelOf(provider.provider_name) }
}

/** Model ids an OpenAI-compatible server lists at `{apiBase}/models`; for unsaved or edited connections too. */
export async function fetchOpenAiCompatibleModels(apiBase: string, apiKey: string | null | undefined) {
  const headers: Record<string, string> = { Accept: 'application/json' }
  if (apiKey?.trim()) {
    headers.Authorization = `Bearer ${apiKey.trim()}`
  }
  const response = await fetch(`${apiBase}/models`, { headers, signal: AbortSignal.timeout(15_000) })
  if (!response.ok) {
    throw new Error(`모델 목록을 가져오지 못했어 (${response.status})`)
  }
  const json = await response.json() as { data?: Array<{ id?: unknown }> }
  const ids = (json.data ?? []).map((entry) => (typeof entry.id === 'string' ? entry.id : '')).filter(Boolean)
  return [...new Set(ids)]
}

function buildHeaders(target: ChatCompletionTarget) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' }
  if (target.apiKey?.trim()) {
    headers.Authorization = `Bearer ${target.apiKey.trim()}`
  }
  return headers
}

/** The index of the nearest system or user message at or before `index`, or -1. */
function markableAtOrBefore(messages: ChatCompletionMessage[], index: number) {
  for (let cursor = Math.min(index, messages.length - 1); cursor >= 0; cursor -= 1) {
    const role = messages[cursor].role
    if (role === 'system' || role === 'user') return cursor
  }
  return -1
}

/** Anthropic refuses a request naming more than four cache breakpoints. */
const MAX_CACHE_MARKS = 4

/**
 * `content` with `cache_control` on its last text part, in the shape pi sends these gateways (a string becomes one text
 * part; an image after the text keeps its place), or null when no text can carry it (Anthropic refuses an empty or
 * whitespace-only text block once it is a block of its own, with an error that does not name the mark).
 */
function markedContent(content: ChatCompletionMessage['content']): unknown[] | null {
  if (typeof content === 'string') return content.trim() ? [{ type: 'text', text: content, cache_control: { type: 'ephemeral' } }] : null
  if (!Array.isArray(content)) return null
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const part = content[index]
    if (part.type === 'text' && part.text.trim()) return content.map((entry, at) => (at === index ? { ...entry, cache_control: { type: 'ephemeral' } } : entry))
  }
  return null
}

/**
 * Anthropic caches nothing by itself: a request names up to four breakpoints and the longest already-seen prefix
 * ending at one of them is read from cache. Marked here, in this order while breakpoints are left: the end of the
 * system prompt; the last message once tool rounds follow the latest user message (each round reads the one before
 * from cache), or in the first round the latest user message itself when `appTools` (tools beyond the chat's own are
 * offered, so tool rounds are likely; a reply or one-shot request without them pays no cache write for a message
 * nothing reads back); the message before the one carrying the reference block (everything up to there
 * survives the block moving); the persona before the system prompt's lore index and summary; and the message before
 * the latest user message. Marked content becomes text parts carrying `cache_control`; tool definitions stay unmarked.
 */
export function markCacheBreakpoints(messages: ChatCompletionMessage[], appTools = false): unknown[] {
  const marked = new Map<number, unknown[]>()
  let used = 0
  const mark = (index: number) => {
    if (index < 0 || used >= MAX_CACHE_MARKS || marked.has(index)) return false
    const content = markedContent(messages[index].content)
    if (!content) return false
    marked.set(index, content)
    used += 1
    return true
  }
  const systemIndex = messages.findIndex((message) => message.role === 'system')
  mark(systemIndex)
  const lastUser = messages.map((message) => message.role).lastIndexOf('user')
  if (lastUser < messages.length - 1) {
    // As pi does: the latest message with text to carry the mark, normally the last tool result.
    for (let index = messages.length - 1; index > lastUser; index -= 1) if (mark(index)) break
  } else if (appTools) mark(lastUser)
  const reference = messages.findIndex((message) => message.role === 'user' && contextPartsOf(message).some((part) => part.kind === 'reference'))
  if (reference > 0) mark(markableAtOrBefore(messages, reference - 1))
  // The system message ends with the lore index and the summary, which change now and then: the persona before them
  // gets its own mark, so a new summary does not make the whole character prompt miss.
  const systemMessage = systemIndex >= 0 ? messages[systemIndex] : null
  const systemText = systemMessage && typeof systemMessage.content === 'string' ? systemMessage.content : ''
  const memoryAt = systemMessage ? Math.min(...contextPartsOf(systemMessage).filter((part) => ['lore-index', 'constant-lore', 'summary'].includes(part.kind) && part.text)
    .map((part) => systemText.indexOf(part.text)).filter((index) => index > 0), Infinity) : Infinity
  if (marked.has(systemIndex) && Number.isFinite(memoryAt) && systemText.slice(0, memoryAt).trim() && used < MAX_CACHE_MARKS) {
    marked.set(systemIndex, [
      { type: 'text', text: systemText.slice(0, memoryAt), cache_control: { type: 'ephemeral' } },
      { type: 'text', text: systemText.slice(memoryAt), cache_control: { type: 'ephemeral' } },
    ])
    used += 1
  }
  if (lastUser > 0) mark(markableAtOrBefore(messages, lastUser - 1))
  return messages.map((message, index) => {
    const content = marked.get(index)
    return content ? { ...message, content } : message
  })
}

/**
 * `streamUsage`: a streamed request asks for the usage chunk at the end (`stream_options.include_usage`; OpenAI and
 * llama.cpp send it as a last chunk with empty `choices`), so the prompt token count is known for streamed replies too.
 * `appTools`: some offered tool is not the chat's own (see the request's `appTools`).
 */
export function buildBody(target: ChatCompletionTarget, messages: ChatCompletionMessage[], tools: ChatCompletionTool[], stream: boolean, streamUsage = stream, toolChoice?: 'none', appTools = false) {
  const body: Record<string, unknown> = { ...buildOpenAiGenerationFields(target.generation, target.thinkingSwitch), model: target.model, messages: target.promptCacheMarks ? markCacheBreakpoints(messages, appTools && tools.length > 0) : messages, stream }
  if (stream && streamUsage) {
    const options = body.stream_options
    body.stream_options = { ...(options && typeof options === 'object' && !Array.isArray(options) ? options : {}), include_usage: true }
  }
  if (tools.length > 0) {
    body.tools = tools
    if (toolChoice) body.tool_choice = toolChoice
  }
  return body
}

type ToolCallDraft = { id: string; name: string; arguments: string }

function readReasoning(delta: Record<string, unknown>) {
  const value = delta.reasoning_content ?? delta.reasoning
  return typeof value === 'string' ? value : ''
}

function finalizeToolCalls(drafts: Map<number, ToolCallDraft>): ChatCompletionToolCall[] {
  return [...drafts.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([, draft]) => draft.name)
    .map(([index, draft]) => ({
      id: draft.id || `call_${index}_${Date.now().toString(36)}`,
      type: 'function' as const,
      function: { name: draft.name, arguments: draft.arguments || '{}' },
    }))
}

/** Servers that ignore `stream: true` (or proxies that buffer) answer with one JSON body. */
function readJsonCompletion(json: unknown): ChatCompletionResult {
  const choice = (json as { choices?: Array<Record<string, unknown>> })?.choices?.[0] ?? {}
  const message = (choice.message ?? {}) as Record<string, unknown>
  const drafts = new Map<number, ToolCallDraft>()
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls as Array<Record<string, unknown>> : []
  toolCalls.forEach((call, index) => {
    const fn = (call.function ?? {}) as Record<string, unknown>
    drafts.set(index, { id: String(call.id ?? ''), name: String(fn.name ?? ''), arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) })
  })
  return {
    content: typeof message.content === 'string' ? message.content : '',
    reasoning: readReasoning(message),
    toolCalls: finalizeToolCalls(drafts),
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
    promptTokens: readPromptTokens(json),
    usage: readUsageCounts(json),
  }
}

/** A request is metered only once transport starts; its latency includes waiting for a slot. */
async function requestChatCompletion(meter: { sent: boolean; usage: LlmTokenCounts | null; output: string; queueMs: number | null; requests: PiRequestUsage[] }, params: {
  target: ChatCompletionTarget
  messages: ChatCompletionMessage[]
  tools?: ChatCompletionTool[]
  /**
   * Some offered tool is not the chat's own (the caller knows which are): tool rounds are likely, so the first round
   * gets a cache mark on the latest user message (markCacheBreakpoints).
   */
  appTools?: boolean
  refreshTools?: () => Promise<ChatCompletionTool[]>
  signal: AbortSignal
  onContent?: (text: string) => void
  onReasoning?: (text: string) => void
  /** Actual transport body, including cache/usage fallbacks; no headers. */
  onRequestBody?: (body: Record<string, unknown>, target: ChatCompletionTarget) => void
  /** One-shot background reactions fail without resending compatibility fallbacks. */
  allowCompatibilityFallback?: boolean
  callTool?: (name: string, args: Record<string, unknown>, id: string) => Promise<ChatMcpToolResult>
  /** The tools behind the catalog: pi routes a call to one of them by name through run_tool (pi runs offered tools only). */
  catalogued?: ReadonlySet<string>
  /** 'none': the tools stay in the request (and the prompt cache) but the model must answer in text. */
  toolChoice?: 'none'
  maxToolRounds?: number
  /** pi: ends the run's tools before the round limit, asked after each round (see skillLoopStuck). */
  toolsDone?: () => boolean
  research?: import('./chatResearch').ChatResearchExecution
  /** Hang up on a model that starts looping and cut the loop off (finishReason 'repetition', see repetitionGuard). */
  stopLoops?: boolean
}): Promise<ChatCompletionResult> {
  const queuedAt = Date.now()
  const release = await acquireLlmRequestSlot(params.target.providerName, params.target.maxConcurrentRequests ?? 1, params.signal)
  meter.queueMs = Date.now() - queuedAt
  const controller = new AbortController()
  const signal = controller.signal
  const abort = () => controller.abort(params.signal.reason)
  if (params.signal.aborted) abort()
  else params.signal.addEventListener('abort', abort, { once: true })
  let requestTimer: NodeJS.Timeout | null = null
  let reader: ReadableStreamDefaultReader<string> | null = null
  // A pi run is a whole agent run (many requests and tool calls): pi applies the limit to each request instead.
  if (params.target.timeoutMs != null && params.target.transport !== 'pi') {
    requestTimer = setTimeout(() => controller.abort(new DOMException(`LLM 요청 제한 시간을 초과했어 (${params.target.timeoutMs}ms).`, 'TimeoutError')), params.target.timeoutMs)
  }
  try {
    if (params.target.transport === 'claude-code') {
      signal.throwIfAborted()
      const claudeTools = params.toolChoice === 'none' ? [] : params.tools ?? []
      params.onRequestBody?.({ model: params.target.model, messages: params.messages, tools: claudeTools, transport: 'claude-code' }, params.target)
      meter.sent = true
      return await streamClaudeChatCompletion({ ...params, tools: claudeTools, signal })
    }
    if (params.target.transport === 'pi') {
      signal.throwIfAborted()
      const piTools = params.toolChoice === 'none' ? [] : params.tools ?? []
      params.onRequestBody?.({ model: params.target.model, messages: params.messages, tools: piTools, transport: 'pi' }, params.target)
      meter.sent = true
      return await streamPiChatCompletion({ ...params, tools: piTools, signal, onRequest: (request) => { meter.requests.push(request) } })
    }
    let streamUsage = (streamUsageRefused.get(toolsKey(params.target)) ?? 0) <= Date.now()
    let toolChoiceRefused = false
    const request = async (target: ChatCompletionTarget) => {
      assertLlmReachable(target)
      const body = buildBody(target, params.messages, toolsRefusedBy(target) || (toolChoiceRefused && params.toolChoice) ? [] : params.tools ?? [], true, streamUsage, params.toolChoice, params.appTools)
      params.onRequestBody?.(body, target)
      signal.throwIfAborted()
      meter.sent = true
      return fetch(target.endpoint, {
        method: 'POST',
        headers: buildHeaders(target),
        body: JSON.stringify(body),
        signal,
      }).then((response) => {
        unreachable.delete(target.providerName)
        return response
      }, (error: unknown) => {
        if (signal.aborted) throw error
        throw llmConnectError(target, error)
      })
    }
    let target = cacheMarksRefusedBy(params.target) ? { ...params.target, promptCacheMarks: false } : params.target
    let response: Response
    let rateLimited = false
    let capFitted = false
    for (;;) {
      signal.throwIfAborted()
      response = await request(target)
      if (response.ok) break
      const errorText = await response.text().catch(() => '')
      signal.throwIfAborted()
      // Rate limited (OpenRouter free models and the like): wait as the server asks, once, when that is short.
      if (params.allowCompatibilityFallback !== false && response.status === 429 && !rateLimited) {
        const retryAfter = response.headers.get('retry-after')
        const seconds = retryAfter === null ? NaN : Number(retryAfter)
        const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : 2000
        if (wait <= 10_000) {
          rateLimited = true
          await delay(wait, undefined, { signal })
          continue
        }
      }
      // A server that does not know cache_control rejects the whole request; the marks are an optimization, so retry without them.
      if (params.allowCompatibilityFallback !== false && target.promptCacheMarks && isCacheMarksRefusal(response.status, errorText)) {
        console.warn(`[llm-chat] ${params.target.displayName}: request with cache marks rejected (${errorText.slice(0, 200)}); retrying without`)
        target = { ...target, promptCacheMarks: false }
        noteCacheMarksRefused(target)
        continue
      }
      // Likewise the usage chunk: a server that names stream_options in its refusal gets the request without it.
      if (params.allowCompatibilityFallback !== false && response.status === 400 && streamUsage && errorText.includes('stream_options')) {
        streamUsage = false
        streamUsageRefused.set(toolsKey(target), Date.now() + 60 * 60_000)
        continue
      }
      // A server that does not take tool_choice gets the old last round: no tools at all.
      if (params.allowCompatibilityFallback !== false && response.status === 400 && params.toolChoice && !toolChoiceRefused && errorText.includes('tool_choice')) {
        toolChoiceRefused = true
        continue
      }
      // A model that cannot take tools still answers in text: remember it and send the request without them.
      if (params.allowCompatibilityFallback !== false && response.status === 400 && (params.tools?.length ?? 0) > 0 && !toolsRefusedBy(target) && isToolsRefusal(errorText)) {
        console.warn(`[llm-chat] ${params.target.displayName} (${target.model}): tools refused (${errorText.slice(0, 200)}); sending without tools for ${TOOLS_REFUSED_TTL_MS / 60_000} min`)
        toolsRefused.set(toolsKey(target), Date.now() + TOOLS_REFUSED_TTL_MS)
        continue
      }
      // A server that names its context size in a refusal sizes the next request (see serverContextLimit).
      if (response.status === 400 && /context/i.test(errorText)) learnServerContextLimit(target, errorText)
      // max_tokens is a ceiling, not a booking: a cap the prompt leaves no room for goes again, once, cut to the room
      // the server names (Strata, vLLM refuse prompt + max_tokens over the context instead of shortening it).
      if (response.status === 400 && !capFitted && /context/i.test(errorText)) {
        const sent = target.generation.maxTokens
        const room = replyRoomFromRefusal(errorText)
        if (typeof sent === 'number' && room !== null && room >= MIN_FITTED_REPLY_TOKENS && room < sent) {
          capFitted = true
          target = { ...target, generation: { ...target.generation, maxTokens: room } }
          continue
        }
      }
      throw new LlmRequestError(`LLM 요청 실패 (${response.status}): ${errorText.slice(0, 500) || response.statusText}`, response.status)
    }
    if (!response.body || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
      const read = readJsonCompletion(await response.json())
      meter.usage = read.usage ?? null
      signal.throwIfAborted()
      const unlooped = params.stopLoops ? withoutRepetition(read.content) : read.content
      const reasoning = params.stopLoops ? withoutRepetition(read.reasoning) : read.reasoning
      const result = unlooped === read.content && reasoning === read.reasoning ? read : { ...read, content: unlooped, reasoning, toolCalls: [], finishReason: 'repetition' }
      if (result.content) params.onContent?.(result.content)
      if (result.reasoning) params.onReasoning?.(result.reasoning)
      return result
    }

    let content = ''
    let reasoning = ''
    let finishReason: string | null = null
    let promptTokens: number | null = null
    let usage: LlmTokenCounts | null = null
    const drafts = new Map<number, ToolCallDraft>()
    reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    const watch = createRepetitionWatch()
    const reasoningWatch = params.stopLoops ? createRepetitionWatch() : null
    let looping = false
    const loopResult = () => {
      const kept = withoutRepetition(content)
      return { content: kept, reasoning: withoutRepetition(reasoning), toolCalls: [], finishReason: 'repetition', promptTokens, usage, loopCut: content.length - kept.length }
    }

    const handleEvent = (data: string) => {
      if (!data || data === '[DONE]') {
        return
      }
      let json: Record<string, unknown>
      try {
        json = JSON.parse(data)
      } catch {
        return
      }
      promptTokens = readPromptTokens(json) ?? promptTokens
      usage = readUsageCounts(json) ?? usage
      meter.usage = usage
      if (json.error) {
        const error = json.error as { message?: string; code?: unknown; status?: unknown }
        const status = Number(error.status ?? error.code)
        throw new LlmRequestError(`LLM 오류: ${error.message ?? JSON.stringify(json.error)}`, Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined)
      }
      const choice = (json.choices as Array<Record<string, unknown>> | undefined)?.[0]
      if (!choice) {
        return
      }
      const delta = (choice.delta ?? {}) as Record<string, unknown>
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content
        params.onContent?.(delta.content)
        if (params.stopLoops && watch.looping(content)) looping = true
      }
      const reasoningDelta = readReasoning(delta)
      if (reasoningDelta) {
        reasoning += reasoningDelta
        params.onReasoning?.(reasoningDelta)
        if (reasoningWatch?.looping(reasoning)) looping = true
      }
      for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls as Array<Record<string, unknown>> : []) {
        const index = typeof call.index === 'number' ? call.index : drafts.size
        const draft = drafts.get(index) ?? { id: '', name: '', arguments: '' }
        const fn = (call.function ?? {}) as Record<string, unknown>
        if (typeof call.id === 'string' && call.id) draft.id = call.id
        if (typeof fn.name === 'string') draft.name += fn.name
        if (typeof fn.arguments === 'string') draft.arguments += fn.arguments
        meter.output += (typeof fn.name === 'string' ? fn.name : '') + (typeof fn.arguments === 'string' ? fn.arguments : '')
        drafts.set(index, draft)
      }
      if (typeof choice.finish_reason === 'string') {
        finishReason = choice.finish_reason
      }
    }

    for (;;) {
      const { value, done } = await reader.read()
      if (done) {
        break
      }
      buffer += value
      let boundary = buffer.search(/\r?\n\r?\n/)
      while (boundary >= 0 && !looping) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, '')
        const data = block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        handleEvent(data)
        boundary = buffer.search(/\r?\n\r?\n/)
      }
      // A looping model would write on to the cap: hang up and keep what came before the loop.
      if (looping) {
        await reader.cancel().catch(() => {})
        return loopResult()
      }
    }
    if (buffer.trim()) {
      handleEvent(buffer.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n'))
    }

    return looping ? loopResult() : { content, reasoning, toolCalls: finalizeToolCalls(drafts), finishReason, promptTokens, usage }
  } catch (error) {
    // Parsing/provider errors must close the transport before its slot can be reused.
    controller.abort(error)
    await reader?.cancel().catch(() => undefined)
    signal.throwIfAborted()
    throw error
  } finally {
    if (requestTimer) clearTimeout(requestTimer)
    params.signal.removeEventListener('abort', abort)
    reader?.releaseLock()
    release()
  }
}

type ChatCompletionParams = Parameters<typeof requestChatCompletion>[1]

/**
 * One chat-completions request, streamed. Content and reasoning deltas are reported as they arrive; tool calls are
 * assembled from their deltas and returned once the model stops. Every request that got to the model goes into the
 * usage ledger under `usage` (what it was for), with estimated counts when the server reports none.
 */
async function meteredChatCompletion(params: ChatCompletionParams & {
  usage?: LlmUsageTag
  /** false: the outcome says nothing about the connection (a probe trying settings that may be refused). */
  recordHealth?: boolean
}): Promise<ChatCompletionResult> {
  const startedAt = Date.now()
  const meter = { sent: false, usage: null as LlmTokenCounts | null, output: '', queueMs: null as number | null, requests: [] as PiRequestUsage[] }
  let firstTokenMs: number | null = null
  const prepMs = params.usage?.purpose === 'chat' ? takeReplyPrepMs(startedAt) : null
  const prefix = promptPrefixHash(params.messages.filter((message) => message.role === 'system').map((message) => message.content), params.tools ?? [])
  const noteOutput = (text: string) => {
    if (text && firstTokenMs === null) firstTokenMs = Math.max(0, Date.now() - startedAt - (meter.queueMs ?? 0))
    meter.output += text
  }
  const record = (result: ChatCompletionResult | null) => {
    const { requests } = meter
    const reported = requests.length > 0 ? requests.some((request) => request.tokens) : Boolean(result?.usage ?? meter.usage)
    const estimate = !reported && (result !== null || meter.output.length > 0) ? {
      inputTokens: rawMessagesEstimate(params.messages, params.tools ?? []),
      cachedInputTokens: 0,
      outputTokens: rawTokenEstimate(result ? result.content + result.reasoning + result.toolCalls.map((call) => call.function.name + call.function.arguments).join('') : meter.output),
    } : null
    const event = {
      ...(params.usage ?? { purpose: 'other' as const }),
      engine: params.target.transport === 'claude-code' ? 'claude-code' as const : 'api' as const,
      providerName: params.target.providerName,
      model: params.target.model,
      promptPrefixHash: prefix,
    }
    if (requests.length === 0) {
      recordLlmUsage({ ...event, tokens: result?.usage ?? meter.usage ?? estimate, estimated: Boolean(estimate), latencyMs: Date.now() - startedAt, queueMs: meter.queueMs, firstTokenMs, prepMs, ok: result !== null })
      return
    }
    // A pi run: one row per provider request it made, its rounds numbered in order. Its compaction summaries fold the
    // session for this reply and count as summaries outside the rounds. The run's slot wait and first output go on
    // the first row and the first round; an estimate for a run no request reported goes on its last reply request.
    const replies = requests.map((request) => !request.compaction)
    const estimateAt = replies.includes(true) ? replies.lastIndexOf(true) : requests.length - 1
    let round = 0
    requests.forEach((request, index) => {
      const own = request.compaction ? null : ++round
      const estimated = Boolean(estimate) && index === estimateAt
      recordLlmUsage({
        ...event,
        ...(request.compaction ? { purpose: 'summary' as const } : {}),
        round: own,
        tokens: request.tokens ?? (estimated ? estimate : null),
        estimated,
        latencyMs: request.latencyMs ?? 0,
        queueMs: index === 0 ? meter.queueMs : null,
        firstTokenMs: own === 1 ? firstTokenMs : null,
        prepMs: own === 1 ? prepMs : null,
        ok: request.ok,
      })
    })
  }
  try {
    const result = await requestChatCompletion(meter, {
      ...params,
      onContent: (text) => { noteOutput(text); params.onContent?.(text) },
      onReasoning: (text) => { noteOutput(text); params.onReasoning?.(text) },
    })
    record(result)
    if (params.recordHealth !== false) recordRequestOutcome(params.target.providerName, params.target.model, null)
    return result
  } catch (error) {
    if (meter.sent) record(null)
    // A cancel by the person (or the turn) says nothing about the connection.
    if (params.recordHealth !== false && !params.signal.aborted) recordRequestOutcome(params.target.providerName, params.target.model, error)
    throw error
  }
}

/** Retry an API request before any text/reasoning output; session transports own their provider retries. */
export async function streamChatCompletion(params: Parameters<typeof meteredChatCompletion>[0] & {
  retry?: boolean
  canRetry?: () => boolean
}): Promise<ChatCompletionResult> {
  let outputStarted = false
  const request = () => meteredChatCompletion({
    ...params,
    onContent: (text) => { outputStarted ||= Boolean(text); params.onContent?.(text) },
    onReasoning: (text) => { outputStarted ||= Boolean(text); params.onReasoning?.(text) },
  })
  if (params.target.transport || params.retry === false) return request()
  return retryLlmRequest(request, { signal: params.signal, canRetry: () => !outputStarted && params.canRetry?.() !== false })
}

/** One non-streamed completion (summaries). */
export async function completeChat(target: ChatCompletionTarget, messages: ChatCompletionMessage[], signal: AbortSignal, usage?: LlmUsageTag) {
  const result = await streamChatCompletion({ target, messages, signal, usage })
  return result.content.trim()
}

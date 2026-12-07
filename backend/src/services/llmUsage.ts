import { rawTokenEstimate } from '@conai/shared'
import { getUserSettingsDb } from '../database/userSettingsDb'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

/** What a model request was for. The dashboard folds the small ones (translation, suggestions, asset work) together. */
export type LlmUsagePurpose = 'chat' | 'summary' | 'judge' | 'translation' | 'suggestion' | 'asset_vision' | 'appearance' | 'image_prompt' | 'workflow' | 'plugin' | 'web_search' | 'other'
/** How the request reached the model: an API connection, a subscription CLI, or the TypeSafe judge API. */
export type LlmUsageEngine = 'api' | 'claude-code' | 'codex' | 'typesafe'

/** Who asked, given by the caller of a completion. */
export type LlmUsageTag = { purpose: LlmUsagePurpose; profileId?: number | null; threadId?: number | null; replyId?: string | null; taskId?: number | null; round?: number | null }

/** `prep`: when the reply's preparation began; its first chat request takes the elapsed time once (see takeReplyPrepMs). */
type UsageContext = Pick<LlmUsageTag, 'threadId' | 'replyId' | 'taskId'> & { prep?: { startedAt: number; taken?: boolean } }
const usageContext = new AsyncLocalStorage<UsageContext>()
export function currentLlmUsageContext(): Readonly<UsageContext> {
  return usageContext.getStore() ?? {}
}
/** Server-bound identity follows auxiliary requests and background work without storing prompt content. */
export function withLlmUsageContext<T>(context: UsageContext, run: () => T): T {
  const previous = usageContext.getStore()
  const base: UsageContext = (previous?.threadId === context.threadId ? previous : undefined) ?? {}
  const next = { ...base, ...context }
  // A new reply starts its preparation clock; nested scopes of the same reply share it.
  if (next.replyId && next.replyId !== base.replyId) next.prep = { startedAt: Date.now() }
  return usageContext.run(next, run)
}

/** Time from the reply's preparation start to its first model request; null after the first call or outside a reply. */
export function takeReplyPrepMs(requestAt = Date.now()): number | null {
  const prep = usageContext.getStore()?.prep
  if (!prep || prep.taken) return null
  prep.taken = true
  return Math.max(0, requestAt - prep.startedAt)
}

/** Short fingerprint of the cacheable request prefix (system prompt + tool definitions): a change means the prefix cache broke. */
export function promptPrefixHash(system: unknown, tools: unknown): string {
  return createHash('sha256').update(JSON.stringify([system, tools])).digest('hex').slice(0, 16)
}

/** `inputTokens` is the whole prompt: cache reads (`cachedInputTokens`) and writes (`cacheWriteInputTokens`, when reported) included. */
export type LlmTokenCounts = { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; outputTokens: number }

export type LlmUsageEvent = LlmUsageTag & {
  engine: LlmUsageEngine
  providerName: string
  model: string
  tokens: LlmTokenCounts | null
  /** The counts are our estimate: the server reported none. */
  estimated?: boolean
  latencyMs: number
  queueMs?: number | null
  /** Time from acquiring the connection slot to the first text/reasoning output. */
  firstTokenMs?: number | null
  /** Time from the reply's preparation start to this request (first request of a reply only); TTFT = prepMs + firstTokenMs. */
  prepMs?: number | null
  /** promptPrefixHash of the request. */
  promptPrefixHash?: string | null
  ok: boolean
}

const RETENTION_DAYS = 90
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000
let lastPrune = 0
let ledgerWarned = false

function count(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/**
 * Token counts from a response's `usage`: OpenAI style (`prompt_tokens`, `completion_tokens`, cache reads and writes
 * under `prompt_tokens_details` or, from LiteLLM, beside them), Anthropic style (`input_tokens` plus cache reads and
 * writes) or Ollama's top-level counts. Null when the body reports nothing.
 */
export function readUsageCounts(json: unknown): LlmTokenCounts | null {
  const body = json as Record<string, unknown> | null
  if (!body || typeof body !== 'object') return null
  const usage = body.usage as Record<string, unknown> | undefined
  if (usage && typeof usage === 'object') {
    if (typeof usage.prompt_tokens === 'number' || typeof usage.completion_tokens === 'number') {
      const details = usage.prompt_tokens_details as Record<string, unknown> | undefined
      const written = count(details?.cache_write_tokens ?? usage.cache_creation_input_tokens)
      return {
        inputTokens: count(usage.prompt_tokens),
        cachedInputTokens: count(details?.cached_tokens ?? usage.cache_read_input_tokens),
        ...(written ? { cacheWriteInputTokens: written } : {}),
        outputTokens: count(usage.completion_tokens),
      }
    }
    if (typeof usage.input_tokens === 'number' || typeof usage.output_tokens === 'number') {
      const cached = count(usage.cache_read_input_tokens)
      const written = count(usage.cache_creation_input_tokens)
      return { inputTokens: count(usage.input_tokens) + written + cached, cachedInputTokens: cached, ...(written ? { cacheWriteInputTokens: written } : {}), outputTokens: count(usage.output_tokens) }
    }
  }
  if (typeof body.prompt_eval_count === 'number' || typeof body.eval_count === 'number') {
    return { inputTokens: count(body.prompt_eval_count), cachedInputTokens: 0, outputTokens: count(body.eval_count) }
  }
  return null
}

/** Shared with the profile editor's prompt rows, so both show the same rough count. */
export { rawTokenEstimate }

type EstimatedMessage = { role: string; content: unknown }

export function rawMessagesEstimate(messages: EstimatedMessage[], tools: unknown[] = []) {
  // App tools supply <=512px previews. Reserve an approximate image allowance instead of
  // counting their base64 transport encoding as text tokens; provider tokenizers differ.
  let imageCount = 0
  const textMessages = messages.map((message) => message.role === 'user' && Array.isArray(message.content)
    ? { ...message, content: (message.content as Array<{ type?: string }>).map((part) => {
      if (part.type !== 'image_url') return part
      imageCount += 1
      return { type: 'image_url', image_url: { url: '(image)' } }
    }) }
    : message)
  return rawTokenEstimate(JSON.stringify(textMessages) + (tools.length > 0 ? JSON.stringify(tools) : '')) + imageCount * 2048
}

/** Distinguishes an explicit caller stop from a timeout; a stopped request can still have consumed tokens. */
export function isCallerAbort(signal: AbortSignal) {
  if (!signal.aborted) return false
  const reason = signal.reason as { name?: unknown } | undefined
  return reason?.name !== 'TimeoutError'
}

/** One model request into the ledger. Never throws: the meter must not break the request it measures. */
export function recordLlmUsage(event: LlmUsageEvent) {
  try {
    const db = getUserSettingsDb()
    const context = usageContext.getStore()
    const bound = { ...(event.threadId != null && context?.threadId !== event.threadId ? {} : context), ...event }
    db.transaction(() => {
      db.prepare(`
        INSERT INTO llm_usage_events (purpose, engine, provider_name, model, profile_id, thread_id, input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, estimated, latency_ms, ok, reply_id, task_id, round, queue_ms, first_token_ms, prep_ms, prompt_prefix_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        bound.purpose, bound.engine, bound.providerName, bound.model, bound.profileId ?? null, bound.threadId ?? null,
        count(bound.tokens?.inputTokens), count(bound.tokens?.cachedInputTokens), count(bound.tokens?.cacheWriteInputTokens), count(bound.tokens?.outputTokens),
        bound.estimated ? 1 : 0, count(bound.latencyMs), bound.ok ? 1 : 0,
        bound.replyId ?? null, bound.taskId ?? null, bound.round ?? null, bound.queueMs == null ? null : count(bound.queueMs), bound.firstTokenMs == null ? null : count(bound.firstTokenMs),
        bound.prepMs == null ? null : count(bound.prepMs), bound.promptPrefixHash ?? null,
      )
      // Keep cumulative task usage beyond the ledger's retention, atomically with the request record.
      if (bound.taskId != null && bound.threadId != null) db.prepare(`UPDATE chat_tasks
        SET used = json_set(used, '$.tokens', COALESCE(json_extract(used, '$.tokens'), 0) + ?)
        WHERE id = ? AND thread_id = ?`).run(count(bound.tokens?.inputTokens) + count(bound.tokens?.outputTokens), bound.taskId, bound.threadId)
    })()
    const now = Date.now()
    if (now - lastPrune >= PRUNE_INTERVAL_MS) {
      lastPrune = now
      db.prepare(`DELETE FROM llm_usage_events WHERE created_at < datetime('now', ?)`).run(`-${RETENTION_DAYS} days`)
    }
  } catch (error) {
    // Once per process: a broken ledger would otherwise warn on every request.
    if (!ledgerWarned) console.warn('[llm-usage] could not record a request:', error instanceof Error ? error.message : error)
    ledgerWarned = true
  }
}

type Totals = { requests: number; failed: number; inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; outputTokens: number; estimatedRequests: number; averageLatencyMs: number | null; averageQueueMs: number | null; averageFirstTokenMs: number | null; averagePrepMs: number | null }

export type LlmUsageSummary = {
  days: number
  totals: Totals
  /** One entry per local day of the period, oldest first, including days without requests. */
  daily: Array<{ date: string; requests: number; failed: number; inputTokens: number; outputTokens: number; averageLatencyMs: number | null }>
  byPurpose: Array<{ date: string; purpose: LlmUsagePurpose; requests: number; tokens: number }>
  byModel: Array<{ date: string; providerName: string; model: string; requests: number; tokens: number }>
  models: Array<Totals & { providerName: string; model: string; engine: LlmUsageEngine }>
}

const TOTAL_COLUMNS = `COUNT(*) AS requests, SUM(1 - ok) AS failed, SUM(input_tokens) AS inputTokens, SUM(cached_input_tokens) AS cachedInputTokens,
  SUM(cache_write_input_tokens) AS cacheWriteInputTokens, SUM(output_tokens) AS outputTokens, SUM(estimated) AS estimatedRequests, AVG(CASE WHEN latency_ms > 0 THEN latency_ms END) AS averageLatencyMs,
  AVG(queue_ms) AS averageQueueMs, AVG(first_token_ms) AS averageFirstTokenMs, AVG(prep_ms) AS averagePrepMs`

function totalsOf(row: Record<string, unknown> | undefined): Totals {
  const average = row?.averageLatencyMs
  return {
    requests: count(row?.requests), failed: count(row?.failed), inputTokens: count(row?.inputTokens), cachedInputTokens: count(row?.cachedInputTokens),
    cacheWriteInputTokens: count(row?.cacheWriteInputTokens), outputTokens: count(row?.outputTokens), estimatedRequests: count(row?.estimatedRequests), averageLatencyMs: typeof average === 'number' ? Math.round(average) : null,
    averageQueueMs: typeof row?.averageQueueMs === 'number' ? Math.round(row.averageQueueMs) : null,
    averageFirstTokenMs: typeof row?.averageFirstTokenMs === 'number' ? Math.round(row.averageFirstTokenMs) : null,
    averagePrepMs: typeof row?.averagePrepMs === 'number' ? Math.round(row.averagePrepMs) : null,
  }
}

/**
 * The dashboard's numbers for the last `days` local days. `offsetMinutes` is the viewer's UTC offset (KST = 540): days
 * are cut at the viewer's midnight, not the server's.
 */
export function buildLlmUsageSummary(days: number, offsetMinutes = 0): LlmUsageSummary {
  const db = getUserSettingsDb()
  const shift = `${offsetMinutes >= 0 ? '+' : ''}${Math.round(offsetMinutes)} minutes`
  const localDate = `date(created_at, '${shift}')`
  const today = (db.prepare(`SELECT date('now', ?) AS today`).get(shift) as { today: string }).today
  const todayStart = Date.parse(`${today}T00:00:00Z`)
  const dates = Array.from({ length: days }, (_, index) => new Date(todayStart - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10))
  const since = new Date(Date.parse(`${dates[0]}T00:00:00Z`) - Math.round(offsetMinutes) * 60_000).toISOString().slice(0, 19).replace('T', ' ')
  const where = 'WHERE created_at >= ?'

  const totals = totalsOf(db.prepare(`SELECT ${TOTAL_COLUMNS} FROM llm_usage_events ${where}`).get(since) as Record<string, unknown>)
  const dailyRows = new Map((db.prepare(`
    SELECT ${localDate} AS date, COUNT(*) AS requests, SUM(1 - ok) AS failed, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
      AVG(CASE WHEN latency_ms > 0 THEN latency_ms END) AS averageLatencyMs
    FROM llm_usage_events ${where} GROUP BY date
  `).all(since) as Array<Record<string, unknown>>).map((row) => [String(row.date), row]))
  const daily = dates.map((date) => {
    const row = dailyRows.get(date)
    const average = row?.averageLatencyMs
    return { date, requests: count(row?.requests), failed: count(row?.failed), inputTokens: count(row?.inputTokens), outputTokens: count(row?.outputTokens), averageLatencyMs: typeof average === 'number' ? Math.round(average) : null }
  })
  const byPurpose = (db.prepare(`
    SELECT ${localDate} AS date, purpose, COUNT(*) AS requests, SUM(input_tokens + output_tokens) AS tokens
    FROM llm_usage_events ${where} GROUP BY date, purpose ORDER BY date
  `).all(since) as Array<Record<string, unknown>>).map((row) => ({ date: String(row.date), purpose: row.purpose as LlmUsagePurpose, requests: count(row.requests), tokens: count(row.tokens) }))
  const byModel = (db.prepare(`
    SELECT ${localDate} AS date, provider_name AS providerName, model, COUNT(*) AS requests, SUM(input_tokens + output_tokens) AS tokens
    FROM llm_usage_events ${where} GROUP BY date, provider_name, model ORDER BY date
  `).all(since) as Array<Record<string, unknown>>).map((row) => ({ date: String(row.date), providerName: String(row.providerName), model: String(row.model), requests: count(row.requests), tokens: count(row.tokens) }))
  const models = (db.prepare(`
    SELECT provider_name AS providerName, model, MAX(engine) AS engine, ${TOTAL_COLUMNS}
    FROM llm_usage_events ${where} GROUP BY provider_name, model ORDER BY SUM(input_tokens + output_tokens) DESC, COUNT(*) DESC
  `).all(since) as Array<Record<string, unknown>>).map((row) => ({ ...totalsOf(row), providerName: String(row.providerName), model: String(row.model), engine: row.engine as LlmUsageEngine }))
  return { days, totals, daily, byPurpose, byModel, models }
}

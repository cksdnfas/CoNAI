import type { ChatExecutionContext, ChatMessageRouting, ChatProposal, ChatRecipient } from '@conai/shared'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { isChatOrderReply } from './chatOrderRuns'
import { bindKnowledgeGenerationOperation } from '../posts/knowledge/knowledgeTaskObservations'

export type ReplyRouteInput = { messageId?: number; recipients?: ChatRecipient[] }
/** `onCard`: the running reply's stream, told of each card it stores (headless runs have none). */
type ReplyHandler = { context: ChatExecutionContext; signal: AbortSignal; route: (input: ReplyRouteInput) => ChatMessageRouting; onCard?: (proposal: ChatProposal) => void; repeated?: { key: string; count: number } }
const replies = new Map<string, ReplyHandler>()
const finishedListeners = new Set<(context: ChatExecutionContext) => void>()

export function onChatReplyFinished(listener: (context: ChatExecutionContext) => void) {
  finishedListeners.add(listener)
  return () => { finishedListeners.delete(listener) }
}

/** A valid user request takes precedence even while translation has not stored its user row yet. */
export function skipThreadGenerationReactions(threadId: number) {
  const db = getUserSettingsDb()
  db.transaction(() => {
    db.prepare(`INSERT OR IGNORE INTO chat_generation_reactions (reply_id, thread_id, state)
      SELECT DISTINCT reply_id, thread_id, 'skipped' FROM chat_generation_links WHERE thread_id = ? AND reaction_target = 1`).run(threadId)
    db.prepare("UPDATE chat_generation_reactions SET state = 'skipped', updated_at = CURRENT_TIMESTAMP WHERE thread_id = ? AND state IN ('pending', 'running')").run(threadId)
  }).immediate()
}

export function registerChatReply(context: ChatExecutionContext, signal: AbortSignal, route: ReplyHandler['route'], onCard?: ReplyHandler['onCard']) {
  if (!context.replyId) throw new Error('Missing reply identity')
  const entry: ReplyHandler = { context, signal, route, onCard }
  replies.set(context.replyId, entry)
  return () => {
    if (replies.get(context.replyId!) !== entry) return
    replies.delete(context.replyId!)
    for (const listener of finishedListeners) listener(context)
  }
}

/** Puts a card the reply just stored on that reply's stream; a reply that ended or has no stream is left alone. */
export function announceChatReplyCard(context: ChatExecutionContext, proposal: ChatProposal) {
  const entry = context.replyId ? replies.get(context.replyId) : undefined
  if (!entry?.onCard || entry.context.threadId !== context.threadId) return
  try { entry.onCard(proposal) } catch { /* the card is stored; the thread read still shows it */ }
}

export function requireActiveChatReply(context: ChatExecutionContext | undefined) {
  const entry = context?.replyId ? replies.get(context.replyId) : undefined
  if (!entry || entry.context.threadId !== context?.threadId || entry.context.profileId !== context.profileId || entry.signal.aborted) {
    throw new Error('This reply has ended or was interrupted. No new action can be routed from it.')
  }
  return entry
}

/** Counts a call the reply makes again right after itself; `key` null (any other call) starts over. */
export function countRepeatedCall(context: ChatExecutionContext | undefined, key: string | null) {
  const entry = context?.replyId ? replies.get(context.replyId) : undefined
  if (entry) entry.repeated = key === null ? undefined : { key, count: entry.repeated?.key === key ? entry.repeated.count + 1 : 1 }
}

/** How many times in a row the reply has made its latest counted call. */
export function repeatedCallCount(context: ChatExecutionContext | undefined) {
  return (context?.replyId ? replies.get(context.replyId)?.repeated?.count : undefined) ?? 0
}

export function routeChatReply(context: ChatExecutionContext | undefined, input: ReplyRouteInput) {
  return requireActiveChatReply(context).route(input)
}

/** Called at submission, before the model can stop polling or be interrupted. Never reassign an existing job. */
/** An order's jobs (see chatOrderRuns) land in the reply they were ordered for and never start a reaction message. */
export function linkChatGeneration(context: ChatExecutionContext | undefined, jobId: number) {
  if (!context?.replyId) return
  const db = getUserSettingsDb()
  const reacts = isChatOrderReply(context.threadId, context.replyId) ? 0 : 1
  db.prepare(`INSERT OR IGNORE INTO chat_generation_links (job_id, thread_id, reply_id, reaction_target)
    VALUES (?, ?, ?, COALESCE((SELECT CASE WHEN ? = 1 AND COALESCE(t.reaction_enabled_override, p.reaction_enabled) = 1 AND p.engine = 'llm' AND (t.kind = 'group' OR t.engine = 'llm') THEN 1 ELSE 0 END
    FROM codex_chat_threads t JOIN llm_chat_profiles p ON p.id = ? WHERE t.id = ?), 0))`)
    .run(jobId, context.threadId, context.replyId, reacts, context.profileId, context.threadId)
  bindKnowledgeGenerationOperation(context,jobId)
}

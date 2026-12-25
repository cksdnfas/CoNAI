import { getUserSettingsDb } from '../../database/userSettingsDb'
import { withFileStoreWrites } from '../fileStoreWriteTransaction'
import { LEGACY_SUMMARY_PLOT_SQL } from '../../database/userSettingsSchema'
import { publishRuntimeEvent } from '../runtime-events/runtimeEventBus'
import { CHAT_THREAD_TITLE_MAX_LENGTH as TITLE_MAX_LENGTH, type StoredFileEntry, type ChatMessageRouting, type ChatFileChange } from '@conai/shared'
import { FileStoreService, chatAttachmentOwner } from '../fileStoreService'
import { requirePrivateAttachmentDestination } from './chatAttachmentPrivacy'
import { parseBlockEdits, type BlockEdit } from './chatBlockState'
import { parseFlagSnapshots, type ChatFlagSnapshot } from './chatFlags'
import { parseChatMediaAttachments, type ChatMediaAttachment } from './chatMediaAttachments'
import { ChatSummaryStore } from './chatMemory'
import { cancelThreadSummary } from './chatSummaryRuns'
import { OwnedLorebookStore } from './chatLorebookFiles'
import { ChatProposalStore } from './chatProposals'
import { forgetReplyFileChanges, forgetThreadFileChanges } from './chatFileChanges'
import { notifySemanticChange } from '../embeddings/semanticSignal'
import { cancelAgentCallsForThread } from './chatAgentCalls'
import type { ChatModelPatch } from './chatModelOverride'
import type { ChatProfileEngine } from './chatProfiles'
import type { SessionRuntime } from './claudeChatSessions'
import type { ChatToolDirectiveSnapshot } from '@conai/shared'
import { readToolDirectiveSnapshot } from './chatToolDirective'

export type { ChatToolCall as CodexChatToolCall } from '@conai/shared'
import type { ChatToolCall as CodexChatToolCall } from '@conai/shared'

export type ChatEngine = 'codex' | 'llm'

export type StoredEngineSession = {
  session_runtime: SessionRuntime | null
  session_id: string | null
  session_system_hash: string | null
}

export type CodexChatThreadRecord = StoredEngineSession & {
  id: number
  account_id: number | null
  codex_thread_id: string | null
  title: string
  engine: ChatEngine
  profile_id: number | null
  /** Per-thread overrides (null inherits the profile, then the global LLM chat settings). */
  context_turns: number | null
  summary_enabled: 0 | 1 | null
  summary: string | null
  /** The last message folded into `summary`. */
  summary_until_message_id: number | null
  summary_updated_date: string | null
  context_revision: number
  /** Codex chats: the last model request's input tokens (the live context size) and the model's window. */
  codex_context_tokens: number | null
  codex_context_window: number | null
  /** Codex chats: tokens the Codex thread has used in total. */
  codex_input_tokens: number | null
  codex_cached_input_tokens: number | null
  codex_output_tokens: number | null
  /** Codex chats: JSON keys of lore entries already given to the Codex thread since its last compaction. */
  codex_lore_sent: string | null
  /** Codex chats: codexInstructionsFingerprint of the instructions the Codex thread started with (null: an older thread). */
  codex_instructions_fingerprint: string | null
  /** `group`: several profiles answer by @mention, `profile_id` being the representative. */
  kind: 'direct' | 'group'
  /** Group rooms: bot-to-bot wakes per user message and messages handed to a woken member (null: defaults). */
  group_chain_limit: number | null
  group_window_limit: number | null
  /** Group rooms: the judge preset that picks who answers and whether the room goes on (null: none). */
  judge_preset_id: number | null
  /** This chat's author's note (null: the profile's default) and its depth in turns before the end (null: the profile's lore depth). */
  author_note: string | null
  author_note_depth: number | null
  /** This chat's reply length cap in tokens (null: the profile's max tokens). */
  max_tokens: number | null
  reaction_enabled: 0 | 1 | null
  reaction_model_slot_id: number | null
  chat_model_slot_id: number | null
  chat_model: string | null
  /** JSON ids of the chat flags switched on in this chat. */
  flag_ids: string | null
  /** JSON hand edits of the display block state (see chatBlockState). */
  block_edits: string | null
  /** JSON ChatEngineChange[]: the profile engine switches this chat went through, shown as notices. */
  engine_changes: string | null
  /** The account's user profile (persona) in this chat; null is the plain user. */
  user_profile_id: number | null
  /** JSON ids of the owner's account lorebooks linked to this chat only (see chatLorebookFiles). */
  lorebook_ids: string | null
  /** save_lore saves right away (1), leaves a card (0), or follows the chat settings (null). */
  lore_auto_save: 0 | 1 | null
  /** The writable linked folder new summary stretches are also kept in (see chatMinutes); null: none. */
  minutes_folder_id?: string | null
  /** Why the last background summary failed; null once one succeeds. */
  summary_error: string | null
  /** The chat list: shown first / kept out of the list (in the archive). */
  pinned: 0 | 1
  archived: 0 | 1
  /** Branches: the chat and message copied from, and why (null on older branches and other chats). */
  branched_from_thread_id: number | null
  branched_at_message_id: number | null
  branch_purpose: ChatBranchPurpose | null
  /** The owner has read up to this message; replies after it are unread (null: none read). */
  last_read_message_id: number | null
  /** Its unread replies count on the shell badge: 1 on, 0 off, null the room kind's default (chatNotifyDefault). */
  notify: 0 | 1 | null
  created_date: string
  updated_date: string
}

/** `preserve`: the chat as it was before an edit rewrote it; `continue`: branched to go on from that point. */
export type ChatBranchPurpose = 'preserve' | 'continue'

/** Directory rows never read stored summaries, prompts, block edits or engine context. */
export type ChatThreadSummary = Pick<CodexChatThreadRecord,
  'id' | 'title' | 'engine' | 'profile_id' | 'kind' | 'pinned' | 'archived' | 'notify' |
  'branched_from_thread_id' | 'branched_at_message_id' | 'branch_purpose' | 'created_date' | 'updated_date'>

export type ChatThreadListOptions = {
  archive?: 'all' | 'active' | 'archived'
  pinned?: boolean
  kind?: 'direct' | 'group'
  query?: string
  pinnedFirst?: boolean
  limit?: number
  cursor?: string
  /** Legacy MCP offset, applied in SQL; new callers should use the activity cursor. */
  offset?: number
}

const THREAD_SUMMARY_COLUMNS = `t.id, t.title, t.engine, t.profile_id, t.kind, t.pinned, t.archived, t.notify,
  t.branched_from_thread_id, t.branched_at_message_id, t.branch_purpose, t.created_date, t.updated_date`

function threadListFilter(accountId: number | null, options: ChatThreadListOptions) {
  const where = ['t.account_id IS ?']
  const values: Array<string | number | null> = [accountId]
  if (options.archive && options.archive !== 'all') {
    where.push('t.archived = ?')
    values.push(options.archive === 'archived' ? 1 : 0)
  }
  if (options.pinned !== undefined) { where.push('t.pinned = ?'); values.push(options.pinned ? 1 : 0) }
  if (options.kind) { where.push('t.kind = ?'); values.push(options.kind) }
  const search = options.query?.trim()
  if (search) {
    // Membership is searched inside an already account-scoped room, never used to grant room access.
    where.push(`(instr(lower(t.title), lower(?)) > 0
      OR (t.kind = 'direct' AND instr(lower(COALESCE((SELECT name FROM llm_chat_profiles WHERE id = t.profile_id), '#' || t.profile_id, '')), lower(?)) > 0)
      OR (t.kind = 'group' AND EXISTS (
        SELECT 1 FROM chat_group_members gm LEFT JOIN llm_chat_profiles p ON p.id = gm.profile_id
        WHERE gm.thread_id = t.id AND instr(lower(COALESCE(p.name, '#' || gm.profile_id)), lower(?)) > 0))
      OR (trim(t.title) = '' AND t.profile_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM chat_group_members gm WHERE gm.thread_id = t.id)
        AND instr('채팅 ' || t.id, ?) > 0))`)
    values.push(search, search, search, search)
  }
  if (options.cursor !== undefined) {
    let cursor: unknown
    try { cursor = JSON.parse(Buffer.from(options.cursor, 'base64url').toString('utf8')) } catch { /* Validated below. */ }
    if (!Array.isArray(cursor) || cursor.length !== 3 || (cursor[0] !== 0 && cursor[0] !== 1)
      || typeof cursor[1] !== 'string' || cursor[1].length > 100
      || !Number.isSafeInteger(cursor[2]) || cursor[2] < 1) throw new TypeError('Invalid thread cursor')
    if (options.pinnedFirst) {
      where.push('(t.pinned, t.updated_date, t.id) < (?, ?, ?)')
      values.push(cursor[0], cursor[1], cursor[2])
    } else {
      where.push('(t.updated_date, t.id) < (?, ?)')
      values.push(cursor[1], cursor[2])
    }
  }
  return { where: where.join(' AND '), values }
}

/** The chat list's line under a title: the latest message, flattened to plain text. */
export type ChatThreadPreview = { text: string; role: 'user' | 'assistant'; media: boolean; files: boolean }

const PREVIEW_MAX_LENGTH = 120

/** A message as one plain line: no fenced blocks (display blocks, code), reasoning, tags or markdown marks. */
export function previewText(content: string) {
  return content
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ')
    .replace(/<[^>\n]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`#>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, PREVIEW_MAX_LENGTH)
}

export type CodexChatMessageRecord = {
  routing?: ChatMessageRouting | null
  alternatives: ChatMessageAlternative[]
  active_alternative: number
  attachments?: StoredFileEntry[]
  mediaAttachments?: ChatMediaAttachment[]
  id: number
  thread_id: number
  role: 'user' | 'assistant'
  /** What the model sees (English in chats with a translation model). */
  content: string
  /** Chats with a translation model: what the reader sees (the user's own words, or the reply translated). */
  display_content?: string | null
  /** Group rooms: the profile that wrote this reply. Null for the user and in direct chats. */
  speaker_profile_id: number | null
  tool_calls: CodexChatToolCall[]
  status: 'completed' | 'failed' | 'interrupted'
  error: string | null
  /** LLM replies: the provider's finish_reason of the last round; 'length' means the token cap cut the reply. */
  finish_reason: string | null
  /** LLM replies: JSON of what the request for it carried (see ChatContextMeta). */
  context_meta?: string | null
  /** User messages: the chat flags that were on when it was sent. */
  flags?: ChatFlagSnapshot[]
  toolDirective?: ChatToolDirectiveSnapshot
  /** Replies: the text files their tools wrote (derived when reading; see chatFileChanges). */
  fileChanges?: ChatFileChange[]
  created_date: string
}

export type ChatMessageAlternative = {
  routing?: ChatMessageRouting | null
  content: string
  display_content?: string | null
  tool_calls: CodexChatToolCall[]
  created_at: string
  status: CodexChatMessageRecord['status']
  error: string | null
  finish_reason?: string | null
  context_meta?: string | null
}

type StoredMessageRow = Omit<CodexChatMessageRecord, 'tool_calls' | 'alternatives' | 'flags' | 'routing' | 'toolDirective'> & { tool_calls: string | null; alternatives: string | null; flags: string | null; media_attachments: string | null; routing: string | null; tool_directive: string | null }

/** A bounded request's historical lookups stay in this thread and exclude the reply being replaced. */
export type ChatHistorySource = { threadId: number; excludeMessageId?: number; untilMessageId?: number }
/** Body-free turn boundaries and wake keys; sendability uses the same parsers as full message reads. */
export type ChatHistoryOutline = Pick<CodexChatMessageRecord, 'id' | 'role' | 'speaker_profile_id' | 'routing'> & { sendable: boolean }
// ECMAScript String.trim whitespace: SQL's default trim only removes ASCII spaces.
const MESSAGE_WHITESPACE = '\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
const CONTEXT_MESSAGE_COLUMNS = `id, thread_id, role, content, display_content, speaker_profile_id,
  tool_calls, status, error, finish_reason, flags, tool_directive, media_attachments, routing, created_date,
  active_alternative, NULL AS alternatives, NULL AS context_meta`
const SENDABLE_MESSAGE_SQL = `(length(trim(content, ?)) > 0
  OR COALESCE(tool_calls, '[]') != '[]' OR COALESCE(media_attachments, '[]') != '[]'
  OR EXISTS(SELECT 1 FROM chat_file_attachments a JOIN stored_file_entries e ON e.id = a.file_id
    WHERE a.message_id = codex_chat_messages.id AND e.deleted_at IS NULL))`

export function parseMessageRouting(value: string | null): ChatMessageRouting | null {
  try {
    const parsed = JSON.parse(value || 'null') as ChatMessageRouting | null
    return parsed && Array.isArray(parsed.recipients) ? parsed : null
  } catch { return null }
}


export const RESET_CODEX_USAGE = `codex_context_tokens = NULL, codex_context_window = NULL, codex_input_tokens = NULL,
  codex_cached_input_tokens = NULL, codex_output_tokens = NULL`
export const RESET_CODEX_STATE = `${RESET_CODEX_USAGE}, codex_lore_sent = NULL,
  session_runtime = NULL, session_id = NULL, session_system_hash = NULL`
const MARK_COMPACTED = `UPDATE codex_chat_threads SET summary_until_message_id = ?, summary_updated_date = CURRENT_TIMESTAMP,
  codex_lore_sent = NULL, context_revision = context_revision + 1`

/** A profile engine switch after `afterMessageId`; `profileId` names the room member it was. */
export type ChatEngineChange = { afterMessageId: number; from: ChatProfileEngine; to: ChatProfileEngine; at: string; profileId?: number }

export function parseEngineChanges(value: string | null): ChatEngineChange[] {
  try {
    const parsed: unknown = JSON.parse(value || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * The stored list with `change` added; another switch at the same point of the same member replaces that entry in
 * place (with the later time), or undoes it when it returns to where it started.
 */
export function withEngineChange(value: string | null, change: ChatEngineChange): string | null {
  const changes = parseEngineChanges(value)
  const index = changes.findIndex((entry) => entry.afterMessageId === change.afterMessageId && entry.profileId === change.profileId)
  if (index < 0) changes.push(change)
  else if (changes[index].from === change.to) changes.splice(index, 1)
  else changes[index] = { ...changes[index], to: change.to, at: change.at }
  return changes.length > 0 ? JSON.stringify(changes) : null
}

export function parseToolCalls(value: string | null): CodexChatToolCall[] {
  if (!value) {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.flatMap(normalizeToolCall) : []
  } catch {
    return []
  }
}

/** A stored call with its required fields filled, so one malformed row can't break the reader. */
function normalizeToolCall(value: unknown): CodexChatToolCall[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return []
  const call = value as Partial<CodexChatToolCall>
  const status = call.status === 'running' || call.status === 'failed' ? call.status : 'completed'
  return [{
    ...call,
    id: typeof call.id === 'string' ? call.id : '',
    tool: typeof call.tool === 'string' ? call.tool : '',
    status,
    arguments: call.arguments ?? null,
    summary: typeof call.summary === 'string' ? call.summary : null,
    historyIds: Array.isArray(call.historyIds) ? call.historyIds.filter((id): id is number => typeof id === 'number') : [],
    compositeHashes: Array.isArray(call.compositeHashes) ? call.compositeHashes.filter((hash): hash is string => typeof hash === 'string') : [],
  }]
}

function parseAlternatives(value: string | null): ChatMessageAlternative[] {
  try {
    const parsed: unknown = JSON.parse(value || '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function insertMessageAlternatives(messageId: number, alternatives: ChatMessageAlternative[], start = 0) {
  if (!alternatives.length) return
  const insert = getUserSettingsDb().prepare('INSERT INTO chat_message_alternatives (message_id, alt_index, payload) VALUES (?, ?, ?)')
  alternatives.forEach((alternative, index) => insert.run(messageId, start + index, JSON.stringify(alternative)))
}

export function readMessageAlternatives(rows: Array<Pick<StoredMessageRow, 'id' | 'alternatives'>>) {
  const result = new Map<number, ChatMessageAlternative[]>()
  const entries = getUserSettingsDb().prepare(`SELECT message_id, alt_index, payload FROM chat_message_alternatives
    WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id, alt_index`)
    .iterate(JSON.stringify(rows.map(row => row.id))) as Iterable<{ message_id: number; alt_index: number; payload: string }>
  for (const { message_id, alt_index, payload } of entries) {
    const alternatives = result.get(message_id) ?? []
    alternatives[alt_index] = JSON.parse(payload)
    result.set(message_id, alternatives)
  }
  for (const row of rows) {
    if (row.alternatives && !result.has(row.id)) result.set(row.id, parseAlternatives(row.alternatives))
  }
  return result
}

function updateActiveAlternative(messageId: number, changes: Partial<ChatMessageAlternative>) {
  const db = getUserSettingsDb()
  const row = db.prepare(`SELECT a.alt_index, a.payload FROM codex_chat_messages m JOIN chat_message_alternatives a
    ON a.message_id = m.id AND a.alt_index = m.active_alternative WHERE m.id = ?`)
    .get(messageId) as { alt_index: number; payload: string } | undefined
  if (row) db.prepare('UPDATE chat_message_alternatives SET payload = ? WHERE message_id = ? AND alt_index = ?')
    .run(JSON.stringify({ ...JSON.parse(row.payload), ...changes }), messageId, row.alt_index)
}

function writeMessageRouting(threadId: number, messageId: number, routing: ChatMessageRouting | null) {
  const db = getUserSettingsDb()
  const updated = db.prepare('UPDATE codex_chat_messages SET routing = ? WHERE thread_id = ? AND id = ?').run(routing ? JSON.stringify(routing) : null, threadId, messageId)
  if (updated.changes && routing?.replyId) db.prepare('UPDATE chat_generation_links SET message_id = ? WHERE thread_id = ? AND reply_id = ?').run(messageId, threadId, routing.replyId)
  return updated.changes
}

function activateAlternative(threadId: number, messageId: number, index: number, alternative: ChatMessageAlternative) {
  getUserSettingsDb().prepare(`UPDATE codex_chat_messages SET active_alternative = ?, content = ?, display_content = ?, tool_calls = ?,
    status = ?, error = ?, finish_reason = ?, context_meta = ? WHERE id = ?`)
    .run(index, alternative.content, alternative.display_content ?? null, JSON.stringify(alternative.tool_calls), alternative.status, alternative.error, alternative.finish_reason ?? null, alternative.context_meta ?? null, messageId)
  invalidateContext(threadId, messageId)
  if (alternative.routing !== undefined) writeMessageRouting(threadId, messageId, alternative.routing)
}

/** Hydrate only the selected rows; a quoted message outside a page is still available in this thread. */
function readMessageRows(threadId: number, rows: StoredMessageRow[], includeAlternatives = true): CodexChatMessageRecord[] {
  if (rows.length === 0) return []
  const alternatives = includeAlternatives ? readMessageAlternatives(rows) : undefined
  const attachments = FileStoreService.attachmentsForThread(threadId, { fromId: rows[0].id, untilId: rows[rows.length - 1].id })
  const ids = new Set(rows.map((row) => row.id))
  const parsed = rows.map(({ media_attachments, routing, tool_directive, ...row }) => ({
    ...row, routing: parseMessageRouting(routing), mediaAttachments: parseChatMediaAttachments(media_attachments),
    tool_calls: parseToolCalls(row.tool_calls), alternatives: alternatives?.get(row.id) ?? [],
    flags: parseFlagSnapshots(row.flags), attachments: attachments.get(row.id) ?? [],
    toolDirective: (() => { try { return readToolDirectiveSnapshot(JSON.parse(tool_directive || 'null')) } catch { return undefined } })(),
  }))
  const references = [...new Set(parsed.flatMap((row) => row.routing?.replyTo ? [row.routing.replyTo.messageId] : []))].filter((id) => !ids.has(id))
  const db = getUserSettingsDb()
  for (let start = 0; start < references.length; start += 400) {
    const chunk = references.slice(start, start + 400)
    for (const row of db.prepare(`SELECT id FROM codex_chat_messages WHERE thread_id = ? AND id IN (${chunk.map(() => '?').join(',')})`).all(threadId, ...chunk) as Array<{ id: number }>) ids.add(row.id)
  }
  for (const row of parsed) {
    if (row.routing?.replyTo && !ids.has(row.routing.replyTo.messageId)) row.routing.replyTo = { ...row.routing.replyTo, excerpt: '', media: undefined, unavailable: true }
  }
  return parsed
}

/** Where the turn holding `messageId` starts: the last sendable user message at or before it (countSummaryItems' turns). */
function turnStartOf(threadId: number, messageId: number) {
  return (getUserSettingsDb().prepare(`SELECT MAX(id) AS id FROM codex_chat_messages WHERE thread_id = ? AND id <= ? AND role = 'user' AND ${SENDABLE_MESSAGE_SQL}`)
    .get(threadId, messageId, MESSAGE_WHITESPACE) as { id: number | null }).id
}

/**
 * Any history rewrite invalidates summaries being computed from the old history, and the summary segments that
 * reach the changed message (a Codex chat's compaction divider likewise). An API LLM direct chat's cursor ahead of
 * every segment (an engine hand-over) keeps the stretch it skips skipped; `replying`: a reply to the changed turn is
 * about to be written, so that turn goes back into the request.
 */
function invalidateContext(threadId: number, changedMessageId: number, replying = false) {
  const db = getUserSettingsDb()
  // Read before the cursor is cleared. Only an API LLM chat's cursor decides what the request leaves out.
  const held = db.prepare(`SELECT t.summary_until_message_id AS cursor,
      t.kind = 'direct' AND p.engine = 'llm' AND p.llm_runtime IS NOT 'pi' AS direct
    FROM codex_chat_threads t LEFT JOIN llm_chat_profiles p ON p.id = t.profile_id WHERE t.id = ?`)
    .get(threadId) as { cursor: number | null; direct: number | null } | undefined
  db.prepare(`UPDATE codex_chat_threads SET
    summary = CASE WHEN summary_until_message_id >= ? THEN NULL ELSE summary END,
    summary_updated_date = CASE WHEN summary_until_message_id >= ? THEN NULL ELSE summary_updated_date END,
    summary_until_message_id = CASE WHEN summary_until_message_id >= ? THEN NULL ELSE summary_until_message_id END,
    codex_thread_id = NULL, codex_instructions_fingerprint = NULL, ${RESET_CODEX_STATE}, context_revision = context_revision + 1, updated_date = CURRENT_TIMESTAMP WHERE id = ?
  `).run(changedMessageId, changedMessageId, changedMessageId, threadId)
  let floor: number | null = null
  if (held?.cursor != null && held.cursor >= changedMessageId) {
    floor = 0
    if (held.direct) {
      // A reply about to be written needs its turn in the request; any other change leaves the cursor where it was.
      const before = replying ? turnStartOf(threadId, changedMessageId) : held.cursor + 1
      floor = before === null ? 0 : CodexChatStore.latestMessageId(threadId, before) ?? 0
    }
  }
  ChatSummaryStore.invalidateFrom(threadId, changedMessageId, floor)
}

function removeMessagesAfter(threadId: number, messageId: number) {
  const db = getUserSettingsDb()
  db.prepare('DELETE FROM chat_file_attachments WHERE message_id IN (SELECT id FROM codex_chat_messages WHERE thread_id = ? AND id > ?)').run(threadId, messageId)
  db.prepare('DELETE FROM codex_chat_messages WHERE thread_id = ? AND id > ?').run(threadId, messageId)
  // Block state edits made after a removed message go with it.
  const row = db.prepare('SELECT block_edits, engine_changes FROM codex_chat_threads WHERE id = ?').get(threadId) as { block_edits: string | null; engine_changes: string | null } | undefined
  if (row?.block_edits) {
    const kept = parseBlockEdits(row.block_edits).filter((edit) => edit.afterMessageId <= messageId)
    db.prepare('UPDATE codex_chat_threads SET block_edits = ? WHERE id = ?').run(kept.length > 0 ? JSON.stringify(kept) : null, threadId)
  }
  // Engine notices after a removed message go too.
  if (row?.engine_changes) {
    const kept = parseEngineChanges(row.engine_changes).filter((change) => change.afterMessageId <= messageId)
    db.prepare('UPDATE codex_chat_threads SET engine_changes = ? WHERE id = ?').run(kept.length > 0 ? JSON.stringify(kept) : null, threadId)
  }
}

/** Active title jobs only; a manual rename invalidates the job even if the title is later changed back. */
const pendingAutomaticTitles = new Map<number, symbol>()

export const CodexChatStore = {
  searchMessages(accountId: number | null, query: string) {
    return getUserSettingsDb().prepare(`SELECT m.id AS messageId, m.thread_id AS threadId, t.title, t.profile_id AS profileId,
      m.role, m.created_date AS createdDate,
      CASE WHEN instr(lower(COALESCE(m.display_content, '')), lower(?)) > 0
        THEN substr(m.display_content, MAX(1, instr(lower(m.display_content), lower(?)) - 60), 220)
        ELSE substr(m.content, MAX(1, instr(lower(m.content), lower(?)) - 60), 220) END AS excerpt
      FROM codex_chat_messages m JOIN codex_chat_threads t ON t.id = m.thread_id
      WHERE t.account_id IS ? AND (instr(lower(m.content), lower(?)) > 0 OR instr(lower(COALESCE(m.display_content, '')), lower(?)) > 0)
      ORDER BY m.id DESC LIMIT 50
    `).all(query, query, query, accountId, query, query) as Array<{ messageId: number; threadId: number; title: string; profileId: number | null; role: 'user' | 'assistant'; createdDate: string; excerpt: string }>
  },

  /** The latest message of each chat as a list preview (text empty when it was only files or images). */
  listPreviews(threadIds: number[]) {
    const previews = new Map<number, ChatThreadPreview>()
    if (threadIds.length === 0) return previews
    // Seek to the end of each room's (thread_id, id) index without grouping its whole history.
    const rows = getUserSettingsDb().prepare(`
      SELECT m.thread_id, m.role, COALESCE(NULLIF(m.display_content, ''), m.content) AS content,
        (m.media_attachments IS NOT NULL AND m.media_attachments NOT IN ('', '[]')) AS media,
        EXISTS (SELECT 1 FROM chat_file_attachments f WHERE f.message_id = m.id) AS files
      FROM json_each(?) ids JOIN codex_chat_messages m ON m.id = (
        SELECT id FROM codex_chat_messages WHERE thread_id = ids.value ORDER BY id DESC LIMIT 1
      )
    `).iterate(JSON.stringify(threadIds)) as Iterable<{ thread_id: number; role: 'user' | 'assistant'; content: string; media: number; files: number }>
    for (const row of rows) previews.set(row.thread_id, { text: previewText(row.content), role: row.role, media: row.media === 1, files: row.files === 1 })
    return previews
  },

  /** Replies (assistant messages) after each chat's read mark. */
  countUnread(threadIds: number[]) {
    const counts = new Map<number, number>()
    if (threadIds.length === 0) return counts
    const rows = getUserSettingsDb().prepare(`
      SELECT t.id AS thread_id, COUNT(m.id) AS unread
      FROM codex_chat_threads t JOIN codex_chat_messages m ON m.thread_id = t.id AND m.role = 'assistant' AND m.id > COALESCE(t.last_read_message_id, 0)
      WHERE t.id IN (${threadIds.map(() => '?').join(', ')}) GROUP BY t.id
    `).all(...threadIds) as Array<{ thread_id: number; unread: number }>
    for (const row of rows) counts.set(row.thread_id, row.unread)
    return counts
  },

  /** Move the read mark forward to `messageId` (capped at the chat's latest message; never backwards). */
  markRead(threadId: number, messageId: number) {
    getUserSettingsDb().prepare(`
      UPDATE codex_chat_threads SET last_read_message_id = target.id
      FROM (SELECT MIN(?, COALESCE(MAX(id), 0)) AS id FROM codex_chat_messages WHERE thread_id = ?) AS target
      WHERE codex_chat_threads.id = ? AND COALESCE(last_read_message_id, 0) < target.id
    `).run(messageId, threadId, threadId)
  },

  /** Pin, archive, rename or (un)mute a chat from the chat list (rename keeps its place: the list sorts by activity). */
  updateListState(threadId: number, patch: { title?: string; pinned?: boolean; archived?: boolean; notify?: boolean }) {
    const db = getUserSettingsDb()
    if (patch.notify !== undefined) db.prepare('UPDATE codex_chat_threads SET notify = ? WHERE id = ?').run(patch.notify ? 1 : 0, threadId)
    if (patch.title !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET title = ? WHERE id = ?').run(patch.title.slice(0, TITLE_MAX_LENGTH), threadId)
      pendingAutomaticTitles.delete(threadId)
    }
    if (patch.pinned !== undefined) db.prepare('UPDATE codex_chat_threads SET pinned = ? WHERE id = ?').run(patch.pinned ? 1 : 0, threadId)
    if (patch.archived !== undefined) db.prepare('UPDATE codex_chat_threads SET archived = ? WHERE id = ?').run(patch.archived ? 1 : 0, threadId)
  },

  /** No limit retains the existing UI directory; paged callers enrich only the SQL-selected rows. */
  listThreads(accountId: number | null, options: ChatThreadListOptions = {}) {
    if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) throw new TypeError('Invalid thread limit')
    if (options.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) throw new TypeError('Invalid thread offset')
    if (options.cursor !== undefined && options.offset) throw new TypeError('Use either a thread cursor or an offset')
    const { where, values } = threadListFilter(accountId, options)
    return getUserSettingsDb().prepare(`
      SELECT ${THREAD_SUMMARY_COLUMNS} FROM codex_chat_threads t WHERE ${where}
      ORDER BY ${options.pinnedFirst ? 't.pinned DESC, ' : ''}t.updated_date DESC, t.id DESC
      ${options.limit !== undefined || options.offset ? 'LIMIT ? OFFSET ?' : ''}
    `).all(...values, ...(options.limit !== undefined || options.offset ? [options.limit ?? -1, options.offset ?? 0] : [])) as ChatThreadSummary[]
  },

  listThreadPage(accountId: number | null, options: ChatThreadListOptions = {}) {
    const limit = options.limit ?? 40
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError('Thread page limit must be 1-100')
    const rows = CodexChatStore.listThreads(accountId, { ...options, limit: limit + 1 })
    const threads = rows.slice(0, limit)
    const has_more = rows.length > limit
    const last = threads.at(-1)
    const { where, values } = threadListFilter(accountId, { ...options, cursor: undefined })
    const { total } = getUserSettingsDb().prepare(`SELECT COUNT(*) AS total FROM codex_chat_threads t WHERE ${where}`).get(...values) as { total: number }
    return {
      threads, total, has_more,
      next_cursor: has_more && last ? Buffer.from(JSON.stringify([last.pinned, last.updated_date, last.id])).toString('base64url') : null,
    }
  },

  findThread(threadId: number, accountId: number | null) {
    return getUserSettingsDb().prepare(`
      SELECT *, reaction_enabled_override AS reaction_enabled FROM codex_chat_threads WHERE id = ? AND account_id IS ?
    `).get(threadId, accountId) as CodexChatThreadRecord | undefined
  },
  hasNonPluginUserMessages(threadId: number) {
    return Boolean(getUserSettingsDb().prepare(`SELECT 1 FROM codex_chat_messages
      WHERE thread_id=? AND role='user'
      AND (CASE WHEN json_valid(routing) THEN json_extract(routing,'$.routine.source') END) IS NOT 'plugin' LIMIT 1`).get(threadId))
  },

  findThreadById(threadId: number) {
    return getUserSettingsDb().prepare('SELECT *, reaction_enabled_override AS reaction_enabled FROM codex_chat_threads WHERE id = ?').get(threadId) as CodexChatThreadRecord | undefined
  },

  createThread(accountId: number | null, title: string, engine: ChatEngine = 'codex', profileId: number | null = null) {
    const result = getUserSettingsDb().prepare(`
      INSERT INTO codex_chat_threads (account_id, title, engine, profile_id) VALUES (?, ?, ?, ?)
    `).run(accountId, title.slice(0, TITLE_MAX_LENGTH), engine, profileId)
    return Number(result.lastInsertRowid)
  },

  updateThreadContext(threadId: number, patch: ChatModelPatch & { contextTurns?: number | null; summaryEnabled?: boolean | null; authorNote?: string | null; authorNoteDepth?: number | null; maxTokens?: number | null; reactionEnabled?: boolean | null; reactionModelSlotId?: number | null; loreAutoSave?: boolean | null }) {
    const db = getUserSettingsDb()
    if (patch.chatModelSlotId !== undefined) db.prepare('UPDATE codex_chat_threads SET chat_model_slot_id = ? WHERE id = ?').run(patch.chatModelSlotId, threadId)
    if (patch.chatModel !== undefined) db.prepare('UPDATE codex_chat_threads SET chat_model = ? WHERE id = ?').run(patch.chatModel, threadId)
    if (patch.loreAutoSave !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET lore_auto_save = ? WHERE id = ?').run(patch.loreAutoSave === null ? null : patch.loreAutoSave ? 1 : 0, threadId)
    }
    if (patch.reactionEnabled !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET reaction_enabled_override = ? WHERE id = ?').run(patch.reactionEnabled === null ? null : patch.reactionEnabled ? 1 : 0, threadId)
    }
    if (patch.reactionModelSlotId !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET reaction_model_slot_id = ? WHERE id = ?').run(patch.reactionModelSlotId, threadId)
    }
    if (patch.contextTurns !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET context_turns = ? WHERE id = ?').run(patch.contextTurns, threadId)
    }
    if (patch.maxTokens !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET max_tokens = ? WHERE id = ?').run(patch.maxTokens, threadId)
    }
    if (patch.summaryEnabled !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET summary_enabled = ? WHERE id = ?').run(patch.summaryEnabled === null ? null : patch.summaryEnabled ? 1 : 0, threadId)
    }
    if (patch.authorNote !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET author_note = ? WHERE id = ?').run(patch.authorNote?.trim() || null, threadId)
    }
    if (patch.authorNoteDepth !== undefined) {
      db.prepare('UPDATE codex_chat_threads SET author_note_depth = ? WHERE id = ?').run(patch.authorNoteDepth, threadId)
    }
  },

  setBlockEdits(threadId: number, edits: BlockEdit[]) {
    getUserSettingsDb().prepare('UPDATE codex_chat_threads SET block_edits = ? WHERE id = ?').run(edits.length > 0 ? JSON.stringify(edits) : null, threadId)
  },

  setSummaryError(threadId: number, error: string | null) {
    getUserSettingsDb().prepare('UPDATE codex_chat_threads SET summary_error = ? WHERE id = ? AND summary_error IS NOT ?').run(error, threadId, error)
  },

  /** The profile's direct chats, for checking none is answering before its engine changes. */
  directThreadIdsOfProfile(profileId: number) {
    return (getUserSettingsDb().prepare("SELECT id FROM codex_chat_threads WHERE profile_id = ? AND kind = 'direct'").all(profileId) as Array<{ id: number }>).map((row) => row.id)
  },

  /**
   * The profile's engine changed: its direct chats go on with the new one, keeping their messages and summary. The old
   * engine's session and the chat's model override (meant for the old engine) are dropped, and the chat gets a notice.
   * Returns the old sessions with the chat's owner, to delete once the change is committed.
   *
   * `llmTurns` (an API LLM target's context turns, else null) places the summary cursor (`handOverCursor`) so the chat
   * hands over only its latest turns verbatim. A session's compaction moves the cursor
   * without writing text, so it may move back. The summary text and segments stay — summary text without segments
   * (a session chat's) first becomes a plot up to the stored cursor, as the schema migration does for API LLM chats,
   * so a later history change keeps it; a moved cursor bumps the revision so an in-flight fold is refused.
   */
  switchProfileEngine(profileId: number, from: ChatProfileEngine, to: ChatProfileEngine, llmTurns: number | null = null) {
    const db = getUserSettingsDb()
    const rows = db.prepare(`SELECT t.id, t.account_id, t.codex_thread_id, t.engine_changes, t.context_turns, t.summary_until_message_id,
      (SELECT MAX(m.id) FROM codex_chat_messages m WHERE m.thread_id = t.id) AS last_message_id
      FROM codex_chat_threads t WHERE t.profile_id = ? AND t.kind = 'direct'`).all(profileId) as Array<{ id: number; account_id: number | null; codex_thread_id: string | null; engine_changes: string | null; context_turns: number | null; summary_until_message_id: number | null; last_message_id: number | null }>
    const at = new Date().toISOString()
    const update = db.prepare(`UPDATE codex_chat_threads SET engine = ?, codex_thread_id = NULL, codex_instructions_fingerprint = NULL, ${RESET_CODEX_STATE},
      chat_model_slot_id = NULL, chat_model = NULL, engine_changes = ?, summary_until_message_id = ?, context_revision = context_revision + ? WHERE id = ?`)
    const legacyPlot = db.prepare(`${LEGACY_SUMMARY_PLOT_SQL} AND t.id = ?`)
    for (const row of rows) {
      const changes = row.last_message_id === null ? row.engine_changes : withEngineChange(row.engine_changes, { afterMessageId: row.last_message_id, from, to, at })
      let cursor = row.summary_until_message_id
      if (llmTurns !== null) {
        // Runs before the update below, so the plot ends at the cursor as stored.
        legacyPlot.run(row.id)
        const placed = CodexChatStore.handOverCursor(row.id, row.context_turns ?? llmTurns)
        if (placed !== (row.summary_until_message_id ?? 0)) cursor = placed || null
      }
      update.run(to === 'codex' ? 'codex' : 'llm', changes, cursor, cursor === row.summary_until_message_id ? 0 : 1, row.id)
    }
    return rows.map((row) => ({ threadId: row.id, accountId: row.account_id, codexThreadId: row.codex_thread_id }))
  },

  /**
   * Where an API LLM chat's summary cursor goes so its next request carries only its latest `turns` turns verbatim:
   * the next user message is a turn too, so the turns before the newest `turns - 1` count as summarized, or up to what
   * the chat's segments cover when that is later. 0: nothing is.
   */
  handOverCursor(threadId: number, turns: number) {
    const db = getUserSettingsDb()
    const keep = Math.max(0, turns - 1)
    // A turn starts at a sendable user message, as countSummaryItems counts them; an assistant-only opening is the oldest.
    const start = keep > 0 ? (db.prepare(`SELECT id FROM codex_chat_messages WHERE thread_id = ? AND role = 'user' AND ${SENDABLE_MESSAGE_SQL} ORDER BY id DESC LIMIT 1 OFFSET ?`)
      .get(threadId, MESSAGE_WHITESPACE, keep - 1) as { id: number } | undefined)?.id : undefined
    const target = keep === 0 ? CodexChatStore.latestMessageId(threadId) ?? 0
      : start === undefined ? 0 : CodexChatStore.latestMessageId(threadId, start) ?? 0
    const covered = (db.prepare('SELECT MAX(until_message_id) AS id FROM chat_summary_segments WHERE thread_id = ?').get(threadId) as { id: number | null }).id ?? 0
    return Math.max(target, covered)
  },

  /** A Codex thread with the fingerprint of the instructions it started with. */
  setCodexThreadId(threadId: number, codexThreadId: string, instructionsFingerprint: string | null = null) {
    getUserSettingsDb().prepare(`
      UPDATE codex_chat_threads SET codex_thread_id = ?, codex_instructions_fingerprint = ?, ${RESET_CODEX_STATE}, updated_date = CURRENT_TIMESTAMP WHERE id = ?
    `).run(codexThreadId, instructionsFingerprint, threadId)
  },

  setEngineSession(threadId: number, runtime: SessionRuntime, sessionId: string, systemHash: string) {
    getUserSettingsDb().prepare(`
      UPDATE codex_chat_threads SET session_runtime = ?, session_id = ?, session_system_hash = ?,
        codex_thread_id = NULL, codex_instructions_fingerprint = NULL, ${RESET_CODEX_USAGE}, codex_lore_sent = NULL,
        updated_date = CURRENT_TIMESTAMP WHERE id = ?
    `).run(runtime, sessionId, systemHash, threadId)
  },

  /** A Codex thread kept from before fingerprints goes on under the current one (it is never reset for lacking one). */
  adoptInstructionsFingerprint(threadId: number, codexThreadId: string, instructionsFingerprint: string) {
    getUserSettingsDb().prepare('UPDATE codex_chat_threads SET codex_instructions_fingerprint = ? WHERE id = ? AND codex_thread_id = ? AND codex_instructions_fingerprint IS NULL')
      .run(instructionsFingerprint, threadId, codexThreadId)
  },

  findThreadByCodexId(codexThreadId: string) {
    return getUserSettingsDb().prepare('SELECT *, reaction_enabled_override AS reaction_enabled FROM codex_chat_threads WHERE codex_thread_id = ?').get(codexThreadId) as CodexChatThreadRecord | undefined
  },

  setCodexUsage(codexThreadId: string, usage: { contextTokens: number | null; contextWindow: number | null; inputTokens: number; cachedInputTokens: number; outputTokens: number }) {
    getUserSettingsDb().prepare(`
      UPDATE codex_chat_threads SET codex_context_tokens = ?, codex_context_window = ?, codex_input_tokens = ?, codex_cached_input_tokens = ?,
      codex_output_tokens = ? WHERE codex_thread_id = ?
    `).run(usage.contextTokens, usage.contextWindow, usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, codexThreadId)
  },

  /** Codex folded its memory up to `untilMessageId` (shown as the summary divider); lore must be given again. */
  markCodexCompacted(codexThreadId: string, untilMessageId: number | null) {
    getUserSettingsDb().prepare(`${MARK_COMPACTED} WHERE codex_thread_id = ?`).run(untilMessageId, codexThreadId)
  },

  markEngineSessionCompacted(threadId: number, runtime: SessionRuntime, sessionId: string, untilMessageId: number | null) {
    getUserSettingsDb().prepare(`${MARK_COMPACTED} WHERE id = ? AND session_runtime = ? AND session_id = ?`)
      .run(untilMessageId, threadId, runtime, sessionId)
  },

  setCodexLoreSent(threadId: number, keys: string[]) {
    getUserSettingsDb().prepare('UPDATE codex_chat_threads SET codex_lore_sent = ? WHERE id = ?').run(keys.length > 0 ? JSON.stringify(keys) : null, threadId)
  },

  renameThread(threadId: number, title: string) {
    getUserSettingsDb().prepare(`
      UPDATE codex_chat_threads SET title = ? WHERE id = ?
    `).run(title.slice(0, TITLE_MAX_LENGTH), threadId)
    pendingAutomaticTitles.delete(threadId)
  },

  watchAutomaticTitle(threadId: number) {
    const token = Symbol()
    pendingAutomaticTitles.set(threadId, token)
    return {
      current: () => pendingAutomaticTitles.get(threadId) === token,
      release: () => { if (pendingAutomaticTitles.get(threadId) === token) pendingAutomaticTitles.delete(threadId) },
    }
  },

  /** Renames only while the title is still `expected`, so an automatic title never replaces a rename; true when it did. */
  renameThreadIf(threadId: number, expected: string, title: string) {
    return getUserSettingsDb().prepare('UPDATE codex_chat_threads SET title = ? WHERE id = ? AND title = ?')
      .run(title.slice(0, TITLE_MAX_LENGTH), threadId, expected.slice(0, TITLE_MAX_LENGTH)).changes > 0
  },

  touchThread(threadId: number) {
    getUserSettingsDb().prepare('UPDATE codex_chat_threads SET updated_date = CURRENT_TIMESTAMP WHERE id = ?').run(threadId)
  },

  /**
   * Every way a chat is deleted ends here. Its own lorebook goes with it, after the messages: their attachment rows
   * (which keep a file from being deleted) go with them. A book the chat should keep or merge is dealt with before
   * this (see the thread delete route); a kept book is no longer the chat's, so it stays.
   */
  deleteThread(threadId: number, preserve?: () => void, beforeDelete?: () => void) {
    const db = getUserSettingsDb()
    const abortAgents = withFileStoreWrites(() => {
      beforeDelete?.()
      const abort = cancelAgentCallsForThread(threadId)
      db.prepare('DELETE FROM codex_chat_messages WHERE thread_id = ?').run(threadId)
      db.prepare('DELETE FROM chat_group_members WHERE thread_id = ?').run(threadId)
      ChatSummaryStore.clear(threadId)
      ChatProposalStore.deleteForThread(threadId)
      forgetThreadFileChanges(threadId)
      db.prepare('DELETE FROM chat_tasks WHERE thread_id = ?').run(threadId)
      db.prepare('DELETE FROM chat_automation_rooms WHERE thread_id = ?').run(threadId)
      // Its branches stay, as chats of their own.
      db.prepare('UPDATE codex_chat_threads SET branched_from_thread_id = NULL, branched_at_message_id = NULL WHERE branched_from_thread_id = ?').run(threadId)
      db.prepare('DELETE FROM codex_chat_threads WHERE id = ?').run(threadId)
      // Preserve only after removal has succeeded, while its transaction can still roll back both changes.
      preserve?.()
      OwnedLorebookStore.threadDeleted(threadId)
      return abort
    })
    const afterCommit = () => {
      if (CodexChatStore.findThreadById(threadId)) return
      cancelThreadSummary(threadId)
      abortAgents()
      pendingAutomaticTitles.delete(threadId)
    }
    if (db.inTransaction) setImmediate(afterCommit)
    else afterCommit()
  },

  listMessages(threadId: number, options: { tail?: number; before?: number; after?: number } = {}) {
    const tail = options.tail
    if (tail !== undefined && (!Number.isSafeInteger(tail) || tail < 1)) throw new Error('Invalid message limit')
    if (options.before !== undefined && (!Number.isSafeInteger(options.before) || options.before < 1)) throw new Error('Invalid message cursor')
    if (options.after !== undefined && (!Number.isSafeInteger(options.after) || options.after < 0)) throw new Error('Invalid message cursor')
    const rows = getUserSettingsDb().prepare(`SELECT * FROM codex_chat_messages WHERE thread_id = ?${options.before === undefined ? '' : ' AND id < ?'}${options.after === undefined ? '' : ' AND id > ?'} ORDER BY id ${tail === undefined ? '' : 'DESC LIMIT ?'}`)
      .all(threadId, ...(options.before === undefined ? [] : [options.before]), ...(options.after === undefined ? [] : [options.after]), ...(tail === undefined ? [] : [tail])) as StoredMessageRow[]
    return readMessageRows(threadId, tail === undefined ? rows : rows.reverse())
  },

  hasMessagesBefore(threadId: number, before: number) {
    return Boolean(getUserSettingsDb().prepare('SELECT 1 FROM codex_chat_messages WHERE thread_id = ? AND id < ? LIMIT 1').get(threadId, before))
  },

  outputTokenLimit(threadId: number, profileMaxTokens?: number | null) {
    const row = getUserSettingsDb().prepare(`SELECT t.max_tokens, p.max_tokens AS profile_max_tokens
      FROM codex_chat_threads t LEFT JOIN llm_chat_profiles p ON p.id = t.profile_id WHERE t.id = ?`)
      .get(threadId) as { max_tokens: number | null; profile_max_tokens: number | null } | undefined
    return row?.max_tokens ?? (profileMaxTokens === undefined ? row?.profile_max_tokens : profileMaxTokens) ?? null
  },

  /** Count the whole backlog without materializing its bodies; an assistant-only opening is a turn too. */
  countSummaryItems(source: ChatHistorySource, afterId: number, byTurn = true) {
    const row = getUserSettingsDb().prepare(`WITH pending AS (
      SELECT id, role FROM codex_chat_messages WHERE thread_id = ? AND id != ? AND id <= ? AND id > ? AND ${SENDABLE_MESSAGE_SQL}
    ) SELECT count(*) AS messages, coalesce(sum(role = 'user'), 0) AS users,
      (SELECT role FROM pending ORDER BY id LIMIT 1) AS first_role FROM pending`)
      .get(source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER, afterId, MESSAGE_WHITESPACE) as { messages: number; users: number; first_role: string | null }
    return byTurn ? row.users + (row.first_role !== null && row.first_role !== 'user' ? 1 : 0) : row.messages
  },

  /** One forward summary page, ending before the next user turn rather than cutting a turn in half. */
  listSummaryPage(source: ChatHistorySource, afterId: number, count: number, byTurn = true) {
    const db = getUserSettingsDb()
    const args = [source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER, afterId]
    const first = byTurn ? db.prepare(`SELECT role FROM codex_chat_messages
      WHERE thread_id = ? AND id != ? AND id <= ? AND id > ? AND ${SENDABLE_MESSAGE_SQL} ORDER BY id LIMIT 1`)
      .get(...args, MESSAGE_WHITESPACE) as { role: string } | undefined : undefined
    const next = db.prepare(`SELECT id FROM codex_chat_messages WHERE thread_id = ? AND id != ? AND id <= ? AND id > ?
      ${byTurn ? "AND role = 'user'" : ''} AND ${SENDABLE_MESSAGE_SQL} ORDER BY id LIMIT 1 OFFSET ?`)
      .get(...args, MESSAGE_WHITESPACE, count - (first && first.role !== 'user' ? 1 : 0)) as { id: number } | undefined
    const rows = db.prepare(`SELECT ${CONTEXT_MESSAGE_COLUMNS} FROM codex_chat_messages
      WHERE thread_id = ? AND id != ? AND id <= ? AND id > ? AND id < ? ORDER BY id`)
      .all(...args, next?.id ?? Number.MAX_SAFE_INTEGER) as StoredMessageRow[]
    return readMessageRows(source.threadId, rows, false)
  },

  /** Requested turns/range plus the exact recent suffix needed by lore/judges and the last user's flags.
   * Diagnostics and alternative bodies are not completion input; consumers needing those use the source below. */
  listContextMessages(source: ChatHistorySource, options: { afterId: number; recentMessages: number; textMessages: number; recentTurns?: number; completeTurns?: boolean }) {
    const db = getUserSettingsDb()
    const args = [source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER]
    const boundary = (filter: string, count: number, extra: string[] = []) => count <= 0 ? Number.MAX_SAFE_INTEGER :
      (db.prepare(`SELECT id FROM codex_chat_messages WHERE thread_id = ? AND id != ? AND id <= ? ${filter} ORDER BY id DESC LIMIT 1 OFFSET ?`)
        .get(...args, ...extra, count - 1) as { id: number } | undefined)?.id ?? 0
    const recent = boundary('', options.recentMessages)
    // Both original-language judging and model-language semantic retrieval filter blank text before taking a suffix.
    const text = boundary('AND length(trim(content, ?)) > 0', options.textMessages, [MESSAGE_WHITESPACE])
    const original = boundary("AND length(trim(CASE WHEN role = 'user' THEN COALESCE(display_content, content) ELSE content END, ?)) > 0", options.textMessages, [MESSAGE_WHITESPACE])
    const user = boundary("AND role = 'user'", 1)
    const turns = options.recentTurns === undefined ? Number.MAX_SAFE_INTEGER
      : boundary(`AND role = 'user' AND ${SENDABLE_MESSAGE_SQL}`, options.recentTurns, [MESSAGE_WHITESPACE])
    let from = Math.min(options.afterId + 1, turns, recent, text, original, user)
    if (options.completeTurns) from = (db.prepare(`SELECT id FROM codex_chat_messages
      WHERE thread_id = ? AND id != ? AND id <= ? AND id <= ? AND role = 'user' ORDER BY id DESC LIMIT 1`)
      .get(...args, from) as { id: number } | undefined)?.id ?? 0
    const rows = db.prepare(`SELECT ${CONTEXT_MESSAGE_COLUMNS} FROM codex_chat_messages WHERE thread_id = ? AND id != ? AND id <= ? AND id >= ? ORDER BY id`)
      .all(...args, from) as StoredMessageRow[]
    return readMessageRows(source.threadId, rows, false)
  },

  /** Positions, not bodies: quote neighbours retain the same turn boundaries outside a request window. */
  listHistoryOutline(source: ChatHistorySource): ChatHistoryOutline[] {
    const rows = getUserSettingsDb().prepare(`SELECT id, role, speaker_profile_id, routing,
      length(trim(content, ?)) > 0 AS has_text,
      CASE WHEN length(trim(content, ?)) = 0 THEN tool_calls END AS tool_calls,
      CASE WHEN length(trim(content, ?)) = 0 THEN media_attachments END AS media_attachments,
      EXISTS(SELECT 1 FROM chat_file_attachments a JOIN stored_file_entries e ON e.id = a.file_id AND e.deleted_at IS NULL WHERE a.message_id = m.id) AS has_files
      FROM codex_chat_messages m WHERE thread_id = ? AND id != ? AND id <= ? ORDER BY id`)
      .all(MESSAGE_WHITESPACE, MESSAGE_WHITESPACE, MESSAGE_WHITESPACE, source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER) as Array<{
        id: number; role: CodexChatMessageRecord['role']; speaker_profile_id: number | null; routing: string | null
        has_text: number; has_files: number; tool_calls: string | null; media_attachments: string | null
      }>
    return rows.map((row) => ({
      id: row.id, role: row.role, speaker_profile_id: row.speaker_profile_id, routing: parseMessageRouting(row.routing),
      sendable: Boolean(row.has_text || row.has_files || parseToolCalls(row.tool_calls).length || parseChatMediaAttachments(row.media_attachments).length),
    }))
  },

  /** A session's recap is a bounded text-only window, including assistant-only openings. */
  readSessionRecap(source: ChatHistorySource, before: number, limit: number) {
    const db = getUserSettingsDb()
    const args = [source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER, before, MESSAGE_WHITESPACE]
    const where = 'thread_id = ? AND id != ? AND id <= ? AND id < ? AND length(trim(content, ?)) > 0'
    const messages = db.prepare(`SELECT role, content, routing FROM codex_chat_messages WHERE ${where} ORDER BY id DESC LIMIT ?`)
      .all(...args, limit) as Array<Pick<CodexChatMessageRecord, 'role' | 'content'> & { routing: string | null }>
    return { messages: messages.reverse().map(message => ({ ...message, routing: parseMessageRouting(message.routing) })) }
  },

  /** Session outcomes need forty assistant IDs/tool records, never transcript bodies or alternatives. */
  listOutcomeMessages(source: ChatHistorySource, limit: number, before?: number, speakerId?: number) {
    const rows = getUserSettingsDb().prepare(`SELECT role, routing, tool_calls FROM codex_chat_messages
      WHERE thread_id = ? AND id != ? AND id <= ? AND role = 'assistant'${before === undefined ? '' : ' AND id < ?'}${speakerId === undefined ? '' : ' AND speaker_profile_id = ?'}
      ORDER BY id DESC LIMIT ?`).all(source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER, ...(before === undefined ? [] : [before]), ...(speakerId === undefined ? [] : [speakerId]), limit) as Array<{ role: 'assistant'; routing: string | null; tool_calls: string | null }>
    return rows.reverse().map((row) => ({ role: row.role, routing: parseMessageRouting(row.routing), tool_calls: parseToolCalls(row.tool_calls) }))
  },

  listMessagePositions(source: ChatHistorySource) {
    return getUserSettingsDb().prepare('SELECT id, role FROM codex_chat_messages WHERE thread_id = ? AND id != ? AND id <= ? ORDER BY id')
      .all(source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER) as Array<Pick<CodexChatMessageRecord, 'id' | 'role'>>
  },

  /** Lore timers count every message, but only need activation records inside their configured horizon. */
  readLoreTiming(source: ChatHistorySource, horizon: number) {
    const db = getUserSettingsDb()
    const args = [source.threadId, source.excludeMessageId ?? -1, source.untilMessageId ?? Number.MAX_SAFE_INTEGER]
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM codex_chat_messages WHERE thread_id = ? AND id != ? AND id <= ?').get(...args) as { count: number }
    const messages = db.prepare(`SELECT role, speaker_profile_id, '' AS content,
      CASE WHEN json_valid(context_meta) THEN json_object('loreEntries', json_extract(context_meta, '$.loreEntries')) ELSE NULL END AS context_meta
      FROM codex_chat_messages WHERE thread_id = ? AND id != ? AND id <= ? ORDER BY id DESC LIMIT ?`)
      .all(...args, horizon) as Array<Pick<CodexChatMessageRecord, 'role' | 'speaker_profile_id' | 'content' | 'context_meta'>>
    return { messages: messages.reverse(), messageCount: count }
  },

  /** Lore keyword frequency uses model-language text, filtering roles and blanks before taking its suffix. */
  listRecentMessageTexts(threadId: number, limit: number) {
    const rows = getUserSettingsDb().prepare(`SELECT content FROM codex_chat_messages
      WHERE thread_id = ? AND role IN ('user', 'assistant') AND length(trim(content, ?)) > 0
      ORDER BY id DESC LIMIT ?`).all(threadId, MESSAGE_WHITESPACE, limit) as Array<{ content: string }>
    return rows.reverse().map((row) => row.content)
  },

  /** Departed group members still count as historical speakers, without reading their messages. */
  listSpeakerProfileIds(threadId: number) {
    const rows = getUserSettingsDb().prepare(`SELECT DISTINCT speaker_profile_id FROM codex_chat_messages
      WHERE thread_id = ? AND speaker_profile_id IS NOT NULL`).all(threadId) as Array<{ speaker_profile_id: number }>
    return rows.map((row) => row.speaker_profile_id)
  },

  /** After-reply judges need only the last nonblank original-language texts, not tools or attachments. */
  listJudgeMessages(threadId: number, limit: number, untilId = Number.MAX_SAFE_INTEGER): CodexChatMessageRecord[] {
    const rows = getUserSettingsDb().prepare(`SELECT id, thread_id, role, content, display_content, speaker_profile_id
      FROM codex_chat_messages WHERE thread_id = ? AND id <= ? AND length(trim(CASE WHEN role = 'user' THEN COALESCE(display_content, content) ELSE content END, ?)) > 0
      ORDER BY id DESC LIMIT ?`).all(threadId, untilId, MESSAGE_WHITESPACE, limit) as Array<Pick<CodexChatMessageRecord, 'id' | 'thread_id' | 'role' | 'content' | 'display_content' | 'speaker_profile_id'>>
    return rows.reverse().map((row) => ({ ...row, tool_calls: [], alternatives: [], active_alternative: 0, status: 'completed', error: null, finish_reason: null, created_date: '' }))
  },

  trailingReplyCount(threadId: number) {
    return (getUserSettingsDb().prepare(`SELECT COUNT(*) AS count FROM codex_chat_messages
      WHERE thread_id = ? AND role = 'assistant' AND id > COALESCE((SELECT MAX(id) FROM codex_chat_messages WHERE thread_id = ? AND role = 'user'), 0)`)
      .get(threadId, threadId) as { count: number }).count
  },

  findMessage(threadId: number, messageId: number) {
    const row = getUserSettingsDb().prepare('SELECT * FROM codex_chat_messages WHERE thread_id = ? AND id = ?').get(threadId, messageId) as StoredMessageRow | undefined
    return row ? readMessageRows(threadId, [row])[0] : undefined
  },

  latestMessage(threadId: number) {
    return CodexChatStore.listMessages(threadId, { tail: 1 })[0]
  },

  latestUserMessageId(threadId: number) {
    return (getUserSettingsDb().prepare("SELECT id FROM codex_chat_messages WHERE thread_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1").get(threadId) as { id: number } | undefined)?.id ?? null
  },

  /** Active routing only, scoped to this thread; variants do not own the current generation result. */
  findMessageByReplyId(threadId: number, replyId: string, role?: CodexChatMessageRecord['role']) {
    const row = getUserSettingsDb().prepare(`SELECT id FROM codex_chat_messages
      WHERE thread_id = ? AND CASE WHEN json_valid(routing) THEN json_type(routing, '$.recipients') = 'array' AND json_extract(routing, '$.replyId') = ? ELSE 0 END
      ${role === undefined ? '' : 'AND role = ?'} ORDER BY id LIMIT 1`).get(threadId, replyId, ...(role === undefined ? [] : [role])) as { id: number } | undefined
    return row ? CodexChatStore.findMessage(threadId, row.id) : undefined
  },

  messageCount(threadId: number) {
    return (getUserSettingsDb().prepare('SELECT COUNT(*) AS count FROM codex_chat_messages WHERE thread_id = ?').get(threadId) as { count: number }).count
  },

  /** Display state needs fenced replies, without tool outputs, alternatives, attachments or diagnostics. */
  listBlockMessages(threadId: number, untilId = Number.MAX_SAFE_INTEGER, afterId = 0) {
    return getUserSettingsDb().prepare("SELECT id, role, content, speaker_profile_id FROM codex_chat_messages WHERE thread_id = ? AND id > ? AND id <= ? AND role = 'assistant' AND instr(content, '```') > 0 ORDER BY id")
      .all(threadId, afterId, untilId) as Array<Pick<CodexChatMessageRecord, 'id' | 'role' | 'content' | 'speaker_profile_id'>>
  },

  /** The revision of history rewrites and the last actual message in this snapshot. */
  blockHistoryVersion(threadId: number, untilId = Number.MAX_SAFE_INTEGER) {
    return getUserSettingsDb().prepare(`SELECT context_revision,
      COALESCE((SELECT revision FROM chat_block_history_revisions WHERE thread_id = t.id), 0) AS block_revision,
      COALESCE((SELECT id FROM codex_chat_messages WHERE thread_id = t.id AND id <= ? ORDER BY id DESC LIMIT 1), 0) AS through
      FROM codex_chat_threads t WHERE t.id = ?`).get(untilId, threadId) as { context_revision: number; block_revision: number; through: number } | undefined
  },

  latestMessageId(threadId: number, before?: number) {
    const row = getUserSettingsDb().prepare(`SELECT id FROM codex_chat_messages WHERE thread_id = ?${before === undefined ? '' : ' AND id < ?'} ORDER BY id DESC LIMIT 1`).get(threadId, ...(before === undefined ? [] : [before])) as { id: number } | undefined
    return row?.id ?? null
  },

  truncateAfter(threadId: number, messageId: number) {
    const db = getUserSettingsDb()
    db.transaction(() => {
      if (!db.prepare('SELECT 1 FROM codex_chat_messages WHERE thread_id = ? AND id = ?').get(threadId, messageId)) throw new Error('Message not found')
      removeMessagesAfter(threadId, messageId)
      invalidateContext(threadId, messageId + 1)
    }).immediate()
  },

  /** Delete only the selected rows and their reply metadata; never truncate later messages. */
  deleteMessages(threadId: number, messageIds: number[]) {
    if (messageIds.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error('Invalid message ID')
    const db = getUserSettingsDb()
    const deleted = db.transaction(() => {
      const rows = db.prepare(`SELECT id, routing, alternatives FROM codex_chat_messages
        WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?))`)
        .all(threadId, JSON.stringify(messageIds)) as Array<Pick<StoredMessageRow, 'id' | 'routing' | 'alternatives'>>
      const alternatives = readMessageAlternatives(rows)
      const attachments = db.prepare('DELETE FROM chat_file_attachments WHERE message_id = ?')
      const remove = db.prepare('DELETE FROM codex_chat_messages WHERE thread_id = ? AND id = ?')
      const replyCleanup = ['chat_generation_links', 'chat_generation_reactions', 'chat_deferred_generations', 'chat_judge_runs']
        .map(table => db.prepare(`DELETE FROM ${table} WHERE thread_id = ? AND reply_id = ?`))
      const judgeMessages = db.prepare('DELETE FROM chat_judge_runs WHERE thread_id = ? AND message_id = ?')
      const removed = new Set<number>()
      let first = Infinity
      for (const { id, routing } of rows) {
        const replyIds = new Set([parseMessageRouting(routing)?.replyId, ...(alternatives.get(id) ?? []).map(alternative => alternative?.routing?.replyId)])
        for (const replyId of replyIds) {
          if (!replyId) continue
          ChatProposalStore.deleteForReply(threadId, replyId)
          forgetReplyFileChanges(threadId, replyId)
          for (const cleanup of replyCleanup) cleanup.run(threadId, replyId)
        }
        judgeMessages.run(threadId, id)
        attachments.run(id)
        remove.run(threadId, id)
        removed.add(id)
        first = Math.min(first, id)
      }
      if (removed.size) {
        const row = db.prepare('SELECT block_edits FROM codex_chat_threads WHERE id = ?').get(threadId) as { block_edits: string | null }
        const kept = parseBlockEdits(row.block_edits).filter(edit => !removed.has(edit.afterMessageId))
        db.prepare('UPDATE codex_chat_threads SET block_edits = ? WHERE id = ?').run(kept.length ? JSON.stringify(kept) : null, threadId)
        invalidateContext(threadId, first)
      }
      return removed.size
    }).immediate()
    if (deleted) notifySemanticChange('message')
    return deleted
  },

  /**
   * A reply about to be written again (regenerate, continue). A direct chat's request needs the turn's user message,
   * so history is invalidated from it: a fold ends there when the reply failed empty (not sendable). A room, or an
   * opening reply with no user message before it, invalidates from the reply.
   */
  prepareRegeneration(threadId: number, messageId: number) {
    const direct = (getUserSettingsDb().prepare('SELECT kind FROM codex_chat_threads WHERE id = ?').get(threadId) as { kind: string } | undefined)?.kind === 'direct'
    invalidateContext(threadId, (direct ? turnStartOf(threadId, messageId) : null) ?? messageId, true)
  },

  /** The model's (English) text of a user message translated after it was stored; the reader keeps their own words. */
  setUserMessageTranslation(threadId: number, messageId: number, content: string, displayContent: string | null, flags?: ChatFlagSnapshot[], error: string | null = null) {
    const db = getUserSettingsDb()
    db.transaction(() => {
      const row = db.prepare(`UPDATE codex_chat_messages SET content = ?, display_content = COALESCE(?, display_content), flags = COALESCE(?, flags), error = ?
        WHERE thread_id = ? AND id = ? AND role = 'user' RETURNING display_content`)
        .get(content, displayContent, flags ? JSON.stringify(flags) : null, error, threadId, messageId) as { display_content: string | null } | undefined
      if (row) updateActiveAlternative(messageId, { content, display_content: row.display_content, error })
    }).immediate()
    notifySemanticChange('message')
  },

  editUserMessage(threadId: number, messageId: number, content: string, displayContent: string | null = null, flags?: ChatFlagSnapshot[], error: string | null = null) {
    const db = getUserSettingsDb()
    db.transaction(() => {
      const updated = db.prepare("UPDATE codex_chat_messages SET content = ?, display_content = ?, flags = COALESCE(?, flags), error = ? WHERE thread_id = ? AND id = ? AND role = 'user'").run(content, displayContent, flags ? JSON.stringify(flags) : null, error, threadId, messageId)
      if (!updated.changes) throw new Error('User message not found')
      updateActiveAlternative(messageId, { content, display_content: displayContent, error })
      removeMessagesAfter(threadId, messageId)
      invalidateContext(threadId, messageId, true)
    }).immediate()
    notifySemanticChange('message')
  },

  /**
   * Replace a reply's text by hand (its shown variant too); later messages stay. The reader's translation goes with
   * the old text, so the edit is what both the reader and the model see from now on.
   */
  editAssistantMessage(threadId: number, messageId: number, content: string) {
    const db = getUserSettingsDb()
    db.transaction(() => {
      const updated = db.prepare("UPDATE codex_chat_messages SET content = ?, display_content = NULL WHERE thread_id = ? AND id = ? AND role = 'assistant'")
        .run(content, threadId, messageId)
      if (!updated.changes) throw new Error('Assistant message not found')
      updateActiveAlternative(messageId, { content, display_content: null })
      invalidateContext(threadId, messageId)
    }).immediate()
    notifySemanticChange('message')
  },

  /**
   * Add `suffix` to the end of a reply (its shown variant and the reader's translation too) when its text is still
   * `expected`; false when it changed meanwhile (regenerated, edited, switched). The summary is left as it is: what is
   * added are block fences, which the history leaves out (see stripBlockFences). Announced like a new reply.
   */
  appendToReply(threadId: number, messageId: number, expected: string, suffix: string) {
    const db = getUserSettingsDb()
    const accountId = db.transaction(() => {
      const row = db.prepare("SELECT m.content, m.display_content, t.account_id FROM codex_chat_messages m JOIN codex_chat_threads t ON t.id = m.thread_id WHERE m.thread_id = ? AND m.id = ? AND m.role = 'assistant'").get(threadId, messageId) as { content: string; display_content: string | null; account_id: number | null } | undefined
      if (!row || row.content !== expected) return undefined
      const content = `${row.content.trimEnd()}${suffix}`
      const display = row.display_content === null ? null : `${row.display_content.trimEnd()}${suffix}`
      db.prepare('UPDATE codex_chat_messages SET content = ?, display_content = ? WHERE id = ?').run(content, display, messageId)
      updateActiveAlternative(messageId, { content, display_content: display })
      return row.account_id
    }).immediate()
    if (accountId === undefined) return false
    notifySemanticChange('message')
    publishRuntimeEvent({ name: 'chat.message.updated', topic: 'chat', visibility: 'owner', accountId,
      payload: { threadId, messageId, requestedByAccountId: accountId } })
    return true
  },

  clearThread(threadId: number, opening: (() => void) | '') {
    cancelThreadSummary(threadId)
    const db = getUserSettingsDb()
    db.transaction(() => {
      db.prepare('DELETE FROM chat_generation_links WHERE thread_id = ?').run(threadId)
      db.prepare('DELETE FROM chat_deferred_generations WHERE thread_id = ?').run(threadId)
      removeMessagesAfter(threadId, 0)
      ChatSummaryStore.clear(threadId)
      db.prepare(`UPDATE codex_chat_threads SET summary = NULL, summary_until_message_id = NULL, summary_updated_date = NULL, summary_error = NULL, block_edits = NULL, engine_changes = NULL,
        codex_thread_id = NULL, codex_instructions_fingerprint = NULL, ${RESET_CODEX_STATE}, context_revision = context_revision + 1, updated_date = CURRENT_TIMESTAMP WHERE id = ?`).run(threadId)
      if (opening) opening()
    }).immediate()
  },

  addAlternative(threadId: number, messageId: number, alternative: ChatMessageAlternative) {
    const db = getUserSettingsDb()
    db.transaction(() => {
      const row = db.prepare("SELECT * FROM codex_chat_messages WHERE thread_id = ? AND id = ? AND role = 'assistant'").get(threadId, messageId) as StoredMessageRow | undefined
      if (!row) throw new Error('Assistant message not found')
      const last = db.prepare('SELECT MAX(alt_index) FROM chat_message_alternatives WHERE message_id = ?').pluck().get(messageId) as number | null
      const index = (last ?? 0) + 1
      if (last === null) {
        insertMessageAlternatives(messageId, [{
          content: row.content, display_content: row.display_content ?? null, tool_calls: parseToolCalls(row.tool_calls), created_at: row.created_date,
          status: row.status, error: row.error, finish_reason: row.finish_reason ?? null, routing: parseMessageRouting(row.routing), context_meta: row.context_meta ?? null,
        }, alternative])
      } else insertMessageAlternatives(messageId, [alternative], index)
      activateAlternative(threadId, messageId, index, alternative)
    }).immediate()
    notifySemanticChange('message')
  },

  selectAlternative(threadId: number, messageId: number, index: number) {
    const db = getUserSettingsDb()
    db.transaction(() => {
      const payload = db.prepare(`SELECT a.payload FROM codex_chat_messages m JOIN chat_message_alternatives a ON a.message_id = m.id
        WHERE m.thread_id = ? AND m.id = ? AND m.role = 'assistant' AND a.alt_index = ?`).pluck().get(threadId, messageId, index) as string | undefined
      if (!payload) throw new Error('Alternative not found')
      const alternative = JSON.parse(payload) as ChatMessageAlternative
      activateAlternative(threadId, messageId, index, { routing: null, ...alternative })
    }).immediate()
    notifySemanticChange('message')
  },

  /** Generation jobs a reply started now belong to another reply id (a continuation of it). */
  moveGenerationLinks(threadId: number, fromReplyId: string, toReplyId: string) {
    const db = getUserSettingsDb()
    db.transaction(() => {
      db.prepare(`INSERT OR IGNORE INTO chat_generation_reactions (reply_id, thread_id, state, attempts, message_id, updated_at)
        SELECT ?, thread_id, state, attempts, message_id, updated_at FROM chat_generation_reactions WHERE thread_id = ? AND reply_id = ?`)
        .run(toReplyId, threadId, fromReplyId)
      db.prepare('UPDATE chat_generation_links SET reply_id = ? WHERE thread_id = ? AND reply_id = ?').run(toReplyId, threadId, fromReplyId)
      db.prepare(`INSERT OR IGNORE INTO chat_result_media_grants (account_id, thread_id, profile_id, reply_id, composite_hash)
        SELECT account_id, thread_id, profile_id, ?, composite_hash FROM chat_result_media_grants WHERE thread_id = ? AND reply_id = ?`)
        .run(toReplyId, threadId, fromReplyId)
      db.prepare("UPDATE chat_deferred_generations SET reply_id = ?, context = json_set(context, '$.chatContext.replyId', ?) WHERE thread_id = ? AND reply_id = ?")
        .run(toReplyId, toReplyId, threadId, fromReplyId)
    }).immediate()
  },

  /** What the request for a reply carried, on the reply and on its shown variant (so switching variants keeps each one's). */
  setContextMeta(messageId: number, meta: unknown) {
    const db = getUserSettingsDb()
    const json = JSON.stringify(meta)
    db.transaction(() => {
      db.prepare('UPDATE codex_chat_messages SET context_meta = ? WHERE id = ?').run(json, messageId)
      updateActiveAlternative(messageId, { context_meta: json })
    })()
    return json
  },

  setMessageRouting(threadId: number, messageId: number, routing: ChatMessageRouting | null) {
    getUserSettingsDb().transaction(() => {
      if (writeMessageRouting(threadId, messageId, routing)) updateActiveAlternative(messageId, { routing })
    }).immediate()
  },

  /**
   * The reply id an assistant message acts under (see ChatExecutionContext.replyId), given one first when it has none
   * (a greeting, an imported or old message): its shown variant keeps the same, so switching variants keeps it too.
   */
  ensureReplyId(threadId: number, messageId: number, newId: () => string) {
    const db = getUserSettingsDb()
    return db.transaction(() => {
      const row = db.prepare("SELECT routing FROM codex_chat_messages WHERE thread_id = ? AND id = ? AND role = 'assistant'").get(threadId, messageId) as { routing: string | null } | undefined
      if (!row) throw new Error('Assistant message not found')
      const routing = parseMessageRouting(row.routing)
      if (routing?.replyId) return routing.replyId
      const next: ChatMessageRouting = { ...(routing ?? { replyTo: null, recipients: ['user'] }), replyId: newId() }
      CodexChatStore.setMessageRouting(threadId, messageId, next)
      return next.replyId as string
    }).immediate()
  },

  /**
   * Tool calls an order made in a reply's name (see chatOrderRunner), added to that reply: to the message when it shows
   * the variant with that reply id, else to that variant. False when neither is there any more. Announced like an edit.
   */
  appendReplyToolCalls(threadId: number, messageId: number, replyId: string, calls: CodexChatToolCall[]) {
    const db = getUserSettingsDb()
    const accountId = db.transaction(() => {
      const row = db.prepare("SELECT m.routing, m.tool_calls, m.active_alternative, t.account_id FROM codex_chat_messages m JOIN codex_chat_threads t ON t.id = m.thread_id WHERE m.thread_id = ? AND m.id = ? AND m.role = 'assistant'").get(threadId, messageId) as { routing: string | null; tool_calls: string | null; active_alternative: number; account_id: number | null } | undefined
      if (!row) return undefined
      const shown = parseMessageRouting(row.routing)?.replyId === replyId
      const target = db.prepare(`SELECT alt_index, payload FROM chat_message_alternatives WHERE message_id = ? AND
        ${shown ? 'alt_index = ?' : "json_valid(payload) AND json_extract(payload, '$.routing.replyId') = ? ORDER BY alt_index LIMIT 1"}`)
        .get(messageId, shown ? row.active_alternative : replyId) as { alt_index: number; payload: string } | undefined
      if (!shown && !target) return undefined
      if (target) {
        const alternative = JSON.parse(target.payload) as ChatMessageAlternative
        alternative.tool_calls.push(...calls)
        db.prepare('UPDATE chat_message_alternatives SET payload = ? WHERE message_id = ? AND alt_index = ?')
          .run(JSON.stringify(alternative), messageId, target.alt_index)
      }
      if (shown) db.prepare('UPDATE codex_chat_messages SET tool_calls = ? WHERE id = ?').run(JSON.stringify([...parseToolCalls(row.tool_calls), ...calls]), messageId)
      return row.account_id
    }).immediate()
    if (accountId === undefined) return false
    publishRuntimeEvent({ name: 'chat.message.updated', topic: 'chat', visibility: 'owner', accountId,
      payload: { threadId, messageId, requestedByAccountId: accountId } })
    return true
  },

  addMessage(message: Pick<CodexChatMessageRecord, 'thread_id' | 'role' | 'content' | 'display_content' | 'tool_calls' | 'status' | 'error' | 'flags' | 'toolDirective' | 'mediaAttachments' | 'routing'> & { speaker_profile_id?: number | null; finish_reason?: string | null }, fileIds: string[] = [], options: { notify?: boolean } = {}) {
    const db = getUserSettingsDb()
    const saved = db.transaction(() => {
      const thread = CodexChatStore.findThreadById(message.thread_id)
      if (!thread) throw new Error('Chat thread not found')
      const attachments = FileStoreService.validateAttachments(chatAttachmentOwner(thread.account_id), fileIds)
      if (attachments.some(file => file.chatAttachment)) requirePrivateAttachmentDestination(thread.id)
      const result = db.prepare(`
        INSERT INTO codex_chat_messages (thread_id, role, content, display_content, tool_calls, status, error, speaker_profile_id, flags, finish_reason, media_attachments, tool_directive) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        message.thread_id,
        message.role,
        message.content,
        message.display_content ?? null,
        message.tool_calls.length > 0 ? JSON.stringify(message.tool_calls) : null,
        message.status,
        message.error,
        message.speaker_profile_id ?? null,
        message.flags?.length ? JSON.stringify(message.flags) : null,
        message.finish_reason ?? null,
        message.mediaAttachments?.length ? JSON.stringify(message.mediaAttachments) : null,
        message.role === 'user' && message.toolDirective ? JSON.stringify(message.toolDirective) : null,
      )
      for (const file of attachments) db.prepare('INSERT INTO chat_file_attachments (message_id, file_id) VALUES (?, ?)').run(result.lastInsertRowid, file.id)
      if (message.routing) writeMessageRouting(message.thread_id, Number(result.lastInsertRowid), message.routing)
      CodexChatStore.touchThread(message.thread_id)
      // Writing a message means the owner has seen everything before it.
      if (message.role === 'user') CodexChatStore.markRead(message.thread_id, Number(result.lastInsertRowid))
      return { id: Number(result.lastInsertRowid), accountId: thread.account_id }
    }).immediate()
    if (options.notify !== false) CodexChatStore.notifyMessageAdded({ ...saved, threadId: message.thread_id, role: message.role })
    return saved.id
  },

  /** Owners of an outer transaction suppress addMessage notifications and call this only after commit. */
  notifyMessageAdded(message: { id: number; threadId: number; accountId: number | null; role: CodexChatMessageRecord['role'] }) {
    notifySemanticChange('message')
    if (message.role === 'assistant') {
      publishRuntimeEvent({ name: 'chat.message.created', topic: 'chat', visibility: 'owner', accountId: message.accountId,
        payload: { threadId: message.threadId, messageId: message.id, requestedByAccountId: message.accountId } })
    }
  },
}

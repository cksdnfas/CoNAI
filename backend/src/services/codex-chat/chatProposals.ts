import { chatPageActionRequirement, type ChatExecutionContext, type ChatProposal } from '@conai/shared'
import type { McpRequester } from '../../mcp/context'
import { isRequesterAdmin, requesterHasRight } from '../../middleware/featureAccess'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { isAgentRoom } from './chatRoomWake'
import { announceChatReplyCard } from './chatReplyRegistry'

/** A proposal before it is stored: the shared contract without the row id. */
export type NewChatProposal = ChatProposal extends infer P ? (P extends { id: number } ? Omit<P, 'id'> : never) : never

export type StoredChatProposal = { id: number; replyId: string; seq: number; proposal: ChatProposal; createdAt: string }

type ProposalRow = { id: number; thread_id: number; reply_id: string; seq: number; kind: string; proposal: string; saved_id: number | null; saved: number; dismissed: number; created_date: string }

/** Told when a person saves or sets aside a card (a waiting task moves on from it). */
const resolvedListeners = new Set<(threadId: number, proposal: ChatProposal) => void>()
export function onProposalResolved(listener: (threadId: number, proposal: ChatProposal) => void) {
  resolvedListeners.add(listener)
  return () => { resolvedListeners.delete(listener) }
}
function resolved(id: number, proposal: ChatProposal | null) {
  const threadId = proposal ? ChatProposalStore.threadIdOf(id) : null
  if (threadId === null || !proposal) return
  for (const listener of resolvedListeners) { try { listener(threadId, proposal) } catch { /* a listener must not break the save */ } }
}

/** The `chat_proposals` table is created by userSettingsSchema.ts when the database opens. */
function table() {
  return getUserSettingsDb()
}

/** The stored JSON plus the columns a person's save writes back (`savedId`, or `saved` for updates). */
function toProposal(row: ProposalRow): ChatProposal {
  let body: Record<string, unknown> = {}
  try { body = JSON.parse(row.proposal) as Record<string, unknown> } catch { body = {} }
  // Older lore undo snapshots copied the row state into the JSON; the columns decide.
  if (row.kind === 'lore') { delete body.savedId; delete body.dismissed }
  const merged: Record<string, unknown> = { ...body, id: row.id }
  if (row.kind === 'profile_folder' || row.kind === 'profile_update' || row.kind === 'chat_settings' || row.kind === 'page_fields' || row.kind === 'workflow_graph' || row.kind === 'page_action' || row.kind === 'prompt_resource' || row.kind === 'automation') {
    if (row.saved === 1) merged.saved = true
  } else if (row.saved === 1) {
    merged.savedId = row.saved_id
    if (row.kind === 'character_library' || row.kind === 'art_style') merged.saved = true
  }
  if (row.dismissed === 1) merged.dismissed = true
  return merged as ChatProposal
}

export function hasStartedPageApplication(proposal: ChatProposal | null): boolean {
  if (!proposal || !['page_fields', 'workflow_graph', 'page_action'].includes(proposal.kind)) return false
  const { applicationStartedAt, expiresAt } = proposal as { applicationStartedAt?: unknown; expiresAt?: unknown }
  return typeof applicationStartedAt === 'number' && typeof expiresAt === 'number' && applicationStartedAt < expiresAt
}

export const ChatProposalStore = {
  /** Stores a proposal for the reply it was made in; `seq` is its order within that reply. */
  add(context: ChatExecutionContext, proposal: NewChatProposal): ChatProposal {
    if (isAgentRoom(context.threadId)) throw new Error('Agent rooms cannot create review cards. Report what needs review in your final result instead.')
    if (!context.replyId) throw new Error('Proposals need an active chat reply.')
    const db = table()
    const id = db.transaction(() => {
      const { count } = db.prepare('SELECT COUNT(*) AS count FROM chat_proposals WHERE thread_id = ? AND reply_id = ?').get(context.threadId, context.replyId) as { count: number }
      const result = db.prepare('INSERT INTO chat_proposals (thread_id, reply_id, seq, kind, proposal) VALUES (?, ?, ?, ?, ?)')
        .run(context.threadId, context.replyId, count, proposal.kind, JSON.stringify(context.autoApprove ? { ...proposal, autoApprove: context.autoApprove } : proposal))
      return Number(result.lastInsertRowid)
    })()
    const stored = ChatProposalStore.find(id) as ChatProposal
    // Every engine's cards reach the live reply here, as stored (a tool result's copy can hide rated text).
    announceChatReplyCard(context, stored)
    return stored
  },

  /** Every proposal of a chat, in reply then seq order. */
  listForThread(threadId: number): StoredChatProposal[] {
    const rows = table().prepare('SELECT * FROM chat_proposals WHERE thread_id = ? ORDER BY id ASC').all(threadId) as ProposalRow[]
    // Ids grow with insertion, so id order is also seq order within a reply.
    return rows.map((row) => ({ id: row.id, replyId: row.reply_id, seq: row.seq, proposal: toProposal(row), createdAt: row.created_date }))
  },

  find(id: number): ChatProposal | null {
    const row = table().prepare('SELECT * FROM chat_proposals WHERE id = ?').get(id) as ProposalRow | undefined
    return row ? toProposal(row) : null
  },

  /** Server-only start marker: a successful owned page-check may be acknowledged after expiry. */
  markPageStarted(id: number): boolean {
    const now = Date.now()
    return table().prepare(`UPDATE chat_proposals SET proposal = json_set(proposal, '$.applicationStartedAt', ?)
      WHERE id = ? AND kind IN ('page_fields', 'workflow_graph', 'page_action') AND saved = 0 AND dismissed = 0
      AND json_extract(proposal, '$.expiresAt') > ?`).run(now, id, now).changes === 1
  },

  pageApplicationStarted(id: number): boolean {
    return hasStartedPageApplication(ChatProposalStore.find(id))
  },

  /** Keep what undoing an applied lore entry needs (the entry before and after, a file it created), without general entry history. */
  updateLoreUndo(id: number, patch: { undoBefore?: Record<string, unknown>; undoAfter?: Record<string, unknown>; createdFileId?: string; undone?: boolean }): ChatProposal | null {
    const proposal = ChatProposalStore.find(id)
    if (proposal?.kind !== 'lore') return null
    // Saved and set-aside come from the row's columns; the JSON keeps only the proposal itself.
    const { id: _id, savedId: _savedId, dismissed: _dismissed, ...body } = proposal
    table().prepare('UPDATE chat_proposals SET proposal = ? WHERE id = ?').run(JSON.stringify({ ...body, ...patch }), id)
    return ChatProposalStore.find(id)
  },

  /** The chat a proposal belongs to (for the visibility check before saving it), or null when unknown. */
  threadIdOf(id: number): number | null {
    const row = table().prepare('SELECT thread_id FROM chat_proposals WHERE id = ?').get(id) as { thread_id: number } | undefined
    return row ? row.thread_id : null
  },

  replyIdOf(id: number): string | null {
    const row = table().prepare('SELECT reply_id FROM chat_proposals WHERE id = ?').get(id) as { reply_id: string } | undefined
    return row?.reply_id ?? null
  },

  /** Saved, and no longer set aside. */
  markSaved(id: number, savedId: number | null, options: { notify?: boolean } = {}): ChatProposal | null {
    const changed = table().prepare('UPDATE chat_proposals SET saved = 1, saved_id = ?, dismissed = 0 WHERE id = ?').run(savedId, id).changes
    const proposal = changed > 0 ? ChatProposalStore.find(id) : null
    if (options.notify !== false) resolved(id, proposal)
    return proposal
  },

  /** Transaction owners call this only after committing a saved marker. */
  notifySaved(proposal: ChatProposal) {
    resolved(proposal.id, proposal)
  },

  /** A saved lore entry was undone: it counts as set aside from then on (not proposed again, not saved in the stats). */
  markUndone(id: number): ChatProposal | null {
    table().prepare('UPDATE chat_proposals SET saved = 0, saved_id = NULL, dismissed = 1 WHERE id = ?').run(id)
    return ChatProposalStore.find(id)
  },

  /** A person set the proposal aside (무시); a saved one stays saved. */
  markDismissed(id: number): ChatProposal | null {
    const changed = table().prepare('UPDATE chat_proposals SET dismissed = 1 WHERE id = ? AND saved = 0').run(id).changes
    const proposal = changed > 0 ? ChatProposalStore.find(id) : null
    resolved(id, proposal)
    return proposal
  },

  /** The proposals of one kind in one reply. */
  forReply(threadId: number, replyId: string, kind: string): ChatProposal[] {
    const rows = table().prepare('SELECT * FROM chat_proposals WHERE thread_id = ? AND reply_id = ? AND kind = ? ORDER BY id ASC').all(threadId, replyId, kind) as ProposalRow[]
    return rows.map(toProposal)
  },

  /** A removed reply lets go of its review cards, without undoing effects already applied. */
  deleteForReply(threadId: number, replyId: string) {
    table().prepare('DELETE FROM chat_proposals WHERE thread_id = ? AND reply_id = ?').run(threadId, replyId)
  },

  /** Every proposal of one kind a person set aside in a chat, newest first, at most `limit`. */
  dismissedOfKind(threadId: number, kind: string, limit: number): ChatProposal[] {
    const rows = table().prepare('SELECT * FROM chat_proposals WHERE thread_id = ? AND kind = ? AND dismissed = 1 ORDER BY id DESC LIMIT ?').all(threadId, kind, limit) as ProposalRow[]
    return rows.map(toProposal)
  },

  /** A deleted chat's proposals (see CodexChatStore.deleteThread): its id could be handed out again. */
  deleteForThread(threadId: number) {
    return table().prepare('DELETE FROM chat_proposals WHERE thread_id = ?').run(threadId).changes
  },
}

/** These tools enforce one stored proposal per reply, including proposals already saved or dismissed. */
export function isChatProposalToolAvailable(context: ChatExecutionContext | undefined, toolName: string) {
  if (toolName === 'propose_profile_assets' && context?.replyId && ChatProposalStore.forReply(context.threadId, context.replyId, 'character_assets').length) return false
  const kind = toolName === 'save_lore' ? 'lore' : toolName === 'propose_profile_assets' ? 'profile_assets' : null
  return !kind || !context?.replyId || ChatProposalStore.forReply(context.threadId, context.replyId, kind).length === 0
}

/**
 * What a call of one of these tools gets once this reply holds its proposal (null: it may run). The tools stay listed
 * for the whole reply: the tool list opens every request, and dropping one would make a provider cache read it again.
 */
export function chatProposalToolRefusal(context: ChatExecutionContext | undefined, toolName: string): string | null {
  if (isChatProposalToolAvailable(context, toolName)) return null
  return `This reply already has a ${toolName === 'save_lore' ? 'lore' : 'profile asset'} proposal (one per reply). Do not call ${toolName} again in this reply; propose in a later reply if it still matters.`
}

/** A reviewed card refused at apply time (status: 403 permission, 404 gone, 409 changed or already handled). */
export class ChatProposalApplyError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

/**
 * The live permission of the screen action a reviewed card stands for (prompt.create, workflow.schedule_save,
 * settings.routine, …), checked as the person applying it, so a card never grants more than that screen's button.
 */
export function requireProposalActionRight(requester: McpRequester, actionId: string) {
  const requirement = chatPageActionRequirement(actionId)
  if (requirement === null || requirement === 'signedIn') return
  const admin = isRequesterAdmin(requester)
  if (requirement === 'admin' ? admin : admin || requesterHasRight(requester, requirement)) return
  throw new ChatProposalApplyError(requirement === 'admin' ? '관리자 권한이 필요해.' : `Permission required: content.${requirement}`, 403)
}

/** The stored card of one kind that is still open (neither saved nor set aside). */
export function openProposalOfKind<K extends ChatProposal['kind']>(id: number, kind: K): Extract<ChatProposal, { kind: K }> {
  const proposal = ChatProposalStore.find(id)
  if (proposal?.kind !== kind) throw new ChatProposalApplyError('제안을 찾을 수 없어.', 404)
  if ((proposal as { saved?: boolean }).saved || proposal.dismissed) throw new ChatProposalApplyError('이미 적용하거나 넘긴 제안이야.', 409)
  return proposal as Extract<ChatProposal, { kind: K }>
}

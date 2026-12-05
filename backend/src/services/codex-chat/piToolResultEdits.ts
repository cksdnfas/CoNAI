import { PAGE_VIEW_TOOLS } from './chatPageContext'
import type { PageViewEdit, ProjectedSessionEntries } from './piPageViewEdits'

/**
 * What a pi chat's session no longer needs to carry of its older tool results: a long result (its text over
 * STALE_RESULT_MIN_CHARS) from before the latest two user messages keeps its head and a note to run the tool again.
 * Screens are left to supersededPageViewEdits (PAGE_VIEW_TOOLS), and image parts stay as they are. Every edit
 * rewrites the provider's cached prompt from that message on, so they go together and only once enough has piled up
 * (STALE_BATCH_CHARS), or after a pause (`idle`, piIdleResume), when the cache has gone cold anyway.
 */

const STALE_RESULT_MIN_CHARS = 1500
const STALE_BATCH_CHARS = 24_000
const STALE_IDLE_BATCH_CHARS = 4000
const KEPT_HEAD_CHARS = 300

type Part = { type?: unknown; text?: unknown }

export function staleToolResultEdits(entries: ProjectedSessionEntries, idle: boolean): PageViewEdit[] {
  const users = entries.flatMap((entry, index) => (entry.messages.some((message) => (message as { role?: unknown } | null)?.role === 'user') ? [index] : []))
  if (users.length < 2) return []
  const recent = users[users.length - 2]
  const candidates = entries.slice(0, recent).flatMap((entry) => {
    if (entry.sourceEntry.type !== 'message' || entry.messages.length !== 1) return []
    const { role, toolName, content } = (entry.messages[0] ?? {}) as { role?: unknown; toolName?: unknown; content?: unknown }
    if (role !== 'toolResult' || typeof toolName !== 'string' || PAGE_VIEW_TOOLS.has(toolName) || !Array.isArray(content)) return []
    const text = (content as Part[]).flatMap((part) => (part?.type === 'text' && typeof part.text === 'string' ? [part.text] : [])).join('')
    return text.length > STALE_RESULT_MIN_CHARS ? [{ targetId: entry.sourceEntry.id, toolName, content: content as Part[], text }] : []
  })
  const total = candidates.reduce((sum, candidate) => sum + candidate.text.length, 0)
  if (total < STALE_BATCH_CHARS && !(idle && total >= STALE_IDLE_BATCH_CHARS)) return []
  return candidates.map(({ targetId, toolName, content, text }) => {
    const head = text.slice(0, KEPT_HEAD_CHARS)
    const short = { type: 'text', text: `${head}\n...(omitted ${text.length - head.length} of ${text.length} chars from earlier ${toolName} result; re-run the tool if needed.)` }
    const first = content.findIndex((part) => part?.type === 'text')
    return { targetId, content: content.flatMap((part, index) => (part?.type !== 'text' ? [part] : index === first ? [short] : [])) }
  })
}

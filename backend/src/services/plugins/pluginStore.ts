import { createHash, randomBytes } from 'crypto'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import type Database from 'better-sqlite3'

export class PluginError extends Error { constructor(message: string, readonly status = 400) { super(message) } }
/** Instance, proposal, approval and media tokens: 48 hex characters, stored only as their hash. */
export const pluginToken = () => randomBytes(24).toString('hex')
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

export function pluginDb(): Database.Database {
  return getUserSettingsDb()
}

const changeListeners = new Set<(id: string) => unknown>()
/** Install, update, enable, disable and remove call this; the server runtime follows along. */
export function onPluginChanged(listener: (id: string) => unknown) {
  changeListeners.add(listener)
  return () => { changeListeners.delete(listener) }
}
export async function pluginChanged(id: string) {
  await Promise.all([...changeListeners].map(listener => listener(id)))
}

/**
 * Room for one more review card on a plugin window (file saves, project changes and media jobs share the table):
 * expired cards go first, then at most 24 kept and 4 still waiting for the person.
 */
export function requireProposalRoom(instanceId: string) {
  const store = pluginDb()
  store.prepare('DELETE FROM plugin_proposals WHERE expires_at < ?').run(Date.now())
  const counts = store.prepare('SELECT COUNT(*) AS total, SUM(result IS NULL) AS pending FROM plugin_proposals WHERE instance_id=?').get(instanceId) as { total: number; pending: number | null }
  if (counts.total >= 24 || (counts.pending ?? 0) >= 4) throw new PluginError('대기 중인 검토를 먼저 처리해줘.', 429)
}
/** The host's approval of one card: the token goes back to the host, only its hash is stored. */
export function issueProposalApproval(proposalId: string) {
  const approval = pluginToken()
  pluginDb().prepare('UPDATE plugin_proposals SET approval_hash=? WHERE id=?').run(sha256(approval), proposalId)
  return approval
}

const MEDIA_LINK_MS = 60_000
/**
 * Bearer links for media a plugin page shows (`<video src>` can't send a session). A link lives a minute from its
 * last use, so a player seeking or re-buffering keeps working; the plugin window's lease still bounds it.
 */
export class PluginMediaGrants<T extends { instanceId: string }> {
  private readonly grants = new Map<string, T & { expiresAt: number }>()
  issue(grant: T) {
    const now = Date.now()
    for (const [key, value] of this.grants) if (value.expiresAt <= now) this.grants.delete(key)
    if (this.grants.size >= 1000) throw new PluginError('미디어 요청이 너무 많아.', 429)
    const token = pluginToken(), expiresAt = now + MEDIA_LINK_MS
    this.grants.set(sha256(token), { ...grant, expiresAt })
    return { token, expiresAt }
  }
  use(token: string) {
    const grant = this.grants.get(sha256(token))
    if (!grant || grant.expiresAt <= Date.now()) throw new PluginError('미디어 링크가 만료됐어.', 410)
    grant.expiresAt = Date.now() + MEDIA_LINK_MS
    return grant
  }
}

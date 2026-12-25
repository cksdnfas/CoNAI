import type Database from 'better-sqlite3'
import { setTimeout as delay } from 'node:timers/promises'
import type { ChatAgentCallStatus, ChatAgentOnDone, ChatExecutionContext } from '@conai/shared'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import type { McpRequester } from '../../mcp/context'
import { resolveAutomationRunAs } from '../automationRunAs'
import { AutomationSwitch } from '../automationSwitch'
import { FileStoreService, chatAttachmentOwner, fileOwnerKey } from '../fileStoreService'
import { canUseChatProfile, resolveChatAccess, resolveChatProfileToolGrant } from './codexChatAccess'
import { BoardCallRooms } from '../posts/boardCallRooms'
import { moveThreadFileChanges } from './chatFileChanges'
import { ChatProfileStore } from './chatProfiles'
import { CodexChatStore } from './codexChatStore'
import { onChatReplyFinished, requireActiveChatReply } from './chatReplyRegistry'
import { translateReply } from './chatTranslation'
import { withChatRoomTurn } from './chatRoomQueue'
import { userPersonaForThread } from './chatUserProfiles'
import { ChatWakeBusyError, ensureAutomationRoom, forgetAutomationRoom, isAgentRoom, wakeChatRoom, wakeFailure } from './chatRoomWake'
import { automationResults } from './chatAutomationResults'
import { backupFileName } from './chatBackup'
import { hasPrivateAttachmentContext, markPrivateAttachmentContext } from './chatAttachmentPrivacy'

type AgentCall = {
  id: number; account_key: string; caller_thread_id: number; caller_profile_id: number
  agent_profile_id: number; agent_thread_id: number | null; agent_after_message_id: number; agent_name: string; caller_name: string
  instruction: string; on_done: ChatAgentOnDone; status: ChatAgentCallStatus; error: string | null
  result_message_id: number | null; finished_at: string | null; expires_at: string | null; created_at: string
  reaction_state: 'pending' | 'running' | 'done'; reaction_attempts: number; log_file_id: string | null
  publish_failed: number; private_attachments: number
}

const ensured = new WeakSet<Database.Database>()
function table() {
  const db = getUserSettingsDb()
  if (!ensured.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_agent_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, account_key TEXT NOT NULL,
      caller_thread_id INTEGER NOT NULL, caller_profile_id INTEGER NOT NULL,
      agent_profile_id INTEGER NOT NULL, agent_thread_id INTEGER, agent_after_message_id INTEGER NOT NULL DEFAULT 0,
      agent_name TEXT NOT NULL, caller_name TEXT NOT NULL, instruction TEXT NOT NULL,
      on_done TEXT NOT NULL CHECK(on_done IN ('notify','react')),
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled')),
      error TEXT, result_message_id INTEGER, finished_at TEXT, expires_at TEXT,
      created_at TEXT NOT NULL, reaction_state TEXT NOT NULL DEFAULT 'pending',
      reaction_attempts INTEGER NOT NULL DEFAULT 0, log_file_id TEXT, publish_failed INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS chat_agent_calls_caller ON chat_agent_calls(caller_thread_id, status);
    CREATE INDEX IF NOT EXISTS chat_agent_calls_expiry ON chat_agent_calls(expires_at);
    CREATE INDEX IF NOT EXISTS chat_agent_calls_state ON chat_agent_calls(status, reaction_state);`)
    if (!(db.prepare('PRAGMA table_info(chat_agent_calls)').all() as Array<{ name: string }>).some(column => column.name === 'publish_failed')) {
      db.exec('ALTER TABLE chat_agent_calls ADD COLUMN publish_failed INTEGER NOT NULL DEFAULT 0')
    }
    if (!(db.prepare('PRAGMA table_info(chat_agent_calls)').all() as Array<{ name: string }>).some(column => column.name === 'private_attachments')) {
      db.exec('ALTER TABLE chat_agent_calls ADD COLUMN private_attachments INTEGER NOT NULL DEFAULT 0')
    }
    // A first use inside a surrounding transaction can be rolled back along with CREATE TABLE.
    if (!db.inTransaction) ensured.add(db)
  }
  return db
}
const accountIdOf = (call: AgentCall) => call.account_key === 'bootstrap' ? null : Number(call.account_key)
const roomKey = (id: number) => `agent:${id}`
const running = new Map<number, AbortController>()
const reacting = new Map<number, AbortController>()
let timer: NodeJS.Timeout | null = null
let stopReplyListener: (() => void) | null = null
const processing = new Map<number, { promise: Promise<void>; controller: AbortController }>()
const pendingTranslations = new Map<number, string>()
/** How often a call admitted while automation is paused looks at the switch again (as often as routines poll). */
const PAUSED_RECHECK_MS = 15_000
function find(id: number) { return table().prepare('SELECT * FROM chat_agent_calls WHERE id = ?').get(id) as AgentCall | undefined }
function warn(id: number, error: unknown) { console.warn(`[chat-agent] ${id}:`, error instanceof Error ? error.message : error) }

/** The owner of the bound room, never a caller-supplied account or the agent profile's author. */
function delegationRestricted(chat: ChatExecutionContext) {
  return chat.page?.path.startsWith('/public/') === true || BoardCallRooms.runFor(chat.threadId, chat.profileId) !== null || isAgentRoom(chat.threadId)
}

function callerAllowsAgents(requester: McpRequester, chat: ChatExecutionContext) {
  const profile = ChatProfileStore.findToolGrant(chat.profileId)
  if (!profile) return false
  const grant = resolveChatProfileToolGrant(profile, resolveChatAccess(requester.accountId))
  return grant.scopes.length > 0 && (grant.toolAllowlist === null || grant.toolAllowlist.includes('call_agent'))
}

export function usableChatAgents(requester: McpRequester, chat: ChatExecutionContext) {
  if (!CodexChatStore.findThread(chat.threadId, requester.accountId) || delegationRestricted(chat) || !callerAllowsAgents(requester, chat)) return []
  const access = resolveChatAccess(requester.accountId)
  return ChatProfileStore.listAgents()
    .filter(profile => profile.id !== chat.profileId && canUseChatProfile(access, profile))
    .map(({ id, name, agentDescription }) => ({ id, name, agentDescription }))
}

function requireAgent(requester: McpRequester, chat: ChatExecutionContext, profileId: number) {
  if (!CodexChatStore.findThread(chat.threadId, requester.accountId)) throw new Error('호출한 채팅방을 찾을 수 없어.')
  if (delegationRestricted(chat)) throw new Error('Agent delegation is not allowed in agent rooms, board calls or public pages.')
  const profile = ChatProfileStore.find(profileId)
  if (!profile || profile.id === chat.profileId || !profile.isEnabled || !profile.agentEnabled || !canUseChatProfile(resolveChatAccess(requester.accountId), profile)) {
    throw new Error('사용 가능한 에이전트 프로필이 아니야.')
  }
  if (!callerAllowsAgents(requester, chat)) throw new Error('이 프로필의 도구 설정에서는 에이전트를 호출할 수 없어.')
  return profile
}

function handedAttachments(requester: McpRequester, threadId: number, fileIds: string[] | undefined) {
  const attachments = FileStoreService.validateAttachments(chatAttachmentOwner(requester.accountId), fileIds ?? [])
  const attached = getUserSettingsDb().prepare(`SELECT 1 FROM chat_file_attachments a JOIN codex_chat_messages m ON m.id = a.message_id
    WHERE m.thread_id = ? AND a.file_id = ?`)
  for (const file of attachments) {
    if (!file.chatAttachment || !attached.get(threadId, file.id)) throw new Error('호출한 채팅에 실제로 연결된 개인 첨부만 에이전트에게 넘길 수 있어.')
  }
  return attachments.map(file => file.id)
}

/** Admission is synchronous. The model receives a running id before any agent model invocation. No call/cost cap. */
export function callChatAgent(requester: McpRequester, chat: ChatExecutionContext, input: {
  agentProfileId: number; instruction: string; mediaHashes?: string[]; fileIds?: string[]; onDone?: ChatAgentOnDone
}) {
  requireActiveChatReply(chat)
  const agent = requireAgent(requester, chat, input.agentProfileId)
  const fileIds = handedAttachments(requester, chat.threadId, input.fileIds)
  const instruction = input.instruction.trim()
  if (!instruction || instruction.length > 20_000) throw new Error('에이전트 지시는 1~20000자로 입력해줘.')
  if (input.onDone !== undefined && input.onDone !== 'notify' && input.onDone !== 'react') throw new Error('on_done must be notify or react.')
  const caller = ChatProfileStore.find(chat.profileId)
  if (!caller) throw new Error('호출한 프로필을 찾을 수 없어.')
  const id = Number(table().prepare(`INSERT INTO chat_agent_calls
    (account_key, caller_thread_id, caller_profile_id, agent_profile_id, agent_name, caller_name, instruction, on_done, status, created_at, private_attachments)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`).run(requester.accountId === null ? 'bootstrap' : String(requester.accountId),
    chat.threadId, chat.profileId, agent.id, agent.name, caller.name, instruction, input.onDone ?? 'notify', new Date().toISOString(), Number(hasPrivateAttachmentContext(chat.threadId))).lastInsertRowid)
  const controller = new AbortController()
  running.set(id, controller)
  setImmediate(() => { void execute(id, requester, chat, input.mediaHashes, fileIds, controller).catch(error => warn(id, error)) })
  return { callId: id, status: 'running' as const, ...(AutomationSwitch.isPaused() ? { note: 'Automation is paused: the agent starts once it is switched back on.' } : {}) }
}

function repliesOf(call: AgentCall) {
  return call.agent_thread_id === null ? [] : CodexChatStore.listMessages(call.agent_thread_id, { after: call.agent_after_message_id }).filter(reply => reply.role === 'assistant')
}

/** Reusable for initial delivery and jobs/file writes arriving after a failed reply was published. */
function moveResultLinks(call: AgentCall, messageId: number) {
  if (call.agent_thread_id === null) return
  const replyId = `agent-result:${call.id}`
  const db = table()
  db.transaction(() => {
    db.prepare('UPDATE chat_generation_links SET thread_id = ?, reply_id = ?, message_id = ?, reaction_target = 0 WHERE thread_id = ?')
      .run(call.caller_thread_id, replyId, messageId, call.agent_thread_id)
    moveThreadFileChanges(call.agent_thread_id!, call.caller_thread_id, replyId)
  })()
}

/** Publishing and the marker commit together: sweeps/restarts never post a second result. */
async function publish(call: AgentCall, signal: AbortSignal) {
  if (call.publish_failed || call.result_message_id !== null || (call.status !== 'completed' && call.status !== 'failed')) return true
  try {
    return await withChatRoomTurn(call.caller_thread_id, { waitBusyMs: 5_000, signal }, () => publishInRoom(call, signal))
  } catch (error) {
    if (error instanceof ChatWakeBusyError) return false
    throw error
  }
}

async function publishInRoom(call: AgentCall, signal: AbortSignal) {
  const { CodexChatService } = await import('./codexChatService')
  signal.throwIfAborted()
  const thread = CodexChatStore.findThread(call.caller_thread_id, accountIdOf(call))
  if (!thread) return true
  const replies = repliesOf(call)
  const content = call.status === 'failed' ? `${call.agent_name} 에이전트 작업 실패: ${call.error ?? '작업을 완료하지 못했어.'}` : replies.map(reply => reply.content).filter(Boolean).join('\n\n')
  const profileId = thread.kind === 'group' ? call.caller_profile_id : thread.profile_id ?? call.caller_profile_id
  const profile = ChatProfileStore.find(profileId, thread.id)
  const replyId = `agent-result:${call.id}`
  const parts = call.status === 'completed' ? replies : [{ content, display_content: null }]
  const displayed = pendingTranslations.get(call.id) ?? (await Promise.all(parts.map(async reply => reply.display_content?.trim() ? reply.display_content
    : await translateReply(profile, reply.content, signal, userPersonaForThread(thread).name, { threadId: thread.id, replyId }) ?? reply.content)))
    .filter(Boolean).join('\n\n')
  signal.throwIfAborted()
  // Human sends can still win during translation. Reuse the paid result until publication commits.
  pendingTranslations.set(call.id, displayed)
  const db = table()
  const savedId = db.transaction(() => {
    const current = find(call.id)
    if (!current || current.status !== call.status || current.result_message_id !== null || !CodexChatStore.findThread(call.caller_thread_id, accountIdOf(call))) return null
    if (CodexChatService.isRunning(thread.id)) return
    const { calls, messageToolsTruncated: toolsTruncated } = automationResults(replies)
    const messageId = CodexChatStore.addMessage({
      thread_id: call.caller_thread_id, role: 'assistant', speaker_profile_id: call.agent_profile_id,
      content, display_content: displayed && displayed !== content ? displayed : null,
      tool_calls: calls, status: 'completed', error: null,
      routing: { replyId, replyTo: null, recipients: ['room'], agent: {
        callId: call.id, profileId: call.agent_profile_id, name: call.agent_name,
        status: call.status as 'completed' | 'failed', toolsTruncated,
      } },
    }, [], { notify: false })
    // Keep queued generation ownership in the durable result room, not the expiring room. Generic generation
    // reactions must not wake it a second time; on_done controls the one reaction.
    moveResultLinks(call, messageId)
    db.prepare('UPDATE chat_agent_calls SET result_message_id = ? WHERE id = ?').run(messageId, call.id)
    return messageId
  }).immediate()
  if (savedId === undefined) return false
  pendingTranslations.delete(call.id)
  if (savedId === null) return false
  CodexChatStore.notifyMessageAdded({ id: savedId, threadId: call.caller_thread_id, accountId: accountIdOf(call), role: 'assistant' })
  return true
}

function finish(id: number, status: 'completed' | 'failed', error: string | null) {
  const now = Date.now()
  table().prepare(`UPDATE chat_agent_calls SET status = ?, error = ?, finished_at = ?, expires_at = ?
    WHERE id = ? AND status = 'running'`).run(status, error?.slice(0, 1000) ?? null, new Date(now).toISOString(), new Date(now + 3_600_000).toISOString(), id)
  const call = find(id)
  if (call) void processCall(call).catch(error => warn(id, error))
}

async function execute(id: number, requester: McpRequester, chat: ChatExecutionContext, mediaHashes: string[] | undefined, fileIds: string[], controller: AbortController) {
  const signal = controller.signal
  try {
    signal.throwIfAborted()
    // The stop-everything switch: like a due routine, an admitted call waits until it is off again.
    while (AutomationSwitch.isPaused()) await delay(PAUSED_RECHECK_MS, undefined, { signal })
    const call = find(id)!
    requireAgent(requester, chat, call.agent_profile_id)
    const room = await ensureAutomationRoom(requester, call.agent_profile_id, roomKey(id), `${call.agent_name} · 에이전트 #${id}`)
    if (call.private_attachments) markPrivateAttachmentContext(room.id)
    table().prepare('UPDATE chat_agent_calls SET agent_thread_id = ?, agent_after_message_id = ? WHERE id = ?')
      .run(room.id, CodexChatStore.latestMessageId(room.id) ?? 0, id)
    signal.throwIfAborted()
    handedAttachments(requester, chat.threadId, fileIds)
    const result = await wakeChatRoom({ requester, threadId: room.id, instruction: call.instruction,
      routing: { source: 'agent', id, name: call.caller_name }, mediaHashes, fileIds, signal })
    signal.throwIfAborted()
    const failure = wakeFailure(result, '에이전트가 작업을 완료하지 못했어.')
    if (failure !== null) throw new Error(failure)
    // An after-preset still has to enqueue its job before we can transfer its durable references.
    while (table().prepare("SELECT 1 FROM chat_deferred_generations WHERE thread_id = ? AND state IN ('pending','writing') LIMIT 1").get(room.id)) {
      await delay(1000, undefined, { signal })
    }
    signal.throwIfAborted()
    finish(id, 'completed', null)
  } catch (error) {
    if (!signal.aborted) finish(id, 'failed', error instanceof Error ? error.message : String(error))
  } finally {
    running.delete(id)
  }
}

/** Called at the shared deletion boundary, covering both direct and group callers. */
export function cancelAgentCallsForThread(threadId: number) {
  const db = table()
  const calls = db.prepare("SELECT * FROM chat_agent_calls WHERE caller_thread_id = ? AND (status = 'running' OR reaction_state != 'done')").all(threadId) as AgentCall[]
  const now = Date.now()
  for (const call of calls) {
    db.prepare(`UPDATE chat_agent_calls SET status = CASE WHEN status = 'running' THEN 'cancelled' ELSE status END,
      finished_at = COALESCE(finished_at, ?), expires_at = COALESCE(expires_at, ?), reaction_state = 'done'
      WHERE id = ?`).run(new Date(now).toISOString(), new Date(now + 3_600_000).toISOString(), call.id)
  }
  return () => {
    for (const call of calls) {
      pendingTranslations.delete(call.id)
      running.get(call.id)?.abort()
      reacting.get(call.id)?.abort()
      processing.get(call.id)?.controller.abort()
    }
  }
}

async function react(call: AgentCall, now = Date.now()) {
  if (call.on_done !== 'react' || call.reaction_state !== 'pending' || call.result_message_id === null || reacting.has(call.id)) return
  // The stop-everything switch: the wake stays pending and the sweep delivers it once the switch is off.
  if (AutomationSwitch.isPaused()) return
  const db = table()
  // Check terminal queue state rather than thumbnail placeholders (a partially completed batch may have both).
  const result = CodexChatStore.findMessage(call.caller_thread_id, call.result_message_id)
  const linked = db.prepare('SELECT job_id FROM chat_generation_links WHERE thread_id = ? AND reply_id = ?')
    .all(call.caller_thread_id, `agent-result:${call.id}`) as Array<{ job_id: number }>
  const jobIds = [...new Set([...linked.map(row => row.job_id),
    ...(result?.tool_calls.flatMap(tool => [...tool.jobIds ?? [], ...tool.pendingJobIds ?? []]) ?? [])])]
  const jobsStillRunning = jobIds.length > 0 && !!db.prepare(`SELECT 1 FROM generation_queue_jobs
    WHERE id IN (${jobIds.map(() => '?').join(',')}) AND status NOT IN ('completed','failed','cancelled') LIMIT 1`).get(...jobIds)
  if (jobsStillRunning && now < Date.parse(call.finished_at!) + 30 * 60_000) return
  const runAs = resolveAutomationRunAs(accountIdOf(call), [])
  if (!runAs.ok || !CodexChatStore.findThread(call.caller_thread_id, accountIdOf(call))) {
    db.prepare("UPDATE chat_agent_calls SET reaction_state = 'done' WHERE id = ?").run(call.id)
    return
  }
  const controller = new AbortController()
  reacting.set(call.id, controller)
  try {
    if (!db.prepare("UPDATE chat_agent_calls SET reaction_state = 'running', reaction_attempts = reaction_attempts + 1 WHERE id = ? AND reaction_state = 'pending'").run(call.id).changes) return
    await wakeChatRoom({ requester: runAs.requester, threadId: call.caller_thread_id,
      instruction: `The result of the agent ${call.agent_name} arrived in message #${call.result_message_id}. ${jobsStillRunning ? 'The 30-minute wait limit was reached and some generation jobs are still running; do not say they are finished.' : 'Its generation jobs are finished too.'} Check the result and the tool outputs, and react as needed.`,
      routing: { source: 'agent_result', id: call.id, name: call.agent_name }, recipients: [call.caller_profile_id], signal: controller.signal })
    db.prepare("UPDATE chat_agent_calls SET reaction_state = 'done' WHERE id = ?").run(call.id)
  } catch (error) {
    db.prepare('UPDATE chat_agent_calls SET reaction_state = ? WHERE id = ?')
      .run(error instanceof ChatWakeBusyError && call.reaction_attempts + 1 < 60 && !controller.signal.aborted ? 'pending' : 'done', call.id)
    if (!(error instanceof ChatWakeBusyError) && !controller.signal.aborted) warn(call.id, error)
  } finally { reacting.delete(call.id) }
}

/** Generation jobs the agent queued still run under its room and this call's binding (see requireQueuedChatGenerationAccess). */
function hasUnfinishedJobs(call: AgentCall) {
  return Boolean(table().prepare(`SELECT 1 FROM chat_generation_links l JOIN generation_queue_jobs j ON j.id = l.job_id
    WHERE ((l.thread_id = ? AND l.reply_id = ?) OR l.thread_id = ?) AND j.status NOT IN ('completed','failed','cancelled') LIMIT 1`)
    .get(call.caller_thread_id, `agent-result:${call.id}`, call.agent_thread_id))
}

async function cleanup(call: AgentCall) {
  const accountId = accountIdOf(call)
  if (!call.publish_failed && (call.status === 'completed' || call.status === 'failed') && call.result_message_id === null && CodexChatStore.findThread(call.caller_thread_id, accountId)) return
  // The sweep comes back for the room and the record once those jobs are finished.
  if (hasUnfinishedJobs(call)) return
  if (call.status === 'failed' && !call.log_file_id && !call.private_attachments) {
    const owner = fileOwnerKey(accountId)
    const root = FileStoreService.ensureFolder(owner, null, '에이전트 작업 기록')
    const day = FileStoreService.ensureFolder(owner, root.id, call.finished_at!.slice(0, 10))
    const replies = repliesOf(call)
    const result = call.result_message_id === null ? undefined : CodexChatStore.findMessage(call.caller_thread_id, call.result_message_id)
    const { tools, summaryToolsTruncated: toolsTruncated } = automationResults(result ? [result] : replies)
    const file = FileStoreService.writeText(owner, day.id, backupFileName(call.agent_name, call.id), JSON.stringify({
      call: { id: call.id, accountKey: call.account_key, callerThreadId: call.caller_thread_id, callerProfileId: call.caller_profile_id,
        agentProfileId: call.agent_profile_id, agentThreadId: call.agent_thread_id, agentName: call.agent_name, callerName: call.caller_name,
        onDone: call.on_done, createdAt: call.created_at, finishedAt: call.finished_at, expiresAt: call.expires_at },
      instruction: call.instruction.slice(0, 500), status: call.status, error: call.error,
      agentReply: replies.map(reply => reply.display_content ?? reply.content).join('\n\n').slice(0, 1000),
      // Only typed result metadata: raw output/arguments can contain setup prompts or system text.
      tools: tools.map(({ output: _output, summary: _summary, ...tool }) => tool), toolsTruncated,
    }, null, 2))
    table().prepare('UPDATE chat_agent_calls SET log_file_id = ? WHERE id = ?').run(file.id, call.id)
  }
  if (call.agent_thread_id !== null && CodexChatStore.findThread(call.agent_thread_id, accountId)) {
    const { CodexChatService } = await import('./codexChatService')
    if (call.result_message_id !== null && CodexChatStore.findMessage(call.caller_thread_id, call.result_message_id)) moveResultLinks(call, call.result_message_id)
    await CodexChatService.deleteThread({ accountId, accountType: null }, call.agent_thread_id)
  }
  forgetAutomationRoom(accountId, roomKey(call.id))
  // A reaction not delivered yet (a busy room, the paused switch) keeps only the call's record;
  // its durable job links and result already live in the caller room.
  if (call.on_done === 'react' && call.reaction_state !== 'done') {
    table().prepare('UPDATE chat_agent_calls SET agent_thread_id = NULL WHERE id = ?').run(call.id)
  } else {
    table().prepare('DELETE FROM chat_agent_calls WHERE id = ?').run(call.id)
  }
}

/** Independent deliveries: a busy/translated caller never holds up another call or the sweep. */
function processCall(row: AgentCall, now = new Date()): Promise<void> {
  const existing = processing.get(row.id)
  if (existing) return existing.promise
  const controller = new AbortController()
  const promise = (async () => {
    try {
      try {
        if (!await publish(row, controller.signal)) return
      } catch (error) {
        if (controller.signal.aborted) return
        if (!row.expires_at || now.getTime() < Date.parse(row.expires_at) + 60 * 60_000) throw error
        const reason = `결과 게시 재시도 기한 만료: ${error instanceof Error ? error.message : String(error)}`
        table().prepare("UPDATE chat_agent_calls SET status = 'failed', publish_failed = 1, error = ?, reaction_state = 'done' WHERE id = ?")
          .run([reason, row.error].filter(Boolean).join('\n').slice(0, 1000), row.id)
        pendingTranslations.delete(row.id)
        warn(row.id, error)
      }
      const call = find(row.id)
      if (!call) return
      if (call.expires_at && call.expires_at <= now.toISOString()) await cleanup(call)
      const remaining = find(row.id)
      // Publication precedes the wake. wakeChatRoom rechecks busy state and react retries without re-posting.
      if (remaining) await react(remaining, now.getTime())
    } catch (error) { if (!controller.signal.aborted) warn(row.id, error) }
    finally { processing.delete(row.id) }
  })()
  processing.set(row.id, { promise, controller })
  return promise
}

export const ChatAgentRunner = {
  start() {
    if (timer) return
    stopReplyListener = onChatReplyFinished(({ threadId }) => {
      // Reply close can precede the engine's idle marker; yield until its completion stack has unwound.
      setImmediate(() => {
        if (!timer) return
        const calls = table().prepare("SELECT * FROM chat_agent_calls WHERE caller_thread_id = ? AND status IN ('completed','failed') AND result_message_id IS NULL")
          .all(threadId) as AgentCall[]
        for (const call of calls) void processCall(call).catch(error => warn(call.id, error))
      })
    })
    // A started reaction is at-most-once across restart. Unstarted/busy reactions can still be delivered.
    table().prepare("UPDATE chat_agent_calls SET reaction_state = 'done' WHERE reaction_state = 'running'").run()
    const interrupted = table().prepare("SELECT id FROM chat_agent_calls WHERE status = 'running'").all() as Array<{ id: number }>
    for (const { id } of interrupted) {
      try { finish(id, 'failed', '서버 재시작으로 중단') } catch (error) { warn(id, error) }
    }
    void ChatAgentRunner.poll().catch(error => warn(0, error))
    timer = setInterval(() => { void ChatAgentRunner.poll().catch(error => warn(0, error)) }, 60_000)
    timer.unref()
  },
  stop() {
    if (timer) clearInterval(timer)
    timer = null
    stopReplyListener?.()
    stopReplyListener = null
    for (const controller of running.values()) controller.abort()
    for (const controller of reacting.values()) controller.abort()
    for (const entry of processing.values()) entry.controller.abort()
  },
  async poll(now = new Date()) {
    const rows = table().prepare(`SELECT * FROM chat_agent_calls WHERE status != 'running'
      AND (result_message_id IS NULL OR (on_done = 'react' AND reaction_state = 'pending') OR expires_at <= ?) ORDER BY id`).all(now.toISOString()) as AgentCall[]
    await Promise.all(rows.map(row => processCall(row, now)))
  },
}

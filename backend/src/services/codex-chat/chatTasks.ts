import type Database from 'better-sqlite3'
import type { ChatAttentionItem } from '@conai/shared'
import { CHAT_TASK_DEFAULT_BUDGET, CHAT_TASK_LIMITS, type ChatExecutionContext, type ChatRoutineRouting, type ChatTask, type ChatTaskAssignee, type ChatTaskBudget, type ChatTaskRouting, type ChatTaskStatus, type ChatTaskStep, type ChatTaskSummary, type ChatTaskWait } from '@conai/shared'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import type { McpRequester } from '../../mcp/context'
import { AuthAccount } from '../../models/AuthAccount'
import { hasConfiguredAuth } from '../auth/sessionAccess'
import { publishRuntimeEvent, subscribeToRuntimeEvents } from '../runtime-events/runtimeEventBus'
import { onChatReplyFinished } from './chatReplyRegistry'
import { onProposalResolved } from './chatProposals'
import { captureChatPage, lastChatPageForThread } from './chatPageBridge'
import { onChatUserSend } from './chatSendEvents'
import { CodexChatStore } from './codexChatStore'
import type { CodexChatStreamEvent } from './codexChatService'
import { ChatProfileStore } from './chatProfiles'
import { ChatGroupStore } from './chatGroupStore'
import { withLlmUsageContext } from '../llmUsage'

/** Extra options of a send that the person did not type: a task continuation or an automation's wake is marked so it shows as one thin line. */
/** `choice`: the request body's answer to the chat's question card, unchecked (see readChoiceAnswer). */
export type ChatSendOptions = { task?: ChatTaskRouting; routine?: ChatRoutineRouting; choice?: unknown; toolDirective?: unknown; autoApprove?: unknown; onDelivered?: (messageId: number) => void }

type TaskRow = { id: number; thread_id: number; goal: string; steps: string; status: ChatTaskStatus; wait: ChatTaskWait | null; wait_ids: string | null; reason: string | null; budget: string; used: string; progress: string | null; stalled: number; active_since: string | null; waiting_since: string | null; created_at: string; updated_at: string }

const ensured = new WeakSet<Database.Database>()
const LIVE: ChatTaskStatus[] = ['awaiting_plan', 'running', 'waiting', 'paused']
// Use the same constant predicate in each read so SQLite can select the partial index.
const LIVE_SQL = `status IN ('${LIVE.join("', '")}')`
/** Created on first use like chat_proposals; the statements are idempotent. */
function table() {
  const db = getUserSettingsDb()
  if (!ensured.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id INTEGER NOT NULL,
        goal TEXT NOT NULL,
        steps TEXT NOT NULL,
        status TEXT NOT NULL,
        wait TEXT,
        wait_ids TEXT,
        reason TEXT,
        budget TEXT NOT NULL,
        used TEXT NOT NULL,
        progress TEXT,
        stalled INTEGER NOT NULL DEFAULT 0,
        active_since TEXT,
        waiting_since TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_chat_tasks_thread ON chat_tasks (thread_id, id);
      CREATE INDEX IF NOT EXISTS idx_chat_tasks_live ON chat_tasks (thread_id, id) WHERE ${LIVE_SQL};
      CREATE INDEX IF NOT EXISTS idx_chat_tasks_wait ON chat_tasks (wait) WHERE status = 'waiting';
      CREATE INDEX IF NOT EXISTS idx_chat_tasks_attention ON chat_tasks (id)
        WHERE status IN ('awaiting_plan', 'failed') OR (status = 'waiting' AND wait = 'approval');
    `)
    const columns = (db.prepare('PRAGMA table_info(chat_tasks)').all() as Array<{ name: string }>).map((column) => column.name)
    if (!columns.includes('active_since')) db.exec('ALTER TABLE chat_tasks ADD COLUMN active_since TEXT')
    if (!columns.includes('wait_ids')) db.exec('ALTER TABLE chat_tasks ADD COLUMN wait_ids TEXT')
    if (!columns.includes('waiting_since')) db.exec('ALTER TABLE chat_tasks ADD COLUMN waiting_since TEXT')
    ensured.add(db)
  }
  return db
}

const parse = <T>(value: string | null, fallback: T): T => { try { return value ? JSON.parse(value) as T : fallback } catch { return fallback } }
function toTask(row: TaskRow): ChatTask {
  return { id: row.id, threadId: row.thread_id, goal: row.goal, steps: parse<ChatTaskStep[]>(row.steps, []), status: row.status, wait: row.wait, waitIds: parse<Array<number | string>>(row.wait_ids, []), reason: row.reason, budget: parse(row.budget, CHAT_TASK_DEFAULT_BUDGET), used: parse(row.used, { continuations: 0, images: 0 }), createdAt: row.created_at, updatedAt: row.updated_at }
}
const clip = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

function announce(task: ChatTask | null) {
  if (!task) return
  const thread = CodexChatStore.findThreadById(task.threadId)
  publishRuntimeEvent({ name: 'chat.task.updated', topic: 'generation-queue', visibility: 'owner', accountId: thread?.account_id ?? null, payload: { threadId: task.threadId, taskId: task.id, status: task.status } })
}

export const ChatTaskStore = {
  create(threadId: number, goal: string, steps: Array<{ title: string; approval?: boolean; assignee?: ChatTaskAssignee }>, budget?: Partial<ChatTaskBudget>): ChatTask {
    const cleanGoal = clip(goal, CHAT_TASK_LIMITS.goal)
    const cleanSteps = steps.slice(0, CHAT_TASK_LIMITS.steps).map((step) => ({ title: clip(step.title, CHAT_TASK_LIMITS.stepTitle), status: 'todo' as const, ...(step.approval ? { approval: true } : {}), ...(step.assignee !== undefined ? { assignee: step.assignee } : {}) })).filter((step) => step.title)
    if (!cleanGoal || !cleanSteps.length) throw new Error('목표와 단계가 필요해.')
    const limit = (value: unknown, max: number, fallback: number) => Number.isSafeInteger(value) && (value as number) > 0 ? Math.min(value as number, max) : fallback
    if (budget?.tokens !== undefined && (!Number.isSafeInteger(budget.tokens) || budget.tokens <= 0 || budget.tokens > CHAT_TASK_LIMITS.tokens)) throw new Error('토큰 예산은 작업 최대 한도 이내의 양의 정수여야 해.')
    const cleanBudget = { continuations: limit(budget?.continuations, CHAT_TASK_LIMITS.continuations, CHAT_TASK_DEFAULT_BUDGET.continuations), images: limit(budget?.images, CHAT_TASK_LIMITS.images, CHAT_TASK_DEFAULT_BUDGET.images), ...(budget?.tokens === undefined ? {} : { tokens: budget.tokens }) }
    const id = Number(table().prepare('INSERT INTO chat_tasks (thread_id, goal, steps, status, budget, used) VALUES (?, ?, ?, ?, ?, ?)').run(threadId, cleanGoal, JSON.stringify(cleanSteps), 'awaiting_plan', JSON.stringify(cleanBudget), JSON.stringify({ continuations: 0, images: 0 })).lastInsertRowid)
    const task = ChatTaskStore.find(id)!
    announce(task)
    return task
  },
  find(id: number): ChatTask | null {
    const row = table().prepare('SELECT * FROM chat_tasks WHERE id = ?').get(id) as TaskRow | undefined
    return row ? toTask(row) : null
  },
  requireActive(id: number): ChatTask {
    const task = ChatTaskStore.find(id)
    if (!task || (task.status !== 'running' && task.status !== 'waiting')) throw new Error('실행 중인 작업만 변경할 수 있어. 플랜 승인이나 사용자 재개가 필요해.')
    return task
  },
  /** The chat's task that is not finished yet, if any. */
  live(threadId: number): ChatTask | null {
    const row = table().prepare(`SELECT * FROM chat_tasks WHERE thread_id = ? AND ${LIVE_SQL} ORDER BY id DESC LIMIT 1`).get(threadId) as TaskRow | undefined
    return row ? toTask(row) : null
  },
  /** The unfinished task of each listed chat, for the progress ring in chat lists (plans not approved yet are left out). */
  summaries(threadIds: number[]): Map<number, ChatTaskSummary> {
    const result = new Map<number, ChatTaskSummary>()
    if (!threadIds.length) return result
    const rows = table().prepare(`
      SELECT thread_id, status, wait, steps FROM chat_tasks
      WHERE ${LIVE_SQL} AND status <> 'awaiting_plan' AND thread_id IN (SELECT value FROM json_each(?))
      ORDER BY thread_id, id
    `).iterate(JSON.stringify(threadIds)) as Iterable<Pick<TaskRow, 'thread_id' | 'status' | 'wait' | 'steps'>>
    for (const row of rows) {
      const steps = parse<ChatTaskStep[]>(row.steps, [])
      const current = steps.find((step) => step.status === 'doing') ?? steps.find((step) => step.status === 'todo')
      result.set(row.thread_id, { status: row.status, wait: row.wait, done: steps.filter((step) => step.status === 'done' || step.status === 'skipped').length, total: steps.length, step: current?.title ?? null })
    }
    return result
  },
  /** A later task supersedes the failure even when it has already finished. */
  attention(accountId: number | null, before: number) {
    // Start with the sparse attention index, otherwise SQLite walks every task in the account's rooms.
    const rows = table().prepare(`
      SELECT a.id, a.thread_id AS threadId, a.goal AS title,
        CASE WHEN a.status = 'failed' THEN 'task_failure' ELSE 'approval' END AS kind,
        substr(COALESCE(NULLIF(a.reason, ''), t.title), 1, 180) AS detail
      FROM chat_tasks a INDEXED BY idx_chat_tasks_attention JOIN codex_chat_threads t ON t.id = a.thread_id
      WHERE t.account_id IS ? AND a.id < ?
        AND (a.status IN ('awaiting_plan', 'failed') OR (a.status = 'waiting' AND a.wait = 'approval'))
        AND NOT EXISTS (SELECT 1 FROM chat_tasks newer WHERE newer.thread_id = a.thread_id AND newer.id > a.id)
      ORDER BY a.id DESC LIMIT 21
    `).all(accountId, before) as ChatAttentionItem[]
    return { items: rows.slice(0, 20), nextBefore: rows.length > 20 ? rows[19].id : null }
  },
  /** The newest task of the chat, finished or not (for the progress card). */
  latest(threadId: number): ChatTask | null {
    const row = table().prepare('SELECT * FROM chat_tasks WHERE thread_id = ? ORDER BY id DESC LIMIT 1').get(threadId) as TaskRow | undefined
    return row ? toTask(row) : null
  },
  update(id: number, patch: Partial<Pick<ChatTask, 'steps' | 'status' | 'wait' | 'waitIds' | 'reason' | 'used' | 'budget'>>): ChatTask | null {
    const current = ChatTaskStore.find(id)
    if (!current) return null
    const next = { ...current, ...patch }
    // A request can finish while a runner is awaiting a reply. Never overwrite its newly recorded tokens.
    if (current.used.tokens !== undefined) next.used = { ...next.used, tokens: Math.max(current.used.tokens, next.used.tokens ?? 0) }
    // Time spent waiting (for a card, a job, the person or the page) is not active time: leaving a wait moves the
    // active-time start on by the time waited. The CASE reads the row as it was before this update.
    table().prepare(`UPDATE chat_tasks SET steps = ?, status = ?, wait = ?, wait_ids = ?, reason = ?, used = ?, budget = ?,
      active_since = CASE WHEN status = 'waiting' AND ? <> 'waiting' AND waiting_since IS NOT NULL
        THEN datetime(julianday(COALESCE(active_since, created_at)) + julianday('now') - julianday(waiting_since)) ELSE active_since END,
      waiting_since = CASE WHEN ? = 'waiting' THEN COALESCE(waiting_since, datetime('now')) END,
      updated_at = datetime('now') WHERE id = ?`)
      .run(JSON.stringify(next.steps), next.status, next.status === 'waiting' ? next.wait : null, next.status === 'waiting' ? JSON.stringify(next.waitIds ?? []) : null, next.reason, JSON.stringify(next.used), JSON.stringify(next.budget), next.status, next.status, id)
    const task = ChatTaskStore.find(id)
    announce(task)
    return task
  },
  /** Remembers the step state at a continuation; returns how many continuations in a row changed nothing. `peek` answers what marking would count without recording it. */
  markProgress(id: number, peek = false): number {
    const row = table().prepare('SELECT steps, progress, stalled FROM chat_tasks WHERE id = ?').get(id) as Pick<TaskRow, 'steps' | 'progress' | 'stalled'> | undefined
    if (!row) return 0
    const stalled = row.progress === row.steps ? row.stalled + 1 : 0
    if (!peek) table().prepare('UPDATE chat_tasks SET progress = ?, stalled = ? WHERE id = ?').run(row.steps, stalled, id)
    return stalled
  },
  /** The task (re)starts running now: the active-time limit counts from here. */
  markActive(id: number) {
    table().prepare("UPDATE chat_tasks SET active_since = datetime('now'), stalled = 0 WHERE id = ?").run(id)
  },
  /** How long the task has been running since it was approved or last resumed, its waits left out (see update). */
  activeMs(id: number) {
    const row = table().prepare('SELECT active_since, created_at FROM chat_tasks WHERE id = ?').get(id) as Pick<TaskRow, 'active_since' | 'created_at'> | undefined
    const since = row?.active_since ?? row?.created_at
    return since ? Date.now() - Date.parse(`${since.replace(' ', 'T')}Z`) : 0
  },
  deleteForThread(threadId: number) {
    return table().prepare('DELETE FROM chat_tasks WHERE thread_id = ?').run(threadId).changes
  },
}

/** `runtimeIds`: runtime jobs (a plugin task such as a Video Canvas chain, a media edit), which no chat link names, so they are
 *  always explicit; omitted `ids` still select this reply's own targets, which may then be none. */
function waitTargetIds(task: ChatTask, wait: 'approval' | 'job', replyId: string | undefined, ids?: number[], runtimeIds?: string[]) {
  const db = table()
  const selected = ids ?? (((wait === 'approval'
    ? db.prepare("SELECT id FROM chat_proposals WHERE thread_id = ? AND reply_id = ? AND kind <> 'task_plan'").all(task.threadId, replyId ?? '')
    : db.prepare('SELECT job_id AS id FROM chat_generation_links WHERE thread_id = ? AND reply_id = ?').all(task.threadId, replyId ?? '')) as Array<{ id: number }>).map((row) => row.id))
  const targets = [...new Set(selected)]
  const runtime = [...new Set(runtimeIds ?? [])]
  if (!targets.length && !runtime.length) throw new Error('기다릴 대상을 찾지 못했어. 도구 결과의 proposal_ids, job_ids 또는 runtime_job_ids를 지정해줘.')
  const json = JSON.stringify(targets)
  const allowed = !targets.length ? [] : wait === 'approval'
    ? db.prepare("SELECT id FROM chat_proposals WHERE thread_id = ? AND kind <> 'task_plan' AND id IN (SELECT value FROM json_each(?))").all(task.threadId, json)
    : db.prepare(`SELECT j.id FROM generation_queue_jobs j JOIN codex_chat_threads t ON t.id = ?
        WHERE j.id IN (SELECT value FROM json_each(?))
          AND (j.requested_by_account_id IS t.account_id OR EXISTS (
            SELECT 1 FROM chat_generation_links l WHERE l.job_id = j.id AND l.thread_id = t.id))`).all(task.threadId, json)
  const owned = !runtime.length ? [] : db.prepare(`SELECT j.job_id FROM runtime_jobs j JOIN codex_chat_threads t ON t.id = ?
      WHERE j.job_id IN (SELECT value FROM json_each(?)) AND j.requested_by_account_id IS t.account_id`).all(task.threadId, JSON.stringify(runtime))
  if (allowed.length !== targets.length || owned.length !== runtime.length) throw new Error('대기 대상이 없거나 이 채팅에서 확인할 수 없는 대상이야.')
  return [...targets, ...runtime]
}

function reconcileWait(taskId: number) {
  const task = ChatTaskStore.find(taskId)
  if (task?.status !== 'waiting' || (task.wait !== 'approval' && task.wait !== 'job')) return task
  const ids = task.waitIds ?? []
  // Cards and generation-queue jobs have numeric ids; runtime jobs have UUIDs and their own table.
  const numbers = JSON.stringify(ids.filter((id) => typeof id === 'number'))
  const runtime = JSON.stringify(ids.filter((id) => typeof id === 'string'))
  const rows = (task.wait === 'approval'
    ? table().prepare('SELECT id, (saved = 1 OR dismissed = 1) AS ready FROM chat_proposals WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?))').all(task.threadId, numbers)
    : [...table().prepare("SELECT id, status IN ('completed', 'failed', 'cancelled') AS ready FROM generation_queue_jobs WHERE id IN (SELECT value FROM json_each(?))").all(numbers),
      ...table().prepare("SELECT job_id AS id, status IN ('completed', 'failed', 'cancelled') AS ready FROM runtime_jobs WHERE job_id IN (SELECT value FROM json_each(?))").all(runtime)]) as Array<{ id: number | string; ready: number }>
  if (!ids.length || rows.length !== ids.length) return ChatTaskStore.update(task.id, { status: 'paused', reason: '대기 대상을 확인할 수 없어 멈췄어. 실제 결과를 확인한 뒤 재개해줘.' })
  if (rows.some((row) => !row.ready)) return task
  const resumed = ChatTaskStore.update(task.id, { status: 'running', reason: null })
  ChatTaskRunner.schedule(task.threadId, task.wait === 'approval'
    ? '기다리던 카드가 모두 처리됐어. get_proposal_status로 저장·무시 결과를 확인해.'
    : '기다리던 생성 작업이 모두 끝났어. 각 작업의 성공·실패·취소 결과를 확인해.')
  return resumed
}

/** Images the chat's generation tools queued in this chat since the task began. */
function imagesUsed(task: ChatTask) {
  const row = getUserSettingsDb().prepare("SELECT COUNT(*) AS count FROM chat_generation_links l JOIN generation_queue_jobs j ON j.id = l.job_id WHERE l.thread_id = ? AND j.created_date >= ?").get(task.threadId, task.createdAt) as { count: number } | undefined
  return row?.count ?? 0
}

function requesterOf(accountId: number | null): McpRequester | null {
  if (accountId === null) return hasConfiguredAuth() ? null : { accountId: null, accountType: 'admin' }
  const account = AuthAccount.findById(accountId)
  return account?.status === 'active' ? { accountId, accountType: account.account_type } : null
}

type Member = { id: number; name: string }

function stepsText(task: ChatTask, members: Member[] = []) {
  const mark = { todo: ' ', doing: '>', done: 'x', skipped: '-' }
  const who = (step: ChatTaskStep) => step.assignee === undefined ? '' : ` @${step.assignee === 'all' ? 'all' : members.find((member) => member.id === step.assignee)?.name ?? '?'}`
  return task.steps.map((step, index) => `${index + 1}. [${mark[step.status]}] ${step.title}${who(step)}${step.approval ? ' (needs approval)' : ''}${step.note ? ` — ${step.note}` : ''}`).join('\n')
}

/**
 * A group room's turn: the member woken for the current step. An `all` step wakes each member once in room order (the
 * last one closes the step); once everyone had theirs and it is still open, or when no step is left open, the
 * representative wraps up. A member who left or was switched off hands its step to the representative.
 */
type GroupTurn = { member: Member; mode: 'own' | 'all' | 'wrap'; last: boolean; heard?: number[] }
function groupTurn(task: ChatTask, current: number, members: Member[], representative: Member): GroupTurn {
  const step = current >= 0 ? task.steps[current] : null
  if (!step) return { member: representative, mode: 'wrap', last: true }
  if (step.assignee === 'all') {
    const heard = (step.heard ?? []).filter((id) => members.some((member) => member.id === id))
    const next = members.find((member) => !heard.includes(member.id))
    if (!next) return { member: representative, mode: 'wrap', last: true }
    return { member: next, mode: 'all', last: members.every((member) => member.id === next.id || heard.includes(member.id)), heard: [...heard, next.id] }
  }
  return { member: members.find((member) => member.id === step.assignee) ?? representative, mode: 'own', last: true }
}

function groupTurnText(turn: GroupTurn, step: number | null) {
  const name = turn.member.name
  if (turn.mode === 'own') return `This turn is ${name}'s: step ${step} is yours. Call another member with @name only when you need their input.`
  if (turn.mode === 'all') {
    return `Step ${step} is for every member, one turn each in room order; this turn is ${name}'s. Give your own part and leave the others' parts to them.${turn.last ? ` You are the last: once the parts are in, mark step ${step} done with task_update.` : ' Do not mark the step done.'}`
  }
  return step === null
    ? `This turn is ${name}'s: every step is closed; check the result and call task_finish.`
    : `This turn is ${name}'s: every member has had their turn on step ${step}. Wrap it up and mark it done with task_update.`
}

/** The request that moves a task on. The person sees only the thin line built from `routing`. */
function continuationText(task: ChatTask, event: string, room?: { members: Member[]; turn: GroupTurn; step: number | null }) {
  return [
    '[Task continuation — sent by the app, not typed by the person]',
    `Goal: ${task.goal}`,
    `Steps:\n${stepsText(task, room?.members)}`,
    `What just happened: ${event}`,
    `Budget used: continuations ${task.used.continuations}/${task.budget.continuations}, images ${task.used.images}/${task.budget.images}${task.budget.tokens === undefined ? '' : `, tokens ${task.used.tokens ?? 0}/${task.budget.tokens} (checked between turns)`}`,
    ...(room ? [groupTurnText(room.turn, room.step)] : []),
    room
      ? 'Do your part of the plan now. Mark progress with task_update. When the next step needs the person (a card to approve, a choice) or a running generation to finish, make that happen, call task_wait and end your reply. When every step is done call task_finish. Do not ask the person things the room can do or decide within the approved plan.'
      : 'Carry on with the next step yourself. Mark progress with task_update. When the next step needs the person (a card to approve, a choice) or a running generation to finish, make that happen, call task_wait and end your reply. When every step is done call task_finish. Do not ask the person things you can do or decide within the approved plan.',
  ].join('\n\n')
}

const STALL_LIMIT = 3
/** A task runs at most this long after its approval or last resume before it stops for the person (waits do not count). */
const ACTIVE_LIMIT_MS = 3 * 60 * 60_000
/** How often card and job waits are checked against stored outcomes, for an end no event announced (a deleted card). */
const WAIT_CHECK_MS = 60_000
const timers = new Map<number, NodeJS.Timeout>()
/**
 * The continuation each chat is sending now. `delivered` once its message is stored: from then on the reply running in
 * the chat is the task's, and `stop` interrupts it through the chat's own stop.
 */
type RunnerTurn = { taskId: number; delivered: boolean; stop: () => Promise<void> }
const running = new Map<number, RunnerTurn>()
/**
 * Tasks approved from a tab with auto-approve on: their continuations carry that tab's id like the person's own sends
 * (ChatExecutionContext.autoApprove). Kept in memory only: a tab id means nothing after a restart or a reload.
 */
const autoApprovedTasks = new Map<number, string>()
export function setTaskAutoApprove(taskId: number, tab: string | undefined) {
  if (tab) autoApprovedTasks.set(taskId, tab)
  else autoApprovedTasks.delete(taskId)
}
const subscriptions: Array<() => void> = []
let waitCheck: NodeJS.Timeout | null = null
// Requests may schedule before subscriptions start; only explicit shutdown blocks new continuations.
let stopped = false

/** Reconciles every card and job wait; returns how many still wait. */
function reconcileWaits() {
  const rows = table().prepare("SELECT id FROM chat_tasks WHERE status = 'waiting' AND wait IN ('approval', 'job')").all() as Array<{ id: number }>
  return rows.filter((row) => reconcileWait(row.id)?.status === 'waiting').length
}

/** Runs while a task waits on cards or jobs and stops once none does; the next such wait starts it again. */
function watchWaits() {
  if (waitCheck || stopped) return
  waitCheck = setInterval(() => {
    try {
      if (reconcileWaits() > 0) return
    } catch (error) {
      console.warn('[chat-task] wait check failed:', error instanceof Error ? error.message : error)
      return
    }
    clearInterval(waitCheck!)
    waitCheck = null
  }, WAIT_CHECK_MS)
  waitCheck.unref?.()
}

/** Interrupt the reply a continuation started. Deferred: delivery calls it from inside the engine's event emit. */
function stopTurn(threadId: number, sending: RunnerTurn) {
  setImmediate(() => {
    // The task's reply may have ended meanwhile; the chat's stop would then hit the person's next reply.
    if (running.get(threadId) !== sending) return
    sending.stop().catch((error: unknown) => console.warn('[chat-task] could not stop the task reply:', error instanceof Error ? error.message : error))
  })
}

/** Stop the task's own reply when one is running; a reply the person started is never the runner's. */
function stopTaskReply(threadId: number, taskId: number) {
  const sending = running.get(threadId)
  if (sending?.taskId === taskId && sending.delivered) stopTurn(threadId, sending)
}

export const ChatTaskRunner = {
  started: false,
  recover() {
    // Never replay an interrupted turn; waits can recover from durable outcomes without replaying their effects.
    table().prepare("UPDATE chat_tasks SET status = 'paused', reason = '서버가 다시 시작돼서 멈췄어.', wait = NULL, wait_ids = NULL WHERE status = 'running'").run()
    if (reconcileWaits() > 0) watchWaits()
  },

  start() {
    if (ChatTaskRunner.started) return
    ChatTaskRunner.started = true
    stopped = false
    ChatTaskRunner.recover()
    // In a room every member's reply ends this way; the continuation waits until the whole room is quiet.
    subscriptions.push(onChatReplyFinished((context: ChatExecutionContext) => {
      const task = ChatTaskStore.live(context.threadId)
      if (task?.status === 'running') ChatTaskRunner.schedule(task.threadId, '이전 답변이 끝났어.')
    }))
    subscriptions.push(onProposalResolved((threadId, proposal) => {
      const task = ChatTaskStore.live(threadId)
      if (!task) return
      if (proposal.kind === 'task_plan') {
        if (proposal.taskId === task.id && proposal.dismissed && task.status === 'awaiting_plan') ChatTaskStore.update(task.id, { status: 'cancelled', reason: '플랜을 무시했어.' })
        return
      }
      if (task.status === 'waiting' && task.wait === 'approval' && task.waitIds?.includes(proposal.id)) reconcileWait(task.id)
    }))
    // The person's own message answers a task waiting for them, and a message sent with the page connected brings a
    // task waiting for the page back; the end of that reply then moves the task on.
    subscriptions.push(onChatUserSend((threadId, withPage) => {
      const task = ChatTaskStore.live(threadId)
      if (task?.status !== 'waiting' || !(task.wait === 'user' || (task.wait === 'page' && withPage))) return
      ChatTaskStore.update(task.id, { status: 'running', reason: null })
    }))
    // A generation-queue job ends with queue.job.status (a numeric id), a runtime job with the runner's job.status (a UUID).
    subscriptions.push(subscribeToRuntimeEvents((record) => {
      if (record.name !== 'queue.job.status' && record.name !== 'job.status') return
      const payload = record.payload as { job_id?: number | string; status?: string }
      if (!['completed', 'failed', 'cancelled'].includes(payload?.status ?? '') || typeof payload?.job_id !== (record.name === 'job.status' ? 'string' : 'number')) return
      const rows = table().prepare(`SELECT id FROM chat_tasks WHERE status = 'waiting' AND wait = 'job'
        AND EXISTS (SELECT 1 FROM json_each(chat_tasks.wait_ids) WHERE value = ?)`).all(payload.job_id) as Array<{ id: number }>
      for (const row of rows) reconcileWait(row.id)
    }))
  },

  stop() {
    stopped = true
    ChatTaskRunner.started = false
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    for (const unsubscribe of subscriptions.splice(0)) unsubscribe()
    if (waitCheck) clearInterval(waitCheck)
    waitCheck = null
  },

  wait(taskId: number, wait: ChatTaskWait, reason: string, replyId?: string, ids?: number[], runtimeIds?: string[]) {
    const task = ChatTaskStore.requireActive(taskId)
    const waitIds = wait === 'approval' || wait === 'job' ? waitTargetIds(task, wait, replyId, ids, runtimeIds) : []
    ChatTaskStore.update(task.id, { status: 'waiting', wait, waitIds, reason })
    // Completion may already have arrived before the model registered its wait.
    const waiting = reconcileWait(task.id)!
    if (waiting.status === 'waiting' && waitIds.length) watchWaits()
    return waiting
  },

  /** Plan approved: the task starts. */
  approve(taskId: number) {
    const task = ChatTaskStore.find(taskId)
    if (!task || task.status !== 'awaiting_plan') throw new Error('승인할 작업이 아니야.')
    ChatTaskStore.update(taskId, { status: 'running', reason: null })
    ChatTaskStore.markActive(taskId)
    ChatTaskRunner.schedule(task.threadId, '사용자가 플랜을 승인했어. 첫 단계부터 시작해.', 300)
  },

  pause(threadId: number, reason = '사용자가 멈췄어.') {
    const task = ChatTaskStore.live(threadId)
    if (!task || task.status === 'awaiting_plan') throw new Error('멈출 작업이 없어.')
    clearTimeout(timers.get(threadId))
    timers.delete(threadId)
    const paused = ChatTaskStore.update(task.id, { status: 'paused', reason })
    stopTaskReply(threadId, task.id)
    return paused
  },

  resume(threadId: number, extension?: unknown) {
    const task = ChatTaskStore.live(threadId)
    if (!task || (task.status !== 'paused' && task.status !== 'waiting')) throw new Error('이어갈 작업이 없어.')
    const used = { ...task.used, images: imagesUsed(task) }
    let budget = task.budget
    if (extension !== undefined) {
      const approved = extension as { taskId?: unknown; budget?: Partial<ChatTaskBudget> } | null
      if (!approved || approved.taskId !== task.id) throw new Error('작업이 바뀌었어. 현재 작업의 예산을 다시 확인해줘.')
      const proposed = approved.budget
      for (const key of ['continuations', 'images'] as const) {
        const value = proposed?.[key]
        if (!Number.isSafeInteger(value) || value! < task.budget[key] || value! > CHAT_TASK_LIMITS[key]) throw new Error('예산은 기존 한도 이상, 작업 최대 한도 이내의 정수여야 해.')
      }
      budget = { continuations: proposed!.continuations!, images: proposed!.images! }
      const tokens = proposed?.tokens ?? task.budget.tokens
      if (tokens !== undefined) {
        if (!Number.isSafeInteger(tokens) || tokens <= 0 || tokens < (task.budget.tokens ?? 0) || tokens > CHAT_TASK_LIMITS.tokens) throw new Error('토큰 예산은 기존 한도 이상, 작업 최대 한도 이내의 양의 정수여야 해.')
        budget.tokens = tokens
      }
    }
    if (used.continuations >= budget.continuations || used.images >= budget.images || (budget.tokens !== undefined && (used.tokens ?? 0) >= budget.tokens)) {
      const reason = '작업 예산을 다 썼어. 예산을 늘려 승인한 뒤 이어가거나 작업을 중단해줘.'
      ChatTaskStore.update(task.id, { status: 'paused', used, reason })
      throw new Error(reason)
    }
    const resumed = ChatTaskStore.update(task.id, { status: 'running', reason: null, used, budget })
    ChatTaskStore.markActive(task.id)
    ChatTaskRunner.schedule(threadId, '사용자가 작업을 이어가라고 했어.', 300)
    return resumed
  },

  cancel(threadId: number) {
    const task = ChatTaskStore.live(threadId)
    if (!task) throw new Error('중단할 작업이 없어.')
    clearTimeout(timers.get(threadId))
    timers.delete(threadId)
    const cancelled = ChatTaskStore.update(task.id, { status: 'cancelled', reason: '사용자가 중단했어.' })
    stopTaskReply(threadId, task.id)
    return cancelled
  },

  /** The conversation was cleared: its tasks go with it, so no continuation is sent into the cleared chat. */
  clearThread(threadId: number) {
    clearTimeout(timers.get(threadId))
    timers.delete(threadId)
    const latest = ChatTaskStore.latest(threadId)
    if (!latest) return
    ChatTaskStore.deleteForThread(threadId)
    // The progress card and the chat list's ring drop the task.
    announce(LIVE.includes(latest.status) ? { ...latest, status: 'cancelled' } : latest)
  },

  /**
   * The next continuation, a moment after `event`: both engines release a chat's turn before they announce its end,
   * so it need not wait long for the reply that ended; one that still finds a reply running tries again later.
   */
  schedule(threadId: number, event: string, delayMs = 200) {
    if (stopped) return
    clearTimeout(timers.get(threadId))
    const timer = setTimeout(() => { timers.delete(threadId); void ChatTaskRunner.continue(threadId, event) }, delayMs)
    timer.unref?.()
    timers.set(threadId, timer)
  },

  async continue(threadId: number, event: string) {
    if (stopped || running.has(threadId)) return
    let task = ChatTaskStore.live(threadId)
    if (!task || task.status !== 'running') return
    // A reply still running (the person's own, or one that just ended and has not let go yet) goes first: try again
    // in a moment, before anything counts against the budget or the stall limit. Its end schedules a turn too.
    const { CodexChatService } = await import('./codexChatService')
    const { GroupChatService } = await import('./groupChatService')
    const taskId = task.id
    const due = () => {
      const found = ChatTaskStore.find(taskId)
      if (stopped || !found || found.status !== 'running' || running.has(threadId)) return null
      if (CodexChatService.isRunning(threadId) || GroupChatService.isRunning(threadId)) {
        if (!timers.has(threadId)) ChatTaskRunner.schedule(threadId, event, 1500)
        return null
      }
      return found
    }
    task = due()
    if (!task) return
    const thread = CodexChatStore.findThreadById(threadId)
    const group = thread?.kind === 'group'
    const members: Member[] = group ? ChatGroupStore.members(threadId).flatMap((member) => { const found = ChatProfileStore.find(member.profile_id); return found?.isEnabled ? [found] : [] }) : []
    const profile = group ? null : thread?.profile_id ? ChatProfileStore.find(thread.profile_id) : null
    const requester = thread ? requesterOf(thread.account_id) : null
    if (!thread || !requester || (group ? members.length === 0 : thread.kind !== 'direct' || !profile?.isEnabled)) {
      ChatTaskStore.update(task.id, { status: 'failed', reason: '채팅이나 프로필, 계정을 쓸 수 없어서 멈췄어.' })
      return
    }
    let used = { ...task.used, images: imagesUsed(task) }
    const spent = (of: ChatTask) => used.continuations >= of.budget.continuations ? '이어가기 예산을 다 썼어. 예산을 늘려 승인한 뒤 이어가거나 작업을 중단해줘.'
      : used.images >= of.budget.images ? '이미지 예산을 다 썼어. 예산을 늘려 승인한 뒤 이어가거나 작업을 중단해줘.'
      : of.budget.tokens !== undefined && (used.tokens ?? 0) >= of.budget.tokens ? '토큰 예산을 다 썼어. 예산을 늘려 승인한 뒤 이어가거나 작업을 중단해줘.'
      : ChatTaskStore.activeMs(of.id) > ACTIVE_LIMIT_MS ? '작업 시간이 길어져서 멈췄어. 이어가려면 재개해줘.'
      : null
    const over = spent(task)
    if (over) { ChatTaskStore.update(task.id, { status: 'paused', used, reason: over }); return }
    // The stall count is only recorded once the turn is certain to go, so a turn put off below does not count.
    if (ChatTaskStore.markProgress(task.id, true) >= STALL_LIMIT) { ChatTaskStore.update(task.id, { status: 'paused', used, reason: '몇 번 이어가도 진전이 없어서 멈췄어.' }); return }
    // The turn's first direct action is checked against the screen the turn is sent with, so it goes with the connected
    // tab's live screen when the tab answers, else the last one the tab reported. The person may pause or start a reply meanwhile.
    const known = profile?.pageAssist ? lastChatPageForThread(requester, threadId) : undefined
    const page = known ? (await captureChatPage(requester, known, threadId)).page : undefined
    if (known) {
      task = due()
      if (!task) return
      used = { ...task.used, images: imagesUsed(task) }
      // Usage recorded while the tab answered counts against this turn too.
      const overNow = spent(task)
      if (overNow) { ChatTaskStore.update(task.id, { status: 'paused', used, reason: overNow }); return }
    }
    ChatTaskStore.markProgress(task.id)
    const current = task.steps.findIndex((step) => step.status === 'doing' || step.status === 'todo')
    const turn = group ? groupTurn(task, current, members, members.find((member) => member.id === thread.profile_id) ?? members[0]) : null
    // The text shows the steps as they stand; the member woken for an `all` step is remembered with the turn.
    const text = continuationText(task, event, turn ? { members, turn, step: current >= 0 ? current + 1 : null } : undefined)
    task = ChatTaskStore.update(task.id, {
      used: { ...used, continuations: used.continuations + 1 },
      ...(turn?.heard ? { steps: task.steps.map((step, index) => index === current ? { ...step, heard: turn.heard } : step) } : {}),
    })!
    const routing: ChatTaskRouting = { id: task.id, step: current >= 0 ? current + 1 : null, total: task.steps.length, title: current >= 0 ? task.steps[current].title : null, event: clip(event, 160), ...(turn ? { assignee: turn.member.id } : {}) }
    const sending: RunnerTurn = { taskId, delivered: false, stop: () => turn ? GroupChatService.stop(threadId) : CodexChatService.interrupt(requester, threadId) }
    // Only the events of the reply this send starts reach its listener, so its stored message makes that reply the
    // task's. A pause, cancel or clear that came while the turn was prepared stops the reply as soon as it starts.
    const listener = (event: CodexChatStreamEvent) => {
      if (event.type !== 'user' || sending.delivered) return
      sending.delivered = true
      if (ChatTaskStore.find(taskId)?.status !== 'running') stopTurn(threadId, sending)
    }
    running.set(threadId, sending)
    try {
      await withLlmUsageContext({ taskId: task.id, threadId }, () => turn
        ? GroupChatService.sendMessage(requester, threadId, text, listener, undefined, undefined, undefined, undefined, undefined, { task: routing, recipients: [turn.member.id] })
        : CodexChatService.sendMessage(requester, threadId, text, listener, undefined, undefined, undefined, undefined, undefined, page, { task: routing, autoApprove: autoApprovedTasks.get(task.id) }))
    } catch (error) {
      // A reply already running finishes first and its end schedules the next continuation; in case it ended just
      // before, this one is given back and tried again a little later.
      const message = error instanceof Error ? error.message : String(error)
      if (/진행 중/.test(message)) {
        const back = turn?.heard ? task.steps.map((step, index) => index === current ? { ...step, heard: turn.heard!.slice(0, -1) } : step) : task.steps
        ChatTaskStore.update(task.id, { used: { ...task.used, continuations: Math.max(0, task.used.continuations - 1) }, steps: back })
        if (ChatTaskStore.find(task.id)?.status === 'running' && !timers.has(threadId)) ChatTaskRunner.schedule(threadId, event, 1500)
      } else {
        const status = ChatTaskStore.find(task.id)?.status
        if (status === 'running' || status === 'waiting') ChatTaskStore.update(task.id, { status: 'paused', reason: `이어가지 못했어: ${clip(message, 200)}` })
      }
    } finally {
      running.delete(threadId)
    }
  },
}

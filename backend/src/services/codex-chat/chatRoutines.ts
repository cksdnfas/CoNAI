import type { ChatAttentionItem, ChatRoutineCursor, ChatRoutineSummary } from '@conai/shared'
import { CHAT_ROUTINE_LIMITS, type ChatRoutine, type ChatRoutineInput, type ChatRoutineLastResult, type ChatRoutineScheduleType, type ChatRoutineStatus, type ChatRoutineTarget } from '@conai/shared'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { publishRuntimeEvent } from '../runtime-events/runtimeEventBus'
import { resolveAutomationRunAs } from '../automationRunAs'
import { AutomationSwitch } from '../automationSwitch'
import { nativeEditRevision } from '../nativeEditRevision'
import { DEFAULT_SCHEDULE_TIMEZONE, followingRunAt, initialRunAt, parseDailyTime, resolveScheduleTimezone } from '../scheduleTiming'
import { ChatProfileStore } from './chatProfiles'
import { ChatWakeBusyError, ensureAutomationRoom, forgetAutomationRoom, wakeChatRoom, wakeFailure } from './chatRoomWake'
import { CodexChatError } from './codexChatService'
import { CodexChatStore } from './codexChatStore'

/**
 * Chat routines: the simple automation (the workflow schedule is the advanced one). A routine wakes one chat on a
 * schedule — its own room for one character, or a room the person picked — as the account that saved it.
 */

type RoutineRow = {
  id: number; name: string; account_id: number | null; target: ChatRoutineTarget; profile_id: number | null; thread_id: number | null
  message: string; schedule_type: ChatRoutineScheduleType; run_at: string | null; interval_minutes: number | null; daily_time: string | null
  timezone: string; chain_limit: number | null; max_run_count: number | null; run_count: number; status: ChatRoutineStatus
  stop_reason: string | null; next_run_at: string | null; last_run_at: string | null; last_result: ChatRoutineLastResult | null
  last_error: string | null; fail_streak: number; created_at: string; updated_at: string
}

function toRoutine(row: RoutineRow): ChatRoutine {
  return {
    id: row.id, name: row.name, accountId: row.account_id, target: row.target, profileId: row.profile_id, threadId: row.thread_id,
    message: row.message, scheduleType: row.schedule_type, runAt: row.run_at, intervalMinutes: row.interval_minutes, dailyTime: row.daily_time,
    timezone: row.timezone, chainLimit: row.chain_limit, maxRunCount: row.max_run_count, runCount: row.run_count, status: row.status,
    stopReason: row.stop_reason, nextRunAt: row.next_run_at, lastRunAt: row.last_run_at, lastResult: row.last_result, lastError: row.last_error,
    createdAt: row.created_at, updatedAt: row.updated_at,
  }
}

/** Bind reviewed edits to the full settings, independent of run bookkeeping. */
export function chatRoutineRevision(routine: ChatRoutine) {
  const { name, accountId, target, profileId, threadId, message, scheduleType, runAt, intervalMinutes, dailyTime, timezone, chainLimit, maxRunCount, status } = routine
  return nativeEditRevision({ name, accountId, target, profileId, threadId: target === 'room' ? threadId : null, message, scheduleType, runAt, intervalMinutes, dailyTime, timezone, chainLimit, maxRunCount, status })
}

const roomKey = (id: number) => `routine:${id}`
function announceRoutine(routineId: number, threadsChanged: boolean) {
  // A null account on an account-scoped event reaches administrators only.
  publishRuntimeEvent({ name: 'chat.routine.changed', topic: 'chat', visibility: 'account', accountId: null, payload: { routineId, threadsChanged } })
}
const clip = (value: unknown, max: number) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

type RoutinePatch = Partial<Pick<RoutineRow, 'name' | 'account_id' | 'target' | 'profile_id' | 'thread_id' | 'message' | 'schedule_type' | 'run_at' | 'interval_minutes' | 'daily_time' | 'timezone' | 'chain_limit' | 'max_run_count' | 'run_count' | 'status' | 'stop_reason' | 'next_run_at' | 'last_run_at' | 'last_result' | 'last_error' | 'fail_streak'>>

function patchRoutine(id: number, patch: RoutinePatch) {
  const keys = (Object.keys(patch) as Array<keyof RoutinePatch>).filter((key) => patch[key] !== undefined)
  if (!keys.length) return
  getUserSettingsDb().prepare(`UPDATE chat_routines SET ${keys.map((key) => `${key} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...keys.map((key) => patch[key] ?? null), id)
  announceRoutine(id, patch.thread_id !== undefined || patch.status === 'completed' || patch.status === 'active')
}

const routinePageSize = 50
const routineTargets = `
  p.name AS profileName, t.title AS roomTitle, t.kind AS roomKind, t.profile_id AS roomProfileId
  FROM chat_routines r
  LEFT JOIN llm_chat_profiles p ON p.id = r.profile_id
  LEFT JOIN codex_chat_threads t ON t.id = r.thread_id`

export const ChatRoutineStore = {
  /** One account's routines; `'all'` lists everyone's (administrators). */
  list(accountId: number | null | 'all', threadId?: number, range?: { after?: number; id?: number }) {
    type Target = { profileName: string | null; roomTitle: string | null; roomKind: 'direct' | 'group' | null; roomProfileId: number | null }
    const rows = getUserSettingsDb().prepare(`
      SELECT r.*, ${routineTargets}
      WHERE ${accountId === 'all' ? '1' : 'r.account_id IS ?'} ${threadId === undefined ? '' : 'AND r.thread_id = ?'}
      ${range ? (range.id === undefined ? 'AND r.id > ?' : 'AND r.id = ?') : ''}
      ORDER BY r.id ${range ? 'LIMIT ?' : ''}
    `).iterate(...(accountId === 'all' ? [] : [accountId]), ...(threadId === undefined ? [] : [threadId]),
      ...(range ? [range.id ?? range.after ?? 0, routinePageSize] : [])) as Iterable<RoutineRow & Target>
    return Array.from(rows, row => ({ ...toRoutine(row), profileName: row.profileName, roomTitle: row.roomTitle, roomKind: row.roomKind, roomProfileId: row.roomProfileId }))
  },
  page(cursor: ChatRoutineCursor, preview: boolean) {
    const db = getUserSettingsDb()
    const reverse = 'before' in cursor
    const items = db.prepare(`
      SELECT r.id, r.name, r.account_id AS accountId, r.target, r.profile_id AS profileId, r.thread_id AS threadId,
        ${preview ? 'substr(r.message, 1, 121) AS messagePreview, semantic_text_hash(r.message) AS messageHash,' : ''}
        r.schedule_type AS scheduleType, r.run_at AS runAt,
        r.interval_minutes AS intervalMinutes, r.daily_time AS dailyTime, r.timezone, r.chain_limit AS chainLimit,
        r.max_run_count AS maxRunCount, r.run_count AS runCount, r.status, r.stop_reason AS stopReason,
        r.next_run_at AS nextRunAt, r.last_result AS lastResult, r.last_error AS lastError, r.updated_at AS updatedAt,
        ${routineTargets}
      WHERE r.id ${reverse ? '<' : '>'} ? ORDER BY r.id ${reverse ? 'DESC' : 'ASC'} LIMIT ?
    `).all(reverse ? cursor.before : cursor.after, routinePageSize) as Omit<ChatRoutineSummary, 'running' | 'accountName'>[]
    if (reverse) items.reverse()
    // Separate scalar queries let SQLite use the count and both ends of the primary key.
    const { total, first, last, active } = db.prepare(`
      SELECT (SELECT count(*) FROM chat_routines) AS total, (SELECT min(id) FROM chat_routines) AS first,
        (SELECT max(id) FROM chat_routines) AS last, EXISTS(SELECT 1 FROM chat_routines WHERE status = 'active') AS active
    `).get() as { total: number; first: number | null; last: number | null; active: number }
    const start = items[0]?.id
    const end = items[items.length - 1]?.id
    return { items, total, hasActive: !!active, previousBefore: first !== null && start > first ? start : null, nextAfter: last !== null && end < last ? end : null }
  },
  find(id: number) {
    const row = getUserSettingsDb().prepare('SELECT * FROM chat_routines WHERE id = ?').get(id) as RoutineRow | undefined
    return row ? toRoutine(row) : null
  },
  due(nowIso: string) {
    return getUserSettingsDb().prepare(`
      SELECT id FROM chat_routines WHERE status = 'active' AND next_run_at <= ? ORDER BY next_run_at, id
    `).pluck().all(nowIso) as number[]
  },
  /** Only the marker for rooms on the administrator's current chat page. */
  markedThreads(threadIds: number[]) {
    if (!threadIds.length) return new Set<number>()
    const ids = getUserSettingsDb().prepare(`SELECT DISTINCT thread_id FROM chat_routines WHERE status <> 'completed'
      AND thread_id IN (SELECT value FROM json_each(?))`).pluck().all(JSON.stringify(threadIds)) as number[]
    return new Set(ids)
  },
  failures(before: number) {
    const rows = getUserSettingsDb().prepare(`
      SELECT id, name AS title, 'routine_failure' AS kind, substr(COALESCE(last_error, stop_reason), 1, 180) AS detail
      FROM chat_routines WHERE id < ? AND (status = 'error_stopped' OR last_result = 'failed')
      ORDER BY id DESC LIMIT 21
    `).all(before) as ChatAttentionItem[]
    return { items: rows.slice(0, 20), nextBefore: rows.length > 20 ? rows[19].id : null }
  },
  /** A group's representative profile does not own its routines. Only link rooms the requester can open. */
  forProfile(profileId: number, accountId: number | null, before: number) {
    const pageSize = 50
    const rows = getUserSettingsDb().prepare(`
      SELECT r.id, r.name, r.status, r.schedule_type AS scheduleType, r.run_at AS runAt,
        r.daily_time AS dailyTime, r.timezone, r.interval_minutes AS intervalMinutes,
        r.run_count AS runCount, r.max_run_count AS maxRunCount, r.next_run_at AS nextRunAt,
        r.last_result AS lastResult, r.last_error AS lastError, r.stop_reason AS stopReason,
        CASE WHEN t.account_id IS ? THEN t.id END AS threadId
      FROM chat_routines r LEFT JOIN codex_chat_threads t ON t.id = r.thread_id
      WHERE r.id < ? AND ((r.target = 'dedicated' AND r.profile_id = ?)
        OR (r.target = 'room' AND t.kind = 'direct' AND t.profile_id = ?))
      ORDER BY r.id DESC LIMIT ?
    `).all(accountId, before, profileId, profileId, pageSize + 1) as Array<Pick<ChatRoutine,
      'id' | 'name' | 'status' | 'scheduleType' | 'runAt' | 'dailyTime' | 'timezone' | 'intervalMinutes' |
      'runCount' | 'maxRunCount' | 'nextRunAt' | 'lastResult' | 'lastError' | 'stopReason' | 'threadId'>>
    return { items: rows.slice(0, pageSize), nextBefore: rows.length > pageSize ? rows[pageSize - 1].id : null }
  },
  create(values: RoutinePatch & Pick<RoutineRow, 'name' | 'target' | 'message' | 'schedule_type' | 'timezone' | 'status'>) {
    const keys = Object.keys(values) as Array<keyof RoutinePatch>
    const info = getUserSettingsDb().prepare(`INSERT INTO chat_routines (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((key) => values[key] ?? null))
    const id = Number(info.lastInsertRowid)
    announceRoutine(id, values.thread_id != null)
    return ChatRoutineStore.find(id) as ChatRoutine
  },
  update(id: number, patch: RoutinePatch) {
    patchRoutine(id, patch)
    return ChatRoutineStore.find(id)
  },
  delete(id: number) {
    const routine = ChatRoutineStore.find(id)
    if (!routine) return false
    getUserSettingsDb().prepare('DELETE FROM chat_routines WHERE id = ?').run(id)
    if (routine.target === 'dedicated') forgetAutomationRoom(routine.accountId, roomKey(id))
    announceRoutine(id, routine.threadId !== null)
    return true
  },
}

function optionalId(value: unknown) {
  if (value === null || value === undefined || value === '') return null
  const id = Number(value)
  if (!Number.isInteger(id) || id <= 0) throw new CodexChatError('잘못된 ID야.')
  return id
}

/**
 * The stored form of a routine the person saved: checked against what `accountId` may reach (the picked room has to
 * be theirs, the character has to exist). Saving a routine makes it run as the account that saved it.
 */
export function normalizeChatRoutineInput(input: Partial<ChatRoutineInput>, accountId: number | null) {
  const name = clip(input.name, CHAT_ROUTINE_LIMITS.name)
  if (!name) throw new CodexChatError('루틴 이름을 넣어줘.')
  const message = String(input.message ?? '').trim()
  if (!message) throw new CodexChatError('보낼 지시를 넣어줘.')
  if (message.length > CHAT_ROUTINE_LIMITS.message) throw new CodexChatError(`지시는 ${CHAT_ROUTINE_LIMITS.message}자까지 넣을 수 있어.`)

  const target: ChatRoutineTarget = input.target === 'room' ? 'room' : 'dedicated'
  let profileId: number | null = null
  let threadId: number | null = null
  if (target === 'room') {
    threadId = optionalId(input.threadId)
    if (threadId === null || !CodexChatStore.findThread(threadId, accountId)) throw new CodexChatError('내 채팅방을 골라줘.')
  } else {
    profileId = optionalId(input.profileId)
    if (profileId === null || !ChatProfileStore.find(profileId)) throw new CodexChatError('캐릭터를 골라줘.')
  }

  const scheduleType: ChatRoutineScheduleType = input.scheduleType === 'once' || input.scheduleType === 'daily' ? input.scheduleType : 'interval'
  const timezone = resolveScheduleTimezone(input.timezone ?? DEFAULT_SCHEDULE_TIMEZONE)
  let runAt: string | null = null
  let intervalMinutes: number | null = null
  let dailyTime: string | null = null
  if (scheduleType === 'once') {
    const at = new Date(String(input.runAt ?? ''))
    if (Number.isNaN(at.getTime())) throw new CodexChatError('실행할 시각을 넣어줘.')
    runAt = at.toISOString()
  } else if (scheduleType === 'interval') {
    intervalMinutes = Number(input.intervalMinutes)
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < CHAT_ROUTINE_LIMITS.minIntervalMinutes) throw new CodexChatError(`간격은 ${CHAT_ROUTINE_LIMITS.minIntervalMinutes}분 이상인 정수로 넣어줘.`)
  } else {
    dailyTime = String(input.dailyTime ?? '')
    if (!parseDailyTime(dailyTime)) throw new CodexChatError('매일 실행할 시각을 HH:mm으로 넣어줘.')
  }

  const chain = input.chainLimit === null || input.chainLimit === undefined || (input.chainLimit as unknown) === '' ? null : Number(input.chainLimit)
  if (chain !== null && (!Number.isInteger(chain) || chain < 0 || chain > CHAT_ROUTINE_LIMITS.chain)) throw new CodexChatError(`이어 부르기는 0부터 ${CHAT_ROUTINE_LIMITS.chain}까지야.`)
  const max = input.maxRunCount === null || input.maxRunCount === undefined || (input.maxRunCount as unknown) === '' ? null : Number(input.maxRunCount)
  if (max !== null && (!Number.isInteger(max) || max < 1)) throw new CodexChatError('최대 실행 횟수는 1 이상의 정수로 넣어줘.')

  return {
    name, message, target, profile_id: profileId, thread_id: threadId, account_id: accountId,
    schedule_type: scheduleType, run_at: runAt, interval_minutes: intervalMinutes, daily_time: dailyTime, timezone,
    chain_limit: chain, max_run_count: max,
  }
}

const POLL_MS = 15_000
/** Failures in a row before a routine stops itself (a skip because the room was busy is not a failure). */
const FAIL_LIMIT = 3

/** Why a run failed that the server's shutdown or restart cut off. */
const RESTART_INTERRUPTED = '실행 중에 서버가 다시 시작돼서 끊겼어.'

let pollTimer: NodeJS.Timeout | null = null
let polling = false
let stopped = false
const running = new Map<number, { controller: AbortController; finished: Promise<ChatRoutine | null> }>()

function atRunLimit(runCount: number, maxRunCount: number | null) {
  return maxRunCount !== null && runCount >= maxRunCount
}

function requireRemainingRuns(runCount: number, maxRunCount: number | null) {
  if (atRunLimit(runCount, maxRunCount)) throw new CodexChatError('최대 실행 횟수를 이미 채웠어. 횟수를 늘려서 저장해줘.')
}

function runLimitStop(error: string | null): RoutinePatch {
  if (error !== null) return { status: 'error_stopped', stop_reason: `최대 실행 횟수를 채웠어. 마지막 실행 실패: ${error}`, next_run_at: null }
  return { status: 'completed', stop_reason: '최대 실행 횟수를 채웠어.', next_run_at: null }
}

function recordFailure(routine: ChatRoutine, message: string, startedAt: string | undefined, manual: boolean) {
  const failStreak = ((getUserSettingsDb().prepare('SELECT fail_streak FROM chat_routines WHERE id = ?').get(routine.id) as { fail_streak: number } | undefined)?.fail_streak ?? 0) + 1
  const runCount = routine.runCount + 1
  const onceFailed = routine.scheduleType === 'once' && !manual
  let stop: RoutinePatch = {}
  if (onceFailed || failStreak >= FAIL_LIMIT) {
    const reason = onceFailed ? `한 번 실행할 루틴이 실패해서 멈췄어. 실제 결과를 확인한 뒤 다시 실행해줘: ${message}` : `${FAIL_LIMIT}번 연속 실패해서 멈췄어: ${message}`
    stop = { status: 'error_stopped', stop_reason: reason, next_run_at: null }
  } else if (routine.scheduleType !== 'once' && atRunLimit(runCount, routine.maxRunCount)) {
    stop = runLimitStop(message)
  }
  return ChatRoutineStore.update(routine.id, {
    last_result: 'failed', last_run_at: startedAt, last_error: message, fail_streak: failStreak, run_count: runCount, ...stop,
  })
}

/** Execute one admitted run and persist its outcome before the runner releases the routine. */
async function runRoutine(routine: ChatRoutine, manual: boolean, signal: AbortSignal) {
  const { id } = routine
  const startedAt = new Date().toISOString()
  const interrupted = () => routine.scheduleType === 'once'
    ? recordFailure(routine, RESTART_INTERRUPTED, startedAt, manual)
    : ChatRoutineStore.update(id, { last_result: 'skipped', last_run_at: startedAt, last_error: RESTART_INTERRUPTED })
  const pause = (reason: string) => ChatRoutineStore.update(id, { status: 'paused', stop_reason: reason, next_run_at: null })
  if (signal.aborted) return interrupted()
  const runAs = resolveAutomationRunAs(routine.accountId, [])
  if (!runAs.ok) return pause(runAs.message)
  const requester = runAs.requester
  let threadId = routine.threadId
  try {
    if (routine.target === 'dedicated') {
      if (routine.profileId === null || !ChatProfileStore.find(routine.profileId)) return pause('캐릭터가 없어져서 멈췄어.')
      threadId = (await ensureAutomationRoom(requester, routine.profileId, roomKey(id), routine.name)).id
      if (threadId !== routine.threadId) ChatRoutineStore.update(id, { thread_id: threadId })
    } else if (threadId === null || !CodexChatStore.findThread(threadId, requester.accountId)) {
      return pause('채팅방이 없어져서 멈췄어.')
    }
  } catch (error) {
    return signal.aborted ? interrupted() : pause(`채팅방을 준비하지 못했어: ${clip(error instanceof Error ? error.message : error, 200)}`)
  }

  try {
    const result = await wakeChatRoom({
      requester, threadId, instruction: routine.message, routing: { source: 'routine', id, name: routine.name },
      chainLimit: routine.chainLimit, signal, waitBusyMs: !manual && routine.scheduleType !== 'once' ? 5_000 : 0,
    })
    const failure = wakeFailure(result, '캐릭터가 답하지 못했어.')
    if (failure !== null) throw new Error(failure)
  } catch (error) {
    if (signal.aborted) return interrupted()
    if (error instanceof ChatWakeBusyError) {
      // Only a scheduled one-time run needs another due time when the room was busy.
      const retry = routine.scheduleType === 'once' && !manual ? { next_run_at: new Date(Date.now() + 60_000).toISOString() } : {}
      return ChatRoutineStore.update(id, { last_result: 'skipped', last_run_at: startedAt, last_error: error.message, ...retry })
    }
    return recordFailure(routine, clip(error instanceof Error ? error.message : error, 300), startedAt, manual)
  }

  const runCount = routine.runCount + 1
  let stop: RoutinePatch = {}
  if ((routine.scheduleType === 'once' && !manual) || atRunLimit(runCount, routine.maxRunCount)) {
    stop = routine.scheduleType === 'once'
      ? { status: 'completed', stop_reason: '한 번 실행하고 끝났어.', next_run_at: null }
      : runLimitStop(null)
  }
  return ChatRoutineStore.update(id, {
    last_result: 'ok', last_run_at: startedAt, last_error: null, fail_streak: 0, run_count: runCount, ...stop,
  })
}

/** Owns scheduling, admission and shutdown for timed and manual runs alike. */
export const ChatRoutineRunner = {
  start() {
    if (pollTimer) return false
    stopped = false
    ChatRoutineRunner.recover()
    void ChatRoutineRunner.poll()
    pollTimer = setInterval(() => { void ChatRoutineRunner.poll() }, POLL_MS)
    pollTimer.unref?.()
    return true
  },

  /**
   * Stops polling and cuts off the wakes still answering (a shutdown). A one-time routine records the cut as its run's
   * failure; a repeating one records it as skipped.
   */
  stop() {
    stopped = true
    for (const { controller } of running.values()) controller.abort()
    if (!pollTimer) return false
    clearInterval(pollTimer)
    pollTimer = null
    return true
  },

  /** No new wakes may enter while the admitted ones finish writing their results to the still-open database. */
  async stopAndDrain() {
    ChatRoutineRunner.stop()
    await Promise.allSettled(Array.from(running.values(), (run) => run.finished))
  },

  /**
   * A scheduled one-time routine still active with no next run had its run cut off by a restart (its due time is
   * taken before the wake). It is closed as that run's failure and never fired again on its own: the cut-off run may
   * already have done work or cost.
   */
  recover() {
    const rows = getUserSettingsDb().prepare("SELECT * FROM chat_routines WHERE status = 'active' AND schedule_type = 'once' AND next_run_at IS NULL").all() as RoutineRow[]
    for (const routine of rows.map(toRoutine)) {
      if (!running.has(routine.id)) recordFailure(routine, RESTART_INTERRUPTED, undefined, false)
    }
  },

  isRunning(id: number) {
    return running.has(id)
  },

  async poll(now = new Date()) {
    if (stopped || polling) return
    polling = true
    try {
      // The stop-everything switch: due routines wait until it is off again.
      if (AutomationSwitch.isPaused()) return
      for (const id of ChatRoutineStore.due(now.toISOString())) {
        if (stopped) break
        void ChatRoutineRunner.fire(id, { pollTime: now })?.catch((error: unknown) => {
          console.warn(`[chat-routine] routine ${id} failed:`, error instanceof Error ? error.message : error)
        })
      }
    } catch (error) {
      console.error('[chat-routine] poll failed:', error)
    } finally {
      polling = false
    }
  },

  /**
   * Claim synchronously, returning null for a rejected run. A manual run does not consume a one-time schedule.
   */
  fire(id: number, options: { manual?: boolean; pollTime?: Date } = {}) {
    if (stopped) throw new CodexChatError('서버가 종료 중이라 루틴을 실행할 수 없어.', 503)
    if (running.has(id)) return null
    const routine = ChatRoutineStore.find(id)
    if (!routine) return null
    if (!options.manual) {
      if (routine.scheduleType !== 'once' && atRunLimit(routine.runCount, routine.maxRunCount)) {
        if (routine.status === 'active') patchRoutine(id, runLimitStop(routine.lastResult === 'failed' ? routine.lastError : null))
        return null
      }
      // Advance only an admitted schedule, before the wake can start.
      if (options.pollTime) patchRoutine(id, { next_run_at: followingRunAt(routine, routine.nextRunAt, options.pollTime) })
    }
    const controller = new AbortController()
    const finished = Promise.resolve().then(() => runRoutine(routine, options.manual === true, controller.signal)).finally(() => running.delete(id))
    running.set(id, { controller, finished })
    return finished
  },
}

/** The first due time for a routine switched on now. */
export function chatRoutineFirstRunAt(routine: Pick<ChatRoutine, 'scheduleType' | 'runAt' | 'intervalMinutes' | 'dailyTime' | 'timezone'>, now = new Date()) {
  return initialRunAt(routine, now)
}

/**
 * The routine editor's save (POST /api/chat-routines, PUT /:id), shared with reviewed chat proposals: `id` null makes a
 * new routine. The caller checks the administrator role; the routine runs as `accountId`.
 */
export function saveChatRoutine(id: number | null, body: Record<string, any> | undefined, accountId: number | null): ChatRoutine {
  const existing = id === null ? null : ChatRoutineStore.find(id)
  if (id !== null && !existing) throw new CodexChatError('루틴을 찾을 수 없어.', 404)
  if (id !== null && ChatRoutineRunner.isRunning(id)) throw new CodexChatError('루틴이 실행 중이야. 끝나면 다시 저장해줘.', 409)
  // Omitted settings keep the existing time zone and repeat limit. An explicit null clears the limit.
  const values = normalizeChatRoutineInput(existing ? {
    ...body, timezone: body?.timezone ?? existing.timezone,
    maxRunCount: body?.maxRunCount === undefined && body?.scheduleType !== 'once' ? existing.maxRunCount : body?.maxRunCount,
  } : body ?? {}, accountId)
  const active = existing && body?.active === undefined ? existing.status === 'active' : body?.active !== false
  if (active && existing && values.schedule_type !== 'once') requireRemainingRuns(existing.runCount, values.max_run_count)
  const nextRunAt = active ? chatRoutineFirstRunAt({ scheduleType: values.schedule_type, runAt: values.run_at, intervalMinutes: values.interval_minutes, dailyTime: values.daily_time, timezone: values.timezone }) : null
  if (!existing) return ChatRoutineStore.create({ ...values, status: active ? 'active' : 'paused', next_run_at: nextRunAt, stop_reason: active ? null : '꺼진 채로 만들었어.' })
  // A dedicated room belongs to one character of one account; a different one gets a new room on the next run.
  const keepsRoom = existing.target === 'dedicated' && values.target === 'dedicated' && existing.profileId === values.profile_id && existing.accountId === values.account_id
  if (existing.target === 'dedicated' && !keepsRoom) forgetAutomationRoom(existing.accountId, roomKey(existing.id))
  return ChatRoutineStore.update(existing.id, {
    ...values,
    thread_id: values.target === 'room' ? values.thread_id : keepsRoom ? existing.threadId : null,
    status: active ? 'active' : 'paused', stop_reason: active ? null : existing.stopReason ?? '꺼 뒀어.', next_run_at: nextRunAt, fail_streak: 0,
  }) as ChatRoutine
}

/** The routine list's switch: off, or on again with a fresh due time. */
export function setChatRoutineActive(id: number, active: boolean) {
  if (!active) return ChatRoutineStore.update(id, { status: 'paused', stop_reason: '꺼 뒀어.', next_run_at: null })
  const routine = ChatRoutineStore.find(id)
  if (!routine) throw new CodexChatError('루틴을 찾을 수 없어.', 404)
  requireRemainingRuns(routine.runCount, routine.maxRunCount)
  const nextRunAt = chatRoutineFirstRunAt(routine)
  if (!nextRunAt) throw new CodexChatError('다음 실행 시각이 없어. 시각을 고쳐서 저장해줘.')
  return ChatRoutineStore.update(id, { status: 'active', stop_reason: null, next_run_at: nextRunAt, fail_streak: 0 })
}

export function deleteChatRoutine(id: number) {
  if (ChatRoutineRunner.isRunning(id)) throw new CodexChatError('루틴이 실행 중이야. 끝나면 지워줘.', 409)
  return ChatRoutineStore.delete(id)
}

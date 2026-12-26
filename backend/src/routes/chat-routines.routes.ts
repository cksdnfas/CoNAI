import express, { type Request, type Response } from 'express'
import { asyncHandler } from '../middleware/asyncHandler'
import { requireAdmin } from '../middleware/authMiddleware'
import { ChatRoutineRunner, ChatRoutineStore, chatRoutineRevision, deleteChatRoutine, saveChatRoutine, setChatRoutineActive } from '../services/codex-chat/chatRoutines'
import { CodexChatError } from '../services/codex-chat/codexChatService'
import { getRequesterAccountId } from './requester-session-helpers'
import { parsePositiveIntegerQuery, sendRouteBadRequest } from './routeValidation'
import { AutomationSwitch } from '../services/automationSwitch'
import { AuthAccount } from '../models/AuthAccount'
import { ChatProfileStore } from '../services/codex-chat/chatProfiles'
import { CodexChatStore } from '../services/codex-chat/codexChatStore'
import type { ChatRoutine, ChatRoutinePage } from '@conai/shared'

/**
 * Chat routines (/api/chat-routines). Administrators make them; each runs as the account that last saved it, and its
 * character's tools are what that profile grants.
 */
const router = express.Router()

/** Whether every automation is stopped. Anyone signed in may read it (the reservations tab shows it); only administrators flip it. */
router.get('/switch', (_req: Request, res: Response) => {
  res.json({ success: true, data: { paused: AutomationSwitch.isPaused() } })
})

router.use(requireAdmin)

router.put('/switch', (req: Request, res: Response) => {
  const paused: unknown = req.body?.paused
  if (typeof paused !== 'boolean') { sendRouteBadRequest(res, 'paused는 true나 false여야 해.'); return }
  res.json({ success: true, data: { paused: AutomationSwitch.setPaused(paused) } })
})

/** A routine with the names its list row shows, and whether it is answering right now. */
function view(routine: ChatRoutine) {
  const profile = routine.profileId === null ? null : ChatProfileStore.find(routine.profileId)
  const room = routine.threadId === null ? null : CodexChatStore.findThreadById(routine.threadId)
  return {
    ...routine,
    running: ChatRoutineRunner.isRunning(routine.id),
    profileName: profile?.name ?? null,
    roomTitle: room?.title ?? null,
    roomKind: room?.kind ?? null,
    roomProfileId: room?.profile_id ?? null,
    accountName: routine.accountId === null ? null : AuthAccount.findById(routine.accountId)?.username ?? null,
  }
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))
}

function readRoutine(req: Request, res: Response) {
  if (!validId(req.params.id)) { sendRouteBadRequest(res, '루틴 번호를 확인해 줘.'); return null }
  const routine = ChatRoutineStore.find(Number(req.params.id))
  if (!routine) {
    res.status(404).json({ success: false, error: '루틴을 찾을 수 없어.' })
    return null
  }
  const expected = req.headers?.['if-match']
  if (req.method !== 'GET' && expected !== undefined && expected !== chatRoutineRevision(routine)) {
    res.status(409).json({ success: false, error: '다른 곳에서 루틴이 바뀌었어. 다시 열어서 확인해 줘.' })
    return null
  }
  return routine
}

function sendError(res: Response, error: unknown) {
  if (!(error instanceof CodexChatError)) throw error
  res.status(error.status).json({ success: false, error: error.message })
}

function listViews<T extends Pick<ChatRoutine, 'id' | 'accountId'>>(routines: T[]) {
  const accounts = AuthAccount.findByIds(routines.flatMap(row => row.accountId === null ? [] : [row.accountId]))
  const names = new Map(accounts.map(account => [account.id, account.username]))
  return routines.map(routine => ({
    ...routine,
    running: ChatRoutineRunner.isRunning(routine.id),
    accountName: routine.accountId === null ? null : names.get(routine.accountId) ?? null,
  }))
}

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const { threadId } = req.query
  if (threadId !== undefined && !validId(threadId)) { sendRouteBadRequest(res, '채팅방 번호를 확인해 줘.'); return }
  res.json({ success: true, data: listViews(ChatRoutineStore.list('all', threadId === undefined ? undefined : Number(threadId))) })
}))

router.get('/page', (req, res) => {
  const { after, before, preview } = req.query
  if (Object.keys(req.query).some(key => !['after', 'before', 'preview'].includes(key)) || (preview !== undefined && preview !== '1')
    || (after !== undefined && before !== undefined)
    || (after !== undefined && !validId(after)) || (before !== undefined && !validId(before))) {
    sendRouteBadRequest(res, '루틴 목록 범위를 확인해 줘.')
    return
  }
  const page = ChatRoutineStore.page(before === undefined ? { after: Number(after ?? 0) } : { before: Number(before) }, preview === '1')
  const data: ChatRoutinePage = { ...page, items: listViews(page.items) }
  res.json({ success: true, data })
})

router.get('/failures', (req, res) => {
  const before = parsePositiveIntegerQuery(req.query.before, Number.MAX_SAFE_INTEGER, { error: '루틴 번호를 확인해 줘.' })
  if (!before.ok) { sendRouteBadRequest(res, before.error); return }
  res.json({ success: true, data: ChatRoutineStore.failures(before.value) })
})

router.get('/profiles/:profileId', (req, res) => {
  const { profileId } = req.params
  const before = req.query.before ?? String(Number.MAX_SAFE_INTEGER)
  if (![profileId, before].every(validId)) {
    res.status(400).json({ success: false, error: '프로필이나 루틴 번호를 확인해 줘.' })
    return
  }
  const page = ChatRoutineStore.forProfile(Number(profileId), getRequesterAccountId(req), Number(before))
  const items = page.items.map((row) => ({ ...row, running: ChatRoutineRunner.isRunning(row.id) }))
  res.json({ success: true, data: { items, nextBefore: page.nextBefore, paused: AutomationSwitch.isPaused() } })
})

router.get('/:id', (req, res) => {
  if (Object.keys(req.query).length) { sendRouteBadRequest(res, '루틴 번호만 지정해 줘.'); return }
  const routine = readRoutine(req, res)
  if (routine) res.json({ success: true, data: { ...view(routine), revision: chatRoutineRevision(routine) } })
})

router.post('/', asyncHandler(async (req: Request, res: Response) => {
  try {
    res.status(201).json({ success: true, data: view(saveChatRoutine(null, req.body, getRequesterAccountId(req))) })
  } catch (error) {
    sendError(res, error)
  }
}))

router.put('/:id', asyncHandler(async (req: Request, res: Response) => {
  const routine = readRoutine(req, res)
  if (!routine) return
  try {
    res.json({ success: true, data: view(saveChatRoutine(routine.id, req.body, getRequesterAccountId(req))) })
  } catch (error) {
    sendError(res, error)
  }
}))

router.post('/:id/pause', asyncHandler(async (req: Request, res: Response) => {
  const id = readRoutine(req, res)?.id
  if (!id) return
  res.json({ success: true, data: setChatRoutineActive(id, false) })
}))

router.post('/:id/resume', asyncHandler(async (req: Request, res: Response) => {
  const id = readRoutine(req, res)?.id
  if (!id) return
  try {
    res.json({ success: true, data: setChatRoutineActive(id, true) })
  } catch (error) {
    sendError(res, error)
  }
}))

/** Wake the room once now. Answers at once; the outcome lands on the routine when the room has answered. */
router.post('/:id/run', asyncHandler(async (req: Request, res: Response) => {
  const id = readRoutine(req, res)?.id
  if (!id) return
  try {
    const run = ChatRoutineRunner.fire(id, { manual: true })
    if (!run) { res.status(409).json({ success: false, error: '이미 실행 중이야.' }); return }
    void run.catch((error: unknown) => {
      console.warn(`[chat-routine] manual run of ${id} failed:`, error instanceof Error ? error.message : error)
    })
    res.status(202).json({ success: true, data: { id, started: true } })
  } catch (error) {
    sendError(res, error)
  }
}))

router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  const id = readRoutine(req, res)?.id
  if (!id) return
  try {
    res.json({ success: deleteChatRoutine(id) })
  } catch (error) {
    sendError(res, error)
  }
}))

export default router

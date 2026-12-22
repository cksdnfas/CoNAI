import { usePageSettings } from '@/components/common/page-settings-context'
import { type PageSettingsScopeId } from '@conai/shared'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type PropsWithChildren, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Monitor } from 'lucide-react'
import { CHAT_PAGE_ACTION_SCOPES, CONTENT_PERMISSIONS, chatPageActionRequirement, hasContentRight, chatAutoApprovable, chatPageActionAllowed, normalizeChatPageValue, chatPageActionLeavesScreen, chatPageActionTier, chatPagePatch, chatPagePermission, chatPageTarget, validateChatPageArguments, type ChatPageCommandEvent, normalizeChatPageSnapshot, pluginPageRoute, requireChatPageTarget, requireChatPageActionState, type ChatPageAction, type ChatPageData, type ChatPageField, type ChatPageSnapshot, type ChatPageValue, type ChatProposal, type ChatWorkflowSnapshot } from '@conai/shared'
import { Tip } from '@/components/ui/tooltip'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { acknowledgeChatPageProposal, answerChatPageCommand, checkChatPageProposal } from '@/lib/api-codex-chat'
import { requestApiData } from '@/lib/api-request'
import { createRuntimeEventStream } from '@/lib/runtime-event-stream'
import { createRandomUuid } from '@/lib/random-uuid'
import { listAccessiblePageAccessItems } from '@/features/auth/page-access-catalog'
import { SETTINGS_TAB_ITEMS } from '@/features/settings/settings-tabs'
import { IMAGE_GENERATION_TAB_ORDER } from '@/features/image-generation/image-generation-tabs'
import { PROMPT_PAGE_VIEWS } from '@/features/prompts/prompt-page-view'
import { pageAction, pageChoice, pageObject } from './page-action-helpers'
import { CHAT_RESOURCE_TABS, CHAT_SETTINGS_GROUPS } from './chat-admin-location'
import { IconButton } from '@/components/ui/icon-button'
import { chatDraftEqual } from './chat-draft-equal'
import { chatAutoApproveOn } from './chat-auto-approve'

type PageProposal = Extract<ChatProposal, { kind: 'page_fields' }>
export type PageActionProposal = Extract<ChatProposal, { kind: 'page_action' }>
export type WorkflowPageProposal = Extract<ChatProposal, { kind: 'workflow_graph' }>
export type WorkflowUndo = { isCurrent: () => boolean; restore: () => void }
type Editor = { instanceId: string; path: string; title: string; kind: ChatPageSnapshot['kind']; resourceId: string | null; fields: ChatPageField[]; workflow?: ChatWorkflowSnapshot; revision?: string; inputRevision?: string; actions?: ChatPageAction[]; data?: Record<string, ChatPageData>; priority?: number; dirty?: boolean; apply: (patch: Record<string, ChatPageValue>) => void; applyWorkflow?: (proposal: WorkflowPageProposal) => WorkflowUndo; applyAction?: (id: string, args: Record<string, ChatPageData>, assertCurrent: () => void, nativeRevision?: string, signal?: AbortSignal) => Promise<WorkflowUndo | void> | WorkflowUndo | void }
type PageApi = {
  snapshot: ChatPageSnapshot | null
  available: boolean
  enabled: boolean
  toggle: () => void
  disconnect: () => void
  capture: () => ChatPageSnapshot | undefined
  register: (editor: Editor) => () => void
  states: ReadonlyMap<number, 'applied' | 'undone'>
  apply: (proposal: PageProposal, undo?: boolean) => Promise<void>
  workflowProblem: (proposal: WorkflowPageProposal, undo?: boolean) => string
  applyWorkflow: (proposal: WorkflowPageProposal, undo?: boolean) => Promise<void>
  actionProblem: (proposal: PageActionProposal, undo?: boolean) => string
  applyAction: (proposal: PageActionProposal, undo?: boolean) => Promise<void>
  actionUndos: ReadonlyMap<number, WorkflowUndo>
  /** What the chat ran on the connected screen (newest last); drafts can be undone while the screen still holds them. */
  activity: ChatPageActivity[]
  undoActivity: (id: string) => void
  /** The chat is running an operation on this screen right now (and for a moment after). */
  driving: boolean
  /** The field still holds the value the chat filled on this screen; a manual edit clears it. */
  isFilled: (fieldId: string) => boolean
  /** The screen's own form for plugin blocks on it, whether or not a chat is connected; null without inputs. */
  form: () => { title: string; fields: ChatPageField[] } | null
  /** Fill some of the screen's inputs by field id; every value is checked against its field before anything changes. */
  fillForm: (values: Record<string, unknown>) => void
  /** Pages register their operations (and unsaved state) for a connected chat or while the command palette watches. */
  actionsWanted: boolean
  /** The command palette's entries on this screen: native `view` operations without required input. Empty unless watched. */
  commandActions: ChatPageAction[]
  /** Watch `commandActions` until the returned cleanup runs. */
  watchCommandActions: () => () => void
  /** Run one of `commandActions` through the same checks a chat command gets; never a commit. */
  runCommandAction: (id: string) => Promise<void>
}
const PageContext = createContext<PageApi | null>(null)

export type ChatPageActivity = { id: string; threadId: number; label: string; tier: 'view' | 'draft' | 'direct' | 'commit'; at: number; state: 'done' | 'undone'; undo?: () => void }
const ACTIVITY_LIMIT = 30

/**
 * Wait until the screen stops changing, up to a few seconds: an operation may open a route or an editor that still
 * loads, so it gets `checks` equal reads `interval` ms apart. Filling inputs only needs the re-render (two quick
 * checks), and a capture changes nothing, so it reads at once (a background tab's slowed timers would otherwise
 * outlast the server's short capture wait). `until` ends the wait early, the last check included.
 */
async function settledSnapshot(read: () => ChatPageSnapshot | undefined, kind: ChatPageCommandEvent['type'], until = Infinity) {
  if (kind === 'capture') return read()
  const [interval, checks] = kind === 'action' ? [100, 3] : [50, 2]
  const deadline = Math.min(Date.now() + 5000, until)
  let last = ''
  let stable = 0
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(interval, deadline - Date.now())))
    const key = JSON.stringify(read() ?? null)
    if (key !== 'null' && key === last) { stable += 1; if (stable >= checks) break }
    else { stable = 0; last = key }
  }
  return read()
}

/** The app-wide navigation entry registers below every page editor and is merged into whichever editor is active. */
const NAVIGATION_PRIORITY = -100
/** `page.send_item` (features/item-tools) registers below that and is merged in the same way. */
export const SEND_ITEM_PRIORITY = NAVIGATION_PRIORITY - 1
/** Pages whose views live in one query parameter; navigation offers each view as its own destination. */
const PAGE_VIEWS: Record<string, { param: string; values: readonly string[] }> = {
  '/settings': { param: 'section', values: SETTINGS_TAB_ITEMS.map((item) => item.value) },
  '/generation': { param: 'tab', values: IMAGE_GENERATION_TAB_ORDER },
  '/prompts': { param: 'tab', values: PROMPT_PAGE_VIEWS },
  '/sprite': { param: 'tab', values: ['extract', 'normalize', 'animation'] },
  '/characters': { param: 'view', values: ['appearance', 'catalog'] },
}
/** Screens nested inside one of those pages: settings groups, and the chat workspace's own routes. */
const NESTED_VIEWS: Record<string, string[]> = {
  '/settings': [
    ...['connections', 'prompts', 'dashboard'].map((group) => `/settings?section=llm&group=${group}`),
    ...CHAT_SETTINGS_GROUPS.map((group) => `/settings?section=chat&group=${group}`),
    ...['topics', 'knowledge'].map((group) => `/settings?section=posts&group=${group}`),
    ...['nai', 'comfyui', 'pacing', 'schedules'].map((group) => `/settings?section=generation&group=${group}`),
  ],
  '/chat': ['/chat/profiles', ...CHAT_RESOURCE_TABS.map((tab) => `/chat/resources?tab=${tab}`), '/chat/routines', '/chat/mine'],
}
/** The chat workspace screens an account without administrator rights never gets offered. */
const CHAT_ADMIN_DESTINATION = /^\/chat\/(?:profiles|resources|routines)(?:\?|$)/

function withNavigation(editor: Editor | null, navigation: Editor | undefined): Editor | null {
  const additions = (navigation?.actions ?? []).filter((action) => !(editor?.actions ?? []).some((own) => own.id === action.id))
  if (!editor || !navigation || !additions.length || editor === navigation) return editor
  const actions = editor.actions ?? []
  const own = editor.applyAction
  return {
    ...editor,
    actions: [...actions, ...additions],
    applyAction: (id, args, assertCurrent, nativeRevision, signal) => {
      if (additions.some((action) => action.id === id)) return navigation.applyAction?.(id, args, assertCurrent, nativeRevision, signal)
      if (!own) throw new Error('페이지 작업 편집기가 닫혔어.')
      return own(id, args, assertCurrent, nativeRevision, signal)
    },
  }
}

/**
 * The one way a registered operation runs, for chat commands and the command palette alike. A save (`commit`) runs only
 * for a chat command while this tab's auto-approve is on (the caller checks); the palette never asks for one.
 */
async function runRegisteredAction(editor: Editor, actionId: string, tier: 'view' | 'draft' | 'direct' | 'commit', input: unknown, assertCurrent: () => void, signal?: AbortSignal, nativeRevision?: string) {
  const action = editor.actions?.find((item) => item.id === actionId)
  if (!action || chatPageActionTier(action.id, action) !== tier || (tier === 'commit' && (!chatAutoApproveOn() || !chatAutoApprovable(action.id, input as Record<string, unknown>)))) throw new Error('이 화면에서 바로 실행할 수 없는 작업이야.')
  if (chatPageActionLeavesScreen(action.id, action) && editor.dirty) throw new Error('저장하지 않은 변경이 있어. 사용자가 저장하거나 버린 뒤에 다시 해.')
  const args = validateChatPageArguments(action.schema, input) as Record<string, ChatPageData>
  if (!editor.applyAction) throw new Error('페이지 작업 편집기가 닫혔어.')
  return { action, undo: await editor.applyAction(action.id, args, assertCurrent, nativeRevision, signal) }
}

const NO_ACTIONS: ChatPageAction[] = []
/** Palette entries: native operations that only move or open something and need no input. Extension tiers are checked on the server, so they stay with the chat. */
function isCommandAction(action: ChatPageAction, path: string, auth: { isAdmin: boolean; permissionKeys: string[] } | undefined) {
  if (!Object.hasOwn(CHAT_PAGE_ACTION_SCOPES, action.id) || !chatPageActionAllowed(path, action.id) || chatPageActionTier(action.id) !== 'view' || action.schema.required?.length) return false
  const requirement = chatPageActionRequirement(action.id)
  if (requirement === null || requirement === 'signedIn') return true
  return requirement === 'admin' ? auth?.isAdmin === true : hasContentRight(auth?.permissionKeys ?? [], requirement)
}

function validateWorkflow(snapshot: ChatPageSnapshot | null, proposal: WorkflowPageProposal, undo: boolean, record?: WorkflowUndo) {
  if (!snapshot?.workflow) throw new Error('워크플로 편집기를 채팅에 연결해줘.')
  requireChatPageTarget(snapshot, proposal.page)
  if (undo) {
    if (!record?.isCurrent()) throw new Error('적용 뒤 워크플로를 편집했어. 현재 작업을 보호하려고 되돌리기를 중단했어.')
  } else if (snapshot.workflow.revision !== proposal.revision || proposal.expiresAt < Date.now()) throw new Error('워크플로가 바뀌었거나 제안의 유효 시간이 지났어. 다시 제안받아줘.')
}

/** A local registry of form setters; no DOM inspection or code execution. */
export function ChatPageProvider({ children }: PropsWithChildren) {
  const location = useLocation()
  const auth = useAuthStatusQuery().data
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const accountKey = `${auth?.hasCredentials}:${auth?.authenticated}:${auth?.accountId ?? 'bootstrap'}`
  const [connection, setConnection] = useState<{ id: string; accountKey: string } | null>(null)
  const [editors, setEditors] = useState<Editor[]>([])
  const [states, setStates] = useState(new Map<number, 'applied' | 'undone'>())
  const statesRef = useRef(states)
  const busy = useRef(new Set<number>())
  const workflowUndos = useRef(new Map<number, WorkflowUndo>())
  const actionUndos = useRef(new Map<number, WorkflowUndo>())
  const instanceId = useMemo(() => ({ key: `${location.key}:${location.pathname}:${accountKey}`, id: createRandomUuid() }), [location.key, location.pathname, accountKey]).id
  const permission = chatPagePermission(`${location.pathname}${location.search}`)
  const available = !!auth?.authenticated && permission !== null && (permission === '' || auth.permissionKeys.includes(permission))
  const enabled = available && connection?.accountKey === accountKey
  const primaryEditor = editors.filter((item) => item.path === location.pathname).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0] ?? null
  const workflowBrowser = editors.find((item) => item.path === location.pathname && item.kind === 'workflow_runner' && item.resourceId === 'workflow-browser')
  const navigation = editors.find((item) => item.path === location.pathname && item.kind === 'page' && item.priority === NAVIGATION_PRIORITY)
  const sendItem = editors.find((item) => item.path === location.pathname && item.priority === SEND_ITEM_PRIORITY)
  const activeEditor = useMemo(() => {
    if (primaryEditor?.kind !== 'workflow_runner' || primaryEditor.resourceId === 'workflow-browser' || !workflowBrowser) return withNavigation(withNavigation(primaryEditor, navigation), sendItem)
    // The run screen's own operations (workflow.run) stay with it; the browser's (workflow.select) go to the browser.
    const browserActions = new Set((workflowBrowser.actions ?? []).map((action) => action.id))
    const runner = primaryEditor.applyAction
    return withNavigation({ ...primaryEditor, actions: [...(primaryEditor.actions ?? []), ...(workflowBrowser.actions ?? [])], data: { ...workflowBrowser.data, ...primaryEditor.data }, applyAction: (id, args, assertCurrent, nativeRevision, signal) => {
      if (browserActions.has(id) || !runner) return workflowBrowser.applyAction?.(id, args, assertCurrent, nativeRevision, signal)
      return runner(id, args, assertCurrent, nativeRevision, signal)
    } }, navigation)
  }, [primaryEditor, workflowBrowser, navigation, sendItem])
  const [commandWatchers, setCommandWatchers] = useState(0)
  const watchCommandActions = useCallback(() => {
    setCommandWatchers((count) => count + 1)
    return () => setCommandWatchers((count) => count - 1)
  }, [])
  const commandActions = useMemo(() => commandWatchers ? (activeEditor?.actions ?? []).filter((action) => isCommandAction(action, location.pathname, auth)) : NO_ACTIONS, [commandWatchers, activeEditor, location.pathname, auth])
  const fallbackTitle = t({
    ko: ({ '/': '이미지 라이브러리', '/access': '접근 가능한 페이지', '/chat': '채팅', '/chat/profiles': '채팅 · 프로필', '/chat/resources': '채팅 · 자원', '/chat/routines': '채팅 · 루틴', '/chat/mine': '채팅 · 내 설정', '/generation': '이미지 생성', '/prompts': '프롬프트', '/groups': '그룹', '/characters': '캐릭터 라이브러리', '/wildcards': '와일드카드', '/files': '파일함', '/upload': '업로드', '/settings': '설정', '/wallpaper': '배경화면', '/wallpaper/runtime': '배경화면 실행' } as Record<string, string>)[location.pathname] ?? (location.pathname.startsWith('/groups/') ? '그룹 상세' : '이미지 상세'),
    en: ({ '/': 'Image library', '/access': 'Available pages', '/chat': 'Chat', '/chat/profiles': 'Chat · Profiles', '/chat/resources': 'Chat · Resources', '/chat/routines': 'Chat · Routines', '/chat/mine': 'Chat · My settings', '/generation': 'Image generation', '/prompts': 'Prompts', '/groups': 'Groups', '/characters': 'Character library', '/wildcards': 'Wildcards', '/files': 'File store', '/upload': 'Upload', '/settings': 'Settings', '/wallpaper': 'Wallpaper', '/wallpaper/runtime': 'Wallpaper runtime' } as Record<string, string>)[location.pathname] ?? (location.pathname.startsWith('/groups/') ? 'Group detail' : 'Image detail'),
  })
  const title = activeEditor?.title ?? fallbackTitle
  const [activity, setActivity] = useState<ChatPageActivity[]>([])
  const [driving, setDriving] = useState(false)
  const drivingTimer = useRef<number | null>(null)
  /** `${instanceId}:${fieldId}` → JSON of the value the chat filled. */
  const [filled, setFilled] = useState(new Map<string, string>())
  const markFilled = useCallback((instance: string, patch: Record<string, ChatPageValue>, undo = false) => {
    setFilled(old => {
      const next = new Map(old)
      for (const [id, value] of Object.entries(patch)) {
        if (undo) next.delete(`${instance}:${id}`)
        else next.set(`${instance}:${id}`, JSON.stringify(value))
      }
      return next
    })
  }, [])
  const handledCommands = useRef(new Set<string>())
  const activeCommands = useRef(new Map<string, AbortController>())
  const actionControllers = useRef(new Map<number, AbortController>())
  const cancelledCommands = useRef(new Set<string>())
  const snapshot = useMemo<ChatPageSnapshot | null>(() => enabled && connection ? {
    instanceId: activeEditor?.instanceId ?? instanceId, connectionId: connection.id, path: location.pathname, title,
    kind: activeEditor?.kind ?? 'page', resourceId: activeEditor?.resourceId ?? null, fields: activeEditor?.fields ?? [],
    ...(activeEditor?.workflow ? { workflow: activeEditor.workflow } : {}),
    ...(activeEditor?.revision ? { revision: activeEditor.revision } : {}),
    ...(activeEditor?.inputRevision ? { inputRevision: activeEditor.inputRevision } : {}),
    ...(activeEditor?.actions ? { actions: activeEditor.actions } : {}),
    ...(activeEditor?.dirty ? { dirty: true as const } : {}),
    data: { view: new URLSearchParams(location.search).get('tab') ?? new URLSearchParams(location.search).get('section') ?? new URLSearchParams(location.search).get('view') ?? '', ...(activeEditor?.data ?? {}) },
  } : null, [enabled, connection, activeEditor, instanceId, location.pathname, location.search, title])
  const current = useRef({ snapshot, editor: activeEditor, commandActions })
  useLayoutEffect(() => { current.current = { snapshot, editor: activeEditor, commandActions } })
  useEffect(() => { statesRef.current = new Map(); workflowUndos.current.clear(); actionUndos.current.clear(); setStates(statesRef.current) }, [accountKey])
  const toggle = useCallback(() => setConnection((old) => old?.accountKey === accountKey ? null : { id: createRandomUuid(), accountKey }), [accountKey])
  const disconnect = useCallback(() => setConnection(null), [])
  const register = useCallback((next: Editor) => {
    setEditors((old) => [...old.filter((item) => item.instanceId !== next.instanceId), next])
    return () => setEditors((old) => old.filter((item) => item.instanceId !== next.instanceId))
  }, [])
  const capture = useCallback(() => current.current.snapshot ? normalizeChatPageSnapshot(current.current.snapshot) : undefined, [])
  const form = useCallback(() => {
    const editor = current.current.editor
    return editor?.fields.length ? { title: editor.title, fields: editor.fields } : null
  }, [])
  const fillForm = useCallback((values: Record<string, unknown>) => {
    const editor = current.current.editor
    if (!editor?.fields.length) throw new Error('이 화면에는 채울 입력이 없어.')
    const patch = Object.fromEntries(Object.entries(values).map(([id, value]) => {
      const field = editor.fields.find((item) => item.id === id)
      if (!field) throw new Error(`이 화면에 없는 입력이야: ${id}`)
      if (field.editable === false) throw new Error(`${field.label}: 읽기 전용 항목은 변경할 수 없어.`)
      return [id, normalizeChatPageValue(field, value)]
    }))
    if (Object.keys(patch).length) editor.apply(patch)
  }, [])
  const apply = useCallback(async (proposal: PageProposal, undo = false) => {
    if (busy.current.size) throw new Error('다른 제안을 처리하고 있어.')
    const state = statesRef.current.get(proposal.id)
    if (undo ? state !== 'applied' : !!state || proposal.saved) throw new Error('이미 처리한 제안이야.')
    const before = current.current
    if (!before.snapshot || !before.editor) throw new Error('편집할 페이지를 채팅에 연결해줘.')
    chatPagePatch(before.snapshot, proposal, undo)
    busy.current.add(proposal.id)
    try {
      const authorized = await checkChatPageProposal(proposal, undo)
      const live = current.current
      if (!live.snapshot || !live.editor) throw new Error('페이지 연결이 해제됐어.')
      const patch = chatPagePatch(live.snapshot, authorized, undo)
      live.editor.apply(patch)
      markFilled(live.snapshot.instanceId, patch, undo)
      statesRef.current = new Map(statesRef.current).set(proposal.id, undo ? 'undone' : 'applied')
      setStates(statesRef.current)
      if (!undo) {
        try { await acknowledgeChatPageProposal(authorized) }
        catch { showSnackbar({ message: t({ ko: '입력은 적용했어. 채팅의 적용 상태는 기록하지 못했어.', en: 'The inputs were applied, but their chat receipt could not be saved.' }), tone: 'error' }) }
      }
    } finally { busy.current.delete(proposal.id) }
  }, [markFilled, showSnackbar, t])
  const workflowProblem = useCallback((proposal: WorkflowPageProposal, undo = false) => {
    try { validateWorkflow(snapshot, proposal, undo, workflowUndos.current.get(proposal.id)); return '' }
    catch (error) { return error instanceof Error ? error.message : '워크플로를 확인하지 못했어.' }
  }, [snapshot])
  const applyWorkflow = useCallback(async (proposal: WorkflowPageProposal, undo = false) => {
    if (busy.current.size) throw new Error('다른 제안을 처리하고 있어.')
    const state = statesRef.current.get(proposal.id)
    if (undo ? state !== 'applied' : !!state || proposal.saved || proposal.dismissed) throw new Error('이미 처리한 제안이야.')
    validateWorkflow(current.current.snapshot, proposal, undo, workflowUndos.current.get(proposal.id))
    busy.current.add(proposal.id)
    try {
      const authorized = await checkChatPageProposal(proposal, undo)
      const live = current.current
      validateWorkflow(live.snapshot, authorized, undo, workflowUndos.current.get(proposal.id))
      if (undo) { workflowUndos.current.get(proposal.id)!.restore(); workflowUndos.current.delete(proposal.id) }
      else {
        if (!live.editor?.applyWorkflow) throw new Error('워크플로 편집기가 닫혔어.')
        workflowUndos.current.set(proposal.id, live.editor.applyWorkflow(authorized))
      }
      statesRef.current = new Map(statesRef.current).set(proposal.id, undo ? 'undone' : 'applied')
      setStates(statesRef.current)
      if (!undo) {
        try { await acknowledgeChatPageProposal(authorized) }
        catch { showSnackbar({ message: t({ ko: '워크플로 초안은 적용했어. 채팅의 적용 상태는 기록하지 못했어.', en: 'The workflow draft was applied, but its chat receipt could not be saved.' }), tone: 'error' }) }
      }
    } finally { busy.current.delete(proposal.id) }
  }, [showSnackbar, t])
  const actionProblem = useCallback((proposal: PageActionProposal, undo = false) => {
    try {
      if (!snapshot) throw new Error('대상 페이지를 채팅에 연결해줘.')
      requireChatPageTarget(snapshot, proposal.page)
      if (undo) { if (!actionUndos.current.get(proposal.id)?.isCurrent()) throw new Error('적용 뒤 입력이 바뀌었어. 현재 작업을 보호하려고 되돌리기를 중단했어.') }
      else requireChatPageActionState(snapshot, proposal)
      return ''
    } catch (error) { return error instanceof Error ? error.message : '페이지 작업을 확인하지 못했어.' }
  }, [snapshot])
  const applyAction = useCallback(async (proposal: PageActionProposal, undo = false) => {
    if (busy.current.size) throw new Error('다른 제안을 처리하고 있어.')
    const state = statesRef.current.get(proposal.id)
    if (undo ? state !== 'applied' : !!state || proposal.saved) throw new Error('이미 처리한 제안이야.')
    let checked = proposal
    let started = false
    const controller = new AbortController()
    const assertCurrent = () => {
      controller.signal.throwIfAborted()
      const live = current.current
      if (!live.snapshot || !live.editor?.applyAction) throw new Error('페이지 연결이나 편집기가 닫혔어.')
      requireChatPageTarget(live.snapshot, checked.page)
      if (undo) { if (!actionUndos.current.get(proposal.id)?.isCurrent()) throw new Error('적용 뒤 입력이 바뀌었어.') }
      // An extension reports new snapshots while its own action runs; the reviewed state was checked before it started.
      else if (!started || live.snapshot.kind !== 'extension') requireChatPageActionState(live.snapshot, checked)
    }
    assertCurrent()
    busy.current.add(proposal.id)
    actionControllers.current.set(proposal.id, controller)
    try {
      const authorized = await checkChatPageProposal(proposal, undo)
      checked = authorized
      assertCurrent()
      if (undo) { actionUndos.current.get(proposal.id)!.restore(); actionUndos.current.delete(proposal.id) }
      else {
        started = true
        const record = await current.current.editor!.applyAction!(authorized.action.id, authorized.arguments, assertCurrent, authorized.nativeRevision, controller.signal)
        if (record && authorized.action.effect === 'draft') actionUndos.current.set(proposal.id, record)
      }
      statesRef.current = new Map(statesRef.current).set(proposal.id, undo ? 'undone' : 'applied')
      setStates(statesRef.current)
      if (!undo) {
        try { await acknowledgeChatPageProposal(authorized) }
        catch { showSnackbar({ message: t({ ko: '작업은 적용했어. 채팅의 적용 상태는 기록하지 못했어.', en: 'The operation was applied, but its chat receipt could not be saved.' }), tone: 'error' }) }
      }
    } finally { busy.current.delete(proposal.id); actionControllers.current.delete(proposal.id) }
  }, [showSnackbar, t])
  const connectionId = enabled ? connection?.id ?? null : null
  useEffect(() => {
    const commands = activeCommands.current, actions = actionControllers.current
    return () => {
      for (const controller of commands.values()) controller.abort()
      for (const controller of actions.values()) controller.abort()
    }
  }, [connectionId])
  const connectionRef = useRef(connectionId)
  useLayoutEffect(() => { connectionRef.current = connectionId })
  const record = useCallback((entry: Omit<ChatPageActivity, 'at' | 'state'>) => {
    setActivity((old) => [...old, { ...entry, at: Date.now(), state: 'done' as const }].slice(-ACTIVITY_LIMIT))
  }, [])
  const undoActivity = useCallback((id: string) => {
    const entry = activity.find((item) => item.id === id)
    if (!entry?.undo || entry.state !== 'done') throw new Error('되돌릴 수 없는 작업이야.')
    entry.undo()
    setActivity((old) => old.map((item) => item.id === id ? { ...item, state: 'undone' } : item))
  }, [activity])
  /** Runs one immediate operation the chat asked for, only from the registry of the screen it was checked against. */
  const runCommand = useCallback(async (event: ChatPageCommandEvent) => {
    if (event.type === 'cancel') {
      if (event.connectionId !== connectionRef.current) return
      if (activeCommands.current.has(event.commandId)) {
        cancelledCommands.current.add(event.commandId)
        activeCommands.current.get(event.commandId)!.abort()
      }
      handledCommands.current.add(event.commandId)
      return
    }
    if (event.connectionId !== connectionRef.current || event.expiresAt < Date.now() || handledCommands.current.has(event.commandId)) return
    handledCommands.current.add(event.commandId)
    const controller = new AbortController()
    activeCommands.current.set(event.commandId, controller)
    if (event.type !== 'capture') {
      if (drivingTimer.current !== null) window.clearTimeout(drivingTimer.current)
      setDriving(true)
    }
    if (handledCommands.current.size > 200) handledCommands.current = new Set([...handledCommands.current].slice(-100))
    // A plugin page registers once its frame is up; until then its path has no screen to read, only one to wait for.
    const read = () => {
      const live = current.current.snapshot
      return live && (live.kind === 'extension') === (pluginPageRoute(live.path) !== null) ? normalizeChatPageSnapshot(live) : undefined
    }
    // The server stops waiting at expiresAt, so the answer has to arrive by then. It travels the way the claim did, so
    // settling ends that claim's measured round trip before the window closes.
    let answerBy = event.expiresAt
    let settled = false
    try {
      if (event.requiresClaim) {
        const sent = Date.now()
        await requestApiData<void>(`/api/codex-chat/page-commands/${encodeURIComponent(event.commandId)}/claim`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ connectionId: event.connectionId }),
        })
        answerBy -= Date.now() - sent
      }
      if (cancelledCommands.current.has(event.commandId) || event.expiresAt < Date.now()) throw new Error('중단된 페이지 작업이야.')
      const live = current.current
      if (!live.snapshot || !live.editor) throw new Error('연결된 페이지가 없어.')
      if (event.type !== 'capture' && live.snapshot.instanceId !== event.instanceId) throw new Error('그사이 화면이 바뀌었어. 바뀐 화면을 보고 다시 해. 화면이 함께 오지 않았으면 get_current_page로 읽어.')
      const target = chatPageTarget(live.snapshot)
      const assertTargetCurrent = () => {
        if (connectionRef.current !== event.connectionId || !current.current.snapshot || !current.current.editor) throw new Error('페이지 연결이 해제됐어.')
        requireChatPageTarget(current.current.snapshot, target)
      }
      const assertCurrent = () => {
        if (cancelledCommands.current.has(event.commandId)) throw new Error('중단된 페이지 작업이야.')
        assertTargetCurrent()
        // Native drafts check again after loading inputs and before replacing their captured state.
        // Extensions validate their own revisions and can report a new snapshot before returning.
        if (event.type === 'action' && event.tier === 'draft' && live.snapshot!.kind !== 'extension' && current.current.snapshot!.revision !== live.snapshot!.revision) throw new Error('그사이 입력이나 선택이 바뀌었어. 바뀐 화면을 보고 다시 요청해줘. 화면이 함께 오지 않았으면 get_current_page로 읽어줘.')
      }
      if (event.type === 'action') {
        // A save without review needs this tab's auto-approve still on, and the screen a review card would need: the same
        // page revision, or for an action-scoped save the same selection and consumed inputs (progress and lists may move).
        if (event.tier === 'commit') {
          if (!chatAutoApproveOn()) throw new Error('자동 승인이 꺼져 있어. propose_page_action으로 검토 카드를 만들어.')
          const action = live.snapshot.actions?.find((item) => item.id === event.actionId)
          if (!action || !event.revision) throw new Error('이 화면에서 바로 실행할 수 없는 작업이야.')
          requireChatPageActionState(live.snapshot, { kind: 'page_action', page: target, revision: event.revision, ...(event.revisionScope ? { revisionScope: event.revisionScope } : {}), action, arguments: event.arguments, before: event.before ?? null, expiresAt: event.expiresAt })
        }
        if (event.tier === 'direct' && (!event.revision || live.snapshot.revision !== event.revision)) throw new Error('그사이 화면이나 선택이 바뀌었어. 바뀐 화면을 보고 다시 요청해줘. 화면이 함께 오지 않았으면 get_current_page로 읽어줘.')
        const { action, undo } = await runRegisteredAction(live.editor, event.actionId, event.tier, event.arguments, assertCurrent, controller.signal, event.tier === 'commit' ? event.nativeRevision : undefined)
        record({ id: event.commandId, threadId: event.threadId, label: action.label, tier: event.tier, ...(undo && event.tier === 'draft' ? { undo: () => { assertTargetCurrent(); if (!undo.isCurrent()) throw new Error('그 뒤에 입력이 바뀌어서 되돌리지 않았어.'); undo.restore() } } : {}) })
      } else if (event.type === 'workflow') {
        if (!live.snapshot.workflow || !live.editor.applyWorkflow) throw new Error('노드 워크플로 편집기가 닫혔어.')
        if (live.snapshot.workflow.revision !== event.revision) throw new Error('그사이 워크플로가 바뀌었어. get_workflow_editor로 다시 읽고 해.')
        // The editor re-runs the transaction against its own state before writing; only the fields it reads are passed.
        const undo = live.editor.applyWorkflow({ revision: event.revision, operations: event.operations, modules: event.modules } as WorkflowPageProposal)
        record({ id: event.commandId, threadId: event.threadId, label: event.label, tier: 'draft', undo: () => { assertTargetCurrent(); if (!undo.isCurrent()) throw new Error('그 뒤에 워크플로가 바뀌어서 되돌리지 않았어.'); undo.restore() } })
      } else if (event.type === 'fields') {
        const proposal = { kind: 'page_fields' as const, page: chatPageTarget(live.snapshot), changes: event.changes, expiresAt: event.expiresAt }
        const filledOn = live.snapshot.instanceId
        const patch = chatPagePatch(live.snapshot, proposal)
        live.editor.apply(patch)
        markFilled(filledOn, patch)
        record({ id: event.commandId, threadId: event.threadId, label: event.changes.map((change) => change.label).join(', '), tier: 'draft', undo: () => {
          assertTargetCurrent()
          const now = current.current
          now.editor!.apply(chatPagePatch(now.snapshot!, proposal, true))
          markFilled(filledOn, patch, true)
        } })
      }
      const page = await settledSnapshot(read, event.type, answerBy)
      settled = true
      if (!page || page.connectionId !== event.connectionId) throw new Error('페이지 연결이 해제됐어.')
      await answerChatPageCommand(event.commandId, { ok: true, page })
    } catch (error) {
      // A refused or failed operation also reports the screen it left (an extension may record why on it), so the
      // chat sees what changed without reading the page again. A stopped or expired command has no one waiting.
      const reported = (event.type === 'action' || event.type === 'fields') && !cancelledCommands.current.has(event.commandId) && event.expiresAt >= Date.now() && connectionRef.current === event.connectionId
        ? await settledSnapshot(read, settled ? 'capture' : event.type, answerBy).catch(() => undefined) : undefined
      const page = reported?.connectionId === event.connectionId ? reported : undefined
      await answerChatPageCommand(event.commandId, { ok: false, error: error instanceof Error ? error.message : '페이지 작업이 실패했어.', ...(page ? { page } : {}) }).catch(() => undefined)
    } finally {
      activeCommands.current.delete(event.commandId)
      cancelledCommands.current.delete(event.commandId)
      if (event.type !== 'capture') drivingTimer.current = window.setTimeout(() => { drivingTimer.current = null; setDriving(false) }, 1500)
    }
  }, [markFilled, record])
  const runCommandAction = useCallback(async (id: string) => {
    const { editor, commandActions: listed } = current.current
    if (!editor || !listed.some((action) => action.id === id)) throw new Error('이 화면에서 바로 실행할 수 없는 작업이야.')
    await runRegisteredAction(editor, id, 'view', {}, () => {
      if (current.current.editor?.instanceId !== editor.instanceId) throw new Error('그사이 화면이 바뀌었어.')
    })
  }, [])
  const actionsWanted = enabled || commandWatchers > 0
  const isFilled = useCallback((fieldId: string) => {
    if (!snapshot) return false
    const value = filled.get(`${snapshot.instanceId}:${fieldId}`)
    const field = snapshot.fields.find((item) => item.id === fieldId)
    return value !== undefined && !!field && JSON.stringify(field.value) === value
  }, [filled, snapshot])
  useEffect(() => {
    if (!connectionId) return
    return createRuntimeEventStream({
      onEnvelope: (envelope) => { if (envelope.name === 'chat.page.command') void runCommand(envelope.payload as ChatPageCommandEvent) },
      onStatusChange: () => {}, onResync: () => {}, onSessionExpired: () => {},
    })
  }, [connectionId, runCommand])
  const api = useMemo<PageApi>(() => ({ snapshot, available, enabled, toggle, disconnect, capture, register, states, apply, workflowProblem, applyWorkflow, actionProblem, applyAction, actionUndos: actionUndos.current, activity, undoActivity, driving, isFilled, form, fillForm, actionsWanted, commandActions, watchCommandActions, runCommandAction }), [snapshot, available, enabled, toggle, disconnect, capture, register, states, apply, workflowProblem, applyWorkflow, actionProblem, applyAction, activity, undoActivity, driving, isFilled, form, fillForm, actionsWanted, commandActions, watchCommandActions, runCommandAction])
  return <PageContext.Provider value={api}><PageNavigationRegistration title={fallbackTitle} />{driving ? <ChatPageDrivingBar /> : null}{children}</PageContext.Provider>
}

function PageNavigationRegistration({ title }: { title: string }) {
  const settings = usePageSettings()
  const auth = useAuthStatusQuery().data
  const navigate = useNavigate()
  const { t } = useI18n()
  const destinations = [...new Set((auth ? listAccessiblePageAccessItems(auth.permissionKeys) : []).flatMap((item) => {
    const views = PAGE_VIEWS[item.path]
    return [item.path, ...(views ? views.values.map((value) => `${item.path}?${views.param}=${value}`) : []), ...(NESTED_VIEWS[item.path] ?? [])].filter((destination) => (auth?.isAdmin || !CHAT_ADMIN_DESTINATION.test(destination)) && (destination !== '/characters?view=catalog' || auth?.permissionKeys.includes(CONTENT_PERMISSIONS.read)))
  }))]
  const actions = destinations.length ? [pageAction('page.navigate', t({ ko: '내부 페이지 이동', en: 'Navigate within CoNAI' }), t({ ko: '접근 가능한 CoNAI 페이지나 그 탭으로 이동해. 설정은 ?section=, 생성과 프롬프트는 ?tab=, 캐릭터는 ?view=를 써.', en: 'Open an accessible CoNAI page or one of its tabs. Settings use ?section=, generation and prompts use ?tab=, and characters use ?view=.' }), pageObject({ to: pageChoice(destinations) }, ['to']))] : []
  if (settings.scopes.length && !settings.scope) actions.push(pageAction('page.settings_open', t({ ko: '현재 페이지 설정 열기', en: 'Open current page settings' }), t({ ko: '이 페이지에 적용되는 앱 공용 설정 창(저장 형식, 생성 속도 제한, 화면 테마 등)을 열어. 화면의 입력 칸(프롬프트 등)은 여기서 바꾸지 말고 page_fill로 채워.', en: 'Open the app-wide settings that apply to this page (save format, generation throttle, appearance, etc.). Never use it to change the screen\'s own inputs such as prompts; fill those with page_fill.' }), pageObject({ scope: pageChoice(settings.scopes) }, ['scope'])))
  useChatPageRegistration({ kind: 'page', title, resourceId: null, priority: NAVIGATION_PRIORITY, fields: [], actions, apply: () => {}, applyAction: (id, args, assertCurrent) => { assertCurrent(); if (id === 'page.settings_open') settings.open(args.scope as PageSettingsScopeId); else void navigate(String(args.to)) } })
  return null
}

export function useChatPage() { return useContext(PageContext) }

/** Primitive descriptors stay stable across unrelated chat renders; setters always read their latest closure. */
export function useChatPageRegistration(input: (Omit<Editor, 'instanceId' | 'path' | 'revision' | 'inputRevision'> & { localRevision?: string; reviewRevision?: string }) | null, options?: { preserveOnSearchChange?: boolean }) {
  const page = useChatPage()
  const register = page?.register
  const location = useLocation()
  const applyRef = useRef(input?.apply)
  const workflowApplyRef = useRef(input?.applyWorkflow)
  const actionApplyRef = useRef(input?.applyAction)
  useLayoutEffect(() => { applyRef.current = input?.apply; workflowApplyRef.current = input?.applyWorkflow; actionApplyRef.current = input?.applyAction })
  // Disconnected plugin forms still need fields/setters, but not the chat's workflow, actions or page data.
  const connected = page?.enabled === true
  // The command palette also needs the operations and unsaved state, only while it is open.
  const listsActions = page?.actionsWanted === true
  const reviewRevision = input?.reviewRevision ?? input?.localRevision
  const [review, setReview] = useState(() => ({ value: reviewRevision, id: createRandomUuid() }))
  if (review.value !== reviewRevision) setReview({ value: reviewRevision, id: createRandomUuid() })
  const nextDescription = input && register ? { title: input.title, kind: input.kind, resourceId: input.resourceId, fields: input.fields, priority: input.priority, ...(connected ? { workflow: input.workflow, data: input.data, localRevision: input.localRevision, ...(reviewRevision !== undefined ? { inputRevision: review.id } : {}) } : {}), ...(listsActions ? { actions: input.actions, dirty: input.dirty } : {}) } : null
  const [registration, setRegistration] = useState(() => ({ description: nextDescription, revision: createRandomUuid() }))
  // Immutable branches compare by identity; equal re-renders never serialize or re-register a payload.
  // Fields/data still participate even when a caller supplies localRevision: direct actions must reject stale state.
  if (!chatDraftEqual(registration.description, nextDescription)) setRegistration({ description: nextDescription, revision: createRandomUuid() })
  const { description, revision } = registration
  const kind = input?.kind
  const resourceId = input?.resourceId
  // View controls that write URL search params retain undo within the same mounted view.
  const navigationKey = options?.preserveOnSearchChange ? location.pathname : location.key
  const instanceId = useMemo(() => ({ key: `${navigationKey}:${location.pathname}:${kind}:${resourceId}`, id: createRandomUuid() }), [navigationKey, location.pathname, kind, resourceId]).id
  useLayoutEffect(() => {
    if (!register || !description) return
    return register({ ...description, revision, instanceId, path: location.pathname, apply: (patch) => applyRef.current?.(patch), applyAction: async (id, args, assertCurrent, nativeRevision, signal) => {
      if (!actionApplyRef.current) throw new Error('페이지 작업 편집기가 닫혔어.')
      return actionApplyRef.current(id, args, assertCurrent, nativeRevision, signal)
    }, applyWorkflow: (proposal) => {
      if (!workflowApplyRef.current) throw new Error('워크플로 편집기가 닫혔어.')
      return workflowApplyRef.current(proposal)
    } })
  }, [register, description, revision, instanceId, location.pathname])
}

/** The composer's page link key: says whether the chat sees the current page, and turns that on or off. */
export function ChatPageConnectButton({ disabled, onPress }: { disabled: boolean; onPress?: () => void }) {
  const page = useChatPage()
  const { t } = useI18n()
  const label = !page?.available
    ? t({ ko: '이 페이지는 연결 안 돼', en: 'This page cannot be linked' })
    : [t(page.driving ? { ko: '페이지 조작 중', en: 'Operating the page' } : page.enabled ? { ko: '페이지 연결 켜짐', en: 'Page linked' } : { ko: '페이지 연결', en: 'Link page' }), page.snapshot?.title].filter(Boolean).join(' · ')
  return <IconButton variant="ghost" size="icon-sm" active={page?.enabled ?? false} disabled={disabled || !page?.available} onClick={() => { onPress?.(); page?.toggle() }} label={label}><Monitor className={page?.driving ? 'animate-pulse motion-reduce:animate-none' : undefined} /></IconButton>
}

/** A thin sweeping line along the top of the app while the chat operates the connected screen. */
function ChatPageDrivingBar() {
  return (
    <div aria-hidden className="pointer-events-none fixed inset-x-0 top-0 z-[var(--z-index-toast)] h-0.5 overflow-hidden">
      <div className="h-full w-2/5 animate-progress-indeterminate bg-primary motion-reduce:w-full motion-reduce:animate-none motion-reduce:opacity-50" />
    </div>
  )
}

/** A dot next to a field label while the field still holds what the chat filled. Pages place it beside their own labels. */
export function ChatFilledMark({ fieldId, className }: { fieldId: string; className?: string }) {
  const page = useChatPage()
  const { t } = useI18n()
  if (!page?.isFilled(fieldId)) return null
  return <Tip content={t({ ko: '어시스턴트가 채움', en: 'Filled by the assistant' })}><span role="img" aria-label={t({ ko: '어시스턴트가 채움', en: 'Filled by the assistant' })} className={`inline-block size-1.5 shrink-0 rounded-full bg-primary ${className ?? ''}`} /></Tip>
}

/** A field label with the filled dot after it. */
export function ChatFilledLabel({ fieldId, children }: { fieldId: string; children: ReactNode }) {
  return <span className="inline-flex items-center gap-1.5">{children}<ChatFilledMark fieldId={fieldId} /></span>
}

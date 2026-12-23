import { useCallback, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import { CHAT_AUTO_APPROVE_TAB, chatAutoApproveOn } from './chat-auto-approve'
import { CHAT_APPEARANCE_QUERY_KEY, CHAT_FLAGS_QUERY_KEY, createCodexChatThread, type CodexChatThread, getCodexChatStatus, getCodexChatThread, previewChatGreeting, interruptCodexChatThread, listCodexChatThreads, pickSnapshot, choiceSnapshot, readThreadFlagIds, streamCodexChatMessage, streamChatContinue, streamChatRewrite, toolDirectiveRequest, TOOL_DIRECTIVE_UNAVAILABLE, type ChatComposerTools, type ChatFlag, type ChatMediaAttachment, type CodexChatMessage, type CodexChatStreamEvent, type CodexChatThreadDetail } from '@/lib/api-codex-chat'
import { ApiRequestError } from '@/lib/api-request'
import { getErrorMessage } from '@/lib/error-message'
import { CHAT_HEALTH_QUERY_KEY, CHAT_MESSAGE_PAGE_SIZE, CHAT_PROFILES_QUERY_KEY, CHAT_STATUS_QUERY_KEY, threadLorebooksQueryKey, type ChatProfileSummary } from '@/lib/api-codex-chat'
import { summarizeChatError } from './chat-error-chip'
import { chatFormAnswerLines, chatProposalCall, isProposalTool, postLink, type ChatToolDirectiveSnapshot, type StoredFileEntry } from '@conai/shared'
import type { CodexChatMediaItem } from '@/lib/api-codex-chat'
import type { GenerationHistoryRecord } from '@/lib/api-image-generation-types'
import { uploadStoredFiles } from '@/lib/api-files'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useChatPage } from './chat-page-context'
import { hasActiveChatQuery, refetchActiveChatQuery, scheduleChatDirectoryRefresh } from './chat-query-refresh'
import { patchChatRoomLists } from './use-chat-room-directory'
import { ChatLiveStateProvider } from './chat-live-state-provider'
import {
  CODEX_CHAT_THREADS_QUERY_KEY,
  CodexChatContext,
  CodexChatDraftsContext,
  CodexChatLiveContext,
  CodexChatMenuActionsContext,
  CodexChatReferenceContext,
  codexChatHistoryQueryKey,
  codexChatMediaQueryKey,
  codexChatComposerToolsQueryKey,
  codexChatThreadQueryKey,
  defaultThreadId,
  PENDING_DRAFT_KEY,
  type ChatChoiceCard,
  type ChatChoiceDraft,
  type ChatFormCardData,
  type ChatPostReference,
  type ChatToolSelection,
  type CodexChatApi,
  type CodexChatPendingChat,
  type CodexChatLiveReply,
  type CodexChatLiveTurn,
  type CodexChatMenuActions,
  type CodexChatReferenceApi,
  type CodexChatView,
} from './codex-chat-context'

/** What a chat's composer holds besides its text, kept while another chat is open. */
type ComposerStash = { attachments: StoredFileEntry[]; media: ChatMediaAttachment[]; posts: ChatPostReference[]; reply: CodexChatApi['draftReply']; picks: string[] }

const samePostRef = (a: ChatPostReference, b: ChatPostReference) => a.postId === b.postId && a.commentId === b.commentId

/** A referenced post as the message carries it: `[label](post:12#comment-45)` on its own line. */
function postRefLine(item: ChatPostReference) {
  return `[${item.label.replace(/[[\]\n]/g, ' ').trim()}](${postLink(item.postId, item.commentId)})`
}

const DRAFTS_STORAGE_PREFIX = 'conai.chat.drafts.'

/** The composer texts saved in this browser for one account (text only: attached files are not kept over a reload). */
function readStoredDrafts(key: string): Record<number, string> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return Object.fromEntries(Object.entries(parsed).filter(([id, text]) => Number.isSafeInteger(Number(id)) && typeof text === 'string' && text).map(([id, text]) => [Number(id), text as string]))
  } catch {
    return {}
  }
}

function writeStoredDrafts(key: string, drafts: Record<number, string>) {
  try {
    if (Object.keys(drafts).length === 0) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, JSON.stringify(drafts))
  } catch {
    // Storage blocked or full: the drafts last for this page only.
  }
}

const TOOL_SELECTIONS_STORAGE_PREFIX = 'conai.chat.tool-selections.'
const NO_TOOL_SELECTION: ChatToolSelection = { pick: null, keep: false }

function readStoredToolPick(value: unknown): ChatToolDirectiveSnapshot | null {
  if (!value || typeof value !== 'object') return null
  const { presetId, name, tool } = value as Record<string, unknown>
  if (typeof tool === 'string' && tool) return { tool }
  return typeof presetId === 'number' && Number.isSafeInteger(presetId) && typeof name === 'string' ? { presetId, name } : null
}

/** The picks kept over sends in this browser for one account, by chat (a pick meant for one message is never saved). */
function readStoredToolSelections(key: string): Record<number, ChatToolSelection> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? '{}') as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    return Object.fromEntries(Object.entries(parsed).flatMap(([id, value]) => {
      const pick = readStoredToolPick(value)
      return Number.isSafeInteger(Number(id)) && Number(id) > PENDING_DRAFT_KEY && pick ? [[Number(id), { pick, keep: true }]] : []
    }))
  } catch {
    return {}
  }
}

function writeStoredToolSelections(key: string, selections: Record<number, ChatToolSelection>) {
  const kept = Object.fromEntries(Object.entries(selections).flatMap(([id, selection]) => (Number(id) > PENDING_DRAFT_KEY && selection.keep && selection.pick ? [[id, selection.pick]] : [])))
  try {
    if (Object.keys(kept).length === 0) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, JSON.stringify(kept))
  } catch {
    // Storage blocked or full: the picks last for this page only.
  }
}

/**
 * Chat state shared by the side panel and the /chat page, kept above the routes so a reply keeps streaming while the
 * user moves between pages or switches panel ↔ page.
 */
export function CodexChatProvider({ children }: PropsWithChildren) {
  const pageBridge = useChatPage()
  const capturePage = pageBridge?.capture
  const disconnectPage = pageBridge?.disconnect
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const [isPanelOpen, setIsPanelOpen] = useState(false)
  const [view, setView] = useState<CodexChatView>('chat')
  const [selectedThreadId, setSelectedThreadId] = useState<number | null | undefined>(undefined)
  const selectedRef = useRef(selectedThreadId)
  const [listOpen, setListOpen] = useState(false)
  // What the user is typing, per chat: moving through the list must not carry one chat's text into another.
  const [drafts, setDrafts] = useState<Record<number, string>>({})
  const draftsRef = useRef(drafts)
  const currentDrafts = useCallback(() => draftsRef.current, [])
  const setDraft = useCallback((threadId: number, next: string | ((current: string) => string)) => {
    const current = draftsRef.current[threadId] ?? ''
    const value = typeof next === 'function' ? next(current) : next
    if (value === current) return
    const rest = { ...draftsRef.current }
    delete rest[threadId]
    draftsRef.current = value ? { ...rest, [threadId]: value } : rest
    setDrafts(draftsRef.current)
  }, [])
  // Kept in this browser per account, so a reload does not lose them and another account never sees them.
  const authStatus = useAuthStatusQuery().data
  const draftsKey = authStatus ? `${DRAFTS_STORAGE_PREFIX}${authStatus.accountId ?? 'local'}` : null
  const [loadedDraftsKey, setLoadedDraftsKey] = useState<string | null>(null)
  if (draftsKey !== loadedDraftsKey) {
    setLoadedDraftsKey(draftsKey)
    draftsRef.current = draftsKey ? readStoredDrafts(draftsKey) : {}
    setDrafts(draftsRef.current)
  }
  useEffect(() => {
    if (!loadedDraftsKey) return
    const timer = window.setTimeout(() => writeStoredDrafts(loadedDraftsKey, drafts), 400)
    return () => window.clearTimeout(timer)
  }, [drafts, loadedDraftsKey])
  /** Drop the texts of chats that are gone. */
  const keepDrafts = useCallback((threadIds: number[]) => {
    const live = new Set([...threadIds, PENDING_DRAFT_KEY])
    const kept = Object.fromEntries(Object.entries(draftsRef.current).filter(([id]) => live.has(Number(id))))
    if (Object.keys(kept).length === Object.keys(draftsRef.current).length) return
    draftsRef.current = kept
    setDrafts(kept)
  }, [])
  // The preset or tool picked for each chat's next message. Picks kept over sends are saved like the drafts.
  const [toolSelections, setToolSelections] = useState<Record<number, ChatToolSelection>>({})
  const toolSelectionsRef = useRef(toolSelections)
  const changeToolSelection = useCallback((key: number, change: (current: ChatToolSelection) => ChatToolSelection) => {
    const current = toolSelectionsRef.current[key] ?? NO_TOOL_SELECTION
    const next = change(current)
    if (next.pick === current.pick && next.keep === current.keep) return
    const rest = { ...toolSelectionsRef.current }
    delete rest[key]
    toolSelectionsRef.current = next.pick || next.keep ? { ...rest, [key]: next } : rest
    setToolSelections(toolSelectionsRef.current)
  }, [])
  const setToolPick = useCallback((key: number, pick: ChatToolDirectiveSnapshot | null) => changeToolSelection(key, (current) => ({ ...current, pick })), [changeToolSelection])
  const setToolKeep = useCallback((key: number, keep: boolean) => changeToolSelection(key, (current) => ({ ...current, keep })), [changeToolSelection])
  const toolSelectionsKey = authStatus ? `${TOOL_SELECTIONS_STORAGE_PREFIX}${authStatus.accountId ?? 'local'}` : null
  const [loadedToolSelectionsKey, setLoadedToolSelectionsKey] = useState<string | null>(null)
  if (toolSelectionsKey !== loadedToolSelectionsKey) {
    setLoadedToolSelectionsKey(toolSelectionsKey)
    toolSelectionsRef.current = toolSelectionsKey ? readStoredToolSelections(toolSelectionsKey) : {}
    setToolSelections(toolSelectionsRef.current)
  }
  useEffect(() => {
    if (loadedToolSelectionsKey) writeStoredToolSelections(loadedToolSelectionsKey, toolSelections)
  }, [toolSelections, loadedToolSelectionsKey])
  const [draftReply, updateDraftReply] = useState<CodexChatApi['draftReply']>(null)
  const draftReplyRef = useRef(draftReply)
  const setDraftReply = useCallback((reply: CodexChatApi['draftReply']) => {
    if (reply && !reply.quote.media) {
      const messageId = reply.quote.messageId
      const detail = queryClient.getQueryData<CodexChatThreadDetail>(codexChatThreadQueryKey(reply.threadId))
      const message = detail?.messages.find((message) => message.id === messageId)
      let media = message?.mediaAttachments?.[0]
      for (const call of message?.tool_calls ?? []) {
        if (media) break
        let hash = call.compositeHashes[0]
        if (!hash) for (const id of call.historyIds) {
          const record = queryClient.getQueryData<{ record: GenerationHistoryRecord }>(codexChatHistoryQueryKey(id))?.record
          const found = record?.actual_composite_hash ?? record?.composite_hash ?? Object.keys(detail?.media ?? {}).find((key) => detail?.media[key].historyId === id)
          if (found) { hash = found; break }
        }
        if (hash) media = { compositeHash: hash, name: '이미지', mimeType: detail?.media[hash]?.mimeType ?? null }
      }
      const cached = queryClient.getQueryData<CodexChatMediaItem[]>(codexChatMediaQueryKey(reply.threadId))?.find((item) => item.messageId === messageId)
      if (!media && cached) media = { compositeHash: cached.compositeHash, name: '이미지', mimeType: cached.mimeType }
      if (media) reply = { ...reply, quote: { ...reply.quote, media } }
    }
    draftReplyRef.current = reply
    updateDraftReply(reply)
  }, [queryClient])
  const [picks, setPicks] = useState<string[]>([])
  const picksRef = useRef(picks)
  const [draftAttachments, setDraftAttachments] = useState<StoredFileEntry[]>([])
  const [draftMediaAttachments, setDraftMediaAttachments] = useState<ChatMediaAttachment[]>([])
  const mediaAttachmentsRef = useRef(draftMediaAttachments)
  const [draftPostRefs, setDraftPostRefs] = useState<ChatPostReference[]>([])
  const postRefsRef = useRef(draftPostRefs)
  const [attachmentsUploading, setAttachmentsUploading] = useState(false)
  const attachmentsRef = useRef(draftAttachments)
  const uploadBusyRef = useRef(false)
  const attachmentEpoch = useRef(0)
  /** Attachments, reply and picks of the chats not open now (see switchComposer). */
  const stashRef = useRef(new Map<number, ComposerStash>())
  // Every chat streams on its own: the turns being streamed, by chat.
  const [liveTurns, setLiveTurns] = useState<Record<number, CodexChatLiveTurn>>({})
  const liveTurnsRef = useRef(liveTurns)
  liveTurnsRef.current = liveTurns
  const currentLiveTurn = useCallback((threadId: number) => liveTurnsRef.current[threadId] ?? null, [])
  const patchLiveTurn = useCallback((threadId: number, change: (current: CodexChatLiveTurn | null) => CodexChatLiveTurn | null) => setLiveTurns((turns) => {
    const current = turns[threadId] ?? null
    const next = change(current)
    if (next === current) return turns
    if (next) return { ...turns, [threadId]: next }
    const rest = { ...turns }
    delete rest[threadId]
    return rest
  }), [])
  const [messageFocus, setMessageFocus] = useState<CodexChatApi['messageFocus']>(null)
  const [isStartingChat, setIsStartingChat] = useState(false)
  const [pendingChat, setPendingChat] = useState<CodexChatPendingChat | null>(null)
  const pendingRef = useRef(pendingChat)
  /** The reply streaming in each chat; `settled` resolves when it has wound down, so a group room message can cut in after it. */
  const streamsRef = useRef(new Map<number, { controller: AbortController; settled: Promise<void> }>())
  /** A new chat is being saved (a double click must not save two). */
  const startingRef = useRef(false)

  attachmentsRef.current = draftAttachments
  mediaAttachmentsRef.current = draftMediaAttachments
  postRefsRef.current = draftPostRefs
  picksRef.current = picks
  selectedRef.current = selectedThreadId

  /** The chat the composer belongs to: the selection, `undefined` being the list's first chat (as the view reads it). */
  const resolveThread = useCallback((selection: number | null | undefined) => (
    selection === undefined ? defaultThreadId(queryClient.getQueryData<CodexChatThread[]>(CODEX_CHAT_THREADS_QUERY_KEY) ?? []) : selection
  ), [queryClient])

  const togglePick = useCallback((label: string) => setPicks((current) => (current.includes(label) ? current.filter((entry) => entry !== label) : [...current, label].slice(-12))), [])
  const removePick = useCallback((label: string) => setPicks((current) => current.filter((entry) => entry !== label)), [])
  const [choice, setChoiceState] = useState<ChatChoiceDraft | null>(null)
  const choiceRef = useRef(choice)
  const setChoice = useCallback((next: ChatChoiceDraft | null) => {
    choiceRef.current = next
    setChoiceState(next)
  }, [])
  const toggleChoice = useCallback((threadId: number, proposal: ChatChoiceCard, label: string) => {
    const current = choiceRef.current?.threadId === threadId && choiceRef.current.proposalId === proposal.id ? choiceRef.current.labels : []
    const labels = !proposal.multiple ? [label] : current.includes(label) ? current.filter((entry) => entry !== label) : [...current, label]
    setChoice(labels.length ? { threadId, proposalId: proposal.id, question: proposal.question, labels, withoutPage: proposal.options.some((option) => option.withoutPage && labels.includes(option.label)) } : null)
  }, [setChoice])
  const clearChoice = useCallback(() => setChoice(null), [setChoice])

  const addAttachments = useCallback((files: StoredFileEntry[]) => {
    const next = [...new Map([...attachmentsRef.current, ...files].map((file) => [file.id, file])).values()]
    if (next.length + mediaAttachmentsRef.current.length > 20) {
      showSnackbar({ tone: 'error', message: t({ ko: '첨부파일은 최대 20개까지 가능해.', en: 'Attach up to 20 files.' }) })
      return false
    }
    attachmentsRef.current = next
    setDraftAttachments(next)
    return true
  }, [showSnackbar, t])
  const removeAttachment = useCallback((id: string) => {
    attachmentsRef.current = attachmentsRef.current.filter((file) => file.id !== id)
    setDraftAttachments(attachmentsRef.current)
  }, [])
  const setMediaAttachments = useCallback((items: ChatMediaAttachment[]) => {
    const next = [...new Map(items.map((item) => [item.compositeHash, item])).values()]
    if (next.length + attachmentsRef.current.length > 20) {
      showSnackbar({ tone: 'error', message: t({ ko: '첨부파일은 최대 20개까지 가능해.', en: 'Attach up to 20 files.' }) })
      return false
    }
    mediaAttachmentsRef.current = next
    setDraftMediaAttachments(next)
    return true
  }, [showSnackbar, t])
  const addMediaAttachments = useCallback((items: ChatMediaAttachment[]) => setMediaAttachments([...mediaAttachmentsRef.current, ...items]), [setMediaAttachments])
  const removeMediaAttachment = useCallback((hash: string) => {
    mediaAttachmentsRef.current = mediaAttachmentsRef.current.filter((item) => item.compositeHash !== hash)
    setDraftMediaAttachments(mediaAttachmentsRef.current)
  }, [])
  const toggleMediaAttachment = useCallback((item: ChatMediaAttachment) => {
    if (!mediaAttachmentsRef.current.some((existing) => existing.compositeHash === item.compositeHash)) return setMediaAttachments([...mediaAttachmentsRef.current, item])
    removeMediaAttachment(item.compositeHash)
    return true
  }, [removeMediaAttachment, setMediaAttachments])
  const togglePostReference = useCallback((item: ChatPostReference) => {
    const current = postRefsRef.current
    postRefsRef.current = current.some((existing) => samePostRef(existing, item)) ? current.filter((existing) => !samePostRef(existing, item)) : [...current, item].slice(-10)
    setDraftPostRefs(postRefsRef.current)
  }, [])
  const uploadAttachments = useCallback(async (files: File[]): Promise<StoredFileEntry[]> => {
    if (!files.length || uploadBusyRef.current) return []
    if (attachmentsRef.current.length + mediaAttachmentsRef.current.length + files.length > 20) {
      showSnackbar({ tone: 'error', message: t({ ko: '첨부파일은 최대 20개까지 가능해.', en: 'Attach up to 20 files.' }) })
      return []
    }
    uploadBusyRef.current = true
    setAttachmentsUploading(true)
    try {
      // A page can hand a file over before the chat was ever opened: the latest chat is known only from the list.
      if (selectedRef.current === undefined) await queryClient.ensureQueryData({ queryKey: CODEX_CHAT_THREADS_QUERY_KEY, queryFn: listCodexChatThreads })
      const startedIn = resolveThread(selectedRef.current)
      if (startedIn === null) {
        showSnackbar({ tone: 'error', message: t({ ko: '채팅을 먼저 골라줘.', en: 'Open a chat first.' }) })
        return []
      }
      const entries = await uploadStoredFiles(null, files, { chatThreadId: startedIn })
      // Another chat opened meanwhile: the files wait in the chat they were picked for.
      if (resolveThread(selectedRef.current) === startedIn) return addAttachments(entries) ? entries : []
      const stash = stashRef.current.get(startedIn) ?? { attachments: [], media: [], posts: [], reply: null, picks: [] }
      stashRef.current.set(startedIn, { ...stash, attachments: [...new Map([...stash.attachments, ...entries].map((file) => [file.id, file])).values()] })
      return []
    } catch (error) {
      showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '업로드 실패', en: 'Upload failed' })) })
      return []
    } finally {
      uploadBusyRef.current = false
      setAttachmentsUploading(false)
    }
  }, [addAttachments, queryClient, resolveThread, showSnackbar, t])

  const statusQuery = useQuery({ queryKey: CHAT_STATUS_QUERY_KEY, queryFn: getCodexChatStatus, staleTime: 60_000, retry: false })
  // The server lets every signed-in account chat; the chat screens (page, panel, launcher) follow the chat page.
  const canUse = statusQuery.data?.canUse === true && hasAuthPermission(authStatus?.permissionKeys, 'page.chat.view')

  useEffect(() => {
    const streams = streamsRef.current
    return () => streams.forEach(({ controller }) => controller.abort())
  }, [])

  /**
   * Moving to another chat puts the composer's attachments, reply and picks aside for the chat being left and brings
   * back what the next one had (its text is kept per chat already). Staying in the same chat keeps them as they are,
   * and so does `carry`: the new chat just saved from the one being prepared takes over its composer.
   */
  const switchComposer = useCallback((next: number | null | undefined, carry = false) => {
    const from = resolveThread(selectedRef.current)
    const to = resolveThread(next)
    selectedRef.current = next
    setSelectedThreadId(next)
    if (from === to || carry) return
    if (from !== null) {
      const stash = { attachments: attachmentsRef.current, media: mediaAttachmentsRef.current, posts: postRefsRef.current, reply: draftReplyRef.current, picks: picksRef.current }
      if (stash.attachments.length || stash.media.length || stash.posts.length || stash.reply || stash.picks.length) stashRef.current.set(from, stash)
      else stashRef.current.delete(from)
    }
    const restored = to !== null ? stashRef.current.get(to) : undefined
    if (to !== null) stashRef.current.delete(to)
    attachmentEpoch.current += 1
    attachmentsRef.current = restored?.attachments ?? []
    setDraftAttachments(attachmentsRef.current)
    mediaAttachmentsRef.current = restored?.media ?? []
    setDraftMediaAttachments(mediaAttachmentsRef.current)
    postRefsRef.current = restored?.posts ?? []
    setDraftPostRefs(postRefsRef.current)
    setDraftReply(restored?.reply ?? null)
    picksRef.current = restored?.picks ?? []
    setPicks(picksRef.current)
  }, [resolveThread, setDraftReply])

  /** "The latest chat" becomes that chat once the list is known, so later list changes never swap the open chat. */
  const settleSelection = useCallback((threadId: number) => {
    if (selectedRef.current !== undefined) return
    selectedRef.current = threadId
    setSelectedThreadId(threadId)
  }, [])

  /** Leave the new chat being prepared: nothing was saved, so only its text goes. */
  const dropPending = useCallback(() => {
    if (!pendingRef.current) return
    pendingRef.current = null
    setPendingChat(null)
    setDraft(PENDING_DRAFT_KEY, '')
    changeToolSelection(PENDING_DRAFT_KEY, () => NO_TOOL_SELECTION)
  }, [setDraft, changeToolSelection])

  const selectThread = useCallback((threadId: number | null | undefined) => {
    if (selectedRef.current !== threadId) disconnectPage?.()
    dropPending()
    switchComposer(threadId)
    setListOpen(false)
    setView('chat')
  }, [disconnectPage, dropPending, switchComposer])

  const showList = useCallback((open: boolean) => {
    if (open) dropPending()
    setListOpen(open)
    setView('chat')
  }, [dropPending])

  const prepareChat = useCallback((profileId: number, userProfileId?: number | null) => {
    disconnectPage?.()
    switchComposer(null)
    setDraft(PENDING_DRAFT_KEY, '')
    changeToolSelection(PENDING_DRAFT_KEY, () => NO_TOOL_SELECTION)
    const pending: CodexChatPendingChat = { profileId, userProfileId, greeting: null, flagIds: [] }
    pendingRef.current = pending
    setPendingChat(pending)
    setListOpen(false)
    setView('chat')
    previewChatGreeting(profileId, userProfileId).then((preview) => {
      if (pendingRef.current !== pending) return
      pendingRef.current = { ...pending, userProfileId: preview.userProfileId, greeting: { index: preview.index, text: preview.text, greetings: preview.greetings, before: preview.before, after: preview.after } }
      setPendingChat(pendingRef.current)
    }).catch((error: unknown) => {
      if (pendingRef.current !== pending) return
      pendingRef.current = null
      setPendingChat(null)
      showSnackbar({ message: getErrorMessage(error, t({ ko: '채팅을 시작하지 못했어.', en: 'Could not start a chat.' })), tone: 'error' })
    })
  }, [changeToolSelection, disconnectPage, setDraft, showSnackbar, switchComposer, t])

  const reply = useCallback(async (threadId: number, rewrite?: { messageId: number; content?: string; continue?: boolean }, literalText?: string, createdThread?: CodexChatThread) => {
    const replyingTo = !rewrite && draftReplyRef.current?.threadId === threadId ? draftReplyRef.current : null
    const picked = rewrite ? [] : picksRef.current
    const chosen = !rewrite && choiceRef.current?.threadId === threadId ? choiceRef.current : null
    // Picks and answers alone make a message of their own labels, so a click can be sent as is.
    const typed = rewrite ? '' : (literalText ?? draftsRef.current[threadId] ?? '').trim() || [...picked, ...(chosen?.labels ?? [])].join(', ')
    // Referenced posts ride as link lines above the text (the model reads them with posts_read).
    const postRefs = rewrite ? [] : postRefsRef.current
    const text = postRefs.length ? [postRefs.map(postRefLine).join('\n'), typed].filter(Boolean).join('\n\n') : typed
    const attachments = rewrite ? [] : attachmentsRef.current
    const mediaAttachments = rewrite ? [] : mediaAttachmentsRef.current
    const sentAttachmentEpoch = attachmentEpoch.current
    if ((!rewrite && !text && attachments.length === 0 && mediaAttachments.length === 0) || uploadBusyRef.current) {
      return false
    }
    const cachedThread = queryClient.getQueryData<CodexChatThreadDetail>(codexChatThreadQueryKey(threadId))?.thread ?? createdThread
    const isGroup = cachedThread?.kind === 'group'
    // Only a direct chat whose profile has the page assistant on sends the connected page.
    const pageAllowed = cachedThread?.kind === 'direct' && queryClient.getQueryData<ChatProfileSummary[]>(CHAT_PROFILES_QUERY_KEY)?.find((profile) => profile.id === cachedThread?.profile_id)?.pageAssist === true
    // The chat's switched-on flags go with a new message (a rewrite replays the ones stored on the message).
    const flags = rewrite ? [] : (queryClient.getQueryData<ChatFlag[]>(CHAT_FLAGS_QUERY_KEY) ?? []).filter((flag) => readThreadFlagIds(cachedThread).includes(flag.id))
    const shownFlags = [...flags, ...picked.map(pickSnapshot), ...(chosen ? chosen.labels.map((label) => choiceSnapshot(label, { id: chosen.proposalId, question: chosen.question })) : [])]
    // The preset or tool picked for this message (a rewrite replays the message as stored; rooms take none).
    const toolSelection = rewrite || isGroup ? null : toolSelectionsRef.current[threadId] ?? null
    const toolDirective = toolSelection?.pick ?? null
    const running = streamsRef.current.get(threadId)
    if (running) {
      // In a group room the user may cut in: the server stops the room's reply when the new message arrives, so stop
      // reading the old stream and let it wind down first. Other chats' streams are not touched.
      if (!isGroup || rewrite) return false
      running.controller.abort()
      await running.settled
      if (streamsRef.current.has(threadId)) return false
    }
    let settle: () => void = () => {}
    const settled = new Promise<void>((resolve) => { settle = resolve })

    const sentThreadId = threadId
    const controller = new AbortController()
    streamsRef.current.set(sentThreadId, { controller, settled })
    const isCurrent = () => streamsRef.current.get(sentThreadId)?.controller === controller
    if (!rewrite) {
      setDraftReply(null)
      setDraft(sentThreadId, '')
      setDraftAttachments([])
      mediaAttachmentsRef.current = []
      setDraftMediaAttachments([])
      postRefsRef.current = []
      setDraftPostRefs([])
      attachmentsRef.current = []
      setPicks([])
      picksRef.current = []
      // Any message answers or sets aside the open card.
      setChoice(null)
      // A pick meant for one message goes with it; a kept one stays.
      if (toolDirective && !toolSelection?.keep) changeToolSelection(sentThreadId, (current) => ({ ...current, pick: null }))
    }
    patchLiveTurn(sentThreadId, () => ({ threadId: sentThreadId, userText: text, userRouting: replyingTo ? { replyTo: replyingTo.quote, recipients: [] } : undefined, flags: shownFlags, toolDirective: toolDirective ?? undefined, attachments, mediaAttachments, text: '', reasoning: '', toolCalls: new Map(), replies: isGroup ? [] : undefined }))
    let accepted = false

    // Preserve event order (including replacement text and member completion), but publish at most once per frame.
    let frame: number | null = null
    let pending: Array<(current: CodexChatLiveTurn | null) => CodexChatLiveTurn | null> = []
    const flush = () => {
      if (frame !== null) window.cancelAnimationFrame(frame)
      frame = null
      const changes = pending
      pending = []
      if (changes.length && isCurrent() && !controller.signal.aborted) {
        patchLiveTurn(sentThreadId, (current) => changes.reduce((value, change) => change(value), current))
      }
    }
    const updateLiveTurn = (change: (current: CodexChatLiveTurn | null) => CodexChatLiveTurn | null) => {
      pending.push(change)
      frame ??= window.requestAnimationFrame(flush)
    }
    const discard = () => {
      if (frame !== null) window.cancelAnimationFrame(frame)
      frame = null
      pending = []
    }
    controller.signal.addEventListener('abort', discard, { once: true })

    /** Group rooms: change one member's streaming reply (added if its first event comes before `speaker`). */
    const updateReply = (profileId: number, change: (reply: CodexChatLiveReply) => CodexChatLiveReply) => updateLiveTurn((current) => {
      if (!current) return current
      const replies = current.replies ?? []
      const existing = replies.find((reply) => reply.profileId === profileId)
      return {
        ...current,
        replies: existing
          ? replies.map((reply) => (reply === existing ? change(reply) : reply))
          : [...replies, change({ profileId, text: '', reasoning: '', toolCalls: new Map() })],
      }
    })
    /** Group rooms: keep only the replies of members still answering. */
    const keepSpeakers = (speakers: number[], queue: number[]) => updateLiveTurn((current) => current ? {
      ...current,
      replies: (current.replies ?? []).filter((reply) => speakers.includes(reply.profileId)),
      queue,
    } : current)

    /**
     * A stored message joins the transcript right away (group rooms: more members keep the stream going). False when
     * the chat is not loaded, so its live copy must stay.
     */
    const putMessage = (message: CodexChatMessage) => {
      let stored = false
      queryClient.setQueryData<CodexChatThreadDetail>(codexChatThreadQueryKey(sentThreadId), (current) => {
        if (!current) return current
        stored = true
        return {
          ...current,
          running: null,
          messageCount: current.messageCount === undefined ? undefined : current.messageCount + (current.messages.some((entry) => entry.id === message.id) ? 0 : 1),
          messages: current.messages.some((entry) => entry.id === message.id)
            ? current.messages.map((entry) => entry.id === message.id ? message : entry)
            : [...current.messages, message],
        }
      })
      return stored
    }

    const showUserActivity = (message: CodexChatMessage) => {
      const found = patchChatRoomLists(queryClient, sentThreadId, {
        updated_date: message.created_date,
        running: true,
        preview: {
          text: (message.display_content || message.content).replace(/\s+/g, ' ').trim(),
          role: 'user', media: Boolean(message.mediaAttachments?.length), files: Boolean(message.attachments?.length),
        },
      })
      // An existing room's title is unchanged. An unnamed/new room still needs its server-generated title.
      if (!found || !cachedThread?.title) void scheduleChatDirectoryRefresh(queryClient)
    }

    try {
      const onEvent = (event: CodexChatStreamEvent) => {
        if (!isCurrent() || controller.signal.aborted) return
        if (event.type === 'user') {
          accepted = true
          // A refetch mid-reply (a generation job, a reaction) brings the stored message in anyway; keeping the live copy
          // too would show it twice.
          if (putMessage(event.message)) updateLiveTurn((current) => current ? { ...current, userText: '', userRouting: undefined, flags: [], toolDirective: undefined, attachments: [], mediaAttachments: [] } : current)
          flush()
          showUserActivity(event.message)
        } else if (event.type === 'speaker') {
          updateReply(event.profileId, () => ({ profileId: event.profileId, text: '', reasoning: '', toolCalls: new Map() }))
          keepSpeakers(event.speakers, event.queue)
        } else if (event.type === 'queue') {
          keepSpeakers(event.speakers, event.queue)
        } else if (event.type === 'notice') {
          showSnackbar({ message: event.message })
        } else if (event.type === 'routing') {
          if (event.profileId !== undefined) updateReply(event.profileId, (reply) => ({ ...reply, routing: event.routing }))
          else updateLiveTurn((current) => current ? { ...current, routing: event.routing } : current)
        } else if (event.type === 'translating') {
          if (event.profileId !== undefined) updateReply(event.profileId, (reply) => ({ ...reply, translating: true }))
          else updateLiveTurn((current) => current ? { ...current, translating: true } : current)
        } else if (isGroup && event.type === 'done') {
          putMessage(event.message)
          // New jobs can finish while other members are still answering.
          void refetchActiveChatQuery(queryClient, codexChatThreadQueryKey(sentThreadId))
          updateLiveTurn((current) => current ? {
            ...current,
            replies: (current.replies ?? []).filter((reply) => reply.profileId !== event.message.speaker_profile_id),
            replacingMessageId: undefined,
          } : current)
        } else if ((event.type === 'delta' || event.type === 'text' || event.type === 'reasoning' || event.type === 'tool') && event.profileId !== undefined) {
          const groupEvent = event
          updateReply(event.profileId, (reply) => {
            if (groupEvent.type === 'delta') return { ...reply, text: reply.text + groupEvent.text }
            if (groupEvent.type === 'text') return { ...reply, text: groupEvent.text }
            if (groupEvent.type === 'reasoning') return { ...reply, reasoning: reply.reasoning + groupEvent.text }
            return { ...reply, toolCalls: new Map(reply.toolCalls).set(groupEvent.call.id, groupEvent.call) }
          })
        } else if (event.type === 'delta') {
          updateLiveTurn((current) => (current ? { ...current, text: current.text + event.text } : current))
        } else if (event.type === 'text') {
          updateLiveTurn((current) => (current ? { ...current, text: event.text } : current))
        } else if (event.type === 'reasoning') {
          updateLiveTurn((current) => (current ? { ...current, reasoning: current.reasoning + event.text } : current))
        } else if (event.type === 'tool') {
          updateLiveTurn((current) => {
            if (!current) return current
            const toolCalls = new Map(current.toolCalls)
            toolCalls.set(event.call.id, event.call)
            return { ...current, toolCalls }
          })
        } else if (event.type === 'card') {
          // A stored card joins the live reply as the call a thread read gives it; told again (saved), it is replaced.
          const call = chatProposalCall(event.proposal)
          if (event.profileId !== undefined) updateReply(event.profileId, (reply) => ({ ...reply, toolCalls: new Map(reply.toolCalls).set(call.id, call) }))
          else updateLiveTurn((current) => current ? { ...current, toolCalls: new Map(current.toolCalls).set(call.id, call) } : current)
        } else if (event.type === 'rewind') {
          accepted = true
          queryClient.setQueryData<CodexChatThreadDetail>(codexChatThreadQueryKey(sentThreadId), (current) => current ? {
            ...current,
            messages: event.mode === 'edit'
              ? current.messages.filter((message) => message.id <= event.message.id).map((message) => message.id === event.message.id ? event.message : message)
              : current.messages.filter((message) => message.id !== event.message.id),
          } : current)
          updateLiveTurn((current) => current ? { ...current, replacingMessageId: event.mode === 'regenerate' ? event.message.id : undefined } : current)
        } else if (event.type === 'done') {
          // An open chat shows the live reply until its refetch lands; a chat nobody has open has no such bubble, so its cached thread takes the reply now.
          if (!hasActiveChatQuery(queryClient, codexChatThreadQueryKey(sentThreadId))) putMessage(event.message)
          // Proposals are attached when the thread is read, so a reply that proposed something reloads it now.
          if (event.message.tool_calls.some((call) => call.proposal || isProposalTool(call.tool))) void refetchActiveChatQuery(queryClient, codexChatThreadQueryKey(sentThreadId))
          updateLiveTurn((current) => current ? { ...current, replacingMessageId: event.message.id, text: event.message.display_content ?? event.message.content, userText: '', userRouting: undefined, flags: [], toolDirective: undefined, attachments: [], mediaAttachments: [] } : current)
        } else if (event.type === 'error') {
          // The full text stays on the failed message (its error chip); the toast only names the reason.
          showSnackbar({ message: summarizeChatError(event.message, t), tone: 'error' })
        }
        if (event.type === 'done' || event.type === 'error' || event.type === 'rewind') flush()
      }
      if (rewrite?.continue) await streamChatContinue(sentThreadId, rewrite.messageId, onEvent, controller.signal)
      else if (rewrite) await streamChatRewrite(sentThreadId, rewrite.messageId, rewrite.content, onEvent, controller.signal)
      else await streamCodexChatMessage(sentThreadId, text, onEvent, controller.signal, attachments.map((file) => file.id), flags.map((flag) => flag.id), picked, mediaAttachments.map((item) => item.compositeHash), replyingTo?.quote.messageId, pageAllowed && !chosen?.withoutPage ? capturePage?.() : undefined, chosen ? (chosen.form ? { proposalId: chosen.proposalId, ...chosen.form } : { proposalId: chosen.proposalId, answers: chosen.labels }) : undefined, toolDirective ? toolDirectiveRequest(toolDirective) : undefined, !isGroup && chatAutoApproveOn() ? CHAT_AUTO_APPROVE_TAB : undefined)
    } catch (error) {
      if (!controller.signal.aborted) {
        showSnackbar({ message: summarizeChatError(getErrorMessage(error, t({ ko: '응답 실패', en: 'Reply failed' })), t), tone: 'error' })
        if (toolDirective && !accepted) {
          if (error instanceof ApiRequestError && error.code === TOOL_DIRECTIVE_UNAVAILABLE) {
            // The server refused the pick itself: it goes (a kept one too), and the list that offered it is read again.
            changeToolSelection(sentThreadId, (current) => ({ ...current, pick: null }))
            void queryClient.invalidateQueries({ queryKey: codexChatComposerToolsQueryKey({ threadId: sentThreadId }) })
            if (cachedThread?.profile_id != null) void queryClient.invalidateQueries({ queryKey: codexChatComposerToolsQueryKey({ profileId: cachedThread.profile_id }) })
          } else if (!toolSelection?.keep) {
            // Any other failure: a kept pick stays, one meant for a single message comes back with the text.
            changeToolSelection(sentThreadId, (current) => current.pick ? current : { ...current, pick: toolDirective })
          }
        }
        if (!accepted && !rewrite && attachmentEpoch.current === sentAttachmentEpoch) {
          if (!draftReplyRef.current) setDraftReply(replyingTo)
          setDraft(sentThreadId, (current) => current || (picked.length ? '' : typed))
          setDraftAttachments(attachments)
          attachmentsRef.current = attachments
          setDraftMediaAttachments(mediaAttachments)
          mediaAttachmentsRef.current = mediaAttachments
          setDraftPostRefs(postRefs)
          postRefsRef.current = postRefs
          setPicks(picked)
          // A form keeps its values on its own card; holding its answer here would send it with an unrelated message.
          if (chosen && !chosen.form && !choiceRef.current) setChoice(chosen)
        }
      }
    } finally {
      flush()
      controller.signal.removeEventListener('abort', discard)
      void scheduleChatDirectoryRefresh(queryClient)
      await Promise.all([
        rewrite
          ? queryClient.invalidateQueries({ queryKey: codexChatThreadQueryKey(sentThreadId), exact: true })
          : refetchActiveChatQuery(queryClient, codexChatThreadQueryKey(sentThreadId)),
        queryClient.invalidateQueries({ queryKey: codexChatMediaQueryKey(sentThreadId) }),
        queryClient.invalidateQueries({ queryKey: threadLorebooksQueryKey(sentThreadId) }),
      ])
      // A failed reply may have found the connection down, a working one may have brought it back (not awaited).
      void queryClient.invalidateQueries({ queryKey: CHAT_HEALTH_QUERY_KEY })
      if (isCurrent()) {
        streamsRef.current.delete(sentThreadId)
        patchLiveTurn(sentThreadId, () => null)
      }
      settle()
    }
    return accepted
  }, [capturePage, queryClient, showSnackbar, t, setDraftReply, setDraft, setChoice, patchLiveTurn, changeToolSelection])

  const send = useCallback(async (threadId: number, text?: string) => { await reply(threadId, undefined, text) }, [reply])

  const answerForm = useCallback(async (threadId: number, form: ChatFormCardData, action: string, values: Record<string, unknown>) => {
    setChoice({ threadId, proposalId: form.id, question: form.title, labels: chatFormAnswerLines(form, values, action).map((line) => line.name), withoutPage: false, form: { action, values } })
    await reply(threadId)
    // A send that never started (a reply still streaming, an upload in progress) leaves nothing held.
    if (choiceRef.current?.form && choiceRef.current.proposalId === form.id) setChoice(null)
  }, [reply, setChoice])

  const selectPendingGreeting = useCallback((index: number) => {
    const pending = pendingRef.current
    if (!pending?.greeting || startingRef.current || index < 0 || index >= pending.greeting.greetings.length) return
    pendingRef.current = { ...pending, greeting: { ...pending.greeting, index, text: pending.greeting.greetings[index] } }
    setPendingChat(pendingRef.current)
  }, [])

  const togglePendingFlag = useCallback((flagId: number) => {
    const pending = pendingRef.current
    if (!pending?.greeting || startingRef.current) return
    const flags = (queryClient.getQueryData<ChatFlag[]>(CHAT_FLAGS_QUERY_KEY) ?? []).filter((flag) => !flag.hidden)
    if (!flags.some((flag) => flag.id === flagId)) return
    const on = new Set(pending.flagIds)
    if (on.has(flagId)) on.delete(flagId)
    else on.add(flagId)
    pendingRef.current = { ...pending, flagIds: flags.filter((flag) => on.has(flag.id)).map((flag) => flag.id) }
    setPendingChat(pendingRef.current)
  }, [queryClient])

  const sendPending = useCallback(async (text: string) => {
    const pending = pendingRef.current
    if (!pending?.greeting || startingRef.current) return
    startingRef.current = true
    setIsStartingChat(true)
    let created: CodexChatThread
    try {
      try {
        created = await createCodexChatThread(pending.profileId, pending.userProfileId, pending.greeting.index, pending.flagIds)
      } catch (error) {
        showSnackbar({ message: getErrorMessage(error, t({ ko: '채팅을 만들지 못했어.', en: 'Could not start a chat.' })), tone: 'error' })
        return
      }
      // Loaded before the first message goes out (the opening only), as an opened chat would be: the stored messages
      // must not show next to the streamed one. The prepared chat stays on screen meanwhile.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: CODEX_CHAT_THREADS_QUERY_KEY }),
        queryClient.fetchQuery({ queryKey: codexChatThreadQueryKey(created.id), queryFn: () => getCodexChatThread(created.id, CHAT_MESSAGE_PAGE_SIZE) }).catch(() => undefined),
      ])
    } finally {
      startingRef.current = false
      setIsStartingChat(false)
    }
    const threadId = created.id
    // The new chat starts from the default appearance slot, copied on the server.
    void queryClient.invalidateQueries({ queryKey: CHAT_APPEARANCE_QUERY_KEY })
    // It offers what its profile did, so the composer keeps its tools item instead of asking again.
    const offered = queryClient.getQueryData<ChatComposerTools>(codexChatComposerToolsQueryKey({ profileId: pending.profileId }))
    if (offered) queryClient.setQueryData(codexChatComposerToolsQueryKey({ threadId: created.id }), offered)
    // The user moved on meanwhile: the saved chat keeps the message as its draft instead of pulling them back.
    if (pendingRef.current !== pending) {
      setDraft(threadId, text)
      return
    }
    // Saved: from here it is an ordinary chat, which takes over the composer's references, files and picks. A first
    // message that fails comes back as that chat's draft.
    pendingRef.current = null
    setPendingChat(null)
    setDraft(PENDING_DRAFT_KEY, '')
    // The pick made for the opening message goes to the saved chat with it.
    const pendingSelection = toolSelectionsRef.current[PENDING_DRAFT_KEY]
    if (pendingSelection) {
      changeToolSelection(threadId, () => pendingSelection)
      changeToolSelection(PENDING_DRAFT_KEY, () => NO_TOOL_SELECTION)
    }
    switchComposer(threadId, true)
    setListOpen(false)
    setView('chat')
    await reply(threadId, undefined, text, created)
  }, [changeToolSelection, queryClient, reply, setDraft, showSnackbar, switchComposer, t])
  const regenerate = useCallback((threadId: number, messageId: number) => reply(threadId, { messageId }), [reply])
  const continueReply = useCallback((threadId: number, messageId: number) => reply(threadId, { messageId, continue: true }), [reply])
  const editMessage = useCallback((threadId: number, messageId: number, content: string) => reply(threadId, { messageId, content }), [reply])

  const stop = useCallback((threadId: number) => {
    void interruptCodexChatThread(threadId).catch((error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '중단 실패', en: 'Stop failed' })), tone: 'error' }))
  }, [showSnackbar, t])

  const focusMessage = useCallback((messageId: number) => {
    setView('chat')
    setMessageFocus((current) => ({ messageId, nonce: (current?.nonce ?? 0) + 1 }))
  }, [])

  const clearMessageFocus = useCallback(() => setMessageFocus(null), [])
  const openPanel = useCallback(() => setIsPanelOpen(true), [])
  const panelCloseGuard = useRef<(() => Promise<boolean>) | null>(null)
  const registerPanelCloseGuard = useCallback((guard: () => Promise<boolean>) => {
    panelCloseGuard.current = guard
    return () => { if (panelCloseGuard.current === guard) panelCloseGuard.current = null }
  }, [])
  const closePanel = useCallback(async () => {
    if (panelCloseGuard.current && !await panelCloseGuard.current()) return false
    setIsPanelOpen(false)
    return true
  }, [])

  const api = useMemo<CodexChatApi>(() => ({
    draftReply,
    setDraftReply,
    canUse,
    isPanelOpen,
    openPanel,
    closePanel,
    registerPanelCloseGuard,
    view,
    setView,
    selectedThreadId,
    selectThread,
    settleSelection,
    listOpen,
    setListOpen: showList,
    pendingChat,
    prepareChat,
    selectPendingGreeting,
    togglePendingFlag,
    sendPending,
    isStartingChat,
    setDraft,
    keepDrafts,
    toolSelections,
    setToolPick,
    setToolKeep,
    picks,
    togglePick,
    removePick,
    choice,
    toggleChoice,
    clearChoice,
    answerForm,
    currentLiveTurn,
    currentDrafts,
    draftAttachments,
    draftMediaAttachments,
    setMediaAttachments,
    removeMediaAttachment,
    toggleMediaAttachment,
    draftPostRefs,
    togglePostReference,
    attachmentsUploading,
    addAttachments,
    removeAttachment,
    uploadAttachments,
    send,
    regenerate,
    continueReply,
    editMessage,
    stop,
    messageFocus,
    focusMessage,
    clearMessageFocus,
  }), [draftReply, setDraftReply, canUse, clearMessageFocus, closePanel, registerPanelCloseGuard, setDraft, keepDrafts, focusMessage, isPanelOpen, isStartingChat, currentLiveTurn, currentDrafts, messageFocus, openPanel, toolSelections, setToolPick, setToolKeep, picks, togglePick, removePick, choice, toggleChoice, clearChoice, answerForm, selectThread, settleSelection, selectedThreadId, listOpen, showList, send, regenerate, continueReply, editMessage, pendingChat, prepareChat, selectPendingGreeting, togglePendingFlag, sendPending, stop, view, draftAttachments, draftMediaAttachments, setMediaAttachments, removeMediaAttachment, toggleMediaAttachment, draftPostRefs, togglePostReference, attachmentsUploading, addAttachments, removeAttachment, uploadAttachments])

  const referencePanelOpen = canUse && isPanelOpen
  const referenceApi = useMemo<CodexChatReferenceApi>(() => ({ canUse, panelOpen: referencePanelOpen, openPanel, closePanel, setListOpen: showList, draftMediaAttachments, addMediaAttachments, toggleMediaAttachment, draftPostRefs, togglePostReference, draftAttachments, addAttachments, removeAttachment, focusMessage }), [canUse, referencePanelOpen, openPanel, closePanel, showList, draftMediaAttachments, addMediaAttachments, toggleMediaAttachment, draftPostRefs, togglePostReference, draftAttachments, addAttachments, removeAttachment, focusMessage])
  const panelOpenRef = useRef(referencePanelOpen)
  panelOpenRef.current = referencePanelOpen
  const menuActions = useMemo<CodexChatMenuActions>(() => ({
    canUse, openPanel, closePanel, setListOpen: showList, addMediaAttachments, toggleMediaAttachment, togglePostReference, addAttachments, removeAttachment,
    isPanelOpen: () => panelOpenRef.current,
    latest: () => ({ panelOpen: panelOpenRef.current, draftMediaAttachments: mediaAttachmentsRef.current, draftPostRefs: postRefsRef.current, draftAttachments: attachmentsRef.current }),
  }), [canUse, openPanel, closePanel, showList, addMediaAttachments, toggleMediaAttachment, togglePostReference, addAttachments, removeAttachment])

  return (
    <CodexChatContext.Provider value={api}>
      <CodexChatDraftsContext.Provider value={drafts}>
        <CodexChatReferenceContext.Provider value={referenceApi}>
          <CodexChatMenuActionsContext.Provider value={menuActions}>
            <ChatLiveStateProvider turns={liveTurns}>
              <CodexChatLiveContext.Provider value={liveTurns}>{children}</CodexChatLiveContext.Provider>
            </ChatLiveStateProvider>
          </CodexChatMenuActionsContext.Provider>
        </CodexChatReferenceContext.Provider>
      </CodexChatDraftsContext.Provider>
    </CodexChatContext.Provider>
  )
}

import { createContext, useContext } from 'react'
import type { ChatComposerToolsTarget, ChatFlagSnapshot, ChatMediaAttachment, ChatOpeningMessage, CodexChatThread, CodexChatToolCall } from '@/lib/api-codex-chat'
import type { StoredFileEntry, ChatMessageRouting, ChatReplyQuote, ChatChoiceProposal, ChatFormProposal, ChatToolDirectiveSnapshot } from '@conai/shared'

/** A post or comment put on the next message with 참조 (sent as a `post:` link line above the text). */
export type ChatPostReference = { postId: number; commentId: number | null; label: string }

/** A question card as stored (offer_choices). */
export type ChatChoiceCard = ChatChoiceProposal & { id: number }
/** An input form as stored (show_form). */
export type ChatFormCardData = ChatFormProposal & { id: number }
/** What the composer holds of a card's answer until it is sent. `form`: an input form's pressed button and values. */
export type ChatChoiceDraft = { threadId: number; proposalId: number; question: string; labels: string[]; withoutPage: boolean; form?: { action: string; values: Record<string, unknown> } }

export const CODEX_CHAT_ROUTE = '/chat'
/** The phone-width page's history entry for a chat opened from the list (useOverlayBackClose `entryName`). */
export const CHAT_THREAD_HISTORY_ENTRY = 'chat-thread'
export const CODEX_CHAT_THREADS_QUERY_KEY = ['codex-chat-threads'] as const
/** The side panel docks beside the page from this width (Tailwind `lg`); below it the panel covers the screen. */
export const CHAT_DOCK_MIN_WIDTH_PX = 1024
/** The width at this moment, for a press; what renders by it uses `useMinWidth`. */
export const isChatDockWidth = () => window.matchMedia(`(min-width: ${CHAT_DOCK_MIN_WIDTH_PX}px)`).matches

export function codexChatThreadQueryKey(threadId: number | null) {
  return ['codex-chat-thread', threadId] as const
}

export function codexChatMediaQueryKey(threadId: number | null) {
  return ['codex-chat-media', threadId] as const
}

export function codexChatHistoryQueryKey(historyId: number) {
  return ['codex-chat-history', historyId] as const
}

/** The presets and tools a chat offers for directing a message (a chat not saved yet is asked by its profile). */
export function codexChatComposerToolsQueryKey(target: ChatComposerToolsTarget) {
  return 'threadId' in target ? ['codex-chat-composer-tools', 'thread', target.threadId] as const : ['codex-chat-composer-tools', 'profile', target.profileId] as const
}

/** The preset or tool picked to direct a chat's next message; `keep` carries it over the messages that follow. */
export type ChatToolSelection = { pick: ChatToolDirectiveSnapshot | null; keep: boolean }

/** Compacting (summarizing) a chat, from the menu, /compact or the context view: the chat waits until it ends. */
export function codexChatCompactMutationKey(threadId: number | null) {
  return ['codex-chat-compact', threadId] as const
}

/** An order running on one of a chat's replies (see runChatOrder): the chat waits until it ends. */
export function codexChatOrderMutationKey(threadId: number | null) {
  return ['codex-chat-order', threadId] as const
}

export type CodexChatView = 'chat' | 'gallery' | 'context'

/** The composer text of the new chat being prepared (saved chats use their ids, which start at 1). */
export const PENDING_DRAFT_KEY = 0

/**
 * A new 1:1 chat that is not saved yet: it shows the profile's opening (history around the greeting) and is saved, with
 * that opening, when its first message is sent (so opening and leaving it leaves nothing behind). `greeting` is null
 * while it loads; `before` / `after` are the opening history around it.
 */
export type CodexChatPendingChat = {
  profileId: number
  /** Undefined until the preview says which user profile the chat takes (then a number or null). */
  userProfileId: number | null | undefined
  greeting: { index: number | null; text: string; greetings: string[]; before: ChatOpeningMessage[]; after: ChatOpeningMessage[] } | null
  flagIds: number[]
}

/**
 * The chat opened when none is chosen: the latest one in the list, leaving out rooms an automation made for itself
 * (a board call must not take over the chat) and archived chats, unless nothing else is left.
 */
export function defaultThreadId(threads: Array<{ id: number; archived?: 0 | 1; automation?: unknown }>) {
  return (threads.find((thread) => !thread.archived && !thread.automation) ?? threads.find((thread) => !thread.archived) ?? threads[0])?.id ?? null
}

export function isChatSummaryEnabled(summaryEnabled: CodexChatThread['summary_enabled'] | undefined, profileSummaryEnabled: boolean | null | undefined) {
  return summaryEnabled === null || summaryEnabled === undefined ? profileSummaryEnabled === true : summaryEnabled === 1
}

/** One group member's reply while it streams. */
export type CodexChatLiveReply = {
  routing?: ChatMessageRouting
  profileId: number
  text: string
  reasoning: string
  toolCalls: Map<string, CodexChatToolCall>
  /** The reply is written and being translated for display. */
  translating?: boolean
}

/** The turn being streamed: the thread only refetches after it ends, so the UI shows it from here meanwhile. */
export type CodexChatLiveTurn = {
  routing?: ChatMessageRouting
  userRouting?: ChatMessageRouting
  replacingMessageId?: number
  attachments: StoredFileEntry[]
  mediaAttachments: ChatMediaAttachment[]
  threadId: number
  userText: string
  /** The chat flags on for the message being sent (shown under it until it is stored). */
  flags?: ChatFlagSnapshot[]
  /** The preset or tool the message being sent tells the chat to use (shown under it until it is stored). */
  toolDirective?: ChatToolDirectiveSnapshot
  /** Direct chats: the reply so far (group rooms stream into `replies`). */
  text: string
  /** LLM chats: the model's reasoning so far (shown folded, never stored). */
  reasoning: string
  toolCalls: Map<string, CodexChatToolCall>
  /** Direct chats: the reply is written and being translated for display. */
  translating?: boolean
  /** Group rooms: members answering now, in the order they started (several when their connection allows). */
  replies?: CodexChatLiveReply[]
  /** Group rooms: who answers after them. */
  queue?: number[]
}

export interface CodexChatApi {
  draftReply: { threadId: number; quote: ChatReplyQuote } | null
  setDraftReply: (reply: { threadId: number; quote: ChatReplyQuote } | null) => void
  /** Chat is on in settings and this account may use it (admin). */
  canUse: boolean
  isPanelOpen: boolean
  openPanel: () => void
  closePanel: () => Promise<boolean>
  /** In-place editors may decline a panel close initiated outside the chat view. */
  registerPanelCloseGuard: (guard: () => Promise<boolean>) => () => void
  view: CodexChatView
  setView: (view: CodexChatView) => void
  /** `undefined` follows the latest saved chat. */
  selectedThreadId: number | null | undefined
  /** Opening a chat (or the profile picker, `null`) also leaves the chat list. */
  selectThread: (threadId: number | null | undefined) => void
  /** Fix "the latest chat" (`undefined`) to this chat, without the side effects of selecting it. */
  settleSelection: (threadId: number) => void
  /** The narrow layouts (panel, phone-width page) show the chat list instead of a chat; the selection stays. */
  listOpen: boolean
  /** Also returns from the gallery or context to the chat. */
  setListOpen: (open: boolean) => void
  /** The new chat being prepared (see CodexChatPendingChat); opening a saved chat or the list drops it. */
  pendingChat: CodexChatPendingChat | null
  /** Prepare a new chat with a profile. `userProfileId` left out: the default user profile; null: the plain user. */
  prepareChat: (profileId: number, userProfileId?: number | null) => void
  selectPendingGreeting: (index: number) => void
  togglePendingFlag: (flagId: number) => void
  /** Save the prepared chat and send its first message. */
  sendPending: (text: string) => Promise<void>
  isStartingChat: boolean
  setDraft: (threadId: number, draft: string | ((current: string) => string)) => void
  /** Forget the texts of chats not among these (deleted elsewhere). */
  keepDrafts: (threadIds: number[]) => void
  /**
   * The preset or tool picked for each chat's next message (the new chat being prepared: PENDING_DRAFT_KEY). A kept
   * pick stays after sending and over a reload; any other goes with the message.
   */
  toolSelections: Record<number, ChatToolSelection>
  setToolPick: (key: number, pick: ChatToolDirectiveSnapshot | null) => void
  setToolKeep: (key: number, keep: boolean) => void
  /** Items chosen in the status panel (`data-pick`), sent with the next message. */
  picks: string[]
  togglePick: (label: string) => void
  removePick: (label: string) => void
  /** Answers picked from the chat's open question card, sent with the next message of that chat. */
  choice: ChatChoiceDraft | null
  /** Pick or unpick one option (a single-answer card keeps only the latest). */
  toggleChoice: (threadId: number, proposal: ChatChoiceCard, label: string) => void
  clearChoice: () => void
  /** Send an input form's answer (the pressed button's event and the values) as the chat's next message. */
  answerForm: (threadId: number, form: ChatFormCardData, action: string, values: Record<string, unknown>) => Promise<void>
  /**
   * The reply streaming right now, read when needed (event handlers). Components that show it use
   * useCodexChatLiveTurn: it changes with every token, and the rest of the API must not re-render the app shell then.
   */
  currentLiveTurn: (threadId: number) => CodexChatLiveTurn | null
  currentDrafts: () => Record<number, string>
  draftAttachments: StoredFileEntry[]
  draftMediaAttachments: ChatMediaAttachment[]
  setMediaAttachments: (items: ChatMediaAttachment[]) => boolean
  removeMediaAttachment: (hash: string) => void
  /** "참조" on an image: attach it to the next message, or detach it when it already is. False when the limit refused it. */
  toggleMediaAttachment: (item: ChatMediaAttachment) => boolean
  /** Posts and comments referenced from the board (참조), sent as link lines with the next message. */
  draftPostRefs: ChatPostReference[]
  togglePostReference: (item: ChatPostReference) => void
  attachmentsUploading: boolean
  /** False when the limit refused them (the person was told). */
  addAttachments: (files: StoredFileEntry[]) => boolean
  removeAttachment: (id: string) => void
  /** Upload files as private attachments of the open chat; resolves with those now on its next message. */
  uploadAttachments: (files: File[]) => Promise<StoredFileEntry[]>
  /** Send `draft` to `threadId` and stream the reply. */
  send: (threadId: number, text?: string) => Promise<void>
  regenerate: (threadId: number, messageId: number) => Promise<boolean>
  /** Carry on the last reply where the token cap cut it. */
  continueReply: (threadId: number, messageId: number) => Promise<boolean>
  editMessage: (threadId: number, messageId: number, content: string) => Promise<boolean>
  stop: (threadId: number) => void
  /** A message the chat view should scroll to and flash (from the gallery's "go to message"). */
  messageFocus: { messageId: number; nonce: number } | null
  focusMessage: (messageId: number) => void
  /** The chat view handled `messageFocus`; drop it so a remount does not jump again. */
  clearMessageFocus: () => void
}

export const CodexChatContext = createContext<CodexChatApi | null>(null)

/**
 * The slice the transcript's thumbnails and reference chips need. Separate from `CodexChatApi` so they do not
 * re-render on every composer keystroke (the full API changes with `draft`).
 */
export type CodexChatReferenceApi = {
  canUse: boolean
  /** Chat is usable and its side panel is open (see `useChatDockedBesidePage` for "docked beside this page"). */
  panelOpen: boolean
  openPanel: () => void
  closePanel: () => Promise<boolean>
  setListOpen: (open: boolean) => void
  draftMediaAttachments: ChatMediaAttachment[]
  /** False when the limit refused them (the person was told). */
  addMediaAttachments: (items: ChatMediaAttachment[]) => boolean
  toggleMediaAttachment: (item: ChatMediaAttachment) => boolean
  draftPostRefs: ChatPostReference[]
  togglePostReference: (item: ChatPostReference) => void
  draftAttachments: StoredFileEntry[]
  addAttachments: (files: StoredFileEntry[]) => boolean
  removeAttachment: (id: string) => void
  focusMessage: (messageId: number) => void
}

export const CodexChatReferenceContext = createContext<CodexChatReferenceApi | null>(null)

/**
 * The same slice for menus and page jumps, which act on a press: `latest` reads the panel and the draft of that moment,
 * so a page that owns a menu does not re-render when they change.
 */
export type CodexChatMenuActions = Pick<CodexChatReferenceApi, 'canUse' | 'openPanel' | 'closePanel' | 'setListOpen' | 'addMediaAttachments' | 'toggleMediaAttachment' | 'togglePostReference' | 'addAttachments' | 'removeAttachment'> & {
  isPanelOpen: () => boolean
  latest: () => Pick<CodexChatReferenceApi, 'panelOpen' | 'draftMediaAttachments' | 'draftPostRefs' | 'draftAttachments'>
}

export const CodexChatMenuActionsContext = createContext<CodexChatMenuActions | null>(null)

/**
 * The composer text of each chat (chats without one are left out), on its own context: typing re-renders only what
 * shows a draft, not every useCodexChat consumer across the app.
 */
export const CodexChatDraftsContext = createContext<Record<number, string>>({})
export function useCodexChatDrafts() {
  return useContext(CodexChatDraftsContext)
}

/** The streaming replies (one per chat) on their own context: only what renders them re-renders per token. */
export const CodexChatLiveContext = createContext<Readonly<Record<number, CodexChatLiveTurn>>>({})
export function useCodexChatLiveTurn(threadId: number | null) {
  const turns = useContext(CodexChatLiveContext)
  return threadId === null ? null : turns[threadId] ?? null
}

/** Only turn/speaker transitions, never text frames; the shell and stored transcript subscribe here. */
export type CodexChatLiveState = {
  threadId: number; replacingMessageId?: number; speakerIds: string; queueIds: string
  portraitProfileId: number | null; hasText: boolean
}
export const CodexChatLiveStateContext = createContext<Readonly<Record<number, CodexChatLiveState>>>({})
export function useCodexChatLiveState() {
  return useContext(CodexChatLiveStateContext)
}

export function useCodexChatReference() {
  return useContext(CodexChatReferenceContext)
}

export function useCodexChatMenuActions() {
  return useContext(CodexChatMenuActionsContext)
}

export function useCodexChat() {
  return useContext(CodexChatContext)
}

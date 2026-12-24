import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { Suspense, lazy, useCallback, useEffect, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { MessageSquare } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { CountBadge } from '@/components/ui/count-badge'
import { LoadingState } from '@/components/ui/loading-state'
import { isOnOverlayEntry, useOverlayBackClose } from '@/components/ui/use-overlay-back-close'
import { useI18n } from '@/i18n'
import { getCodexChatDirectoryUnread } from '@/lib/api-codex-chat'
import { useMinWidth } from '@/lib/use-min-width'
import { cn } from '@/lib/utils'
import { CHAT_DOCK_MIN_WIDTH_PX, CHAT_THREAD_HISTORY_ENTRY, CODEX_CHAT_ROUTE, CODEX_CHAT_THREADS_QUERY_KEY, useCodexChat } from './codex-chat-context'
import { lockBodyScroll } from '@/lib/body-scroll-lock'
import { useStreamFallbackInterval } from '@/features/runtime-events/use-runtime-event-stream'

const DOCK_DEFAULT_WIDTH_PX = 420
const DOCK_RESIZE_MIN_PX = 360
const DOCK_RESIZE_MAX_PX = 1100
/** The page beside the panel keeps at least this much. */
const PAGE_MIN_WIDTH_PX = 480
const DOCK_RESIZE_KEY_STEP_PX = 24
const DOCK_WIDTH_STORAGE_KEY = 'conai.chat.dock-width'
/** Set on <html> while the panel is docked: fixed page controls offset themselves by it. */
const CHAT_DOCK_WIDTH_VAR = '--chat-dock-width'

const loadCodexChatView = () => import('./codex-chat-view')
const CodexChatViewLazy = lazy(async () => ({ default: (await loadCodexChatView()).CodexChatView }))

function clampDockWidth(width: number, viewportWidth: number) {
  return Math.round(Math.max(DOCK_RESIZE_MIN_PX, Math.min(width, DOCK_RESIZE_MAX_PX, viewportWidth - PAGE_MIN_WIDTH_PX)))
}

function readDockWidth() {
  try {
    const stored = Number(window.localStorage.getItem(DOCK_WIDTH_STORAGE_KEY))
    return Number.isFinite(stored) && stored > 0 ? stored : DOCK_DEFAULT_WIDTH_PX
  } catch {
    return DOCK_DEFAULT_WIDTH_PX
  }
}

function writeDockWidth(width: number) {
  try {
    window.localStorage.setItem(DOCK_WIDTH_STORAGE_KEY, String(width))
  } catch {
    // Storage blocked: the width lasts for this page only.
  }
}

/** The docked panel's width (per browser), kept within the viewport so the page beside it stays usable. */
function useDockWidth() {
  const [preferred, setPreferred] = useState(readDockWidth)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const handleResize = () => setViewportWidth(window.innerWidth)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])
  const width = clampDockWidth(preferred, viewportWidth)
  const setWidth = (next: number, persist: boolean) => {
    const clamped = clampDockWidth(next, window.innerWidth)
    setPreferred(clamped)
    if (persist) writeDockWidth(clamped)
  }
  return { width, setWidth }
}

/** Drag the panel's left edge to resize it; arrow keys step, double-click restores the default. */
function DockResizeHandle({ width, onResize }: { width: number; onResize: (width: number, persist: boolean) => void }) {
  const { t } = useI18n()
  const [dragging, setDragging] = useState(false)

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    setDragging(true)
    document.body.style.userSelect = 'none'
  }
  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (dragging) onResize(window.innerWidth - event.clientX, false)
  }
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragging) return
    setDragging(false)
    document.body.style.userSelect = ''
    onResize(window.innerWidth - event.clientX, true)
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      onResize(width + (event.key === 'ArrowLeft' ? DOCK_RESIZE_KEY_STEP_PX : -DOCK_RESIZE_KEY_STEP_PX), true)
    }
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t({ ko: '채팅 패널 폭', en: 'Chat panel width' })}
      aria-valuenow={width}
      aria-valuemin={DOCK_RESIZE_MIN_PX}
      aria-valuemax={DOCK_RESIZE_MAX_PX}
      tabIndex={0}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={() => onResize(DOCK_DEFAULT_WIDTH_PX, true)}
      onKeyDown={handleKeyDown}
      // A wide grab strip over the border; the line lights up on hover / while dragging.
      className="group absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-col-resize justify-center outline-none"
    >
      <span className={cn('h-full w-0.5 transition-colors group-hover:bg-primary/60 group-focus-visible:bg-primary', dragging && 'bg-primary')} />
    </div>
  )
}

/** Leave /chat the way the user came in, or go home when it was opened directly. */
export function useLeaveCodexChatPage() {
  const navigate = useNavigate()
  return useCallback(() => {
    const historyIndex = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (historyIndex > 0) {
      // On a phone a chat opened from the list has an entry of its own above the page's.
      navigate(isOnOverlayEntry(CHAT_THREAD_HISTORY_ENTRY) ? -2 : -1)
    } else {
      navigate('/', { replace: true })
    }
  }, [navigate])
}

/** Whether the side panel is showing, so the shell can make room for it. */
export function useCodexChatDockVisible() {
  const chat = useCodexChat()
  const location = useLocation()
  return Boolean(chat?.canUse && chat.isPanelOpen && location.pathname !== CODEX_CHAT_ROUTE)
}

/** Unread replies across the chat list (archived chats left out); 0 when this account can't use chat. */
export function useCodexChatUnreadCount() {
  const canUse = useCodexChat()?.canUse === true
  // No directory download is needed for the badge, even when SSE is unavailable.
  const refetchInterval = useStreamFallbackInterval(4000)
  const unreadQuery = useQuery({ queryKey: [...CODEX_CHAT_THREADS_QUERY_KEY, 'unread'], queryFn: getCodexChatDirectoryUnread, enabled: canUse, refetchInterval })
  if (!canUse) return 0
  return unreadQuery.data ?? 0
}

/**
 * The side-panel toggle shared by the header key and the account menu: toggles the panel; on the /chat page it
 * folds the page back into the panel. Null when this account can't use chat.
 */
export function useCodexChatPanelToggle() {
  const chat = useCodexChat()
  const location = useLocation()
  const leaveChatPage = useLeaveCodexChatPage()

  if (!chat?.canUse) {
    return null
  }

  const isChatRoute = location.pathname === CODEX_CHAT_ROUTE
  const toggle = () => {
    if (isChatRoute) {
      chat.openPanel()
      leaveChatPage()
    } else if (chat.isPanelOpen) {
      chat.closePanel()
    } else {
      chat.openPanel()
    }
  }

  return {
    isActive: isChatRoute || chat.isPanelOpen,
    toggle,
    preload: () => void loadCodexChatView(),
  }
}

/** Header key for the chat side panel. */
export function CodexChatHeaderButton() {
  const { t } = useI18n()
  const chatToggle = useCodexChatPanelToggle()
  const unreadCount = useCodexChatUnreadCount()

  if (!chatToggle) {
    return null
  }

  return (
    <IconButton
      variant="shell"
      label={unreadCount > 0 ? t({ ko: '채팅 (안 읽은 답변 {count}개)', en: 'Chat ({count} unread)' }, { count: unreadCount }) : t({ ko: '채팅', en: 'Chat' })}
      tooltipSide="bottom"
      active={chatToggle.isActive}
      onClick={chatToggle.toggle}
      onPointerEnter={chatToggle.preload}
      onFocus={chatToggle.preload}
      className="relative"
    >
      <MessageSquare />
      {/* Replies not read yet show as a dot on the key. */}
      {unreadCount > 0 ? <CountBadge corner="top-right" className="top-1.5 right-1.5" /> : null}
    </IconButton>
  )
}

/** The chat as a side panel on every page (full screen on narrow viewports). Hidden on /chat, which shows it as a page. */
export function CodexChatDock() {
  const { t } = useI18n()
  const canOpenChatPage = hasAuthPermission(useAuthStatusQuery().data?.permissionKeys, 'page.chat.view')
  const chat = useCodexChat()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const isDocked = useMinWidth(CHAT_DOCK_MIN_WIDTH_PX)
  const visible = useCodexChatDockVisible()
  const closePanel = chat?.closePanel ?? (() => {})
  const coversScreen = visible && !isDocked
  useEffect(() => {
    if (coversScreen) document.documentElement.setAttribute('data-chat-panel-fullscreen', 'true')
    else document.documentElement.removeAttribute('data-chat-panel-fullscreen')
    return () => document.documentElement.removeAttribute('data-chat-panel-fullscreen')
  }, [coversScreen])
  const { width: dockWidth, setWidth: setDockWidth } = useDockWidth()

  // Page-level floating controls (bottom-right buttons, bottom actions) read this to step aside from the docked panel.
  const isDockedOpen = visible && isDocked
  useEffect(() => {
    if (!isDockedOpen) {
      return
    }
    document.documentElement.style.setProperty(CHAT_DOCK_WIDTH_VAR, `${dockWidth}px`)
  }, [dockWidth, isDockedOpen])
  useEffect(() => {
    if (!isDockedOpen) {
      return
    }
    return () => {
      document.documentElement.style.removeProperty(CHAT_DOCK_WIDTH_VAR)
    }
  }, [isDockedOpen])

  // Full screen on a phone: browser back steps out one screen (gallery or context → chat → chat list) and then closes
  // it; a step that keeps the panel open puts the history entry back. The page behind must not scroll.
  const stepBack = () => {
    if (!chat) return
    if (chat.view !== 'chat') chat.setView('chat')
    else if (!chat.listOpen && (queryClient.getQueryData<unknown[]>(CODEX_CHAT_THREADS_QUERY_KEY)?.length ?? 0) > 0) chat.setListOpen(true)
    else if (chat.pendingChat) chat.selectThread(null)
    else chat.closePanel()
  }
  useOverlayBackClose({ open: coversScreen, onClose: stepBack })
  useEffect(() => {
    if (!coversScreen) {
      return
    }
    return lockBodyScroll()
  }, [coversScreen])

  if (!chat || !visible) {
    return null
  }

  return (
    <aside
      aria-label={t({ ko: '채팅', en: 'Chat' })}
      // The image viewer leaves keys pressed in here to the chat.
      data-chat-dock=""
      // Docked under the header's layer: header popups (queue, search, account) must open over the panel.
      className={isDocked
        ? 'fixed bottom-0 right-0 top-(--theme-shell-header-height) z-sticky flex flex-col border-l border-line bg-background'
        // eslint-disable-next-line no-restricted-syntax -- phone-width chat is a full-screen view of its own, not a dialog card
        : 'fixed inset-0 z-drawer-panel flex flex-col bg-background'}
      style={isDocked ? { width: dockWidth } : undefined}
    >
      {isDocked ? <DockResizeHandle width={dockWidth} onResize={setDockWidth} /> : null}
      <Suspense fallback={<LoadingState variant="inline" />}>
        <CodexChatViewLazy
          layout="panel"
          onClose={closePanel}
          onExpand={canOpenChatPage ? async () => {
            if (await chat.closePanel()) navigate(CODEX_CHAT_ROUTE)
          } : undefined}
        />
      </Suspense>
    </aside>
  )
}

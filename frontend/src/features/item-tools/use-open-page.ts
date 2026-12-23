import { createContext, useContext, useEffect, useRef } from 'react'
import { useLocation, useNavigate, type NavigateOptions } from 'react-router-dom'
import { isChatDockWidth, useCodexChatMenuActions } from '@/features/codex-chat/codex-chat-context'

/** Closes the image viewer. Apart from its full API, which changes with every image shown: pages that own a menu only close it. */
export const ImageViewCloseContext = createContext<(() => void) | null>(null)

/** The phone's chat panel covers the whole page; docked beside it, it stays. */
function useCloseCoveringChat() {
  const chat = useCodexChatMenuActions()
  return () => {
    if (chat?.latest().panelOpen && !isChatDockWidth()) void chat.closePanel()
  }
}

/**
 * Go to a page from a menu. What covers it (`onLeave`, the image viewer, a phone's chat panel) closes once the address
 * has really changed: most pages load on demand, and an overlay closing before that steps the history back
 * (useOverlayBackClose), which cancels the navigation. A declined unsaved-changes question leaves everything open.
 */
export function useOpenPage(onLeave?: () => void): (to: string, options?: NavigateOptions) => void {
  const navigate = useNavigate()
  const { key } = useLocation()
  const closeImageView = useContext(ImageViewCloseContext)
  const closeChat = useCloseCoveringChat()
  const leftFrom = useRef<string | null>(null)
  // The returned function can be called long after its render (a snackbar action, a job card): it leaves the page of then.
  const currentKey = useRef(key)

  useEffect(() => {
    currentKey.current = key
    if (leftFrom.current === null || leftFrom.current === key) return
    leftFrom.current = null
    onLeave?.()
    closeImageView?.()
    closeChat()
  })

  return (to, options) => {
    leftFrom.current = currentKey.current
    void navigate(to, options)
  }
}

/** Show the page that is open already: closes what covers it, without going anywhere. */
export function useShowPage(onLeave?: () => void): () => void {
  const closeImageView = useContext(ImageViewCloseContext)
  const closeChat = useCloseCoveringChat()

  return () => {
    onLeave?.()
    closeImageView?.()
    // The viewer steps the history back as it closes. The chat can take back its own entry, the one below, only after that.
    window.setTimeout(closeChat, 100)
  }
}

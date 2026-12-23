import { buildChatImageRecord, buildChatLibraryImageRecord } from './chat-image-record'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { createContext, useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useLocation } from 'react-router-dom'
import { ImageIcon, Play, Reply } from 'lucide-react'
import type { StoredFileEntry } from '@conai/shared'
import { useMediaHoverPreview } from '@/components/common/media-hover-preview'
import { SelectionBarAction } from '@/components/common/selection-action-bar'
import type { ActionMenuAction } from '@/components/ui/action-menu'
import { IconButton } from '@/components/ui/icon-button'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useImageViewModal } from '@/features/images/components/detail/image-view-modal-context'
import { useOpenPage } from '@/features/item-tools/use-open-page'
import { useI18n } from '@/i18n'
import { buildApiUrl } from '@/lib/api-url'
import { getCodexChatThreadMedia, type ChatMediaAttachment, type CodexChatMediaItem } from '@/lib/api-codex-chat'
import { useMinWidth } from '@/lib/use-min-width'
import { cn } from '@/lib/utils'
import { CHAT_DOCK_MIN_WIDTH_PX, CODEX_CHAT_ROUTE, codexChatMediaQueryKey, isChatDockWidth, useCodexChatMenuActions, useCodexChatReference, type ChatPostReference, type CodexChatMenuActions } from './codex-chat-context'

/**
 * "참조": attach a library image seen in the chat to the next message (it goes along as an app-media attachment, the
 * same thing the attach window's 라이브러리 tab produces). Pressed while it is in the draft; pressing again detaches.
 * `delivered` (see isChatResultImage): the conversation brought the image in itself, which the server takes back from a
 * reader without gallery access.
 */
export function useChatReference(compositeHash: string | null | undefined, mimeType: string | null, delivered = false) {
  const { t } = useI18n()
  const { canViewImages } = useImagePermissions()
  const chat = useCodexChatReference()
  const allowed = canViewImages || delivered
  const active = Boolean(compositeHash) && (chat?.draftMediaAttachments.some((item) => item.compositeHash === compositeHash) ?? false)
  const toggle = useCallback(() => {
    if (!allowed || !chat || !compositeHash) return
    chat.toggleMediaAttachment({ compositeHash, name: t({ ko: '참조 이미지', en: 'Referenced image' }), mimeType })
  }, [allowed, chat, compositeHash, mimeType, t])
  return { available: allowed && chat !== null && Boolean(compositeHash), active, toggle }
}

export function ChatReferenceButton({ compositeHash, mimeType, delivered, size = 'icon-sm', className, tabIndex }: {
  compositeHash: string | null | undefined; mimeType: string | null; delivered?: boolean; size?: 'icon' | 'icon-sm' | 'icon-xs'; className?: string; tabIndex?: number
}) {
  const { t } = useI18n()
  const reference = useChatReference(compositeHash, mimeType, delivered)
  if (!reference.available) return null
  return (
    <IconButton
      variant="overlay"
      size={size}
      className={className}
      tabIndex={tabIndex}
      active={reference.active}
      label={reference.active ? t({ ko: '참조 빼기', en: 'Remove reference' }) : t({ ko: '다음 메시지에 참조', en: 'Reference in next message' })}
      onClick={(event) => { event.stopPropagation(); reference.toggle() }}
    >
      <Reply />
    </IconButton>
  )
}

/** The chat panel is docked beside this page (wide viewport, not /chat), so the page can hand it images while both show. */
export function useChatDockedBesidePage() {
  const panelOpen = useCodexChatReference()?.panelOpen === true
  const { pathname } = useLocation()
  const wide = useMinWidth(CHAT_DOCK_MIN_WIDTH_PX)
  return panelOpen && wide && pathname !== CODEX_CHAT_ROUTE
}

export type ChatReferenceTarget =
  | { kind: 'files'; entries: StoredFileEntry[] }
  /** `delivered`: see useChatReference. */
  | { kind: 'media'; items: ChatMediaAttachment[]; delivered?: boolean }
  | { kind: 'post'; item: ChatPostReference }

type ChatReferenceEntry = ActionMenuAction & { label: string }

function isReferenced(target: ChatReferenceTarget, { draftAttachments, draftMediaAttachments, draftPostRefs }: ReturnType<CodexChatMenuActions['latest']>) {
  if (target.kind === 'files') return target.entries.every((entry) => draftAttachments.some((file) => file.id === entry.id))
  if (target.kind === 'media') return target.items.every(({ compositeHash }) => draftMediaAttachments.some((item) => item.compositeHash === compositeHash))
  return draftPostRefs.some((item) => item.postId === target.item.postId && item.commentId === target.item.commentId)
}

/** Outside the hook: the React Compiler skips a hook with a getter in it. */
function buildChatReferenceEntry(target: ChatReferenceTarget, { chat, panelOpenAtRender, pathname, t, showSnackbar, openPage, onAccepted }: {
  chat: CodexChatMenuActions
  panelOpenAtRender: boolean
  pathname: string
  t: ReturnType<typeof useI18n>['t']
  showSnackbar: ReturnType<typeof useSnackbar>['showSnackbar']
  openPage: ReturnType<typeof useOpenPage>
  onAccepted?: () => void
}): ChatReferenceEntry {
  // What the label said when it was last read (a menu reads it as it opens): the press does that. Null when code runs the
  // entry without showing it, which only ever adds.
  let shownActive: boolean | null = null
  /** False when the attachment limit refused it; the provider already said why. */
  const change = () => {
    const latest = chat.latest()
    if (target.kind === 'post') {
      if (isReferenced(target, latest) === (shownActive === true)) chat.togglePostReference(target.item)
      return true
    }
    if (!shownActive) return target.kind === 'media' ? chat.addMediaAttachments(target.items) : chat.addAttachments(target.entries)
    if (target.kind === 'files') target.entries.forEach((entry) => chat.removeAttachment(entry.id))
    else target.items.filter(({ compositeHash }) => latest.draftMediaAttachments.some((item) => item.compositeHash === compositeHash)).forEach(chat.toggleMediaAttachment)
    return true
  }
  return {
    key: 'chat-reference',
    icon: Reply,
    get label() {
      shownActive = isReferenced(target, chat.latest())
      return shownActive ? t({ ko: '채팅 참조 빼기', en: 'Remove chat reference' }) : t({ ko: '채팅에 참조', en: 'Reference in chat' })
    },
    onSelect: () => {
      if (!change()) return
      onAccepted?.()
      if (shownActive) return
      // Code that runs the entry (the audio workspace) may have opened the panel itself since its press: the panel of then counts.
      const panelOpen = shownActive === null ? panelOpenAtRender : chat.isPanelOpen()
      const wide = isChatDockWidth()
      if (panelOpen && wide && pathname !== CODEX_CHAT_ROUTE) return
      // The chat is on screen already, or is the phone panel right under the image viewer.
      const chatIsHere = pathname === CODEX_CHAT_ROUTE || pathname === '/wallpaper/runtime' || panelOpen
      if (wide && !chatIsHere) {
        chat.setListOpen(false)
        chat.openPanel()
        return
      }
      showSnackbar({
        message: t({ ko: '채팅에 참조했어', en: 'Referenced in chat' }),
        action: chatIsHere ? undefined : {
          label: t({ ko: '채팅 열기', en: 'Open chat' }),
          // Not the panel: on a phone it would open under the image viewer.
          onClick: () => { chat.setListOpen(false); openPage(CODEX_CHAT_ROUTE) },
        },
      })
    },
  }
}

/** Read on each render without subscribing; memoized, it would keep its first answer. */
function usePanelOpenAtRender(chat: CodexChatMenuActions | null) {
  'use no memo'
  return chat?.isPanelOpen() === true
}

/**
 * "채팅에 참조" outside the chat, as a menu entry: puts the target on the next message (a chip over the composer), or
 * takes it off again. A closed chat opens beside a wide page; on a phone, where it would cover the page, a message
 * offers it instead. The target goes to the returned function, so a list calls the hook once; null when it does not apply.
 * `onAccepted` runs unless the attachment limit refused the target. A button that stays on screen is a
 * ChatReferenceSelectionAction instead: this one does not re-render with the chat.
 */
export function useChatReferenceEntry(onLeave?: () => void) {
  return useReferenceEntry(useCodexChatMenuActions(), onLeave)
}

function useReferenceEntry(chat: CodexChatMenuActions | null, onLeave?: () => void): (target: ChatReferenceTarget, onAccepted?: () => void) => ChatReferenceEntry | null {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const { canViewImages } = useImagePermissions()
  const { pathname } = useLocation()
  const panelOpenAtRender = usePanelOpenAtRender(chat)
  const openPage = useOpenPage(onLeave)

  return (target, onAccepted) => {
    if (!chat?.canUse) return null
    if (target.kind === 'media' && ((!canViewImages && !target.delivered) || target.items.length === 0)) return null
    if (target.kind === 'files' && target.entries.length === 0) return null
    return buildChatReferenceEntry(target, { chat, panelOpenAtRender, pathname, t, showSnackbar, openPage, onAccepted })
  }
}

/** "채팅에 참조" in a selection bar: follows the chat's draft while the bar is up. `onPress` runs even when the limit refused the target. */
export function ChatReferenceSelectionAction({ target, formatLabel, onAccepted, onPress }: {
  target: ChatReferenceTarget; formatLabel?: (label: string) => string; onAccepted?: () => void; onPress?: () => void
}) {
  const chat = useCodexChatReference()
  const reference = useReferenceEntry(chat && { ...chat, isPanelOpen: () => chat.panelOpen, latest: () => chat })(target, onAccepted)
  if (!reference) return null
  const { label, onSelect } = reference
  return <SelectionBarAction icon={Reply} label={formatLabel ? formatLabel(label) : label} onClick={() => { onSelect(); onPress?.() }} />
}

/** "참조" for images outside the chat (library tiles, the image viewer): only while the docked chat is beside them. */
export function ChatDockReferenceButton(props: Parameters<typeof ChatReferenceButton>[0]) {
  return useChatDockedBesidePage() ? <ChatReferenceButton {...props} /> : null
}

const LONG_PRESS_DELAY_MS = 450
const LONG_PRESS_MOVE_TOLERANCE_PX = 10
/** The click a browser fires after lifting a long-pressed finger must not also open the lightbox. */
const LONG_PRESS_CLICK_SUPPRESS_MS = 450

/** Only the chat gallery opts shared list cells into the chat's hover/long-press action wrapper. */
export const ChatImageListActionsContext = createContext(false)

/**
 * Hover (or keyboard focus) on a thumbnail slides its actions in over the image's corner; nothing shows at rest so
 * the picture stays clean. Touch has no hover: a still finger held on the thumbnail pins the actions in place (same
 * rules as long-press selection in the image list) until a tap elsewhere or a scroll; the lightbox toolbar has them too.
 */
export function ChatThumbOverlay({ children, actions, className, actionsClassName }: { children: ReactNode; actions: ReactNode; className?: string; actionsClassName?: string }) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [pinned, setPinned] = useState(false)
  const pressRef = useRef<{ pointerId: number; x: number; y: number; timer: number } | null>(null)
  const suppressClickUntilRef = useRef(0)

  const cancelPress = useCallback(() => {
    if (pressRef.current) {
      window.clearTimeout(pressRef.current.timer)
      pressRef.current = null
    }
  }, [])

  const pin = useCallback(() => {
    cancelPress()
    suppressClickUntilRef.current = Number.POSITIVE_INFINITY
    navigator.vibrate?.(12)
    setPinned(true)
  }, [cancelPress])

  useEffect(() => cancelPress, [cancelPress])

  useEffect(() => {
    if (!pinned) return
    const unpin = () => setPinned(false)
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current
      if (root && event.target instanceof Node && root.contains(event.target)) return
      unpin()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('scroll', unpin, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('scroll', unpin, true)
    }
  }, [pinned])

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    cancelPress()
    if (event.pointerType !== 'touch' || !event.isPrimary) return
    pressRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, timer: window.setTimeout(pin, LONG_PRESS_DELAY_MS) }
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const press = pressRef.current
    if (press && press.pointerId === event.pointerId && Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_MOVE_TOLERANCE_PX) {
      cancelPress()
    }
  }
  // Lifting (or the browser taking the gesture for a scroll) ends the press; after a fired one the ghost click is eaten.
  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pressRef.current?.pointerId === event.pointerId) cancelPress()
    if (suppressClickUntilRef.current === Number.POSITIVE_INFINITY) suppressClickUntilRef.current = performance.now() + LONG_PRESS_CLICK_SUPPRESS_MS
  }
  // Android raises the context menu around the same delay; treat it as the long-press itself.
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!pressRef.current && !pinned) return
    event.preventDefault()
    if (pressRef.current) pin()
  }
  const onClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (performance.now() >= suppressClickUntilRef.current) return
    suppressClickUntilRef.current = 0
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div
      ref={rootRef}
      className={cn('group/thumb relative select-none [-webkit-touch-callout:none]', className)}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onContextMenu={onContextMenu}
      onClickCapture={onClickCapture}
    >
      {children}
      <div className={cn(
        'pointer-events-none absolute right-1 top-1 flex translate-y-1 scale-95 gap-1 opacity-0 transition duration-200 ease-out group-hover/thumb:pointer-events-auto group-hover/thumb:translate-y-0 group-hover/thumb:scale-100 group-hover/thumb:opacity-100 group-focus-within/thumb:pointer-events-auto group-focus-within/thumb:translate-y-0 group-focus-within/thumb:scale-100 group-focus-within/thumb:opacity-100 motion-reduce:transition-none',
        pinned && 'pointer-events-auto translate-y-0 scale-100 opacity-100',
        actionsClassName,
      )}>
        {actions}
      </div>
    </div>
  )
}

const REFERENCE_CHIP_LIMIT = 5

function ChatReferenceChip({ item, sourceMessageId, media }: { item: ChatMediaAttachment; sourceMessageId: number | undefined; media?: CodexChatMediaItem }) {
  const { t } = useI18n()
  const { canViewImages } = useImagePermissions()
  const chat = useCodexChatReference()
  const viewer = useImageViewModal()
  const isVideo = item.mimeType?.startsWith('video/') === true
  // Readers with gallery access use the library; the others open it through the chat's own by-hash routes.
  const image = canViewImages || media?.resultMediaUrl ? buildChatImageRecord(item.compositeHash, undefined, media) : buildChatLibraryImageRecord(item.compositeHash, item.mimeType)
  // The library thumbnail by hash: the record's history route only appears once the thread's media map arrives, so it would load twice.
  const thumbnailUrl = canViewImages && !media?.resultMediaUrl ? buildApiUrl(`/api/images/${encodeURIComponent(item.compositeHash)}/thumbnail`) : image.thumbnail_url ?? ''
  const fileUrl = image.image_url ?? ''
  // A video without its poster yet answers with the video itself, which <img> cannot draw; the icon stands in until a later mount.
  const [thumbnailFailed, setThumbnailFailed] = useState(false)
  const hoverPreview = useMediaHoverPreview({ src: thumbnailUrl, fullSrc: isVideo ? null : fileUrl, videoSrc: isVideo ? fileUrl : null, caption: item.name })
  const canJump = sourceMessageId !== undefined && chat !== null
  const open = () => {
    if (canJump) chat.focusMessage(sourceMessageId)
    else viewer?.openImageView({ compositeHash: item.compositeHash, sourceItems: [image] })
  }
  return (
    <>
      <IconButton
        variant="subtle"
        size="icon-sm"
        className="relative overflow-hidden"
        label={canJump
          ? t({ ko: '참조 이미지: 이 이미지가 나온 메시지로 이동', en: 'Referenced image: go to the message with this image' })
          : t({ ko: '참조 이미지: {name}', en: 'Referenced image: {name}' }, { name: item.name })}
        disabled={!canJump && !viewer}
        onClick={open}
        {...hoverPreview.triggerProps}
      >
        {!thumbnailFailed
          ? <img src={thumbnailUrl} alt="" loading="lazy" draggable={false} className="size-full object-cover" onError={() => setThumbnailFailed(true)} />
          : <ImageIcon className="size-3.5 shrink-0" />}
        {isVideo ? <span className="absolute bottom-0.5 right-0.5 rounded-sm bg-backdrop/50"><Play className="size-2.5 fill-white text-white" /></span> : null}
      </IconButton>
      {hoverPreview.preview}
    </>
  )
}

/**
 * App media sent with a message, as small fixed-size crops (the full pictures already sit in the transcript): clicking
 * one jumps to the reply the image first appeared in, or opens the image when it was picked from the library; hovering
 * shows it whole.
 */
export function ChatReferenceChips({ items = [], threadId }: { items?: ChatMediaAttachment[]; threadId: number | null }) {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const mediaQuery = useQuery({
    queryKey: codexChatMediaQueryKey(threadId),
    queryFn: () => getCodexChatThreadMedia(threadId as number),
    enabled: threadId !== null && items.length > 0,
    staleTime: 30_000,
  })
  if (!items.length) return null
  const messageIdByHash = new Map((mediaQuery.data ?? []).map((media) => [media.compositeHash, media.messageId]))
  // One row of fixed cells; past the limit the last cell becomes "+N" and opens the rest.
  const collapsed = !expanded && items.length > REFERENCE_CHIP_LIMIT
  const shown = collapsed ? items.slice(0, REFERENCE_CHIP_LIMIT - 1) : items
  return (
    <div className="mt-1 flex flex-wrap justify-end gap-1">
      {shown.map((item) => <ChatReferenceChip key={item.compositeHash} item={item} sourceMessageId={messageIdByHash.get(item.compositeHash)} media={mediaQuery.data?.find((media) => media.compositeHash === item.compositeHash)} />)}
      {collapsed ? (
        <IconButton variant="subtle" size="icon-sm" label={t({ ko: '참조 이미지 {count}개 더 보기', en: 'Show {count} more referenced images' }, { count: items.length - shown.length })} onClick={() => setExpanded(true)}>
          <span className="text-xs tabular-nums">+{items.length - shown.length}</span>
        </IconButton>
      ) : null}
    </div>
  )
}

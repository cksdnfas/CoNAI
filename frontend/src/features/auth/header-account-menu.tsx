import { useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { CircleUserRound, Command, Languages, LogIn, LogOut, MessageSquare, Search, Settings, UserRound, type LucideIcon } from 'lucide-react'
import { openCommandPalette } from '@/components/layout/command-palette-launcher'
import { useLocation, useNavigate } from 'react-router-dom'
import { AnchoredPopup, anchoredPopupBodyClassName } from '@/components/ui/anchored-popup'
import { Button } from '@/components/ui/button'
import { CountBadge } from '@/components/ui/count-badge'
import { IconButton } from '@/components/ui/icon-button'
import { Separator } from '@/components/ui/separator'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Tip } from '@/components/ui/tooltip'
import { useCodexChatPanelToggle, useCodexChatUnreadCount } from '@/features/codex-chat/codex-chat-shell'
import { CHAT_WORKSPACE_PATHS } from '@/features/codex-chat/chat-admin-location'
import { UnreadCount } from '@/features/codex-chat/chat-unread-count'
import { useHomeSearchToggle } from '@/features/home/components/home-search-ui'
import { useOpenPage } from '@/features/item-tools/use-open-page'
import { useConfirmedExit } from '@/features/settings/use-unsaved-settings-guard'
import { useI18n } from '@/i18n'
import { logoutLocalAccount } from '@/lib/api-auth'
import { formatShortcut } from '@/lib/keyboard-shortcut'
import { hasAuthPermission } from './auth-permissions'
import { LanguageTabs } from './language-switch'
import { AUTH_STATUS_QUERY_KEY, replaceAuthSession, useAuthStatusQuery } from './use-auth-status-query'

type HeaderAccountMenuProps = {
  /** Narrow headers fold the search key into this menu. */
  foldedSearch?: boolean
  /** Narrow headers fold the chat side-panel key into this menu. */
  foldedChat?: boolean
}

/**
 * The header account key and its popup: who is signed in and the language, the way to Settings (the gear is app
 * settings only) and to the chat's 내 설정, the header keys folded on narrow screens, then sign-in or sign-out.
 */
export function HeaderAccountMenu({ foldedSearch = false, foldedChat = false }: HeaderAccountMenuProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const { confirmExit, exitTo } = useConfirmedExit()
  const queryClient = useQueryClient()
  const { showSnackbar, closeSnackbar } = useSnackbar()
  const { t } = useI18n()
  const authStatusQuery = useAuthStatusQuery()
  const searchToggle = useHomeSearchToggle()
  const chatToggle = useCodexChatPanelToggle()
  const unreadCount = useCodexChatUnreadCount()
  const [isOpen, setIsOpen] = useState(false)
  const [isLanguageOpen, setIsLanguageOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const authStatus = authStatusQuery.data ?? null
  const isSignedIn = authStatus?.hasCredentials === true && authStatus?.authenticated === true && Boolean(authStatus.username)
  const isAnonymousSession = authStatus?.hasCredentials === true && authStatus?.authenticated !== true

  const accountTypeLabel = useMemo(() => {
    if (authStatus?.accountType === 'admin') {
      return t({ ko: '관리자', en: 'Admin' })
    }
    if (authStatus?.accountType === 'guest') {
      return t({ ko: '게스트', en: 'Guest' })
    }
    return t({ ko: '계정', en: 'Account' })
  }, [authStatus?.accountType, t])

  const closeMenu = () => {
    setIsOpen(false)
    setIsLanguageOpen(false)
  }

  // Leaves the popup open until the page is there: closing it first steps the history back and cancels a page that still loads.
  const openPage = useOpenPage(closeMenu)

  const logoutMutation = useMutation({
    mutationFn: logoutLocalAccount,
    onSuccess: async () => {
      await replaceAuthSession(queryClient, {
        hasCredentials: true,
        authenticated: false,
        username: null,
        accountId: null,
        accountType: null,
        isAdmin: false,
        groupKeys: ['anonymous'],
        permissionKeys: [],
      })
      // The server's anonymous permissions follow in the background; leaving the page does not wait for them.
      void queryClient.invalidateQueries({ queryKey: AUTH_STATUS_QUERY_KEY })
      closeMenu()
      closeSnackbar()
      showSnackbar({ message: t('headerAccountMenu.signedOut'), tone: 'info' })
      // Leave before the route guards hear of the sign-out, or they redirect to /login?next= or /access instead.
      exitTo('/login', () => void navigate('/login', { replace: true, flushSync: true }))
    },
    onError: (error) => {
      showSnackbar({
        message: error instanceof Error ? error.message : t('headerAccountMenu.signOutFailed'),
        tone: 'error',
      })
    },
  })

  // Asked before the request: once the server has signed out, staying on the draft is no longer possible.
  const signOut = async () => {
    if (await confirmExit(location, '/login')) logoutMutation.mutate()
  }

  if (!authStatus) {
    return null
  }

  const showSearch = foldedSearch
  const menuChat = foldedChat ? chatToggle : null
  // The folded chat key hands its unread dot to this key.
  const hasUnreadChat = menuChat !== null && unreadCount > 0
  // 설정 is the administrators' shared settings; 내 설정 is the chat's screen for the account's own personas and flags.
  const canOpenSettings = hasAuthPermission(authStatus.permissionKeys, 'page.settings.view')
  const canOpenMine = isSignedIn && hasAuthPermission(authStatus.permissionKeys, 'page.chat.view')

  const runAndClose = (action: () => void) => {
    closeMenu()
    action()
  }

  return (
    <div ref={containerRef} className="relative">
      <IconButton
        variant="shell"
        onClick={() => (isOpen ? closeMenu() : setIsOpen(true))}
        data-state={isOpen ? 'open' : 'closed'}
        label={t('headerAccountMenu.accountMenu')}
        tooltipSide="bottom"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        className="relative"
      >
        <CircleUserRound className="h-4 w-4" />
        {hasUnreadChat ? <CountBadge corner="top-right" className="top-1.5 right-1.5" /> : null}
      </IconButton>

      <AnchoredPopup open={isOpen} anchorRef={containerRef} onClose={closeMenu} align="end" side="bottom" closeOnBack>
        <div className={`w-[248px] space-y-2 ${anchoredPopupBodyClassName}`} role="menu" aria-label={t('headerAccountMenu.accountMenu')}>
          <div className="flex items-center gap-2.5">
            {isSignedIn ? (
              <Tip content={accountTypeLabel}>
                <span role="img" aria-label={accountTypeLabel} className="grid size-8 shrink-0 place-items-center rounded-full bg-primary/12 text-sm font-semibold text-primary-text">
                  {authStatus.username?.charAt(0).toUpperCase()}
                </span>
              </Tip>
            ) : (
              <span className="grid size-8 shrink-0 place-items-center rounded-full bg-fill text-muted-foreground" aria-hidden="true">
                <CircleUserRound className="h-4 w-4" />
              </span>
            )}
            <div className="min-w-0 flex-1 leading-tight">
              {isSignedIn ? (
                <div className="truncate text-sm font-semibold text-foreground">{authStatus.username}</div>
              ) : (
                <div className="text-sm text-muted-foreground">
                  {isAnonymousSession ? t({ ko: '로그인하지 않음', en: 'Not signed in' }) : accountTypeLabel}
                </div>
              )}
            </div>
            <IconButton
              size="icon-sm"
              variant="ghost"
              label={t({ ko: '표시 언어', en: 'Display language' })}
              active={isLanguageOpen}
              onClick={() => setIsLanguageOpen((current) => !current)}
            >
              <Languages />
            </IconButton>
          </div>

          {isLanguageOpen ? <div className="pb-1 pl-10.5"><LanguageTabs /></div> : null}

          {canOpenSettings || canOpenMine ? <Separator /> : null}

          {canOpenSettings ? <MenuRow icon={Settings} label={t({ ko: '설정', en: 'Settings' })} onClick={() => openPage('/settings')} /> : null}

          {canOpenMine ? <MenuRow icon={UserRound} label={t({ ko: '내 설정', en: 'My settings' })} onClick={() => openPage(CHAT_WORKSPACE_PATHS.mine)} /> : null}

          {showSearch || menuChat || canOpenSettings || canOpenMine ? <Separator /> : null}

          {showSearch ? (
            <MenuRow
              icon={Search}
              label={t({ ko: '검색', en: 'Search' })}
              onClick={() => runAndClose(searchToggle.toggle)}
              end={searchToggle.appliedChipCount > 0 ? t({ ko: '필터 {count}', en: '{count} filters' }, { count: searchToggle.appliedChipCount }) : null}
            />
          ) : null}

          {menuChat ? (
            <MenuRow
              icon={MessageSquare}
              label={t({ ko: '채팅', en: 'Chat' })}
              onClick={() => runAndClose(menuChat.toggle)}
              onPointerEnter={menuChat.preload}
              end={unreadCount > 0 ? <UnreadCount count={unreadCount} /> : null}
            />
          ) : null}

          {/* Always reachable from the account menu (with shortcut hint on desktop, and grouped with folded keys on phones). */}
          <MenuRow
            icon={Command}
            label={t({ ko: '빠른 실행', en: 'Command palette' })}
            end={foldedChat ? undefined : <span className="font-mono text-2xs">{formatShortcut('Mod+K')}</span>}
            onClick={() => runAndClose(openCommandPalette)}
          />

          {isAnonymousSession || isSignedIn ? <Separator /> : null}

          {isAnonymousSession ? (
            <MenuRow
              icon={LogIn}
              label={t('loginPage.signIn')}
              onClick={() => openPage(`/login?next=${encodeURIComponent(`${location.pathname}${location.search}`)}`)}
            />
          ) : null}

          {isSignedIn ? (
            <MenuRow
              icon={LogOut}
              label={logoutMutation.isPending ? t('headerAccountMenu.signingOut') : t('headerAccountMenu.signOut')}
              disabled={logoutMutation.isPending}
              onClick={() => void signOut()}
            />
          ) : null}
        </div>
      </AnchoredPopup>
    </div>
  )
}

/** One labelled action row; touch has no tooltips, so folded keys get words here. */
function MenuRow({ icon: Icon, label, end, disabled, onClick, onPointerEnter }: {
  icon: LucideIcon
  label: string
  end?: ReactNode
  disabled?: boolean
  onClick: () => void
  onPointerEnter?: () => void
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      role="menuitem"
      className="w-full justify-start"
      disabled={disabled}
      onClick={onClick}
      onPointerEnter={onPointerEnter}
    >
      <Icon className="h-4 w-4" />
      {label}
      {end ? <span className="ml-auto inline-flex items-center gap-1.5 text-xs font-normal tabular-nums text-muted-foreground">{end}</span> : null}
    </Button>
  )
}

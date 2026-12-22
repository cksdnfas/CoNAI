import { PageSettingsProvider } from '@/features/settings/page-settings-provider'
import { UnsavedSettingsGuardProvider } from '@/features/settings/use-unsaved-settings-guard'
import { PageSettingsButton } from '@/features/settings/page-settings-button'
import { Suspense, lazy, useEffect, useState } from 'react'
import { NavLink, Outlet, ScrollRestoration, useLocation } from 'react-router-dom'
import { chatPageActionAllowed } from '@conai/shared'
import { prefetchAppRoute } from '@/app/lazy-routes'
import { HomeSearchProvider } from '@/features/home/home-search-context'
import { HomeSearchDrawer, HomeSearchHeaderBox } from '@/features/home/components/home-search-ui'
import { HeaderAccountMenu } from '@/features/auth/header-account-menu'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useChatGenerationNotifications } from '@/features/runtime-events/use-chat-generation-notifications'
import { CodexChatProvider } from '@/features/codex-chat/codex-chat-provider'
import { ChatPageProvider, useChatPage } from '@/features/codex-chat/chat-page-context'
import { CodexChatDock, CodexChatHeaderButton, useCodexChatDockVisible } from '@/features/codex-chat/codex-chat-shell'
import { ImageViewModalProvider } from '@/features/images/components/detail/image-view-modal-provider'
import { ItemTransferProvider } from '@/features/item-tools/item-transfer-provider'
import { MediaTagJobResume } from '@/features/item-tools/media-tag-job'
import { useAudioPlayerKey } from '@/features/audio/audio-player'
import { isFileTrackKey, useAudioQueue } from '@/features/files/audio-queue'
import { registerTranslationCatalog, useI18n } from '@/i18n'
import { APP_BRAND_TOOLTIP, APP_ICON_SRC, APP_NAME } from '@/lib/app-metadata'
import { cn } from '@/lib/utils'
import { useGlobalAppearanceSettingsQuery } from '@/lib/use-global-appearance-settings'
import { useMinWidth } from '@/lib/use-min-width'
import { Tip } from '@/components/ui/tooltip'
import { AppBottomNav } from './app-bottom-nav'
import { AppNavGroupMenu } from './app-nav-menu'
import { isNavLinkCurrent, useAppNavigation } from './app-navigation'
import { CommandPaletteLauncher } from './command-palette-launcher'

const GenerationQueueHeaderWidgetLazy = lazy(async () => {
  const [module, imageGenerationCatalog] = await Promise.all([
    import('@/features/image-generation/components/generation-queue-header-widget'),
    import('@/i18n/resources/image-generation').then((catalogModule) => catalogModule.imageGenerationCatalog),
  ])
  registerTranslationCatalog(imageGenerationCatalog)
  return { default: module.GenerationQueueHeaderWidget }
})

/** Below Tailwind `sm` the search and chat keys fold into the account menu so the page keys get the room. */
const FULL_HEADER_MIN_WIDTH_PX = 640

/**
 * Address parameters that open a modal over the page (`profile`, `lorebook`) or jump within it (`group`, `setting`)
 * do not change which page is scrolled, so the scroll position survives them instead of resetting to the top.
 */
const OVERLAY_SEARCH_PARAMS = ['profile', 'lorebook', 'group', 'setting'] as const
function scrollRestorationKey(location: { pathname: string; search: string }) {
  const params = new URLSearchParams(location.search)
  for (const key of OVERLAY_SEARCH_PARAMS) params.delete(key)
  const query = params.toString()
  return query ? `${location.pathname}?${query}` : location.pathname
}

const AudioLibraryPlayerBarLazy = lazy(async () => ({ default: (await import('@/features/files/audio-library-player-bar')).AudioLibraryPlayerBar }))

/** The files page's track keeps playing across pages; the bar (and its code) only while one is loaded. */
function GlobalAudioPlayerBar() {
  const { track } = useAudioQueue()
  const key = useAudioPlayerKey()
  if (!track || !isFileTrackKey(key)) return null
  return (
    <Suspense fallback={null}>
      <AudioLibraryPlayerBarLazy track={track} />
    </Suspense>
  )
}

const SendItemPageActionLazy = lazy(async () => ({ default: (await import('@/features/item-tools/send-item-page-action')).SendItemPageAction }))

/** Loaded only while a chat is linked to a page that shows items. */
function DeferredSendItemPageAction() {
  const linked = useChatPage()?.enabled === true
  const { pathname } = useLocation()
  if (!linked || !chatPageActionAllowed(pathname, 'page.send_item')) return null
  return (
    <Suspense fallback={null}>
      <SendItemPageActionLazy />
    </Suspense>
  )
}

function DeferredGenerationQueueHeaderWidget() {
  const [shouldRender, setShouldRender] = useState(false)

  useEffect(() => {
    const timerId = window.setTimeout(() => setShouldRender(true), 350)
    return () => window.clearTimeout(timerId)
  }, [])

  if (!shouldRender) {
    return null
  }

  return (
    <Suspense fallback={null}>
      <GenerationQueueHeaderWidgetLazy />
    </Suspense>
  )
}

export function AppShell() {
  return (
    <HomeSearchProvider>
      <UnsavedSettingsGuardProvider><PageSettingsProvider>
      <ChatPageProvider>
        <CodexChatProvider>
          {/* Inside the chat: the viewer's "참조" button and its room for the docked panel read the chat state. */}
          {/* Around the viewer, which renders beside its children: its ⋯ menu saves and edits through this. */}
          <ItemTransferProvider>
            <ImageViewModalProvider>
              <AppShellLayout />
            </ImageViewModalProvider>
          </ItemTransferProvider>
        </CodexChatProvider>
      </ChatPageProvider>
      </PageSettingsProvider></UnsavedSettingsGuardProvider>
    </HomeSearchProvider>
  )
}

/**
 * The shell: header (logo, pinned pages and grouped menus from md, right-side tools), the page, the chat dock and, on
 * phones, the bottom tabs.
 */
function AppShellLayout() {
  useChatGenerationNotifications()
  const location = useLocation()
  const { t } = useI18n()
  const authStatusQuery = useAuthStatusQuery()
  const appearanceQuery = useGlobalAppearanceSettingsQuery()
  const { items: headerNavigation, pinned, groups } = useAppNavigation()
  const isAnonymousSession = authStatusQuery.data?.hasCredentials === true && authStatusQuery.data?.authenticated !== true
  // The overview of every page: the logo here, 전체 in the phone's bottom tabs.
  const logoTarget = '/access'
  const shouldShowGenerationQueueWidget = headerNavigation.queue !== false && (authStatusQuery.data?.hasCredentials !== true || authStatusQuery.data?.authenticated === true)
  const shouldShowHeaderSearch = headerNavigation.search !== false && !isAnonymousSession
  const shouldShowAccountMenu = headerNavigation.account !== false
  // With the account menu hidden by settings there is nowhere to fold into, so the keys stay out.
  const shouldFoldKeysIntoAccountMenu = !useMinWidth(FULL_HEADER_MIN_WIDTH_PX) && shouldShowAccountMenu
  const shouldUseGlobalScrollRestoration = location.pathname !== '/' && !location.pathname.startsWith('/groups')
  const isCodexChatDockVisible = useCodexChatDockVisible()

  return (
    // dvh, not vh: on phones 100vh also counts the browser toolbars, so full-height pages (the chat) would scroll by that much.
    <div className="min-h-dvh bg-background text-foreground">
      <a
        href="#app-main-content"
        onClick={(event) => {
          // The hash belongs to the router. Move focus without navigating away from the current draft.
          event.preventDefault()
          document.getElementById('app-main-content')?.focus()
        }}
        className="fixed top-0 left-2 z-toast -translate-y-full rounded-sm bg-surface-high px-3 py-2 text-sm font-medium text-foreground focus:translate-y-2 focus:shadow-elevation-2 focus:outline-none focus-visible:ring-3 focus-visible:ring-ring/40"
      >
        {t({ ko: '본문으로 건너뛰기', en: 'Skip to main content' })}
      </a>
      <header className="theme-shell-header fixed inset-x-0 top-0 z-header">
        <div className="theme-shell-inner mx-auto flex w-full max-w-[1680px] items-center gap-3 sm:gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-3 lg:gap-6">
            <Tip content={APP_BRAND_TOOLTIP} side="bottom" align="start">
              <NavLink
                to={logoTarget}
                className="flex shrink-0 items-center gap-3 rounded-sm outline-none transition-opacity hover:opacity-90 focus-visible:ring-3 focus-visible:ring-ring/40"
                aria-label={t('appShell.availablePages')}
                onMouseEnter={() => prefetchAppRoute(logoTarget)}
                onFocus={() => prefetchAppRoute(logoTarget)}
              >
                <img
                  src={appearanceQuery.data?.appIconDataUrl || APP_ICON_SRC}
                  alt=""
                  className="size-8 shrink-0 rounded-sm object-contain"
                  draggable={false}
                  onError={(event) => {
                    if (event.currentTarget.getAttribute('src') !== APP_ICON_SRC) event.currentTarget.src = APP_ICON_SRC
                  }}
                />
                <span className="text-lg font-semibold tracking-tighter text-foreground md:hidden lg:inline">{APP_NAME}</span>
              </NavLink>
            </Tip>

            {/* From md: the pinned pages, then the grouped menus. Phones use the bottom tabs instead. */}
            <nav className="scroll-x theme-nav-scroll -m-1 hidden min-w-0 flex-1 p-1 md:block" aria-label={t('appShell.mainPageNavigation')}>
              <div className="flex w-max items-center gap-0.5">
                {pinned.map((link) => {
                  const { key, to, label, icon: Icon } = link
                  // Resolved here (not via NavLink's render props) so the Tip trigger can merge a plain className.
                  const isActive = isNavLinkCurrent(link, location.pathname)
                  return (
                    <Tip key={key} content={label} side="bottom">
                      <NavLink
                        to={to}
                        end={to === '/'}
                        onMouseEnter={() => prefetchAppRoute(to)}
                        onFocus={() => prefetchAppRoute(to)}
                        className={cn(
                          // Icon and name from xl; narrower, only the current page keeps its name.
                          'inline-flex h-9 min-w-9 shrink-0 items-center justify-center gap-2 rounded-sm px-2.5 text-sm text-muted-foreground transition-colors duration-200 outline-none select-none hover:bg-fill hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/40',
                          isActive && 'bg-primary/12 font-semibold text-primary-text hover:bg-primary/16 hover:text-primary-text',
                        )}
                      >
                        <Icon className="size-4 shrink-0" />
                        <span className={cn('sr-only xl:not-sr-only xl:whitespace-nowrap', isActive && 'md:not-sr-only md:whitespace-nowrap')}>{label}</span>
                      </NavLink>
                    </Tip>
                  )
                })}
                {pinned.length && groups.length ? <span className="mx-1.5 h-5 w-px shrink-0 bg-line" aria-hidden /> : null}
                {groups.map((group) => <AppNavGroupMenu key={group.id} group={group} />)}
              </div>
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2 lg:gap-4">
            <PageSettingsButton />
            {shouldShowGenerationQueueWidget ? <DeferredGenerationQueueHeaderWidget /> : null}
            <HomeSearchHeaderBox active={shouldShowHeaderSearch && !shouldFoldKeysIntoAccountMenu} />
            {shouldFoldKeysIntoAccountMenu ? null : <CodexChatHeaderButton />}
            {shouldShowAccountMenu ? (
              <HeaderAccountMenu foldedSearch={shouldFoldKeysIntoAccountMenu && shouldShowHeaderSearch} foldedChat={shouldFoldKeysIntoAccountMenu} />
            ) : null}
          </div>
        </div>
      </header>

      {/* The docked chat panel takes the right edge from lg up; the page keeps the rest. */}
      <div className={cn(isCodexChatDockVisible && 'lg:pr-(--chat-dock-width)')}>
        <main id="app-main-content" tabIndex={-1} className="theme-shell-main mx-auto w-full max-w-[1680px] outline-none">
          <Outlet />
        </main>
      </div>
      <CodexChatDock />
      <GlobalAudioPlayerBar />
      <AppBottomNav pinned={pinned} />

      <HomeSearchDrawer active={shouldShowHeaderSearch} />
      <CommandPaletteLauncher />
      <MediaTagJobResume />
      <DeferredSendItemPageAction />
      {shouldUseGlobalScrollRestoration ? <ScrollRestoration getKey={scrollRestorationKey} /> : null}
    </div>
  )
}

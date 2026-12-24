import { Suspense, lazy, useEffect, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { useHeaderKeys } from '@/components/layout/app-navigation'
import { CountBadge } from '@/components/ui/count-badge'
import { IconButton } from '@/components/ui/icon-button'
import { useHomeSearch } from '@/features/home/home-search-context'
import { registerTranslationCatalog, useI18n } from '@/i18n'

type HomeSearchDrawerContentModule = typeof import('./home-search-drawer-content')
type HomeSearchDrawerContentComponent = HomeSearchDrawerContentModule['HomeSearchDrawerContent']
type IdlePreloadWindow = Window & {
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number
  cancelIdleCallback?: (handle: number) => void
}

let homeSearchDrawerContentLoadPromise: Promise<{ default: HomeSearchDrawerContentComponent }> | null = null

function loadHomeSearchDrawerContent() {
  homeSearchDrawerContentLoadPromise ??= Promise.all([
    import('./home-search-drawer-content'),
    import('@/i18n/resources/home').then((catalogModule) => catalogModule.homeCatalog),
    import('@/i18n/resources/search').then((catalogModule) => catalogModule.searchCatalog),
  ])
    .then(([module, homeCatalog, searchCatalog]) => {
      registerTranslationCatalog(homeCatalog)
      registerTranslationCatalog(searchCatalog)
      return { default: module.HomeSearchDrawerContent }
    })
    .catch((error: unknown) => {
      homeSearchDrawerContentLoadPromise = null
      throw error
    })

  return homeSearchDrawerContentLoadPromise
}

function scheduleHomeSearchDrawerContentPreload() {
  if (typeof window === 'undefined') {
    return () => {}
  }

  const idleWindow = window as IdlePreloadWindow
  if (typeof idleWindow.requestIdleCallback === 'function') {
    const idleHandle = idleWindow.requestIdleCallback(() => {
      void loadHomeSearchDrawerContent()
    }, { timeout: 2500 })

    return () => idleWindow.cancelIdleCallback?.(idleHandle)
  }

  const timeoutHandle = window.setTimeout(() => {
    void loadHomeSearchDrawerContent()
  }, 1200)

  return () => window.clearTimeout(timeoutHandle)
}

const HomeSearchDrawerContentLazy = lazy(loadHomeSearchDrawerContent)

/** Open/close the search drawer and read its applied-filter count; shared by the search keys and the account menu. */
export function useHomeSearchToggle() {
  const { appliedChips, isDrawerOpen, openDrawer, closeDrawer } = useHomeSearch()
  const toggle = () => {
    if (isDrawerOpen) {
      closeDrawer()
      return
    }

    void loadHomeSearchDrawerContent()
    openDrawer()
  }

  return { appliedChipCount: appliedChips.length, isDrawerOpen, toggle }
}

/** Render the header search control as a drawer toggle button. */
export function HomeSearchHeaderBox({ active }: { active: boolean }) {
  const { appliedChipCount, isDrawerOpen, toggle } = useHomeSearchToggle()
  const { t } = useI18n()

  if (!active) {
    return null
  }

  return (
    <IconButton
      variant="shell"
      onClick={toggle}
      data-state={isDrawerOpen ? 'open' : appliedChipCount > 0 ? 'active' : 'closed'}
      aria-expanded={isDrawerOpen}
      className="relative"
      label={isDrawerOpen ? t({ ko: '라이브러리 검색 닫기', en: 'Close library search' }) : t({ ko: '라이브러리 검색', en: 'Search library' })}
      tooltipSide="bottom"
    >
      <Search className="h-4 w-4" />
      {appliedChipCount > 0 ? (
        <span className="absolute -right-1 -top-1 inline-flex min-w-4 items-center justify-center rounded-sm bg-primary px-1 text-2xs font-semibold leading-4 text-primary-foreground ring-2 ring-background">
          {appliedChipCount}
        </span>
      ) : null}
    </IconButton>
  )
}

/** The gallery toolbar's search key, only while a narrow header folds its own into the account menu. */
export function HomeSearchToolbarKey() {
  const { search, folded } = useHeaderKeys()
  const { appliedChipCount, isDrawerOpen, toggle } = useHomeSearchToggle()
  const { t, formatNumber } = useI18n()

  if (!search || !folded) {
    return null
  }

  return (
    <IconButton
      size="icon-sm"
      variant="ghost"
      data-home-search-key
      onClick={toggle}
      aria-expanded={isDrawerOpen}
      className="relative"
      label={appliedChipCount > 0
        ? t({ ko: '라이브러리 검색 · 필터 {count}개', en: 'Search library · {count} filters' }, { count: formatNumber(appliedChipCount) })
        : t({ ko: '라이브러리 검색', en: 'Search library' })}
    >
      <Search className="size-4" />
      {appliedChipCount > 0 ? <CountBadge corner="top-right" size="xs" count={appliedChipCount} max={99} /> : null}
    </IconButton>
  )
}

/** Mount the heavy drawer content only after the drawer has been opened at least once. */
export function HomeSearchDrawer({ active }: { active: boolean }) {
  const { isDrawerOpen } = useHomeSearch()
  const [shouldMountDrawer, setShouldMountDrawer] = useState(isDrawerOpen)
  const triggerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!active || isDrawerOpen) return
    const rememberTrigger = (event: Event) => {
      if (event.target instanceof Element) {
        const button = event.target.closest<HTMLButtonElement>('header button, [data-home-search-key]')
        if (button) triggerRef.current = button
      }
    }
    document.addEventListener('focusin', rememberTrigger)
    document.addEventListener('pointerdown', rememberTrigger)
    return () => {
      document.removeEventListener('focusin', rememberTrigger)
      document.removeEventListener('pointerdown', rememberTrigger)
    }
  }, [active, isDrawerOpen])

  useEffect(() => {
    if (isDrawerOpen) {
      setShouldMountDrawer(true)
    }
  }, [isDrawerOpen])

  useEffect(() => {
    if (!active) {
      return
    }

    return scheduleHomeSearchDrawerContentPreload()
  }, [active])

  if (!active || !shouldMountDrawer) {
    return null
  }

  return (
    <Suspense fallback={null}>
      <HomeSearchDrawerContentLazy active={active} onReturnFocus={() => triggerRef.current?.focus({ preventScroll: true })} />
    </Suspense>
  )
}

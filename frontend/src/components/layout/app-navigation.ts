import { useQuery } from '@tanstack/react-query'
import { Blocks, Library, Wand, type LucideIcon } from 'lucide-react'
import { matchPath } from 'react-router-dom'
import { normalizeHeaderNavigationOrder, type HeaderNavigationPageKey, type HeaderNavigationSettings, type PluginHeaderNavigationKey } from '@conai/shared'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { PAGE_ACCESS_CATALOG } from '@/features/auth/page-access-catalog'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { CODEX_CHAT_ROUTE } from '@/features/codex-chat/codex-chat-context'
import { GENERATION_AREA_PAGE_PATHS, listGenerationAreaLinks } from '@/features/image-generation/generation-area'
import { usePluginPages } from '@/features/plugins/use-plugin-pages'
import { useI18n, type TranslationDictionary } from '@/i18n'
import { getPublicHeaderNavigationSettings } from '@/lib/api-settings-general'
import { DEFAULT_HEADER_NAVIGATION_SETTINGS } from '@/lib/settings-defaults'
import { useMinWidth } from '@/lib/use-min-width'

/** The header's grouped menus; a page that is not pinned to the top bar is reached from its group. */
export type AppNavGroupId = 'library' | 'create' | 'extend'

export interface AppNavLink {
  /** The header key of a pinnable page (built-in or plugin), else the path. */
  key: string
  to: string
  label: string
  icon: LucideIcon
  pinned: boolean
  /** An installed plugin's page (listed after the group's own pages). */
  plugin?: boolean
  /** Other addresses that also light this link (the 생성 link on an area page that is not pinned itself). */
  alsoActiveOn?: string[]
}

export interface AppNavGroup {
  id: AppNavGroupId
  label: string
  icon: LucideIcon
  links: AppNavLink[]
}

/** One block of the available-pages overview (the header's groups, with the generation area between them). */
export interface AppNavSection {
  id: string
  label: string
  links: AppNavLink[]
}

/** Saved by the settings page after a save, so the header follows without a reload. */
export const HEADER_NAVIGATION_QUERY_KEY = ['public-header-navigation-settings'] as const

/** Below Tailwind `sm` the search and chat keys fold into the account menu so the page keys get the room. */
const FULL_HEADER_MIN_WIDTH_PX = 640

type BuiltInHeaderKey = Exclude<HeaderNavigationPageKey, PluginHeaderNavigationKey>

const GROUPS: Array<{ id: AppNavGroupId; label: TranslationDictionary; icon: LucideIcon }> = [
  { id: 'library', label: { ko: '라이브러리', en: 'Library' }, icon: Library },
  { id: 'create', label: { ko: '만들기', en: 'Create' }, icon: Wand },
  { id: 'extend', label: { ko: '확장', en: 'Extensions' }, icon: Blocks },
]

/**
 * Every built-in page the header reaches, in menu order. Characters, prompts and wildcards belong to the generation area
 * ('area': pinnable, but in no header menu; the area's row and the overview list them). The plugin list lives in a menu only;
 * the available-pages overview (the logo) and Settings (the account menu) can be pinned but sit in no group.
 */
export const BUILT_IN_PAGES: Array<{ path: string; headerKey: BuiltInHeaderKey | null; group: AppNavGroupId | 'area' | null }> = [
  { path: '/', headerKey: 'home', group: 'library' },
  { path: '/characters', headerKey: 'characters', group: 'area' },
  { path: '/groups', headerKey: 'groups', group: 'library' },
  { path: '/upload', headerKey: 'upload', group: 'library' },
  { path: '/files', headerKey: 'files', group: 'library' },
  { path: '/prompts', headerKey: 'prompts', group: 'area' },
  { path: '/wildcards', headerKey: null, group: 'area' },
  { path: '/posts', headerKey: 'posts', group: 'library' },
  { path: '/generation', headerKey: 'generation', group: 'create' },
  { path: CODEX_CHAT_ROUTE, headerKey: 'chat', group: 'create' },
  { path: '/audio', headerKey: 'audio', group: 'create' },
  { path: '/sprite', headerKey: 'sprite', group: 'create' },
  { path: '/wallpaper', headerKey: 'wallpaper', group: 'create' },
  { path: '/wallpaper/runtime', headerKey: null, group: 'create' },
  { path: '/extensions', headerKey: null, group: 'extend' },
  { path: '/access', headerKey: 'access', group: null },
  { path: '/settings', headerKey: 'settings', group: null },
]

/** The page each built-in pinnable key opens (its name and icon come from the page catalog). */
export const HEADER_PAGE_PATHS = Object.fromEntries(
  BUILT_IN_PAGES.flatMap(({ path, headerKey }) => (headerKey ? [[headerKey, path]] : [])),
) as Record<BuiltInHeaderKey, string>

/** Whether a header link is the current page (the gallery only on its own address). */
export function isAppNavLinkActive(to: string, pathname: string) {
  return matchPath({ path: to, end: to === '/' }, pathname) !== null
}

/** Whether a link is the current page, counting the addresses it also lights. */
export function isNavLinkCurrent(link: Pick<AppNavLink, 'to' | 'alsoActiveOn'>, pathname: string) {
  return isAppNavLinkActive(link.to, pathname) || (link.alsoActiveOn ?? []).some((path) => isAppNavLinkActive(path, pathname))
}

/** The area pages that no header key pins (wildcards has none): they are reached through the 생성 link. */
export function unpinnedAreaPagePaths(pinnedKeys: ReadonlySet<string>) {
  return GENERATION_AREA_PAGE_PATHS.filter((path) => {
    const headerKey = BUILT_IN_PAGES.find((page) => page.path === path)?.headerKey
    return !headerKey || !pinnedKeys.has(headerKey)
  })
}

function useHeaderNavigationQuery() {
  return useQuery({ queryKey: HEADER_NAVIGATION_QUERY_KEY, queryFn: getPublicHeaderNavigationSettings, staleTime: 60_000 })
}

/** The header's right side: which keys the settings leave on, and whether a narrow header folds search and chat into the account menu. */
export function useHeaderKeys() {
  const auth = useAuthStatusQuery().data
  const items: HeaderNavigationSettings = useHeaderNavigationQuery().data?.items ?? DEFAULT_HEADER_NAVIGATION_SETTINGS
  const account = items.account !== false
  const search = items.search !== false && !(auth?.hasCredentials === true && auth.authenticated !== true)
  // With the account menu hidden by settings there is nowhere to fold into, so the keys stay out.
  const folded = !useMinWidth(FULL_HEADER_MIN_WIDTH_PX) && account
  return { account, search, folded }
}

/**
 * The header's pages for this account: the pinned ones in their saved order, every page it may open in its menu group
 * (plugin pages in 확장) and the pages in no group (`ungrouped`). `items` also carries the right-side tool switches.
 */
export function useAppNavigation() {
  const { t } = useI18n()
  const permissionKeys = useAuthStatusQuery().data?.permissionKeys ?? []
  const pluginPages = usePluginPages()
  const settingsQuery = useHeaderNavigationQuery()
  const items: HeaderNavigationSettings = settingsQuery.data?.items ?? DEFAULT_HEADER_NAVIGATION_SETTINGS
  const order = normalizeHeaderNavigationOrder(settingsQuery.data?.order, pluginPages.map((page) => page.id))
  const pinnedKeys = new Set<string>(order.filter((key) => items[key] === true))

  const builtIns = BUILT_IN_PAGES.flatMap(({ path, headerKey, group }) => {
    const entry = PAGE_ACCESS_CATALOG.find((item) => item.path === path)
    if (!entry || (entry.permissionKey && !hasAuthPermission(permissionKeys, entry.permissionKey))) return []
    const link: AppNavLink = {
      key: headerKey ?? path,
      to: path,
      label: t(entry.labelKey),
      icon: entry.icon,
      pinned: headerKey !== null && pinnedKeys.has(headerKey),
      alsoActiveOn: path === '/generation' ? unpinnedAreaPagePaths(pinnedKeys) : undefined,
    }
    return [{ group, link }]
  })
  const plugins: AppNavLink[] = pluginPages.map((page) => ({ key: page.id, to: page.to, label: page.title, icon: page.icon, pinned: pinnedKeys.has(page.id), plugin: true }))
  const linkByKey = new Map([...builtIns.map(({ link }) => link), ...plugins].map((link) => [link.key, link]))
  const pinned = order.flatMap((key) => (pinnedKeys.has(key) ? linkByKey.get(key) ?? [] : []))
  const inGroup = (id: AppNavGroupId) => builtIns.filter(({ group }) => group === id).map(({ link }) => link)
  const groups: AppNavGroup[] = GROUPS.map(({ id, label, icon }) => ({
    id,
    label: t(label),
    icon,
    // The plugin list leads 확장; the installed plugins' pages follow it.
    links: id === 'extend' ? [...inGroup(id), ...plugins] : inGroup(id),
  })).filter((group) => group.links.length > 0)
  const ungrouped = builtIns.filter(({ group }) => group === null).map(({ link }) => link)
  // The overview: the generation area's screens form their own block between the library and the rest, so 만들기 there does not list 생성.
  const area: AppNavLink[] = listGenerationAreaLinks(permissionKeys).map((link) => ({ key: `area:${link.screen}`, to: link.to, label: t(link.label), icon: link.icon, pinned: false }))
  const overview: AppNavSection[] = [
    ...groups.filter((group) => group.id === 'library'),
    { id: 'generation', label: t('pageAccessCatalog.generation'), links: area },
    ...groups.filter((group) => group.id !== 'library').map((group) => (group.id === 'create' ? { ...group, links: group.links.filter((link) => link.to !== '/generation') } : group)),
  ].filter((section) => section.links.length > 0)

  return { items, pinned, groups, ungrouped, overview }
}

import { CalendarClock, Workflow, type LucideIcon } from 'lucide-react'
import type { TranslationInput } from '@/i18n'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { PAGE_ACCESS_CATALOG } from '@/features/auth/page-access-catalog'
import { parseImageGenerationTab, parseImageGenerationWorkflowId, IMAGE_GENERATION_WORKFLOW_PARAM } from './image-generation-tabs'

/**
 * The generation area: every generation-related screen as one row (AreaTabLayout) around /generation, /characters,
 * /prompts and /wildcards. Three of the six live on /generation itself and are told apart by its query.
 */
export type GenerationScreen = 'generate' | 'workflows' | 'reservations' | 'characters' | 'prompts' | 'wildcards'

export interface GenerationAreaLink {
  screen: GenerationScreen
  /** Where the row, the header and the overview send you. */
  to: string
  label: TranslationInput
  icon: LucideIcon
  permissionKey: string
  /** The page that is the screen on its own; the header pins and menus know it by this path. */
  pagePath: string | null
}

const catalog = (path: string) => {
  const entry = PAGE_ACCESS_CATALOG.find((item) => item.path === path)
  if (!entry) throw new Error(`No page catalog entry for ${path}`)
  return { label: entry.labelKey, icon: entry.icon, permissionKey: entry.permissionKey }
}

/** In row order. */
export const GENERATION_AREA_LINKS: GenerationAreaLink[] = [
  { screen: 'generate', to: '/generation', pagePath: '/generation', ...catalog('/generation') },
  { screen: 'workflows', to: '/generation?tab=comfyui', pagePath: null, label: { ko: '워크플로', en: 'Workflows' }, icon: Workflow, permissionKey: catalog('/generation').permissionKey },
  { screen: 'reservations', to: '/generation?tab=reservations', pagePath: null, label: { ko: '예약 작업', en: 'Reservations' }, icon: CalendarClock, permissionKey: catalog('/generation').permissionKey },
  { screen: 'characters', to: '/characters', pagePath: '/characters', ...catalog('/characters') },
  { screen: 'prompts', to: '/prompts', pagePath: '/prompts', ...catalog('/prompts') },
  { screen: 'wildcards', to: '/wildcards', pagePath: '/wildcards', ...catalog('/wildcards') },
]

/** The pages that are only reached through the area (never in a header menu); they can still be pinned. */
export const GENERATION_AREA_PAGE_PATHS = ['/characters', '/prompts', '/wildcards']

/** Which screen an address shows; null outside the area. The row, the header highlight and the page all read this. */
export function resolveGenerationScreen(pathname: string, params: URLSearchParams): GenerationScreen | null {
  const page = GENERATION_AREA_LINKS.find((link) => link.pagePath !== null && (pathname === link.pagePath || pathname.startsWith(`${link.pagePath}/`)))
  if (!page) return null
  if (page.pagePath !== '/generation') return page.screen
  const tab = parseImageGenerationTab(params.get('tab'))
  if (tab === 'workflows' || tab === 'reservations') return tab
  // ComfyUI: a workflow id is its form (generate), none is the list and servers (workflows).
  return tab === 'comfyui' && parseImageGenerationWorkflowId(params.get(IMAGE_GENERATION_WORKFLOW_PARAM)) === null ? 'workflows' : 'generate'
}

/** The screens this account may open, in row order. */
export function listGenerationAreaLinks(permissionKeys: string[] | null | undefined) {
  return GENERATION_AREA_LINKS.filter((link) => hasAuthPermission(permissionKeys, link.permissionKey))
}

/** The row shows only when there is something to switch between. */
export const GENERATION_AREA_MIN_SCREENS = 2

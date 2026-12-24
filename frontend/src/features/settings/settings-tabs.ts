import type { TranslationDictionary } from '@/i18n'
import { CHAT_GROUP_WORKSPACE_HREF, SETTINGS_ROW_BY_ID } from '@conai/shared'

/** In sidebar order. */
export const SETTINGS_TABS = ['general', 'library', 'media', 'auto', 'generation', 'llm', 'chat', 'posts', 'accounts', 'system', 'maintenance'] as const

export type SettingsTab = (typeof SETTINGS_TABS)[number]

/** Sidebar row label and toolbar title of each section. */
export const SETTINGS_TAB_LABELS: Record<SettingsTab, TranslationDictionary> = {
  general: { ko: '공용 화면 테마', en: 'Shared appearance' },
  library: { ko: '라이브러리', en: 'Library' },
  media: { ko: '미디어 처리', en: 'Media processing' },
  auto: { ko: '자동 분석', en: 'Automatic analysis' },
  generation: { ko: '생성 엔진', en: 'Generation engines' },
  llm: { ko: 'AI 연결', en: 'AI connections' },
  chat: { ko: '채팅', en: 'Chat' },
  posts: { ko: '게시판·지식', en: 'Posts and knowledge' },
  accounts: { ko: '계정·권한', en: 'Accounts and access' },
  system: { ko: '시스템', en: 'System' },
  maintenance: { ko: '유지보수', en: 'Maintenance' },
}

/** Sections that left Settings: the page that holds each now, and the parameters of an old address it still reads. */
const MOVED_SECTIONS: Record<string, { path: string; keeps: string[] }> = {
  mine: { path: '/chat/mine', keeps: ['group', 'setting'] },
  plugins: { path: '/extensions', keeps: ['draft', 'files'] },
}

/** Where a settings search row or an old settings address leads: its tab, or the page its section moved to. */
export const SETTINGS_SECTION_LABELS: Record<string, TranslationDictionary> = {
  ...SETTINGS_TAB_LABELS,
  mine: { ko: '내 설정', en: 'My settings' },
  plugins: { ko: '확장', en: 'Extensions' },
}

const SETTINGS_TAB_VALUES = new Set<string>(SETTINGS_TABS)

/** Old `?section=` ids (earlier layouts and bookmarks) mapped to the tab that now holds their content. */
export const LEGACY_SETTINGS_TAB_MAP: Record<string, SettingsTab> = {
  appearance: 'general',
  integration: 'generation',
  'integration-tools': 'generation',
  folders: 'library',
  metadata: 'library',
  security: 'accounts',
  'image-save': 'media',
  'llm-connections': 'llm',
}

/** Resolve current and legacy settings links to the canonical section. */
export function parseSettingsTab(value: string | null): SettingsTab {
  if (!value) return 'general'
  if (SETTINGS_TAB_VALUES.has(value)) return value as SettingsTab
  return LEGACY_SETTINGS_TAB_MAP[value] ?? 'general'
}

/** The group of Settings › 채팅 that each old `?view=` sub-page became. */
const CHAT_VIEW_GROUPS: Record<string, string> = { profiles: 'profiles', resources: 'presets', routines: 'routines', judge: 'judge' }

/** Settings › 채팅 addresses of groups and editors that moved into the chat workspace: its screen, with the old parameters (profile id, lorebook key, list state) kept. */
function chatWorkspaceLocation(params: URLSearchParams): string | null {
  const target = CHAT_GROUP_WORKSPACE_HREF[params.has('lorebook') ? 'lorebooks' : params.has('profile') ? 'profiles' : params.get('group') ?? '']
  if (!target) return null
  const [path, query = ''] = target.split('?')
  const next = new URLSearchParams(query)
  for (const [key, value] of params) if (!['section', 'group', 'setting', 'view'].includes(key) && !next.has(key)) next.append(key, value)
  return next.size ? `${path}?${next}` : path
}

/** The chat workspace tabs that moved into Settings (AI 연결, 판단 기록): their old addresses open the settings group and keep its parameters. */
export function resolveChatWorkspaceLegacyLocation(pathname: string, params: URLSearchParams): string | null {
  const section = pathname === '/chat/llm' ? 'llm' : pathname === '/chat/judge' ? 'chat' : null
  if (!section) return null
  const next = new URLSearchParams({ section })
  if (section === 'chat') next.set('group', 'judge')
  for (const [key, value] of params) if (key !== 'section') next.set(key, value)
  return `/settings?${next}`
}

function movedSectionLocation(params: URLSearchParams): string | null {
  const moved = MOVED_SECTIONS[params.get('section') ?? '']
  if (!moved) return null
  const kept = new URLSearchParams([...params].filter(([key]) => moved.keeps.includes(key)))
  return kept.size ? `${moved.path}?${kept}` : moved.path
}

/** Canonicalize old bookmarks without losing unrelated editor parameters. */
export function resolveSettingsLocation(params: URLSearchParams): string | null {
  const movedPage = movedSectionLocation(params)
  if (movedPage) return movedPage
  const next = new URLSearchParams(params)
  const raw = params.get('section')
  const section = parseSettingsTab(raw)
  const view = params.get('view')
  if (raw !== section) {
    next.set('section', section)
    const groups: Record<string, string> = { appearance: 'appearance', folders: 'folders', metadata: 'metadata', 'image-save': 'image-save', 'llm-connections': 'connections', integration: 'pacing', 'integration-tools': 'comfyui' }
    if (raw && groups[raw] && !next.has('group')) next.set('group', groups[raw])
  }
  if (section === 'chat' && view) {
    if (view === 'mine') { next.set('section', 'mine'); next.delete('view') }
    else if (CHAT_VIEW_GROUPS[view]) { next.set('group', CHAT_VIEW_GROUPS[view]); next.delete('view') }
  }
  if (section === 'llm' && view === 'content-evaluation') {
    next.set('section', 'posts'); next.set('group', 'topics'); next.delete('view')
  } else if (section === 'llm' && (view === 'judge' || params.get('group') === 'log')) {
    // The AI log moved to the chat: the judge log and answer diagnostics are chat records.
    next.set('section', 'chat'); next.set('group', 'judge'); next.delete('view')
  } else if ((section === 'llm' || section === 'posts') && view) {
    next.set('group', view); next.delete('view')
  }
  // A setting that moved to another section keeps its old links alive.
  const row = SETTINGS_ROW_BY_ID[next.get('setting') ?? '']
  if (row && row.section !== parseSettingsTab(next.get('section'))) { next.set('section', row.section); next.set('group', row.group) }
  else if (row && !next.has('group')) next.set('group', row.group)
  if (parseSettingsTab(next.get('section')) === 'chat') {
    const moved = chatWorkspaceLocation(next)
    if (moved) return moved
  }
  // `section=chat&view=mine` and the rows of a moved section get here with that section's name.
  return movedSectionLocation(next) ?? (next.toString() === params.toString() ? null : `/settings?${next}`)
}

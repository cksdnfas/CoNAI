import { useMemo } from 'react'
import { useLocation } from 'react-router-dom'

/**
 * The chat workspace: /chat is the conversations, the other screens manage what the chats draw on (administrators).
 * The AI connections and the judge log belong to Settings; /chat/llm and /chat/judge only redirect there (see resolveChatWorkspaceLegacyLocation).
 */
export const CHAT_WORKSPACE_PATHS = {
  chat: '/chat',
  profiles: '/chat/profiles',
  resources: '/chat/resources',
  routines: '/chat/routines',
  mine: '/chat/mine',
} as const

export type ChatResourceTab = 'presets' | 'blocks' | 'lorebooks'
export const CHAT_RESOURCE_TABS: readonly ChatResourceTab[] = ['presets', 'blocks', 'lorebooks']
export const parseChatResourceTab = (value: string | null): ChatResourceTab => (CHAT_RESOURCE_TABS as readonly (string | null)[]).includes(value) ? value as ChatResourceTab : 'presets'

/**
 * Settings › 채팅 from top to bottom: the chat-wide options, then the records and shared flags. Each id is a `?group=` anchor of that
 * section. Profiles, presets, blocks, lorebooks and routines belong to the chat workspace (see CHAT_GROUP_WORKSPACE_HREF).
 */
export const CHAT_SETTINGS_OPTION_GROUPS = ['basic', 'memory', 'tools', 'web', 'diagnostics'] as const
export const CHAT_SETTINGS_GROUPS = [...CHAT_SETTINGS_OPTION_GROUPS, 'judge', 'flags'] as const
export type ChatSettingsGroup = (typeof CHAT_SETTINGS_GROUPS)[number]

/** The library state a profile list keeps in its address while one of its editors is open. */
const LIST_PARAMS = ['folder', 'q', 'page'] as const

function withParams(base: string, params: Record<string, string>, keep?: URLSearchParams) {
  const next = new URLSearchParams(params)
  if (keep) for (const key of LIST_PARAMS) { const value = keep.get(key); if (value) next.set(key, value) }
  const query = next.toString()
  return query ? `${base}?${query}` : base
}

/**
 * Where each chat management screen lives: profiles, resources and routines in the chat workspace, the AI connections and
 * the judge log in Settings. `current` is the address of the calling screen (list state, open editor).
 */
export function chatAdminLinks(current?: URLSearchParams) {
  return {
    /** The profile list; `keep` carries the open folder, search and page from the current address. */
    profiles: (keep = false) => withParams(CHAT_WORKSPACE_PATHS.profiles, {}, keep ? current : undefined),
    profile: (id: number | 'new') => withParams(CHAT_WORKSPACE_PATHS.profiles, { profile: String(id) }, current),
    resources: (tab: ChatResourceTab = 'presets') => withParams(CHAT_WORKSPACE_PATHS.resources, { tab }),
    llm: (group?: 'connections' | 'dashboard') => withParams('/settings', { section: 'llm', ...(group ? { group } : {}) }),
    judge: () => withParams('/settings', { section: 'chat', group: 'judge' }),
    /** A lorebook modal over its list, retaining the other list parameters. */
    lorebook: (key: string) => {
      const next = new URLSearchParams(current)
      next.set('tab', 'lorebooks')
      next.set('lorebook', key)
      return `${CHAT_WORKSPACE_PATHS.resources}?${next}`
    },
  }
}

/** Links for the calling screen's address. */
export function useChatAdminLinks() {
  const { search } = useLocation()
  return useMemo(() => chatAdminLinks(new URLSearchParams(search)), [search])
}

import { useCallback } from 'react'
import { useQuery, type UseQueryOptions } from '@tanstack/react-query'
import { pluginInLanguage, type InstalledPlugin } from '@conai/shared'
import { useI18n } from '@/i18n'
import { listPlugins, PLUGINS_QUERY_KEY } from '@/lib/api-plugins'

/** The installed plugins, named in the app's language. */
export function usePluginList(options: Pick<UseQueryOptions<InstalledPlugin[]>, 'enabled' | 'staleTime' | 'refetchInterval'> = {}) {
  const { language } = useI18n()
  const select = useCallback((plugins: InstalledPlugin[]) => plugins.map((plugin) => ({ ...plugin, manifest: pluginInLanguage(plugin.manifest, language) })), [language])
  return useQuery({ queryKey: PLUGINS_QUERY_KEY, queryFn: listPlugins, select, ...options })
}

import type { LucideIcon } from 'lucide-react'
import type { PluginHeaderNavigationKey, PluginPage } from '@conai/shared'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { pluginPageIcon } from './plugin-page-icon'
import { usePluginList } from './use-plugin-list'

export type PluginPageLink = { id: PluginHeaderNavigationKey; to: string; title: string; pluginName: string; icon: LucideIcon }

function usePluginManifests() {
  const auth = useAuthStatusQuery()
  const allowed = auth.data?.hasCredentials === false || (auth.data?.authenticated === true && hasAuthPermission(auth.data.permissionKeys, 'page.extensions.view'))
  const plugins = usePluginList({ enabled: allowed, staleTime: 30_000 })
  return allowed ? (plugins.data ?? []).filter((plugin) => plugin.enabled).map(({ manifest }) => manifest) : []
}

/** Share the launcher cache; permission loss also hides previously cached links. */
export function usePluginPages() {
  return usePluginManifests().flatMap((manifest) =>
    manifest.pages.filter((page) => page.menu !== false).map((page): PluginPageLink => ({
      id: `plugin:${manifest.id}:${page.id}` as const,
      to: `/ext/${manifest.id}/${page.id}`,
      title: page.title,
      pluginName: manifest.name,
      icon: pluginPageIcon(page.icon),
    })),
  )
}

/** Whether a page opens every one of these files, by the server's own comparison (pluginHost). */
export const pageTakesFiles = (page: Pick<PluginPage, 'accepts'>, names: string[]) =>
  page.accepts.length > 0 && names.every((name) => page.accepts.some((ext) => name.toLowerCase().endsWith(ext)))

export type PluginFilePage = { key: string; pluginId: string; pageId: string; title: string; icon: LucideIcon; accepts: string[] }

/** Pages that declare the file types they open. */
export function usePluginFilePages() {
  return usePluginManifests().flatMap((manifest) =>
    manifest.pages.filter((page) => page.menu !== false && page.accepts.length > 0).map((page): PluginFilePage => ({
      key: `plugin:${manifest.id}:${page.id}`,
      pluginId: manifest.id,
      pageId: page.id,
      title: page.title,
      icon: pluginPageIcon(page.icon),
      accepts: page.accepts,
    })),
  )
}

export type PluginMediaPage = { key: string; pluginId: string; pageId: string; title: string; pluginName: string; icon: LucideIcon; prompt?: RegExp }

/** Pages that declare `opensImages` or `opensVideos`: the detail view lists them to open the current item in the plugin. */
export function usePluginMediaPages(kind: 'image' | 'video') {
  return usePluginManifests().flatMap((manifest) =>
    manifest.pages.filter((page) => !!(kind === 'video' ? page.opensVideos : page.opensImages)).map((page): PluginMediaPage => ({
      key: `plugin:${manifest.id}:${page.id}`,
      pluginId: manifest.id,
      pageId: page.id,
      title: page.title,
      pluginName: manifest.name,
      icon: pluginPageIcon(page.icon),
      prompt: kind === 'image' && typeof page.opensImages === 'object' ? new RegExp(page.opensImages.prompt) : undefined,
    })),
  )
}

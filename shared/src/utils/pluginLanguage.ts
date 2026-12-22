import type { PluginManifest } from '../types/plugin'

/** The manifest with the names a person reads in the app's language; the package's own texts where its `en` leaves one out. */
export function pluginInLanguage(manifest: PluginManifest, language: string): PluginManifest {
  const { en } = manifest
  if (!en || language.startsWith('ko')) return manifest
  return {
    ...manifest,
    name: en.name ?? manifest.name,
    description: en.description ?? manifest.description,
    pages: manifest.pages.map((page) => ({
      ...page,
      title: en.pages?.[page.id] ?? page.title,
      actions: page.actions.map((action) => ({ ...action, ...en.actions?.[action.id] })),
    })),
    ...(manifest.generation ? { generation: { ...manifest.generation, actions: manifest.generation.actions.map((action) => ({ ...action, label: en.actions?.[action.id]?.label ?? action.label })) } } : {}),
  }
}

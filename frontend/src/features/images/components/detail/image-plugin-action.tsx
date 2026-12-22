import { useLocation } from 'react-router-dom'
import type { LucideIcon } from 'lucide-react'
import type { ActionMenuAction } from '@/components/ui/action-menu'
import { IconButton } from '@/components/ui/icon-button'
import { usePluginMediaPages } from '@/features/plugins/use-plugin-pages'
import { useI18n } from '@/i18n'
import type { ImageRecord } from '@/types/image'

type ImagePluginAction = ActionMenuAction & { label: string; icon: LucideIcon }

/**
 * Matching prompt declarations move to the action row; every other declaration stays in ⋯. None in the wallpaper's chat
 * panel, where opening a page would replace the wallpaper.
 */
export function useImagePluginActions(openPage: (to: string) => void): (image?: ImageRecord) => { menu: ImagePluginAction[]; buttons: ImagePluginAction[] } {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const pages = { image: usePluginMediaPages('image'), video: usePluginMediaPages('video') }
  return (image) => {
    const menu: ImagePluginAction[] = [], buttons: ImagePluginAction[] = []
    const kind = image?.mime_type?.startsWith('video/') ? 'video' : 'image'
    if (pathname === '/wallpaper/runtime' || !image?.composite_hash || !image.mime_type?.startsWith(`${kind}/`)) return { menu, buttons }
    const compositeHash = image.composite_hash
    for (const page of pages[kind]) {
      const target = page.prompt?.test(image.ai_metadata?.prompts?.prompt ?? '') ? buttons : menu
      target.push({
        key: page.key,
        icon: page.icon,
        label: t({ ko: '{title}에서 열기', en: 'Open in {title}' }, { title: page.title }),
        onSelect: () => openPage(`/ext/${encodeURIComponent(page.pluginId)}/${encodeURIComponent(page.pageId)}?${kind}=${encodeURIComponent(compositeHash)}`),
      })
    }
    return { menu, buttons }
  }
}

export function ImagePluginActionButtons({ actions, variant }: { actions: ImagePluginAction[]; variant: 'ghost' | 'overlay' }) {
  return actions.map(({ key, label, icon: Icon, onSelect }) => (
    <IconButton key={key} label={label} variant={variant} size="icon-sm" onClick={onSelect}><Icon className="size-4" /></IconButton>
  ))
}

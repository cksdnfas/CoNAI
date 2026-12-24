import { Bot, BrainCircuit, Image, Library, MessageSquare, Newspaper, Palette, Server, Users, Wand, Wrench, type LucideIcon } from 'lucide-react'
import { SidebarItem, SidebarNav } from '@/components/ui/sidebar'
import { useI18n } from '@/i18n'
import { SETTINGS_TAB_LABELS, SETTINGS_TABS, type SettingsTab } from '../settings-tabs'

interface SettingsTabNavProps {
  activeTab: SettingsTab
  onChange: (tab: SettingsTab) => void
}

const SETTINGS_TAB_ICONS: Record<SettingsTab, LucideIcon> = {
  general: Palette,
  library: Library,
  media: Image,
  auto: Bot,
  generation: Wand,
  chat: MessageSquare,
  posts: Newspaper,
  llm: BrainCircuit,
  accounts: Users,
  system: Server,
  maintenance: Wrench,
}

/** Settings sections as sidebar rows; the current section gets the fill + accent bar. */
export function SettingsTabNav({ activeTab, onChange }: SettingsTabNavProps) {
  const { t } = useI18n()

  return (
    <SidebarNav aria-label={t({ ko: '설정 항목', en: 'Settings sections' })}>
      {SETTINGS_TABS.map((tab) => (
        <SidebarItem
          key={tab}
          icon={SETTINGS_TAB_ICONS[tab]}
          label={t(SETTINGS_TAB_LABELS[tab])}
          active={activeTab === tab}
          onClick={() => onChange(tab)}
        />
      ))}
    </SidebarNav>
  )
}

import { useNavigate } from 'react-router-dom'
import { useChatAdminLinks } from '@/features/codex-chat/chat-admin-location'
import { SettingsContents, SettingsGroup } from './settings-navigation'
import { SETTINGS_ROW_BY_ID } from '@conai/shared'
import { useI18n } from '@/i18n'
import { LlmConnectionsTab } from './llm-connections-tab'
import { LlmPromptPresets } from './llm-prompt-presets'
import { LlmUsageDashboard } from './llm-usage-dashboard'

/** Settings › AI 연결: the connections and their models, the usage, and the workflow prompt presets. */
export function LlmSettingsTab() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const links = useChatAdminLinks()
  const dashboard = <LlmUsageDashboard onOpenJudge={() => navigate(links.judge())} />
  const groups = ['connections', 'dashboard', 'prompts'].map((id) => ({ id, label: t(SETTINGS_ROW_BY_ID[`llm.${id}`].label) }))
  return <div className="space-y-8">
    <SettingsContents groups={groups} />
    {groups.map((group) => <SettingsGroup key={group.id} id={group.id} title={group.label}><div data-setting-id={`llm.${group.id}`}>
      {group.id === 'connections' ? <LlmConnectionsTab /> : group.id === 'dashboard' ? dashboard : <LlmPromptPresets />}
    </div></SettingsGroup>)}
  </div>
}

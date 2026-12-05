import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CHAT_CAPTURE_LIMITS, LORE_KEY_LANGUAGES, LORE_KEY_LANGUAGE_MAX_LENGTH, normalizeLoreKeyLanguage } from '@conai/shared'
import { Input } from '@/components/ui/input'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { RowGroup } from '@/components/ui/row-group'
import { Select } from '@/components/ui/select'
import { SettingRow } from '@/components/ui/setting-row'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import { getClaudeModels } from '@/lib/api-agent-cli'
import { CHAT_ADMIN_SETTINGS_QUERY_KEY, CHAT_STATUS_QUERY_KEY, LORE_SELECTION_LIMITS, PI_COMPACT_PERCENT_LIMITS, PI_IDLE_COMPACT_MINUTES_LIMITS, TOOL_ROUND_LIMITS, getChatAdminSettings, updateChatAdminSettings, type WebResearchSettings } from '@/lib/api-codex-chat'
import { getCodexGenerationModels } from '@/lib/api-image-generation-queue'
import { getErrorMessage } from '@/lib/error-message'
import { SettingsRowsSkeleton } from './settings-rows'
import { SettingsAdvanced } from './settings-navigation'
import { ChatFilledLabel } from './settings-filled-label'
import { SETTINGS_ROW_BY_ID } from '@conai/shared'

/** The chat-wide options and their save, shared by the groups below. */
export function useChatOptions({ reportErrors = true }: { reportErrors?: boolean } = {}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const settingsQuery = useQuery({ queryKey: CHAT_ADMIN_SETTINGS_QUERY_KEY, queryFn: getChatAdminSettings })
  const settingsMutation = useMutation({
    mutationFn: updateChatAdminSettings,
    onSuccess: (settings) => {
      queryClient.setQueryData(CHAT_ADMIN_SETTINGS_QUERY_KEY, settings)
      void queryClient.invalidateQueries({ queryKey: CHAT_STATUS_QUERY_KEY })
      void queryClient.invalidateQueries({ queryKey: ['codex-chat-thread'] })
      void queryClient.invalidateQueries({ queryKey: ['codex-chat-diagnostics'] })
    },
    onError: (error) => { if (reportErrors) showSnackbar({ message: getErrorMessage(error, t({ ko: '저장하지 못했어.', en: 'Could not save.' })), tone: 'error' }) },
  })
  return { settingsQuery, settingsMutation }
}

/** Settings › 채팅 › 기억: whether save_lore saves right away, how many lore entries a selection keeps and the lorebooks' second key language. */
export function ChatMemorySettings() {
  const { t } = useI18n()
  const { settingsQuery, settingsMutation } = useChatOptions()
  return (
    <RowGroup heading={t({ ko: '기억', en: 'Memory' })}>
      {settingsQuery.data ? (
        <SettingsSwitchRow label={<ChatFilledLabel fieldId="chat.loreAutoSave" />} checked={settingsQuery.data.loreAutoSave} disabled={settingsMutation.isPending}
          onCheckedChange={(loreAutoSave) => settingsMutation.mutate({ loreAutoSave })} />
      ) : settingsQuery.isError ? null : <SettingsRowsSkeleton rows={3} />}
      {settingsQuery.data ? (
        <LoreSelectionLimitRow value={settingsQuery.data.loreSelectionLimit} disabled={settingsMutation.isPending}
          onChange={(loreSelectionLimit) => settingsMutation.mutate({ loreSelectionLimit })} />
      ) : null}
      {settingsQuery.data ? <SettingsAdvanced count={1}><LoreKeyLanguageRow value={settingsQuery.data.loreKeyLanguage} disabled={settingsMutation.isPending} onChange={(loreKeyLanguage) => settingsMutation.mutate({ loreKeyLanguage })} /></SettingsAdvanced> : null}
    </RowGroup>
  )
}

/** ChatAdminSettings.loreSelectionLimit: how many keyword lore entries a judge or plugin selection keeps. */
function LoreSelectionLimitRow({ value, disabled, onChange }: { value: number; disabled: boolean; onChange: (limit: number) => void }) {
  const { t } = useI18n()
  const label = t(SETTINGS_ROW_BY_ID['chat.loreSelectionLimit'].label)
  return (
    <SettingRow label={<ChatFilledLabel fieldId="chat.loreSelectionLimit" />} info={t({
      ko: '항상 적용 로어를 제외하고, 키워드가 잘 맞는 로어를 이 개수까지 넣어.',
      en: 'Include up to this many best-matching keyword entries, excluding always-on lore.',
    })}>
      <NumberStepperInput variant="settings" className="w-24" min={LORE_SELECTION_LIMITS.min} max={LORE_SELECTION_LIMITS.max} precision={0} value={value}
        aria-label={label} disabled={disabled}
        onValueCommit={(text) => { const limit = Number(text); if (Number.isInteger(limit) && limit !== value) onChange(limit) }} />
    </SettingRow>
  )
}

/**
 * Settings › 채팅 › 도구 사용: the one tool limit (ChatAdminSettings.toolRoundLimit) every profile, engine runtime and
 * plugin run follows, pi's codemode tool (ChatAdminSettings.piCodemode) and when pi folds its memory
 * (ChatAdminSettings.piCompactPercent, piIdleCompactMinutes).
 */
export function ChatToolSettings() {
  const { t } = useI18n()
  const { settingsQuery, settingsMutation } = useChatOptions()
  const label = t(SETTINGS_ROW_BY_ID['chat.toolRoundLimit'].label)
  const settings = settingsQuery.data
  return (
    <RowGroup heading={t({ ko: '도구 사용', en: 'Tool use' })}>
      {settings ? <>
        <SettingRow label={<ChatFilledLabel fieldId="chat.toolRoundLimit" />} info={t({
          ko: 'Codex를 제외한 답변·조사의 도구 왕복과 pi 스크립트의 호출 수를 제한해.',
          en: 'Limit tool round trips per reply or research run and calls per pi script, except Codex.',
        })}>
          <NumberStepperInput variant="settings" className="w-24" min={TOOL_ROUND_LIMITS.min} max={TOOL_ROUND_LIMITS.max} precision={0} value={settings.toolRoundLimit}
            aria-label={label} disabled={settingsMutation.isPending}
            onValueCommit={(value) => { const toolRoundLimit = Number(value); if (Number.isInteger(toolRoundLimit) && toolRoundLimit !== settings.toolRoundLimit) settingsMutation.mutate({ toolRoundLimit }) }} />
        </SettingRow>
        <SettingsSwitchRow label={<ChatFilledLabel fieldId="chat.piCodemode" />} checked={settings.piCodemode} disabled={settingsMutation.isPending}
          info={t({ ko: 'pi가 짧은 스크립트로 여러 도구를 부르며, 작은 모델은 잘 못 쓸 수 있어.', en: 'Let pi call multiple tools through short scripts, which smaller models may struggle with.' })}
          onCheckedChange={(piCodemode) => settingsMutation.mutate({ piCodemode })} />
        <SettingRow label={<ChatFilledLabel fieldId="chat.piCompactPercent" />} info={t({
          ko: 'pi 대화가 컨텍스트 창의 이 비율을 넘으면 기억을 요약해. 창을 모르면 128k 기준이야.',
          en: 'pi chats fold their memory past this share of the context window (128k when unknown).',
        })}>
          <NumberStepperInput variant="settings" className="w-24" min={PI_COMPACT_PERCENT_LIMITS.min} max={PI_COMPACT_PERCENT_LIMITS.max} precision={0} value={settings.piCompactPercent}
            aria-label={t(SETTINGS_ROW_BY_ID['chat.piCompactPercent'].label)} disabled={settingsMutation.isPending}
            onValueCommit={(value) => { const piCompactPercent = Number(value); if (Number.isInteger(piCompactPercent) && piCompactPercent !== settings.piCompactPercent) settingsMutation.mutate({ piCompactPercent }) }} />
        </SettingRow>
        <SettingRow label={<ChatFilledLabel fieldId="chat.piIdleCompactMinutes" />} info={t({
          ko: '마지막 대화 뒤 이만큼 지나면 다음 턴 전에 긴 기억을 먼저 요약해. 0이면 꺼.',
          en: 'After this many idle minutes, a long pi memory is folded before the next turn. 0 turns it off.',
        })}>
          <NumberStepperInput variant="settings" className="w-24" min={PI_IDLE_COMPACT_MINUTES_LIMITS.min} max={PI_IDLE_COMPACT_MINUTES_LIMITS.max} precision={0} value={settings.piIdleCompactMinutes}
            aria-label={t(SETTINGS_ROW_BY_ID['chat.piIdleCompactMinutes'].label)} disabled={settingsMutation.isPending}
            onValueCommit={(value) => { const piIdleCompactMinutes = Number(value); if (Number.isInteger(piIdleCompactMinutes) && piIdleCompactMinutes !== settings.piIdleCompactMinutes) settingsMutation.mutate({ piIdleCompactMinutes }) }} />
        </SettingRow>
      </> : settingsQuery.isError ? null : <SettingsRowsSkeleton rows={4} />}
    </RowGroup>
  )
}

/** Settings › 채팅 › 웹 검색: who answers the chats' web search. */
export function ChatWebSettings() {
  const { t } = useI18n()
  const { settingsQuery, settingsMutation } = useChatOptions()
  return (
    <RowGroup heading={t({ ko: '웹 검색', en: 'Web search' })}>
      {settingsQuery.data ? (
        <WebResearchRows value={settingsQuery.data.webResearch} disabled={settingsMutation.isPending} onChange={(webResearch) => settingsMutation.mutate({ webResearch })} />
      ) : settingsQuery.isError ? null : <SettingsRowsSkeleton rows={1} />}
    </RowGroup>
  )
}

/**
 * Settings › 채팅 › 진단: what each chat answer keeps of what it was sent (shown from a reply's 문맥 button). Raw capture
 * and how much of it is kept are advanced.
 */
export function ChatDiagnosticsSettings() {
  const { t } = useI18n()
  const { settingsQuery, settingsMutation } = useChatOptions()
  const diagnostics = settingsQuery.data?.diagnostics
  return (
    <RowGroup heading={t({ ko: '진단', en: 'Diagnostics' })}>
      {diagnostics ? <>
        <SettingsSwitchRow label={<ChatFilledLabel fieldId="chat.diagnostics.enabled" />} checked={diagnostics.enabled} disabled={settingsMutation.isPending}
          onCheckedChange={(enabled) => settingsMutation.mutate({ diagnostics: { enabled } })} />
        <SettingsAdvanced count={2}>
          <SettingsSwitchRow label={<ChatFilledLabel fieldId="chat.diagnostics.captureRaw" />} checked={diagnostics.captureRaw} disabled={settingsMutation.isPending}
            onCheckedChange={(captureRaw) => settingsMutation.mutate({ diagnostics: { captureRaw } })} />
          <SettingRow label={<ChatFilledLabel fieldId="chat.diagnostics.captureLimit" />}>
            <NumberStepperInput variant="settings" className="w-24" min={CHAT_CAPTURE_LIMITS.min} max={CHAT_CAPTURE_LIMITS.max} precision={0} value={diagnostics.captureLimit}
              aria-label={t({ ko: '채팅당 보관', en: 'Keep per chat' })} disabled={settingsMutation.isPending || !diagnostics.captureRaw}
              onValueCommit={(value) => { const captureLimit = Number(value); if (captureLimit !== diagnostics.captureLimit) settingsMutation.mutate({ diagnostics: { captureLimit } }) }} />
          </SettingRow>
        </SettingsAdvanced>
      </> : settingsQuery.isError ? (
        <p className="py-3 text-sm text-destructive">{getErrorMessage(settingsQuery.error, t({ ko: '설정을 불러오지 못했어.', en: 'Could not load settings.' }))}</p>
      ) : <SettingsRowsSkeleton rows={1} />}
    </RowGroup>
  )
}

/**
 * Who answers every chat profile's web_search tool: a Codex or Claude Code run that has only its own web search. Off:
 * no profile gets the web tools. The model list is the engine's own; empty keeps its default.
 */
function WebResearchRows({ value, disabled, onChange }: { value: WebResearchSettings; disabled: boolean; onChange: (next: Partial<WebResearchSettings>) => void }) {
  const { t } = useI18n()
  const codexModels = useQuery({ queryKey: ['codex-generation-models'], queryFn: getCodexGenerationModels, staleTime: 5 * 60 * 1000, enabled: value.engine === 'codex' })
  const claudeModels = useQuery({ queryKey: ['claude-models'], queryFn: getClaudeModels, staleTime: 5 * 60 * 1000, enabled: value.engine === 'claude' })
  const models = value.engine === 'codex' ? codexModels.data?.data.models ?? [] : value.engine === 'claude' ? claudeModels.data?.models ?? [] : []
  const listed = value.model === null || models.some((model) => model.id === value.model)
  const engineLabel = t(SETTINGS_ROW_BY_ID['chat.webResearch.engine'].label)
  const modelLabel = t(SETTINGS_ROW_BY_ID['chat.webResearch.model'].label)
  const limitLabel = t(SETTINGS_ROW_BY_ID['chat.webResearch.dailyLimit'].label)
  return <>
    <SettingRow label={<ChatFilledLabel fieldId="chat.webResearch.engine" />}>
      <Select variant="settings" className="w-auto" aria-label={engineLabel} value={value.engine} disabled={disabled}
        onChange={(event) => onChange({ engine: event.target.value as WebResearchSettings['engine'], model: null })}>
        <option value="off">{t({ ko: '끄기', en: 'Off' })}</option>
        <option value="codex">Codex</option>
        <option value="claude">Claude Code</option>
      </Select>
    </SettingRow>
    {(
      <SettingRow label={<ChatFilledLabel fieldId="chat.webResearch.model" />}>
        <Select variant="settings" className="w-auto max-w-56" aria-label={modelLabel} value={value.model ?? ''} disabled={disabled || value.engine === 'off'}
          onChange={(event) => onChange({ model: event.target.value || null })}>
          <option value="">{t({ ko: '기본 모델', en: 'Default model' })}</option>
          {models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
          {!listed && value.model ? <option value={value.model}>{value.model}</option> : null}
        </Select>
      </SettingRow>
    )}
    {(
      <SettingRow label={<ChatFilledLabel fieldId="chat.webResearch.dailyLimit" />}>
        <NumberStepperInput variant="settings" className="w-24" min={1} max={1000} precision={0} allowEmpty value={value.dailyLimit}
          placeholder={t({ ko: '제한 없음', en: 'No limit' })} aria-label={limitLabel} disabled={disabled || value.engine === 'off'}
          onValueCommit={(text) => { const dailyLimit = text.trim() ? Number(text) : null; if (dailyLimit !== value.dailyLimit) onChange({ dailyLimit }) }} />
      </SettingRow>
    )}
  </>
}

const CUSTOM_LANGUAGE = '\u0000custom'

/** Every lorebook's keywords: English plus this language (one list per language, both matched); none: English only. */
function LoreKeyLanguageRow({ value, disabled, onChange }: { value: string | null; disabled: boolean; onChange: (language: string | null) => void }) {
  const { t } = useI18n()
  const listed = value === null || LORE_KEY_LANGUAGES.some((item) => item.id === value)
  const [custom, setCustom] = useState(!listed)
  const [typed, setTyped] = useState(listed ? '' : value ?? '')
  useEffect(() => {
    if (!listed) { setCustom(true); setTyped(value ?? '') }
  }, [listed, value])
  const label = t(SETTINGS_ROW_BY_ID['chat.loreKeyLanguage'].label)
  const commitTyped = () => {
    const next = normalizeLoreKeyLanguage(typed)
    if (next && next !== value) onChange(next)
  }
  return (
    <SettingRow label={<ChatFilledLabel fieldId="chat.loreKeyLanguage" />} info={t({ ko: '모든 로어북이 영어 키에 더해 이 언어로도 키를 둬. 둘 다 대화에서 찾아.', en: 'Every lorebook keeps keywords in this language besides English; both are looked for in the chat.' })}>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {custom ? <Input variant="settings" className="w-36" value={typed} maxLength={LORE_KEY_LANGUAGE_MAX_LENGTH} disabled={disabled} placeholder={t({ ko: '언어 이름', en: 'Language name' })}
          aria-label={t({ ko: '언어 이름', en: 'Language name' })} onChange={(event) => setTyped(event.target.value)} onBlur={commitTyped}
          onKeyDown={(event) => { if (event.key === 'Enter') commitTyped() }} /> : null}
        <Select variant="settings" className="w-40" value={custom ? CUSTOM_LANGUAGE : value ?? ''} disabled={disabled} aria-label={label} onChange={(event) => {
          const next = event.target.value
          setCustom(next === CUSTOM_LANGUAGE)
          if (next !== CUSTOM_LANGUAGE) onChange(next || null)
        }}>
          <option value="">{t({ ko: '없음 (영어만)', en: 'None (English only)' })}</option>
          {LORE_KEY_LANGUAGES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          <option value={CUSTOM_LANGUAGE}>{t({ ko: '직접 입력…', en: 'Other…' })}</option>
        </Select>
      </div>
    </SettingRow>
  )
}

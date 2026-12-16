import { useEffect, useId, useRef, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { FlaskConical, LoaderCircle, Plug, TriangleAlert } from 'lucide-react'
import { Chip, ToggleChip } from '@/components/ui/chip'
import { Input } from '@/components/ui/input'
import { IconButton } from '@/components/ui/icon-button'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { Select } from '@/components/ui/select'
import { useSnackbar } from '@/components/ui/snackbar-context'
import {
  createExternalApiProvider,
  deleteExternalApiProvider,
  listExternalApiLlmModels,
  testExternalApiProvider,
  updateExternalApiProvider,
  type ExternalApiProviderRecord,
  type ExternalApiProviderType,
} from '@/lib/api-external-api'
import { MODEL_SLOTS_QUERY_KEY, listModelSlots, syncConnectionModels, type ModelReplacement, type SyncModelReplacement } from '@/lib/api-codex-chat'
import { useI18n } from '@/i18n'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { Field } from '@/components/ui/field'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EditorGroup } from '@/components/ui/editor-group'
import { Modal, ModalBody } from '@/components/ui/modal'
import { SettingRow } from '@/components/ui/setting-row'
import { SwitchLine } from '@/components/ui/switch-line'
import { Tip } from '@/components/ui/tooltip'
import { ResourceRow, ResourceRowStatus } from '@/components/ui/resource-row'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { ConnectionModelChecklist, slotHoldCount, useModelRemoval, type ConnectionModelsDraft, type PendingReplacementModels } from './llm-connection-models'
import { SettingsAdvancedSwitch, useSettingsAdvanced } from './settings-advanced'
import {
  LLM_PROVIDER_OPTIONS,
  TYPESAFE_ENDPOINTS,
  buildAdditionalConfig,
  buildEmptyDraft,
  buildProviderDraft,
  buildProviderPlaceholder,
  getBaseUrlSummary,
  type LlmConnectionDraft,
  type LlmConnectionModalState,
  type LlmThinkingSwitch,
  LLM_THINKING_SWITCHES,
} from './llm-connections-tab-utils'

/** A connection (server) row; its models are listed under it. */
export function LlmConnectionListItem({
  provider,
  modelCount,
  onOpenOptions,
}: {
  provider: ExternalApiProviderRecord
  modelCount: number
  onOpenOptions: (provider: ExternalApiProviderRecord) => void
}) {
  const { t } = useI18n()
  const notSetLabel = t('llmConnectionsTab.notSet')
  const baseUrlSummary = getBaseUrlSummary(provider, notSetLabel)
  const kind = LLM_PROVIDER_OPTIONS.find((option) => option.value === provider.provider_type)

  return (
    <ResourceRow
      leading={<Plug />}
      name={provider.display_name || provider.provider_name}
      extra={(
        <>
          {kind ? <Tip content={baseUrlSummary === notSetLabel ? null : baseUrlSummary}><span><Chip size="sm" tone="muted">{t(kind.shortLabel)}</Chip></span></Tip> : null}
          {baseUrlSummary === notSetLabel ? <ResourceRowStatus>{notSetLabel}</ResourceRowStatus> : null}
          {provider.is_enabled ? null : <ResourceRowStatus>{t({ ko: '비활성', en: 'Inactive' })}</ResourceRowStatus>}
          {modelCount === 0 ? <ResourceRowStatus>{t({ ko: '모델 없음', en: 'No models' })}</ResourceRowStatus> : null}
        </>
      )}
      onOpen={() => onOpenOptions(provider)}
    />
  )
}

const EMPTY_MODELS: string[] = []

/** `value` after it has stayed unchanged for `delayMs`, so typing a URL does not probe the server on every keystroke. */
function useSettledValue<T>(value: T, delayMs: number) {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs)
    return () => window.clearTimeout(timer)
  }, [delayMs, value])
  return settled
}

/** How each way of turning thinking off reads in the select and in the test's note. */
function thinkingSwitchLabel(option: LlmThinkingSwitch, t: ReturnType<typeof useI18n>['t']) {
  return option === 'reasoning_effort' ? 'reasoning_effort: none' : option === 'enable_thinking' ? 'enable_thinking: false' : t({ ko: '보내지 않음', en: 'Send nothing' })
}

function LlmConnectionFormFields({
  draft,
  mode,
  apiKeyMasked,
  onChange,
  onEndpointModel,
  sharedServer = [],
  thinkingChanged = null,
}: {
  draft: LlmConnectionDraft
  mode: 'create' | 'edit'
  apiKeyMasked?: string
  onChange: (patch: Partial<LlmConnectionDraft>) => void
  /** A TypeSafe endpoint was picked: its model should be among the connection's models. */
  onEndpointModel: (model: string) => void
  /** Profiles whose reply and judge or translation both go to this connection. */
  sharedServer?: Array<{ name: string }>
  /** The connection test replaced the way of turning thinking off: the way it replaced. */
  thinkingChanged?: LlmThinkingSwitch | null
}) {
  const { t } = useI18n()
  const advanced = useSettingsAdvanced()
  // One slot shared by the reply and its judge or translation: each pushes the other's prompt out of the cache.
  const sharedSlot = (Number(draft.concurrentRequests) || 1) === 1 && sharedServer.length > 0
  // Request options are advanced; a warning or a change from the connection test still shows its row.
  const isTypesafe = draft.providerType === 'decision_typesafe'
  const showConcurrent = !isTypesafe && (advanced || sharedSlot)
  const showThinking = !isTypesafe && (advanced || thinkingChanged !== null)
  const showCacheMarks = advanced && draft.providerType === 'llm_openai_compatible'

  return (
    <div className="space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Field label={t('llmConnectionsTab.connectionName')}>
          <Input
            variant="settings"
            value={draft.providerName}
            onChange={(event) => onChange({ providerName: event.target.value, displayName: event.target.value })}
            placeholder={t({ ko: '예: lmstudio-local', en: 'e.g. lmstudio-local' })}
            readOnly={mode === 'edit'}
            disabled={mode === 'edit'}
          />
        </Field>

        <Field label={t('llmConnectionsTab.connectionType')}>
          <Select
            variant="settings"
            value={draft.providerType}
            onChange={(event) => {
              const providerType = event.target.value as ExternalApiProviderType
              // A new judge connection starts on TypeSafe's own address and model.
              const typesafe = providerType === 'decision_typesafe' ? TYPESAFE_ENDPOINTS[0] : null
              onChange({ providerType, ...(typesafe && !draft.baseUrl.trim() ? { baseUrl: typesafe.baseUrl } : {}) })
              if (typesafe) onEndpointModel(typesafe.model)
            }}
          >
            {LLM_PROVIDER_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{t(option.label)}</option>
            ))}
          </Select>
        </Field>
      </div>

      <Field label={t({ ko: '기본 URL', en: 'Base URL' })}>
        <div className="flex items-center gap-2">
          <Input
            variant="settings"
            value={draft.baseUrl}
            onChange={(event) => onChange({ baseUrl: event.target.value })}
            placeholder={buildProviderPlaceholder(draft.providerType)}
          />
          {draft.providerType === 'decision_typesafe' ? (
            <div className="flex shrink-0 gap-1">
              {TYPESAFE_ENDPOINTS.map((endpoint) => (
                <ToggleChip
                  key={endpoint.label}
                  size="sm"
                  pressed={draft.baseUrl.trim().replace(/\/+$/, '') === endpoint.baseUrl}
                  onClick={() => {
                    onChange({ baseUrl: endpoint.baseUrl })
                    onEndpointModel(endpoint.model)
                  }}
                >
                  {endpoint.label}
                </ToggleChip>
              ))}
            </div>
          ) : null}
        </div>
      </Field>

      <Field label={draft.providerType === 'decision_typesafe' ? t({ ko: 'API 키', en: 'API key' }) : t('llmConnectionsTab.apiKeyOptional')}>
        <Input
          variant="settings"
          type="password"
          value={draft.apiKey}
          onChange={(event) => onChange({ apiKey: event.target.value })}
          placeholder={draft.providerType === 'llm_ollama' ? t('llmConnectionsTab.usuallySafeToLeaveBlank') : apiKeyMasked || t('llmConnectionsTab.enterANewApiKey')}
        />
      </Field>

      {advanced || showConcurrent || showThinking ? (
        <EditorGroup label={t({ ko: '요청', en: 'Requests' })}>
          <div>
            {advanced ? (
              <SettingRow label={t({ ko: '제한 시간 (초)', en: 'Time limit (s)' })}>
                <NumberStepperInput
                  variant="settings"
                  className="w-36"
                  allowEmpty
                  step={30}
                  min={5}
                  value={draft.timeoutSeconds}
                  onValueCommit={(value) => onChange({ timeoutSeconds: value })}
                  aria-label={t({ ko: '제한 시간 (초)', en: 'Time limit (s)' })}
                  placeholder={draft.providerType === 'decision_typesafe' ? '20' : '600'}
                />
              </SettingRow>
            ) : null}
            {showConcurrent ? (
              <SettingRow label={t({ ko: '동시 요청', en: 'Concurrent requests' })}>
                <div className="flex items-center gap-2">
                {sharedSlot ? (
                  <Tip content={t({ ko: '대화와 판단·번역이 겹치는 {names} 프로필은 서버 슬롯과 동시 요청을 2개 이상으로 맞춰줘.', en: 'For profiles sharing reply and judge/translation connections ({names}), match server slots and concurrent requests at two or more.' }, { names: sharedServer.map((profile) => profile.name).join(', ') })} side="top">
                    <span className="text-warning" aria-label={t({ ko: '대화와 판단이 같은 슬롯을 써', en: 'Reply and judge share one slot' })}><TriangleAlert className="size-4" aria-hidden /></span>
                  </Tip>
                ) : null}
                <NumberStepperInput
                  variant="settings"
                  className="w-36"
                  step={1}
                  min={1}
                  max={8}
                  value={draft.concurrentRequests}
                  onValueCommit={(value) => onChange({ concurrentRequests: value })}
                  aria-label={t({ ko: '동시 요청', en: 'Concurrent requests' })}
                />
                </div>
              </SettingRow>
            ) : null}
            {showThinking ? (
              <SettingRow label={thinkingChanged ? (
                <span className="flex items-center gap-2">
                  {t({ ko: '생각 끄는 방법', en: 'Turning thinking off' })}
                  <Tip content={t({ ko: '연결 테스트에서 바꿨어. {previous} 방식으론 생각이 안 꺼졌어. 저장해야 적용돼.', en: 'Changed by the connection test: {previous} did not turn thinking off. Save to apply.' }, { previous: thinkingSwitchLabel(thinkingChanged, t) })} side="top">
                    <span className="size-1.5 rounded-full bg-primary" aria-label={t({ ko: '연결 테스트에서 바꿈', en: 'Changed by the test' })} />
                  </Tip>
                </span>
              ) : t({ ko: '생각 끄는 방법', en: 'Turning thinking off' })}>
                <Select
                  variant="settings"
                  className="w-56"
                  mono
                  controlSize="compact"
                  aria-label={t({ ko: '생각 끄는 방법', en: 'Turning thinking off' })}
                  value={draft.thinkingSwitch}
                  onChange={(event) => onChange({ thinkingSwitch: event.target.value as LlmThinkingSwitch })}
                >
                  {LLM_THINKING_SWITCHES.map((option) => <option key={option} value={option}>{thinkingSwitchLabel(option, t)}</option>)}
                </Select>
              </SettingRow>
            ) : null}
            {showCacheMarks ? (
              <SettingsSwitchRow
                checked={draft.promptCacheMarks}
                onCheckedChange={(checked) => onChange({ promptCacheMarks: checked })}
                label={t({ ko: '프롬프트 캐시 표시', en: 'Prompt cache marks' })}
                info={t({ ko: 'Anthropic 모델을 거치는 프록시일 때 켜.', en: 'Turn on for a proxy in front of Anthropic models.' })}
              />
            ) : null}
          </div>
        </EditorGroup>
      ) : null}
    </div>
  )
}

export function LlmConnectionEditorModal({
  state,
  onClose,
  onChanged,
}: {
  state: LlmConnectionModalState
  onClose: () => void
  onChanged: () => Promise<void>
}) {
  const { showSnackbar } = useSnackbar()
  const { t } = useI18n()
  const confirm = useConfirm()
  const isOpen = state !== null
  const isEditMode = state?.mode === 'edit'
  const provider = state?.mode === 'edit' ? state.provider : null
  const [draft, setDraft] = useState<LlmConnectionDraft>(() => (provider ? buildProviderDraft(provider) : buildEmptyDraft()))
  const probeId = useId()
  const [credentialRevision, setCredentialRevision] = useState(0)
  /** The way of turning thinking off the connection test replaced (until the editor closes). */
  const [thinkingChanged, setThinkingChanged] = useState<LlmThinkingSwitch | null>(null)

  useEffect(() => {
    if (!isOpen) {
      return
    }

    setDraft(provider ? buildProviderDraft(provider) : buildEmptyDraft())
    setCredentialRevision((current) => current + 1)
    setThinkingChanged(null)
  }, [isOpen, provider])

  // The server's model list follows the URL, key and type being edited; a saved key is reused when none is typed.
  const probe = useSettledValue(
    { providerType: draft.providerType, baseUrl: draft.baseUrl.trim(), apiKey: draft.apiKey, credentialRevision, providerName: provider?.provider_name ?? '' },
    600,
  )
  const modelsQuery = useQuery({
    queryKey: ['llm-connection-models', probeId, probe.providerType, probe.baseUrl, probe.credentialRevision, probe.providerName],
    queryFn: () => listExternalApiLlmModels({
      provider_type: probe.providerType,
      base_url: probe.baseUrl,
      api_key: probe.apiKey || undefined,
      provider_name: probe.providerName || undefined,
    }),
    enabled: isOpen && probe.providerType !== 'general' && probe.baseUrl.length > 0
      && probe.credentialRevision === credentialRevision && probe.providerName === (provider?.provider_name ?? ''),
    retry: false,
    staleTime: 60_000,
  })
  const models = modelsQuery.data ?? EMPTY_MODELS

  // The connection's models: its saved rows when editing; a new connection starts on the first model the server lists.
  const slotsQuery = useQuery({ queryKey: MODEL_SLOTS_QUERY_KEY, queryFn: listModelSlots, enabled: isOpen })
  const saved = (slotsQuery.data ?? []).filter((slot) => provider !== null && slot.kind === 'model' && slot.providerName === provider.provider_name)
  const [modelDraft, setModelDraft] = useState<ConnectionModelsDraft>({ models: [] })
  const modelsTouched = useRef(false)
  const modelsLoadedFor = useRef<string | null>(null)
  useEffect(() => {
    if (!isOpen) {
      modelsLoadedFor.current = null
      return
    }
    const key = provider?.provider_name ?? ''
    if (modelsLoadedFor.current === key || (provider && !slotsQuery.isSuccess)) return
    modelsLoadedFor.current = key
    modelsTouched.current = false
    setModelsChanged(false)
    setModelDraft({ models: saved.map((slot) => slot.model) })
    // Runs once per opened connection, when its rows are known.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, provider, slotsQuery.isSuccess])
  useEffect(() => {
    if (!isOpen || models.length === 0 || modelsTouched.current) return
    setModelDraft((current) => (current.models.length > 0 ? current : { ...current, models: [models[0]] }))
  }, [isOpen, models])
  const [modelsChanged, setModelsChanged] = useState(false)
  const changeModels = (next: ConnectionModelsDraft) => {
    modelsTouched.current = true
    setModelsChanged(true)
    setModelDraft(next)
  }
  const addEndpointModel = (model: string) => setModelDraft((current) => (current.models.includes(model) ? current : { ...current, models: [...current.models, model] }))

  /** After the connection itself is saved: its models become exactly the checked ones, dropped rows in use moving to `replacement`. */
  const saveModels = async (providerName: string, replacement: SyncModelReplacement = {}) => {
    await syncConnectionModels(providerName, modelDraft.models, replacement)
  }
  const removal = useModelRemoval()

  const createMutation = useMutation({
    mutationFn: async () => {
      await createExternalApiProvider({
        provider_name: draft.providerName,
        display_name: draft.displayName,
        provider_type: draft.providerType,
        base_url: draft.baseUrl,
        api_key: draft.apiKey || undefined,
        additional_config: buildAdditionalConfig(draft),
        is_enabled: draft.isEnabled,
      })
      await saveModels(draft.providerName)
    },
    onSuccess: async () => {
      showSnackbar({ message: t('llmConnectionsTab.llmConnectionCreated'), tone: 'info' })
      await onChanged()
      onClose()
    },
    onError: (error) => {
      showSnackbar({
        message: error instanceof Error ? error.message : t('llmConnectionsTab.failedToCreateLlmConnection'),
        tone: 'error',
      })
    },
  })

  const updateMutation = useMutation({
    mutationFn: async (replacement: SyncModelReplacement) => {
      if (!provider) {
        return
      }

      // The model sync is the part the server may refuse (rows in use): run it first so a refusal saves nothing.
      await saveModels(provider.provider_name, replacement)
      await updateExternalApiProvider(provider.provider_name, {
        display_name: draft.displayName,
        provider_type: draft.providerType,
        base_url: draft.baseUrl,
        api_key: draft.apiKey || undefined,
        additional_config: buildAdditionalConfig(draft, provider.additional_config),
        is_enabled: draft.isEnabled,
      })
    },
    onSuccess: async () => {
      showSnackbar({ message: t('llmConnectionsTab.llmConnectionSaved'), tone: 'info' })
      await onChanged()
      onClose()
    },
    onError: async (error) => {
      showSnackbar({
        message: error instanceof Error ? error.message : t('llmConnectionsTab.failedToSaveLlmConnection'),
        tone: 'error',
      })
      // The models may have been saved before the connection failed: show what is stored now.
      await onChanged()
    },
  })

  const testMutation = useMutation({
    mutationFn: async () => {
      if (!provider) {
        throw new Error(t('llmConnectionsTab.saveTheConnectionFirst'))
      }

      return await testExternalApiProvider(provider.provider_name)
    },
    onSuccess: (result) => {
      // The test also checks the way of turning thinking off; one that does not work is replaced in the draft.
      const found = result.thinking?.found
      if (result.success && found && found !== draft.thinkingSwitch) {
        setThinkingChanged(draft.thinkingSwitch)
        setDraft((current) => ({ ...current, thinkingSwitch: found }))
        showSnackbar({ message: t({ ko: '연결 확인 · 생각 끄는 방법을 바꿨어', en: 'Connected · changed the way thinking is turned off' }), tone: 'info' })
        return
      }
      if (result.success && result.thinking && found === null) {
        showSnackbar({ message: t({ ko: '연결 확인 · 생각을 끄는 방법은 찾지 못했어', en: 'Connected · no way to turn thinking off was found' }), tone: 'info' })
        return
      }
      showSnackbar({ message: result.message || t('llmConnectionsTab.connectionTestFinished'), tone: result.success ? 'info' : 'error' })
    },
    onError: (error) => {
      showSnackbar({
        message: error instanceof Error ? error.message : t('llmConnectionsTab.connectionTestFailed'),
        tone: 'error',
      })
    },
  })

  const deleteMutation = useMutation({
    mutationFn: async (replacement: ModelReplacement) => {
      if (!provider) {
        return
      }

      await deleteExternalApiProvider(provider.provider_name, replacement)
    },
    onSuccess: async () => {
      showSnackbar({ message: t('llmConnectionsTab.llmConnectionDeleted'), tone: 'info' })
      await onChanged()
      onClose()
    },
    onError: (error) => {
      showSnackbar({
        message: error instanceof Error ? error.message : t('llmConnectionsTab.failedToDeleteLlmConnection'),
        tone: 'error',
      })
    },
  })

  const isSaving = createMutation.isPending || updateMutation.isPending
  const savedDraft = provider ? buildProviderDraft(provider) : buildEmptyDraft()
  const dirty = isOpen && (modelsChanged || JSON.stringify(draft) !== JSON.stringify(savedDraft))
  const canSave = draft.providerName.trim().length > 0 && draft.baseUrl.trim().length > 0 && (dirty || !isEditMode) && !isSaving
  const save = async () => {
    if (!isEditMode) {
      createMutation.mutate()
      return
    }
    if (!provider) return
    const savedModels = new Set(saved.map((slot) => slot.model))
    const normalizedModels = [...new Set(modelDraft.models.map((model) => model.trim()).filter(Boolean))]
    const addedModels = normalizedModels.filter((model) => !savedModels.has(model))
    const pending: PendingReplacementModels = {
      providerName: provider.provider_name,
      providerLabel: provider.display_name || provider.provider_name,
      providerType: draft.providerType,
      ready: draft.isEnabled && draft.baseUrl.trim().length > 0,
      models: addedModels,
    }
    // Unchecked rows something holds need a replacement (or a deliberate blank) first.
    const replacement = await removal.chooseWithPending(saved.filter((slot) => !normalizedModels.includes(slot.model)), pending)
    if (replacement) updateMutation.mutate(replacement)
  }
  const remove = async () => {
    if (!provider) return
    // Rows in use: the replacement dialog is the confirmation; otherwise the plain one.
    if (saved.some((slot) => slotHoldCount(slot) > 0)) {
      const replacement = await removal.choose(saved)
      if (replacement) deleteMutation.mutate(replacement)
      return
    }
    const confirmed = await confirm({
      title: t({ ko: '연결 삭제', en: 'Delete connection' }),
      description: t({ ko: "연결 '{providerName}' 을(를) 삭제할까?", en: "Delete connection '{providerName}'?" }, { providerName: provider.provider_name }),
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (confirmed) deleteMutation.mutate({})
  }

  return (
    <Modal
      open={isOpen}
      onClose={onClose}
      title={isEditMode ? t('llmConnectionsTab.editLlmConnection') : t('llmConnectionsTab.addLlmConnection')}
      size="lg"
      height="tall"
      dirty={dirty}
      onSave={canSave ? () => void save() : undefined}
    >
      <ModalBody>
        <div className="space-y-4">
          <SwitchLine label={t({ ko: '이 연결 사용', en: 'Use this connection' })} checked={draft.isEnabled} onCheckedChange={(isEnabled) => setDraft((current) => ({ ...current, isEnabled }))} />
          <LlmConnectionFormFields
            draft={draft}
            mode={isEditMode ? 'edit' : 'create'}
            apiKeyMasked={provider?.api_key_masked}
            onChange={(patch) => {
              if (patch.thinkingSwitch !== undefined) setThinkingChanged(null)
              if (patch.apiKey !== undefined && patch.apiKey !== draft.apiKey) setCredentialRevision((current) => current + 1)
              setDraft((current) => ({ ...current, ...patch }))
            }}
            onEndpointModel={addEndpointModel}
            sharedServer={saved[0]?.sharedServer}
            thinkingChanged={thinkingChanged}
          />
          <ConnectionModelChecklist
            value={modelDraft}
            listed={models}
            saved={saved}
            loading={modelsQuery.isFetching}
            onRefresh={() => void modelsQuery.refetch()}
            onChange={changeModels}
          />
        </div>
      </ModalBody>

      <EditorFooter
        onDelete={provider ? () => void remove() : undefined}
        deleteLabel={t('llmConnectionsTab.deleteConnection')}
        deleting={deleteMutation.isPending}
        onSave={() => void save()}
        canSave={canSave}
        saving={isSaving}
        saveLabel={isEditMode ? undefined : t({ ko: '만들기', en: 'Create' })}
      >
        <SettingsAdvancedSwitch />
        {isEditMode ? (
          <IconButton
            size="icon-sm"
            variant="ghost"
            onClick={() => testMutation.mutate()}
            disabled={testMutation.isPending || isSaving}
            label={t('llmConnectionsTab.testConnection')}
          >
            {testMutation.isPending ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <FlaskConical className="h-4 w-4" />}
          </IconButton>
        ) : null}
      </EditorFooter>
      {removal.dialog}
    </Modal>
  )
}

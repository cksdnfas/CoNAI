import { useCallback, useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, Loader2, LogIn, RefreshCw } from 'lucide-react'
import type { AgentCliUsageWindow, AgentRuntimeName } from '@conai/shared'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { SegmentedControl } from '@/components/common/segmented-control'
import { Button } from '@/components/ui/button'
import { EditorFooter } from '@/components/ui/editor-footer'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/loading-state'
import { Modal, ModalBody } from '@/components/ui/modal'
import { RowGroup } from '@/components/ui/row-group'
import { SettingRow } from '@/components/ui/setting-row'
import { Text } from '@/components/ui/text'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { CodexDeviceLoginDialog } from '@/features/image-generation/components/codex-device-login-dialog'
import { getCodexCliVersion, updateCodexCli } from '@/lib/api-image-generation-queue'
import { cancelClaudeLogin, deleteAgentCliApiKey, getAgentCliStatus, getAgentCliVersion, getClaudeLogin, refreshAgentCliUsage, saveAgentCliApiKey, startClaudeLogin, submitClaudeLoginCode, updateAgentCli } from '@/lib/api-agent-cli'
import { agentCliStatusQueryKey, agentCliUsageQueryKey, useAgentCliQueries } from './llm-agent-cli-queries'

type ClaudeAuthMode = 'oauth' | 'api_key'

function ClaudeLoginDialog({
  open,
  onClose,
  onSucceeded,
  authMethod = null,
  apiKeyStored = false,
}: {
  open: boolean
  onClose: () => void
  onSucceeded: () => void
  authMethod?: string | null
  apiKeyStored?: boolean
}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [selectedMode, setSelectedMode] = useState<ClaudeAuthMode | null>(null)
  const [code, setCode] = useState('')
  const [apiKey, setApiKey] = useState('')
  const queryClient = useQueryClient()
  const succeeded = useRef(false)
  const active = useRef(false)
  const mode: ClaudeAuthMode = selectedMode ?? (authMethod === 'api_key' ? 'api_key' : 'oauth')

  const start = useMutation({
    mutationFn: startClaudeLogin,
    onSuccess: (value) => {
      if (!active.current) { void cancelClaudeLogin().catch(() => {}); return }
      queryClient.setQueryData(['claude-cli-login'], value)
    },
  })
  const { mutate, reset } = start
  const login = useQuery({
    queryKey: ['claude-cli-login'],
    queryFn: getClaudeLogin,
    enabled: open && mode === 'oauth' && start.isSuccess,
    refetchInterval: (query) => ['pending', 'starting'].includes(query.state.data?.status ?? '') ? 2000 : false,
    retry: false,
  })
  const submit = useMutation({ mutationFn: submitClaudeLoginCode, onSuccess: () => { setCode(''); void login.refetch() } })
  const saveKey = useMutation({
    mutationFn: (key: string) => saveAgentCliApiKey('claude', key),
    onSuccess: (status) => {
      queryClient.setQueryData(agentCliStatusQueryKey('claude'), status)
      void queryClient.invalidateQueries({ queryKey: agentCliUsageQueryKey('claude') })
      void queryClient.invalidateQueries({ queryKey: ['claude-models'] })
      showSnackbar({ message: t({ ko: 'Claude Code API 키 저장 완료', en: 'Claude Code API key saved' }), tone: 'info' })
      setApiKey('')
      setSelectedMode(null)
      onSucceeded()
      onClose()
    },
  })
  const removeKey = useMutation({
    mutationFn: () => deleteAgentCliApiKey('claude'),
    onSuccess: (status) => {
      queryClient.setQueryData(agentCliStatusQueryKey('claude'), status)
      void queryClient.invalidateQueries({ queryKey: agentCliUsageQueryKey('claude') })
      void queryClient.invalidateQueries({ queryKey: ['claude-models'] })
      showSnackbar({ message: t({ ko: '저장된 Claude Code API 키를 지웠어', en: 'Saved Claude Code API key removed' }), tone: 'info' })
      setApiKey('')
      setSelectedMode(null)
      onSucceeded()
      onClose()
    },
  })
  const state = start.isSuccess ? login.data ?? start.data : null
  const oauthStarting = start.isPending || state?.status === 'starting'
  const keyBusy = saveKey.isPending || removeKey.isPending

  useEffect(() => {
    if (!open) {
      active.current = false
      return
    }
    active.current = true
    succeeded.current = false
    return () => { active.current = false; reset(); queryClient.removeQueries({ queryKey: ['claude-cli-login'] }) }
  }, [open, reset, queryClient])
  useEffect(() => {
    if (open && state?.status === 'succeeded' && !succeeded.current) {
      succeeded.current = true
      void queryClient.invalidateQueries({ queryKey: agentCliUsageQueryKey('claude') })
      void queryClient.invalidateQueries({ queryKey: ['claude-models'] })
      showSnackbar({ message: t({ ko: 'Claude Code 로그인 완료', en: 'Signed in to Claude Code' }), tone: 'info' })
      onSucceeded()
      onClose()
    }
  }, [open, state?.status, onSucceeded, onClose, queryClient, showSnackbar, t])

  const stopOAuth = () => {
    if (oauthStarting || state?.status === 'pending') void cancelClaudeLogin().catch(() => {})
    setCode('')
    submit.reset()
    reset()
    queryClient.removeQueries({ queryKey: ['claude-cli-login'] })
  }

  const changeMode = (next: string) => {
    const nextMode: ClaudeAuthMode = next === 'api_key' ? 'api_key' : 'oauth'
    if (nextMode === mode) return
    if (mode === 'oauth') stopOAuth()
    else { saveKey.reset(); removeKey.reset() }
    setSelectedMode(nextMode)
  }

  const close = () => {
    stopOAuth()
    setApiKey('')
    setSelectedMode(null)
    saveKey.reset()
    removeKey.reset()
    onClose()
  }

  const oauthError = start.error ?? submit.error ?? login.error
  const keyError = saveKey.error ?? removeKey.error

  return (
    <Modal
      open={open}
      onClose={close}
      title={t({ ko: 'Claude Code 인증', en: 'Claude Code authentication' })}
      size="md"
      headerContent={
        <SegmentedControl
          semantics="tabs"
          size="sm"
          fullWidth
          value={mode}
          onChange={changeMode}
          ariaLabel={t({ ko: '인증 방식', en: 'Authentication method' })}
          items={[
            { value: 'oauth', label: t({ ko: '계정 로그인', en: 'Account sign-in' }), disabled: keyBusy },
            { value: 'api_key', label: t({ ko: 'API 키', en: 'API key' }), disabled: keyBusy },
          ]}
        />
      }
    >
      {mode === 'oauth' ? (
        <ModalBody>
          <div className="space-y-4">
            {state?.status === 'pending' && state.verificationUrl ? <>
              <Button asChild className="w-full"><a href={state.verificationUrl} target="_blank" rel="noopener noreferrer">{t({ ko: '인증 페이지 열기', en: 'Open authentication page' })}</a></Button>
              <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); if (code.trim()) submit.mutate(code.trim()) }}>
                <Input type="password" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" aria-label={t({ ko: '인증 코드', en: 'Authorization code' })} placeholder={t({ ko: '코드가 나오면 붙여넣어', en: 'Paste the code if one shows' })} />
                <Button type="submit" disabled={!code.trim() || submit.isPending}>{t({ ko: '로그인', en: 'Sign in' })}</Button>
              </form>
            </> : oauthStarting ? (
              <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
                <Spinner size="sm" />
                <span>{t({ ko: '로그인 준비 중…', en: 'Preparing sign-in…' })}</span>
              </div>
            ) : !oauthError && state?.status !== 'failed' ? (
              <div className="flex justify-end">
                <Button onClick={() => { submit.reset(); mutate() }}>{t({ ko: '계정 로그인 시작', en: 'Start account sign-in' })}</Button>
              </div>
            ) : null}
            {oauthError || state?.status === 'failed' ? <>
              <Text variant="caption" tone="destructive">{oauthError instanceof Error ? oauthError.message : state?.message}</Text>
              <div className="flex justify-end">
                <Button onClick={() => { submit.reset(); mutate() }} disabled={start.isPending}>{t({ ko: '다시 시도', en: 'Try again' })}</Button>
              </div>
            </> : null}
          </div>
        </ModalBody>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); const trimmed = apiKey.trim(); if (trimmed && !keyBusy) saveKey.mutate(trimmed) }}>
          <ModalBody>
            <Field label={t({ ko: 'Anthropic API 키', en: 'Anthropic API key' })}>
              <Input
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={apiKeyStored ? t({ ko: '저장됨 · 새 키로 바꾸기', en: 'Saved · replace with a new key' }) : 'sk-ant-…'}
                autoComplete="off"
              />
            </Field>
            {keyError ? (
              <Text variant="caption" tone="destructive">
                {keyError instanceof Error ? keyError.message : t({ ko: 'API 키를 확인하지 못했어.', en: 'Could not check the API key.' })}
              </Text>
            ) : null}
          </ModalBody>
          <EditorFooter
            onDelete={apiKeyStored ? () => removeKey.mutate() : undefined}
            deleteLabel={t({ ko: '저장된 키 지우기', en: 'Remove saved key' })}
            deleting={removeKey.isPending}
            saveSubmit
            canSave={!keyBusy && apiKey.trim().length > 0}
            saving={saveKey.isPending}
          />
        </form>
      )}
    </Modal>
  )
}

function useMinuteClock() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60000)
    return () => window.clearInterval(timer)
  }, [])
  return now
}

/** Subscription windows as thin gauges: name, fill, percent, then when the window resets. */
export function AgentCliUsageBars({ windows }: { windows: AgentCliUsageWindow[] }) {
  const { t } = useI18n()
  const now = useMinuteClock()
  const windowLabel = (entry: AgentCliUsageWindow) => {
    const span = entry.window === 'weekly' ? t({ ko: '주간', en: 'Weekly' }) : entry.minutes && entry.minutes % 60 === 0 ? t({ ko: '{hours}시간', en: '{hours}h' }, { hours: entry.minutes / 60 }) : t({ ko: '세션', en: 'Session' })
    if (!entry.model) return span
    return entry.window === 'weekly' ? entry.model : `${entry.model} ${span}`
  }
  const resetLabel = (resetsAt: string | null) => {
    if (!resetsAt) return null
    const at = new Date(resetsAt)
    const minutes = Math.ceil((at.getTime() - now) / 60000)
    if (minutes <= 0) return t({ ko: '곧 리셋', en: 'Resetting' })
    if (minutes < 1440) {
      const hours = Math.floor(minutes / 60)
      const rest = minutes % 60
      return hours ? t({ ko: '{hours}시간 {minutes}분 뒤', en: 'in {hours}h {minutes}m' }, { hours, minutes: rest }) : t({ ko: '{minutes}분 뒤', en: 'in {minutes}m' }, { minutes: rest })
    }
    const pad = (value: number) => String(value).padStart(2, '0')
    return `${at.getMonth() + 1}/${at.getDate()} ${pad(at.getHours())}:${pad(at.getMinutes())}`
  }
  return <div className="mt-1.5 grid w-fit grid-cols-[auto_6rem_2.25rem_auto] items-center gap-x-2.5 gap-y-1 text-xs text-muted-foreground sm:grid-cols-[auto_8rem_2.25rem_auto]">
    {windows.map((entry) => <div key={entry.id} className="contents">
      <span>{windowLabel(entry)}</span>
      <span className="h-1 overflow-hidden rounded-full bg-foreground/10" role="meter" aria-label={windowLabel(entry)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={entry.usedPercent}>
        <span className={`block h-full rounded-full ${entry.usedPercent >= 100 ? 'bg-destructive' : entry.usedPercent >= 80 ? 'bg-warning' : 'bg-foreground/60'}`} style={{ width: `${entry.usedPercent}%` }} />
      </span>
      <span className="text-right tabular-nums text-foreground">{entry.usedPercent}%</span>
      <span className="tabular-nums">{resetLabel(entry.resetsAt)}</span>
    </div>)}
  </div>
}

/** One row per CLI; pi (the in-process agent SDK of pi chats) has no sign-in or usage, only status, version and update. */
function AgentCliRow({ agent }: { agent: AgentRuntimeName }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const { showSnackbar } = useSnackbar()
  const [loginOpen, setLoginOpen] = useState(false)
  const cli = agent === 'pi' ? null : agent
  const name = agent === 'codex' ? 'Codex' : agent === 'claude' ? 'Claude Code' : 'pi'
  const versionKey = [agent === 'codex' ? 'codex-cli-version' : agent === 'claude' ? 'claude-cli-version' : 'pi-runtime-version']
  const { status, usage } = useAgentCliQueries(agent)
  const authenticated = status.data?.authenticated === true
  const isApiKeyAuth = authenticated && status.data?.authMethod === 'api_key'
  const version = useQuery({ queryKey: versionKey, queryFn: () => agent === 'codex' ? getCodexCliVersion() : getAgentCliVersion(agent).then((data) => ({ success: true, data })), retry: false, staleTime: 3600000, refetchInterval: (query) => query.state.data?.data.updating ? 2000 : false })
  const refreshStatus = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: agentCliStatusQueryKey(agent) })
    void queryClient.invalidateQueries({ queryKey: agentCliUsageQueryKey(agent) })
    void queryClient.invalidateQueries({ queryKey: ['codex-generation-status'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-generation-models'] })
    void queryClient.invalidateQueries({ queryKey: ['claude-models'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-chat-status'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-chat-profiles'] })
  }, [agent, queryClient])
  const closeLogin = useCallback(() => setLoginOpen(false), [])
  const update = useMutation({
    mutationFn: () => agent === 'codex' ? updateCodexCli() : updateAgentCli(agent).then((data) => ({ success: true, data })),
    onSuccess: (result) => { queryClient.setQueryData(versionKey, result); refreshStatus(); showSnackbar({ message: t({ ko: '{name} 설치/업데이트 완료', en: '{name} installed/updated' }, { name }), tone: 'info' }) },
    onError: (error) => showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '업데이트 실패', en: 'Update failed' }), tone: 'error' }),
  })
  const refresh = useMutation({
    mutationFn: async () => {
      await queryClient.cancelQueries({ queryKey: agentCliUsageQueryKey(agent) })
      const [versionResult, usageResult] = await Promise.allSettled([
        agent === 'codex' ? getCodexCliVersion({ refresh: true }) : getAgentCliVersion(agent, true).then((data) => ({ success: true, data })),
        // pi: load the runtime once; API key auth has no subscription usage windows to renew.
        cli ? (isApiKeyAuth ? getAgentCliStatus(cli) : refreshAgentCliUsage(cli)) : getAgentCliStatus('pi', true),
      ])
      if (versionResult.status === 'fulfilled') queryClient.setQueryData(versionKey, versionResult.value)
      if (cli && !isApiKeyAuth && usageResult.status === 'fulfilled') queryClient.setQueryData(agentCliUsageQueryKey(agent), usageResult.value)
      if (versionResult.status === 'rejected') throw versionResult.reason
      if (usageResult.status === 'rejected') throw usageResult.reason
    },
    onSettled: refreshStatus,
    onError: (error) => showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '상태 확인 실패', en: 'Status check failed' }), tone: 'error' }),
  })
  const info = version.data?.data
  const busy = update.isPending || info?.updating === true
  const upToDate = Boolean(info?.current && info.latest && !info.updateAvailable)
  const installOrUpdate = async () => {
    const allowed = await confirm({ title: t({ ko: '{name} 설치/업데이트', en: 'Install/update {name}' }, { name }), description: t({ ko: '진행 중인 작업이 있으면 업데이트할 수 없어. 서버에 최신 버전을 설치할까?', en: 'Updates are blocked while work is running. Install the latest version on the server?' }), confirmLabel: t({ ko: '설치/업데이트', en: 'Install/update' }) })
    if (allowed) update.mutate()
  }
  const stateLabel = status.isPending
    ? t({ ko: '확인 중', en: 'Checking' })
    : status.isError
      ? t({ ko: '확인 실패', en: 'Check failed' })
      : !status.data?.installed
        ? t({ ko: '미설치', en: 'Not installed' })
        : !cli
          ? (status.data.message ? t({ ko: '불러오기 실패', en: 'Failed to load' }) : t({ ko: '사용 가능', en: 'Ready' }))
          : isApiKeyAuth
            ? t({ ko: 'API 키 인증됨', en: 'API key configured' })
            : status.data.authenticated
              ? t({ ko: '인증됨', en: 'Authenticated' })
              : t({ ko: '로그인 필요', en: 'Sign-in required' })
  const stateTip = isApiKeyAuth
    ? (status.data?.apiKeyStored ? t({ ko: '앱에 저장된 API 키', en: 'API key stored in app' }) : t({ ko: '서버 환경 변수 API 키', en: 'API key from server environment' }))
    : (status.data?.authMethod ?? stateLabel)
  const usageWindows = authenticated && !isApiKeyAuth ? usage.data?.windows ?? [] : []
  return <>
    <SettingRow align={usageWindows.length ? 'start' : 'center'} label={<>
      <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {name}
        {info?.current ? <span className="font-mono text-xs text-muted-foreground">v{info.current}</span> : null}
        <Tip content={stateTip}>
          <span className="text-xs text-muted-foreground">{stateLabel}</span>
        </Tip>
        <span className={`text-xs ${info?.updateAvailable ? 'text-primary-text' : 'text-muted-foreground'}`}>
          {busy ? t({ ko: '업데이트 중…', en: 'Updating…' }) : version.isPending ? t({ ko: '버전 확인 중…', en: 'Checking version…' }) : info?.updateAvailable ? t({ ko: '→ v{version} 업데이트 가능', en: '→ v{version} available' }, { version: info.latest ?? '' }) : upToDate ? t({ ko: '최신 버전', en: 'Up to date' }) : info?.current ? t({ ko: '최신 버전 확인 실패', en: 'Latest version unavailable' }) : null}
        </span>
      </span>
      {(status.error || version.error || status.data?.message || info?.message) ? <span className="mt-0.5 block text-xs text-destructive">{status.error instanceof Error ? status.error.message : version.error instanceof Error ? version.error.message : status.data?.message ?? info?.message}</span> : null}
      {usageWindows.length ? <AgentCliUsageBars windows={usageWindows} /> : authenticated && !isApiKeyAuth && usage.data?.message ? <span className="mt-0.5 block text-xs text-muted-foreground">{usage.data.message}</span> : null}
      {authenticated && !isApiKeyAuth && usage.error instanceof Error ? <span className="mt-0.5 block text-xs text-destructive">{usage.error.message}</span> : null}
    </>}>
      <IconButton variant="ghost" size="icon-sm" disabled={busy || refresh.isPending} label={t({ ko: '{name} 상태 새로고침', en: 'Refresh {name} status' }, { name })} onClick={() => refresh.mutate()}><RefreshCw className={refresh.isPending ? 'animate-spin' : undefined} /></IconButton>
      {cli ? <IconButton variant="secondary" size="icon-sm" disabled={busy || refresh.isPending || !status.data?.installed} onClick={() => setLoginOpen(true)} label={status.data?.authenticated ? t({ ko: '{name} 인증 설정', en: 'Configure {name} authentication' }, { name }) : t({ ko: '{name} 로그인', en: 'Sign in to {name}' }, { name })}><LogIn /></IconButton> : null}
      <IconButton variant="secondary" size="icon-sm" disabled={busy || refresh.isPending || version.isPending || upToDate} onClick={() => void installOrUpdate()} label={busy ? t({ ko: '업데이트 중…', en: 'Updating…' }) : !info?.current ? t({ ko: '{name} 설치', en: 'Install {name}' }, { name }) : upToDate ? t({ ko: '이미 최신 버전', en: 'Already up to date' }) : t({ ko: '{name} 업데이트', en: 'Update {name}' }, { name })}>{busy ? <Loader2 className="animate-spin" /> : <Download />}</IconButton>
    </SettingRow>
    {agent === 'codex'
      ? <CodexDeviceLoginDialog open={loginOpen} onClose={closeLogin} onSucceeded={refreshStatus} authMethod={status.data?.authMethod ?? null} apiKeyStored={status.data?.apiKeyStored === true} />
      : agent === 'claude'
        ? <ClaudeLoginDialog open={loginOpen} onClose={closeLogin} onSucceeded={refreshStatus} authMethod={status.data?.authMethod ?? null} apiKeyStored={status.data?.apiKeyStored === true} />
        : null}
  </>
}

export function AgentCliSettings() {
  const { t } = useI18n()
  const auth = useAuthStatusQuery()
  if (auth.data?.isAdmin !== true) return null
  return <RowGroup heading={t({ ko: 'CLI 인증과 업데이트', en: 'CLI authentication and updates' })}>
    <AgentCliRow agent="codex" />
    <AgentCliRow agent="claude" />
    <AgentCliRow agent="pi" />
  </RowGroup>
}

import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Copy } from 'lucide-react'
import { SegmentedControl } from '@/components/common/segmented-control'
import { Button } from '@/components/ui/button'
import { EditorFooter } from '@/components/ui/editor-footer'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/loading-state'
import { Modal, ModalBody } from '@/components/ui/modal'
import { Text } from '@/components/ui/text'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import { deleteAgentCliApiKey, saveAgentCliApiKey } from '@/lib/api-agent-cli'
import { cancelCodexDeviceLogin, getCodexDeviceLogin, startCodexDeviceLogin } from '@/lib/api-image-generation-queue'
import { copyTextToClipboard } from '@/lib/clipboard'
import { getErrorMessage } from '../image-generation-shared'

const CODEX_DEVICE_LOGIN_QUERY_KEY = ['codex-device-login'] as const
const CODEX_DEVICE_LOGIN_POLL_MS = 2000

type AuthMode = 'oauth' | 'api_key'

type CodexDeviceLoginDialogProps = {
  open: boolean
  onClose: () => void
  onSucceeded: () => void
  authMethod?: string | null
  apiKeyStored?: boolean
}

/** Admin-only modal for Codex sign-in via ChatGPT device OAuth or an OpenAI API key. */
export function CodexDeviceLoginDialog({
  open,
  onClose,
  onSucceeded,
  authMethod = null,
  apiKeyStored = false,
}: CodexDeviceLoginDialogProps) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const succeededRef = useRef(false)
  const activeRef = useRef(false)
  const [selectedMode, setSelectedMode] = useState<AuthMode | null>(null)
  const [apiKey, setApiKey] = useState('')
  const mode: AuthMode = selectedMode ?? (authMethod === 'api_key' ? 'api_key' : 'oauth')

  const invalidateCodexQueries = () => {
    void queryClient.invalidateQueries({ queryKey: ['agent-cli-status', 'codex'] })
    void queryClient.invalidateQueries({ queryKey: ['agent-cli-usage', 'codex'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-generation-status'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-generation-models'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-chat-status'] })
  }

  const startMutation = useMutation({
    mutationFn: startCodexDeviceLogin,
    onSuccess: (result) => {
      if (!activeRef.current) {
        void cancelCodexDeviceLogin().catch(() => {})
        return
      }
      queryClient.setQueryData(CODEX_DEVICE_LOGIN_QUERY_KEY, result)
    },
  })
  const { mutate: startLogin, reset: resetStart } = startMutation

  const loginQuery = useQuery({
    queryKey: CODEX_DEVICE_LOGIN_QUERY_KEY,
    queryFn: getCodexDeviceLogin,
    enabled: open && mode === 'oauth' && startMutation.isSuccess,
    refetchInterval: (query) => (query.state.data?.data.status === 'pending' ? CODEX_DEVICE_LOGIN_POLL_MS : false),
  })

  const saveKeyMutation = useMutation({
    mutationFn: (key: string) => saveAgentCliApiKey('codex', key),
    onSuccess: (status) => {
      queryClient.setQueryData(['agent-cli-status', 'codex'], status)
      invalidateCodexQueries()
      showSnackbar({ message: t({ ko: 'Codex API 키 저장 완료', en: 'Codex API key saved' }), tone: 'info' })
      setApiKey('')
      setSelectedMode(null)
      onSucceeded()
      onClose()
    },
  })

  const removeKeyMutation = useMutation({
    mutationFn: () => deleteAgentCliApiKey('codex'),
    onSuccess: (status) => {
      queryClient.setQueryData(['agent-cli-status', 'codex'], status)
      invalidateCodexQueries()
      showSnackbar({ message: t({ ko: '저장된 Codex API 키를 지웠어', en: 'Saved Codex API key removed' }), tone: 'info' })
      setApiKey('')
      setSelectedMode(null)
      onSucceeded()
      onClose()
    },
  })

  const loginState = startMutation.isSuccess ? loginQuery.data?.data ?? startMutation.data.data : null
  const loginStatus = loginState?.status ?? null
  const isPending = loginStatus === 'pending'
  const isStarting = startMutation.isPending || loginStatus === 'starting'
  const keyBusy = saveKeyMutation.isPending || removeKeyMutation.isPending

  useEffect(() => {
    if (!open) {
      activeRef.current = false
      return
    }

    activeRef.current = true
    succeededRef.current = false
    return () => {
      activeRef.current = false
      resetStart()
      queryClient.removeQueries({ queryKey: CODEX_DEVICE_LOGIN_QUERY_KEY })
    }
  }, [open, queryClient, resetStart])

  useEffect(() => {
    if (!open || loginStatus !== 'succeeded' || succeededRef.current) {
      return
    }

    succeededRef.current = true
    void queryClient.invalidateQueries({ queryKey: ['agent-cli-status', 'codex'] })
    void queryClient.invalidateQueries({ queryKey: ['agent-cli-usage', 'codex'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-generation-status'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-generation-models'] })
    void queryClient.invalidateQueries({ queryKey: ['codex-chat-status'] })
    showSnackbar({ message: t({ ko: 'Codex 로그인 완료', en: 'Signed in to Codex' }), tone: 'info' })
    onSucceeded()
    onClose()
  }, [loginStatus, onClose, onSucceeded, open, queryClient, showSnackbar, t])

  const stopOAuth = () => {
    if (isPending || isStarting) {
      void cancelCodexDeviceLogin().catch(() => {})
    }
    resetStart()
    queryClient.removeQueries({ queryKey: CODEX_DEVICE_LOGIN_QUERY_KEY })
  }

  const handleModeChange = (next: string) => {
    const nextMode: AuthMode = next === 'api_key' ? 'api_key' : 'oauth'
    if (nextMode === mode) return
    if (mode === 'oauth') stopOAuth()
    else {
      saveKeyMutation.reset()
      removeKeyMutation.reset()
    }
    setSelectedMode(nextMode)
  }

  const handleClose = () => {
    stopOAuth()
    setApiKey('')
    setSelectedMode(null)
    saveKeyMutation.reset()
    removeKeyMutation.reset()
    onClose()
  }

  const handleCopyCode = async () => {
    if (!loginState?.userCode) {
      return
    }

    try {
      await copyTextToClipboard(loginState.userCode)
      showSnackbar({ message: t({ ko: '코드 복사했어', en: 'Code copied' }), tone: 'info' })
    } catch {
      showSnackbar({ message: t({ ko: '복사 실패', en: 'Copy failed' }), tone: 'error' })
    }
  }

  const errorMessage = startMutation.isError
    ? getErrorMessage(startMutation.error, t({ ko: 'Codex 로그인을 시작하지 못했어.', en: 'Could not start the Codex sign-in.' }))
    : loginStatus === 'failed'
      ? loginState?.message || t({ ko: 'Codex 로그인 실패', en: 'Codex sign-in failed' })
      : loginStatus === 'cancelled'
        ? t({ ko: '로그인이 중단됐어.', en: 'The sign-in was stopped.' })
        : null
  const verificationUrl = loginState?.verificationUrl?.startsWith('https://') ? loginState.verificationUrl : null
  const keyError = saveKeyMutation.error ?? removeKeyMutation.error

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={t({ ko: 'Codex 인증', en: 'Codex authentication' })}
      size="md"
      headerContent={
        <SegmentedControl
          semantics="tabs"
          size="sm"
          fullWidth
          value={mode}
          onChange={handleModeChange}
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
          {errorMessage ? (
            <div className="space-y-4">
              <Text variant="caption" tone="destructive" className="whitespace-pre-wrap break-words">{errorMessage}</Text>
              <div className="flex justify-end">
                <Button onClick={() => startLogin()}>{t({ ko: '다시 시도', en: 'Try again' })}</Button>
              </div>
            </div>
          ) : isPending && loginState?.userCode ? (
            <div className="space-y-5">
              <div className="flex items-center justify-center gap-2">
                <span className="select-all font-mono text-3xl font-semibold tracking-widest text-foreground">{loginState.userCode}</span>
                <IconButton variant="ghost" size="icon-sm" onClick={() => void handleCopyCode()} label={t({ ko: '코드 복사', en: 'Copy code' })}>
                  <Copy />
                </IconButton>
              </div>
              {verificationUrl ? (
                <Button asChild className="w-full">
                  <a href={verificationUrl} target="_blank" rel="noopener noreferrer">
                    {t({ ko: '인증 페이지 열기', en: 'Open sign-in page' })}
                  </a>
                </Button>
              ) : null}
              <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <Spinner size="sm" />
                <span>{t({ ko: '승인 기다리는 중…', en: 'Waiting for approval…' })}</span>
              </div>
            </div>
          ) : isStarting ? (
            <div className="flex items-center justify-center gap-2 py-6 text-sm text-muted-foreground">
              <Spinner size="sm" />
              <span>{t({ ko: '코드 받는 중…', en: 'Getting a code…' })}</span>
            </div>
          ) : (
            <div className="flex justify-end">
              <Button onClick={() => startLogin()}>{t({ ko: '계정 로그인 시작', en: 'Start account sign-in' })}</Button>
            </div>
          )}
        </ModalBody>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); const trimmed = apiKey.trim(); if (trimmed && !keyBusy) saveKeyMutation.mutate(trimmed) }}>
          <ModalBody>
            <Field label={t({ ko: 'OpenAI API 키', en: 'OpenAI API key' })}>
              <Input
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={apiKeyStored ? t({ ko: '저장됨 · 새 키로 바꾸기', en: 'Saved · replace with a new key' }) : 'sk-…'}
                autoComplete="off"
              />
            </Field>
            {keyError ? (
              <Text variant="caption" tone="destructive">
                {getErrorMessage(keyError, t({ ko: 'API 키를 확인하지 못했어.', en: 'Could not check the API key.' }))}
              </Text>
            ) : null}
          </ModalBody>
          <EditorFooter
            onDelete={apiKeyStored ? () => removeKeyMutation.mutate() : undefined}
            deleteLabel={t({ ko: '저장된 키 지우기', en: 'Remove saved key' })}
            deleting={removeKeyMutation.isPending}
            saveSubmit
            canSave={!keyBusy && apiKey.trim().length > 0}
            saving={saveKeyMutation.isPending}
          />
        </form>
      )}
    </Modal>
  )
}

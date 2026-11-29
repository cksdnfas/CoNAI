import { useState } from 'react'
import { IMAGE_API_PROVIDER_LABELS, type ImageApiProvider } from '@conai/shared'
import { EditorFooter } from '@/components/ui/editor-footer'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Modal, ModalBody } from '@/components/ui/modal'
import { Text } from '@/components/ui/text'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { deleteImageApiKey, saveImageApiKey } from '@/lib/api-image-api'
import { getErrorMessage } from '../image-generation-shared'

/** Admin-only key entry for one image API provider; the server checks the key before storing it. */
export function ImageApiKeyModal({ provider, configured, open, onClose, onChanged }: {
  provider: ImageApiProvider
  configured: boolean
  open: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const { t } = useI18n()
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const close = () => { setApiKey(''); setError(null); onClose() }
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await action()
      onChanged()
      close()
    } catch (caught) {
      setError(getErrorMessage(caught, t({ ko: 'API 키를 확인하지 못했어.', en: 'Could not check the API key.' })))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} onClose={close} title={t({ ko: '{provider} API 키', en: '{provider} API key' }, { provider: IMAGE_API_PROVIDER_LABELS[provider] })} size="md">
      <ModalBody>
        <Field label={t({ ko: 'API 키', en: 'API key' })}>
          <Input
            type="password"
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={configured ? t({ ko: '저장됨 · 새 키로 바꾸기', en: 'Saved · replace with a new key' }) : provider === 'openai' ? 'sk-…' : 'AIza…'}
            autoComplete="off"
          />
        </Field>
        {error ? <Text variant="caption" tone="destructive">{error}</Text> : null}
        {configured ? (
          <div>
            <Button variant="destructive-ghost" size="sm" disabled={busy} onClick={() => void run(() => deleteImageApiKey(provider))}>
              {t({ ko: '저장된 키 지우기', en: 'Remove saved key' })}
            </Button>
          </div>
        ) : null}
      </ModalBody>
      <EditorFooter onSave={() => void run(() => saveImageApiKey(provider, apiKey.trim()))} canSave={!busy && apiKey.trim().length > 0} saving={busy} />
    </Modal>
  )
}

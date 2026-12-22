import { useSnackbar } from '@/components/ui/snackbar-context'
import { createSessionStore } from '@/features/files/session-store'
import { useI18n } from '@/i18n'
import { ApiRequestError } from '@/lib/api-request'
import { getErrorMessage } from '@/lib/error-message'
import { guardUnload } from '@/lib/use-unload-guard'
import { ProgressCard } from './progress-card'

/** The bulk saves this tab started, by card key. Outside React: the cards render in the snackbar stack. */
const bulkSaves = createSessionStore<Record<string, { done: number; stopping: boolean }>>({})
const useBulkSaves = bulkSaves.useValue
const setBulkSave = (key: string, change: { done?: number; stopping?: boolean }) => {
  const all = bulkSaves.get()
  bulkSaves.set({ ...all, [key]: { ...(all[key] ?? { done: 0, stopping: false }), ...change } })
}

function BulkSaveCard({ saveKey, label, total }: { saveKey: string; label: string; total: number }) {
  const { done, stopping } = useBulkSaves()[saveKey]
  return <ProgressCard label={label} processed={done} total={total} isStopping={stopping} onCancel={() => setBulkSave(saveKey, { stopping: true })} />
}

/**
 * Save a selection one item after another: a card with the count outlives the selection bar and the page, then says how
 * it went. An item that fails does not stop the rest, a sign-out does. Resolves when it ends.
 */
export function useBulkSave() {
  const { t, formatNumber } = useI18n()
  const { showSnackbar, closeSnackbar } = useSnackbar()

  return async <Item,>(label: string, items: Item[], save: (item: Item) => Promise<{ status: 'saved' | 'exists'; hidden?: boolean }>) => {
    const key = `bulk-save:${Object.keys(bulkSaves.get()).length}`
    const count = { saved: 0, exists: 0, hidden: 0, failed: 0 }
    let done = 0
    let reason = ''
    let signedOut = false
    // This tab does the saving: a reload would drop the rest.
    const releaseUnload = guardUnload()
    setBulkSave(key, { done })
    showSnackbar({ key, message: label, content: <BulkSaveCard saveKey={key} label={label} total={items.length} />, durationMs: null })
    for (const item of items) {
      if (bulkSaves.get()[key].stopping) break
      try {
        const result = await save(item)
        count[result.status] += 1
        if (result.hidden) count.hidden += 1
      } catch (error) {
        signedOut = error instanceof ApiRequestError && error.status === 401
        if (signedOut) break
        count.failed += 1
        reason ||= getErrorMessage(error, '')
      }
      done += 1
      setBulkSave(key, { done })
    }
    releaseUnload()
    if (signedOut) {
      closeSnackbar(key)
      return
    }

    const part = (value: number, text: { ko: string; en: string }) => (value ? t(text, { count: formatNumber(value) }) : null)
    const isFailure = count.failed > 0 && !count.saved && !count.exists
    const line = [
      done < items.length ? t({ ko: '저장을 멈췄어', en: 'Stopped saving' }) : null,
      part(count.saved, { ko: '{count}개 저장했어', en: 'Saved {count}' }),
      part(count.exists, { ko: '{count}개는 이미 있어', en: '{count} already there' }),
      part(count.failed, { ko: '{count}개는 저장하지 못했어', en: '{count} could not be saved' }),
      isFailure ? reason : null,
      part(count.hidden, { ko: '{count}개는 등급 때문에 갤러리에서 숨겨져', en: '{count} hidden from the gallery by rating' }),
    ]
    showSnackbar({ key, tone: isFailure ? 'error' : 'info', message: line.filter(Boolean).join(' · '), durationMs: 6000 })
  }
}

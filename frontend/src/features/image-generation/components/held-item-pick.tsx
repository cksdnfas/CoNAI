import { useEffectEvent, useLayoutEffect } from 'react'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { getErrorMessage } from '@/lib/error-message'
import { dropGenerationItem, markGenerationItemTaken } from '../history-settings-load-store'

/**
 * Loads the character or art style sent by 생성에 쓰기 and picks it, as choosing it in the button's picker would. The item
 * stays held until its load is done or declined, so a form that mounts again (its layout arriving, another tab) asks again.
 */
export function HeldItemPick<T>({ nonce, load, onPick, failMessage }: {
  nonce: number
  load: () => Promise<T>
  onPick: (value: T) => void
  failMessage: string
}) {
  const { showSnackbar } = useSnackbar()
  const start = useEffectEvent(() => load())
  const pick = useEffectEvent((value: T) => onPick(value))
  const fail = useEffectEvent((error: unknown) => {
    dropGenerationItem(nonce)
    showSnackbar({ message: getErrorMessage(error, failMessage), tone: 'error' })
  })

  // Before paint, so the strip above the form never flashes the item.
  useLayoutEffect(() => {
    let left = false
    markGenerationItemTaken(nonce, true)
    start().then((value) => { if (!left) pick(value) }, (error: unknown) => { if (!left) fail(error) })
    return () => {
      left = true
      markGenerationItemTaken(nonce, false)
    }
  }, [nonce])
  return null
}

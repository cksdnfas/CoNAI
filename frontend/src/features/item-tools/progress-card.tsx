import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { useI18n } from '@/i18n'

/** What a snackbar card shows of background work. The snackbar stack is a live region, so the running count is not read out. */
export function ProgressCard({ label, processed, total, isStopping, onCancel }: {
  label: string
  processed: number
  /** 0 while it is not known yet. */
  total: number
  isStopping: boolean
  onCancel: () => void
}) {
  const { t, formatNumber } = useI18n()
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span>
          {label}
          {total ? <span aria-hidden className="ml-2 tabular-nums text-muted-foreground">{formatNumber(processed)}/{formatNumber(total)}</span> : null}
        </span>
        <Button variant="link" size="xs" disabled={isStopping} onClick={onCancel}>{t({ ko: '취소', en: 'Cancel' })}</Button>
      </div>
      <Progress size="sm" value={total ? processed : null} max={total || undefined} aria-label={label} />
    </div>
  )
}

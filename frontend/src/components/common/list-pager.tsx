import { Button } from '@/components/ui/button'
import { Text } from '@/components/ui/text'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

/** Previous / next under a paged list, at its end, with the shown range (`101–200 / 342`). Nothing when the list fits one page. */
export function ListPager({ hasPrevious, hasNext, onPrevious, onNext, rangeLabel, className }: { hasPrevious: boolean; hasNext: boolean; onPrevious: () => void; onNext: () => void; rangeLabel?: string; className?: string }) {
  const { t } = useI18n()
  if (!hasPrevious && !hasNext) return null
  return (
    <div className={cn('flex items-center justify-end gap-2', className)}>
      {rangeLabel ? <Text variant="caption" className="tabular-nums">{rangeLabel}</Text> : null}
      <Button variant="ghost" size="sm" disabled={!hasPrevious} onClick={onPrevious}>{t({ ko: '이전', en: 'Previous' })}</Button>
      <Button variant="ghost" size="sm" disabled={!hasNext} onClick={onNext}>{t({ ko: '다음', en: 'Next' })}</Button>
    </div>
  )
}

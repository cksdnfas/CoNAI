import { ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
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

/** Compact ‹ 1/N › row under a small inline list or card. Nothing when the list fits one page. */
export function CompactPager({ page, pages, onPageChange, summary, className }: {
  page: number; pages: number; onPageChange: (next: number) => void; summary?: string; className?: string
}) {
  const { t } = useI18n()
  if (pages <= 1) return null
  return (
    <div className={cn('flex items-center gap-0.5 text-xs text-muted-foreground', className)}>
      {summary ? <span className="min-w-0 flex-1 truncate tabular-nums">{summary}</span> : <span className="flex-1" />}
      <IconButton size="icon-xs" variant="ghost" label={t({ ko: '이전', en: 'Previous' })} disabled={page <= 0} onClick={() => onPageChange(page - 1)}><ChevronLeft /></IconButton>
      <span className="min-w-[3ch] text-center tabular-nums">{page + 1}/{pages}</span>
      <IconButton size="icon-xs" variant="ghost" label={t({ ko: '다음', en: 'Next' })} disabled={page >= pages - 1} onClick={() => onPageChange(page + 1)}><ChevronRight /></IconButton>
    </div>
  )
}

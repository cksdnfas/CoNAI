import { useI18n } from '@/i18n'

const pad = (value: number) => String(value).padStart(2, '0')

/** The viewer's calendar day of a moment, `2026-12-25`; without one, today. */
export function localDay(value: Date | string = new Date()) {
  const date = new Date(value)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Local midnight of a day, `shift` days later. */
function dayStart(day: string, shift = 0) {
  const [year, month, date] = day.split('-').map(Number)
  return new Date(year, month - 1, date + shift)
}

export type AudioDateRange = 'today' | 'week' | 'month' | 'all' | 'custom'
const DAYS_BACK = { today: 0, week: 6, month: 29 }

/** UTC instants of a range of local days, `to` exclusive; `from` and `to` are days, used by 'custom'. */
export function dateBounds({ range, from, to }: { range: AudioDateRange; from: string; to: string }): { from?: string; to?: string } {
  if (range === 'all') return {}
  if (range !== 'custom') return { from: dayStart(localDay(), -DAYS_BACK[range]).toISOString() }
  return { from: from ? dayStart(from).toISOString() : undefined, to: to ? dayStart(to, 1).toISOString() : undefined }
}

/** 오늘, 어제, 12월 23일 (with the year when it is not this one). */
export function useDayLabel() {
  const { t, formatDate } = useI18n()
  return (day: string | null) => {
    if (!day) return t({ ko: '채택일 없음', en: 'No adoption date' })
    const today = localDay()
    if (day === today) return t({ ko: '오늘', en: 'Today' })
    if (day === localDay(dayStart(today, -1))) return t({ ko: '어제', en: 'Yesterday' })
    return formatDate(dayStart(day), { month: 'long', day: 'numeric', ...(day.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' } : {}) })
  }
}

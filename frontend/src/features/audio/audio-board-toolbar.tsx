import { CalendarDays, ChevronDown } from 'lucide-react'
import { PageToolbar } from '@/components/common/page-toolbar'
import { ToolbarSearchField } from '@/components/common/search-field'
import { SegmentedControl } from '@/components/common/segmented-control'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select } from '@/components/ui/select'
import { useI18n } from '@/i18n'
import type { AudioFolder } from '@/lib/api-audio'
import type { AudioBoardPage } from '@/lib/api-audio-board'
import { localDay, type AudioDateRange } from './audio-dates'
import { AudioVolume } from './audio-playback'

export interface AudioBoardView {
  segment: 'unconfirmed' | 'all' | 'comments'
  basis: 'created' | 'adopted'
  range: AudioDateRange
  /** Local days, used by range 'custom'. */
  from: string
  to: string
  folderId: string
  search: string
}
export const initialBoardView: AudioBoardView = { segment: 'unconfirmed', basis: 'created', range: 'all', from: '', to: '', folderId: '', search: '' }

function DateFilter({ view, onChange }: { view: AudioBoardView; onChange: (change: Partial<AudioBoardView>) => void }) {
  const { t } = useI18n()
  const bases = [{ value: 'created', label: t({ ko: '생성일', en: 'Created' }) }, { value: 'adopted', label: t({ ko: '채택일', en: 'Adopted' }) }]
  const ranges = [
    { value: 'today', label: t({ ko: '오늘', en: 'Today' }) }, { value: 'week', label: t({ ko: '7일', en: '7 days' }) },
    { value: 'month', label: t({ ko: '30일', en: '30 days' }) }, { value: 'all', label: t({ ko: '전체', en: 'All' }) },
  ]
  const everything = t({ ko: '전체 기간', en: 'Any date' })
  const comments = view.segment === 'comments'
  const recent = view.range === 'week' ? t({ ko: '최근 7일', en: 'Last 7 days' }) : view.range === 'month' ? t({ ko: '최근 30일', en: 'Last 30 days' }) : t({ ko: '오늘', en: 'Today' })
  const range = view.range === 'custom' ? `${view.from.slice(5)} ~ ${view.to.slice(5)}` : view.range === 'all' ? everything : recent
  const pickDay = (day: Partial<Pick<AudioBoardView, 'from' | 'to'>>) => {
    const next = { ...(view.range === 'custom' ? { from: view.from, to: view.to } : { from: '', to: '' }), ...day }
    onChange({ ...next, range: next.from || next.to ? 'custom' : 'all' })
  }
  return (
    <Popover>
      <PopoverTrigger asChild>
        {/* Comments are not dated by a take: the whole period is always listed. */}
        <Button variant="subtle" size="sm" disabled={comments}>
          <CalendarDays />{comments ? everything : `${bases.find((entry) => entry.value === view.basis)?.label} · ${range}`}<ChevronDown />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 space-y-3">
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{t({ ko: '날짜 기준', en: 'Date' })}</p>
          <SegmentedControl fullWidth ariaLabel={t({ ko: '날짜 기준', en: 'Date' })} value={view.basis} items={bases} onChange={(basis) => onChange({ basis: basis as AudioBoardView['basis'] })} />
        </div>
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{t({ ko: '기간', en: 'Period' })}</p>
          <SegmentedControl fullWidth ariaLabel={t({ ko: '기간', en: 'Period' })} value={view.range} items={ranges} onChange={(value) => onChange({ range: value as AudioDateRange, from: '', to: '' })} />
        </div>
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">{t({ ko: '직접 선택', en: 'Custom' })}</p>
          <div className="flex items-center gap-1.5">
            <Input type="date" className="min-w-0 flex-1" aria-label={t({ ko: '시작일', en: 'From' })} value={view.from} max={view.to || localDay()} onChange={(event) => pickDay({ from: event.target.value })} />
            <span className="text-muted-foreground">~</span>
            <Input type="date" className="min-w-0 flex-1" aria-label={t({ ko: '종료일', en: 'To' })} value={view.to} min={view.from} max={localDay()} onChange={(event) => pickDay({ to: event.target.value })} />
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

export function AudioBoardToolbar({ title, view, onChange, counts, folders }: {
  /** The chosen project where the sidebar that shows it is a drawer. */
  title?: string
  view: AudioBoardView
  onChange: (change: Partial<AudioBoardView>) => void
  counts?: AudioBoardPage['counts']
  /** Groups of the chosen project; null while every project is listed. */
  folders: AudioFolder[] | null
}) {
  const { t } = useI18n()
  const label = (text: string, count?: number) => <>{text}{count === undefined ? null : <span className="font-normal tabular-nums">{count}</span>}</>
  return (
    <PageToolbar title={title} pageTitle={title ? undefined : t({ ko: '오디오 검수', en: 'Audio review' })}
      // On a phone the wrapped toolbar would cover too much of the list.
      sticky={!title}
      start={<div className="flex min-w-0 flex-wrap items-center gap-2">
        <SegmentedControl ariaLabel={t({ ko: '검수 목록', en: 'Review list' })} value={view.segment} onChange={(segment) => onChange({ segment: segment as AudioBoardView['segment'] })} items={[
          { value: 'unconfirmed', label: label(t({ ko: '미확인', en: 'Unconfirmed' }), counts?.unconfirmed) },
          { value: 'all', label: t({ ko: '전체', en: 'All' }) },
          { value: 'comments', label: label(t({ ko: '코멘트', en: 'Comments' }), counts?.pending_comments) },
        ]} />
        <DateFilter view={view} onChange={onChange} />
        {folders ? (
          <Select className="w-auto max-w-44" aria-label={t({ ko: '그룹', en: 'Group' })} value={view.folderId} onChange={(event) => onChange({ folderId: event.target.value })}>
            <option value="">{t({ ko: '전체 그룹', en: 'All groups' })}</option>
            {folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
          </Select>
        ) : null}
      </div>}>
      <ToolbarSearchField className="sm:max-w-60" placeholder={t({ ko: '검색', en: 'Search' })} maxLength={200} value={view.search} onChange={(search) => onChange({ search })} />
      <AudioVolume />
    </PageToolbar>
  )
}

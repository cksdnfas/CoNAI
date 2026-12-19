import { useEffect, useRef } from 'react'
import { Check, ChevronLeft, ChevronRight, CircleDashed, CopyPlus, Folder, Pause, Play, Scissors } from 'lucide-react'
import { CompactPager } from '@/components/common/list-pager'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Select } from '@/components/ui/select'
import { SidebarGroupLabel, SidebarItem, SidebarNav } from '@/components/ui/sidebar'
import { useI18n } from '@/i18n'
import type { AudioCandidate, AudioGroup, AudioReview } from '@/lib/api-audio'
import { cn } from '@/lib/utils'
import { formatSeconds, ReviewPill } from './audio-candidate-list'
import { AudioCandidateNotes } from './audio-editor-panel'
import { useAudioPlayerFor } from './audio-player'
import { shortcutLabel, useAudioShortcuts } from './audio-shortcuts'
import { Playhead } from './audio-transport'
import { AudioMark } from './audio-work-list'

export interface QueueTake extends AudioCandidate { group_name: string }
export type ReviewScope = 'project' | 'list' | 'selection' | 'compare'
export const REVIEW_LIMIT = 40

export function AudioReviewRail({ items, total, scope, canUseSelection, activeId, onScope, onPick, page, onPage }: {
  items: QueueTake[]
  total: number
  scope: ReviewScope
  canUseSelection: boolean
  activeId?: string
  onScope: (scope: ReviewScope) => void
  onPick: (item: QueueTake) => void
  page: number
  onPage: (page: number) => void
}) {
  const { t } = useI18n()
  const list = useRef<HTMLElement>(null)
  useEffect(() => {
    list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
  }, [activeId])
  return (
    <SidebarNav ref={list} aria-label={t({ ko: '검수 대기 목록', en: 'Review queue' })}>
      <h2 className="flex items-center gap-2 px-2 py-2 font-semibold">
        {scope === 'compare' ? t({ ko: '비교할 후보', en: 'Compare takes' }) : t({ ko: '남은 검수', en: 'To review' })}
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{total}</span>
      </h2>
      <Select aria-label={t({ ko: '연속 검수 범위', en: 'Review scope' })} value={scope} onChange={(e) => onScope(e.target.value as ReviewScope)}>
        <option value="project">{t({ ko: '프로젝트 전체', en: 'Whole project' })}</option>
        <option value="list">{t({ ko: '현재 목록 조건', en: 'Filtered tasks' })}</option>
        {canUseSelection ? <option value="selection">{t({ ko: '선택한 작업', en: 'Selected tasks' })}</option> : null}
        {scope === 'compare' ? <option value="compare">{t({ ko: '현재 작업 A/B 비교', en: 'A/B comparison' })}</option> : null}
      </Select>
      {items.map((item, i) => (
        <div key={item.id}>
          {items[i - 1]?.group_id !== item.group_id ? (
            <SidebarGroupLabel><span className="flex items-center gap-1.5"><Folder className="size-3.5 shrink-0" /><span className="truncate">{item.group_name}</span></span></SidebarGroupLabel>
          ) : null}
          <SidebarItem label={<span className="flex items-center gap-2.5"><AudioMark className="size-7" id={item.group_id} /><span className="truncate">{item.name}</span></span>} active={activeId === item.id}
            count={formatSeconds(item.file.duration)} onClick={() => onPick(item)} className="min-h-12" />
        </div>
      ))}
      <CompactPager page={page} pages={Math.ceil(total / REVIEW_LIMIT)} onPageChange={onPage} className="mt-3" />
    </SidebarNav>
  )
}

interface DecisionsProps {
  candidate: AudioCandidate
  canEdit: boolean
  busy: boolean
  onReview: (candidate: AudioCandidate, review: AudioReview) => void
  onEdit: (candidate: AudioCandidate) => void
  onReuse?: () => void
  advance?: boolean
}

export function TakeDecisions({ candidate, canEdit, onReview, busy, onEdit, onReuse, advance }: DecisionsProps) {
  const { t } = useI18n()
  const shortcuts = useAudioShortcuts()
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {canEdit ? (
        <>
          <Button size="sm" variant={candidate.review === 'selected' ? 'secondary' : 'default'} className="flex-1" disabled={busy}
            onClick={() => onReview(candidate, candidate.review === 'selected' ? 'pending' : 'selected')}>
            {candidate.review === 'selected' ? t({ ko: '채택 취소', en: 'Unpick' }) : advance ? t({ ko: '채택 후 다음', en: 'Pick & next' }) : t({ ko: '채택', en: 'Adopt' })}
            <kbd className="hidden text-2xs opacity-80 xl:inline">{shortcutLabel(candidate.review === 'selected' ? shortcuts.pending : shortcuts.select)}</kbd>
          </Button>
          <Button size="sm" variant="secondary" className="flex-1" disabled={busy}
            onClick={() => onReview(candidate, candidate.review === 'rejected' ? 'pending' : 'rejected')}>
            {candidate.review === 'rejected' ? t({ ko: '보류 취소', en: 'Undo hold' }) : advance ? t({ ko: '보류 후 다음', en: 'Hold & next' }) : t({ ko: '보류', en: 'Hold' })}
            <kbd className="hidden text-2xs opacity-80 xl:inline">{shortcutLabel(candidate.review === 'rejected' ? shortcuts.pending : shortcuts.reject)}</kbd>
          </Button>
        </>
      ) : null}
      <IconButton variant="secondary" size="icon-sm" label={t({ ko: '후보 편집 및 상세 정보', en: 'Take editor and details' })} onClick={() => onEdit(candidate)}><Scissors /></IconButton>
      {canEdit && onReuse ? <IconButton variant="secondary" size="icon-sm" label={t({ ko: '이 후보의 생성 설정 불러오기', en: 'Load generation settings for this take' })} onClick={onReuse}><CopyPlus /></IconButton> : null}
    </div>
  )
}

export function AudioCompareStage({ group, pair, candidates, current, start, onSwitch, onPair, onMove, onBack, onLoadMore, ...decisions }: Omit<DecisionsProps, 'candidate'> & {
  group: AudioGroup
  pair: AudioCandidate[]
  candidates: AudioCandidate[]
  current: AudioCandidate
  start: number
  onSwitch: (item: AudioCandidate, play: boolean, at?: number) => void
  onPair: (index: number, id: string) => void
  onMove: (step: number) => void
  onBack: () => void
  onLoadMore?: () => void
}) {
  const { t } = useI18n()
  const player = useAudioPlayerFor(current.id)
  const at = player.key === current.id ? player.currentTime : start
  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 py-2 sm:gap-5">
      <div className="flex items-center gap-3">
        <AudioMark id={group.id} className="size-10 sm:size-12" />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-bold">{group.name}</h2>
          <p className="truncate font-mono text-xs text-muted-foreground">{group.label}</p>
        </div>
        <Button variant="ghost" size="compact" onClick={onBack}>{t({ ko: '작업으로', en: 'Open task' })}</Button>
        <div className="flex items-center">
          <IconButton label={t({ ko: '이전 후보', en: 'Previous take' })} size="icon-sm" variant="ghost" onClick={() => onMove(-1)}><ChevronLeft /></IconButton>
          <IconButton label={t({ ko: '다음 후보', en: 'Next take' })} size="icon-sm" variant="ghost" onClick={() => onMove(1)}><ChevronRight /></IconButton>
        </div>
      </div>
      {pair.map((candidate, i) => {
        const active = candidate.id === current.id
        const playing = active && player.playing
        const letter = i ? 'B' : 'A'
        const toggle = () => onSwitch(candidate, true)
        return (
          <section key={letter} className={cn('rounded-lg border border-line px-3 py-3 sm:px-5', active && 'border-primary/60 bg-primary/5')}>
            <div className="mb-3 flex min-w-0 items-center gap-1.5">
              <Button size="compact" aria-pressed={active} variant={active ? 'default' : 'secondary'} onClick={() => onSwitch(candidate, false)}>{letter}</Button>
              <IconButton size="icon-sm" variant="ghost" label={playing ? t({ ko: '{side} 일시정지', en: 'Pause {side}' }, { side: letter }) : t({ ko: '{side} 듣기', en: 'Play {side}' }, { side: letter })} onClick={toggle}>
                {playing ? <Pause className="fill-current" /> : <Play className="fill-current" />}
              </IconButton>
              <Select controlSize="compact" className="min-w-0 flex-1 sm:max-w-sm" aria-label={t({ ko: '{side} 후보 고르기', en: 'Select take {side}' }, { side: letter })} value={candidate.id}
                onChange={(event) => onPair(i, event.target.value)}>
                {candidates.map((item) => <option key={item.id} value={item.id}>{item.name} · {formatSeconds(item.file.duration)}</option>)}
              </Select>
              <span className="ml-auto flex shrink-0 items-center gap-1 pl-1 text-xs text-muted-foreground">
                {candidate.review === 'pending' ? <><CircleDashed className="size-3.5" />{t({ ko: '미검수', en: 'Pending' })}</> : <ReviewPill review={candidate.review} />}
              </span>
            </div>
            <Playhead large candidate={candidate} seconds={at} onToggle={toggle} onSeek={(value) => onSwitch(candidate, true, value)} />
          </section>
        )
      })}
      <div className="flex flex-wrap items-center gap-2">
        {pair.length === 2 ? <Button variant="secondary" size="sm" onClick={() => onSwitch(pair[current.id === pair[0].id ? 1 : 0], false)}>{t({ ko: 'A/B 전환', en: 'Switch A/B' })}<kbd className="hidden text-2xs sm:inline">1 / 2</kbd></Button> : null}
        {onLoadMore ? <Button size="compact" variant="ghost" onClick={onLoadMore}>{t({ ko: '후보 더 보기', en: 'More takes' })}</Button> : null}
        <Button variant="ghost" size="sm" onClick={() => onMove(1)}>{t({ ko: '건너뛰기', en: 'Skip' })}</Button>
        <div className="ml-auto"><TakeDecisions {...decisions} candidate={current} /></div>
      </div>
      <div className="border-t border-line pt-3">
        <div className="mb-2 flex min-w-0 items-center gap-2 text-sm font-semibold">
          <Check className="size-4 shrink-0 text-primary-text" aria-hidden /><span className="truncate">{current.name}</span>
        </div>
        <AudioCandidateNotes key={current.id} candidate={current} canEdit={decisions.canEdit} />
      </div>
    </div>
  )
}

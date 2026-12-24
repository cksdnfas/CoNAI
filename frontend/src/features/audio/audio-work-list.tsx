import { useEffect, useRef } from 'react'
import { AudioLines, Bookmark, BookmarkPlus, Check, CircleCheck, CircleDashed, Headphones, Layers3, MessageSquare, Pause, Play, X } from 'lucide-react'
import { SearchField } from '@/components/common/search-field'
import { ListRow } from '@/components/ui/list-row'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { IconButton } from '@/components/ui/icon-button'
import { SidebarGroupLabel, SidebarItem } from '@/components/ui/sidebar'
import { Select } from '@/components/ui/select'
import { useI18n } from '@/i18n'
import type { AudioGroup } from '@/lib/api-audio'
import type { AudioWorkFilter, AudioWorkItem, AudioWorkSort, AudioWorkSummary } from '@/lib/api-audio-workspace'
import { useDropTarget } from '@/lib/use-drop-target'
import { cn } from '@/lib/utils'
import { audioDragType, formatSeconds, readAudioDrag, shortTime } from './audio-candidate-list'
import { useAudioPlayerFor } from './audio-player'
import { WaveformThumb } from './audio-waveform'
import { initialWorkView, workFilters, workSorts, type SavedWorkView, type WorkView } from './audio-workspace-memory'

export const EFFECT_DRAG_TYPE = 'application/x-conai-audio-effect'
export const workLabels = {
  all: { ko: '전체 작업', en: 'All tasks' },
  pending: { ko: '미검수 작업', en: 'Needs review' },
  empty: { ko: '후보 없음', en: 'No takes' },
  selected: { ko: '채택 있음', en: 'Has adopted takes' },
  unselected: { ko: '채택 없음', en: 'No adopted takes' },
  pending_comments: { ko: '코멘트 대기', en: 'Open comments' },
}
const sorts = {
  recent: { ko: '최근 변경순', en: 'Recent changes' },
  name: { ko: '이름순', en: 'Name' },
  pending: { ko: '미검수 많은 순', en: 'Most unreviewed' },
  count: { ko: '후보 많은 순', en: 'Most takes' },
}

/** A stable visual cue for each task, including tasks without audio or cover art. */
export function AudioMark({ id, className }: { id: string; className?: string }) {
  const seed = [...id.slice(0, 8)].reduce((n, char) => (31 * n + char.charCodeAt(0)) >>> 0, 0)
  const tone = ['--secondary', '--info', '--success', '--warning', '--destructive', '--primary'][seed % 6]
  return (
    <svg viewBox="0 0 40 40" className={cn('size-9 shrink-0 rounded-md', className)} style={{ color: `var(${tone})` }} aria-hidden>
      <rect width="40" height="40" fill="currentColor" />
      {seed % 3 === 2 ? (
        <>
          <circle cx="20" cy="20" r="17" className="fill-background/80" />
          {[8, 11, 14].map((r) => <circle key={r} cx="20" cy="20" r={r} fill="none" stroke="currentColor" strokeWidth="0.7" />)}
          <circle cx="20" cy="20" r="5" fill="currentColor" />
          <circle cx="20" cy="20" r="1.5" className="fill-background" />
        </>
      ) : (
        <>
          <circle cx={11 + seed % 18} cy="13" r={8 + seed % 4} className="fill-foreground/80" />
          <path d={seed % 3 ? 'M0 23 Q10 15 20 24 T40 17V40H0Z' : 'M0 25 15 13 30 26 40 19V40H0Z'} className="fill-background/85" />
          {[0, 3, 6, 9, 12].map((y) => <path key={y} d={`M0 ${26 + y} Q12 ${18 + y + seed % 5} 21 ${26 + y} T40 ${23 + y}`} fill="none" stroke="currentColor" strokeWidth="0.9" />)}
        </>
      )}
    </svg>
  )
}

const sections = [
  ['all', Layers3], ['pending', Headphones], ['empty', CircleDashed],
  ['pending_comments', MessageSquare], ['selected', CircleCheck],
] as const

export function WorkNavigation({ summary, view, onChange, active }: {
  summary?: AudioWorkSummary
  view: WorkView
  onChange: (view: WorkView) => void
  active: boolean
}) {
  const { t } = useI18n()
  return (
    <>
      <div className="mx-2.5 mb-3 mt-1">
        <div className="mb-2 flex items-center justify-between text-xs text-muted-foreground">
          {t({ ko: '채택한 작업', en: 'Tasks with picks' })}
          <span className="tabular-nums">{summary?.selected ?? '–'} / {summary?.all ?? '–'}</span>
        </div>
        <div className="h-1 overflow-hidden rounded-sm bg-fill"><div className="h-full bg-success" style={{ width: `${summary?.all ? 100 * summary.selected / summary.all : 0}%` }} /></div>
      </div>
      {sections.map(([filter, icon]) => (
        <SidebarItem key={filter} icon={icon} label={t(workLabels[filter])} count={summary?.[filter] ?? '–'}
          active={active && view.filter === filter && view.folderId === undefined} onClick={() => onChange({ ...initialWorkView, sort: view.sort, filter })} />
      ))}
    </>
  )
}

export function SavedWorkViews({ views, onChange, onRemove }: {
  views: SavedWorkView[]
  onChange: (view: WorkView) => void
  onRemove: (name: string) => void
}) {
  const { t } = useI18n()
  if (!views.length) return null
  return (
    <>
      <SidebarGroupLabel>{t({ ko: '저장한 보기', en: 'Saved views' })}</SidebarGroupLabel>
      {views.map(({ name, ...view }) => (
        <div key={name} className="flex items-center">
          <SidebarItem label={name} icon={Bookmark} className="min-w-0 flex-1" onClick={() => onChange(view)} />
          <IconButton size="icon-xs" variant="ghost" label={t({ ko: '{name} 보기 삭제', en: 'Remove {name} view' }, { name })} onClick={() => onRemove(name)}><X /></IconButton>
        </div>
      ))}
    </>
  )
}

export function WorkViewControls({ view, onChange, onSave }: {
  view: WorkView
  onChange: (view: WorkView) => void
  onSave: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 pb-3">
      <SearchField id="audio-work-search" className="min-w-0 basis-full @lg:flex-1" placeholder={t({ ko: '작업명, 파일명, 프롬프트, 메모 검색', en: 'Search tasks, files, prompts and notes' })} value={view.search} maxLength={200} onChange={(search) => onChange({ ...view, search })} />
      <Select controlSize="compact" className="w-auto flex-1 @lg:max-w-32 @lg:flex-none" aria-label={t({ ko: '작업 상태', en: 'Task status' })} value={view.filter}
        onChange={(e) => onChange({ ...view, filter: e.target.value as AudioWorkFilter })}>
        {workFilters.map((key) => <option key={key} value={key}>{key === 'all' ? t({ ko: '전체 상태', en: 'All statuses' }) : t(workLabels[key])}</option>)}
      </Select>
      <Select controlSize="compact" className="w-auto flex-1 @lg:max-w-32 @lg:flex-none" value={view.sort} aria-label={t({ ko: '정렬', en: 'Sort' })}
        onChange={(e) => onChange({ ...view, sort: e.target.value as AudioWorkSort })}>
        {workSorts.map((key) => <option key={key} value={key}>{t(sorts[key])}</option>)}
      </Select>
      <IconButton variant="ghost" size="icon-sm" label={t({ ko: '현재 조건 저장', en: 'Save this view' })} onClick={onSave}><BookmarkPlus /></IconButton>
    </div>
  )
}

/** Below 24rem the three counts sit under the name instead of in columns of their own. */
const columns = 'grid grid-cols-[1.5rem_minmax(0,1fr)] @sm:grid-cols-[1.5rem_minmax(0,1fr)_2rem_2.75rem_2.25rem] items-center gap-1 px-1 text-center tabular-nums @lg:gap-2 @lg:grid-cols-[1.75rem_minmax(0,1fr)_minmax(4rem,0.6fr)_2.5rem_3rem_2.5rem] @2xl:grid-cols-[1.75rem_minmax(0,1fr)_minmax(6rem,0.65fr)_2.5rem_3rem_2.5rem_5.25rem]'

interface TaskListProps {
  items: AudioWorkItem[]
  folders: Map<string, string>
  activeId: string | null
  checked: ReadonlySet<string>
  onCheck: (next: Set<string>) => void
  canEdit: boolean
  onOpen: (item: AudioWorkItem) => void
  onListen: (item: AudioWorkItem) => void
  onDropTakes: (ids: string[], item: AudioGroup) => void
  onDropFiles: (item: AudioGroup, files: File[]) => void
}

function WorkTitle({ item, folder, active, onOpen, onListen }: Pick<TaskListProps, 'onOpen' | 'onListen'> & { item: AudioWorkItem; folder?: string; active: boolean }) {
  const { t } = useI18n()
  const playing = useAudioPlayerFor(item.preview_candidate_id ?? '').playing
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [active])
  return (
    <>
      <div className="flex min-w-0 items-center gap-2.5 text-left">
        {item.preview_candidate_id ? (
          <IconButton variant="ghost" size="icon" className="group relative shrink-0 overflow-hidden" label={t({ ko: '{name} 미리듣기', en: 'Preview {name}' }, { name: item.name })} onClick={() => onListen(item)}>
            <AudioMark id={item.id} className="absolute inset-0 size-full" />
            <span className={cn('absolute inset-0 grid place-items-center bg-backdrop text-primary-foreground transition-opacity', !playing && 'pointer-fine:opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100')}>
              {playing ? <Pause className="size-4 fill-current" /> : <Play className="size-4 fill-current" />}
            </span>
          </IconButton>
        ) : <span className="grid size-9 shrink-0 place-items-center rounded-md bg-fill text-muted-foreground"><AudioLines className="size-4" aria-hidden /></span>}
        <ListRow asChild interactive className="flex-1 after:absolute after:inset-y-0 after:right-0 after:left-20">
          <button type="button" ref={ref} onClick={() => onOpen(item)} aria-current={active} title={item.name}>
            <span className="min-w-0">
              <span className="flex items-center gap-1.5">
                <span className={cn('truncate text-sm font-semibold', active && 'text-primary-text')}>{item.name}</span>
                {item.order_alert ? <span className={cn('shrink-0 text-xs', item.order_alert === 'failed' ? 'text-destructive' : 'text-primary-text')}>
                  {item.order_alert === 'failed' ? t({ ko: '생성 실패', en: 'Failed' }) : t({ ko: '생성 중', en: 'Generating' })}
                </span> : null}
                {item.pending_comment_count > 0 ? <span className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground @md:flex"><MessageSquare className="size-3" aria-hidden />{item.pending_comment_count}</span> : null}
              </span>
              <span className="mt-0.5 block truncate text-xs text-muted-foreground">{[folder, item.label].filter(Boolean).join(' · ')}</span>
              <span className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-muted-foreground tabular-nums @sm:hidden">
                <span>{t({ ko: '후보', en: 'Takes' })} {item.candidate_count}</span>
                {item.pending_review_count ? <span className="font-medium text-warning">{t({ ko: '미검수', en: 'Pending' })} {item.pending_review_count}</span> : null}
                {item.selected_count ? <span className="text-success">{t({ ko: '채택', en: 'Picks' })} {item.selected_count}</span> : null}
              </span>
            </span>
          </button>
        </ListRow>
      </div>
      <div className="hidden min-w-0 @lg:block">
        {item.preview_candidate_id && item.preview_file_hash ? (
          <Button type="button" variant="ghost" size="content" className="relative z-1 w-full" aria-label={t({ ko: '{name} 재생', en: 'Play {name}' }, { name: item.name })} onClick={() => onListen(item)}>
            {(item.preview_size ?? Infinity) <= 8 * 1024 * 1024 && (item.preview_duration ?? Infinity) <= 60
              ? <WaveformThumb key={item.preview_candidate_id} candidateId={item.preview_candidate_id} fileHash={item.preview_file_hash} className={active ? 'text-primary' : undefined} />
              : formatSeconds(item.preview_duration)}
          </Button>
        ) : <span className="text-xs text-muted-foreground">{t(workLabels.empty)}</span>}
      </div>
    </>
  )
}

export function AudioWorkList({ items, folders, activeId, checked, onCheck, canEdit, onOpen, onListen, onDropTakes, onDropFiles }: TaskListProps) {
  const { t } = useI18n()
  const drop = useDropTarget({
    accepts: (key, event) => canEdit && (event.dataTransfer.types.includes('Files') || (key !== activeId && event.dataTransfer.types.includes(audioDragType(items[0].project_id)))),
    onDrop: (key, event) => {
      const target = items.find((item) => item.id === key)
      if (!target) return
      const ids = readAudioDrag(event, target.project_id)
      if (ids.length) onDropTakes(ids, target)
      else onDropFiles(target, Array.from(event.dataTransfer.files))
    },
  })
  const all = items.every((item) => checked.has(item.id))
  return (
    <div className="@container" {...drop.containerProps}>
      <div className={cn(columns, 'sticky top-0 z-10 min-h-10 border-b border-line bg-background text-xs text-muted-foreground')}>
        <Checkbox className="justify-self-center" checked={all || (items.some((item) => checked.has(item.id)) && 'indeterminate')} aria-label={t({ ko: '현재 페이지 전체 선택', en: 'Select this page' })} onCheckedChange={(v) => onCheck(new Set(v === true ? items.map((item) => item.id) : []))} />
        <span className="text-left">{t({ ko: '작업명', en: 'Task' })}</span>
        <span className="hidden @lg:inline">{t({ ko: '미리듣기', en: 'Preview' })}</span>
        <span className="hidden @sm:inline">{t({ ko: '후보', en: 'Takes' })}</span>
        <span className="hidden @sm:inline">{t({ ko: '미검수', en: 'Pending' })}</span>
        <span className="hidden @sm:inline">{t({ ko: '채택', en: 'Picks' })}</span>
        <span className="hidden @2xl:inline">{t({ ko: '최근 변경', en: 'Updated' })}</span>
      </div>
      {items.map((item) => (
        <div key={item.id} {...drop.getTargetAttributes(item.id)} className={cn(columns, 'relative min-h-16 border-b border-line text-sm hover:bg-fill', activeId === item.id && 'bg-primary/10 shadow-nav-active', checked.has(item.id) && 'bg-fill')}
          draggable={canEdit} onDragStart={(event) => {
            event.dataTransfer.setData(EFFECT_DRAG_TYPE, item.id)
            event.dataTransfer.effectAllowed = 'move'
          }}>
          <Checkbox className="justify-self-center" aria-label={t({ ko: '{name} 선택', en: 'Select {name}' }, { name: item.name })} checked={checked.has(item.id)}
            onCheckedChange={(value) => { const next = new Set(checked); if (value === true) next.add(item.id); else next.delete(item.id); onCheck(next) }} />
          <WorkTitle item={item} folder={item.folder_id ? folders.get(item.folder_id) : undefined} active={activeId === item.id} onOpen={onOpen} onListen={onListen} />
          <span className="hidden @sm:inline">{item.candidate_count}</span>
          <span className={cn('hidden @sm:inline', item.pending_review_count ? 'font-medium text-warning' : 'text-muted-foreground')}>{item.pending_review_count || '–'}</span>
          <span className={cn('hidden items-center justify-center gap-0.5 @sm:flex', item.selected_count ? 'text-success' : 'text-muted-foreground')}>{item.selected_count ? <Check className="size-3.5" aria-hidden /> : null}{item.selected_count || '–'}</span>
          <span className="hidden text-xs text-muted-foreground @2xl:inline">{shortTime(item.activity_at)}</span>
        </div>
      ))}
    </div>
  )
}

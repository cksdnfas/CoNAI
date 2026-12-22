import { useEffect, useRef, type DragEvent } from 'react'
import { Check, CirclePause, Download, FolderInput, LoaderCircle, Pause, Play, RotateCcw, TriangleAlert, X } from 'lucide-react'
import { ActionContextMenu, ActionMenuButton, type ActionMenuEntry } from '@/components/ui/action-menu'
import { Checkbox } from '@/components/ui/checkbox'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { IconButton } from '@/components/ui/icon-button'
import { useI18n } from '@/i18n'
import type { AudioCandidate, AudioGroup, AudioOrder, AudioReview } from '@/lib/api-audio'
import { cn } from '@/lib/utils'
import { audioPlayer, useAudioPlayerFor } from './audio-player'
import { shortcutLabel, useAudioShortcuts } from './audio-shortcuts'
import { WaveformThumb } from './audio-waveform'

export interface AudioListRow {
  candidate: AudioCandidate
  depth: number
}

/** Keep edits next to their source while all takes share the same columns. */
export function arrangeCandidates(items: AudioCandidate[]): AudioListRow[] {
  const ids = new Set(items.map((item) => item.id))
  const children = new Map<string, AudioCandidate[]>()
  const roots: AudioCandidate[] = []
  for (const item of items) {
    if (item.parent_id && ids.has(item.parent_id)) {
      const list = children.get(item.parent_id) ?? []
      list.push(item)
      children.set(item.parent_id, list)
    } else {
      roots.push(item)
    }
  }
  const rows: AudioListRow[] = []
  const visit = (item: AudioCandidate, depth: number) => {
    rows.push({ candidate: item, depth })
    for (const child of [...(children.get(item.id) ?? [])].reverse()) visit(child, depth + 1)
  }
  roots.forEach((root) => visit(root, 0))
  return rows
}

/** Drag payload type of takes; it names the project because takes only move within one (readable during dragover). */
export function audioDragType(projectId: string) {
  return `application/x-conai-audio-${projectId.toLowerCase()}`
}

/** Candidate ids of a take drag from this project, or none. */
export function readAudioDrag(event: DragEvent, projectId: string): string[] {
  try {
    const value = JSON.parse(event.dataTransfer.getData(audioDragType(projectId)) || '[]') as unknown
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

const ACTIVE_JOB = new Set(['pending', 'queued', 'dispatching', 'running'])

export function activeJobCount(order: AudioOrder) {
  return order.jobs.filter((job) => ACTIVE_JOB.has(job.status)).length
}

export function formatSeconds(value: number | null | undefined) {
  return value === null || value === undefined ? '—' : `${value.toFixed(2)}s`
}

const pad = (value: number) => String(value).padStart(2, '0')

/** Short local time like the original list: `10-08 14:02`. */
export function shortTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function signed(value: number, digits = 1) {
  return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value).toFixed(digits)}`
}

/** Second line of a row: seed and time for generated takes, the edit for edits, "업로드" for uploads. */
function useRowDetail() {
  const { t } = useI18n()
  return (candidate: AudioCandidate) => {
    const when = shortTime(candidate.created_at)
    const edit = candidate.edit
    if (candidate.origin === 'edited' && edit) {
      const parts = [`${(edit.start ?? 0).toFixed(2)}–${edit.end !== undefined ? edit.end.toFixed(2) : '…'}s`]
      if (edit.gain_db) parts.push(`${signed(edit.gain_db)}dB`)
      if (edit.pitch_semitones) parts.push(`${t({ ko: '피치', en: 'pitch' })} ${signed(edit.pitch_semitones)}`)
      if (edit.speed && edit.speed !== 1) parts.push(`${edit.speed.toFixed(2)}×`)
      return parts.join(' · ')
    }
    const seed = candidate.provenance?.seed
    if (typeof seed === 'number' && seed >= 0) return `seed ${seed} · ${when}`
    if (candidate.origin === 'uploaded' || candidate.origin === 'imported') return `${t({ ko: '업로드', en: 'Upload' })} · ${when}`
    return when
  }
}

export function ReviewPill({ review }: { review: AudioReview }) {
  const { t } = useI18n()
  if (review === 'selected') return <span className="inline-flex items-center gap-1 text-xs font-semibold text-success"><Check className="size-3.5" />{t({ ko: '채택', en: 'Adopted' })}</span>
  if (review === 'rejected') return <span className="text-xs text-muted-foreground line-through decoration-muted-foreground/40">{t({ ko: '보류', en: 'Rejected' })}</span>
  return null
}

// Columns follow the list's own width (an @container ancestor), not the screen: beside the sidebar and the editor the list
// can be far narrower than the window. The waveform comes last, once everything else fits.
const ROW_GRID = 'grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-x-3 @xl:grid-cols-[2rem_minmax(0,1fr)_3.5rem_4.5rem_auto] @3xl:grid-cols-[2rem_10rem_minmax(0,1fr)_3.5rem_4.5rem_auto]'
const CHECK_ROW_GRID = 'grid grid-cols-[1.25rem_2rem_minmax(0,1fr)_auto] items-center gap-x-3 @xl:grid-cols-[1.25rem_2rem_minmax(0,1fr)_3.5rem_4.5rem_auto] @3xl:grid-cols-[1.25rem_2rem_10rem_minmax(0,1fr)_3.5rem_4.5rem_auto]'

export function AudioCandidateRow({ row, compact = false, selected, canEdit, onSelect, onPlay, onReview, onDownload, more, checked, onCheck, moveTargets, onMove, dragIds }: {
  row: AudioListRow
  compact?: boolean
  selected: boolean
  canEdit: boolean
  onSelect: () => void
  onPlay: () => void
  onReview: (review: AudioReview) => void
  onDownload: () => void
  /** Entries after the row's own in its ⋯ and right-click menus; asked for when a menu opens. */
  more?: () => ActionMenuEntry[]
  /** With onCheck the row gets a checkbox (받은 파일 sorting). */
  checked?: boolean
  onCheck?: (checked: boolean) => void
  /** With onMove the row offers "move to effect" in place of the review buttons. */
  moveTargets?: AudioGroup[]
  onMove?: (group: AudioGroup) => void
  /** Ids a drag from this row carries (the checked takes when this one is among them). */
  dragIds?: () => string[]
}) {
  const { t, language } = useI18n()
  const shortcuts = useAudioShortcuts()
  const detail = useRowDetail()
  const { candidate, depth } = row
  const player = useAudioPlayerFor(candidate.id)
  const ref = useRef<HTMLDivElement>(null)
  const playing = player.key === candidate.id && player.playing
  const waveform = !compact || (candidate.file.size <= 8 * 1024 * 1024 && (candidate.file.duration ?? Infinity) <= 60)
  const progress = player.key === candidate.id && player.duration > 0 ? player.currentTime / player.duration : undefined
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  const entries = (): ActionMenuEntry[] => [
    canEdit && !onMove && {
      key: 'reject',
      icon: CirclePause,
      label: `${t({ ko: '보류', en: 'Reject' })} (${shortcutLabel(shortcuts.reject)})`,
      onSelect: () => onReview(candidate.review === 'rejected' ? 'pending' : 'rejected'),
    },
    { key: 'export', icon: Download, label: t({ ko: '내보내기', en: 'Export' }), onSelect: onDownload },
    '-',
    ...(more?.() ?? []),
  ]

  return (
    <ActionContextMenu entries={entries}>
      <div
        ref={ref}
        role="option"
        tabIndex={0}
        onKeyDown={(event) => { if (event.target === event.currentTarget && event.key === 'Enter') { event.preventDefault(); onSelect() } }}
        aria-selected={selected}
        data-candidate-id={candidate.id}
        onClick={onSelect}
        draggable={canEdit && Boolean(dragIds)}
        onDragStart={(event) => {
          if (!dragIds) return
          event.dataTransfer.setData(audioDragType(candidate.project_id), JSON.stringify(dragIds()))
          event.dataTransfer.effectAllowed = 'move'
        }}
        className={cn(
          compact ? 'grid grid-cols-[2rem_minmax(0,1fr)_auto] items-center gap-2' : onCheck ? CHECK_ROW_GRID : ROW_GRID,
          'group min-h-14 cursor-pointer border-b border-line py-2 pr-1 pl-2 transition-colors [-webkit-touch-callout:none] hover:bg-fill/60',
          selected && 'bg-primary/10 shadow-nav-active hover:bg-primary/10',
        )}
      >
        {onCheck ? (
          <Checkbox
            aria-label={t({ ko: '고르기', en: 'Pick' })}
            checked={checked === true}
            onClick={(event) => event.stopPropagation()}
            onCheckedChange={(value) => onCheck(value === true)}
          />
        ) : null}
        <IconButton
          variant={compact && selected ? 'default' : playing ? 'secondary' : 'ghost'}
          size="icon-sm"
          label={`${playing ? t({ ko: '정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} (${shortcutLabel(shortcuts.play)})`}
          onClick={(event) => { event.stopPropagation(); onPlay() }}
        >
          {playing ? <Pause className="fill-current" /> : <Play className="fill-current" />}
        </IconButton>
        {!compact ? <WaveformThumb candidateId={candidate.id} fileHash={candidate.file_hash} progress={progress} duration={player.key === candidate.id && player.duration > 0 ? player.duration : candidate.file.duration ?? 0} onToggle={onPlay} onSeek={(seconds) => { onSelect(); audioPlayer.seekOrPlay(candidate.id, seconds) }} className="hidden @3xl:block" /> : null}
        <div className="min-w-0">
          <p title={candidate.name} className={cn('truncate text-sm', depth > 0 && 'text-muted-foreground', selected && 'font-semibold text-foreground')}>{candidate.name}</p>
          <p className="flex min-w-0 items-center gap-1 font-mono text-2xs text-muted-foreground" title={detail(candidate)}>
            <span className="truncate">{compact ? detail(candidate).split(' · ')[0] : detail(candidate)}</span>
            <span className={cn('shrink-0', !compact && '@xl:hidden')}>· {formatSeconds(candidate.file.duration)}</span>
          </p>
        </div>
        {!compact ? <span className="hidden text-right font-mono text-xs text-muted-foreground tabular-nums @xl:block">{formatSeconds(candidate.file.duration)}</span> : null}
        {!compact ? <span className="hidden @xl:block"><ReviewPill review={candidate.review} /></span> : null}
        <div className="flex items-center gap-0.5">
          {compact && waveform ? <WaveformThumb candidateId={candidate.id} fileHash={candidate.file_hash} progress={progress} className={cn('mr-1 hidden h-6 w-16 @xs:block', selected && 'text-primary')} /> : null}
          <span className={compact ? cn('inline-flex shrink-0 justify-center text-xs text-muted-foreground', language === 'ko' ? 'w-12' : 'w-18') : '@xl:hidden'}>
            {compact && candidate.review === 'pending' ? t({ ko: '미검수', en: 'Pending' }) : <ReviewPill review={candidate.review} />}
          </span>
          {canEdit && onMove ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <IconButton variant="ghost" size="icon-sm" label={t({ ko: '작업으로 옮기기', en: 'Move to a task' })} onClick={(event) => event.stopPropagation()}><FolderInput /></IconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
                <DropdownMenuLabel>{t({ ko: '옮길 작업', en: 'Move to' })}</DropdownMenuLabel>
                {(moveTargets ?? []).length === 0 ? <DropdownMenuItem disabled>{t({ ko: '작업이 없어', en: 'No tasks' })}</DropdownMenuItem> : null}
                {(moveTargets ?? []).map((group) => <DropdownMenuItem key={group.id} onSelect={() => onMove(group)}>{group.name}</DropdownMenuItem>)}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : canEdit && !compact ? (
            <IconButton
              variant="ghost"
              size="icon-sm"
              className="hidden @xl:inline-flex"
              label={`${t({ ko: '채택', en: 'Adopt' })} (${shortcutLabel(shortcuts.select)})`}
              onClick={(event) => { event.stopPropagation(); onReview(candidate.review === 'selected' ? 'pending' : 'selected') }}
            ><Check className={candidate.review === 'selected' ? 'text-success' : undefined} /></IconButton>
          ) : null}
          <span className="contents" onClick={(event) => event.stopPropagation()}>
            <ActionMenuButton entries={entries} label={t({ ko: '더 보기', en: 'More' })} />
          </span>
        </div>
      </div>
    </ActionContextMenu>
  )
}

/** "생성 중 N개" (or the failed jobs of a recent order) above the takes. */
export function AudioOrderRow({ order, canEdit, onCancel, onRetry, onDismiss }: {
  order: AudioOrder
  canEdit: boolean
  onCancel: () => void
  onRetry: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  const active = activeJobCount(order)
  const failed = order.jobs.filter((job) => job.status === 'failed')
  const waiting = order.jobs.filter((job) => job.status === 'pending' || job.status === 'queued').length
  const running = order.jobs.filter((job) => job.status === 'running' || job.status === 'dispatching').length
  // A workflow without a seconds or seed role orders neither (seconds null, seeds -1).
  const seeds = !order.has_seed || order.base_seed < 0 ? null : order.count > 1 ? `seed ${order.base_seed}~${order.base_seed + order.count - 1}` : `seed ${order.base_seed}`
  const meta = [
    `${t({ ko: '주문', en: 'Order' })} #${order.id.slice(0, 4)}`,
    order.seconds !== null ? `${order.seconds.toFixed(1)}${t({ ko: '초', en: 's' })}` : null,
    seeds,
  ].filter(Boolean).join(' · ')
  return (
    <div className={cn(ROW_GRID, 'min-h-14 border-b border-line py-2 pr-1 pl-2')}>
      <span className="flex size-8 items-center justify-center text-muted-foreground">
        {active > 0 ? <LoaderCircle className="size-4 animate-spin" /> : <TriangleAlert className="size-4 text-destructive" />}
      </span>
      <WaveformThumb candidateId="" fileHash="" ghost className="hidden @3xl:block" />
      <div className="min-w-0">
        <p className="truncate text-sm">
          {active > 0 ? t({ ko: '생성 중 {count}개', en: 'Generating {count}' }, { count: active }) : t({ ko: '실패 {count}개', en: '{count} failed' }, { count: failed.length })}
        </p>
        <p className="truncate font-mono text-2xs text-muted-foreground" title={failed[0]?.failure_message ?? undefined}>
          {active === 0 && failed[0]?.failure_message ? failed[0].failure_message : `${meta} · ${shortTime(order.created_at)}`}
        </p>
      </div>
      <span className="hidden @xl:block" />
      <span className="hidden text-xs text-muted-foreground @xl:block">
        {active > 0 ? [waiting ? t({ ko: '대기 {count}', en: '{count} queued' }, { count: waiting }) : null, running ? t({ ko: '실행 {count}', en: '{count} running' }, { count: running }) : null].filter(Boolean).join(' · ') : null}
      </span>
      <div className="flex items-center gap-0.5">
        {canEdit && active === 0 && failed.length > 0 ? <IconButton variant="ghost" size="icon-sm" label={t({ ko: '실패한 것 다시 생성', en: 'Retry failed' })} onClick={onRetry}><RotateCcw /></IconButton> : null}
        {canEdit && active > 0
          ? <IconButton variant="ghost" size="icon-sm" label={t({ ko: '주문 취소', en: 'Cancel order' })} onClick={onCancel}><X /></IconButton>
          : <IconButton variant="ghost" size="icon-sm" label={t({ ko: '숨기기', en: 'Dismiss' })} onClick={onDismiss}><X /></IconButton>}
      </div>
    </div>
  )
}

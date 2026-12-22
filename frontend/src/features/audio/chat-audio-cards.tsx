import { CONTENT_PERMISSIONS, type StoredFileEntry } from '@conai/shared'
import { useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { AudioLines, CircleAlert, Download, ExternalLink, LoaderCircle, Music, Pause, Play } from 'lucide-react'
import type { ChatToolCall } from '@conai/shared'
import { CompactPager } from '@/components/common/list-pager'
import { ActionMenuButton } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure-button'
import { IconButton } from '@/components/ui/icon-button'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useStreamFallbackInterval } from '@/features/runtime-events/use-runtime-event-stream'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY, getAudioCandidate, getAudioGroup, listAudioCandidates, type AudioCandidate } from '@/lib/api-audio'
import { FILES_QUERY_KEY, getStoredFile, storedFileDownloadUrl, storedFileViewUrl } from '@/lib/api-files'
import { formatFileSize } from '@/lib/format-size'
import { cn } from '@/lib/utils'
import { audioTakePath } from './audio-library-location'
import { formatSeconds, ReviewPill } from './audio-candidate-list'
import { audioPlayer, useAudioPlayerFor } from './audio-player'
import { WaveformThumb } from './audio-waveform'
import { useAudioTakeActions } from './use-audio-take-actions'

/** Tool calls of the audio workspace (orders, takes): everything they make or fail is a sound, never an image. */
export function isAudioWorkspaceCall(call: ChatToolCall) {
  return /audio/.test(call.tool)
}

/** Tool calls with sounds to show: audio workspace calls, and image generations whose run also saved a sound. */
function isChatAudioCall(call: ChatToolCall) {
  return isAudioWorkspaceCall(call) || Boolean(call.audioCandidateIds?.length)
}

/** Tools that only read: what they list is what the AI looked through, folded until opened (made or changed sounds stay open). */
const LOOKUP_AUDIO_TOOLS: ReadonlySet<string> = new Set(['list_files', 'search_files', 'get_file_info', 'get_file_download', 'list_audio_candidates', 'get_audio_candidate'])

/** Larger files play but skip the waveform: drawing one decodes the whole file in the browser. */
const FILE_WAVEFORM_MAX_BYTES = 20 * 1024 * 1024
/** Rows per page inside an audio card; keeps card height, metadata requests and waveform decodes bounded. */
const AUDIO_CARD_PAGE_SIZE = 5

function argumentGroupId(call: ChatToolCall): string | null {
  const args = call.arguments as Record<string, unknown> | null
  const value = args && typeof args === 'object' ? args.audio_group_id ?? args.group_id : null
  return typeof value === 'string' && value ? value : null
}

type CandidateRef = { id: string; groupId: string | null }

/** Candidates in first-seen order, each under the first group a call names for it. */
function candidateRefsOf(calls: ChatToolCall[]): CandidateRef[] {
  const groupByCandidate = new Map<string, string | null>()
  for (const call of calls) {
    const groupId = argumentGroupId(call)
    for (const id of call.audioCandidateIds ?? []) {
      if (!groupByCandidate.has(id) || (groupByCandidate.get(id) === null && groupId !== null)) groupByCandidate.set(id, groupId)
    }
  }
  return [...groupByCandidate].map(([id, groupId]) => ({ id, groupId }))
}

/**
 * Sounds a reply made or referenced, one card per group: play in place, open the group in the 오디오 tab to review.
 * The card links to the audio page for manual review; requested review changes are also available through chat tools.
 */
export function ChatAudioCards({ calls }: { calls: ChatToolCall[] }) {
  const auth = useAuthStatusQuery().data
  const signedIn = !!auth?.authenticated
  const canView = signedIn && (auth.hasCredentials === false || hasAuthPermission(auth.permissionKeys, CONTENT_PERMISSIONS.read))
  const canViewFiles = signedIn && (auth.hasCredentials === false || hasAuthPermission(auth.permissionKeys, CONTENT_PERMISSIONS.read))
  const lookupCalls = calls.filter((call) => LOOKUP_AUDIO_TOOLS.has(call.tool))
  const madeCalls = calls.filter((call) => !LOOKUP_AUDIO_TOOLS.has(call.tool))
  // Audio files the reply's file-store tools found or wrote: played straight from the file store.
  const fileIds = canViewFiles ? [...new Set(madeCalls.flatMap((call) => call.audioFileIds ?? []))] : []
  const fileCard = fileIds.length > 0 ? <ChatAudioFileCard ids={fileIds} /> : null
  const audioCalls = calls.filter(isChatAudioCall)
  const candidateRefs = candidateRefsOf(madeCalls.filter(isChatAudioCall))
  // What only lookups listed, minus anything already shown open above.
  const shownCandidates = new Set(candidateRefs.map((ref) => ref.id))
  const lookupFileIds = canViewFiles ? [...new Set(lookupCalls.flatMap((call) => call.audioFileIds ?? []))].filter((id) => !fileIds.includes(id)) : []
  const lookupRefs = canView ? candidateRefsOf(lookupCalls).filter((ref) => !shownCandidates.has(ref.id)) : []
  const lookupCard = lookupFileIds.length + lookupRefs.length > 0 ? <ChatAudioLookupCard fileIds={lookupFileIds} candidateRefs={lookupRefs} /> : null
  // Jobs still running when the reply was stored: matched to their takes by job id once they land.
  const pending = audioCalls.flatMap((call) => (call.pendingJobIds ?? []).map((jobId) => ({ jobId, groupId: argumentGroupId(call) })))
  // Failed audio jobs: the image grid skips audio calls, so the card reports them.
  const failed = [...new Map(calls.filter(isAudioWorkspaceCall).flatMap((call) => (call.failedJobs ?? []).map((job) => [job.jobId, { ...job, groupId: argumentGroupId(call) }] as const))).values()]
  if (!canView || (candidateRefs.length === 0 && pending.length === 0 && failed.length === 0)) return <>{fileCard}{lookupCard}</>
  return <>{<ChatAudioCardList candidateRefs={candidateRefs} pending={pending} failed={failed} />}{fileCard}{lookupCard}</>
}

/** Sounds the reply only looked through: closed, nothing below the header mounts, so nothing is fetched, decoded or subscribed. */
function ChatAudioLookupCard({ fileIds, candidateRefs }: { fileIds: string[]; candidateRefs: CandidateRef[] }) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <div className="mt-2 max-w-md">
      <DisclosureButton open={open} onClick={() => setOpen((current) => !current)}>
        <span className="flex min-w-0 items-center gap-2 text-xs">
          <span className="shrink-0 font-semibold">{t({ ko: '찾아본 오디오', en: 'Audio looked through' })}</span>
          <span className="shrink-0 font-mono tabular-nums">{fileIds.length + candidateRefs.length}</span>
        </span>
      </DisclosureButton>
      {open ? (
        <>
          {candidateRefs.length > 0 ? <ChatAudioCardList candidateRefs={candidateRefs} pending={[]} failed={[]} /> : null}
          {fileIds.length > 0 ? <ChatAudioFileCard ids={fileIds} /> : null}
        </>
      ) : null}
    </div>
  )
}

/** One shared audio file: play in place, waveform, name, length once playing (size until then), download. */
export function ChatAudioFileRow({ file }: { file: StoredFileEntry }) {
  const { t } = useI18n()
  const key = `file:${file.id}`
  const player = useAudioPlayerFor(key)
  const src = storedFileViewUrl(file.id)
  const active = player.key === key
  const playing = active && player.playing
  return (
    <div className="grid grid-cols-[2rem_minmax(0,1fr)_auto_auto] items-center gap-x-3 py-1.5 pr-1.5 pl-2">
      <IconButton variant={playing ? 'secondary' : 'ghost'} size="icon-sm" label={playing ? t({ ko: '정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onClick={() => audioPlayer.toggle(key, { src })}>
        {playing ? <Pause className="fill-current" /> : <Play className="fill-current" />}
      </IconButton>
      <div className="min-w-0">
        <WaveformThumb
          candidateId={key}
          fileHash={file.updatedAt}
          src={src}
          ghost={file.size > FILE_WAVEFORM_MAX_BYTES}
          progress={active && player.duration > 0 ? player.currentTime / player.duration : undefined}
          duration={active && player.duration > 0 ? player.duration : 0}
          onToggle={() => audioPlayer.toggle(key, { src })}
          onSeek={(seconds) => audioPlayer.seekOrPlay(key, seconds, { src })}
          className="h-5"
        />
        <p className="truncate text-2xs text-muted-foreground" title={file.name}>{file.name}</p>
      </div>
      <span className="font-mono text-2xs text-muted-foreground">{active && player.duration > 0 ? formatSeconds(player.duration) : formatFileSize(file.size)}</span>
      <IconButton asChild variant="ghost" size="icon-xs" label={t({ ko: '내려받기', en: 'Download' })}>
        <a href={storedFileDownloadUrl(file.id)} download={file.name}><Download /></a>
      </IconButton>
    </div>
  )
}

/** One sound candidate: play in place, waveform, seed (or name), length, review state, ⋯; `openInAudio` links to this take. */
export function ChatAudioCandidateRow({ candidate, openInAudio = false }: { candidate: AudioCandidate; openInAudio?: boolean }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const takeActions = useAudioTakeActions()
  const player = useAudioPlayerFor(candidate.id)
  const active = player.key === candidate.id
  const playing = active && player.playing
  const seed = candidate.provenance?.seed
  return (
    <div className={cn('grid items-center gap-x-1.5 py-1.5 pr-1.5 pl-2 sm:gap-x-3', openInAudio ? 'grid-cols-[2rem_minmax(0,1fr)_auto_auto_auto_auto]' : 'grid-cols-[2rem_minmax(0,1fr)_auto_auto_auto]')}>
      <IconButton variant={playing ? 'secondary' : 'ghost'} size="icon-sm" label={playing ? t({ ko: '정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onClick={() => audioPlayer.toggle(candidate.id)}>
        {playing ? <Pause className="fill-current" /> : <Play className="fill-current" />}
      </IconButton>
      <div className="min-w-0">
        <WaveformThumb
          candidateId={candidate.id}
          fileHash={candidate.file_hash}
          progress={active && player.duration > 0 ? player.currentTime / player.duration : undefined}
          duration={active && player.duration > 0 ? player.duration : candidate.file.duration ?? 0}
          onToggle={() => audioPlayer.toggle(candidate.id)}
          onSeek={(seconds) => audioPlayer.seekOrPlay(candidate.id, seconds)}
          className="h-5"
        />
        <p className="truncate font-mono text-2xs text-muted-foreground">{typeof seed === 'number' && seed >= 0 ? `seed ${seed}` : candidate.name}</p>
      </div>
      <span className="font-mono text-2xs text-muted-foreground">{formatSeconds(candidate.file.duration)}</span>
      <ReviewPill review={candidate.review} />
      {/* Placed from the end: a take without a review pill leaves its column empty. */}
      {openInAudio ? <IconButton variant="ghost" size="icon-xs" className="-col-start-3" label={t({ ko: '오디오 탭에서 열기', en: 'Open in Audio' })} onClick={() => navigate(audioTakePath(candidate.group_id, candidate.id))}><ExternalLink /></IconButton> : null}
      <ActionMenuButton entries={takeActions(candidate)} label={t({ ko: '더 보기', en: 'More' })} size="icon-xs" className="-col-start-2" />
    </div>
  )
}

/** Shared files a reply found, paged before fetching so bulk file work only loads and decodes the visible page. */
function ChatAudioFileCard({ ids }: { ids: string[] }) {
  const { t } = useI18n()
  const [page, setPage] = useState(0)
  const pages = Math.max(1, Math.ceil(ids.length / AUDIO_CARD_PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const start = current * AUDIO_CARD_PAGE_SIZE
  const pageIds = ids.slice(start, start + AUDIO_CARD_PAGE_SIZE)
  const end = Math.min(ids.length, start + pageIds.length)
  // A file deleted or moved out of reach since the reply drops out of the card.
  const queries = useQueries({ queries: pageIds.map((id) => ({ queryKey: [...FILES_QUERY_KEY, 'chat-audio', id], queryFn: () => getStoredFile(id), retry: false, staleTime: 30_000 })) })
  const loading = queries.some((query) => query.isPending)
  const files = queries.flatMap((query) => (query.data && query.data.kind === 'file' ? [query.data] : []))
  if (pages === 1 && files.length === 0) return null
  return (
    <div className="mt-2 max-w-md rounded-md border border-line">
      <div className="flex items-center gap-2 border-b border-line py-1.5 pr-3 pl-3 text-sm font-semibold">
        <Music className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{t({ ko: '파일', en: 'Files' })}</span>
        <span className="font-mono text-xs font-normal tabular-nums text-muted-foreground">{pages === 1 ? files.length : ids.length}</span>
      </div>
      <div className="divide-y divide-line">
        {files.map((file) => <ChatAudioFileRow key={file.id} file={file} />)}
        {files.length === 0 ? (
          <div className="flex items-center gap-2 py-2 pr-3 pl-3 text-xs text-muted-foreground">
            {loading ? <LoaderCircle className="size-4 animate-spin" /> : null}
            {loading ? t({ ko: '불러오는 중…', en: 'Loading…' }) : t({ ko: '이 페이지의 파일을 열 수 없어.', en: 'Files on this page are unavailable.' })}
          </div>
        ) : null}
      </div>
      <CompactPager className="border-t border-line py-1 pr-1.5 pl-3" page={current} pages={pages} onPageChange={setPage} summary={`${start + 1}–${end} / ${ids.length}`} />
    </div>
  )
}

type FailedAudioJob = NonNullable<ChatToolCall['failedJobs']>[number] & { groupId: string | null }
type GroupCardBucket = { candidateIds: string[]; preloaded: Map<string, AudioCandidate>; waiting: number; failed: FailedAudioJob[] }

function ChatAudioCardList({ candidateRefs, pending, failed }: { candidateRefs: CandidateRef[]; pending: Array<{ jobId: number; groupId: string | null }>; failed: FailedAudioJob[] }) {
  const fallback = useStreamFallbackInterval(5_000)
  const ungroupedIds = candidateRefs.filter((ref) => ref.groupId === null).map((ref) => ref.id)
  // Resolve small ungrouped sets up front so they land under their real group card; large ungrouped sets paginate lazily.
  const eagerUngroupedIds = ungroupedIds.length <= AUDIO_CARD_PAGE_SIZE ? ungroupedIds : []
  const ungroupedQueries = useQueries({
    queries: eagerUngroupedIds.map((id) => ({ queryKey: [AUDIO_QUERY_KEY, 'candidate', id], queryFn: () => getAudioCandidate(id), retry: false, staleTime: 30_000 })),
  })
  const pendingGroups = [...new Set(pending.map((entry) => entry.groupId).filter((id): id is string => Boolean(id)))]
  const pendingQueries = useQueries({
    queries: pendingGroups.map((groupId) => ({
      queryKey: [AUDIO_QUERY_KEY, 'chat-pending', groupId],
      queryFn: () => listAudioCandidates(groupId, { limit: 200 }),
      refetchInterval: fallback,
      retry: false,
    })),
  })
  // A take deleted in the audio workspace leaves the reply too.
  const resolvedUngrouped = ungroupedQueries.flatMap((query) => (query.data && !query.data.deleted_at ? [query.data] : []))
  const landed = pendingQueries.flatMap((query) => query.data?.items ?? []).filter((item) => item.job_id !== null && pending.some((entry) => String(entry.jobId) === String(item.job_id)))
  const landedJobs = new Set(landed.map((item) => String(item.job_id)))
  const waiting = pending.filter((entry) => !landedJobs.has(String(entry.jobId)))

  const byGroup = new Map<string, GroupCardBucket>()
  const cardOf = (key: string) => {
    let card = byGroup.get(key)
    if (!card) {
      card = { candidateIds: [], preloaded: new Map(), waiting: 0, failed: [] }
      byGroup.set(key, card)
    }
    return card
  }
  const pushCandidate = (groupKey: string, id: string, candidate?: AudioCandidate) => {
    const card = cardOf(groupKey)
    if (!card.candidateIds.includes(id)) card.candidateIds.push(id)
    if (candidate) card.preloaded.set(id, candidate)
  }
  for (const ref of candidateRefs) {
    if (ref.groupId !== null) pushCandidate(ref.groupId, ref.id)
    else if (ungroupedIds.length > AUDIO_CARD_PAGE_SIZE) pushCandidate('', ref.id)
  }
  for (const candidate of resolvedUngrouped) pushCandidate(candidate.group_id, candidate.id, candidate)
  for (const candidate of landed) pushCandidate(candidate.group_id, candidate.id, candidate)
  for (const entry of waiting) cardOf(entry.groupId ?? '').waiting += 1
  for (const job of failed) cardOf(job.groupId ?? '').failed.push(job)

  if (byGroup.size === 0) return null
  return (
    <div className="mt-2 flex flex-col gap-2">
      {[...byGroup.entries()].map(([groupId, card]) => (
        <ChatAudioCard key={groupId || 'unknown'} groupId={groupId || null} candidateIds={card.candidateIds} preloaded={card.preloaded} waiting={card.waiting} failed={card.failed} />
      ))}
    </div>
  )
}

function ChatAudioCard({ groupId, candidateIds, preloaded, waiting, failed }: { groupId: string | null; candidateIds: string[]; preloaded: ReadonlyMap<string, AudioCandidate>; waiting: number; failed: FailedAudioJob[] }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [page, setPage] = useState(0)
  const [showAllFailed, setShowAllFailed] = useState(false)
  const group = useQuery({ queryKey: [AUDIO_QUERY_KEY, 'group', groupId], queryFn: () => getAudioGroup(groupId!), enabled: Boolean(groupId), retry: false, staleTime: 30_000 })
  const pages = Math.max(1, Math.ceil(candidateIds.length / AUDIO_CARD_PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const start = current * AUDIO_CARD_PAGE_SIZE
  const pageIds = candidateIds.slice(start, start + AUDIO_CARD_PAGE_SIZE)
  const end = Math.min(candidateIds.length, start + pageIds.length)
  const missingIds = pageIds.filter((id) => !preloaded.has(id))
  const queries = useQueries({
    queries: missingIds.map((id) => ({ queryKey: [AUDIO_QUERY_KEY, 'candidate', id], queryFn: () => getAudioCandidate(id), retry: false, staleTime: 30_000 })),
  })
  const fetchedById = new Map<string, AudioCandidate>()
  queries.forEach((query, index) => {
    if (query.data && !query.data.deleted_at) fetchedById.set(missingIds[index], query.data)
  })
  const loading = queries.some((query) => query.isPending)
  const candidates = pageIds.flatMap((id) => {
    const candidate = preloaded.get(id) ?? fetchedById.get(id)
    return candidate && !candidate.deleted_at ? [candidate] : []
  })
  if (pages === 1 && candidates.length === 0 && waiting === 0 && failed.length === 0) return null
  const readyCount = pages === 1 ? candidates.length : candidateIds.length
  const total = readyCount + waiting + failed.length
  const visibleFailed = showAllFailed ? failed : failed.slice(0, AUDIO_CARD_PAGE_SIZE)
  const hiddenFailed = failed.length - visibleFailed.length
  return (
    <div className="max-w-md rounded-md border border-line">
      <div className="flex items-center gap-2 border-b border-line py-1.5 pr-1.5 pl-3 text-sm font-semibold">
        <AudioLines className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{group.data?.name ?? t({ ko: '오디오', en: 'Audio' })}</span>
        <span className="font-mono text-xs font-normal tabular-nums text-muted-foreground">{readyCount} / {total}</span>
        {groupId ? <IconButton variant="ghost" size="icon-xs" label={t({ ko: '오디오 탭에서 열기', en: 'Open in Audio' })} onClick={() => navigate(`/audio?group=${encodeURIComponent(groupId)}`)}><ExternalLink /></IconButton> : null}
      </div>
      <div className="divide-y divide-line">
        {candidates.map((candidate) => <ChatAudioCandidateRow key={candidate.id} candidate={candidate} />)}
        {candidateIds.length > 0 && candidates.length === 0 ? (
          <div className="flex items-center gap-2 py-2 pr-3 pl-3 text-xs text-muted-foreground">
            {loading ? <LoaderCircle className="size-4 animate-spin" /> : null}
            {loading ? t({ ko: '불러오는 중…', en: 'Loading…' }) : t({ ko: '이 페이지의 오디오를 열 수 없어.', en: 'Audio takes on this page are unavailable.' })}
          </div>
        ) : null}
        {waiting > 0 ? (
          <div className="flex items-center gap-3 py-2 pr-3 pl-4 text-xs text-muted-foreground">
            <LoaderCircle className="size-4 animate-spin" />
            {t({ ko: '생성 중 {count}개', en: 'Generating {count}' }, { count: waiting })}
          </div>
        ) : null}
        {visibleFailed.map((job) => (
          <div key={job.jobId} className="flex items-center gap-3 py-2 pr-3 pl-4 text-xs text-destructive">
            <CircleAlert className="size-4 shrink-0" />
            <span className="min-w-0 truncate">{job.failureMessage}</span>
            <span className="ml-auto shrink-0 font-mono text-2xs text-muted-foreground">#{job.jobId}</span>
          </div>
        ))}
        {failed.length > AUDIO_CARD_PAGE_SIZE ? (
          <div className="flex justify-end px-2 py-1">
            <Button variant="ghost" size="xs" onClick={() => setShowAllFailed((open) => !open)}>
              {hiddenFailed > 0 ? t({ ko: '실패 {count}건 더 보기', en: 'Show {count} more failures' }, { count: hiddenFailed }) : t({ ko: '접기', en: 'Show less' })}
            </Button>
          </div>
        ) : null}
      </div>
      <CompactPager className="border-t border-line py-1 pr-1.5 pl-3" page={current} pages={pages} onPageChange={setPage} summary={`${start + 1}–${end} / ${candidateIds.length}`} />
    </div>
  )
}

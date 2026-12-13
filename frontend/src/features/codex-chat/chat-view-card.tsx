import { useState, type ReactNode } from 'react'
import { useQueries } from '@tanstack/react-query'
import { Download, LoaderCircle } from 'lucide-react'
import { CONTENT_PERMISSIONS, type ChatView, type ChatViewFileItem, type ChatViewRow, type StoredFileEntry } from '@conai/shared'
import { CompactPager } from '@/components/common/list-pager'
import { MediaCard } from '@/components/common/media-card'
import { IconButton } from '@/components/ui/icon-button'
import { ListRow } from '@/components/ui/list-row'
import { Progress } from '@/components/ui/progress'
import { SettingRow } from '@/components/ui/setting-row'
import { ChatAudioCandidateRow, ChatAudioFileRow } from '@/features/audio/chat-audio-cards'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { FilePreview } from '@/features/files/file-preview'
import { FileEntryIcon } from '@/features/files/file-preview-shared'
import { useImageViewModal } from '@/features/images/components/detail/image-view-modal-context'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY, getAudioCandidate } from '@/lib/api-audio'
import { FILES_QUERY_KEY, getStoredFile, storedFileDownloadUrl, storedFileThumbnailUrl } from '@/lib/api-files'
import { formatFileSize } from '@/lib/format-size'
import { cn } from '@/lib/utils'
import { useChatLibraryThumbs } from './chat-form-card'
import { ChatMediaMasonry } from './chat-media-masonry'
import { ProposalFrame } from './chat-proposal-parts'

/*
 * Display cards (a ```card block in a reply, decoded by the shared decodeChatView): read-only rows in the form card's
 * look, drawn in place of the code box. Dividers split the rows into sections, so they are drawn by the frame.
 */

type DrawnRow = Exclude<ChatViewRow, { component: 'Divider' }>

/** Library media of the card; media the reader's library does not show, or that fails to load, is left out. */
function MediaRow({ items }: { items: string[] }) {
  const { t } = useI18n()
  const viewer = useImageViewModal()
  const thumbOf = useChatLibraryThumbs(items)
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set())
  const shown = items.flatMap((hash) => {
    const thumb = failed.has(hash) ? null : thumbOf(hash)
    return thumb ? [{ hash, ...thumb }] : []
  })
  if (shown.length === 0) return null
  const tiles = shown.map(({ hash, src, blurred }) => (
    <MediaCard
      key={hash}
      className="w-full"
      disabled={!viewer}
      aria-label={t({ ko: '크게 보기', en: 'View larger' })}
      onClick={() => viewer?.openImageView({ compositeHash: hash, compositeHashes: shown.map((entry) => entry.hash), sourceItems: shown.map((entry) => entry.image) })}
      media={<img src={src} alt="" loading="lazy" className={cn('block w-full', blurred && 'blur-md')} onError={() => setFailed((current) => new Set(current).add(hash))} />}
    />
  ))
  return <div className="py-2"><ChatMediaMasonry tiles={tiles} size="sm" /></div>
}

const FILES_PAGE_SIZE = 6
/** What the browser plays in place (the server's audio preview types); ADTS .aac is offered as a plain file. */
const INLINE_AUDIO = /\.(?:mp3|wav|flac|ogg|oga|opus|m4a|weba)$/i

/** A file that is not playable audio: thumbnail or type icon, name, size; the row opens the file preview. */
function StoredFileRow({ file, onOpen }: { file: StoredFileEntry; onOpen: () => void }) {
  const { t } = useI18n()
  const { canViewImages } = useImagePermissions()
  const [thumbFailed, setThumbFailed] = useState(false)
  const visual = /^(?:image|video)\//.test(file.mimeType ?? '')
  const leading = canViewImages && visual && !thumbFailed
    ? <img src={storedFileThumbnailUrl(file.id)} alt="" loading="lazy" className="size-8 rounded-sm object-cover" onError={() => setThumbFailed(true)} />
    : <span className="flex size-8 items-center justify-center"><FileEntryIcon entry={file} /></span>
  return (
    <div className="flex items-center gap-1 pr-1.5">
      {/* Wrapped so the row is its own last child: the list's hairlines come from divide-y. */}
      <div className="min-w-0 flex-1">
        <ListRow asChild interactive size="sm" leading={leading} trailing={<span className="font-mono text-2xs">{formatFileSize(file.size)}</span>}>
          <button type="button" title={file.name} onClick={onOpen}><span className="truncate">{file.name}</span></button>
        </ListRow>
      </div>
      {canViewImages || !visual ? (
        <IconButton asChild variant="ghost" size="icon-xs" label={t({ ko: '내려받기', en: 'Download' })}>
          <a href={storedFileDownloadUrl(file.id)} download={file.name}><Download /></a>
        </IconButton>
      ) : null}
    </div>
  )
}

/**
 * Files and sound takes the reply picked out (`files:`): audio plays in place, other files open in the file preview.
 * Only the current page is fetched; what is deleted, a folder, out of reach or a private attachment is left out.
 */
function FilesRow({ items }: { items: ChatViewFileItem[] }) {
  const { t } = useI18n()
  const auth = useAuthStatusQuery().data
  const [page, setPage] = useState(0)
  const [preview, setPreview] = useState<StoredFileEntry | null>(null)
  const canViewFiles = !!auth?.authenticated && (auth.hasCredentials === false || hasAuthPermission(auth.permissionKeys, CONTENT_PERMISSIONS.read))
  const pages = Math.max(1, Math.ceil(items.length / FILES_PAGE_SIZE))
  const current = Math.min(page, pages - 1)
  const start = current * FILES_PAGE_SIZE
  const pageItems = canViewFiles ? items.slice(start, start + FILES_PAGE_SIZE) : []
  const fileIds = pageItems.flatMap((item) => (item.kind === 'file' ? [item.id] : []))
  const takeIds = pageItems.flatMap((item) => (item.kind === 'audio' ? [item.id] : []))
  const fileQueries = useQueries({ queries: fileIds.map((id) => ({ queryKey: [...FILES_QUERY_KEY, 'chat-audio', id], queryFn: () => getStoredFile(id), retry: false, staleTime: 30_000 })) })
  const takeQueries = useQueries({ queries: takeIds.map((id) => ({ queryKey: [AUDIO_QUERY_KEY, 'candidate', id], queryFn: () => getAudioCandidate(id), retry: false, staleTime: 30_000 })) })
  if (!canViewFiles) return null
  const files = new Map(fileQueries.flatMap((query, index) => (query.data && query.data.kind === 'file' && !query.data.chatAttachment ? [[fileIds[index], query.data] as const] : [])))
  const takes = new Map(takeQueries.flatMap((query, index) => (query.data && !query.data.deleted_at ? [[takeIds[index], query.data] as const] : [])))
  const rows = pageItems.flatMap((item) => {
    const take = item.kind === 'audio' ? takes.get(item.id) : undefined
    if (take) return [<ChatAudioCandidateRow key={item.id} candidate={take} openInAudio />]
    const file = item.kind === 'file' ? files.get(item.id) : undefined
    if (!file) return []
    return [INLINE_AUDIO.test(file.name) ? <ChatAudioFileRow key={item.id} file={file} /> : <StoredFileRow key={item.id} file={file} onOpen={() => setPreview(file)} />]
  })
  const loading = [...fileQueries, ...takeQueries].some((query) => query.isPending)
  if (pages === 1 && rows.length === 0) return null
  return (
    <div className="py-1">
      <div className="divide-y divide-line">
        {rows}
        {rows.length === 0 ? (
          <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
            {loading ? <LoaderCircle className="size-4 animate-spin" /> : null}
            {loading ? t({ ko: '불러오는 중…', en: 'Loading…' }) : t({ ko: '이 페이지의 파일을 열 수 없어.', en: 'Files on this page are unavailable.' })}
          </div>
        ) : null}
      </div>
      <CompactPager className="border-t border-line pt-1" page={current} pages={pages} onPageChange={setPage} summary={`${start + 1}–${start + pageItems.length} / ${items.length}`} />
      {preview ? <FilePreview entry={preview} onClose={() => setPreview(null)} onNavigate={setPreview} /> : null}
    </div>
  )
}

/** One renderer per drawn row: a new member of ChatViewRow fails typecheck until it has one. */
const VIEW_ROWS: { [K in DrawnRow['component']]: (row: Extract<DrawnRow, { component: K }>) => ReactNode } = {
  Text: (row) => {
    if (row.variant === 'heading') return <p className="pb-1 pt-2 text-xs font-semibold first:pt-0">{row.text}</p>
    return <p className={cn('whitespace-pre-wrap py-2', row.variant === 'caption' ? 'text-xs text-muted-foreground' : 'text-sm')}>{row.text}</p>
  },
  Stat: (row) => (
    <SettingRow label={row.label}><span className="text-right text-sm tabular-nums">{row.value}</span></SettingRow>
  ),
  Progress: (row) => (
    <SettingRow label={row.label} controlWidth="standard">
      <Progress aria-label={row.label} value={Math.min(row.value, row.max)} max={row.max} className="flex-1" />
      <span className="min-w-8 text-right font-mono text-xs tabular-nums text-muted-foreground">{row.text}</span>
    </SettingRow>
  ),
  Media: (row) => <MediaRow items={row.items} />,
  Files: (row) => <FilesRow items={row.items} />,
}

function ViewRow({ row }: { row: DrawnRow }) {
  const render = VIEW_ROWS[row.component] as (row: DrawnRow) => ReactNode
  return render(row)
}

function sections(rows: ChatViewRow[]): DrawnRow[][] {
  const split: DrawnRow[][] = [[]]
  for (const row of rows) {
    if (row.component === 'Divider') split.push([])
    else split[split.length - 1].push(row)
  }
  return split.filter((section) => section.length > 0)
}

/** A ```card block of a reply, in place, the width of the reply text. */
export function ChatViewCard({ view }: { view: ChatView }) {
  return (
    <ProposalFrame className="my-2">
      {sections(view.rows).map((section, index) => (
        <div key={index} className="border-t border-line pt-2.5 first:border-t-0 first:pt-0">
          {section.map((row, rowIndex) => <ViewRow key={rowIndex} row={row} />)}
        </div>
      ))}
    </ProposalFrame>
  )
}

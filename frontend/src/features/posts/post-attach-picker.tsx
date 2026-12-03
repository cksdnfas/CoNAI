import { useState, type ReactNode } from 'react'
import { FileText, FolderTree, Music, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { CountBadge } from '@/components/ui/count-badge'
import { IconButton } from '@/components/ui/icon-button'
import { ModalFooter } from '@/components/ui/modal'
import { MediaCard } from '@/components/common/media-card'
import { Tip } from '@/components/ui/tooltip'
import { AttachModal } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { useI18n } from '@/i18n'
import { buildApiUrl } from '@/lib/api-url'
import { storedFileThumbnailUrl } from '@/lib/api-files'
import { cn } from '@/lib/utils'
import { AttachAudioTab } from './post-attach-audio-tab'
import { AttachFilesTab } from './post-attach-files-tab'
import { AttachMediaTab } from './post-attach-media-tab'
import { AttachPostsTab, coverSrc } from './post-attach-posts-tab'
import { ExtensionTile, attachMarkdown, type AttachItem, type AttachTab, type PostInsertStyle } from './post-attach-shared'

export type { AttachTab } from './post-attach-shared'

/** One small square in the tray: what was picked, in order; a click takes it back out. */
function TrayThumb({ item, position, onRemove }: { item: AttachItem; position: number; onRemove: () => void }) {
  const { t } = useI18n()
  const [failed, setFailed] = useState(false)
  const label = item.kind === 'media' ? t({ ko: '미디어', en: 'Media' }) : item.kind === 'post' ? item.title : item.name
  let body
  if (item.kind === 'media' && !failed) {
    body = item.mimeType?.startsWith('video/')
      ? <video src={buildApiUrl(`/api/images/${item.hash}/file`)} preload="metadata" muted playsInline className="size-full object-cover" />
      : <img src={buildApiUrl(`/api/images/${item.hash}/thumbnail`)} alt="" onError={() => setFailed(true)} className="size-full object-cover" />
  } else if (item.kind === 'group') body = failed ? <FolderTree className="size-4" /> : <img src={buildApiUrl(`/api/groups/${item.id}/thumbnail`)} alt="" onError={() => setFailed(true)} className="size-full object-cover" />
  else if (item.kind === 'post') body = item.cover && !failed ? <img src={coverSrc(item.cover)} alt="" onError={() => setFailed(true)} className="size-full object-cover" /> : <FileText className="size-4" />
  else if (item.kind === 'file') body = item.mimeType?.startsWith('image/') && !failed ? <img src={storedFileThumbnailUrl(item.id)} alt="" onError={() => setFailed(true)} className="size-full object-cover" /> : <ExtensionTile name={item.name} className="size-full" />
  else if (item.kind === 'audio') body = <Music className="size-4" />
  else body = <FileText className="size-4" />
  return (
    <Tip content={t({ ko: '{name} 빼기', en: 'Remove {name}' }, { name: label })}>
      <span className="relative size-10 shrink-0">
        <MediaCard onClick={onRemove} aria-label={t({ ko: '{name} 빼기', en: 'Remove {name}' }, { name: label })}
          className="size-10" mediaClassName="size-full"
          media={<span className="flex size-full items-center justify-center text-muted-foreground">{body}</span>}
          overlay={item.kind === 'group' && !failed ? <FolderTree className="absolute bottom-0.5 left-0.5 size-3 text-white drop-shadow" /> : undefined} />
        <CountBadge corner="top-right" count={position} className="-top-1 -right-1" />
      </span>
    </Tip>
  )
}

/**
 * Everything the app can put into a post, in the attach window: library media (or whole groups), audio takes, other posts
 * (as a card or a link) and store files. Picks from every tab go in together, in the order they were picked.
 */
export function PostAttachPicker({ initialTab, onClose, onInsert }: { initialTab: AttachTab; onClose: () => void; onInsert: (lines: string[]) => void }) {
  const { t } = useI18n()
  const { canBrowseLibrary } = useAttachAccess()
  const [selected, setSelected] = useState<AttachItem[]>([])
  const [postStyle, setPostStyle] = useState<PostInsertStyle>('card')

  const tabs: Array<{ value: AttachTab; label: string; content: ReactNode }> = [
    ...(canBrowseLibrary ? [
      { value: 'media' as const, label: t({ ko: '라이브러리', en: 'Library' }), content: <AttachMediaTab selected={selected} setSelected={setSelected} /> },
      { value: 'file' as const, label: t({ ko: '보관함', en: 'Files' }), content: <AttachFilesTab selected={selected} setSelected={setSelected} /> },
      { value: 'audio' as const, label: t({ ko: '오디오', en: 'Audio' }), content: <AttachAudioTab selected={selected} setSelected={setSelected} /> },
    ] : []),
    { value: 'post', label: t({ ko: '게시물', en: 'Posts' }), content: <AttachPostsTab selected={selected} setSelected={setSelected} postStyle={postStyle} onPostStyleChange={setPostStyle} /> },
  ]

  return (
    <AttachModal
      title={t({ ko: '앱 자료 넣기', en: 'Insert from the app' })}
      onClose={onClose}
      extraTabs={tabs}
      initialTab={initialTab}
      footer={<ModalFooter className="flex-nowrap">
        <div className={cn('-ml-1 flex min-w-0 flex-1 items-center gap-2.5 scroll-x p-1', !selected.length && 'hidden')}>
          {selected.map((item, index) => <TrayThumb key={item.key} item={item} position={index + 1} onRemove={() => setSelected((current) => current.filter((entry) => entry.key !== item.key))} />)}
        </div>
        <span className={cn('shrink-0 text-sm tabular-nums text-muted-foreground', !selected.length && 'mr-auto')}>{t({ ko: '{count}개', en: '{count} picked' }, { count: selected.length })}</span>
        <IconButton variant="ghost" disabled={!selected.length} label={t({ ko: '선택 해제', en: 'Clear selection' })} onClick={() => setSelected([])}><X /></IconButton>
        <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t({ ko: '취소', en: 'Cancel' })}</Button>
        <Button type="button" size="sm" variant="default" disabled={!selected.length} onClick={() => onInsert(selected.map((item) => attachMarkdown(item, postStyle)))}>{t({ ko: '넣기', en: 'Insert' })}</Button>
      </ModalFooter>}
    />
  )
}

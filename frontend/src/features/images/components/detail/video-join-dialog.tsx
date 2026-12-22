import { useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, X } from 'lucide-react'
import { EditorFooter } from '@/components/ui/editor-footer'
import { IconButton } from '@/components/ui/icon-button'
import { ListRow } from '@/components/ui/list-row'
import { Modal, ModalBody } from '@/components/ui/modal'
import { AttachModal } from '@/features/attach/attach-modal'
import { useI18n } from '@/i18n'
import { storedFileThumbnailUrl } from '@/lib/api-files'
import { libraryThumbnailUrl } from '@/lib/api-sprite'

/** As the server takes them (POST /api/images/media-edit). */
const MAX_VIDEOS = 500
const VIDEO_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.ogv']

/** `source`: a library hash, or `file:<id>`. */
type JoinSource = { source: string; name: string }

const thumbnailUrl = (source: string) => (source.startsWith('file:') ? storedFileThumbnailUrl(source.slice('file:'.length)) : libraryThumbnailUrl(source))

/** The order in which videos are joined; the one in view comes first and any may repeat. */
export function VideoJoinDialog({ first, saving, onJoin, onClose }: { first: JoinSource; saving: boolean; onJoin: (sources: string[]) => void; onClose: () => void }) {
  const { t } = useI18n()
  const nextKey = useRef(1)
  const [items, setItems] = useState([{ ...first, key: 0 }])
  const [picking, setPicking] = useState(false)

  const add = (sources: JoinSource[]) => {
    setItems([...items, ...sources.map((item) => ({ ...item, key: nextKey.current++ }))])
    setPicking(false)
  }
  const move = (index: number, direction: -1 | 1) => {
    const next = [...items]
    ;[next[index], next[index + direction]] = [next[index + direction], next[index]]
    setItems(next)
  }

  return (
    <>
      <Modal open title={t({ ko: '이어 붙이기', en: 'Join' })} size="md" onClose={onClose}>
        <ModalBody>
          <ol>
            {items.map((item, index) => (
              <ListRow
                key={item.key}
                asChild
                leading={<img src={thumbnailUrl(item.source)} alt="" loading="lazy" className="size-11 rounded-sm object-cover" />}
                trailing={(
                  <span className="flex items-center gap-1">
                    <IconButton size="icon-sm" variant="ghost" label={t({ ko: '위로', en: 'Move up' })} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp /></IconButton>
                    <IconButton size="icon-sm" variant="ghost" label={t({ ko: '아래로', en: 'Move down' })} disabled={index === items.length - 1} onClick={() => move(index, 1)}><ArrowDown /></IconButton>
                    <IconButton size="icon-sm" variant="ghost" label={t({ ko: '빼기', en: 'Remove' })} onClick={() => setItems(items.filter(({ key }) => key !== item.key))}><X /></IconButton>
                  </span>
                )}
              >
                <li><span className="truncate" title={item.name}>{item.name}</span></li>
              </ListRow>
            ))}
          </ol>
          <EditorFooter onSave={() => onJoin(items.map(({ source }) => source))} canSave={items.length > 1} saving={saving} saveLabel={t({ ko: '이어 붙이기', en: 'Join' })}>
            <IconButton size="icon-sm" variant="ghost" label={t({ ko: '영상 넣기', en: 'Add videos' })} disabled={saving} onClick={() => setPicking(true)}><Plus /></IconButton>
          </EditorFooter>
        </ModalBody>
      </Modal>
      {picking ? (
        <AttachModal
          title={t({ ko: '영상 넣기', en: 'Add videos' })}
          library={{ maxCount: MAX_VIDEOS, mediaKind: 'video', applyLabel: t({ ko: '넣기', en: 'Add' }), onPick: (media) => add(media.map(({ compositeHash, name }) => ({ source: compositeHash, name }))) }}
          files={{ accept: VIDEO_EXTENSIONS, pickLabel: (count) => t({ ko: '{count}개 넣기', en: 'Add {count}' }, { count }), onPick: (entries) => add(entries.map(({ id, name }) => ({ source: `file:${id}`, name }))) }}
          onClose={() => setPicking(false)}
        />
      ) : null}
    </>
  )
}

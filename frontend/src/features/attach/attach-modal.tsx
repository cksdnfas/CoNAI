import { useRef, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { SegmentedTabBar } from '@/components/common/segmented-tab-bar'
import { MediaFileDropSurface } from '@/components/media/media-file-drop-surface'
import { MediaLibraryBrowser, type MediaLibraryKind } from '@/components/media/media-library-browser'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EmptyState } from '@/components/ui/empty-state'
import { FieldInfo } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Modal } from '@/components/ui/modal'
import { FileBrowser, type FileBrowserPicker } from '@/features/files/file-browser'
import { getImageListDisplayName } from '@/features/images/components/image-list/image-list-utils'
import { useDropZoneState } from '@/features/upload/use-drop-zone-state'
import { useI18n } from '@/i18n'
import type { StoredFileEntry } from '@conai/shared'
import { useAttachAccess } from './use-attach-access'

export interface MediaLibrarySelection {
  compositeHash: string
  name: string
  mimeType: string | null
}

/** The 첨부 tab: the person's own files, dropped or chosen. */
export interface AttachUploadSource {
  accept?: string
  multiple?: boolean
  onPick: (files: File[]) => void
}

/** The 라이브러리 tab: library media, one confirm for the whole selection. */
export interface AttachLibrarySource {
  initial?: MediaLibrarySelection[]
  maxCount: number
  mediaKind?: MediaLibraryKind
  initialGroupPath?: string
  /** Opens at this group (wins over `initialGroupPath`). */
  initialGroupId?: number
  /** Chat can apply an empty selection to remove its existing attachments. */
  allowEmpty?: boolean
  applyLabel?: string
  note?: string
  onPick: (items: MediaLibrarySelection[]) => void
}

/** The 파일함 tab: stored files (and folders with `pickFolders`). */
export type AttachFilesSource = Omit<FileBrowserPicker, 'picked'> & {
  /** The folder it opens in (null: the top). */
  initialParentId?: string | null
}

/** One more place a screen can attach from (NovelAI's saved assets, the save folder, characters, styles). */
export interface AttachExtraTab {
  value: string
  label: string
  content: ReactNode
  /** Goes before 첨부. */
  leading?: boolean
}

/**
 * The app's one attach window: 첨부 (own files) · 라이브러리 · 파일함, and a screen's own tabs. A tab the account may not
 * use is left out, and a single tab shows no tab bar.
 */
export function AttachModal({ title, upload, library, files, extraTabs = [], initialTab, busy = false, footer, onTabChange, onClose }: {
  title?: string
  upload?: AttachUploadSource
  library?: AttachLibrarySource
  files?: AttachFilesSource
  extraTabs?: AttachExtraTab[]
  /** The tab it opens on (default: the first). */
  initialTab?: string
  /** A pick is being read: the window stays and takes no other pick. */
  busy?: boolean
  /** A pinned row under every tab, when the screen confirms all its tabs together. */
  footer?: ReactNode
  onTabChange?: (value: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const { canAttach, canBrowseLibrary } = useAttachAccess()
  const extra = (leading: boolean) => extraTabs.filter((tab) => Boolean(tab.leading) === leading).map(({ value, label }) => ({ value, label }))
  const tabs = [
    ...extra(true),
    ...(upload && canAttach ? [{ value: 'upload', label: t({ ko: '첨부', en: 'Upload' }) }] : []),
    ...(library && canBrowseLibrary ? [{ value: 'library', label: t({ ko: '라이브러리', en: 'Library' }) }] : []),
    ...(files && canBrowseLibrary ? [{ value: 'files', label: t({ ko: '파일함', en: 'Files' }) }] : []),
    ...extra(false),
  ]
  const [chosenTab, setChosenTab] = useState(initialTab)
  const tab = tabs.find((item) => item.value === chosenTab)?.value ?? tabs[0]?.value
  const [media, setMedia] = useState(() => new Map((library?.initial ?? []).map((item) => [item.compositeHash, item])))
  const [folderId, setFolderId] = useState(files?.initialParentId ?? null)
  const picked = useState<StoredFileEntry[]>([])
  const onlyUpload = tabs.every((item) => item.value === 'upload')

  return (
    <Modal
      open
      title={title ?? t({ ko: '첨부', en: 'Attach' })}
      onClose={() => { if (!busy) onClose() }}
      size={onlyUpload ? 'md' : tabs.every((item) => item.value === 'files') ? 'lg' : 'xl'}
      height={onlyUpload ? 'auto' : 'tall'}
      headerContent={tabs.length > 1 ? (
        <SegmentedTabBar value={tab ?? ''} items={tabs} ariaLabel={t({ ko: '어디에서 고를지', en: 'Where to pick from' })} onChange={(value) => { setChosenTab(value); onTabChange?.(value) }} />
      ) : undefined}
    >
      {tab === undefined ? <EmptyState title={t({ ko: '첨부할 권한이 없어', en: 'You cannot attach here' })} />
        : tab === 'upload' && upload ? <AttachUploadTab source={upload} busy={busy} />
        : tab === 'library' && library ? <>
          <MediaLibraryBrowser
            selectedIds={[...media.keys()]}
            maxCount={library.maxCount}
            mediaKind={library.mediaKind}
            initialGroupPath={library.initialGroupPath}
            initialGroupId={library.initialGroupId}
            disabled={busy}
            onSelectedIdsChange={(ids, items) => {
              const available = new Map(media)
              for (const item of items) {
                if (item.composite_hash) available.set(item.composite_hash, { compositeHash: item.composite_hash, name: getImageListDisplayName(item), mimeType: item.mime_type ?? null })
              }
              setMedia(new Map(ids.flatMap((id) => available.has(id) ? [[id, available.get(id)!] as const] : [])))
            }}
          />
          <EditorFooter
            onSave={() => library.onPick([...media.values()])}
            canSave={media.size <= library.maxCount && (library.allowEmpty || media.size > 0)}
            saving={busy}
            saveLabel={library.applyLabel ?? t({ ko: '선택', en: 'Select' })}
          >
            <span className="mr-auto flex items-center gap-1 text-sm text-muted-foreground">
              {t({ ko: '{count}개 선택', en: '{count} selected' }, { count: media.size })}
              {library.note ? <FieldInfo>{library.note}</FieldInfo> : null}
            </span>
            <IconButton variant="ghost" disabled={!media.size || busy} label={t({ ko: '선택 해제', en: 'Clear selection' })} onClick={() => setMedia(new Map())}><X /></IconButton>
          </EditorFooter>
        </>
        : tab === 'files' && files ? <FileBrowser parentId={folderId} onNavigate={setFolderId} picked={picked} onPick={(entries) => { if (!busy) files.onPick(entries) }} pickFolders={files.pickFolders} pickLabel={files.pickLabel} accept={files.accept} refuse={files.refuse} refuseReason={files.refuseReason} />
        : extraTabs.find((item) => item.value === tab)?.content}
      {footer}
    </Modal>
  )
}

function AttachUploadTab({ source, busy }: { source: AttachUploadSource; busy: boolean }) {
  const { t } = useI18n()
  const input = useRef<HTMLInputElement>(null)
  const pick = (files: File[]) => { if (files.length && !busy) source.onPick(source.multiple ? files : files.slice(0, 1)) }
  const drop = useDropZoneState<HTMLButtonElement>({ onDropFiles: pick })
  return <>
    <input ref={input} type="file" accept={source.accept} multiple={source.multiple} hidden onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ''; pick(files) }} />
    <MediaFileDropSurface
      ariaLabel={t({ ko: '첨부할 파일 고르기', en: 'Choose files to attach' })}
      active={drop.isDragActive}
      disabled={busy}
      className="flex flex-1"
      contentClassName="min-h-56"
      onClick={() => input.current?.click()}
      onDrop={drop.handleDrop}
      onDragEnter={drop.handleDragEnter}
      onDragOver={drop.handleDragOver}
      onDragLeave={drop.handleDragLeave}
    />
  </>
}

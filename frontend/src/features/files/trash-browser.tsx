import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CONTENT_PERMISSIONS, type StoredFileTrashEntry, type SystemFolderEntry } from '@conai/shared'
import { Download, File, Folder, LayoutGrid, List, RefreshCw, RotateCcw, Trash2 } from 'lucide-react'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { PageToolbar } from '@/components/common/page-toolbar'
import { PathBreadcrumbs } from '@/components/common/path-breadcrumbs'
import { MediaCard } from '@/components/common/media-card'
import { SegmentedControl } from '@/components/common/segmented-control'
import { SelectionActionBar, SelectionBarAction } from '@/components/common/selection-action-bar'
import { ListPager } from '@/components/common/list-pager'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { DataCheckTd, DataCheckTh, DataTable, DataTd, DataTh, DataTr } from '@/components/ui/data-table'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { LoadingState } from '@/components/ui/loading-state'
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal'
import { SidebarItem } from '@/components/ui/sidebar'
import { Text } from '@/components/ui/text'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { pageAction, pageArray, pageText } from '@/features/codex-chat/page-action-helpers'
import { useChatPageDataPermissions } from '@/features/codex-chat/use-chat-page-permissions'
import { refreshRestoredImageListCaches } from '@/features/images/image-list-cache'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY } from '@/lib/api-audio'
import { NAI_CHARACTER_REFERENCE_ASSETS_QUERY_KEY } from '@/lib/api-image-generation-nai'
import {
  FILE_TRASH_PAGE_SIZE,
  FILES_QUERY_KEY,
  deleteStoredFileTrash,
  emptyStoredFileTrash,
  listStoredFileTrash,
  restoreStoredFileTrash,
  storedFileTrashDownloadUrl,
  storedFileTrashThumbnailUrl,
  storedFileTrashViewUrl,
} from '@/lib/api-files'
import {
  SYSTEM_FOLDERS_QUERY_KEY,
  SYSTEM_FOLDER_PAGE_SIZE,
  deleteRecycleBinFiles,
  emptyRecycleBin,
  listSystemFolder,
  listSystemFolderRoots,
  restoreRecycleBinFiles,
  systemFolderDownloadUrl,
  systemFolderThumbnailUrl,
  systemFolderViewUrl,
} from '@/lib/api-system-folders'
import { getErrorMessage } from '@/lib/error-message'
import { formatFileSize } from '@/lib/format-size'
import { cn } from '@/lib/utils'
import { useFileViewMode } from './file-view-mode'
import { TreeUploadStatus } from './tree-upload-status'
import { FileEntryIcon as EntryIcon, FileMediaPreview, FilePreviewNavigation, fileMediaKind as mediaKind, filePreviewKind, readFilePreviewMime } from './file-preview-shared'

const FileCodePreview = lazy(() => import('./file-code-preview'))

export type TrashTab = 'files' | 'system'

type Translate = ReturnType<typeof useI18n>['t']

/** Bytes of a trashed text file shown in the preview (first part only). */
const TEXT_PREVIEW_BYTES = 256 * 1024

function sourceLabel(source: string | null, t: Translate) {
  if (source === 'library') return t({ ko: '라이브러리', en: 'Library' })
  if (source === 'metadata-edit') return t({ ko: '메타데이터 편집', en: 'Metadata edit' })
  if (source === 'audio') return t({ ko: '오디오', en: 'Audio' })
  if (source === 'nai-asset') return t({ ko: 'NAI 에셋', en: 'NAI asset' })
  if (source === 'generation') return t({ ko: '저장 실패 생성물', en: 'Unsaved output' })
  if (source?.startsWith('workflow-')) return t({ ko: '워크플로 정리', en: 'Workflow cleanup' })
  return null
}

const systemDisplayName = (entry: SystemFolderEntry) => entry.recycle?.originalName ?? entry.name

function useTrashCounts() {
  const auth = useAuthStatusQuery()
  const permissions = auth.data?.permissionKeys ?? []
  const canFileTrash = permissions.includes(CONTENT_PERMISSIONS.read) && permissions.includes(CONTENT_PERMISSIONS.delete)
  const canSystemBin = auth.data?.isAdmin === true
  const accountKey = auth.data?.accountId ?? (auth.data?.hasCredentials ? 'anonymous' : 'bootstrap')
  const fileTrash = useQuery({
    queryKey: [...FILES_QUERY_KEY, accountKey, 'trash', 'count'],
    queryFn: ({ signal }) => listStoredFileTrash(0, 1, signal),
    enabled: canFileTrash,
  })
  const roots = useQuery({
    queryKey: [...SYSTEM_FOLDERS_QUERY_KEY, 'roots'],
    queryFn: listSystemFolderRoots,
    enabled: canSystemBin,
  })
  const systemBin = useQuery({
    queryKey: [...SYSTEM_FOLDERS_QUERY_KEY, 'list', 'recycle-bin', '', 'count'],
    queryFn: () => listSystemFolder('recycle-bin', '', 0, 1),
    enabled: canSystemBin && roots.data?.some((root) => root.id === 'recycle-bin' && root.available) === true,
  })
  const fileCount = canFileTrash ? fileTrash.data?.total : undefined
  const systemCount = canSystemBin ? (systemBin.data?.total ?? (roots.data ? 0 : undefined)) : undefined
  const totalCount = fileCount === undefined && systemCount === undefined ? undefined : (fileCount ?? 0) + (systemCount ?? 0)
  return { canFileTrash, canSystemBin, fileCount, systemCount, totalCount, accountKey }
}

/** Standalone sidebar row for the unified Recycle Bin (file store trash + admin library/media recycle bin). */
export function TrashSidebarItem({ active, onOpen }: { active: boolean; onOpen: () => void }) {
  const { t } = useI18n()
  const { canFileTrash, canSystemBin, totalCount } = useTrashCounts()
  if (!canFileTrash && !canSystemBin) return null
  return (
    <SidebarItem
      icon={Trash2}
      label={t({ ko: '휴지통', en: 'Recycle bin' })}
      count={totalCount !== undefined ? totalCount.toLocaleString() : undefined}
      active={active}
      onClick={onOpen}
    />
  )
}

function TrashEntryThumb({ src, entry, className, iconClassName }: {
  src: string | null
  entry: { name: string; kind: 'file' | 'folder'; mimeType: string | null }
  className: string
  iconClassName?: string
}) {
  const [failed, setFailed] = useState(false)
  const showThumb = src !== null && entry.kind === 'file' && ['image', 'video'].includes(mediaKind(entry)) && entry.mimeType !== 'image/svg+xml' && !failed
  return (
    <span className={cn('flex shrink-0 items-center justify-center overflow-hidden rounded-sm bg-surface-low', className)}>
      {showThumb
        ? <img src={src} alt="" loading="lazy" draggable={false} onError={() => setFailed(true)} className="size-full object-cover" />
        : <EntryIcon entry={entry} className={iconClassName} />}
    </span>
  )
}

function TrashFilePreviewModal<T extends { name: string; size: number }>({
  entry,
  files,
  getKey,
  title,
  viewUrl,
  downloadUrl,
  queryKey,
  onClose,
  onNavigate,
}: {
  entry: T
  files: T[]
  getKey: (entry: T) => string
  title: string
  viewUrl: string
  downloadUrl: string
  queryKey: readonly unknown[]
  onClose: () => void
  onNavigate: (entry: T) => void
}) {
  const { t } = useI18n()
  const key = getKey(entry)
  const index = files.findIndex((file) => getKey(file) === key)
  const previous = index > 0 ? files[index - 1] : null
  const next = index >= 0 && index < files.length - 1 ? files[index + 1] : null
  return (
    <Modal
      open
      title={title}
      onClose={onClose}
      size="xl"
      headerContent={(
        <div className="flex items-center gap-1">
          <FilePreviewNavigation previous={previous} next={next} onNavigate={onNavigate} />
          <span className="flex-1 text-xs text-muted-foreground">{formatFileSize(entry.size)}</span>
          <IconButton asChild variant="ghost" size="icon-sm" label={t({ ko: '다운로드', en: 'Download' })}>
            <a href={downloadUrl} download><Download /></a>
          </IconButton>
        </div>
      )}
    >
      <TrashFilePreviewContent key={viewUrl} name={entry.name} url={viewUrl} queryKey={queryKey} />
    </Modal>
  )
}

function TrashFilePreviewContent({ name, url, queryKey }: { name: string; url: string; queryKey: readonly unknown[] }) {
  const { t } = useI18n()
  const [mediaFailed, setMediaFailed] = useState(false)
  const extension = name.split('.').at(-1)?.toLowerCase() ?? ''
  const mime = useQuery({
    queryKey: [...queryKey, 'view-type'],
    queryFn: () => readFilePreviewMime(url),
    retry: false,
  })
  const kind = filePreviewKind(mime.data)
  const text = useQuery({
    queryKey: [...queryKey, 'text'],
    queryFn: async () => {
      const response = await fetch(url, { credentials: 'include', headers: { Range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` } })
      if (!response.ok) throw new Error('No preview')
      return response.text()
    },
    enabled: kind === 'text',
    retry: false,
  })
  const unavailable = <EmptyState icon={File} title={t({ ko: '미리 볼 수 없는 파일이야', en: 'No preview for this file' })} />
  let content
  if (mime.isPending) content = <LoadingState />
  else if (mime.isError || mediaFailed || kind === null) content = unavailable
  else if (kind !== 'text') content = <FileMediaPreview kind={kind} url={url} name={name} onError={() => setMediaFailed(true)} />
  else if (text.isPending) content = <LoadingState />
  else if (text.isError) content = unavailable
  else content = <FileCodePreview text={text.data} extension={extension} wrap firstLine={1} />
  return <ModalBody><Suspense fallback={<LoadingState />}>{content}</Suspense></ModalBody>
}

function FileStoreTrashView({
  accountKey,
  viewMode,
  sidebar,
  breadcrumbs,
  tabControl,
  systemBin,
}: {
  accountKey: string | number
  viewMode: 'grid' | 'list'
  sidebar: ReactNode
  breadcrumbs: ReactNode
  tabControl: ReactNode
  /** The admin library/media bin when it has items, offered from the empty state. */
  systemBin: { count: number; onOpen: () => void } | null
}) {
  const { t, formatDateTime, formatNumber } = useI18n()
  const { showSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const chatCanReadFiles = useChatPageDataPermissions().canReadFiles
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<StoredFileTrashEntry | null>(null)
  const [conflicts, setConflicts] = useState<StoredFileTrashEntry[]>([])
  const query = useQuery({
    queryKey: [...FILES_QUERY_KEY, accountKey, 'trash', 'list', offset],
    queryFn: ({ signal }) => listStoredFileTrash(offset, FILE_TRASH_PAGE_SIZE, signal),
  })
  // A later page emptied by deletes or restores steps back to the last page that still has items.
  const listTotal = query.data?.total ?? 0
  const emptyPage = offset > 0 && query.data !== undefined && query.data.entries.length === 0
  useEffect(() => {
    if (emptyPage) setOffset(listTotal > 0 ? Math.floor((listTotal - 1) / FILE_TRASH_PAGE_SIZE) * FILE_TRASH_PAGE_SIZE : 0)
  }, [emptyPage, listTotal])
  const entries = query.data?.entries ?? []
  const files = entries.filter((entry) => entry.kind === 'file')
  const selection = entries.filter((entry) => selected.includes(entry.id))
  const refresh = () => queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })

  const mutation = useMutation({
    mutationFn: (action: () => Promise<void>) => action(),
    onSuccess: async () => {
      setSelected([])
      await refresh()
    },
    onError: (error) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '휴지통 작업에 실패했어.', en: 'Recycle bin action failed.' })) }),
  })
  const busy = mutation.isPending

  const restore = (targets: StoredFileTrashEntry[], conflict: 'fail' | 'rename') => mutation.mutateAsync(async () => {
    const result = await restoreStoredFileTrash(targets.map((entry) => entry.id), conflict)
    const conflicting = result.failed.filter((item) => item.code === 'conflict').map((item) => item.id)
    const otherFailure = result.failed.find((item) => item.code !== 'conflict')
    setConflicts(targets.filter((entry) => conflicting.includes(entry.id)))
    if (result.done.length > 0) {
      const toRoot = result.done.some((item) => item.restoredToRoot)
      showSnackbar({
        tone: 'info',
        message: toRoot
          ? t({ ko: '{count}개 복원했어. 원래 폴더가 없어 최상위로 옮겼어.', en: 'Restored {count}. Items whose folder was removed went to the top level.' }, { count: result.done.length })
          : t({ ko: '{count}개 복원했어.', en: 'Restored {count}.' }, { count: result.done.length }),
      })
    }
    if (otherFailure) showSnackbar({ tone: 'error', message: otherFailure.error })
  })

  useChatPageRegistration(chatCanReadFiles ? {
    kind: 'files',
    title: t({ ko: '파일함 휴지통', en: 'File store trash' }),
    resourceId: 'trash:files',
    localRevision: JSON.stringify([offset, selected]),
    reviewRevision: JSON.stringify([selected]),
    fields: [],
    data: {
      items: entries.slice(0, 200).map((entry) => ({ id: entry.id, name: entry.name, kind: entry.kind, itemCount: entry.itemCount, originalPath: entry.originalPath, deletedAt: entry.deletedAt })),
      selected: selection.map((entry) => ({ id: entry.id, name: entry.name })),
      total: query.data?.total ?? 0,
      offset,
    },
    apply: () => {},
    actions: [
      ...(entries.length ? [pageAction('files.select', t({ ko: '항목 선택', en: 'Select items' }), t({ ko: '빈 배열은 선택 해제', en: 'empty clears' }), { type: 'object', properties: { ids: pageArray(pageText(32), 200) }, required: ['ids'] })] : []),
      ...(selection.length ? [pageAction('files.restore', t({ ko: '선택 항목 복원', en: 'Restore selection' }), '', undefined, 'save')] : []),
    ],
    applyAction: async (id, args, assertCurrent) => {
      assertCurrent()
      if (id === 'files.select') {
        const ids = Array.isArray(args.ids) ? args.ids.map(String) : []
        setSelected(ids.filter((value) => entries.some((entry) => entry.id === value)))
        return
      }
      if (id === 'files.restore' && selection.length) {
        await restore(selection, 'fail')
        return
      }
      throw new Error('휴지통에서 사용할 수 없는 작업이야.')
    },
  } : null)

  const toggle = (id: string, checked: boolean) => setSelected((current) => (checked ? [...current, id] : current.filter((entry) => entry !== id)))
  const open = (entry: StoredFileTrashEntry) => {
    if (selected.length > 0) toggle(entry.id, !selected.includes(entry.id))
    else if (entry.kind === 'file') setPreview(entry)
    else toggle(entry.id, !selected.includes(entry.id))
  }

  const removeForever = async (targets: StoredFileTrashEntry[]) => {
    const confirmed = await confirm({
      title: t({ ko: '{count}개를 영구 삭제할까?', en: 'Delete {count} permanently?' }, { count: targets.length }),
      description: targets.some((entry) => entry.kind === 'folder')
        ? t({ ko: '선택한 폴더와 안의 하위 항목이 영구 삭제돼. 되돌릴 수 없어.', en: 'Selected folders and everything inside them will be deleted permanently. This cannot be undone.' })
        : t({ ko: '되돌릴 수 없어.', en: 'This cannot be undone.' }),
      confirmLabel: t({ ko: '영구 삭제', en: 'Delete permanently' }),
      tone: 'destructive',
    })
    if (!confirmed) return
    void mutation.mutateAsync(async () => {
      const result = await deleteStoredFileTrash(targets.map((entry) => entry.id))
      if (result.failed.length > 0) showSnackbar({ tone: 'error', message: result.failed[0].error })
    }).catch(() => undefined)
  }

  const empty = async () => {
    const confirmed = await confirm({
      title: t({ ko: '파일함 휴지통을 비울까?', en: 'Empty the file store trash?' }),
      description: t({ ko: '파일함 휴지통의 모든 항목을 영구 삭제해. 되돌릴 수 없어.', en: 'Permanently delete every item in the file store trash. This cannot be undone.' }),
      confirmLabel: t({ ko: '비우기', en: 'Empty' }),
      tone: 'destructive',
    })
    if (!confirmed) return
    void mutation.mutateAsync(async () => {
      await emptyStoredFileTrash()
    }).catch(() => undefined)
  }

  const actions = (
    <>
      {tabControl}
      <IconButton variant="ghost" label={t({ ko: '새로고침', en: 'Refresh' })} onClick={() => void refresh()} disabled={busy}>
        <RefreshCw />
      </IconButton>
      <IconButton variant="destructive-ghost" label={t({ ko: '휴지통 비우기', en: 'Empty recycle bin' })} onClick={() => void empty()} disabled={busy || entries.length === 0}>
        <Trash2 />
      </IconButton>
    </>
  )

  const itemMeta = (entry: StoredFileTrashEntry) => (entry.kind === 'folder' && entry.itemCount > 0
    ? t({ ko: '항목 {count}개 · {size}', en: '{count} items · {size}' }, { count: entry.itemCount.toLocaleString(), size: formatFileSize(entry.size) })
    : formatFileSize(entry.size))

  let list
  if (query.isPending) {
    list = <LoadingState />
  } else if (query.isError) {
    list = <ErrorState title={t({ ko: '휴지통을 불러오지 못했어.', en: 'Could not load the recycle bin.' })} error={query.error} onRetry={() => void query.refetch()} />
  } else if (entries.length === 0) {
    list = (
      <EmptyState
        icon={Trash2}
        title={t({ ko: '휴지통이 비어 있어', en: 'The recycle bin is empty' })}
        action={systemBin ? <Button size="sm" onClick={systemBin.onOpen}>{t({ ko: '라이브러리·미디어 {count}개', en: 'Library & media {count}' }, { count: formatNumber(systemBin.count) })}</Button> : undefined}
      />
    )
  } else if (viewMode === 'grid') {
    list = (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-1.5">
        {entries.map((entry) => {
          const isSelected = selected.includes(entry.id)
          return (
            <div key={entry.id} title={entry.name} className="group relative min-w-0">
              <MediaCard
                onClick={() => open(entry)}
                title={<span className="line-clamp-2 whitespace-normal wrap-anywhere">{entry.name}</span>}
                selected={isSelected}
                className="w-full"
                mediaClassName="aspect-square w-full"
                media={<TrashEntryThumb src={entry.kind === 'file' ? storedFileTrashThumbnailUrl(entry.id) : null} entry={entry} className="size-full" iconClassName="size-9" />}
                meta={itemMeta(entry)}
              />
              <span className={cn('absolute left-2.5 top-2.5 rounded-sm bg-background/80 p-0.5 transition-opacity', isSelected || selected.length > 0 ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100')}>
                <Checkbox aria-label={t({ ko: '{name} 선택', en: 'Select {name}' }, { name: entry.name })} checked={isSelected} onCheckedChange={(checked) => toggle(entry.id, checked === true)} />
              </span>
            </div>
          )
        })}
      </div>
    )
  } else {
    const allSelected = entries.length > 0 && entries.every((entry) => selected.includes(entry.id))
    list = (
      <DataTable
        head={(
          <>
            <DataCheckTh>
              <Checkbox aria-label={t({ ko: '전체 선택', en: 'Select all' })} checked={allSelected} onCheckedChange={(checked) => setSelected(checked ? entries.map((entry) => entry.id) : [])} />
            </DataCheckTh>
            <DataTh>{t({ ko: '이름', en: 'Name' })}</DataTh>
            <DataTh className="hidden whitespace-nowrap md:table-cell">{t({ ko: '원래 위치', en: 'Original location' })}</DataTh>
            <DataTh className="hidden whitespace-nowrap sm:table-cell">{t({ ko: '삭제일', en: 'Deleted' })}</DataTh>
            <DataTh className="hidden whitespace-nowrap text-right sm:table-cell">{t({ ko: '크기', en: 'Size' })}</DataTh>
            <DataTh className="w-20"><span className="sr-only">{t({ ko: '작업', en: 'Actions' })}</span></DataTh>
          </>
        )}
      >
        {entries.map((entry) => {
          const isSelected = selected.includes(entry.id)
          return (
            <DataTr interactive key={entry.id} selected={isSelected}>
              <DataCheckTd>
                <Checkbox aria-label={t({ ko: '{name} 선택', en: 'Select {name}' }, { name: entry.name })} checked={isSelected} onCheckedChange={(checked) => toggle(entry.id, checked === true)} />
              </DataCheckTd>
              <DataTd flush className="w-full max-w-0">
                <Button variant="ghost" className="max-w-full justify-start" title={entry.name} onClick={() => open(entry)}>
                  <TrashEntryThumb src={entry.kind === 'file' ? storedFileTrashThumbnailUrl(entry.id) : null} entry={entry} className="size-7" />
                  <span className="truncate">{entry.name}</span>
                  {entry.kind === 'folder' && entry.itemCount > 0 ? (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{t({ ko: '({count}개)', en: '({count})' }, { count: entry.itemCount.toLocaleString() })}</span>
                  ) : null}
                </Button>
              </DataTd>
              <DataTd meta flush className="hidden max-w-56 md:table-cell" title={entry.originalPath}>
                <span className="block truncate">{entry.originalPath}</span>
              </DataTd>
              <DataTd meta flush className="hidden whitespace-nowrap sm:table-cell">{formatDateTime(entry.deletedAt)}</DataTd>
              <DataTd meta flush className="hidden whitespace-nowrap text-right sm:table-cell">{formatFileSize(entry.size)}</DataTd>
              <DataTd flush className="whitespace-nowrap text-right">
                <IconButton variant="ghost" size="icon-sm" label={t({ ko: '복원', en: 'Restore' })} disabled={busy} onClick={() => void restore([entry], 'fail').catch(() => undefined)}>
                  <RotateCcw />
                </IconButton>
                <IconButton variant="destructive-ghost" size="icon-sm" label={t({ ko: '영구 삭제', en: 'Delete permanently' })} disabled={busy} onClick={() => void removeForever([entry])}>
                  <Trash2 />
                </IconButton>
              </DataTd>
            </DataTr>
          )
        })}
      </DataTable>
    )
  }

  const pager = query.data ? (
    <ListPager
      hasPrevious={offset > 0}
      hasNext={offset + query.data.limit < query.data.total}
      rangeLabel={`${formatNumber(offset + 1)}–${formatNumber(offset + entries.length)} / ${formatNumber(query.data.total)}`}
      onPrevious={() => { setOffset((value) => Math.max(0, value - FILE_TRASH_PAGE_SIZE)); setSelected([]) }}
      onNext={() => { setOffset((value) => value + FILE_TRASH_PAGE_SIZE); setSelected([]) }}
    />
  ) : null

  return (
    <>
      <PageWithSidebar
        storageKey="files"
        sidebarLabel={t({ ko: '파일 보관함', en: 'Files' })}
        sidebar={sidebar}
        toolbar={<PageToolbar sticky start={<>{breadcrumbs}{query.data ? <Text variant="caption" className="tabular-nums">{t({ ko: '{count}개', en: '{count}' }, { count: formatNumber(query.data.total) })}</Text> : null}</>} actions={actions} pageTitle={t('pageAccessCatalog.files')} />}
      >
        <div className="min-h-72 space-y-3">
          <TreeUploadStatus />
          {list}
          {pager}
        </div>
      </PageWithSidebar>

      <SelectionActionBar
        selectedCount={selected.length}
        onClear={() => setSelected([])}
        responsiveActions
        actions={(
          <>
            <SelectionBarAction icon={RotateCcw} label={t({ ko: '복원', en: 'Restore' })} disabled={busy} onClick={() => void restore(selection, 'fail').catch(() => undefined)} />
            <SelectionBarAction icon={Trash2} label={t({ ko: '영구 삭제', en: 'Delete permanently' })} variant="destructive" disabled={busy} onClick={() => void removeForever(selection)} />
          </>
        )}
      />

      <Modal open={conflicts.length > 0} title={t({ ko: '원래 자리에 같은 이름 항목이 있어', en: 'An item with the same name is already there' })} onClose={() => { if (!busy) setConflicts([]) }} size="sm">
        <ModalBody>
          <ul className="max-h-72 overflow-y-auto">
            {conflicts.map((entry) => (
              <li key={entry.id} className="flex items-center gap-2.5 border-b border-line py-3 last:border-0">
                <TrashEntryThumb src={entry.kind === 'file' ? storedFileTrashThumbnailUrl(entry.id) : null} entry={entry} className="size-9" />
                <span className="min-w-0">
                  <span className="block truncate text-sm">{entry.name}</span>
                  <span className="block truncate text-xs text-muted-foreground" title={entry.originalPath}>{entry.originalPath}</span>
                </span>
              </li>
            ))}
          </ul>
        </ModalBody>
        <ModalFooter>
          <span className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={() => setConflicts([])}>{t({ ko: '건너뛰기', en: 'Skip' })}</Button>
          <Button disabled={busy} onClick={() => { const targets = conflicts; setConflicts([]); void restore(targets, 'rename').catch(() => undefined) }}>{t({ ko: '이름 바꿔서 복원', en: 'Restore with a new name' })}</Button>
        </ModalFooter>
      </Modal>

      {preview ? (
        <TrashFilePreviewModal
          entry={preview}
          files={files}
          getKey={(item) => item.id}
          title={preview.name}
          viewUrl={storedFileTrashViewUrl(preview.id)}
          downloadUrl={storedFileTrashDownloadUrl(preview.id)}
          queryKey={[...FILES_QUERY_KEY, 'trash', 'preview', preview.id, preview.deletedAt]}
          onClose={() => setPreview(null)}
          onNavigate={setPreview}
        />
      ) : null}
    </>
  )
}

function SystemRecycleBinView({
  viewMode,
  sidebar,
  breadcrumbs,
  tabControl,
}: {
  viewMode: 'grid' | 'list'
  sidebar: ReactNode
  breadcrumbs: ReactNode
  tabControl: ReactNode
}) {
  const { t, formatDateTime, formatNumber } = useI18n()
  const { showSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const [offset, setOffset] = useState(0)
  const [selected, setSelected] = useState<string[]>([])
  const [preview, setPreview] = useState<SystemFolderEntry | null>(null)
  const [conflicts, setConflicts] = useState<SystemFolderEntry[]>([])
  const query = useQuery({
    queryKey: [...SYSTEM_FOLDERS_QUERY_KEY, 'list', 'recycle-bin', '', offset],
    queryFn: () => listSystemFolder('recycle-bin', '', offset),
  })
  // A later page emptied by deletes or restores steps back to the last page that still has items.
  const listTotal = query.data?.total ?? 0
  const emptyPage = offset > 0 && query.data !== undefined && query.data.entries.length === 0
  useEffect(() => {
    if (emptyPage) setOffset(listTotal > 0 ? Math.floor((listTotal - 1) / SYSTEM_FOLDER_PAGE_SIZE) * SYSTEM_FOLDER_PAGE_SIZE : 0)
  }, [emptyPage, listTotal])
  const entries = query.data?.entries ?? []
  const files = entries.filter((entry) => entry.kind === 'file')
  const selection = entries.filter((entry) => selected.includes(entry.name))
  const refresh = () => queryClient.invalidateQueries({ queryKey: SYSTEM_FOLDERS_QUERY_KEY })

  const mutation = useMutation({
    mutationFn: (action: () => Promise<void>) => action(),
    onSuccess: async () => {
      setSelected([])
      await refresh()
    },
    onError: (error) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '휴지통 작업에 실패했어.', en: 'Recycle bin action failed.' })) }),
  })
  const busy = mutation.isPending

  const toggle = (name: string, checked: boolean) => setSelected((current) => (checked ? [...current, name] : current.filter((entry) => entry !== name)))
  const open = (entry: SystemFolderEntry) => {
    if (entry.kind !== 'file') return
    if (selected.length > 0) toggle(entry.name, !selected.includes(entry.name))
    else setPreview(entry)
  }

  const restore = (targets: SystemFolderEntry[], conflict: 'fail' | 'rename') => mutation.mutate(async () => {
    const result = await restoreRecycleBinFiles(targets.map((entry) => entry.name), conflict)
    const conflicting = result.failed.filter((item) => item.code === 'conflict').map((item) => item.name)
    const otherFailure = result.failed.find((item) => item.code !== 'conflict')
    setConflicts(targets.filter((entry) => conflicting.includes(entry.name)))
    if (result.done.length > 0) showSnackbar({ tone: 'info', message: t({ ko: '{count}개 복원했어.', en: 'Restored {count}.' }, { count: result.done.length }) })
    const warning = result.done.find((item) => item.warning)?.warning
    if (warning) showSnackbar({ tone: 'error', message: warning })
    if (otherFailure) showSnackbar({ tone: 'error', message: otherFailure.error })
    const reattached = new Set(result.done.filter((item) => !item.warning).map((item) => item.name))
    const sources = new Set(targets.filter((entry) => reattached.has(entry.name)).map((entry) => entry.recycle?.source))
    await Promise.all([
      ...(sources.has('library') ? [refreshRestoredImageListCaches(queryClient)] : []),
      ...(sources.has('audio') ? [queryClient.invalidateQueries({ queryKey: [AUDIO_QUERY_KEY] })] : []),
      // prefix of naiVibeAssetsQueryKey(model): covers every model's list
      ...(sources.has('nai-asset') ? [queryClient.invalidateQueries({ queryKey: ['nai-vibe-assets'] }), queryClient.invalidateQueries({ queryKey: NAI_CHARACTER_REFERENCE_ASSETS_QUERY_KEY })] : []),
    ])
  })

  const removeForever = async (targets: SystemFolderEntry[]) => {
    const confirmed = await confirm({
      title: t({ ko: '{count}개를 영구 삭제할까?', en: 'Delete {count} permanently?' }, { count: targets.length }),
      description: t({ ko: '되돌릴 수 없어.', en: 'This cannot be undone.' }),
      confirmLabel: t({ ko: '영구 삭제', en: 'Delete permanently' }),
      tone: 'destructive',
    })
    if (!confirmed) return
    mutation.mutate(async () => {
      const result = await deleteRecycleBinFiles(targets.map((entry) => entry.name))
      if (result.failed.length > 0) showSnackbar({ tone: 'error', message: result.failed[0].error })
    })
  }

  const empty = async () => {
    const confirmed = await confirm({
      title: t({ ko: '라이브러리·미디어 휴지통을 비울까?', en: 'Empty the library & media recycle bin?' }),
      description: t({ ko: '라이브러리·미디어 휴지통의 항목 {count}개를 영구 삭제해. 되돌릴 수 없어.', en: 'Permanently delete {count} items in the library & media recycle bin. This cannot be undone.' }, { count: formatNumber(query.data?.total ?? entries.length) }),
      confirmLabel: t({ ko: '비우기', en: 'Empty' }),
      tone: 'destructive',
    })
    if (!confirmed) return
    mutation.mutate(async () => {
      const result = await emptyRecycleBin()
      if (result.failed > 0) showSnackbar({ tone: 'error', message: t({ ko: '{count}개는 지우지 못했어.', en: 'Could not delete {count}.' }, { count: result.failed }) })
    })
  }

  const actions = (
    <>
      {tabControl}
      <IconButton variant="ghost" label={t({ ko: '새로고침', en: 'Refresh' })} onClick={() => void refresh()} disabled={busy}>
        <RefreshCw />
      </IconButton>
      <IconButton variant="destructive-ghost" label={t({ ko: '휴지통 비우기', en: 'Empty recycle bin' })} onClick={() => void empty()} disabled={busy || entries.length === 0}>
        <Trash2 />
      </IconButton>
    </>
  )

  let list
  if (query.isPending) {
    list = <LoadingState />
  } else if (query.isError) {
    list = /아직 없어|not exist/i.test(getErrorMessage(query.error, ''))
      ? <EmptyState icon={Trash2} title={t({ ko: '휴지통이 비어 있어', en: 'The recycle bin is empty' })} />
      : <ErrorState title={t({ ko: '휴지통을 불러오지 못했어.', en: 'Could not load the recycle bin.' })} error={query.error} onRetry={() => void query.refetch()} />
  } else if (entries.length === 0) {
    list = <EmptyState icon={Trash2} title={t({ ko: '휴지통이 비어 있어', en: 'The recycle bin is empty' })} />
  } else if (viewMode === 'grid') {
    list = (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(8.5rem,1fr))] gap-1.5">
        {entries.map((entry) => {
          const isSelected = selected.includes(entry.name)
          return (
            <div key={entry.path} title={systemDisplayName(entry)} className="group relative min-w-0">
              <MediaCard
                onClick={() => open(entry)}
                title={<span className="line-clamp-2 whitespace-normal wrap-anywhere">{systemDisplayName(entry)}</span>}
                selected={isSelected}
                className="w-full"
                mediaClassName="aspect-square w-full"
                media={<TrashEntryThumb src={entry.kind === 'file' ? systemFolderThumbnailUrl('recycle-bin', entry.path) : null} entry={entry} className="size-full" iconClassName="size-9" />}
                meta={entry.kind === 'file' ? formatFileSize(entry.size) : undefined}
              />
              {entry.kind === 'file' ? (
                <span className={cn('absolute left-2.5 top-2.5 rounded-sm bg-background/80 p-0.5 transition-opacity', isSelected || selected.length > 0 ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100')}>
                  <Checkbox aria-label={t({ ko: '{name} 선택', en: 'Select {name}' }, { name: systemDisplayName(entry) })} checked={isSelected} onCheckedChange={(checked) => toggle(entry.name, checked === true)} />
                </span>
              ) : null}
            </div>
          )
        })}
      </div>
    )
  } else {
    const allSelected = files.length > 0 && files.every((entry) => selected.includes(entry.name))
    list = (
      <DataTable
        head={(
          <>
            <DataCheckTh>
              <Checkbox aria-label={t({ ko: '전체 선택', en: 'Select all' })} disabled={files.length === 0} checked={allSelected} onCheckedChange={(checked) => setSelected(checked ? files.map((entry) => entry.name) : [])} />
            </DataCheckTh>
            <DataTh>{t({ ko: '이름', en: 'Name' })}</DataTh>
            <DataTh className="hidden whitespace-nowrap md:table-cell">{t({ ko: '원래 위치', en: 'Original location' })}</DataTh>
            <DataTh className="hidden whitespace-nowrap lg:table-cell">{t({ ko: '삭제한 곳', en: 'Deleted by' })}</DataTh>
            <DataTh className="hidden whitespace-nowrap sm:table-cell">{t({ ko: '삭제일', en: 'Deleted' })}</DataTh>
            <DataTh className="hidden whitespace-nowrap text-right sm:table-cell">{t({ ko: '크기', en: 'Size' })}</DataTh>
            <DataTh className="w-20"><span className="sr-only">{t({ ko: '작업', en: 'Actions' })}</span></DataTh>
          </>
        )}
      >
        {entries.map((entry) => {
          const isSelected = selected.includes(entry.name)
          const recycle = entry.recycle
          return (
            <DataTr interactive key={entry.path} selected={isSelected}>
              <DataCheckTd>
                {entry.kind === 'file' ? <Checkbox aria-label={t({ ko: '{name} 선택', en: 'Select {name}' }, { name: systemDisplayName(entry) })} checked={isSelected} onCheckedChange={(checked) => toggle(entry.name, checked === true)} /> : null}
              </DataCheckTd>
              <DataTd flush className="w-full max-w-0">
                <Button variant="ghost" className="max-w-full justify-start" title={entry.name} onClick={() => open(entry)}>
                  <TrashEntryThumb src={entry.kind === 'file' ? systemFolderThumbnailUrl('recycle-bin', entry.path) : null} entry={entry} className="size-7" />
                  <span className="truncate">{systemDisplayName(entry)}</span>
                </Button>
              </DataTd>
              <DataTd meta flush className="hidden max-w-56 md:table-cell" title={recycle?.originalPath ?? undefined}>
                <span className="block truncate">{recycle?.originalPath ?? '—'}</span>
              </DataTd>
              <DataTd meta flush className="hidden whitespace-nowrap lg:table-cell">{sourceLabel(recycle?.source ?? null, t) ?? '—'}</DataTd>
              <DataTd meta flush className="hidden whitespace-nowrap sm:table-cell">{formatDateTime(recycle?.deletedAt ?? entry.modifiedAt)}</DataTd>
              <DataTd meta flush className="hidden whitespace-nowrap text-right sm:table-cell">{entry.kind === 'folder' ? '' : formatFileSize(entry.size)}</DataTd>
              <DataTd flush className="whitespace-nowrap text-right">
                {entry.kind === 'file' ? (
                  <>
                    <IconButton
                      variant="ghost"
                      size="icon-sm"
                      label={recycle?.restorable ? t({ ko: '복원', en: 'Restore' }) : t({ ko: '원래 위치 기록이 없어', en: 'No recorded location' })}
                      disabled={busy || !recycle?.restorable}
                      onClick={() => restore([entry], 'fail')}
                    >
                      <RotateCcw />
                    </IconButton>
                    <IconButton variant="destructive-ghost" size="icon-sm" label={t({ ko: '영구 삭제', en: 'Delete permanently' })} disabled={busy} onClick={() => void removeForever([entry])}>
                      <Trash2 />
                    </IconButton>
                  </>
                ) : null}
              </DataTd>
            </DataTr>
          )
        })}
      </DataTable>
    )
  }

  const pager = query.data ? (
    <ListPager
      hasPrevious={offset > 0}
      hasNext={offset + query.data.limit < query.data.total}
      rangeLabel={`${formatNumber(offset + 1)}–${formatNumber(offset + entries.length)} / ${formatNumber(query.data.total)}`}
      onPrevious={() => { setOffset((value) => Math.max(0, value - SYSTEM_FOLDER_PAGE_SIZE)); setSelected([]) }}
      onNext={() => { setOffset((value) => value + SYSTEM_FOLDER_PAGE_SIZE); setSelected([]) }}
    />
  ) : null

  const restorable = selection.filter((entry) => entry.recycle?.restorable)

  return (
    <>
      <PageWithSidebar
        storageKey="files"
        sidebarLabel={t({ ko: '파일 보관함', en: 'Files' })}
        sidebar={sidebar}
        toolbar={<PageToolbar sticky start={<>{breadcrumbs}{query.data ? <Text variant="caption" className="tabular-nums">{t({ ko: '{count}개', en: '{count}' }, { count: formatNumber(query.data.total) })}</Text> : null}</>} actions={actions} pageTitle={t('pageAccessCatalog.files')} />}
      >
        <div className="min-h-72 space-y-3">
          <TreeUploadStatus />
          {list}
          {pager}
        </div>
      </PageWithSidebar>

      <SelectionActionBar
        selectedCount={selected.length}
        onClear={() => setSelected([])}
        responsiveActions
        actions={(
          <>
            <SelectionBarAction icon={RotateCcw} label={t({ ko: '복원', en: 'Restore' })} disabled={busy || restorable.length === 0} onClick={() => restore(restorable, 'fail')} />
            <SelectionBarAction icon={Trash2} label={t({ ko: '영구 삭제', en: 'Delete permanently' })} variant="destructive" disabled={busy} onClick={() => void removeForever(selection)} />
          </>
        )}
      />

      <Modal open={conflicts.length > 0} title={t({ ko: '원래 자리에 같은 이름 파일이 있어', en: 'A file with the same name is already there' })} onClose={() => { if (!busy) setConflicts([]) }} size="sm">
        <ModalBody>
          <ul className="max-h-72 overflow-y-auto">
            {conflicts.map((entry) => (
              <li key={entry.name} className="flex items-center gap-2.5 border-b border-line py-3 last:border-0">
                <TrashEntryThumb src={entry.kind === 'file' ? systemFolderThumbnailUrl('recycle-bin', entry.path) : null} entry={entry} className="size-9" />
                <span className="min-w-0">
                  <span className="block truncate text-sm">{systemDisplayName(entry)}</span>
                  <span className="block truncate text-xs text-muted-foreground" title={entry.recycle?.originalPath ?? undefined}>{entry.recycle?.originalPath}</span>
                </span>
              </li>
            ))}
          </ul>
        </ModalBody>
        <ModalFooter>
          <span className="flex-1" />
          <Button variant="ghost" disabled={busy} onClick={() => setConflicts([])}>{t({ ko: '건너뛰기', en: 'Skip' })}</Button>
          <Button disabled={busy} onClick={() => { const targets = conflicts; setConflicts([]); restore(targets, 'rename') }}>{t({ ko: '이름 바꿔서 복원', en: 'Restore with a new name' })}</Button>
        </ModalFooter>
      </Modal>

      {preview ? (
        <TrashFilePreviewModal
          entry={preview}
          files={files}
          getKey={(item) => item.path}
          title={systemDisplayName(preview)}
          viewUrl={systemFolderViewUrl('recycle-bin', preview.path)}
          downloadUrl={systemFolderDownloadUrl('recycle-bin', preview.path)}
          queryKey={[...SYSTEM_FOLDERS_QUERY_KEY, 'preview', 'recycle-bin', preview.path, preview.modifiedAt]}
          onClose={() => setPreview(null)}
          onNavigate={setPreview}
        />
      ) : null}
    </>
  )
}

/** Unified Recycle Bin view: file-store trash (content.delete) and server library/media RecycleBin (administrators). */
export function TrashBrowser({ tab, onTabChange, sidebar }: {
  tab: TrashTab
  onTabChange: (tab: TrashTab) => void
  sidebar: ReactNode
}) {
  const { t } = useI18n()
  const navigateTo = useNavigate()
  const [viewMode, changeViewMode] = useFileViewMode('recycle-bin')
  const { canFileTrash, canSystemBin, fileCount, systemCount, accountKey } = useTrashCounts()
  const activeTab: TrashTab | null = tab === 'system'
    ? (canSystemBin ? 'system' : canFileTrash ? 'files' : null)
    : (canFileTrash ? 'files' : canSystemBin ? 'system' : null)

  const breadcrumbs = (
    <PathBreadcrumbs
      ariaLabel={t({ ko: '현재 경로', en: 'Current path' })}
      items={[
        { key: 'files', label: t('pageAccessCatalog.files'), onClick: () => navigateTo('/files') },
        { key: 'trash', label: t({ ko: '휴지통', en: 'Recycle bin' }), onClick: () => {} },
      ]}
    />
  )

  const viewControls = (
    <>
      {canFileTrash && canSystemBin && activeTab ? (
        <SegmentedControl
          size="xs"
          value={activeTab}
          onChange={(value) => onTabChange(value === 'system' ? 'system' : 'files')}
          ariaLabel={t({ ko: '휴지통 종류', en: 'Recycle bin source' })}
          items={[
            { value: 'files', label: fileCount !== undefined ? `${t({ ko: '파일함', en: 'Files' })} ${fileCount.toLocaleString()}` : t({ ko: '파일함', en: 'Files' }) },
            { value: 'system', label: systemCount !== undefined ? `${t({ ko: '라이브러리·미디어', en: 'Library & media' })} ${systemCount.toLocaleString()}` : t({ ko: '라이브러리·미디어', en: 'Library & media' }) },
          ]}
        />
      ) : null}
      <SegmentedControl
        size="xs"
        value={viewMode}
        onChange={(value) => changeViewMode(value === 'list' ? 'list' : 'grid')}
        ariaLabel={t({ ko: '보기', en: 'View' })}
        items={[
          { value: 'list', label: <List className="size-3.5" />, ariaLabel: t({ ko: '자세히 보기', en: 'Details' }) },
          { value: 'grid', label: <LayoutGrid className="size-3.5" />, ariaLabel: t({ ko: '아이콘 보기', en: 'Icons' }) },
        ]}
      />
    </>
  )

  if (activeTab === null) {
    return (
      <PageWithSidebar
        storageKey="files"
        sidebarLabel={t({ ko: '파일 보관함', en: 'Files' })}
        sidebar={sidebar}
        toolbar={<PageToolbar sticky start={breadcrumbs} pageTitle={t('pageAccessCatalog.files')} />}
      >
        <EmptyState icon={Folder} title={t({ ko: '휴지통을 볼 권한이 없어', en: 'No permission to view the recycle bin' })} />
      </PageWithSidebar>
    )
  }

  if (activeTab === 'system') {
    return <SystemRecycleBinView viewMode={viewMode} sidebar={sidebar} breadcrumbs={breadcrumbs} tabControl={viewControls} />
  }
  return (
    <FileStoreTrashView
      accountKey={accountKey}
      viewMode={viewMode}
      sidebar={sidebar}
      breadcrumbs={breadcrumbs}
      tabControl={viewControls}
      systemBin={systemCount ? { count: systemCount, onOpen: () => onTabChange('system') } : null}
    />
  )
}

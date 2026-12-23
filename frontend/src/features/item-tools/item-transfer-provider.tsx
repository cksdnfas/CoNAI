import { Suspense, lazy, useEffect, useRef, useState, type PropsWithChildren } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation } from 'react-router-dom'
import type { FileToLibraryResult, StoredFileEntry } from '@conai/shared'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { prepareImageSourceState } from '@/features/images/image-source-navigation'
import { refreshLibraryLists } from '@/features/images/library-list-refresh'
import { registerTranslationCatalog, useI18n } from '@/i18n'
import { FILES_QUERY_KEY, saveLibraryImageToFiles, saveStoredFileToLibrary } from '@/lib/api-files'
import { getGroupsHierarchyAll, GROUPS_HIERARCHY_ALL_QUERY_KEY } from '@/lib/api-groups'
import { getImage, getImageDetailQueryKey } from '@/lib/api-images'
import { ApiRequestError } from '@/lib/api-request'
import { getErrorMessage } from '@/lib/error-message'
import { ItemTransferContext, type ItemTransferApi } from './item-transfer-context'
import type { ItemTransferDialog } from './item-transfer-dialogs'
import { useBulkSave } from './use-bulk-save'
import { useOpenPage } from './use-open-page'

// Open from any page, so they bring the catalogs of the group picker and the image editor.
const ItemTransferDialogs = lazy(async () => {
  const [module, { groupsCatalog }, { imagesCatalog }] = await Promise.all([
    import('./item-transfer-dialogs'),
    import('@/i18n/resources/groups'),
    import('@/i18n/resources/images'),
  ])
  registerTranslationCatalog(groupsCatalog)
  registerTranslationCatalog(imagesCatalog)
  return { default: module.ItemTransferDialogs }
})

/** A message of work under way stays until its result takes its place. */
const WORKING_MESSAGE_MS = 300_000
/** Tries, 3 s apart, until the library shows a new copy (metadata read, auto tags done). */
const READY_RETRIES = 100

const isNotReady = (error: unknown) => error instanceof Error && error.message === 'Metadata not found'
const libraryImagePage = (compositeHash: string) => `/images/${encodeURIComponent(compositeHash)}`

/** A file's library copy with the message card that follows it. */
type LibraryCopy = FileToLibraryResult & { key: string; savedMessage: string }

/**
 * Runs the copies between the file box and the library and their dialogs, for the ⋯ menus of every page. It sits around
 * the image viewer, so the viewer's menu reaches it and the work goes on when the viewer or the page closes.
 */
export function ItemTransferProvider({ children }: PropsWithChildren) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const { canOpenDetailPage } = useImagePermissions()
  const canOpenFiles = hasAuthPermission(useAuthStatusQuery().data?.permissionKeys, 'page.files.view')
  const location = useLocation()
  const leaveRef = useRef<(() => void) | undefined>(undefined)
  const openPage = useOpenPage(() => leaveRef.current?.())
  const bulkSave = useBulkSave()
  // A save ends long after the render that started it: it then needs the page of that moment.
  const pageRef = useRef({ location, openPage, bulkSave })
  useEffect(() => { pageRef.current = { location, openPage, bulkSave } })
  const runningRef = useRef(new Set<string>())
  const [dialog, setDialog] = useState<ItemTransferDialog | null>(null)

  const openLabel = t({ ko: '열기', en: 'Open' })
  const goTo = (to: string, onLeave?: () => void) => {
    const page = pageRef.current
    leaveRef.current = onLeave
    page.openPage(to, { state: prepareImageSourceState(page.location) })
  }

  /** One run per key: a second press while it goes on does nothing. A failure takes the place of its message. */
  const run = (key: string, task: () => Promise<void>) => {
    if (runningRef.current.has(key)) return
    runningRef.current.add(key)
    void task()
      .catch((error: unknown) => showSnackbar({ key, message: getErrorMessage(error, t({ ko: '저장하지 못했어.', en: 'Could not save.' })), tone: 'error' }))
      .finally(() => runningRef.current.delete(key))
  }

  const changeGroup = (compositeHash: string, groupId: number) => run(`group:${compositeHash}`, async () => {
    const groups = await queryClient.fetchQuery({ queryKey: GROUPS_HIERARCHY_ALL_QUERY_KEY, queryFn: getGroupsHierarchyAll, staleTime: 60_000 })
    setDialog({ kind: 'group', compositeHash, groupId, groups })
  })

  const showCopy = ({ key, savedMessage, status, compositeHash, groupId, hidden }: LibraryCopy, open?: () => void) => showSnackbar({
    key,
    message: hidden
      ? t({ ko: '라이브러리에 있지만 등급 때문에 숨겨져 있어.', en: 'In the library, but hidden by its rating.' })
      : status === 'exists' ? t({ ko: '이미 라이브러리에 있어.', en: 'Already in the library.' }) : savedMessage,
    action: open && !hidden ? { label: openLabel, onClick: open } : undefined,
    secondaryAction: groupId === null ? undefined : { label: t({ ko: '그룹 바꾸기', en: 'Change group' }), onClick: () => changeGroup(compositeHash, groupId) },
  })

  const copyToLibrary = async (file: StoredFileEntry, key: string, savedMessage: string): Promise<LibraryCopy> => {
    const copy = { ...await saveStoredFileToLibrary(file.id), key, savedMessage }
    if (copy.groupId !== null) void refreshLibraryLists(queryClient, [copy.groupId], { keepOpen: true })
    // The file's own record names its library copy.
    void queryClient.invalidateQueries({ queryKey: ['image-detail', file.id] })
    return copy
  }

  /**
   * Open a page on a copy once the library shows it. Whoever went to another page since the press (`pressedAt`, its
   * location key) gets the link instead.
   */
  const openCopy = async (copy: LibraryCopy, to: string, onLeave?: () => void, pressedAt?: string) => {
    const startedAt = pressedAt ?? pageRef.current.location.key
    showSnackbar({ key: copy.key, message: t({ ko: '라이브러리 사본을 준비하는 중', en: 'Preparing the library copy' }), durationMs: WORKING_MESSAGE_MS })
    try {
      await queryClient.fetchQuery({
        queryKey: getImageDetailQueryKey(copy.compositeHash),
        queryFn: () => getImage(copy.compositeHash),
        staleTime: 0,
        retry: (count, error) => isNotReady(error) && count < READY_RETRIES,
        retryDelay: (count) => count === 0 ? 1000 : 3000,
      })
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 403) showCopy({ ...copy, hidden: true })
      else if (isNotReady(error)) showSnackbar({ key: copy.key, message: t({ ko: '저장은 됐는데 아직 준비되지 않았어.', en: 'Saved, but not ready yet.' }) })
      else throw error
      return
    }
    if (pageRef.current.location.key !== startedAt) {
      showCopy(copy, () => run(copy.key, () => openCopy(copy, to, onLeave)))
      return
    }
    showCopy(copy)
    goTo(to, onLeave)
  }

  const showSavedFile = (file: StoredFileEntry, message: string, onLeave?: () => void) => showSnackbar({
    message,
    action: canOpenFiles ? { label: openLabel, onClick: () => goTo(`/files?file=${encodeURIComponent(file.id)}`, onLeave) } : undefined,
  })

  const api: ItemTransferApi = {
    saveToLibrary: (file, onLeave) => {
      const key = `library:${file.id}`
      const startedAt = pageRef.current.location.key
      run(key, async () => {
        showSnackbar({ key, message: t({ ko: '라이브러리에 저장하는 중', en: 'Saving to the library' }), durationMs: WORKING_MESSAGE_MS })
        const copy = await copyToLibrary(file, key, t({ ko: '라이브러리에 저장했어.', en: 'Saved to the library.' }))
        const open = canOpenDetailPage ? (pressedAt?: string) => openCopy(copy, libraryImagePage(copy.compositeHash), onLeave, pressedAt) : null
        if (open && copy.status === 'exists' && !copy.hidden) await open(startedAt)
        else showCopy(copy, open ? () => run(key, open) : undefined)
      })
    },
    saveAllToLibrary: async (files) => {
      const groupIds = new Set<number>()
      await pageRef.current.bulkSave(t({ ko: '라이브러리에 저장', en: 'Save to the library' }), files, async (file) => {
        const copy = await saveStoredFileToLibrary(file.id)
        if (copy.groupId !== null) groupIds.add(copy.groupId)
        return copy
      })
      if (groupIds.size) void refreshLibraryLists(queryClient, [...groupIds], { keepOpen: true })
      void queryClient.invalidateQueries({ queryKey: ['image-detail'] })
    },
    openLibraryCopy: (file, to, onLeave) => {
      const key = `library:${file.id}`
      const startedAt = pageRef.current.location.key
      run(key, async () => {
        showSnackbar({ key, message: t({ ko: '라이브러리 사본을 준비하는 중', en: 'Preparing the library copy' }), durationMs: WORKING_MESSAGE_MS })
        const copy = await copyToLibrary(file, key, t({ ko: '라이브러리에 사본을 만들었어.', en: 'Made a copy in the library.' }))
        if (copy.hidden) showCopy(copy)
        else await openCopy(copy, to(copy.compositeHash), onLeave, startedAt)
      })
    },
    saveToFiles: (source, onLeave) => setDialog({ kind: 'files', source, onLeave }),
    saveAllToFiles: (compositeHashes, onStart) => setDialog({
      kind: 'files-bulk',
      save: async (parentId) => {
        onStart()
        await pageRef.current.bulkSave(t({ ko: '파일함에 저장', en: 'Save to files' }), compositeHashes, (compositeHash) => saveLibraryImageToFiles(compositeHash, parentId))
        void queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })
      },
    }),
    editStoredImage: (file, onLeave) => setDialog({ kind: 'edit', file, onLeave }),
  }

  return (
    <ItemTransferContext.Provider value={api}>
      {children}
      {dialog ? (
        <Suspense fallback={null}>
          <ItemTransferDialogs dialog={dialog} onClose={() => setDialog(null)} onSaved={showSavedFile} />
        </Suspense>
      ) : null}
    </ItemTransferContext.Provider>
  )
}

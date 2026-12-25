import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { FolderTree, UserRound } from 'lucide-react'
import { ListPager } from '@/components/common/list-pager'
import { PathBreadcrumbs } from '@/components/common/path-breadcrumbs'
import { SearchField } from '@/components/common/search-field'
import { TwoPane, TwoPaneToolbar } from '@/components/common/sidebar-layout'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EmptyState } from '@/components/ui/empty-state'
import { IconButton } from '@/components/ui/icon-button'
import { Modal } from '@/components/ui/modal'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { useI18n } from '@/i18n'
import { CHARACTER_SETTINGS_PAGE_SIZE, characterSettingQueryKey, getCharacterSetting, type CharacterSetting } from '@/lib/api-character-library'
import { getErrorMessage } from '@/lib/error-message'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { folderPath, useCharacterFolders, useCharacterSettingsPage } from '../character-library-shared'
import { CharacterFolderSidebar } from './character-folder-nav'
import { CharacterSettingCard } from './character-setting-card'
import { CharacterSettingGrid } from './character-setting-grid'

export type CharacterSettingPickerDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The full stored setting (read fresh when the pick is confirmed); the dialog closes after. */
  onPick: (setting: CharacterSetting) => void
  title?: string
  confirmLabel?: string
  /** The folder the browsing starts in; null or left out: the top level. */
  initialFolderId?: number | null
}

/**
 * Pick one appearance setting from the character library: the folder tree, a name search across the library and the
 * open folder's settings a page at a time. Browsing needs only the read right; nothing here changes the library.
 */
export function CharacterSettingPickerDialog({ open, onOpenChange, title, onPick, ...props }: CharacterSettingPickerDialogProps) {
  const { t } = useI18n()
  if (!open) return null
  return (
    <Modal open title={title ?? t({ ko: '외형 설정 고르기', en: 'Choose appearance setting' })} onClose={() => onOpenChange(false)} size="xl" height="tall">
      <CharacterSettingPickerContent {...props} onPick={(setting) => { onPick(setting); onOpenChange(false) }} />
    </Modal>
  )
}

type CharacterSettingPickerContentProps = Pick<CharacterSettingPickerDialogProps, 'onPick' | 'confirmLabel' | 'initialFolderId'> & { busy?: boolean }

export function CharacterSettingPickerContent({ onPick, confirmLabel, initialFolderId = null, busy }: CharacterSettingPickerContentProps) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const canView = useFeaturePermissions().canRead
  const [folderId, setFolderId] = useState(initialFolderId)
  const [searchText, setSearchText] = useState('')
  const query = useDebouncedValue(searchText.trim())
  const [paging, setPaging] = useState({ key: '', page: 0 })
  const [selectedId, setSelectedId] = useState<number | null>(null)

  const foldersQuery = useCharacterFolders(canView)
  const folders = foldersQuery.data ?? []
  const byId = new Map(folders.map((folder) => [folder.id, folder]))
  // A start folder that no longer exists falls back to the top level.
  const openFolderId = folderId !== null && foldersQuery.isSuccess && !byId.has(folderId) ? null : folderId
  const scopeKey = query ? `q:${query}` : `f:${openFolderId ?? 'root'}`
  const page = paging.key === scopeKey ? paging.page : 0
  const scope = { folder: query ? 'all' as const : openFolderId ?? 'root' as const, query, offset: page * CHARACTER_SETTINGS_PAGE_SIZE, limit: CHARACTER_SETTINGS_PAGE_SIZE }
  const settingsQuery = useCharacterSettingsPage(scope, canView)
  const path = folderPath(byId, openFolderId)
  const rootLabel = t({ ko: '캐릭터 라이브러리', en: 'Character library' })

  const [foldersOpen, setFoldersOpen] = useState(false)
  const openFolder = (id: number | null) => { setFolderId(id); setSearchText(''); setFoldersOpen(false) }
  const confirm = useMutation({
    mutationFn: (settingId: number) => queryClient.fetchQuery({ queryKey: characterSettingQueryKey(settingId), queryFn: ({ signal }) => getCharacterSetting(settingId, signal), staleTime: 0 }),
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '외형 설정을 불러오지 못했어.', en: 'Could not load the setting.' })), tone: 'error' }),
  })
  const pick = (settingId: number) => { if (!confirm.isPending && !busy) confirm.mutate(settingId, { onSuccess: onPick }) }

  if (!canView) return (
    <>
      <EmptyState className="flex-1" icon={UserRound} title={t({ ko: '캐릭터 라이브러리를 볼 권한이 없어', en: 'You cannot view the character library' })} />
      <EditorFooter saving={busy} />
    </>
  )

  const sidebarLabel = t({ ko: '캐릭터 폴더', en: 'Character folders' })
  const sidebar = (
    <CharacterFolderSidebar folders={folders} selectedId={query ? null : openFolderId} loading={foldersQuery.isPending} error={foldersQuery.isError ? foldersQuery.error : null} onSelect={openFolder} inDialog />
  )

  return (
    <>
      <TwoPane sidebar={sidebar} sidebarLabel={sidebarLabel}>
        <TwoPaneToolbar>
          <Popover open={foldersOpen} onOpenChange={setFoldersOpen}>
            <PopoverTrigger asChild><IconButton className="sm:hidden" variant="ghost" label={sidebarLabel}><FolderTree /></IconButton></PopoverTrigger>
            <PopoverContent align="start" padding="sm" className="max-h-[60vh] overflow-y-auto">{sidebar}</PopoverContent>
          </Popover>
          {query ? (
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">{t({ ko: '‘{query}’ 검색 결과', en: 'Results for ‘{query}’' }, { query })}</span>
          ) : (
            <PathBreadcrumbs
              className="flex-1"
              ariaLabel={t({ ko: '폴더 경로', en: 'Folder path' })}
              items={[{ key: 'root', label: rootLabel, onClick: () => openFolder(null) }, ...path.map((folder) => ({ key: String(folder.id), label: folder.name, onClick: () => openFolder(folder.id) }))]}
            />
          )}
          <SearchField className="sm:max-w-64" value={searchText} onChange={setSearchText} placeholder={t({ ko: '외형 설정 이름 검색', en: 'Search settings by name' })} />
        </TwoPaneToolbar>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-(--page-gutter) py-3">
          <CharacterSettingGrid
            errorTitle={t({ ko: '외형 설정을 불러오지 못했어', en: 'Could not load settings' })}
            items={settingsQuery.data?.items}
            pending={settingsQuery.isPending}
            error={settingsQuery.isError ? settingsQuery.error : null}
            onRetry={() => void settingsQuery.refetch()}
            retrying={settingsQuery.isFetching}
            footer={<ListPager className="pt-3" hasPrevious={page > 0} hasNext={Boolean(settingsQuery.data?.hasMore)} onPrevious={() => setPaging({ key: scopeKey, page: page - 1 })} onNext={() => setPaging({ key: scopeKey, page: page + 1 })} />}
            renderSetting={(setting) => (
              <CharacterSettingCard key={setting.id} setting={setting} selected={selectedId === setting.id} onOpen={() => setSelectedId(setting.id)} onDoubleClick={() => pick(setting.id)} />
            )}
            empty={<EmptyState size="compact" icon={UserRound} title={query ? t({ ko: '맞는 외형 설정이 없어', en: 'No matching settings' }) : t({ ko: '여기엔 외형 설정이 없어', en: 'No appearance settings here' })} />}
          />
        </div>
      </TwoPane>
      <EditorFooter onSave={() => { if (selectedId !== null) pick(selectedId) }} canSave={selectedId !== null && !busy} saving={confirm.isPending || Boolean(busy)} saveLabel={confirmLabel ?? t({ ko: '선택', en: 'Select' })} />
    </>
  )
}

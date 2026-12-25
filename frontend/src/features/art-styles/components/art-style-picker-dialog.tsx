import { useState } from 'react'
import { keepPreviousData, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ART_STYLE_LIMITS } from '@conai/shared'
import { Palette, Tag } from 'lucide-react'
import { SearchField } from '@/components/common/search-field'
import { TwoPane, TwoPaneToolbar } from '@/components/common/sidebar-layout'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { LoadingState } from '@/components/ui/loading-state'
import { IconButton } from '@/components/ui/icon-button'
import { Modal } from '@/components/ui/modal'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { CharacterSettingGrid } from '@/features/characters/components/character-setting-grid'
import { LoadMoreSentinel } from '@/features/posts/post-attach-shared'
import { useI18n } from '@/i18n'
import { ART_STYLES_PAGE_SIZE, artStyleBadgesQueryKey, artStylePagesQueryKey, artStyleQueryKey, getArtStyle, listArtStyleBadges, listArtStyles, type ArtStyle, type ArtStyleScope } from '@/lib/api-art-styles'
import { getErrorMessage } from '@/lib/error-message'
import { useDebouncedValue } from '@/lib/use-debounced-value'
import { ArtStyleBadgeSidebar } from './art-style-badge-sidebar'
import { ArtStyleCard } from './art-style-card'

export type ArtStylePickerDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The full stored style (read fresh when the pick is confirmed); the dialog closes after. */
  onPick: (style: ArtStyle) => void
  title?: string
  confirmLabel?: string
}

/**
 * Pick one art style: a search across titles, descriptions, badges and keywords, the badge list as a filter, and the
 * style cards loading in batches as the list scrolls. Needs only the read right; nothing here changes a style.
 */
export function ArtStylePickerDialog({ open, onOpenChange, title, onPick, ...props }: ArtStylePickerDialogProps) {
  const { t } = useI18n()
  if (!open) return null
  return (
    <Modal open title={title ?? t({ ko: '그림 스타일 고르기', en: 'Choose art style' })} onClose={() => onOpenChange(false)} size="xl" height="tall">
      <ArtStylePickerContent {...props} onPick={(style) => { onPick(style); onOpenChange(false) }} />
    </Modal>
  )
}

type ArtStylePickerContentProps = Pick<ArtStylePickerDialogProps, 'onPick' | 'confirmLabel'> & { busy?: boolean }

export function ArtStylePickerContent({ onPick, confirmLabel, busy }: ArtStylePickerContentProps) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()
  const canView = useFeaturePermissions().canRead
  const [searchText, setSearchText] = useState('')
  const query = useDebouncedValue(searchText.trim())
  const [badges, setBadges] = useState<string[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const scope: ArtStyleScope = { query, badges, favorite: false, sort: 'name', limit: ART_STYLES_PAGE_SIZE }
  const list = useInfiniteQuery({
    queryKey: artStylePagesQueryKey(scope),
    queryFn: ({ pageParam, signal }) => listArtStyles({ ...scope, offset: pageParam }, signal),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.hasMore ? pages.reduce((sum, page) => sum + page.items.length, 0) : undefined),
    placeholderData: keepPreviousData,
    enabled: canView,
  })
  const badgeCounts = useQuery({ queryKey: artStyleBadgesQueryKey(scope), queryFn: ({ signal }) => listArtStyleBadges(scope, signal), placeholderData: keepPreviousData, enabled: canView })
  const badgeList = [...(badgeCounts.data ?? []), ...badges.filter((badge) => !badgeCounts.data?.some((entry) => entry.badge === badge)).map((badge) => ({ badge, count: 0 }))]
  const toggleBadge = (badge: string) => setBadges((current) => current.includes(badge) ? current.filter((item) => item !== badge) : [...current, badge].slice(0, ART_STYLE_LIMITS.badges))

  const confirm = useMutation({
    mutationFn: (styleId: number) => queryClient.fetchQuery({ queryKey: artStyleQueryKey(styleId), queryFn: ({ signal }) => getArtStyle(styleId, signal), staleTime: 0 }),
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '스타일을 불러오지 못했어.', en: 'Could not load the style.' })), tone: 'error' }),
  })
  const pick = (styleId: number) => { if (!confirm.isPending && !busy) confirm.mutate(styleId, { onSuccess: onPick }) }
  const footer = list.isFetchNextPageError ? (
    <ErrorState size="compact" title={t({ ko: '다음 스타일을 불러오지 못했어', en: 'Could not load more styles' })} error={list.error} onRetry={() => void list.fetchNextPage()} isRetrying={list.isFetchingNextPage} />
  ) : <>
    <LoadMoreSentinel rootMargin="400px" enabled={list.hasNextPage && !list.isFetchingNextPage} onVisible={() => void list.fetchNextPage({ cancelRefetch: false })} />
    {list.isFetchingNextPage ? <LoadingState variant="inline" /> : null}
  </>

  if (!canView) return (
    <>
      <EmptyState className="flex-1" icon={Palette} title={t({ ko: '그림 스타일을 볼 권한이 없어', en: 'You cannot view art styles' })} />
      <EditorFooter saving={busy} />
    </>
  )

  const sidebarLabel = t({ ko: '배지 필터', en: 'Filter by badge' })
  const sidebar = (
    <ArtStyleBadgeSidebar
      badges={badgeList}
      selected={badges}
      loading={badgeCounts.isPending}
      error={badgeCounts.isError ? badgeCounts.error : null}
      onRetry={() => void badgeCounts.refetch()}
      onToggle={toggleBadge}
      onClear={() => setBadges([])}
    />
  )

  return (
    <>
      <TwoPane sidebar={sidebar} sidebarLabel={sidebarLabel}>
        <TwoPaneToolbar>
          <Popover>
            <PopoverTrigger asChild><IconButton className="sm:hidden" variant="ghost" active={badges.length > 0} label={sidebarLabel}><Tag /></IconButton></PopoverTrigger>
            <PopoverContent align="start" padding="sm" className="max-h-[60vh] overflow-y-auto">{sidebar}</PopoverContent>
          </Popover>
          <SearchField className="flex-1" value={searchText} onChange={setSearchText} placeholder={t({ ko: '제목·설명·배지·검색어', en: 'Titles, descriptions, badges, keywords' })} />
        </TwoPaneToolbar>
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-(--page-gutter) py-3">
          <CharacterSettingGrid
            errorTitle={t({ ko: '스타일을 불러오지 못했어', en: 'Could not load styles' })}
            items={list.data?.pages.flatMap((page) => page.items)}
            pending={list.isPending}
            error={list.isError && !list.isFetchNextPageError ? list.error : null}
            onRetry={() => void list.refetch()}
            retrying={list.isFetching}
            footer={footer}
            renderSetting={(style) => (
              <ArtStyleCard key={style.id} style={style} selected={selectedId === style.id} onOpen={() => setSelectedId(style.id)} onDoubleClick={() => pick(style.id)} />
            )}
            empty={<EmptyState size="compact" icon={Palette} title={query || badges.length ? t({ ko: '맞는 스타일이 없어', en: 'No matching styles' }) : t({ ko: '아직 스타일이 없어', en: 'No styles yet' })} />}
          />
        </div>
      </TwoPane>
      <EditorFooter onSave={() => { if (selectedId !== null) pick(selectedId) }} canSave={selectedId !== null && !busy} saving={confirm.isPending || Boolean(busy)} saveLabel={confirmLabel ?? t({ ko: '선택', en: 'Select' })} />
    </>
  )
}

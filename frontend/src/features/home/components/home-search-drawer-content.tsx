import { useConfirm } from '@/components/ui/confirm-dialog'
import { useOverlayBackClose } from '@/components/ui/use-overlay-back-close'
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RotateCcw, Trash2, X } from 'lucide-react'
import { SearchField } from '@/components/common/search-field'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { Heading } from '@/components/ui/heading'
import { IconButton } from '@/components/ui/icon-button'
import { Spinner } from '@/components/ui/loading-state'
import { ListRow } from '@/components/ui/list-row'
import { Text } from '@/components/ui/text'
import { Tip } from '@/components/ui/tooltip'
import { SearchChipList } from '@/features/search/components/search-chip-list'
import { SearchScopeTabs } from '@/features/search/components/search-scope-tabs'
import { SearchSuggestionList, SearchSuggestionTabs } from '@/features/search/components/search-suggestion-list'
import { SEARCH_OPERATOR_DESCRIPTIONS, SEARCH_OPERATOR_LABELS, SEARCH_SCOPE_LABEL_KEYS } from '@/features/search/search-constants'
import { createRatingSearchChip, getSearchScopeStyle } from '@/features/search/search-utils'
import type { RatingTierRecord, SearchModelTool } from '@/features/search/search-types'
import { useLastPromptScope, useSearchSuggestionData } from '@/features/search/use-search-suggestion-data'
import { useHomeSearch } from '@/features/home/home-search-context'
import { useI18n } from '@/i18n'
import { getImageViewerSettings } from '@/lib/api-settings'
import type { PromptCollectionItem } from '@/types/prompt'
import { cn } from '@/lib/utils'

interface HomeSearchSuggestionPanelProps {
  searchScope: ReturnType<typeof useHomeSearch>['searchScope']
  setSearchScope: ReturnType<typeof useHomeSearch>['setSearchScope']
  searchInput: string
  submitSearchFromInput: () => void
  addSuggestionChip: (value: string) => void
  addAIToolChip: ReturnType<typeof useHomeSearch>['addAIToolChip']
  addRatingChip: (chip: ReturnType<typeof createRatingSearchChip>) => void
  onClose?: () => void
  className?: string
  style?: CSSProperties
}

/** Render the shared suggestion panel below the drawer search input. */
function HomeSearchSuggestionPanel({
  searchScope,
  setSearchScope,
  searchInput,
  submitSearchFromInput,
  addSuggestionChip,
  addAIToolChip,
  addRatingChip,
  onClose,
  className,
  style,
}: HomeSearchSuggestionPanelProps) {
  const [modelTool, setModelTool] = useState<SearchModelTool>('all')
  const {
    promptSuggestions,
    promptCounts,
    filteredRatingTiers,
    modelSuggestions,
    suggestionsLoading,
    ratingTiersLoading,
    modelSuggestionsLoading,
  } = useSearchSuggestionData(searchScope, searchInput, modelTool)
  const { t } = useI18n()

  return (
    <div className={cn('theme-floating-panel overflow-hidden rounded-sm bg-background/95', className)} style={style}>
      {onClose ? (
        <div className="flex items-center justify-between gap-2 px-(--theme-panel-padding-x) pt-2">
          <Text as="div" variant="overline">{t({ ko: '추천 항목', en: 'Suggestions' })}</Text>
          <IconButton size="icon-sm" variant="ghost" onClick={onClose} label={t('homeSearchDrawerContent.closeInputFilter')}>
            <X className="h-4 w-4" />
          </IconButton>
        </div>
      ) : null}

      <SearchSuggestionTabs
        className="px-(--theme-panel-padding-x) pt-2"
        searchScope={searchScope}
        promptCounts={promptCounts}
        modelTool={modelTool}
        onChangeScope={setSearchScope}
        onChangeModelTool={setModelTool}
      />

      <div className="max-h-[420px] overflow-y-auto py-2">
        <SearchSuggestionList
          searchScope={searchScope}
          searchInput={searchInput}
          promptSuggestions={promptSuggestions}
          filteredRatingTiers={filteredRatingTiers}
          modelSuggestions={modelSuggestions}
          modelTool={modelTool}
          suggestionsLoading={suggestionsLoading}
          ratingTiersLoading={ratingTiersLoading}
          modelSuggestionsLoading={modelSuggestionsLoading}
          onSubmitInput={submitSearchFromInput}
          onSelectSuggestion={(item: PromptCollectionItem) => addSuggestionChip(item.prompt)}
          onSelectMetadataSuggestion={(value: string) => addSuggestionChip(value)}
          onSelectRatingTier={(tier: RatingTierRecord) => addRatingChip(createRatingSearchChip(tier))}
          onSelectAIToolSuggestion={addAIToolChip}
        />
      </div>
    </div>
  )
}

/** Render the full search drawer body only after the drawer path has been requested. */
export function HomeSearchDrawerContent({ active, onReturnFocus }: { active: boolean; onReturnFocus: () => void }) {
  const {
    isDrawerOpen,
    searchScope,
    searchInput,
    draftChips,
    appliedChips,
    historyEntries,
    historyLoading,
    closeDrawer,
    setSearchInput,
    setSearchScope,
    submitSearchFromInput,
    addSuggestionChip,
    addAIToolChip,
    addRatingChip,
    cycleChipOperator,
    removeChip,
    applySearch,
    clearSearch,
    selectHistoryEntry,
    deleteHistoryEntry,
    clearHistoryEntries,
  } = useHomeSearch()
  const [isSuggestionPanelOpen, setIsSuggestionPanelOpen] = useState(false)
  const searchSectionRef = useRef<HTMLElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const { t, formatNumber } = useI18n()
  const confirm = useConfirm()
  const viewerSettingsQuery = useQuery({
    queryKey: ['image-viewer-settings'],
    queryFn: getImageViewerSettings,
    staleTime: 60_000,
    enabled: active && isDrawerOpen,
  })
  const canSearchByMeaning = viewerSettingsQuery.data?.search?.imageSearch === true
  const promptScope = useLastPromptScope(searchScope)

  const closeFromDrawer = useCallback(() => {
    onReturnFocus()
    closeDrawer()
  }, [closeDrawer, onReturnFocus])

  useOverlayBackClose({ open: active && isDrawerOpen, onClose: closeFromDrawer })

  useEffect(() => {
    if (!isDrawerOpen) {
      setIsSuggestionPanelOpen(false)
      return
    }

    // Once per open: focusing again on a later re-run would reopen the suggestion panel through the field's onFocus.
    const rafId = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus({ preventScroll: true })
    })

    // Collapsing on pointerdown moves the controls below the suggestions before the click lands.
    const handleClick = (event: MouseEvent) => {
      if (!searchSectionRef.current?.contains(event.target as Node)) {
        setIsSuggestionPanelOpen(false)
      }
    }

    document.addEventListener('click', handleClick, true)
    return () => {
      window.cancelAnimationFrame(rafId)
      document.removeEventListener('click', handleClick, true)
    }
  }, [isDrawerOpen])

  useEffect(() => {
    if (!isDrawerOpen) {
      return
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return
      }
      event.preventDefault()
      if (isSuggestionPanelOpen) {
        setIsSuggestionPanelOpen(false)
        return
      }
      closeFromDrawer()
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [closeFromDrawer, isDrawerOpen, isSuggestionPanelOpen])

  if (!active) {
    return null
  }

  const activeCountLabel = appliedChips.length > 0
    ? t({ ko: '{count}개 필터', en: '{count} filters' }, { count: formatNumber(appliedChips.length) })
    : t({ ko: '라이브러리 검색…', en: 'Search library…' })

  const handleOpenSuggestionPanel = () => {
    setIsSuggestionPanelOpen(true)
  }

  const handleCloseSuggestionPanel = () => {
    setIsSuggestionPanelOpen(false)
  }

  // Enter searches right away: the typed text joins the chips already picked.
  const handleSubmitSearchFromInput = () => {
    submitSearchFromInput()
    setIsSuggestionPanelOpen(false)
    closeFromDrawer()
  }

  const handleAddSuggestionChip = (value: string) => {
    addSuggestionChip(value)
    searchInputRef.current?.focus({ preventScroll: true })
  }

  const handleAddRatingChip = (chip: ReturnType<typeof createRatingSearchChip>) => {
    addRatingChip(chip)
  }

  const handleApplySearch = () => {
    applySearch()
    setIsSuggestionPanelOpen(false)
    closeFromDrawer()
  }

  const handleClearSearch = () => {
    clearSearch()
    setIsSuggestionPanelOpen(false)
    closeFromDrawer()
  }

  return (
    <>
      <div
        aria-hidden={!isDrawerOpen}
        className={cn(
          'fixed inset-x-0 bottom-(--shell-bottom-inset) top-[var(--theme-shell-header-height)] z-drawer bg-backdrop/50 transition-opacity motion-reduce:transition-none',
          isDrawerOpen ? 'pointer-events-auto opacity-100' : 'pointer-events-none opacity-0',
        )}
        onClick={closeFromDrawer}
      />

      <aside
        role={isDrawerOpen ? 'dialog' : undefined}
        aria-modal={isDrawerOpen ? 'true' : undefined}
        aria-label={t({ ko: '라이브러리 검색', en: 'Search library' })}
        aria-hidden={!isDrawerOpen}
        inert={!isDrawerOpen}
        className={cn(
          'theme-floating-panel fixed bottom-(--shell-bottom-inset) right-0 top-[var(--theme-shell-header-height)] z-drawer-panel flex max-w-full flex-col bg-background/94 transition-transform duration-300 motion-reduce:transition-none',
          isDrawerOpen ? 'translate-x-0' : 'translate-x-full',
        )}
        style={{ width: 'min(calc(100vw - 0.75rem), 420px)' }}
      >
        <div className="theme-drawer-header flex items-center justify-between">
          <Heading level={2}>{t({ ko: '라이브러리 검색', en: 'Search library' })}</Heading>
          <IconButton variant="ghost" onClick={closeFromDrawer} label={t('homeSearchDrawerContent.closeSearchDrawer')} tooltipSide="left">
            <X className="h-5 w-5" />
          </IconButton>
        </div>

        <div className="theme-drawer-body flex-1 space-y-4 overflow-y-auto">
          <section ref={searchSectionRef} className="space-y-3">
            <SearchScopeTabs searchScope={searchScope} promptScope={promptScope} onChange={setSearchScope} withMeaning={canSearchByMeaning} />
            <SearchField ref={searchInputRef} value={searchInput} onChange={setSearchInput} onSubmit={handleSubmitSearchFromInput} placeholder={activeCountLabel} onFocus={handleOpenSuggestionPanel} />

            {isSuggestionPanelOpen ? (
              <HomeSearchSuggestionPanel
                searchScope={searchScope}
                setSearchScope={setSearchScope}
                searchInput={searchInput}
                submitSearchFromInput={handleSubmitSearchFromInput}
                addSuggestionChip={handleAddSuggestionChip}
                addAIToolChip={addAIToolChip}
                addRatingChip={handleAddRatingChip}
                onClose={handleCloseSuggestionPanel}
              />
            ) : null}
          </section>

          <section className="space-y-3">
            <SearchChipList chips={draftChips} title={null} emptyMessage={null} onCycleOperator={cycleChipOperator} onRemove={removeChip} />

            <div className="flex gap-2">
              <Button type="button" className="flex-1" onClick={handleApplySearch}>
                {t({ ko: '검색', en: 'Search' })}
              </Button>
              <IconButton variant="secondary" onClick={handleClearSearch} label={t({ ko: '초기화', en: 'Reset' })}>
                <RotateCcw className="size-4" />
              </IconButton>
            </div>
          </section>

          {/* Recent searches: hidden while there is no history (a spinner while it loads). */}
          {historyLoading || historyEntries.length > 0 ? (
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <Text as="div" variant="overline" className="min-w-0 flex-1">{t({ ko: '최근 검색', en: 'Recent searches' })}</Text>
                <div className="flex shrink-0 items-center gap-2">
                  <IconButton
                    variant="ghost"
                    size="icon-sm"
                    label={t({ ko: '히스토리 비우기', en: 'Clear history' })}
                    onClick={async () => {
                      const confirmed = await confirm({
                        title: t({ ko: '최근 검색 비우기', en: 'Clear recent searches' }),
                        description: t({ ko: '최근 검색 기록을 모두 지울까?', en: 'Clear all recent searches?' }),
                        confirmLabel: t({ ko: '비우기', en: 'Clear' }),
                        tone: 'destructive',
                      })
                      if (confirmed) {
                        void clearHistoryEntries()
                      }
                    }}
                    disabled={historyEntries.length === 0}
                  >
                    <Trash2 className="size-4" />
                  </IconButton>
                </div>
              </div>

              {historyLoading ? <div className="flex justify-center py-2 text-muted-foreground"><Spinner size="sm" label={t({ ko: '불러오는 중…', en: 'Loading…' })} /></div> : null}
              {!historyLoading && historyEntries.length > 0 ? (
                <div>
                  {historyEntries.map((entry) => (
                    // The whole entry is the hit target (hairline row); the delete key floats at its right edge.
                    <div key={entry.id} className="relative border-b border-line last:border-b-0">
                      <ListRow asChild interactive size="lg">
                        <button
                          type="button"
                          onClick={() => {
                            selectHistoryEntry(entry)
                            setIsSuggestionPanelOpen(false)
                            closeFromDrawer()
                          }}
                        >
                          <div className="flex min-w-0 flex-1 flex-wrap gap-2 pr-10">
                            {entry.chips.map((chip) => (
                              <Chip key={chip.id}>
                                <span className="rounded-sm px-1.5 py-0.5 text-2xs font-semibold" style={getSearchScopeStyle(chip.scope)}>
                                  {t(SEARCH_SCOPE_LABEL_KEYS[chip.scope])}
                                </span>
                                <Tip content={t(SEARCH_OPERATOR_DESCRIPTIONS[chip.operator])}>
                                  <span className="rounded-sm bg-primary/10 px-1.5 py-0.5 text-2xs font-semibold text-primary-text">
                                    {t(SEARCH_OPERATOR_LABELS[chip.operator])}
                                  </span>
                                </Tip>
                                <span className="truncate" style={chip.color ? { color: chip.color } : undefined}>
                                  {chip.label}
                                </span>
                              </Chip>
                            ))}
                          </div>
                        </button>
                      </ListRow>
                      <IconButton size="icon-xs" variant="ghost" className="absolute top-3 right-2" onClick={() => void deleteHistoryEntry(entry.id)} label={t('homeSearchDrawerContent.deleteSearchHistory')}>
                        <X className="h-4 w-4" />
                      </IconButton>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}
        </div>
      </aside>
    </>
  )
}

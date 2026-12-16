import { SegmentedControl } from '@/components/common/segmented-control'
import { SEARCH_TAB_LABEL_KEYS, getSearchTab } from '@/features/search/search-constants'
import type { PromptSuggestionScope } from '@/features/search/search-suggestion-query-policy'
import { getSearchScopeStyle } from '@/features/search/search-utils'
import type { SearchScope, SearchTab } from '@/features/search/search-types'
import { useI18n } from '@/i18n'

interface SearchScopeTabsProps {
  searchScope: SearchScope
  /** The sub-tab 프롬프트 opens on (useLastPromptScope). */
  promptScope: PromptSuggestionScope
  onChange: (scope: SearchScope) => void
  /** Add the 설명 tab (image search is on). */
  withMeaning?: boolean
  className?: string
}

const SEARCH_TABS: SearchTab[] = ['prompt', 'model', 'rating']
const SEARCH_TABS_WITH_MEANING: SearchTab[] = [...SEARCH_TABS, 'meaning']

/** The library search's top tabs: 프롬프트 · 모델 · 평가 (+ 설명), each switching the scope the suggestions work in. */
export function SearchScopeTabs({ searchScope, promptScope, onChange, withMeaning = false, className }: SearchScopeTabsProps) {
  const { t } = useI18n()

  return (
    <SegmentedControl
      value={getSearchTab(searchScope)}
      items={(withMeaning ? SEARCH_TABS_WITH_MEANING : SEARCH_TABS).map((tab) => ({
        value: tab,
        label: t(SEARCH_TAB_LABEL_KEYS[tab]),
        activeStyle: getSearchScopeStyle(tab === 'prompt' ? promptScope : tab),
      }))}
      size="xs"
      className={className}
      onChange={(tab) => onChange(tab === 'prompt' ? promptScope : tab as SearchScope)}
    />
  )
}

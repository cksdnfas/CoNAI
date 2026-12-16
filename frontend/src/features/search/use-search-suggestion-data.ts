import { useMemo, useState } from 'react'
import { useQueries, useQuery } from '@tanstack/react-query'
import { searchPromptCollection } from '@/lib/api-prompts'
import { getRatingTiers, getSearchModelSuggestions } from '@/lib/api-search'
import { PROMPT_SUGGESTION_SCOPES, isPromptSuggestionScope, shouldEnableSearchSuggestionQuery, type PromptSuggestionScope } from './search-suggestion-query-policy'
import type { SearchModelTool, SearchScope } from './search-types'
import { useDebouncedValue } from '@/lib/use-debounced-value'

const SEARCH_SUGGESTION_INPUT_DEBOUNCE_MS = 180

function matchesRatingTierSearch(tierName: string, minScore: number, maxScore: number | null, normalizedInput: string) {
  if (normalizedInput.length === 0) {
    return true
  }

  const normalizedTierName = tierName.toLowerCase()
  return normalizedTierName.includes(normalizedInput)
    || String(minScore).includes(normalizedInput)
    || (maxScore === null ? 'infinity'.includes(normalizedInput) : String(maxScore).includes(normalizedInput))
}

/** The sub-tab the 프롬프트 tab returns to: the last prompt scope picked (positive at first). */
export function useLastPromptScope(searchScope: SearchScope): PromptSuggestionScope {
  const [promptScope, setPromptScope] = useState<PromptSuggestionScope>(isPromptSuggestionScope(searchScope) ? searchScope : 'positive')
  if (isPromptSuggestionScope(searchScope) && searchScope !== promptScope) {
    setPromptScope(searchScope)
  }
  return isPromptSuggestionScope(searchScope) ? searchScope : promptScope
}

/** Load shared prompt, rating and model suggestions for the reusable search UI. */
export function useSearchSuggestionData(searchScope: SearchScope, searchInput: string, modelTool: SearchModelTool = 'all') {
  const normalizedInput = searchInput.trim()
  const debouncedInput = useDebouncedValue(normalizedInput, SEARCH_SUGGESTION_INPUT_DEBOUNCE_MS)
  const isInputSettling = normalizedInput !== debouncedInput

  const ratingTiersQuery = useQuery({
    queryKey: ['rating-tiers'],
    queryFn: getRatingTiers,
    enabled: shouldEnableSearchSuggestionQuery('rating', searchScope, normalizedInput),
  })

  // All three sub-tabs load together: each shows how many prompts match.
  const promptSuggestionQueries = useQueries({
    queries: PROMPT_SUGGESTION_SCOPES.map((promptType) => ({
      queryKey: ['search-suggestions', promptType, debouncedInput],
      queryFn: () => searchPromptCollection({
        query: debouncedInput,
        type: promptType,
        page: 1,
        limit: 16,
        sortBy: 'usage_count',
        sortOrder: 'DESC',
      }),
      enabled: shouldEnableSearchSuggestionQuery('prompt', searchScope, debouncedInput),
    })),
  })
  const promptSuggestionsQuery = promptSuggestionQueries[PROMPT_SUGGESTION_SCOPES.indexOf(isPromptSuggestionScope(searchScope) ? searchScope : 'positive')]

  const modelSuggestionsQuery = useQuery({
    queryKey: ['search-model-suggestions', modelTool, debouncedInput],
    queryFn: () => getSearchModelSuggestions({ query: debouncedInput, limit: 16, tool: modelTool }),
    enabled: shouldEnableSearchSuggestionQuery('model', searchScope, debouncedInput),
  })

  const ratingTiers = useMemo(() => ratingTiersQuery.data ?? [], [ratingTiersQuery.data])
  const promptSuggestions = isInputSettling && isPromptSuggestionScope(searchScope) ? [] : (promptSuggestionsQuery.data?.items ?? [])
  // null (no count shown) while the input is empty, settling or loading.
  const promptCounts = Object.fromEntries(PROMPT_SUGGESTION_SCOPES.map((promptType, index) => [
    promptType,
    isInputSettling ? null : promptSuggestionQueries[index].data?.pagination.total ?? null,
  ])) as Record<PromptSuggestionScope, number | null>
  const filteredRatingTiers = useMemo(
    () => ratingTiers.filter((tier) => matchesRatingTierSearch(tier.tier_name, tier.min_score, tier.max_score, normalizedInput.toLowerCase())),
    [normalizedInput, ratingTiers],
  )
  const modelSuggestions = isInputSettling && searchScope === 'model' ? [] : (modelSuggestionsQuery.data ?? [])

  return {
    ratingTiers,
    promptSuggestions,
    promptCounts,
    filteredRatingTiers,
    modelSuggestions,
    suggestionsLoading: shouldEnableSearchSuggestionQuery('prompt', searchScope, normalizedInput) && (isInputSettling || promptSuggestionsQuery.isLoading),
    ratingTiersLoading: ratingTiersQuery.isLoading,
    modelSuggestionsLoading: shouldEnableSearchSuggestionQuery('model', searchScope, normalizedInput) && (isInputSettling || modelSuggestionsQuery.isLoading),
  }
}

import type { SearchScope } from './search-types'

export type SearchSuggestionQueryKind = 'prompt' | 'rating' | 'model'
export type PromptSuggestionScope = Extract<SearchScope, 'positive' | 'negative' | 'auto'>

/** The 프롬프트 tab's sub-tabs, in order. */
export const PROMPT_SUGGESTION_SCOPES: PromptSuggestionScope[] = ['positive', 'negative', 'auto']

export function isPromptSuggestionScope(searchScope: SearchScope): searchScope is PromptSuggestionScope {
  return (PROMPT_SUGGESTION_SCOPES as SearchScope[]).includes(searchScope)
}

/** Keep network-backed suggestion queries scoped to the active tab (the 프롬프트 tab loads its sub-tabs together for their counts). */
export function shouldEnableSearchSuggestionQuery(queryKind: SearchSuggestionQueryKind, searchScope: SearchScope, normalizedInput: string) {
  switch (queryKind) {
    case 'prompt':
      return isPromptSuggestionScope(searchScope) && normalizedInput.length > 0
    case 'rating':
      return searchScope === 'rating'
    case 'model':
      return searchScope === 'model'
  }
}

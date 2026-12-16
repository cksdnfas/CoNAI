import { ProviderIcon } from '@/components/common/provider-icons'
import { SegmentedControl } from '@/components/common/segmented-control'
import { SEARCH_AI_TOOL_OPTIONS, SEARCH_SCOPE_LABEL_KEYS } from '@/features/search/search-constants'
import { PROMPT_SUGGESTION_SCOPES, isPromptSuggestionScope, type PromptSuggestionScope } from '@/features/search/search-suggestion-query-policy'
import { getSearchScopeStyle } from '@/features/search/search-utils'
import type { PromptCollectionItem } from '@/types/prompt'
import type { RatingTierRecord, SearchAiToolGroup, SearchMetadataSuggestion, SearchModelTool, SearchScope } from '@/features/search/search-types'
import { ListRow } from '@/components/ui/list-row'
import { Spinner } from '@/components/ui/loading-state'
import { useI18n } from '@/i18n'

interface SearchSuggestionTabsProps {
  searchScope: SearchScope
  promptCounts: Record<PromptSuggestionScope, number | null>
  modelTool: SearchModelTool
  onChangeScope: (scope: SearchScope) => void
  onChangeModelTool: (tool: SearchModelTool) => void
  className?: string
}

/** Sub-tabs over the suggestions: 포지티브 · 네거티브 · 오토 with their match counts on 프롬프트, the generation tools on 모델. */
export function SearchSuggestionTabs({ searchScope, promptCounts, modelTool, onChangeScope, onChangeModelTool, className }: SearchSuggestionTabsProps) {
  const { t, formatNumber } = useI18n()

  if (isPromptSuggestionScope(searchScope)) {
    return (
      <div className={className}>
        <SegmentedControl
          value={searchScope}
          items={PROMPT_SUGGESTION_SCOPES.map((scope) => {
            const label = t(SEARCH_SCOPE_LABEL_KEYS[scope])
            const count = promptCounts[scope]
            return { value: scope, label: count === null ? label : `${label} (${formatNumber(count)})`, activeStyle: getSearchScopeStyle(scope) }
          })}
          size="xs"
          onChange={(scope) => onChangeScope(scope as SearchScope)}
        />
      </div>
    )
  }

  if (searchScope !== 'model') {
    return null
  }

  return (
    <div className={className}>
      <SegmentedControl
        value={modelTool}
        items={[
          { value: 'all', label: t({ ko: '전체', en: 'All' }) },
          // The generation page's provider marks; 기타 has no mark, so it stays a word like 전체.
          ...SEARCH_AI_TOOL_OPTIONS.filter((tool) => tool.value !== 'other').map((tool) => ({ value: tool.value, label: <ProviderIcon provider={tool.value} />, ariaLabel: tool.label })),
          { value: 'other', label: t({ ko: '기타', en: 'Other' }) },
        ]}
        size="xs"
        onChange={(tool) => onChangeModelTool(tool as SearchModelTool)}
      />
    </div>
  )
}

interface SearchSuggestionListProps {
  searchScope: SearchScope
  searchInput: string
  promptSuggestions: PromptCollectionItem[]
  filteredRatingTiers: RatingTierRecord[]
  modelSuggestions: SearchMetadataSuggestion[]
  /** The model tab's tool tab: a tool adds a "whole tool" row above its models. */
  modelTool: SearchModelTool
  suggestionsLoading: boolean
  ratingTiersLoading: boolean
  modelSuggestionsLoading: boolean
  onSubmitInput: () => void
  onSelectSuggestion: (item: PromptCollectionItem) => void
  onSelectMetadataSuggestion: (value: string) => void
  onSelectRatingTier: (tier: RatingTierRecord) => void
  onSelectAIToolSuggestion: (tool: SearchAiToolGroup) => void
}

/** Loading row: a centred spinner, its text only for assistive tech. */
function SuggestionLoadingRow({ label }: { label: string }) {
  return (
    <div className="flex justify-center px-4 py-3 text-muted-foreground">
      <Spinner size="sm" label={label} />
    </div>
  )
}

function SuggestionActionRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <ListRow asChild interactive size="lg">
      <button type="button" onClick={onClick}>
        <span className="truncate text-sm text-foreground">{label}</span>
      </button>
    </ListRow>
  )
}

/** Render the shared suggestion list for the prompt, model, rating and description tabs. */
export function SearchSuggestionList({
  searchScope,
  searchInput,
  promptSuggestions,
  filteredRatingTiers,
  modelSuggestions,
  modelTool,
  suggestionsLoading,
  ratingTiersLoading,
  modelSuggestionsLoading,
  onSubmitInput,
  onSelectSuggestion,
  onSelectMetadataSuggestion,
  onSelectRatingTier,
  onSelectAIToolSuggestion,
}: SearchSuggestionListProps) {
  const { t, formatNumber } = useI18n()
  const trimmedInput = searchInput.trim()

  if (isPromptSuggestionScope(searchScope)) {
    return (
      <>
        {trimmedInput.length > 0 ? <SuggestionActionRow label={t({ ko: '"{value}" 추가', en: 'Add "{value}"' }, { value: trimmedInput })} onClick={onSubmitInput} /> : null}

        {suggestionsLoading ? <SuggestionLoadingRow label={t('search.components.search.suggestion.list.loading.suggestions')} /> : null}
        {!suggestionsLoading && promptSuggestions.length > 0
          ? promptSuggestions.map((item) => (
              <ListRow
                key={`${item.type}-${item.id}`}
                asChild
                interactive
                size="lg"
                trailing={<span className="text-sm">{formatNumber(item.usage_count)}</span>}
              >
                <button type="button" onClick={() => onSelectSuggestion(item)}>
                  <span className="truncate text-sm text-secondary-text">{item.prompt}</span>
                </button>
              </ListRow>
            ))
          : null}
      </>
    )
  }

  if (searchScope === 'rating') {
    return (
      <>
        {ratingTiersLoading ? <SuggestionLoadingRow label={t('search.components.search.suggestion.list.loading.rating.tiers')} /> : null}
        {!ratingTiersLoading && filteredRatingTiers.length > 0
          ? filteredRatingTiers.map((tier) => (
              <ListRow
                key={tier.id}
                asChild
                interactive
                size="lg"
                trailing={<span className="text-sm">{tier.min_score}~{tier.max_score === null ? '∞' : tier.max_score}</span>}
              >
                <button type="button" onClick={() => onSelectRatingTier(tier)}>
                  <span className="text-sm font-semibold" style={tier.color ? { color: tier.color } : undefined}>
                    {tier.tier_name}
                  </span>
                </button>
              </ListRow>
            ))
          : null}
      </>
    )
  }

  if (searchScope === 'meaning') {
    return trimmedInput.length > 0
      ? <SuggestionActionRow label={t({ ko: '"{value}" 설명으로 찾기', en: 'Find by "{value}"' }, { value: trimmedInput })} onClick={onSubmitInput} />
      : null
  }

  if (searchScope !== 'model') {
    return null
  }

  const modelLabel = t('search.components.search.suggestion.list.model')
  const toolLabel = SEARCH_AI_TOOL_OPTIONS.find((tool) => tool.value === modelTool)?.label

  return (
    <>
      {trimmedInput.length > 0 ? <SuggestionActionRow label={t({ ko: '"{value}" 추가', en: 'Add "{value}"' }, { value: trimmedInput })} onClick={onSubmitInput} /> : null}
      {trimmedInput.length === 0 && modelTool !== 'all' ? (
        <SuggestionActionRow
          label={modelTool === 'other'
            ? t({ ko: '기타 도구 전체 추가', en: 'Add all other tools' })
            : t({ ko: '{tool} 전체 추가', en: 'Add all of {tool}' }, { tool: toolLabel ?? modelTool })}
          onClick={() => onSelectAIToolSuggestion(modelTool)}
        />
      ) : null}
      {modelSuggestionsLoading ? <SuggestionLoadingRow label={t({ ko: '{metadataLabel} 추천을 불러오는 중…', en: 'Loading {metadataLabel} suggestions…' }, { metadataLabel: modelLabel })} /> : null}
      {!modelSuggestionsLoading && modelSuggestions.length > 0
        ? modelSuggestions.map((item) => (
            <ListRow
              key={item.value}
              asChild
              interactive
              size="lg"
              trailing={<span className="text-sm">{formatNumber(item.count)}</span>}
            >
              <button type="button" onClick={() => onSelectMetadataSuggestion(item.value)}>
                <span className="truncate text-sm text-secondary-text">{item.value}</span>
              </button>
            </ListRow>
          ))
        : null}
    </>
  )
}

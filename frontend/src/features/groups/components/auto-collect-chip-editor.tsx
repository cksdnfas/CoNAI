import { useEffect, useMemo, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { SearchField } from '@/components/common/search-field'
import { SegmentedControl } from '@/components/common/segmented-control'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Textarea } from '@/components/ui/textarea'
import { SearchChipList } from '@/features/search/components/search-chip-list'
import { SearchScopeTabs } from '@/features/search/components/search-scope-tabs'
import { SearchSuggestionList, SearchSuggestionTabs } from '@/features/search/components/search-suggestion-list'
import { SEARCH_SCOPE_LABEL_KEYS, isTextInputSearchScope } from '@/features/search/search-constants'
import { useLastPromptScope, useSearchSuggestionData } from '@/features/search/use-search-suggestion-data'
import type { SearchChip, SearchModelTool, SearchOperator, SearchScope } from '@/features/search/search-types'
import {
  buildComplexFilterPayload,
  buildSearchChipKey,
  createAIToolSearchChip,
  createRatingSearchChip,
  createTextSearchChip,
  cycleSearchOperator,
} from '@/features/search/search-utils'
import { parseAutoCollectChipState } from '@/features/groups/auto-collect-chip-utils'
import { IconButton } from '@/components/ui/icon-button'
import { useI18n } from '@/i18n'

export interface AutoCollectEditorState {
  mode: 'chip' | 'json'
  parsedValue: unknown
  errorMessage: string | null
}

interface AutoCollectChipEditorProps {
  initialJsonText?: string | null
  onChange: (state: AutoCollectEditorState) => void
}

/** Create a search chip for the auto-collect editor using the shared search-chip model. */
function createAutoCollectChip(scope: SearchScope, operator: SearchOperator, value: string): SearchChip | null {
  if (scope === 'rating' || scope === 'tool') {
    return null
  }

  const chip = createTextSearchChip(scope, value, { operator })
  return chip ? { ...chip } : null
}

function getSearchScopePlaceholder(scope: SearchScope, t: ReturnType<typeof useI18n>['t']) {
  switch (scope) {
    case 'positive':
      return t({ ko: '포지티브 프롬프트', en: 'Positive prompt' })
    case 'negative':
      return t({ ko: '네거티브 프롬프트', en: 'Negative prompt' })
    case 'auto':
      return t({ ko: '오토 태그', en: 'Auto tag' })
    case 'model':
      return t({ ko: '모델명', en: 'Model name' })
    default:
      return ''
  }
}

/** Render the group auto-collect editor with chip-first and JSON fallback modes. */
export function AutoCollectChipEditor({ initialJsonText, onChange }: AutoCollectChipEditorProps) {
  const { t } = useI18n()
  const [mode, setMode] = useState<'chip' | 'json'>('chip')
  const [searchScope, setSearchScope] = useState<SearchScope>('positive')
  const [searchInput, setSearchInput] = useState('')
  const [chips, setChips] = useState<SearchChip[]>([])
  const [jsonText, setJsonText] = useState('')
  const [warningMessage, setWarningMessage] = useState<string | null>(null)
  const [isSuggestionPanelOpen, setIsSuggestionPanelOpen] = useState(false)
  const searchSectionRef = useRef<HTMLElement | null>(null)
  const [modelTool, setModelTool] = useState<SearchModelTool>('all')
  const promptScope = useLastPromptScope(searchScope)

  const {
    promptSuggestions,
    promptCounts,
    filteredRatingTiers,
    modelSuggestions,
    suggestionsLoading,
    ratingTiersLoading,
    modelSuggestionsLoading,
  } = useSearchSuggestionData(searchScope, searchInput, modelTool)

  useEffect(() => {
    const parsedState = parseAutoCollectChipState(initialJsonText)
    setMode(parsedState.initialMode)
    setChips(parsedState.chips)
    setJsonText(parsedState.jsonText)
    setWarningMessage(
      parsedState.warningMessage === 'parse-error'
        ? t({ ko: '자동수집 JSON 파싱 실패 · 직접 편집 모드로 열림', en: 'Failed to parse auto-collect JSON · opened in direct edit mode.' })
        : parsedState.warningMessage === 'unsupported-condition'
          ? t({ ko: '칩으로 표현할 수 없는 조건 포함 · 직접 편집 모드로 열림', en: 'Contains conditions unsupported by the chip editor · opened in direct JSON mode.' })
          : null,
    )
    setSearchInput('')
    setSearchScope('positive')
    setIsSuggestionPanelOpen(false)
  }, [initialJsonText, t])

  useEffect(() => {
    if (!isSuggestionPanelOpen) {
      return
    }

    const handlePointerDown = (event: PointerEvent) => {
      if (!searchSectionRef.current?.contains(event.target as Node)) {
        setIsSuggestionPanelOpen(false)
      }
    }

    document.addEventListener('pointerdown', handlePointerDown)
    return () => document.removeEventListener('pointerdown', handlePointerDown)
  }, [isSuggestionPanelOpen])

  useEffect(() => {
    if (mode === 'chip') {
      onChange({
        mode,
        parsedValue: chips.length > 0 ? buildComplexFilterPayload(chips) : undefined,
        errorMessage: null,
      })
      return
    }

    const trimmedJsonText = jsonText.trim()
    if (!trimmedJsonText) {
      onChange({ mode, parsedValue: undefined, errorMessage: null })
      return
    }

    try {
      onChange({
        mode,
        parsedValue: JSON.parse(trimmedJsonText),
        errorMessage: null,
      })
    } catch {
      onChange({
        mode,
        parsedValue: undefined,
        errorMessage: t('groups.components.auto.collect.chip.editor.the.auto.collect.condition.json.is.not'),
      })
    }
  }, [chips, jsonText, mode, onChange, t])

  const appendChip = (chip: SearchChip | null) => {
    if (!chip) {
      return
    }

    setChips((current) => {
      const nextKey = buildSearchChipKey(chip)
      if (current.some((item) => buildSearchChipKey(item) === nextKey && item.operator === chip.operator)) {
        return current
      }
      return [...current, chip]
    })
    setSearchInput('')
    setIsSuggestionPanelOpen(false)
  }

  const submitSearchInput = () => {
    appendChip(createAutoCollectChip(searchScope, 'OR', searchInput))
  }

  const searchSectionTitle = useMemo(() => {
    if (searchScope === 'rating') {
      return t('groups.components.auto.collect.chip.editor.rating.tier')
    }
    return t({ ko: '{scopeLabel} 추천', en: '{scopeLabel} suggestions' }, { scopeLabel: t(SEARCH_SCOPE_LABEL_KEYS[searchScope]) })
  }, [searchScope, t])

  const isTextInputScope = isTextInputSearchScope(searchScope)

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <SegmentedControl
          value={mode}
          items={[
            { value: 'chip', label: t('groups.components.auto.collect.chip.editor.edit.search.chips') },
            { value: 'json', label: t('groups.components.auto.collect.chip.editor.edit.json.directly') },
          ]}
          onChange={(nextMode) => setMode(nextMode as AutoCollectEditorState['mode'])}
          size="xs"
        />
      </div>

      {warningMessage ? (
        <Alert>
          <AlertTitle>{t('groups.components.auto.collect.chip.editor.note')}</AlertTitle>
          <AlertDescription>{warningMessage}</AlertDescription>
        </Alert>
      ) : null}

      {mode === 'chip' ? (
        <div className="space-y-4">
          <section ref={searchSectionRef} className="space-y-3">
            <SearchField
              value={searchInput}
              onChange={setSearchInput}
              onSubmit={submitSearchInput}
              onFocus={() => setIsSuggestionPanelOpen(true)}
              placeholder={isTextInputScope ? getSearchScopePlaceholder(searchScope, t) : searchSectionTitle}
            />

            {isSuggestionPanelOpen ? (
              <div className="theme-floating-panel overflow-hidden rounded-sm">
                <div className="flex items-center gap-2 px-(--theme-panel-padding-x) py-2.5">
                  <div className="min-w-0 flex-1">
                    <SearchScopeTabs searchScope={searchScope} promptScope={promptScope} onChange={setSearchScope} />
                  </div>

                  <IconButton
                    size="icon-sm"
                    variant="ghost"
                    onClick={() => setIsSuggestionPanelOpen(false)}
                    label={t('groups.components.auto.collect.chip.editor.close.input.filter')}
                  >
                    <X className="h-4 w-4" />
                  </IconButton>
                </div>

                <SearchSuggestionTabs
                  className="px-(--theme-panel-padding-x)"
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
                    onSubmitInput={submitSearchInput}
                    onSelectSuggestion={(item) => appendChip(createAutoCollectChip(searchScope, 'OR', item.prompt))}
                    onSelectMetadataSuggestion={(value) => appendChip(createAutoCollectChip(searchScope, 'OR', value))}
                    onSelectRatingTier={(tier) => appendChip(createRatingSearchChip(tier, { operator: 'OR' }))}
                    onSelectAIToolSuggestion={(tool) => appendChip(createAIToolSearchChip(tool, { operator: 'OR' }))}
                  />
                </div>
              </div>
            ) : null}
          </section>

          <SearchChipList
            chips={chips}
            title={null}
            emptyMessage={null}
            onCycleOperator={(chipId) => {
              setChips((current) => current.map((item) => (item.id === chipId ? { ...item, operator: cycleSearchOperator(item.operator) } : item)))
            }}
            onRemove={(chipId) => {
              setChips((current) => current.filter((item) => item.id !== chipId))
            }}
          />
        </div>
      ) : (
        <Textarea
          rows={12}
          value={jsonText}
          onChange={(event) => setJsonText(event.target.value)}
          placeholder="{ ... }"
        />
      )}
    </div>
  )
}

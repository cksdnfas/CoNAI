import type { TranslationDictionary } from '@/i18n'
import type { SearchAiToolOption, SearchOperator, SearchScope, SearchTab } from './search-types'

/** Scopes the search tabs reach: 프롬프트 (positive · negative · auto), 모델, 평가. LoRA and AI-tool chips still come from history, URLs and tag clicks. */
export const SEARCH_TAB_SCOPES: SearchScope[] = ['positive', 'negative', 'auto', 'model', 'rating']

export const SEARCH_SCOPE_LABEL_KEYS: Record<SearchScope, string> = {
  positive: 'search.search.constants.positive',
  negative: 'search.search.constants.negative',
  auto: 'search.search.constants.auto',
  rating: 'search.search.constants.rating',
  model: 'search.search.constants.model',
  lora: 'search.search.constants.lora',
  tool: 'search.search.constants.tool',
  meaning: 'search.search.constants.meaning',
}

/** The library search's scopes when image search is on: the tab scopes plus a description. */
export const SEARCH_TAB_SCOPES_WITH_MEANING: SearchScope[] = [...SEARCH_TAB_SCOPES, 'meaning']

export const SEARCH_TAB_LABEL_KEYS: Record<SearchTab, string> = {
  prompt: 'search.search.constants.prompt',
  model: 'search.search.constants.model',
  rating: 'search.search.constants.rating',
  meaning: 'search.search.constants.meaning',
}

/** The top tab a scope sits under (legacy LoRA / AI-tool scopes under 모델). */
export function getSearchTab(scope: SearchScope): SearchTab {
  switch (scope) {
    case 'positive':
    case 'negative':
    case 'auto':
      return 'prompt'
    case 'model':
    case 'lora':
    case 'tool':
      return 'model'
    default:
      return scope
  }
}

/** Plain-language chip operator labels (AND = must match, OR = any of, NOT = exclude). */
export const SEARCH_OPERATOR_LABELS: Record<SearchOperator, TranslationDictionary> = {
  AND: { ko: '포함', en: 'Include' },
  OR: { ko: '또는', en: 'Any' },
  NOT: { ko: '제외', en: 'Exclude' },
}

export const SEARCH_OPERATOR_DESCRIPTIONS: Record<SearchOperator, TranslationDictionary> = {
  AND: { ko: '포함: 이 조건이 꼭 있어야 해', en: 'Include: images must match this' },
  OR: { ko: '또는: "또는" 조건 중 하나만 맞으면 돼', en: 'Any: images need to match at least one "Any" filter' },
  NOT: { ko: '제외: 이 조건이 있는 이미지는 빼', en: 'Exclude: images matching this are left out' },
}

export const SEARCH_OPERATOR_CYCLE_HINT: TranslationDictionary = {
  ko: '누를 때마다 포함 → 또는 → 제외 순으로 바뀌어',
  en: 'Click to switch Include → Any → Exclude',
}

export const SEARCH_TEXT_INPUT_SCOPES: SearchScope[] = ['positive', 'negative', 'auto', 'model', 'lora', 'meaning']

export const SEARCH_AI_TOOL_OPTIONS: SearchAiToolOption[] = [
  { value: 'nai', label: 'NAI', aliases: ['NovelAI', 'NAI'] },
  { value: 'codex', label: 'Codex', aliases: ['Codex'] },
  { value: 'api', label: 'API', aliases: ['OpenAI', 'Gemini', 'image_api', 'API'] },
  { value: 'comfyui', label: 'ComfyUI', aliases: ['ComfyUI'] },
  { value: 'other', label: 'Other', aliases: ['Other'] },
]

export function isTextInputSearchScope(scope: SearchScope) {
  return SEARCH_TEXT_INPUT_SCOPES.includes(scope)
}

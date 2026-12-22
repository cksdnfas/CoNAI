import type { TranslationInput, TranslationParams } from '@/i18n'

export type ImageGenerationTab = 'nai' | 'codex' | 'api' | 'comfyui' | 'workflows' | 'reservations'

type Translate = (input: TranslationInput, params?: TranslationParams) => string

/** Query param that keeps the selected ComfyUI workflow across reloads and back navigation. */
export const IMAGE_GENERATION_WORKFLOW_PARAM = 'workflow'

/** Query params that keep the workflows tab's selected graph workflow and editor mode across reloads and back navigation. */
export const IMAGE_GENERATION_GRAPH_PARAM = 'graph'
export const IMAGE_GENERATION_GRAPH_EDIT_PARAM = 'edit'

export const IMAGE_GENERATION_TAB_ORDER: ImageGenerationTab[] = ['nai', 'codex', 'api', 'comfyui', 'workflows', 'reservations']

export function getImageGenerationTabLabel(tab: ImageGenerationTab, t: Translate) {
  if (tab === 'nai') {
    return 'NAI'
  }
  if (tab === 'codex') {
    return 'Codex'
  }
  if (tab === 'api') {
    return 'API'
  }
  if (tab === 'comfyui') {
    return 'ComfyUI'
  }
  if (tab === 'workflows') {
    return t({ ko: '모듈 그래프', en: 'Module graph' })
  }

  return t({ ko: '예약 작업', en: 'Reservation jobs' })
}

export function getImageGenerationTabs(t: Translate): Array<{ value: ImageGenerationTab; label: string }> {
  return IMAGE_GENERATION_TAB_ORDER.map((value) => ({ value, label: getImageGenerationTabLabel(value, t) }))
}

export function parseImageGenerationTab(value?: string | null): ImageGenerationTab {
  if (value === 'workflow') {
    return 'workflows'
  }

  if (IMAGE_GENERATION_TAB_ORDER.includes(value as ImageGenerationTab)) {
    return value as ImageGenerationTab
  }

  return 'nai'
}

/** Parse the selected ComfyUI workflow id from the URL, ignoring anything that is not a positive integer. */
export function parseImageGenerationWorkflowId(value?: string | null): number | null {
  if (!value || !/^\d+$/.test(value)) {
    return null
  }

  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

const LAST_TAB_STORAGE_KEY = 'conai:image-generation:last-tab'

/** Remember the engine tab on screen (and its ComfyUI workflow), so a picture brought later opens it again. */
export function rememberGenerationTab(tab: ImageGenerationTab, workflowId: number | null) {
  try {
    window.localStorage.setItem(LAST_TAB_STORAGE_KEY, `tab=${tab}${workflowId === null ? '' : `&${IMAGE_GENERATION_WORKFLOW_PARAM}=${workflowId}`}`)
  } catch {
    // Ignore storage quota errors.
  }
}

/** The generation page on the last engine tab, NAI when none is remembered. */
export function lastGenerationPath() {
  let saved = new URLSearchParams()
  try {
    saved = new URLSearchParams(window.localStorage.getItem(LAST_TAB_STORAGE_KEY) ?? '')
  } catch {
    // Ignore storage read errors.
  }
  const tab = parseImageGenerationTab(saved.get('tab'))
  const workflowId = tab === 'comfyui' ? parseImageGenerationWorkflowId(saved.get(IMAGE_GENERATION_WORKFLOW_PARAM)) : null
  return `/generation?tab=${tab}${workflowId === null ? '' : `&${IMAGE_GENERATION_WORKFLOW_PARAM}=${workflowId}`}`
}

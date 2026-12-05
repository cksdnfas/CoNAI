import { getBuiltinNodeFamily, getWorkflowModuleBaseDisplayName } from '@conai/shared'
import type { TranslationInput } from '@/i18n'
import type {
  ModuleDefinitionRecord,
  ModulePortDataType,
} from '@/lib/api-module-graph'
import type { ModuleGraphNode, ModuleGraphNodeData } from './module-graph-types'

const PORT_TYPE_COLORS: Record<ModulePortDataType, string> = {
  image: '#4fc3f7',
  video: '#7e9cff',
  audio: '#c084fc',
  mask: '#ffb74d',
  prompt: '#4db6ac',
  text: '#81c784',
  number: '#ffd54f',
  boolean: '#ef9a9a',
  json: '#90a4ae',
  any: '#b0bec5',
}

const GENERIC_MODULE_PORT_DESCRIPTIONS = new Set([
  '노드 안에 저장해둘 텍스트 값이야.',
  '노드 안에 저장해둘 JSON 값이야.',
  '노드 안에 저장해둘 이미지야.',
  '노드 안에 저장해둘 숫자 값이야.',
  '노드 안에 저장해둘 참/거짓 값이야.',
])

/** Resolve one stable system-operation key from module metadata when present. */
export function getModuleOperationKey(module: ModuleDefinitionRecord) {
  if (typeof module.internal_fixed_values?.operation_key === 'string') {
    return module.internal_fixed_values.operation_key
  }

  if (typeof module.template_defaults?.operation_key === 'string') {
    return module.template_defaults.operation_key
  }

  return null
}

/** Resolve whether one module is the built-in explicit final-result marker. */
export function isFinalResultModule(module: ModuleDefinitionRecord) {
  return module.engine_type === 'system' && getModuleOperationKey(module) === 'system.final_result'
}

/** Resolve a visible color for module nodes when the module does not define one. */
export function getModuleColor(module: ModuleDefinitionRecord) {
  if (module.color) {
    return module.color
  }

  if (module.engine_type === 'nai') {
    return '#7c4dff'
  }

  if (module.engine_type === 'codex') {
    return '#26a69a'
  }

  if (module.engine_type === 'comfyui') {
    return '#2196f3'
  }

  if (module.engine_type === 'custom_js') {
    return '#ff8a65'
  }

  return '#26a69a'
}

/** Resolve a stable accent color for one module port data type. */
export function getPortTypeColor(dataType: ModulePortDataType) {
  return PORT_TYPE_COLORS[dataType]
}

/** Hide boilerplate per-port help copy so node cards and runners stay concise. */
export function normalizeModulePortDescription(description?: string | null) {
  const trimmedDescription = typeof description === 'string' ? description.trim() : ''
  if (!trimmedDescription || GENERIC_MODULE_PORT_DESCRIPTIONS.has(trimmedDescription)) {
    return undefined
  }

  return trimmedDescription
}

/** Normalize legacy/built-in system node names into the user-facing names we want to keep. */
export function getModuleBaseDisplayName(module: ModuleDefinitionRecord) {
  return getWorkflowModuleBaseDisplayName(module)
}

/** Resolve the user-visible node name, preferring one custom label when present. */
export function getModuleNodeDisplayLabelFromData(data: ModuleGraphNodeData) {
  const trimmedLabel = typeof data.label === 'string' ? data.label.trim() : ''
  return trimmedLabel || getModuleBaseDisplayName(data.module)
}

/** Check whether a node is currently using one custom user-defined label. */
export function hasCustomModuleNodeLabel(data: ModuleGraphNodeData) {
  const trimmedLabel = typeof data.label === 'string' ? data.label.trim() : ''
  return trimmedLabel.length > 0 && trimmedLabel !== getModuleBaseDisplayName(data.module)
}

/** Resolve the visible node name from one graph node. */
export function getModuleNodeDisplayLabel(node: ModuleGraphNode) {
  return getModuleNodeDisplayLabelFromData(node.data)
}

/** The title a node card shows: its own label, else the built-in family it belongs to ("조건 검사"), else its name. */
export function getModuleNodeTitle(module: ModuleDefinitionRecord, label: string | null | undefined, translate: (input: TranslationInput) => string) {
  const baseLabel = getModuleBaseDisplayName(module)
  const nodeLabel = label?.trim() || baseLabel
  const family = getBuiltinNodeFamily(module)
  return family && (nodeLabel === baseLabel || nodeLabel === module.name) ? translate(family.label) : nodeLabel
}

/** What a node whose module is gone is called, on its card and wherever it is named. */
export const MISSING_MODULE_TITLE = { ko: '없는 모듈', en: 'Missing module' }

/** The name a node goes by where it is named in passing (a linked input, a menu): its name, or the stand-in title. */
export function getModuleNodeShownLabel(node: ModuleGraphNode, translate: (input: TranslationInput) => string) {
  return getModuleNodeDisplayLabel(node) || (node.data.missingModule ? translate(MISSING_MODULE_TITLE) : '')
}

/** A node's card title, the stand-in for a gone module included. */
export function getModuleNodeCardTitle(data: ModuleGraphNodeData, translate: (input: TranslationInput) => string) {
  return data.missingModule ? translate(MISSING_MODULE_TITLE) : getModuleNodeTitle(data.module, data.label, translate)
}

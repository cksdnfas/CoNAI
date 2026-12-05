import type { ModuleDefinitionRecord } from '@/lib/api-module-graph'
import { getBuiltinNodeFamily } from '@conai/shared'

const GET_MODULE_OPERATION_KEYS = new Set([
  'system.find_similar_images',
  'system.load_prompt_from_reference',
  'system.load_image_from_reference',
  'system.random_image_from_library',
  'system.random_video_from_library',
  'system.load_chat_profile',
  'system.search_lorebook',
])

/** Resolve one stable system-operation key from module metadata when present. */
export function getModuleLibraryOperationKey(module: ModuleDefinitionRecord) {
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
  return module.engine_type === 'system' && getModuleLibraryOperationKey(module) === 'system.final_result'
}

function getModuleLibraryBaseName(module: ModuleDefinitionRecord) {
  const operationKey = getModuleLibraryOperationKey(module)
  if (operationKey === 'system.constant_text' || operationKey === 'system.constant_prompt') {
    return '텍스트'
  }
  if (operationKey === 'system.constant_json') {
    return 'JSON'
  }
  if (operationKey === 'system.constant_image') {
    return '이미지'
  }
  if (operationKey === 'system.constant_number') {
    return '숫자'
  }
  if (operationKey === 'system.constant_boolean') {
    return '불리언'
  }
  if (operationKey === 'system.merge_text') {
    return '텍스트 합치기'
  }

  return module.name
}

function getNormalizedModuleName(module: ModuleDefinitionRecord) {
  return getModuleLibraryBaseName(module).trim().toLowerCase()
}

/** Resolve whether one module should be omitted from module-library create surfaces. */
export function shouldHideFromModuleLibrary(module: ModuleDefinitionRecord) {
  const operationKey = getModuleLibraryOperationKey(module)
  if (operationKey === 'system.constant_text') {
    return false
  }

  if (operationKey === 'system.constant_prompt') {
    return true
  }

  if (
    (module.engine_type === 'nai' && module.authoring_source === 'nai_form_snapshot')
    || (module.engine_type === 'codex' && module.authoring_source === 'codex_form_snapshot')
  ) {
    return true
  }

  const normalizedCategory = (module.category ?? '').trim().toLowerCase()
  const inputPort = module.exposed_inputs[0]
  const outputPort = module.output_ports[0]
  const looksLikeLegacyPromptConstant = module.engine_type === 'system'
    && normalizedCategory === 'input'
    && module.exposed_inputs.length === 1
    && module.output_ports.length === 1
    && inputPort?.key === 'prompt'
    && inputPort?.data_type === 'text'
    && outputPort?.key === 'prompt'
    && outputPort?.data_type === 'text'

  return module.name.trim() === '상수 프롬프트' || looksLikeLegacyPromptConstant
}

/** The node-menu group of a system module, by its practical workflow role. */
export function getSystemModuleGroup(module: ModuleDefinitionRecord): string {
  const family = getBuiltinNodeFamily(module)
  if (family) return family.group
  const category = (module.category ?? '').trim().toLowerCase()
  const name = getNormalizedModuleName(module)
  const operationKey = getModuleLibraryOperationKey(module)

  if (isFinalResultModule(module) || category === 'output') {
    return 'output'
  }

  if (category === 'generation' || operationKey === 'system.generate_image_nai' || operationKey === 'system.generate_image_codex') {
    return 'generation'
  }

  if (category === 'logic') {
    return 'logic'
  }

  if (category === 'llm') {
    return 'llm'
  }

  if (
    category === 'input'
    || category === 'prompt-source'
    || operationKey?.startsWith('system.constant_')
    || operationKey === 'system.random_prompt_from_group'
    || name.includes('상수')
  ) {
    return 'input'
  }

  if (
    category === 'get'
    || category === 'image'
    || category === 'video'
    || category === 'retrieval'
    || GET_MODULE_OPERATION_KEYS.has(operationKey ?? '')
    || name.includes('찾기')
    || name.includes('불러오기')
    || name.includes('라이브러리')
  ) {
    return 'get'
  }

  if (category === 'analysis' || category === 'utility' || category === 'prompt' || name.includes('추출')) {
    return 'utility'
  }

  return 'other'
}

export function isCustomNodeModule(module: ModuleDefinitionRecord) {
  return module.authoring_source === 'custom_node_fs' || module.engine_type === 'custom_js'
}

export function isGenerationModule(module: ModuleDefinitionRecord) {
  const operationKey = getModuleLibraryOperationKey(module)
  const category = (module.category ?? '').trim().toLowerCase()

  return category === 'generation'
    || module.engine_type === 'comfyui'
    || module.engine_type === 'nai'
    || module.engine_type === 'codex'
    || operationKey === 'system.generate_image_nai'
    || operationKey === 'system.generate_image_codex'
}

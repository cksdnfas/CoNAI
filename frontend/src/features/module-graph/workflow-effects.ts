import type { ModuleDefinitionRecord } from '@/lib/api-module-graph'
import { getModuleOperationKey } from './module-graph-module-helpers'

const LIBRARY = { ko: '라이브러리 읽기', en: 'Reads the library' }
const CHAT_PRESET = { ko: '채팅 프리셋 생성 (비용)', en: 'Chat preset generation (cost)' }
const LLM = { ko: 'LLM', en: 'LLM' }
const NAI = { ko: 'NAI 생성 (비용)', en: 'NAI generation (cost)' }
const CODEX = { ko: 'Codex 생성 (비용)', en: 'Codex generation (cost)' }

/** What a node does that an account holding the workflow's public page could not necessarily do itself. */
const OPERATION_EFFECTS: Record<string, { ko: string; en: string }> = {
  'system.load_image_from_reference': LIBRARY,
  'system.load_prompt_from_reference': LIBRARY,
  'system.random_image_from_library': LIBRARY,
  'system.random_video_from_library': LIBRARY,
  'system.random_prompt_from_group': LIBRARY,
  'system.find_similar_images': LIBRARY,
  'system.generate_image_nai': NAI,
  'system.generate_image_codex': CODEX,
  'system.generate_image_api': { ko: '이미지 API 생성 (비용)', en: 'Image API generation (cost)' },
  'system.generate_with_chat_preset': CHAT_PRESET,
  'system.call_llm': LLM,
  'system.call_codex_message': LLM,
  'system.judge_text': LLM,
  'system.translate_text': LLM,
  'system.draft_appearance_tags': LLM,
  'system.chat_profile_reply': LLM,
  'system.api_request': { ko: '외부 주소 호출', en: 'Calls an outside address' },
  'system.post_to_chat_room': { ko: '채팅방 글쓰기', en: 'Writes to a chat room' },
  'system.post_to_board': { ko: '게시판 글쓰기', en: 'Writes to the board' },
  'system.wake_chat_room': { ko: '채팅방 깨우기', en: 'Wakes a chat room' },
}

/** What a workflow does on its maker's account and budget, each once, in graph order. */
export function listWorkflowEffects(modules: ModuleDefinitionRecord[]) {
  return [...new Set(modules.flatMap((module) => {
    const effect = module.engine_type === 'nai' ? NAI
      : module.engine_type === 'codex' ? CODEX
        : OPERATION_EFFECTS[getModuleOperationKey(module) ?? '']
    return effect ? [effect] : []
  }))]
}

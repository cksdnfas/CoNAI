import { findGraphNodeMeta, type GraphNodeEffect } from '@conai/shared'
import type { ModuleDefinitionRecord } from '@/lib/api-module-graph'

/** What a node does that an account holding the workflow's public page could not necessarily do itself. */
const EFFECT_LABELS: Record<GraphNodeEffect, { ko: string; en: string }> = {
  library: { ko: '라이브러리 읽기', en: 'Reads the library' },
  chat_profile: { ko: '캐릭터 읽기', en: 'Reads characters' },
  lorebook: { ko: '로어북 읽기', en: 'Reads lorebooks' },
  llm_preset: { ko: 'LLM 프리셋 읽기', en: 'Reads LLM presets' },
  server_status: { ko: '서버 상태 읽기', en: 'Reads server status' },
  llm: { ko: 'LLM', en: 'LLM' },
  nai: { ko: 'NAI 생성 (비용)', en: 'NAI generation (cost)' },
  codex: { ko: 'Codex 생성 (비용)', en: 'Codex generation (cost)' },
  image_api: { ko: '이미지 API 생성 (비용)', en: 'Image API generation (cost)' },
  comfyui: { ko: 'ComfyUI 생성', en: 'ComfyUI generation' },
  chat_preset: { ko: '채팅 프리셋 생성 (비용)', en: 'Chat preset generation (cost)' },
  custom_js: { ko: '사용자 코드 실행', en: 'Runs custom code' },
  outside_call: { ko: '외부 주소 호출', en: 'Calls an outside address' },
  chat_room_post: { ko: '채팅방 글쓰기', en: 'Writes to a chat room' },
  chat_room_wake: { ko: '채팅방 깨우기', en: 'Wakes a chat room' },
  board_post: { ko: '게시판 글쓰기', en: 'Writes to the board' },
  workflow: { ko: '다른 워크플로 실행', en: 'Runs another workflow' },
  library_group: { ko: '라이브러리 그룹에 넣기', en: 'Adds to library groups' },
}

/** What a workflow does on its maker's account and budget, each once, in graph order. */
export function listWorkflowEffects(modules: ModuleDefinitionRecord[]) {
  return [...new Set(modules.flatMap((module) => {
    const effect = findGraphNodeMeta(module)?.effect
    return effect ? [EFFECT_LABELS[effect]] : []
  }))]
}

/** A generation lane: reservations wait for room in it, and one run starts only a few such nodes at once. */
export type GraphNodeLane = 'novelai' | 'codex' | 'image_api' | 'comfyui'

/** Something a node does on its maker's account or budget; the publish settings list these. */
export type GraphNodeEffect =
  | 'library' | 'chat_profile' | 'lorebook' | 'llm_preset' | 'server_status'
  | 'llm' | 'nai' | 'codex' | 'image_api' | 'comfyui' | 'chat_preset' | 'custom_js'
  | 'outside_call' | 'chat_room_post' | 'chat_room_wake' | 'board_post' | 'workflow'
  | 'library_group'

export interface GraphNodeMeta {
  /** A new value on each run with the same inputs (a random pick, live status), so a partial rerun never reuses it. */
  volatile?: true
  /** `preset`: the lane of the chat generation preset the node runs. */
  lane?: GraphNodeLane | 'preset'
  effect?: GraphNodeEffect
  /** Input ports a guest on the public page may not set: whose resource a run uses, or where it reaches. */
  guestBlockedPorts?: readonly string[]
}

/**
 * Every kind of node: system nodes by operation key, the other engines by engine type. A built-in node without a row
 * fails backend/test/graph-node-meta.test.ts.
 */
export const GRAPH_NODE_META: Readonly<Record<string, GraphNodeMeta>> = {
  nai: { lane: 'novelai', effect: 'nai' },
  codex: { lane: 'codex', effect: 'codex' },
  comfyui: { lane: 'comfyui', effect: 'comfyui' },
  custom_js: { effect: 'custom_js' },

  'system.constant_text': {},
  'system.constant_prompt': {},
  'system.constant_json': {},
  'system.constant_image': {},
  'system.constant_video': {},
  'system.constant_audio': {},
  'system.constant_number': {},
  'system.constant_boolean': {},
  'system.merge_text': {},
  'system.random_text_choice': { volatile: true },
  'system.apply_wildcards': { volatile: true },
  'system.call_llm': { effect: 'llm', guestBlockedPorts: ['profile_id'] },
  'system.load_llm_preset': { effect: 'llm_preset' },
  'system.random_prompt_from_group': { volatile: true, effect: 'library' },
  'system.find_similar_images': { effect: 'library' },
  'system.load_prompt_from_reference': { effect: 'library', guestBlockedPorts: ['composite_hash', 'reference'] },
  'system.load_image_from_reference': { effect: 'library', guestBlockedPorts: ['composite_hash', 'reference'] },
  'system.load_character_setting': { effect: 'library', guestBlockedPorts: ['character_setting_id'] },
  'system.load_art_style': { effect: 'library', guestBlockedPorts: ['style_id'] },
  'system.random_image_from_library': { volatile: true, effect: 'library', guestBlockedPorts: ['library_group_id', 'search_tags', 'max_rating'] },
  'system.random_video_from_library': { volatile: true, effect: 'library', guestBlockedPorts: ['library_group_id', 'search_tags', 'max_rating'] },
  'system.library_search': { volatile: true, effect: 'library', guestBlockedPorts: ['search_tags', 'search_filter', 'max_rating'] },
  'system.group_images': { volatile: true, effect: 'library', guestBlockedPorts: ['library_group_id'] },
  'system.add_to_group': { effect: 'library_group', guestBlockedPorts: ['library_group_id'] },
  'system.call_codex_message': { effect: 'llm' },
  'system.generate_image_nai': { lane: 'novelai', effect: 'nai' },
  'system.generate_image_codex': { lane: 'codex', effect: 'codex' },
  'system.generate_image_api': { lane: 'image_api', effect: 'image_api' },
  'system.audio_order': { lane: 'comfyui', effect: 'comfyui', guestBlockedPorts: ['workflow_id'] },
  'system.audio_edit': {},
  'system.extract_tags_from_image': {},
  'system.final_result': { guestBlockedPorts: ['group_path'] },
  'system.workflow_stop': {},
  'system.logic_and': {},
  'system.logic_or': {},
  'system.logic_not': {},
  'system.logic_compare': {},
  'system.logic_text_match': {},
  'system.logic_value_presence': {},
  'system.logic_condition_select': {},
  'system.logic_if_branch': {},
  'system.logic_switch': {},
  'system.coalesce': {},
  'system.text_template': {},
  'system.json_build': {},
  'system.math': {},
  // A called workflow may do anything a workflow does, so its rows count as the strongest: fresh on every run, never picked by a guest.
  'system.workflow_call': { volatile: true, effect: 'workflow', guestBlockedPorts: ['workflow'] },
  'system.workflow_loop': { volatile: true, effect: 'workflow', guestBlockedPorts: ['workflow'] },
  'system.api_request': { effect: 'outside_call', guestBlockedPorts: ['url'] },
  'system.base64_encode': {},
  'system.base64_decode': {},
  'system.json_extract': {},
  'system.regex_text_transform': {},
  'system.extract_artist_from_image': {},
  'system.translate_text': { effect: 'llm', guestBlockedPorts: ['profile_id'] },
  'system.judge_text': { effect: 'llm' },
  'system.chat_profile_reply': { effect: 'llm', guestBlockedPorts: ['profile_id'] },
  'system.draft_appearance_tags': { effect: 'llm', guestBlockedPorts: ['profile_id'] },
  'system.load_chat_profile': { effect: 'chat_profile', guestBlockedPorts: ['profile_id'] },
  'system.generate_with_chat_preset': { lane: 'preset', effect: 'chat_preset', guestBlockedPorts: ['profile_id', 'character_setting_id'] },
  'system.search_lorebook': { effect: 'lorebook', guestBlockedPorts: ['lorebook_id', 'profile_id'] },
  'system.post_to_chat_room': { effect: 'chat_room_post', guestBlockedPorts: ['room_id'] },
  'system.wake_chat_room': { effect: 'chat_room_wake', guestBlockedPorts: ['room_id', 'profile_id'] },
  'system.post_to_board': { effect: 'board_post', guestBlockedPorts: ['category_id', 'profile_id'] },
  'system.read_runtime_status': { volatile: true, effect: 'server_status' },
  'system.video_frame': {},
  'system.image_resize': {},
  'system.video_trim': {},
  'system.video_concat': {},
  'system.ai_erase': {},
}

/** The row of a module; a module of an unknown kind has none. */
export function findGraphNodeMeta(module: {
  engine_type: string
  internal_fixed_values?: Record<string, unknown> | null
  template_defaults?: Record<string, unknown> | null
}): GraphNodeMeta | undefined {
  const fixedKey = module.internal_fixed_values?.operation_key
  const key = module.engine_type !== 'system' ? module.engine_type
    : typeof fixedKey === 'string' && fixedKey ? fixedKey : module.template_defaults?.operation_key
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(GRAPH_NODE_META, key) ? GRAPH_NODE_META[key] : undefined
}

import type { McpHttpScope, ChatExecutionContext, ChatPageSnapshot, FileWriteSource } from '@conai/shared';
import { currentChatPage } from '../services/codex-chat/chatPageState';
import type { AuthAccountType } from '../types/authAccount';
import { findExternalMcpTool, externalMcpTools } from '../services/externalMcp/externalMcpServers';
import { findPluginServerTool, pluginServerTools } from '../services/plugins/pluginServerTools';

/** Account that owns the jobs and history a request creates (set for Codex chat sessions). */
export interface McpRequester {
  accountId: number | null;
  accountType: AuthAccountType | null;
}

/** Who a file tool's write is recorded as (see FileStoreRevisions): the chat reply it ran in, or the MCP key's account. */
export function fileWriteSource(context: McpRequestContext): FileWriteSource {
  const accountId = context.requester?.accountId ?? null;
  const chat = context.chatContext;
  return chat ? { via: 'chat', accountId, threadId: chat.threadId, profileId: chat.profileId, ...(chat.replyId ? { replyId: chat.replyId } : {}) } : { via: 'mcp', accountId };
}

export interface McpRequestContext {
  /** Host-only read scope and evidence accumulator for one isolated research execution. */
  research?: import('../services/codex-chat/chatResearch').ChatResearchExecution;
  /** Internal native-tool bridge; prevents recursive plugin registration. */
  omitPluginTools?: boolean;
  /** A plugin window's server-resolved project; never accepted from model arguments. */
  workspace?: import('@conai/shared').WorkspaceBinding | null;
  /** A chat turn's server-resolved projects (its speaker's and its chat's); never accepted from model arguments. */
  workspaces?: import('@conai/shared').WorkspaceBinding[];
  chatContext?: ChatExecutionContext;
  /** Preserve the original public-page boundary when deferred work omits the page snapshot. */
  publicChatPage?: true;
  /** A plugin window's page (services/plugins/pluginPublicScope): a shared page lends its declared tools. Host-set only. */
  pluginPublicScope?: { pluginId: string; pageId: string; action?: string };
  scopes: McpHttpScope[];
  keyId?: string;
  keyName?: string;
  /**
   * HTTP MCP keys (no requester): the key's permission group, whose feature keys decide its tools as an account's
   * groups do (null: no group, so no tools). Undefined for every other caller.
   */
  keyGroup?: string | null;
  baseUrl?: string;
  requester?: McpRequester;
  /** `codex-chat` / `llm-chat`: an agent acting inside the app on a user's behalf. */
  source?: 'http' | 'stdio' | 'codex-chat' | 'llm-chat' | 'plugin';
  /** Chat profiles can narrow the tools further than the scopes (null/undefined: every tool the scopes allow). */
  toolAllowlist?: string[] | null;
  /**
   * Chat profiles with generation presets: each becomes a `generate_image` tool, and the free-form generation and
   * execution tools are withheld so the model draws only through the presets. Authorized reads stay available.
   */
  generationPresetIds?: number[];
  /** Server-issued snapshot; edited presets require a fresh bridge/session before execution. */
  generationPresetSnapshot?: string;
  /**
   * The content rating ceiling of the model behind this request (a rating tier id; null: none). Unset: derived
   * from the chat profile, if any (chatContentRating.ts).
   */
  contentRatingLimit?: number | null;
  /** false: a chat source lists every tool directly instead of behind open_tools / run_tool (the admin tool picker). */
  toolCatalog?: boolean;
  /** Direct names captured when a pi run starts. Only used to route newly available page tools. */
  fixedDirectTools?: ReadonlySet<string>;
  /** Internal API-chat callback; never accepted from HTTP input. */
  toolCatalogBudget?: () => number;
  /** Host-only, non-executable listing of the upcoming send; never populated by HTTP/model input. */
  composerPreview?: boolean;
  profilePreview?: boolean;
}

/** The tool name of the n-th generation preset a chat profile links (generate_image, generate_image_2, …). */
export function chatGenerationToolName(index: number) {
  return index === 0 ? 'generate_image' : `generate_image_${index + 1}`;
}

export function isChatGenerationTool(toolName: string) {
  return /^generate_image(_\d+)?$/.test(toolName);
}

/** Presets constrain generation, not authorized workflow discovery or diagnostics. */
export const GENERATION_PRESET_BLOCKED_TOOLS = new Set([
  'generate_nai', 'generate_comfyui', 'generate_comfyui_all_servers', 'submit_generation_job', 'execute_graph_workflow', 'build_refmod',
]);

export function isChatMcpSource(source: McpRequestContext['source']) {
  return source === 'codex-chat' || source === 'llm-chat';
}

/** Keep inline jobs from holding a chat reply open: 30s in chat, 120s elsewhere (60s requested by default). */
export function resolveMcpInlineWaitMs(source: McpRequestContext['source'], seconds: number | undefined): number {
  return Math.max(0, Math.min(seconds ?? 60, isChatMcpSource(source) ? 30 : 120)) * 1000;
}

/**
 * Withheld from chat agents: a chat reply must not block on a generation job (Codex jobs can run for minutes).
 * The job is linked to the reply at submission and the app attaches the result when it lands.
 */
export const CHAT_BLOCKED_TOOLS = new Set(['wait_generation_job', 'wait_audio_order', 'import_workflow_definition']);
/** A page grants a bounded input task; explicitly linked generation presets keep their independent grant. */
export const CHAT_PAGE_TOOLS = new Set(['get_current_page', 'page_fill', 'page_act', 'get_workflow_editor', 'list_workflow_modules', 'workflow_edit', 'read_page_data', 'propose_page_action']);
const WORKFLOW_EDITOR_TOOLS = new Set(['get_workflow_editor', 'list_workflow_modules', 'workflow_edit']);
const IMAGE_PAGE_TOOLS = new Set(['search_images', 'search_images_by_tags', 'search_images_by_meaning', 'find_similar_images', 'get_image_metadata', 'get_generation_history', 'get_generation_history_request', 'list_image_groups', 'get_image_groups', 'get_image_group', 'list_group_resources']);
const PROMPT_PAGE_TOOLS = new Set(['search_danbooru', 'get_danbooru_character', 'search_prompts', 'get_most_used_prompts', 'list_prompt_groups', 'get_prompt_group_structure', 'get_prompts_in_group', 'list_prompt_presets', 'search_wildcards', 'preview_random_prompt']);
const GENERATION_PAGE_TOOLS = new Set(['get_generation_job', 'get_generation_artifacts', 'get_generation_history', 'get_generation_history_request', 'get_generation_routing_options', 'list_workflows', 'get_workflow_details', 'list_comfyui_servers', 'list_comfy_refmods', 'list_graph_workflows', 'get_graph_workflow_details', 'get_graph_workflow_execution']);
const CHARACTER_PAGE_TOOLS = new Set(['list_character_library', 'get_character_setting', 'fill_character_appearance', 'propose_character_library']);

/**
 * Tools a connected page of one kind adds to the page tools: the sprite page works through its own engine tools, so
 * connecting it must not hide them. The audio page adds its workspace, review and comment tools. Without the page
 * they follow the profile grants through the catalog. The account's feature keys still apply to each call.
 */
export const CHAT_PAGE_KIND_TOOLS: Partial<Record<string, ReadonlySet<string>>> = {
  library: IMAGE_PAGE_TOOLS, image_detail: IMAGE_PAGE_TOOLS, metadata: IMAGE_PAGE_TOOLS, groups: IMAGE_PAGE_TOOLS,
  prompt_search: PROMPT_PAGE_TOOLS, presets: PROMPT_PAGE_TOOLS, wildcards: PROMPT_PAGE_TOOLS,
  files: new Set(['list_files', 'search_files', 'get_file_info', 'read_file_text', 'list_file_versions', 'read_file_version', 'view_images']),
  posts: new Set(['posts_categories', 'posts_search', 'posts_read', 'posts_tags', 'posts_revisions']),
  nai: GENERATION_PAGE_TOOLS,
  codex: new Set([...GENERATION_PAGE_TOOLS, 'get_codex_generation_options']),
  image_api: new Set([...GENERATION_PAGE_TOOLS, 'get_image_api_generation_options']),
  comfyui: GENERATION_PAGE_TOOLS, workflow_runner: GENERATION_PAGE_TOOLS,
  wallpaper: new Set(['list_wallpapers']),
  extension: new Set(['list_plugin_pages', 'run_plugin_action', 'get_plugin_action', 'cancel_plugin_action']),
  sprite: new Set(['get_video_info', 'get_sprite_job', 'extract_sprite_sheet', 'extract_sprite_sheets_batch', 'normalize_sprite_sheets', 'normalize_sprite_sources', 'create_sprite_animation', 'download_sprite_frames']),
  audio: new Set([
    'list_audio_projects', 'list_audio_groups', 'list_audio_candidates', 'get_audio_candidate', 'list_audio_group_comments',
    'create_audio_project', 'update_audio_project', 'create_audio_group', 'update_audio_group', 'move_audio_candidates', 'import_audio',
    'list_audio_folders', 'create_audio_folder', 'update_audio_folder',
    'set_audio_candidate_review', 'delete_audio_candidate', 'create_audio_group_comment', 'update_audio_group_comment', 'delete_audio_group_comment',
    'set_audio_group_comment_status', 'list_audio_workflows', 'order_audio', 'get_audio_order', 'cancel_audio_order', 'retry_audio_order_job',
    'edit_audio_candidate', 'delete_unselected_audio_candidates', 'cleanup_audio_project_unselected', 'export_audio_selected', 'get_audio_download', 'analyze_audio',
  ]),
};

export function currentMcpChatPage(context: McpRequestContext) {
  const page = context.chatContext?.page;
  return page && context.requester ? currentChatPage(context.requester, page) : page;
}

/** Navigation cannot shed the trust boundary of the screen this reply started on. */
export function isPublicChatPage(context: McpRequestContext, page = currentMcpChatPage(context)): boolean {
  return context.publicChatPage === true || context.chatContext?.page?.path.startsWith('/public/') === true || page?.path.startsWith('/public/') === true;
}

/** A public reply cannot use the page bridge as an alternate route into private data or actions. */
export function requirePublicChatPageTarget(context: McpRequestContext, page: ChatPageSnapshot, destination = page.path): ChatPageSnapshot {
  if (isPublicChatPage(context, page) && (!page.path.startsWith('/public/') || !destination.startsWith('/public/'))) {
    throw new Error('공개 페이지가 포함된 답변에서는 비공개 페이지를 조회·이동·편집할 수 없어. 비공개 화면에서 새 답변을 시작해줘.')
  }
  return page;
}

/** The art styles view of the character page (view=styles) registers resource ids `styles` and `style:<id>`. */
export function isArtStyleChatPage(page: Pick<ChatPageSnapshot, 'path' | 'kind' | 'resourceId'>) {
  return page.path === '/characters' && page.kind === 'page' && (page.resourceId === 'styles' || !!page.resourceId?.startsWith('style:'));
}

/** The RefMod view of the character page (view=refmods) registers resource ids `refmods` and `refmod:<id>`. */
export function isRefModChatPage(page: Pick<ChatPageSnapshot, 'path' | 'kind' | 'resourceId'>) {
  return page.path === '/characters' && page.kind === 'page' && (page.resourceId === 'refmods' || !!page.resourceId?.startsWith('refmod:'));
}

/** The styles and RefMod views work through their own screen operations; their tools stay in the catalog. */
export function chatPageDomainTools(page: ChatPageSnapshot): ReadonlySet<string> | undefined {
  if (isArtStyleChatPage(page) || isRefModChatPage(page)) return undefined;
  return page.path === '/characters' && page.kind === 'page' ? CHARACTER_PAGE_TOOLS : CHAT_PAGE_KIND_TOOLS[page.kind];
}

/** Only discriminators that change tool eligibility; selection and revision do not change schemas. */
export function chatPageToolSignature(page: ChatPageSnapshot | undefined): string {
  if (!page) return 'none';
  return JSON.stringify([page.path.startsWith('/public/') ? 'public' : 'private',
    page.kind === 'workflow' && !!page.workflow, [...(chatPageDomainTools(page) ?? [])].sort()]);
}

/**
 * The page discriminators that change a chat's direct tool list (domain tools sit behind the catalog): whether a page is
 * connected, public, and a workflow editor. Codex keys its process by this; the rest of the page needs only an MCP reload.
 */
export function chatPageSessionSignature(page: ChatPageSnapshot | undefined): string {
  if (!page) return 'none';
  return JSON.stringify([page.path.startsWith('/public/') ? 'public' : 'private', page.kind === 'workflow' && !!page.workflow]);
}

/** The same eligibility decides exposure, direct/catalog classification and execution. */
export function isConnectedChatPageTool(context: McpRequestContext, toolName: string, page = currentMcpChatPage(context)) {
  if (!isChatMcpSource(context.source) || context.chatContext?.kind !== 'direct' || !page) return false;
  if (WORKFLOW_EDITOR_TOOLS.has(toolName)) return page.kind === 'workflow' && !!page.workflow && !isPublicChatPage(context, page);
  if (CHAT_PAGE_TOOLS.has(toolName)) return true;
  return !isPublicChatPage(context, page)
    && !((context.generationPresetIds?.length ?? 0) > 0 && GENERATION_PRESET_BLOCKED_TOOLS.has(toolName))
    && Boolean(chatPageDomainTools(page)?.has(toolName));
}

/**
 * What a connected page opens whatever the profile's tool settings say, while its page assistant is on (the caller checks
 * the switch): the page tools and that screen's own tools. The account's rights still apply. Deleting tools run without a
 * review card, so they stay with the profile's delete scope.
 */
export function isAssistedPageTool(context: McpRequestContext, toolName: string, page = currentMcpChatPage(context)) {
  return isConnectedChatPageTool(context, toolName, page) && (CHAT_PAGE_TOOLS.has(toolName) || getMcpToolScope(toolName) !== 'delete');
}

/** Chat agents must not spend paid NovelAI multi-sample generations on their own; one image per request is free. */
export function assertChatNaiSampleCount(context: McpRequestContext, nSamples: unknown) {
  if ((isChatMcpSource(context.source) || context.source === 'plugin') && typeof nSamples === 'number' && nSamples > 1) {
    throw new Error('n_samples must be 1 in chat (2+ samples cost Anlas). Submit separate requests for more images.');
  }
}

export const ALL_MCP_HTTP_SCOPES: McpHttpScope[] = ['read', 'generate', 'organize', 'delete', 'backup', 'restore'];

const TOOL_SCOPES: Record<string, McpHttpScope> = {
  workspace_publish_resources: 'organize',
  list_group_resources: 'read',
  list_plugin_pages: 'read',
  list_plugin_drafts: 'configure',
  create_plugin_draft: 'configure',
  read_plugin_draft: 'configure',
  edit_plugin_draft: 'configure',
  prepare_plugin_install: 'configure',
  check_plugin_updates: 'configure',
  run_plugin_action: 'read',
  get_plugin_action: 'read',
  cancel_plugin_action: 'read',
  web_search: 'read',
  list_character_library: 'read',
  get_character_setting: 'read',
  fill_character_appearance: 'read',
  manage_character_folders: 'organize',
  propose_character_library: 'organize',
  list_art_styles: 'read',
  get_art_style: 'read',
  propose_art_style: 'organize',
  web_read: 'read',
  get_app_guide: 'read',
  get_current_page: 'read',
  page_fill: 'read',
  page_act: 'read',
  read_page_data: 'read',
  propose_page_action: 'read',
  get_workflow_editor: 'read',
  list_workflow_modules: 'read',
  workflow_edit: 'read',
  list_files: 'read',
  get_file_info: 'read',
  read_file_text: 'read',
  get_file_download: 'read',
  read_chat_attachment: 'read',
  search_files: 'read',
  list_file_versions: 'read',
  read_file_version: 'read',
  posts_categories: 'read',
  posts_search: 'read',
  posts_read: 'read',
  posts_create: 'organize',
  posts_update: 'organize',
  post_comment: 'organize',
  posts_tags: 'read',
  posts_revisions: 'read',
  posts_delete: 'organize',
  posts_restore_revision: 'organize',
  posts_assess: 'organize',
  posts_propose_knowledge: 'organize',
  post_comment_edit: 'organize',
  post_comment_delete: 'organize',
  post_comment_hide: 'organize',
  posts_category_create: 'organize',
  posts_category_update: 'organize',
  posts_category_delete: 'organize',
  list_emoticon_groups: 'read',
  list_emoticons: 'read',
  view_images: 'read',
  view_media_frames: 'read',
  set_emoticon_keywords: 'organize',
  set_emoticon_group: 'organize',
  list_wallpapers: 'read',
  set_live_wallpaper: 'organize',
  save_wallpaper_schedule: 'organize',
  create_file_folder: 'organize',
  write_text_file: 'organize',
  write_binary_file: 'organize',
  copy_library_media_to_files: 'organize',
  import_files_to_library: 'organize',
  agent_pc_pull_file: 'configure',
  agent_pc_push_file: 'configure',
  update_file_text: 'organize',
  edit_file_text: 'organize',
  rename_file: 'organize',
  move_files: 'organize',
  delete_files: 'delete',
  list_deleted_files: 'delete',
  restore_deleted_files: 'delete',
  restore_file_version: 'organize',
  list_workflows: 'read',
  list_comfyui_servers: 'read',
  list_comfy_refmods: 'read',
  list_refmod_entries: 'read',
  get_refmod_entry: 'read',
  save_refmod_entry: 'organize',
  adopt_refmod: 'organize',
  get_generation_routing_options: 'read',
  get_codex_generation_options: 'read',
  get_image_api_generation_options: 'read',
  get_generation_history_request: 'read',
  list_prompt_presets: 'read',
  get_workflow_details: 'read',
  check_comfy_workflow: 'read',
  list_graph_workflows: 'read',
  get_graph_workflow_details: 'read',
  get_graph_workflow_execution: 'read',
  list_chat_rooms: 'read',
  search_images: 'read',
  get_image_metadata: 'read',
  get_generation_history: 'read',
  search_images_by_tags: 'read',
  search_images_by_meaning: 'read',
  find_similar_images: 'read',
  list_image_groups: 'read',
  get_image_groups: 'read',
  get_image_group: 'read',
  get_prompt_group_structure: 'read',
  get_prompts_in_group: 'read',
  list_backups: 'read',
  search_danbooru: 'read',
  get_danbooru_character: 'read',
  search_prompts: 'read',
  get_most_used_prompts: 'read',
  list_prompt_groups: 'read',
  list_custom_dropdown_lists: 'read',
  search_custom_dropdown_items: 'read',
  search_wildcards: 'read',
  preview_random_prompt: 'read',
  get_generation_job: 'read',
  wait_generation_job: 'read',
  get_generation_artifacts: 'read',
  refresh_artifact_download: 'read',
  get_media_download: 'read',
  get_video_info: 'read',
  get_sprite_job: 'read',
  download_sprite_frames: 'read',
  extract_sprite_sheet: 'generate',
  extract_sprite_sheets_batch: 'generate',
  normalize_sprite_sheets: 'generate',
  normalize_sprite_sources: 'generate',
  create_sprite_animation: 'generate',
  resize_images: 'generate',
  save_video_frame: 'generate',
  crop_images: 'generate',
  convert_images: 'generate',
  clip_video: 'generate',
  join_videos: 'generate',
  get_media_edit_job: 'read',
  generate_comfyui: 'generate',
  generate_comfyui_all_servers: 'generate',
  generate_nai: 'generate',
  execute_graph_workflow: 'generate',
  cancel_graph_workflow_execution: 'generate',
  submit_generation_job: 'generate',
  build_refmod: 'generate',
  cancel_generation_job: 'generate',
  create_prompt_preset: 'organize',
  batch_create_groups: 'organize',
  resolve_image_group_path: 'organize',
  upload_image: 'organize',
  update_image_metadata: 'organize',
  tag_images: 'organize',
  delete_images: 'delete',
  restore_deleted_images: 'delete',
  add_images_to_group: 'organize',
  move_images_between_groups: 'organize',
  create_image_group: 'organize',
  update_image_group: 'organize',
  move_image_groups: 'organize',
  delete_image_groups: 'delete',
  run_group_auto_collect: 'organize',
  remove_images_from_group: 'organize',
  move_prompts_between_groups: 'organize',
  backup_prompt_data: 'backup',
  export_workflow_definition: 'backup',
  restore_prompt_data: 'restore',
  import_workflow_definition: 'restore',
  restore_deleted_workflow: 'restore',
  // Audio workspace, including user-requested review and comment changes.
  list_audio_projects: 'read',
  list_audio_groups: 'read',
  list_audio_candidates: 'read',
  get_audio_candidate: 'read',
  list_audio_group_comments: 'read',
  create_audio_project: 'organize',
  update_audio_project: 'organize',
  create_audio_group: 'organize',
  update_audio_group: 'organize',
  list_audio_folders: 'read',
  create_audio_folder: 'organize',
  update_audio_folder: 'organize',
  move_audio_candidates: 'organize',
  import_audio: 'organize',
  set_audio_group_comment_status: 'organize',
  set_audio_candidate_review: 'organize',
  delete_audio_candidate: 'delete',
  create_audio_group_comment: 'organize',
  update_audio_group_comment: 'organize',
  delete_audio_group_comment: 'delete',
  edit_audio_candidate: 'organize',
  delete_unselected_audio_candidates: 'delete',
  cleanup_audio_project_unselected: 'delete',
  // Whole effect / folder / project deletes require the general organize grant.
  delete_audio_group: 'delete',
  delete_audio_folder: 'delete',
  delete_audio_project: 'delete',
  export_audio_selected: 'organize',
  get_audio_download: 'read',
  analyze_audio: 'read',
  list_audio_workflows: 'read',
  get_audio_order: 'read',
  order_audio: 'generate',
  wait_audio_order: 'generate',
  cancel_audio_order: 'generate',
  retry_audio_order_job: 'generate',
  // Chat-only: HTTP keys never hold `configure` (admin chat accounts only), and propose_* only shows a card a person saves.
  get_chat_setup_guide: 'configure',
  list_chat_profiles: 'configure',
  manage_chat_profile_folders: 'configure',
  get_chat_profile: 'configure',
  list_display_blocks: 'configure',
  get_display_block: 'configure',
  propose_display_block: 'configure',
  list_chat_skills: 'configure',
  get_chat_skill: 'configure',
  propose_skill: 'configure',
  propose_chat_profile: 'configure',
  propose_profile_update: 'configure',
  propose_profile_assets: 'configure',
  get_asset_batch: 'configure',
  // Review cards and reads for saved prompts and automation; applying rechecks the matching screen action's permission.
  propose_prompt_resource: 'organize',
  list_workflow_schedules: 'read',
  list_chat_routines: 'configure',
  propose_automation: 'organize',
};

/**
 * Tools over the caller's own chat (its room, its history, its attached lorebooks), offered to chat agents in a chat
 * regardless of scopes; not CoNAI actions, so they do not bring the app tool guidance along.
 */
export const CHAT_ROOM_TOOLS = new Set(['read_chat_attachment', 'call_agent', 'chat_reply_to', 'room_call_member', 'room_history_search', 'room_history_read', 'read_lore_file', 'save_lore', 'edit_lore_file', 'linked_list', 'linked_search', 'linked_read', 'linked_view', 'linked_write', 'linked_edit', 'use_skill', 'task_propose', 'task_status', 'task_update', 'task_wait', 'task_finish', 'get_proposal_status', 'offer_choices']);

/**
 * The room tools only a group room offers. A direct chat keeps chat_reply_to (it quotes an earlier message of the
 * chat, see offersChatReplyTo), the lorebook tools and the history tools (its own history, and that of the chats
 * sharing its knowledge: see chatHistorySearch).
 */
export const GROUP_ONLY_CHAT_TOOLS = new Set(['room_call_member']);

/**
 * Tools every chat whose model sees images has, whatever the profile's scopes and tool list and the account's chat
 * scopes (the vision switch still applies: isVisionTool). What they open is checked item by item instead: library media
 * needs content.read, a stored file its owner.
 */
export const CHAT_VISION_BUILTIN_TOOLS = new Set(['view_media_frames']);

/**
 * The chat's own settings (linked lorebooks, record book, linked files, minutes) and how its features work: offered in
 * every chat regardless of scopes like the room tools. A chat whose tool catalog exists keeps them in it (under `chat`),
 * since they matter only when the person asks; without a catalog (too few app tools) they are listed directly.
 * The input card (`show_form`) sits with them for the same reason: its catalog text is read only when a form is wanted.
 */
export const CHAT_SETTINGS_TOOLS = new Set(['get_chat_settings', 'propose_chat_settings', 'show_form']);

/** The chat's own tools, which do not count as the profile having tools (no tool guidance, no tool budget). */
export function isChatOwnTool(toolName: string) {
  return CHAT_ROOM_TOOLS.has(toolName) || CHAT_VISION_BUILTIN_TOOLS.has(toolName) || CHAT_SETTINGS_TOOLS.has(toolName);
}

export function getMcpToolScope(toolName: string): McpHttpScope | null {
  if (isChatGenerationTool(toolName)) return 'generate';
  // An external MCP server's tools take the scope its administrator gave it, a plugin's the scope its module gave.
  return TOOL_SCOPES[toolName] ?? findExternalMcpTool(toolName)?.scope ?? findPluginServerTool(toolName)?.scope ?? null;
}

/** The native tools that have a scope. */
export function nativeMcpToolNames(): string[] {
  return Object.keys(TOOL_SCOPES);
}

/** Enumerate registered names without loading schemas, for an exact run-local grant union. */
export function mcpToolNames(): string[] {
  return [...Object.keys(TOOL_SCOPES), ...externalMcpTools().map(tool => tool.name), ...pluginServerTools().map(tool => tool.name)];
}

export function isMcpToolAllowed(toolName: string, scopes: readonly McpHttpScope[]): boolean {
  const requiredScope = TOOL_SCOPES[toolName] ?? findExternalMcpTool(toolName)?.scope ?? findPluginServerTool(toolName)?.scope;
  return requiredScope !== undefined && scopes.includes(requiredScope);
}

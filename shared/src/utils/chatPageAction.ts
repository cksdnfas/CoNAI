import { pageSettingsScopes } from '../constants/pageSettings'
import { scopeRequirement, type ContentRight } from '../constants/permissions'
import type { McpHttpScope } from '../types/settings'
import type { ChatPageAction, ChatPageActionProposal, ChatPageData, ChatPageSchema } from '../types/chatPageAction'
import type { ChatPageSnapshot } from '../types/chatPage'
import { requireChatPageTarget } from './chatPage'

// Node schemas include nested properties/enums inside a page collection; schema recursion stays capped at eight.
export const CHAT_PAGE_ACTION_LIMITS = { bytes: 320000, text: 200000, depth: 20, array: 512 } as const
function own(value: object, key: PropertyKey) { return Object.prototype.hasOwnProperty.call(value, key) }
const privateKey = /password|secret|credential|api[ _-]?key|authorization|bearer|token|headers|비밀번호|인증키/i
export function isPrivateChatPageKey(key: string) {
  // These exact profile settings are model token counts, not authentication tokens.
  // Keep the exception narrow so credential names and nested keys still receive the normal checks.
  if (key === 'maxTokens' || key === 'contextTokens' || key === 'reasoningBudgetTokens') return false
  return privateKey.test(key) || ['__proto__', 'prototype', 'constructor', 'dataUrl', 'base64', 'encoded'].includes(key)
}

/** Copy only bounded JSON. Media and protected settings stay in the native page, outside model context. */
export function copyChatPageData(value: unknown, depth = 0): ChatPageData {
  if (depth > CHAT_PAGE_ACTION_LIMITS.depth) throw new Error('페이지 데이터가 너무 깊어.')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length <= CHAT_PAGE_ACTION_LIMITS.text && !/^data:/i.test(value.trim())) return value
  if (Array.isArray(value) && value.length <= CHAT_PAGE_ACTION_LIMITS.array) return value.map((item) => copyChatPageData(item, depth + 1))
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).length <= 512) {
    // Like JSON, a key whose value is undefined is left out rather than rejected.
    return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => {
      if (isPrivateChatPageKey(key)) throw new Error(`보호된 페이지 항목이야: ${key}`)
      return [key, copyChatPageData(item, depth + 1)]
    }))
  }
  throw new Error('지원하지 않는 페이지 데이터야.')
}

export function normalizeChatPageSchema(input: unknown, depth = 0): ChatPageSchema {
  const raw = input as ChatPageSchema
  if (!raw || depth > 8 || !['string', 'number', 'boolean', 'object', 'array'].includes(raw.type)) throw new Error('작업 입력 정의가 올바르지 않아.')
  const schema: ChatPageSchema = { type: raw.type }
  if (raw.description !== undefined) { if (typeof raw.description !== 'string') throw new Error('작업 설명이 올바르지 않아.'); schema.description = raw.description }
  for (const key of ['minimum', 'maximum', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (raw[key] !== undefined) { if (!Number.isFinite(raw[key]) || (key !== 'minimum' && key !== 'maximum' && raw[key]! < 0)) throw new Error('작업 입력 범위가 올바르지 않아.'); schema[key] = raw[key] }
  }
  if (raw.integer) schema.integer = true
  if (raw.enum) { if (!Array.isArray(raw.enum) || !raw.enum.length || raw.enum.length > 512 || raw.enum.some((item) => typeof item !== raw.type || (typeof item !== 'string' && typeof item !== 'number') || (typeof item === 'number' && !Number.isFinite(item)))) throw new Error('작업 선택 목록이 올바르지 않아.'); schema.enum = [...raw.enum] }
  if (raw.type === 'object') {
    if (!raw.properties || Object.keys(raw.properties).length > 100) throw new Error('작업 필드 정의가 올바르지 않아.')
    schema.properties = Object.fromEntries(Object.entries(raw.properties).map(([key, item]) => { if (isPrivateChatPageKey(key)) throw new Error(`보호된 작업 필드야: ${key}`); return [key, normalizeChatPageSchema(item, depth + 1)] }))
    schema.required = raw.required ?? []
    if (!Array.isArray(schema.required) || schema.required.some((key) => !own(schema.properties!, key))) throw new Error('필수 작업 필드가 올바르지 않아.')
  }
  if (raw.type === 'array') schema.items = normalizeChatPageSchema(raw.items, depth + 1)
  return schema
}

/** What the schema accepts at a path, for failure messages. Read from the schema itself and never from the rejected value. */
function acceptedChatPageInput(schema: ChatPageSchema) {
  // A shortened screen shows no choices, so this message is where the model reads them: whole up to 3000 characters (the
  // navigation destinations fit), a longer list (the hashes of the images a screen lists) by its first values.
  if (schema.enum) {
    let length = 0
    const shown = schema.enum.filter((value) => (length += String(value).length + 2) <= 3000)
    return `가능한 값: ${shown.join(', ')}${schema.enum.length > shown.length ? ` 외 ${schema.enum.length - shown.length}개` : ''}.`
  }
  if (schema.type === 'boolean') return '가능한 입력: true 또는 false.'
  if (schema.type === 'object') return '가능한 입력: 객체 또는 그 JSON 문자열.'
  if (schema.type === 'array') return `가능한 입력: 항목 ${schema.minItems ?? 0}개 이상 ${Math.min(schema.maxItems ?? 512, 512)}개 이하의 배열 또는 그 JSON 문자열.`
  if (schema.type === 'string') return `가능한 입력: ${Math.min(schema.maxLength ?? 8000, CHAT_PAGE_ACTION_LIMITS.text)}자 이하의 문자열.`
  const range = [schema.minimum !== undefined && `${schema.minimum} 이상`, schema.maximum !== undefined && `${schema.maximum} 이하`].filter(Boolean).join(' ')
  return `가능한 입력: ${range ? `${range}의 ` : ''}${schema.integer ? '정수' : '숫자'}.`
}

export function validateChatPageArguments(schema: ChatPageSchema, input: unknown, path = 'arguments'): ChatPageData {
  let value = input
  // Local models sometimes serialize a structured argument as JSON. Only decode where the schema requires it.
  if ((schema.type === 'object' || schema.type === 'array') && typeof value === 'string') { try { value = JSON.parse(value) } catch { throw new Error(`${path}: JSON 입력이 필요해. ${acceptedChatPageInput(schema)}`) } }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${path}: 객체가 필요해.`)
    const entries = Object.entries(value)
    const properties = schema.properties ?? {}
    const unregistered = entries.map(([key]) => key).filter((key) => !own(properties, key))
    const missing = (schema.required ?? []).filter((key) => !own(value as object, key))
    if (unregistered.length || missing.length) throw new Error(`${path}: 등록된 필드와 필수 입력을 확인해줘.${unregistered.length ? ` 없는 필드: ${unregistered.join(', ')}.` : ''}${missing.length ? ` 빠진 필수 입력: ${missing.join(', ')}.` : ''} 가능한 필드: ${Object.keys(properties).join(', ') || '없음'}.`)
    return Object.fromEntries(entries.map(([key, item]) => [key, validateChatPageArguments(schema.properties![key], item, `${path}.${key}`)]))
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value) || value.length < (schema.minItems ?? 0) || value.length > Math.min(schema.maxItems ?? 512, 512)) throw new Error(`${path}: 항목 개수가 올바르지 않아. ${acceptedChatPageInput(schema)}`)
    return value.map((item, index) => validateChatPageArguments(schema.items!, item, `${path}[${index}]`))
  }
  if (typeof value !== schema.type || (schema.type === 'string' && (value as string).length > Math.min(schema.maxLength ?? 8000, CHAT_PAGE_ACTION_LIMITS.text)) || (schema.type === 'number' && (!Number.isFinite(value) || (schema.integer && !Number.isSafeInteger(value)) || (schema.minimum !== undefined && (value as number) < schema.minimum) || (schema.maximum !== undefined && (value as number) > schema.maximum))) || (schema.enum && !schema.enum.includes(value as string | number))) throw new Error(`${path}: 입력 형식이나 허용 범위를 확인해줘. ${acceptedChatPageInput(schema)}`)
  return copyChatPageData(value)
}

/** IDs and route bindings are maintained by the app; snapshots cannot grant arbitrary native actions. */
const nativeActionScopes = {
  'plugin_author.open': 'configure', 'plugin_author.create': 'configure', 'plugin_author.file': 'configure', 'plugin_author.edit': 'configure',
  'plugin_author.save': 'configure', 'plugin_author.review': 'configure', 'plugin_author.install': 'configure', 'plugin_author.export': 'configure', 'plugin_author.refresh': 'configure',
  'plugin_author.write': 'configure', 'plugin_author.at': 'configure',
  // Plugin management's Git sources (administrator routes): check and review install nothing; install is a review card.
  'plugin_source.check': 'configure', 'plugin_source.review': 'configure', 'plugin_source.install': 'configure',
  // Retrying the startup sync of official packages replaces plugin code, so it is a review card.
  'plugin_bundled.sync': 'configure',
  'workspace.open': 'read', 'workspace.search': 'read', 'workspace.new': 'organize', 'workspace.create': 'organize', 'workspace.mkdir': 'organize',
  // Hands an item in view to another page's form or draft (chatItemTargetPath); it never generates.
  'page.send_item': 'read',
  'page.navigate': null, 'page.refresh': null, 'page.settings_open': null, 'page_settings.save': 'configure', 'page_settings.select': null, 'page_settings.close': null,
  'prompt.create': 'organize', 'prompt.update': 'organize', 'prompt.delete': 'delete', 'prompt.select': 'read',
  'prompt.search': 'read', 'prompt.group': 'read', 'prompt.page': 'read',
  'preset.create': 'organize', 'preset.update': 'organize', 'preset.delete': 'delete', 'preset.select': 'read', 'preset.draft': 'read', 'preset.insert': 'read',
  'wildcard.create': 'organize', 'wildcard.update': 'organize', 'wildcard.delete': 'delete', 'wildcard.select': 'read', 'wildcard.draft': 'read',
  // Character library (/characters): folder and setting navigation, the open editor's draft, and review-card saves/deletes.
  'character.open_folder': 'read', 'character.search': 'read', 'character.open_setting': 'read',
  'character.new_setting': 'organize', 'character.draft': 'organize', 'character.save': 'organize', 'character.delete': 'delete',
  'character.folder_create': 'organize', 'character.folder_rename': 'organize', 'character.folder_move': 'organize',
  'character.filter': 'read', 'character.fill': 'organize', 'character.favorite': 'organize',
  'character.editor_tab': 'read',
  'character.references_add': 'organize', 'character.reference_category': 'organize', 'character.reference_remove': 'organize', 'character.reference_set': 'organize',
  'character.category_add': 'organize', 'character.category_rename': 'organize', 'character.category_remove': 'organize',
  'character.bulk_move': 'organize', 'character.bulk_delete': 'delete',
  'character.catalog_search': 'read', 'character.catalog_import': 'organize',
  // The scrolled lists' next batch (library and catalog).
  'character.load_more': 'read', 'character.catalog_load_more': 'read',
  // Art styles (/characters?view=styles): list view, the open style's draft, favorites, and review-card create/save/delete.
  'art_style.filter': 'read', 'art_style.load_more': 'read', 'art_style.open': 'read', 'art_style.close': 'read',
  'art_style.draft': 'organize', 'art_style.images': 'organize', 'art_style.favorite': 'organize',
  'art_style.create': 'organize', 'art_style.save': 'organize', 'art_style.delete': 'delete',
  // RefMod entries (/characters?view=refmods): list view and server status, the open entry's draft (its form fields go through
  // page_fill, comfy.node and media.attach/media.clear like the ComfyUI page), favorites and 등록 at once, review-card create/save/delete/build.
  'refmod.filter': 'read', 'refmod.load_more': 'read', 'refmod.server': 'read', 'refmod.open': 'read', 'refmod.close': 'read',
  'refmod.draft': 'organize', 'refmod.favorite': 'organize', 'refmod.adopt': 'organize',
  'refmod.create': 'organize', 'refmod.save': 'organize', 'refmod.delete': 'delete', 'refmod.build': 'generate',
  'comfy.select': 'read', 'comfy.refresh': 'read', 'comfy.open_create': 'organize', 'comfy.open_edit': 'organize',
  'comfy.author': 'read', 'comfy.save': 'organize', 'comfy.register': 'organize', 'comfy.node': null,
  // The server check uses the editor's own check route (content.edit); suggested fields only mark inputs in the draft.
  'comfy.check': 'organize', 'comfy.suggest_fields': 'read',
  'media.attach': null, 'media.clear': null,
  'nai.characters': null, 'nai.references': null,
  'nai.generate': 'generate', 'codex.generate': 'generate', 'imageapi.generate': 'generate', 'comfy.generate': 'generate',
  'generation.history_load': 'read',
  'workflow.select': 'read', 'workflow.save': 'organize',
  // Workflow runs and autoruns (예약): each applied card calls the same route as its button, as the person.
  'workflow.run': 'generate', 'workflow.schedule_save': 'organize', 'workflow.schedule_pause': 'generate',
  'workflow.schedule_resume': 'generate', 'workflow.schedule_run_now': 'generate', 'workflow.schedule_delete': 'delete',
  'workflow.run_cancel': 'generate',
  'group.select': 'read', 'group.create': 'organize', 'group.update': 'organize', 'group.auto_collect': 'organize',
  'group.move': 'organize', 'group.delete': 'delete',
  'group.source': 'read', 'group.select_images': 'read', 'group.add_images': 'organize',
  'group.remove_images': 'organize', 'group.move_images': 'organize', 'group.delete_images': 'delete', 'group.auto_collect_all': 'organize', 'group.rebuild_folders': 'organize',
  // Chat profile editor (settings › chat). Saving goes through the editor's own admin-only API.
  'profile.open_create': null, 'profile.open_edit': null, 'profile.copy': 'configure', 'profile.section': null, 'profile.draft': null, 'profile.save': 'configure', 'profile.assets': 'generate',
  'profile.open_folder': null, 'profile.search': null, 'profile.folder_create': 'configure', 'profile.folder_rename': 'configure',
  'profile.folder_move': 'configure', 'profile.folder_delete': 'configure', 'profile.move': 'configure', 'profile.reorder': 'configure',
  // Saves the profile's own appearance into the character library (new setting, or over its detached origin).
  'profile.character_save': 'organize',
  // Generation pages: copy a character library setting's tags (and reference image) into the form.
  'character_setting.insert': 'read',
  // Generation pages: copy an art style's prompts (and, when asked, its images) into the form.
  'art_style.insert': 'read',
  'library.search': 'read', 'library.history': 'read', 'library.open': 'read', 'library.select': 'read', 'library.hide_groups': 'read',
  'library.filters': 'read', 'library.assign_group': 'organize', 'library.delete': 'delete', 'files.open': 'read', 'files.preview': 'read',
  // File store: names and moves run directly; deletes, restores and document saves use review cards.
  'files.select': 'read', 'files.new_folder': 'organize', 'files.rename': 'organize', 'files.move': 'organize', 'files.new_document': 'organize', 'files.edit_document': 'organize',
  'files.name_save': 'organize', 'files.move_save': 'organize', 'files.delete': 'delete', 'files.restore': 'delete', 'files.restore_version': 'organize',
  'files.doc_at': 'read', 'files.doc_edit': 'organize', 'files.doc_append': 'organize', 'files.doc_save': 'organize',
  // Chat › 자원 editors (lorebooks, generation presets, judge presets, blocks, tool presets, skills). Saving uses each editor's own admin API.
  'resource.open': null, 'resource.save': 'configure', 'lorebook.entries': null, 'block.fields': null, 'skill.sections': null,
  'chat.open': null, 'chat.prepare': null, 'chat.rename': null, 'chat.pin': null, 'chat.archive': null, 'chat.delete': null,
  'plugins.open': null,
  // Switching a plugin on/off and removing one use the administrator routes; both are review cards never auto-approved.
  'plugins.toggle': 'configure', 'plugins.remove': 'configure',
  'audio.open': 'read', 'audio.filter': 'read', 'audio.select': 'read',
  'audio.library_workspace': 'read', 'audio.library_open': 'read', 'audio.library_preview': 'read', 'audio.library_select': 'read',
  'audio.library_rename': 'organize', 'audio.library_name_save': 'organize', 'audio.library_move': 'organize', 'audio.library_move_save': 'organize',
  'audio.library_mount': 'organize', 'audio.library_unmount': 'organize', 'audio.library_delete': 'delete',
  'sprite.select': null,
  // Sprite tabs: list and form edits are drafts; runs that save to the library are review cards.
  'sprite.add_videos': null, 'sprite.remove_videos': null, 'sprite.preview': 'read', 'sprite.run': 'generate', 'sprite.stop': 'generate', 'sprite.download_zip': 'read',
  'sprite.add_sheets': null, 'sprite.remove_sheets': null, 'sprite.sheet': null, 'sprite.download': 'read',
  'sprite.add_sources': null, 'sprite.remove_sources': null,
  'audio.workspace': 'read', 'audio.tasks': 'read', 'audio.choose_tasks': 'read', 'audio.listen': 'read', 'audio.queue_take': 'read',
  'audio.history': 'read', 'audio.load_order': 'read', 'audio.add_tasks': 'organize', 'audio.move_tasks': 'organize',
  'audio.project': 'read', 'audio.search': 'read', 'audio.generate': 'generate',
  // Review, group comments, edits (a new take) and a take's export call the page's own audio routes; each is a review card.
  'audio.review_candidate': 'organize', 'audio.comment': 'organize', 'audio.edit_candidate': 'organize', 'audio.export': 'read',
  // Upload page: re-reading, converting and downloading stay on screen; adding to the library is a review card.
  'upload.reextract': null, 'upload.convert': null, 'upload.download': null, 'upload.library': 'organize',
  // Posts board: the editor and the comment box save through the board's own routes.
  'posts.open': 'read', 'posts.category': 'read', 'posts.tag': 'read', 'posts.back': 'read',
  'posts.new': 'organize', 'posts.edit': 'organize', 'posts.save': 'organize', 'posts.comment': 'organize',
  'posts.layout': 'read', 'posts.filter': 'read', 'posts.body_at': 'read', 'posts.body_edit': 'organize',
  'posts.comments_more': 'read', 'posts.comments_at': 'read',
  'posts.delete': 'organize', 'posts.restore_revision': 'organize', 'posts.comment_update': 'organize', 'posts.comment_delete': 'organize', 'posts.bot_cancel': 'read',
  // Administrators only (the routes check the role; the page offers them only to administrators).
  'posts.comment_hide': 'configure', 'posts.category_create': 'configure', 'posts.category_update': 'configure', 'posts.category_delete': 'configure',
  'wallpaper.select': null, 'wallpaper.open_preset': null, 'wallpaper.add_widget': null, 'wallpaper.save': 'configure',
  // Wallpaper editor: draft edits stay in this browser's draft; presets, the schedule and runtime keys save through admin-only routes.
  'wallpaper.update_widget': null, 'wallpaper.arrange': null, 'wallpaper.apply_template': null, 'wallpaper.set_look': null, 'wallpaper.set_canvas': null,
  'wallpaper.history': null, 'wallpaper.open_dialog': null,
  'wallpaper.delete_preset': 'configure', 'wallpaper.save_schedule': 'configure', 'wallpaper.issue_key': 'configure', 'wallpaper.revoke_key': 'configure',
  'metadata.save': 'organize',
  'image_detail.open_metadata': 'read', 'image_detail.step': 'read', 'image_detail.similar': 'read',
  'image_detail.edit': 'organize', 'image_detail.sprite': 'organize', 'image_detail.assign_group': 'organize', 'image_detail.delete': 'delete',
  // Full-screen image editor (an overlay on any page that opens it). Edits stay in the browser's canvas; saving runs the
  // opener's own save path (library upload or the generation form), whose routes check their permissions.
  'image_editor.tool': null, 'image_editor.layer_select': null, 'image_editor.brush': null, 'image_editor.layer': null,
  'image_editor.crop': null, 'image_editor.crop_apply': null, 'image_editor.history': null, 'image_editor.transform': null,
  'image_editor.selection': null, 'image_editor.mask': null, 'image_editor.save': null,
  // Settings tabs (an administrator's page). Every change saves through that tab's own admin API, so each is a review card.
  'settings.save': 'configure', 'settings.ai_runtime': 'configure', 'settings.ai_runtime_check': null, 'settings.kaloscope_requeue': 'configure', 'settings.rating_tier_add': 'configure',
  'settings.mcp_http': 'configure', 'settings.maintenance': 'configure', 'settings.folder': 'configure',
  'settings.chat_options': 'configure', 'settings.default_model': 'configure', 'settings.default_judge': 'configure', 'settings.llm_preset': 'configure', 'settings.mcp_server': 'configure', 'settings.mcp_server_draft': null,
  'settings.usage_period': null, 'settings.judge_filter': null,
  'settings.content_topic': 'configure',
  'settings.user_profile': null, 'settings.flag': null, 'settings.routine': 'configure', 'settings.routine_page': 'configure', 'settings.automation_switch': 'configure',
} satisfies Record<string, McpHttpScope | null>
/** Native adapters can only declare IDs present in the shared permission contract. */
export type NativeChatPageActionId = keyof typeof nativeActionScopes
/** The tool scope each native action needs (null: none). The account needs scopeRequirement(scope); a chat profile needs the scope. */
export const CHAT_PAGE_ACTION_SCOPES: Readonly<Record<string, McpHttpScope | null>> = nativeActionScopes
export function chatPageActionScope(actionId: string): McpHttpScope | null {
  return own(CHAT_PAGE_ACTION_SCOPES, actionId) ? CHAT_PAGE_ACTION_SCOPES[actionId] : null
}
/** Posts and comments the person writes are their own: the profile still needs the scope, the account only sign-in. */
const OWN_CONTENT_ACTIONS = new Set(['posts.new', 'posts.edit', 'posts.save', 'posts.body_edit', 'posts.delete', 'posts.restore_revision', 'posts.comment', 'posts.comment_update', 'posts.comment_delete'])
/** What the account needs for a native action (null: nothing beyond the page). */
export function chatPageActionRequirement(actionId: string): ContentRight | 'signedIn' | 'admin' | null {
  const scope = chatPageActionScope(actionId)
  return scope === null ? null : OWN_CONTENT_ACTIONS.has(actionId) ? 'signedIn' : scopeRequirement(scope)
}
/**
 * Native action tiers are fixed here; installed plugins declare their own tiers in the manifest:
 * - view: moves or opens something (navigation, tabs, selection, opening an editor). Runs right away.
 * - draft: changes inputs on screen without saving. Runs right away; the person can undo it.
 * - direct: executes immediately, checked against the current screen; no review card or draft undo.
 * - commit: saves, registers or otherwise decides. Always a review card the person applies.
 */
export type ChatPageActionTier = 'view' | 'draft' | 'direct' | 'commit'
/** Native operations that run without a review card. */
const DIRECT_ACTIONS = new Set(['files.name_save', 'files.move_save', 'sprite.stop', 'workflow.run_cancel', 'posts.bot_cancel', 'chat.rename', 'chat.pin', 'chat.archive'])
const COMMIT_ACTIONS = new Set(['page_settings.save', 'prompt.create', 'prompt.update', 'preset.create', 'preset.update', 'wildcard.create', 'wildcard.update', 'comfy.save', 'comfy.register', 'group.create', 'group.update', 'group.auto_collect', 'group.move', 'group.delete', 'profile.save', 'profile.assets', 'resource.save', 'wallpaper.save', 'metadata.save', 'posts.save', 'posts.comment', 'workflow.run', 'workflow.schedule_save', 'workflow.schedule_pause', 'workflow.schedule_resume', 'workflow.schedule_run_now', 'workflow.schedule_delete', 'sprite.run', 'audio.add_tasks', 'audio.move_tasks', 'audio.generate', 'audio.review_candidate', 'audio.comment', 'audio.edit_candidate', 'audio.export', 'plugins.toggle', 'plugins.remove', 'upload.library', 'posts.delete', 'posts.restore_revision', 'posts.comment_update', 'posts.comment_delete', 'posts.comment_hide', 'posts.category_create', 'posts.category_update', 'posts.category_delete', 'files.delete', 'files.restore', 'files.restore_version', 'files.doc_save', 'settings.save', 'settings.ai_runtime', 'settings.kaloscope_requeue', 'settings.mcp_http', 'settings.maintenance', 'settings.chat_options', 'settings.default_model', 'settings.default_judge', 'settings.llm_preset', 'settings.mcp_server', 'settings.user_profile', 'settings.flag', 'settings.routine', 'settings.automation_switch', 'wallpaper.delete_preset', 'wallpaper.save_schedule', 'wallpaper.issue_key', 'wallpaper.revoke_key'])
const VIEW_ACTIONS = new Set(['page.send_item', 'page.settings_open', 'page_settings.select', 'page_settings.close', 'page.navigate', 'page.refresh', 'prompt.select', 'preset.select', 'wildcard.select', 'comfy.select', 'comfy.refresh', 'comfy.open_create', 'comfy.open_edit', 'workflow.select', 'group.select', 'profile.open_create', 'profile.open_edit', 'profile.section', 'library.search', 'library.history', 'library.open', 'library.select', 'files.open', 'files.preview', 'comfy.check', 'profile.copy', 'resource.open', 'chat.open', 'chat.prepare', 'audio.workspace', 'audio.tasks', 'audio.choose_tasks', 'audio.history', 'audio.load_order', 'audio.listen', 'audio.queue_take', 'audio.open', 'audio.filter', 'audio.select', 'sprite.select', 'wallpaper.select', 'wallpaper.open_preset', 'posts.open', 'posts.category', 'posts.tag', 'posts.back', 'posts.new', 'posts.edit', 'audio.project', 'audio.search', 'sprite.download_zip', 'upload.download', 'posts.layout', 'posts.filter', 'posts.body_at', 'files.select', 'files.new_folder', 'files.rename', 'files.move', 'files.new_document', 'files.edit_document', 'files.doc_at', 'settings.ai_runtime_check', 'settings.usage_period', 'settings.judge_filter', 'wallpaper.open_dialog'])
/** View operations that stay inside the open editor, so unsaved changes there do not block them. */
const IN_PLACE_VIEW_ACTIONS = new Set(['page.settings_open', 'comfy.check', 'profile.section', 'library.select', 'resource.open', 'audio.filter', 'audio.select', 'sprite.select', 'wallpaper.select', 'audio.search', 'sprite.download_zip', 'upload.download', 'posts.layout', 'posts.body_at', 'files.select', 'files.new_folder', 'files.rename', 'files.move', 'files.doc_at', 'settings.ai_runtime_check', 'settings.usage_period', 'settings.judge_filter', 'wallpaper.open_dialog'])
COMMIT_ACTIONS.add('workspace.create')
VIEW_ACTIONS.add('settings.routine_page')
IN_PLACE_VIEW_ACTIONS.add('settings.routine_page')
for (const id of ['audio.library_workspace', 'audio.library_open', 'audio.library_preview']) VIEW_ACTIONS.add(id)
for (const id of ['audio.library_select', 'audio.library_rename', 'audio.library_move']) { VIEW_ACTIONS.add(id); IN_PLACE_VIEW_ACTIONS.add(id) }
for (const id of ['audio.library_name_save', 'audio.library_move_save']) DIRECT_ACTIONS.add(id)
for (const id of ['audio.library_mount', 'audio.library_unmount', 'audio.library_delete']) COMMIT_ACTIONS.add(id)
for (const id of ['plugin_author.create', 'plugin_author.save', 'plugin_author.install']) COMMIT_ACTIONS.add(id)
for (const id of ['plugin_author.open', 'plugin_author.file', 'plugin_author.review', 'plugin_author.export', 'plugin_author.refresh']) VIEW_ACTIONS.add(id)
// A draft is inactive source: the assistant's edits save straight into it (revision-checked, like edit_plugin_draft),
// and the one human decision is installing the reviewed package (plugin_author.install, a card never auto-approved).
for (const id of ['plugin_author.edit', 'plugin_author.write']) DIRECT_ACTIONS.add(id)
VIEW_ACTIONS.add('plugin_author.at'); IN_PLACE_VIEW_ACTIONS.add('plugin_author.at')
COMMIT_ACTIONS.add('plugin_source.install'); COMMIT_ACTIONS.add('plugin_bundled.sync')
VIEW_ACTIONS.add('plugin_source.check'); IN_PLACE_VIEW_ACTIONS.add('plugin_source.check')
for (const id of ['workspace.open', 'workspace.new', 'workspace.search', 'workspace.mkdir']) VIEW_ACTIONS.add(id)
IN_PLACE_VIEW_ACTIONS.add('workspace.mkdir')
for (const id of ['posts.comments_more', 'posts.comments_at']) { VIEW_ACTIONS.add(id); IN_PLACE_VIEW_ACTIONS.add(id) }
COMMIT_ACTIONS.add('image_editor.save')
for (const id of ['character.open_folder', 'character.search', 'character.open_setting', 'character.new_setting']) VIEW_ACTIONS.add(id)
VIEW_ACTIONS.add('character.editor_tab'); IN_PLACE_VIEW_ACTIONS.add('character.editor_tab')
for (const id of ['character.save', 'character.delete', 'character.folder_create', 'character.folder_rename', 'character.folder_move', 'character.bulk_move', 'character.bulk_delete', 'character.catalog_import', 'profile.character_save']) COMMIT_ACTIONS.add(id)
for (const id of ['character.filter', 'character.catalog_search']) VIEW_ACTIONS.add(id)
for (const id of ['character.load_more', 'character.catalog_load_more']) { VIEW_ACTIONS.add(id); IN_PLACE_VIEW_ACTIONS.add(id) }
// A favorite mark only changes what the list highlights; it applies at once like a chat pin.
DIRECT_ACTIONS.add('character.favorite')
for (const id of ['art_style.open', 'art_style.close']) VIEW_ACTIONS.add(id)
// The list's scope and its next batch change only what is listed, so an open style's unsaved draft stays.
for (const id of ['art_style.filter', 'art_style.load_more']) { VIEW_ACTIONS.add(id); IN_PLACE_VIEW_ACTIONS.add(id) }
for (const id of ['art_style.create', 'art_style.save', 'art_style.delete']) COMMIT_ACTIONS.add(id)
DIRECT_ACTIONS.add('art_style.favorite')
for (const id of ['refmod.open', 'refmod.close']) VIEW_ACTIONS.add(id)
// The list's scope, its next batch and the server status change only what is listed, so an open entry's draft stays.
for (const id of ['refmod.filter', 'refmod.load_more', 'refmod.server']) { VIEW_ACTIONS.add(id); IN_PLACE_VIEW_ACTIONS.add(id) }
for (const id of ['refmod.create', 'refmod.save', 'refmod.delete', 'refmod.build']) COMMIT_ACTIONS.add(id)
for (const id of ['refmod.favorite', 'refmod.adopt']) DIRECT_ACTIONS.add(id)
for (const id of ['profile.open_folder', 'profile.search']) VIEW_ACTIONS.add(id)
for (const id of ['profile.folder_create', 'profile.folder_rename', 'profile.folder_move', 'profile.folder_delete', 'profile.move', 'profile.reorder']) COMMIT_ACTIONS.add(id)
for (const id of ['library.assign_group', 'library.delete', 'group.add_images', 'group.remove_images', 'group.move_images', 'group.delete_images', 'group.auto_collect_all', 'group.rebuild_folders']) COMMIT_ACTIONS.add(id)
for (const id of ['nai.generate', 'codex.generate', 'imageapi.generate', 'comfy.generate']) COMMIT_ACTIONS.add(id)
for (const id of ['image_detail.assign_group', 'image_detail.delete']) COMMIT_ACTIONS.add(id)
for (const id of ['library.filters', 'group.source', 'group.select_images', 'image_detail.open_metadata', 'image_detail.step', 'image_detail.similar']) VIEW_ACTIONS.add(id)
for (const id of ['image_detail.edit', 'image_detail.sprite']) VIEW_ACTIONS.add(id)
for (const id of ['library.filters', 'group.select_images', 'image_detail.similar']) IN_PLACE_VIEW_ACTIONS.add(id)
for (const id of ['prompt.delete', 'preset.delete', 'wildcard.delete', 'chat.delete', 'settings.folder', 'workflow.save']) COMMIT_ACTIONS.add(id)
for (const id of ['prompt.search', 'prompt.group', 'prompt.page', 'plugins.open']) VIEW_ACTIONS.add(id)
for (const id of ['prompt.search', 'prompt.group', 'prompt.page']) IN_PLACE_VIEW_ACTIONS.add(id)
export function chatPageActionTier(id: string, action?: { tier?: ChatPageActionTier }): ChatPageActionTier {
  if (!own(CHAT_PAGE_ACTION_SCOPES, id)) {
    if (action?.tier === 'view' || action?.tier === 'draft' || action?.tier === 'direct' || action?.tier === 'commit') return action.tier
    throw new Error('등록된 작업 등급이 필요해.')
  }
  return DIRECT_ACTIONS.has(id) ? 'direct' : COMMIT_ACTIONS.has(id) ? 'commit' : VIEW_ACTIONS.has(id) ? 'view' : 'draft'
}
/** A view operation that would leave the screen (and lose its unsaved changes). */
export function chatPageActionLeavesScreen(id: string, action?: Pick<ChatPageAction, 'tier'>) {
  return chatPageActionTier(id, action) === 'view' && !IN_PLACE_VIEW_ACTIONS.has(id)
}
/**
 * Operations auto-approve never runs: code installs and switches (plugins, official plugin updates, the AI runtime), what opens
 * access from outside (HTTP MCP, outside MCP servers, wallpaper runtime keys), and deletions without delete in the id.
 */
const NEVER_AUTO_APPROVED = new Set(['plugin_author.install', 'plugin_source.install', 'plugin_bundled.sync', 'settings.ai_runtime', 'settings.mcp_http', 'settings.mcp_server', 'wallpaper.issue_key', 'wallpaper.revoke_key', 'plugins.toggle', 'plugins.remove'])
/** Argument values that turn a save-or-delete operation (settings.flag, settings.llm_preset, settings.routine …) into a deletion. */
const DELETING_OPERATION = /^(?:delete|remove|verify_files)$/
/** A save or run the chat may perform without a review card while the person's auto-approve is on; deletions stay cards. */
export function chatAutoApprovable(id: string, args?: Record<string, unknown>): boolean {
  if (NEVER_AUTO_APPROVED.has(id) || /delete/.test(id)) return false
  return !args || !['operation', 'op', 'action'].some((key) => typeof args[key] === 'string' && DELETING_OPERATION.test(args[key] as string))
}
/** A plugin page route: `/ext/<plugin>/<page>`, or `/public/ext/<plugin>/<page>` for a page an administrator shared with every signed-in account. */
export function pluginPageRoute(path: string): { pluginId: string; pageId: string; public: boolean } | null {
  const match = /^(\/public)?\/ext\/([a-z][a-z0-9-]{1,47})\/([a-z][a-z0-9-]{1,47})$/.exec(path)
  return match ? { pluginId: match[2], pageId: match[3], public: !!match[1] } : null
}
const ITEM_TARGET_PATHS: Record<string, string> = { generation: '/generation', post: '/posts', sprite: '/sprite' }
/** The page a `page.send_item` target opens: `generation`, `post`, `sprite` or a plugin page (`plugin:<id>/<page>`); null for anything else. */
export function chatItemTargetPath(to: string): string | null {
  if (own(ITEM_TARGET_PATHS, to)) return ITEM_TARGET_PATHS[to]
  const path = to.replace(/^plugin:/, '/ext/')
  return to.startsWith('plugin:') && pluginPageRoute(path) ? path : null
}
export function chatPageActionAllowed(path: string, id: string): boolean {
  // Plugin management (drafts, Git sources, official plugin updates) lives on the 플러그인 page ('/settings' stays allowed for old callers); the server requires an administrator.
  if (id.startsWith('plugin_author.') || id.startsWith('plugin_source.') || id.startsWith('plugin_bundled.')) return (path === '/settings' || path === '/extensions') && own(CHAT_PAGE_ACTION_SCOPES, id)
  const extension = pluginPageRoute(path)
  // Structural validation only. The server additionally checks the installed manifest on every use.
  if (extension && !own(CHAT_PAGE_ACTION_SCOPES, id)) return id.startsWith(`${extension.pluginId}.`) && /^[a-z][a-z0-9-]*\.[a-z][a-z0-9_]{0,47}$/.test(id)
  if (id.startsWith('workspace.')) return path === '/files' && own(CHAT_PAGE_ACTION_SCOPES, id)
  if (!own(CHAT_PAGE_ACTION_SCOPES, id)) return false
  if (id.startsWith('page_settings.') || id === 'page.settings_open') return pageSettingsScopes(path).length > 0
  // Only where library items or files are in view.
  if (id === 'page.send_item') return /^\/(?:$|(?:groups|images)(?:\/|$)|(?:files|posts|chat)$)/.test(path)
  if (id.startsWith('page.')) return true
  // The editor opens over library, group, detail and generation pages; extension pages never host it.
  if (id.startsWith('image_editor.') || id.startsWith('image_detail.')) return !pluginPageRoute(path)
  if (id === 'generation.history_load') return path === '/generation' || /^\/public\/workflows\/[\w-]+$/.test(path)
  // The chat management screens (profiles, resources, routines) live in the chat workspace (/chat/…); '/settings' stays allowed for them (old callers).
  if (id.startsWith('profile.')) return path === '/settings' || path === '/chat/profiles'
  if (id.startsWith('library.')) return path === '/'
  if (id.startsWith('files.')) return path === '/files'
  if (id.startsWith('resource.') || id.startsWith('lorebook.') || id.startsWith('block.') || id.startsWith('skill.')) return path === '/settings' || path === '/chat/profiles' || path === '/chat/resources'
  if (id === 'settings.routine' || id === 'settings.routine_page' || id === 'settings.automation_switch') return path === '/settings' || path === '/chat/routines'
  if (id === 'settings.judge_filter') return path === '/settings'
  if (id === 'settings.user_profile' || id === 'settings.flag') return path === '/settings' || path === '/chat/mine'
  if (id.startsWith('settings.')) return path === '/settings'
  if (id.startsWith('chat.')) return path === '/chat'
  if (id.startsWith('plugins.')) return path === '/extensions'
  if (id.startsWith('audio.')) return path === '/audio'
  if (id.startsWith('sprite.')) return path === '/sprite'
  if (id.startsWith('upload.')) return path === '/upload'
  if (id.startsWith('posts.')) return path === '/posts'
  if (id.startsWith('wallpaper.')) return path === '/wallpaper'
  if (id.startsWith('metadata.')) return /^\/images\/[\w.-]+\/metadata$/.test(path)
  if (id.startsWith('prompt.') || id === 'preset.create' || id === 'preset.update' || id === 'preset.delete' || id === 'preset.select' || id === 'preset.draft') return path === '/prompts'
  if (id.startsWith('wildcard.')) return path === '/wildcards'
  if (id.startsWith('character.')) return path === '/characters'
  if (id === 'art_style.insert') return path === '/generation' || /^\/public\/workflows\/[\w-]+$/.test(path)
  if (id.startsWith('art_style.')) return path === '/characters'
  if (id.startsWith('refmod.')) return path === '/characters'
  if (id.startsWith('group.')) return /^\/groups(?:\/[\w-]+)?$/.test(path)
  // The RefMod view's open entry is a ComfyUI form too: its Director and node fields fill like the generation page's.
  if ((id === 'media.attach' || id === 'media.clear' || id === 'comfy.node') && path === '/characters') return true
  if (id === 'media.attach' || id === 'media.clear' || id === 'preset.insert' || id === 'character_setting.insert') return path === '/generation' || /^\/public\/workflows\/[\w-]+$/.test(path)
  if (['comfy.node', 'comfy.refresh', 'comfy.open_create', 'comfy.open_edit', 'comfy.author', 'comfy.register', 'comfy.save', 'comfy.check', 'comfy.suggest_fields', 'comfy.generate', 'workflow.run', 'workflow.run_cancel'].includes(id)) return path === '/generation' || /^\/public\/workflows\/[\w-]+$/.test(path)
  return path === '/generation'
}
export function normalizeChatPageActions(path: string, input: unknown): ChatPageAction[] {
  if (!Array.isArray(input)) throw new Error('페이지 작업 목록이 올바르지 않아.')
  const ids = new Set<string>()
  return input.map((raw: ChatPageAction) => {
    if (!chatPageActionAllowed(path, raw?.id) || ids.has(raw.id) || typeof raw.label !== 'string' || !raw.label || raw.label.length > 160 || typeof raw.description !== 'string' || !['draft', 'save'].includes(raw.effect)) throw new Error('등록되지 않았거나 잘못된 페이지 작업이야.')
    ids.add(raw.id)
    const tier = chatPageActionTier(raw.id, raw)
    if ((raw.effect === 'save') !== (tier === 'commit' || tier === 'direct')) throw new Error('작업의 저장 범위가 올바르지 않아.')
    const schema = normalizeChatPageSchema(raw.schema)
    if (schema.type !== 'object') throw new Error('작업 인수는 객체여야 해.')
    if (raw.inputFields !== undefined && (!Array.isArray(raw.inputFields) || raw.inputFields.some(id => typeof id !== 'string' || !id || id.length > 200))) throw new Error('작업 입력 필드 목록이 올바르지 않아.')
    const inputs = raw.inputFields === undefined ? {} : { inputFields: [...new Set(raw.inputFields)].sort() }
    if (raw.revisionScope !== undefined && raw.revisionScope !== 'action') throw new Error('작업 리비전 범위가 올바르지 않아.')
    const targets = raw.targets?.map(target => {
      const keys = [target.argument, target.collection, target.id, ...target.keys]
      if (keys.some(key => typeof key !== 'string' || !key || key.length > 200 || isPrivateChatPageKey(key)) || !own(schema.properties ?? {}, target.argument)) throw new Error('작업 대상 정의가 올바르지 않아.')
      return { argument: target.argument, collection: target.collection, id: target.id, keys: [...new Set(target.keys)].sort() }
    })
    if (pluginPageRoute(path) && !own(CHAT_PAGE_ACTION_SCOPES, raw.id)) {
      return { id: raw.id, label: raw.label, description: raw.description, effect: raw.effect, schema, tier }
    }
    return { id: raw.id, label: raw.label, description: raw.description, effect: raw.effect, schema, ...inputs, ...(targets ? { targets } : {}), ...(raw.revisionScope === 'action' ? { revisionScope: 'action' as const } : {}) }
  })
}

/** Reuse the card's reviewed values instead of storing a second full snapshot or hashing it on every render. */
export function chatPageActionBefore(page: ChatPageSnapshot, action: ChatPageAction, args: Record<string, ChatPageData>): ChatPageData {
  const data = page.data ?? {}
  const fields = page.fields.filter(field => !field.viewOnly && (action.inputFields ? action.inputFields.includes(field.id) : !args.fieldId || field.id === args.fieldId))
  const node = args.fieldId && Array.isArray(data.nodes) ? data.nodes.find(item => item && typeof item === 'object' && !Array.isArray(item) && item.fieldId === args.fieldId) : undefined
  const targets = Object.fromEntries((action.targets ?? []).filter(target => args[target.argument] !== undefined).map(target => {
    const collection = data[target.collection]
    const row = Array.isArray(collection) ? collection.find(item => item && typeof item === 'object' && !Array.isArray(item) && item[target.id] === args[target.argument]) : undefined
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('검토할 작업 대상을 현재 페이지에서 찾을 수 없어.')
    return [target.argument, { id: row[target.id], ...Object.fromEntries(target.keys.filter(key => own(row, key)).map(key => [key, row[key]])) }]
  }))
  return {
    selected: data.selected ?? null,
    fields: Object.fromEntries(fields.map(field => [field.id, field.value])),
    ...(node ? { node } : {}),
    ...(page.inputRevision ? { inputRevision: page.inputRevision } : {}),
    ...(page.workflow ? { workflowRevision: page.workflow.revision } : {}),
    ...(Object.keys(targets).length ? { targets } : {}),
  }
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
    : item)
}

function schemaWithoutChoices(schema: ChatPageSchema): ChatPageSchema {
  const result = { ...schema }
  delete result.enum
  if (result.properties) result.properties = Object.fromEntries(Object.entries(result.properties).map(([key, value]) => [key, schemaWithoutChoices(value)]))
  if (result.items) result.items = schemaWithoutChoices(result.items)
  return result
}

export function requireChatPageActionState(page: ChatPageSnapshot, proposal: ChatPageActionProposal) {
  requireChatPageTarget(page, proposal.page)
  const action = page.actions?.find((item) => item.id === proposal.action.id)
  const scoped = proposal.revisionScope === 'action' && proposal.action.revisionScope === 'action' && action?.revisionScope === 'action'
  if (proposal.expiresAt < Date.now() || (!scoped && page.revision !== proposal.revision)) throw new Error('페이지 입력이나 선택이 바뀌었거나 제안이 만료됐어. 다시 요청해줘.')
  // Both schemas must still accept these arguments; adding other choices is not a change to their reviewed target.
  const reviewedAction = (item: ChatPageAction) => {
    const normalized = normalizeChatPageActions(page.path, [item])[0]
    return scoped ? { ...normalized, schema: schemaWithoutChoices(normalized.schema) } : normalized
  }
  if (!action || canonicalJson(reviewedAction(action)) !== canonicalJson(reviewedAction(proposal.action))) throw new Error('현재 페이지에서 사용할 수 없는 작업이야.')
  validateChatPageArguments(proposal.action.schema, proposal.arguments)
  const args = validateChatPageArguments(action.schema, proposal.arguments) as Record<string, ChatPageData>
  if (scoped && canonicalJson(chatPageActionBefore(page, action, args)) !== canonicalJson(proposal.before)) throw new Error('페이지 입력이나 선택이 바뀌었거나 제안이 만료됐어. 다시 요청해줘.')
}

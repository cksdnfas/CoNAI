import { randomUUID } from 'node:crypto'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { ExternalApiProvider } from '../../models/ExternalApiProvider'
import { RatingScoreModel } from '../../models/RatingScore'
import { ChatProfileError } from './chatProfileError'
import { TYPESAFE_DEFAULT_MODEL } from '../judge/typesafeClient'
import { publishRuntimeEvent } from '../runtime-events/runtimeEventBus'
import { loadPostsSettings } from '../posts/postsSettings'
import { loadContentEvaluationSettings, updateContentEvaluationSettings } from '../contentEvaluation/definitionStore'
import { replaceWorkflowModelReferences, workflowNodeRefs } from './modelUsage'

/**
 * The models of the LLM connections and the representative models (대표모델) that route to them.
 * A connection is a server (address, key, limits); each model row is one model it serves, listed under it in
 * Settings → LLM. A route row names no connection: it points at a model row (`target_slot_id`), so everything that
 * picked the route follows when the route is pointed elsewhere, across connections too. Five routes are built in, one
 * per part (chat, summary, translation, suggestions, judge); they are what each part uses when nothing picked a model,
 * and hold that part's default prompt. More routes can be named freely. Summary and suggestion routes without a target
 * follow the chat model. Chat profiles (per role, and their judge), judge presets, user profiles, chats and workflow
 * nodes reference rows of either kind by id and resolve them at request time. The table and the code keep the older
 * "slot" name; `is_default` / `is_default_judge` mirror the chat and judge routes' targets for older readers.
 */
export type ModelRole = 'chat' | 'summary' | 'translation' | 'suggest' | 'reaction'

export const MODEL_ROLES: readonly ModelRole[] = ['chat', 'summary', 'translation', 'suggest', 'reaction']

/** What a profile uses a row for: one of its model roles, or its judge. */
export type ModelUseRole = ModelRole | 'judge'

/** The built-in routes, one per part. */
export type RouteKey = Exclude<ModelUseRole, 'reaction'>

export const ROUTE_KEYS: readonly RouteKey[] = ['chat', 'summary', 'translation', 'suggest', 'judge']

const ROUTE_NAMES: Record<RouteKey, string> = { chat: '대화', summary: '요약', translation: '번역', suggest: '답장 추천', judge: '판단' }

/** A profile role as the settings screen names it. */
const ROLE_NAMES: Record<ModelUseRole, string> = { ...ROUTE_NAMES, reaction: '완료 반응' }

/** Built-in routes that, without a target, follow the chat model. */
const FOLLOWS_CHAT: readonly RouteKey[] = ['summary', 'suggest']

/** Connections whose models chat roles can use. */
export const LLM_CONNECTION_TYPES: readonly string[] = ['llm_openai_compatible', 'llm_ollama']
/** Connections that hold models at all: the LLM ones and the TypeSafe decision models (judges only). */
export const MODEL_CONNECTION_TYPES: readonly string[] = [...LLM_CONNECTION_TYPES, 'decision_typesafe']

export type ModelSlot = {
  id: number
  /** `model`: a connection's model; `route`: a representative model pointing at one. */
  kind: 'model' | 'route'
  /** Routes: the connection of the model the route reaches ('' when it reaches none). */
  providerName: string
  /** The connection's display name (its name when it has none or is gone). */
  providerLabel: string
  /** Null when the connection is gone, or a route reaches no model. */
  providerType: string | null
  /** Routes: the model the route reaches ('' when none). */
  model: string
  /** `connection · model`, or `대표 · name` for a route; how pickers name the row. */
  label: string
  /** The built-in chat route: what a chat role with no model of its own uses, and where new profiles start. */
  isDefault: boolean
  /** The built-in judge route: what judges, board evaluations and topic relevance with no model of their own ask. */
  isDefaultJudge: boolean
  sortOrder: number
  /** Routes: the built-in part, null for a named one. */
  routeKey: RouteKey | null
  /** Routes: the name (a built-in route's is its part's). */
  routeName: string | null
  /** Routes: the model row it points at; null for none (summary / suggestions then follow the chat model). */
  targetSlotId: number | null
  /** Routes: no target of its own, so it follows the chat model. */
  followsChat: boolean
  /** Built-in routes: the part's default prompt ('' for the built-in text). */
  prompt: string
  /**
   * The highest rating tier (rating_tiers.id) of media this model may be shown; null: no ceiling. A route: null follows
   * its target's, NO_CEILING (-1) is none. Profiles that follow their model, workflow nodes and vision reviews use it
   * (chatContentRating.ts).
   */
  contentRatingTierId: number | null
  /** Model rows: the routes pointing at it (`key`: the built-in part, null for a named one). */
  routes: Array<{ id: number; name: string; key: RouteKey | null }>
  /** Profiles that reference this row, with what they use it for. */
  profiles: Array<{ id: number; name: string; roles: ModelUseRole[] }>
  /** Judge presets that ask this model (as the judge or as the escalation LLM). */
  judgePresets: Array<{ id: number; name: string }>
  /** User profiles that write reply suggestions with it. */
  userProfiles: number
  /** Chats whose completion reaction uses it. */
  chats: number
  /** Direct chats and room members whose chat model uses it. */
  chatModels: number
  contentEvaluations?: number
  workflowNodes: number
  /** On the judge route: consumers with no usable configured/default model, including blanked named routes. */
  unconfiguredConsumers?: {
    judgePresets: Array<{ id: number; name: string }>
    contentEvaluations: number
    routes: Array<{ id: number; name: string }>
  }
  createdDate: string
  updatedDate: string
}

/** The request-time lookup of a row: the model it reaches, and the route it came through. */
export type ModelTarget = { id: number; providerName: string; model: string; label: string; routeId: number | null }

/** The llm_chat_profiles slot column of each role. */
export const ROLE_SLOT_COLUMNS: Record<ModelRole, string> = {
  chat: 'model_slot_id',
  summary: 'summary_slot_id',
  translation: 'translation_slot_id',
  suggest: 'suggest_slot_id',
  reaction: 'reaction_slot_id',
}

/** A route's own "no ceiling" (null on a route follows its target's). */
export const NO_CEILING = -1

const MODEL_MAX_LENGTH = 200
const ROUTE_NAME_MAX_LENGTH = 40
const ROUTE_PROMPT_MAX_LENGTH = 20000

type SlotRow = {
  id: number
  provider_name: string
  model: string
  is_default: number
  is_default_judge: number
  sort_order: number
  content_rating_tier_id: number | null
  is_route: number
  route_key: string | null
  route_name: string | null
  target_slot_id: number | null
  prompt: string | null
  created_date: string
  updated_date: string
}

type ProfileUseRow = { id: number; name: string; engine: string | null; model_slot_id: number | null; summary_slot_id: number | null; translation_slot_id: number | null; suggest_slot_id: number | null; reaction_slot_id: number | null; judge_slot_id: number | null }

type Usage = {
  profiles: Map<number, ModelSlot['profiles']>
  judgePresets: Map<number, ModelSlot['judgePresets']>
  userProfiles: Map<number, number>
  chats: Map<number, number>
  chatModels: Map<number, number>
  contentEvaluations: Map<number, number>
  workflowNodes: Map<number, number>
}

function push<T>(map: Map<number, T[]>, key: number | null, value: T) {
  if (key === null) return
  const list = map.get(key) ?? []
  list.push(value)
  map.set(key, list)
}

function count(map: Map<number, number>, key: number | null) {
  if (key !== null) map.set(key, (map.get(key) ?? 0) + 1)
}

/** Every reference to every row, read once per listing. */
function collectUsage(ids?: number[]): Usage {
  const db = getUserSettingsDb()
  const usage: Usage = { profiles: new Map(), judgePresets: new Map(), userProfiles: new Map(), chats: new Map(), chatModels: new Map(), contentEvaluations: new Map(), workflowNodes: new Map() }
  if (ids?.length === 0) return usage
  usage.workflowNodes = workflowNodeRefs().slots
  const selected = (column: string) => ids ? `${column} IN (${ids.join(',') || 'NULL'})` : `${column} IS NOT NULL`
  const profiles = db.prepare(`
    SELECT id, name, engine, model_slot_id, summary_slot_id, translation_slot_id, suggest_slot_id, reaction_slot_id, judge_slot_id FROM llm_chat_profiles
    WHERE ${[...Object.values(ROLE_SLOT_COLUMNS), 'judge_slot_id'].map(selected).join(' OR ')}
    ORDER BY sort_order ASC, id ASC
  `).all() as ProfileUseRow[]
  for (const profile of profiles) {
    const bySlot = new Map<number, ModelUseRole[]>()
    const add = (slotId: number | null, role: ModelUseRole) => {
      if (slotId !== null) bySlot.set(slotId, [...(bySlot.get(slotId) ?? []), role])
    }
    for (const role of MODEL_ROLES) add(profile[ROLE_SLOT_COLUMNS[role] as keyof ProfileUseRow] as number | null, role)
    add(profile.judge_slot_id, 'judge')
    for (const [slotId, roles] of bySlot) push(usage.profiles, slotId, { id: profile.id, name: profile.name, roles })
  }
  const presets = db.prepare(`SELECT id, name, model_slot_id, escalation_slot_id FROM chat_judge_presets WHERE ${selected('model_slot_id')} OR ${selected('escalation_slot_id')} ORDER BY name COLLATE NOCASE ASC, id ASC`).all() as Array<{ id: number; name: string; model_slot_id: number | null; escalation_slot_id: number | null }>
  for (const preset of presets) {
    push(usage.judgePresets, preset.model_slot_id, { id: preset.id, name: preset.name })
    if (preset.escalation_slot_id !== preset.model_slot_id) push(usage.judgePresets, preset.escalation_slot_id, { id: preset.id, name: preset.name })
  }
  for (const [table, column, counts] of [
    ['chat_user_profiles', 'model_slot_id', usage.userProfiles],
    ['codex_chat_threads', 'reaction_model_slot_id', usage.chats],
    ['codex_chat_threads', 'chat_model_slot_id', usage.chatModels],
    ['chat_group_members', 'chat_model_slot_id', usage.chatModels],
    ['content_evaluation_settings', 'model_slot_id', usage.contentEvaluations],
  ] as const) {
    for (const row of db.prepare(`SELECT ${column} AS id, COUNT(*) AS count FROM ${table} WHERE ${selected(column)} GROUP BY ${column}`).all() as Array<{ id: number; count: number }>) counts.set(row.id, (counts.get(row.id) ?? 0) + row.count)
  }
  // Board knowledge evaluations keep their judge in the posts settings file.
  count(usage.contentEvaluations, loadPostsSettings().knowledge.judgeSlotId)
  return usage
}

function unconfiguredConsumers(rows: Map<number, SlotRow>): NonNullable<ModelSlot['unconfiguredConsumers']> {
  const db = getUserSettingsDb()
  const missing = (id: number | null) => id === null || !rows.has(id) || reachedId(rows.get(id)!, rows) === null
  const judgeId = [...rows.values()].find((row) => routeKeyOf(row) === 'judge')?.id ?? null
  const judgePresets = (db.prepare('SELECT id, name, model_slot_id FROM chat_judge_presets').all() as Array<{ id: number; name: string; model_slot_id: number | null }>)
    .filter((preset) => missing(preset.model_slot_id ?? judgeId)).map(({ id, name }) => ({ id, name }))
  const evaluation = loadContentEvaluationSettings()
  const knowledge = loadPostsSettings().knowledge
  const contentEvaluations = Number(evaluation.topics.some((topic) => topic.enabled) && missing(evaluation.modelSlotId ?? judgeId))
    + Number(knowledge.enabled && knowledge.autoEvaluationEnabled && !knowledge.judgeProvider && missing(knowledge.judgeSlotId ?? judgeId))
  const routes = [...rows.values()].filter((row) => row.is_route === 1 && routeKeyOf(row) === null && missing(row.id))
    .map((row) => ({ id: row.id, name: routeNameOf(row) }))
  return { judgePresets, contentEvaluations, routes }
}

function connectionOf(providerName: string) {
  const cached = readSnapshot?.connections.get(providerName)
  if (cached) return cached
  const provider = ExternalApiProvider.findByName(providerName)
  return { label: provider?.display_name || providerName, type: provider?.provider_type ?? null }
}

function isRouteKey(value: unknown): value is RouteKey {
  return typeof value === 'string' && (ROUTE_KEYS as readonly string[]).includes(value)
}

function routeKeyOf(row: Pick<SlotRow, 'is_route' | 'route_key'>): RouteKey | null {
  return row.is_route === 1 && isRouteKey(row.route_key) ? row.route_key : null
}

function routeNameOf(row: Pick<SlotRow, 'is_route' | 'route_key' | 'route_name'>) {
  const key = routeKeyOf(row)
  return key ? ROUTE_NAMES[key] : row.route_name ?? ''
}

function followsChatRow(row: Pick<SlotRow, 'is_route' | 'route_key' | 'target_slot_id'>) {
  const key = routeKeyOf(row)
  return row.target_slot_id === null && key !== null && FOLLOWS_CHAT.includes(key)
}

/** The built-in route of a part (created by the schema; null only on a database that skipped it). */
function routeRow(key: RouteKey) {
  if (readSnapshot) return readSnapshot.routes.get(key)
  return getUserSettingsDb().prepare('SELECT * FROM llm_model_slots WHERE is_route = 1 AND route_key = ? ORDER BY id ASC LIMIT 1').get(key) as SlotRow | undefined
}

/** The model row a route reaches: its target, or for summary / suggestions without one, the chat route's. */
function reachedId(row: SlotRow, rows?: Map<number, SlotRow>): number | null {
  if (row.is_route !== 1) return row.id
  const targetId = followsChatRow(row) ? (rows ? [...rows.values()].find((entry) => routeKeyOf(entry) === 'chat') : routeRow('chat'))?.target_slot_id ?? null : row.target_slot_id
  if (targetId === null) return null
  const target = rows ? rows.get(targetId) : getUserSettingsDb().prepare('SELECT * FROM llm_model_slots WHERE id = ?').get(targetId) as SlotRow | undefined
  return target && target.is_route !== 1 ? target.id : null
}

function reverseRoutes(rows: Map<number, SlotRow>) {
  const routes = new Map<number, ModelSlot['routes']>()
  for (const row of rows.values()) if (row.is_route === 1) push(routes, row.target_slot_id, { id: row.id, name: routeNameOf(row), key: routeKeyOf(row) })
  return routes
}

function toSlot(row: SlotRow, rows: Map<number, SlotRow>, usage: Usage, connections: Map<string, { label: string; type: string | null }>, routes: Map<number, ModelSlot['routes']>): ModelSlot {
  const isRoute = row.is_route === 1
  const reachedRowId = reachedId(row, rows)
  const reached = reachedRowId === null ? null : rows.get(reachedRowId) ?? null
  const providerName = reached?.provider_name ?? ''
  const connection = reached ? connections.get(providerName) ?? connectionOf(providerName) : { label: '', type: null }
  if (reached) connections.set(providerName, connection)
  const key = routeKeyOf(row)
  const name = isRoute ? routeNameOf(row) : null
  return {
    id: row.id,
    kind: isRoute ? 'route' : 'model',
    providerName,
    providerLabel: connection.label,
    providerType: connection.type,
    model: reached?.model ?? '',
    label: isRoute ? `대표 · ${name}` : `${connection.label} · ${row.model}`,
    isDefault: key === 'chat',
    isDefaultJudge: key === 'judge',
    sortOrder: row.sort_order,
    routeKey: key,
    routeName: name,
    targetSlotId: isRoute ? row.target_slot_id : null,
    followsChat: followsChatRow(row),
    prompt: key ? row.prompt ?? '' : '',
    contentRatingTierId: row.content_rating_tier_id ?? null,
    routes: isRoute ? [] : routes.get(row.id) ?? [],
    profiles: usage.profiles.get(row.id) ?? [],
    judgePresets: usage.judgePresets.get(row.id) ?? [],
    userProfiles: usage.userProfiles.get(row.id) ?? 0,
    chats: usage.chats.get(row.id) ?? 0,
    chatModels: usage.chatModels.get(row.id) ?? 0,
    contentEvaluations: usage.contentEvaluations.get(row.id) ?? 0,
    workflowNodes: usage.workflowNodes.get(row.id) ?? 0,
    createdDate: row.created_date,
    updatedDate: row.updated_date,
  }
}

/** Routes that hold a model row in place; the chat route never does, it moves to another LLM row when its row goes. */
function holdingRoutes(slot: { routes?: ModelSlot['routes'] }) {
  return (slot.routes ?? []).filter((route) => route.key !== 'chat')
}

export function isSlotUsed(slot: Pick<ModelSlot, 'isDefaultJudge' | 'profiles' | 'judgePresets' | 'userProfiles' | 'chats' | 'chatModels' | 'contentEvaluations'> & { routes?: ModelSlot['routes']; workflowNodes?: number }) {
  return slot.isDefaultJudge || holdingRoutes(slot).length > 0 || slot.profiles.length > 0 || slot.judgePresets.length > 0 || slot.userProfiles > 0 || (slot.contentEvaluations ?? 0) > 0 || (slot.workflowNodes ?? 0) > 0
}

/** "대표모델 대화 · 세라, 미나 · 판단 프리셋 기본 · 사용자 프로필 2" — who holds a row, for refusals. */
function describeUse(slot: ModelSlot) {
  return [
    holdingRoutes(slot).length > 0 ? `대표모델 ${holdingRoutes(slot).map((route) => route.name).join(', ')}` : null,
    slot.profiles.length > 0 ? slot.profiles.map((profile) => profile.name).join(', ') : null,
    slot.judgePresets.length > 0 ? `판단 프리셋 ${slot.judgePresets.map((preset) => preset.name).join(', ')}` : null,
    slot.userProfiles > 0 ? `사용자 프로필 ${slot.userProfiles}` : null,
    (slot.contentEvaluations ?? 0) > 0 ? '콘텐츠 평가' : null,
    slot.workflowNodes > 0 ? `워크플로우 노드 ${slot.workflowNodes}` : null,
  ].filter(Boolean).join(' · ')
}

function modelName(value: unknown) {
  const model = typeof value === 'string' ? value.trim() : ''
  if (model.length < 1 || model.length > MODEL_MAX_LENGTH) throw new ChatProfileError('모델 ID를 적어줘. 200자까지 쓸 수 있어.')
  return model
}

/** A saved content rating ceiling: null (none) or an existing rating tier's id. */
export function contentRatingTier(value: unknown): number | null {
  if (value === null || value === '') return null
  const id = Number(value)
  if (!Number.isSafeInteger(id) || !RatingScoreModel.getAllTiers().some((tier) => tier.id === id)) throw new ChatProfileError('허용 등급을 찾을 수 없어. 평가 등급에서 다시 골라줘.')
  return id
}

function modelConnectionName(value: unknown) {
  const name = typeof value === 'string' ? value.trim() : ''
  const provider = name ? ExternalApiProvider.findByName(name) : null
  if (!provider || !MODEL_CONNECTION_TYPES.includes(provider.provider_type)) throw new ChatProfileError('LLM 연결을 찾을 수 없어.')
  return provider.provider_name
}

const LLM_ROW_SQL = `SELECT s.id FROM llm_model_slots s JOIN external_api_providers p ON p.provider_name = s.provider_name
  WHERE s.is_route = 0 AND p.provider_type IN (${LLM_CONNECTION_TYPES.map((type) => `'${type}'`).join(', ')})`

/** Points a built-in route at a row (or none), keeping the older default flags in step. */
function pointRoute(key: RouteKey, targetId: number | null) {
  const db = getUserSettingsDb()
  db.prepare("UPDATE llm_model_slots SET target_slot_id = ?, updated_date = datetime('now') WHERE is_route = 1 AND route_key = ?").run(targetId, key)
  if (key === 'chat') db.prepare('UPDATE llm_model_slots SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END').run(targetId ?? 0)
  if (key === 'judge') db.prepare('UPDATE llm_model_slots SET is_default_judge = CASE WHEN id = ? THEN 1 ELSE 0 END').run(targetId ?? 0)
}

/**
 * Keeps the chat route on an LLM model while any exists: its target when that is still an LLM row, else the first
 * LLM row. Chats fall back to it, so it is never left empty while there is something to point at.
 */
function settleChatRoute() {
  const db = getUserSettingsDb()
  const chat = routeRow('chat')
  if (!chat) return
  if (chat.target_slot_id !== null && db.prepare(`${LLM_ROW_SQL} AND s.id = ?`).get(chat.target_slot_id)) return
  const first = db.prepare(`${LLM_ROW_SQL} ORDER BY s.sort_order ASC, s.id ASC LIMIT 1`).get() as { id: number } | undefined
  pointRoute('chat', first?.id ?? null)
}

function insertRow(providerName: string, model: string) {
  const db = getUserSettingsDb()
  const sortOrder = ((db.prepare('SELECT MAX(sort_order) AS max FROM llm_model_slots WHERE is_route = 0').get() as { max: number | null }).max ?? -1) + 1
  // The name column is a leftover of named slots (unique, not shown); a fresh token keeps it unique.
  const id = Number(db.prepare('INSERT INTO llm_model_slots (name, provider_name, model, sort_order) VALUES (?, ?, ?, ?)').run(randomUUID(), providerName, model, sortOrder).lastInsertRowid)
  settleChatRoute()
  return id
}

function findRowId(providerName: string, model: string) {
  const row = getUserSettingsDb().prepare('SELECT id FROM llm_model_slots WHERE is_route = 0 AND provider_name = ? AND model = ? ORDER BY id ASC LIMIT 1').get(providerName, model) as { id: number } | undefined
  return row?.id ?? null
}

function allRows() {
  const rows = getUserSettingsDb().prepare('SELECT * FROM llm_model_slots').all() as SlotRow[]
  return new Map(rows.map((row) => [row.id, row]))
}

let readSnapshot: { rows: Map<number, SlotRow>; routes: Map<RouteKey, SlotRow>; connections: Map<string, { label: string; type: string | null }> } | null = null

/** Routes first (built-in ones in part order, then named ones), then the models in list order. */
function listOrder(a: SlotRow, b: SlotRow) {
  if (a.is_route !== b.is_route) return b.is_route - a.is_route
  const keyRank = (row: SlotRow) => {
    const key = routeKeyOf(row)
    return key ? ROUTE_KEYS.indexOf(key) : ROUTE_KEYS.length
  }
  return keyRank(a) - keyRank(b) || a.sort_order - b.sort_order || a.id - b.id
}

function plainTarget(row: Pick<SlotRow, 'id' | 'provider_name' | 'model'>, routeId: number | null): ModelTarget {
  return { id: row.id, providerName: row.provider_name, model: row.model, label: `${connectionOf(row.provider_name).label} · ${row.model}`, routeId }
}

function routeName(value: unknown, exceptId: number) {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name.length < 1 || name.length > ROUTE_NAME_MAX_LENGTH) throw new ChatProfileError('대표모델 이름은 1자 이상 40자 이하로 적어줘.')
  const taken = (getUserSettingsDb().prepare('SELECT id, route_key, route_name FROM llm_model_slots WHERE is_route = 1 AND id != ?').all(exceptId) as Array<Pick<SlotRow, 'id' | 'route_key' | 'route_name'>>)
    .some((row) => (isRouteKey(row.route_key) ? ROUTE_NAMES[row.route_key] : row.route_name ?? '').toLowerCase() === name.toLowerCase())
  if (taken) throw new ChatProfileError('같은 이름의 대표모델이 이미 있어.')
  return name
}

/** A route's target: a model row (never another route) on a connection the route's part can use; null when allowed. */
function routeTarget(value: unknown, key: RouteKey | null): number | null {
  if (value === null || value === undefined || value === '') {
    if (key === 'chat' && getUserSettingsDb().prepare(LLM_ROW_SQL).get()) throw new ChatProfileError('대화 대표모델은 비워둘 수 없어.')
    if (key === null) throw new ChatProfileError('대표모델이 가리킬 모델을 골라줘.')
    return null
  }
  const id = Number(value)
  const row = Number.isSafeInteger(id) ? getUserSettingsDb().prepare('SELECT * FROM llm_model_slots WHERE id = ?').get(id) as SlotRow | undefined : undefined
  if (!row) throw new ChatProfileError('모델을 찾을 수 없어.')
  if (row.is_route === 1) throw new ChatProfileError('대표모델은 연결의 모델만 가리킬 수 있어.')
  const type = ExternalApiProvider.findByName(row.provider_name)?.provider_type
  const kinds = key === 'judge' || key === null ? MODEL_CONNECTION_TYPES : LLM_CONNECTION_TYPES
  if (!type || !kinds.includes(type)) throw new ChatProfileError(type === 'decision_typesafe' ? `${key ? ROUTE_NAMES[key] : '이'} 대표모델은 LLM 연결의 모델만 가리킬 수 있어. 판단 모델은 판단 대표모델에만 쓸 수 있어.` : '쓸 수 있는 연결의 모델을 골라줘.')
  return row.id
}

/** A route's ceiling: null follows its target, NO_CEILING is none, else a rating tier. */
function routeRatingTier(value: unknown) {
  return Number(value) === NO_CEILING && value !== null && value !== '' ? NO_CEILING : contentRatingTier(value)
}

function routePrompt(value: unknown) {
  const prompt = typeof value === 'string' ? value.trim() : ''
  if (prompt.length > ROUTE_PROMPT_MAX_LENGTH) throw new ChatProfileError('기본 프롬프트는 20000자까지 쓸 수 있어.')
  return prompt
}

/** Board readiness (topic relevance, evaluations) follows the judge route; a change refreshes it. */
function publishJudgeChange() {
  publishRuntimeEvent({ name: 'posts.changed', topic: 'posts', visibility: 'all', payload: { postId: null, kind: 'post' } })
}

/** Changing a shared target must not turn a live chat role into a decision-only (or non-model) connection. */
function assertConsumerKinds(ids: number[], type: string, workflow = workflowNodeRefs()) {
  if (LLM_CONNECTION_TYPES.includes(type) || !ids.length) return
  const db = getUserSettingsDb()
  const inIds = ids.join(',')
  const judgeAllowed = MODEL_CONNECTION_TYPES.includes(type)
  const uses: string[] = []
  const columns = [...Object.values(ROLE_SLOT_COLUMNS), ...(!judgeAllowed ? ['judge_slot_id'] : [])]
  for (const row of db.prepare(`SELECT name FROM llm_chat_profiles WHERE ${columns.map((column) => `${column} IN (${inIds})`).join(' OR ')}`).all() as Array<{ name: string }>) uses.push(row.name)
  for (const row of db.prepare(`SELECT id, name FROM chat_user_profiles WHERE model_slot_id IN (${inIds})`).all() as Array<{ id: number; name: string }>) uses.push(`사용자 프로필 ${row.name} (#${row.id})`)
  for (const row of db.prepare(`SELECT name FROM chat_judge_presets WHERE escalation_slot_id IN (${inIds}) ${judgeAllowed ? '' : `OR model_slot_id IN (${inIds})`}`).all() as Array<{ name: string }>) uses.push(`판단 프리셋 ${row.name}`)
  const routes = db.prepare(`SELECT * FROM llm_model_slots WHERE id IN (${inIds}) AND is_route = 1`).all() as SlotRow[]
  for (const row of routes) if (routeKeyOf(row) && (!judgeAllowed || routeKeyOf(row) !== 'judge')) uses.push(`대표모델 ${routeNameOf(row)}`)
  if (!judgeAllowed) {
    if (db.prepare(`SELECT 1 FROM content_evaluation_settings WHERE model_slot_id IN (${inIds}) LIMIT 1`).get()
      || ids.includes(loadPostsSettings().knowledge.judgeSlotId ?? 0)) uses.push('콘텐츠 평가')
  }
  if (ids.some((id) => (judgeAllowed ? workflow.llmSlots : workflow.slots).has(id))) uses.push('워크플로우 노드')
  if (uses.length) throw new ChatProfileError(`이 연결 종류는 현재 사용하는 곳과 호환되지 않아: ${[...new Set(uses)].join(', ')}`)
}

function clearOverrides(ids: number[]) {
  if (!ids.length) return
  const db = getUserSettingsDb()
  for (const [table, column] of [
    ['codex_chat_threads', 'reaction_model_slot_id'],
    ['codex_chat_threads', 'chat_model_slot_id'],
    ['chat_group_members', 'chat_model_slot_id'],
  ]) db.prepare(`UPDATE ${table} SET ${column} = NULL WHERE ${column} IN (${ids.join(',')})`).run()
}

export type PendingConnectionOverride = { providerName: string; providerType: string }

function parsePendingConnection(value: unknown): PendingConnectionOverride | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value) || !('providerName' in value) || !('providerType' in value)) {
    throw new ChatProfileError('연결 정보를 다시 확인해줘.')
  }
  const providerName = typeof value.providerName === 'string' ? value.providerName.trim() : ''
  const providerType = typeof value.providerType === 'string' ? value.providerType.trim() : ''
  if (!providerName || !providerType) throw new ChatProfileError('연결 정보를 다시 확인해줘.')
  return { providerName, providerType }
}

function removedConsumers(ids: number[], rows: Map<number, SlotRow>) {
  return [...new Set([...ids, ...[...rows.values()].filter((row) => {
    const reached = reachedId(row, rows)
    return reached !== null && ids.includes(reached)
  }).map((row) => row.id)])]
}

/** Shared, read-only validation for candidates and removal, including indirect consumers of the chat route. */
function replacementFor(ids: number[], value: unknown, rows = allRows(), workflow = workflowNodeRefs(), pendingConnection?: PendingConnectionOverride) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || ids.includes(value)) throw new ChatProfileError('대체 모델을 다시 골라줘.')
  const replacement = ModelSlotStore.checked(value, MODEL_CONNECTION_TYPES)
  const target = ModelSlotStore.target(replacement)
  if (!target || ids.includes(target.id)) throw new ChatProfileError('삭제하지 않는 대체 모델을 골라줘.')
  // checked() above already refused a missing connection or one outside MODEL_CONNECTION_TYPES.
  const type = pendingConnection && target.providerName === pendingConnection.providerName
    ? pendingConnection.providerType
    : ExternalApiProvider.findByName(target.providerName)!.provider_type
  if (!MODEL_CONNECTION_TYPES.includes(type)) throw new ChatProfileError('쓸 수 있는 연결의 모델을 골라줘.')
  const consumers = removedConsumers(ids, rows)
  assertConsumerKinds(consumers, type, workflow)
  return { replacement, targetId: target.id, consumers, type }
}

/** All callers own one transaction around reference changes and the actual deletion. */
function removeRows(slots: ModelSlot[], replacementSlotId: unknown, verb = '지울') {
  if (!slots.length) return
  const db = getUserSettingsDb()
  const ids = slots.map((slot) => slot.id)
  const inIds = ids.join(',')
  const blocked = slots.filter(isSlotUsed)
  if (replacementSlotId === undefined && blocked.length) {
    throw new ChatProfileError(`쓰는 곳이 있어서 ${verb} 수 없어: ${verb === '뺄'
      ? blocked.map((slot) => `${slot.model} (${describeUse(slot)})`).join(', ')
      : blocked.map(describeUse).join(', ')}`)
  }
  const routes = db.prepare(`SELECT * FROM llm_model_slots WHERE target_slot_id IN (${inIds}) AND is_route = 1 AND route_key IS NOT 'chat'`).all() as SlotRow[]
  let replacement: number | null = null
  let routeReplacement: number | null = null
  if (replacementSlotId !== undefined && replacementSlotId !== null) {
    const validated = replacementFor(ids, replacementSlotId)
    replacement = validated.replacement
    routeReplacement = validated.targetId
    if (!LLM_CONNECTION_TYPES.includes(validated.type)) clearOverrides(validated.consumers)
  }
  // Clearing a route's target also clears its consumers instead of silently enabling a fallback feature.
  const affected = replacementSlotId === null ? [...ids, ...routes.map((route) => route.id)] : ids
  const inAffected = affected.join(',')
  const roleColumns: Record<ModelUseRole, string> = { ...ROLE_SLOT_COLUMNS, judge: 'judge_slot_id' }
  const profiles = db.prepare(`SELECT id, removed_model_roles, ${Object.values(roleColumns).join(',')}
    FROM llm_chat_profiles WHERE ${Object.values(roleColumns).map((column) => `${column} IN (${inAffected})`).join(' OR ')}`).all() as
    Array<Record<string, unknown> & { id: number; removed_model_roles: string | null }>
  for (const profile of profiles) {
    const removed = new Set<ModelUseRole>(JSON.parse(profile.removed_model_roles ?? '[]'))
    const changes: Record<string, unknown> = {}
    for (const [role, column] of Object.entries(roleColumns) as Array<[ModelUseRole, string]>) {
      if (!affected.includes(profile[column] as number)) continue
      changes[column] = replacement
      if (replacement !== null) { removed.delete(role); continue }
      removed.add(role)
      if (role === 'chat') changes.is_enabled = 0
      if (role === 'summary') changes.summary_enabled = 0
      if (role === 'suggest') {
        changes.suggest_enabled = 0
        changes.suggest_profile_id = null
        changes.suggest_user_profile_id = null
      }
      if (role === 'reaction') changes.reaction_enabled = 0
      if (role === 'judge') changes.judge_preset_id = null
    }
    changes.removed_model_roles = removed.size ? JSON.stringify([...removed]) : null
    db.prepare(`UPDATE llm_chat_profiles SET ${Object.keys(changes).map((key) => `${key} = @${key}`).join(', ')}, updated_date = datetime('now') WHERE id = @id`).run({ ...changes, id: profile.id })
  }
  for (const [table, column] of [
    ['chat_judge_presets', 'model_slot_id'],
    ['chat_judge_presets', 'escalation_slot_id'],
    ['chat_user_profiles', 'model_slot_id'],
  ]) db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} IN (${inAffected})`).run(replacement)
  const evaluation = loadContentEvaluationSettings()
  if (evaluation.modelSlotId !== null && affected.includes(evaluation.modelSlotId)) {
    updateContentEvaluationSettings({ ...evaluation, expectedRevision: evaluation.revision, modelSlotId: replacement })
  }
  // The schema migrated legacy file references into this same database.
  const knowledge = loadPostsSettings().knowledge
  if (knowledge.judgeSlotId !== null && affected.includes(knowledge.judgeSlotId)) {
    db.prepare('UPDATE posts_knowledge_model SET model_slot_id = ?, provider_name = NULL, model = NULL WHERE id = 1').run(replacement)
  }
  clearOverrides(affected)
  replaceWorkflowModelReferences(affected, replacement)
  for (const route of routes) {
    const key = routeKeyOf(route)
    if (key) pointRoute(key, routeReplacement)
    else db.prepare('UPDATE llm_model_slots SET target_slot_id = ?, updated_date = datetime(\'now\') WHERE id = ?').run(routeReplacement, route.id)
  }
  const chat = routeRow('chat')
  if (routeReplacement !== null && chat?.target_slot_id != null && ids.includes(chat.target_slot_id)) pointRoute('chat', routeReplacement)
  db.prepare(`DELETE FROM llm_model_slots WHERE id IN (${inIds})`).run()
  settleChatRoute()
}

export function assertConnectionTypeChange(providerName: string, type: string) {
  if (ExternalApiProvider.findByName(providerName)?.provider_type === type) return
  const rows = allRows()
  const ids = [...rows.values()].filter((row) => {
    const id = reachedId(row, rows)
    return id !== null && rows.get(id)?.provider_name === providerName
  }).map((row) => row.id)
  assertConsumerKinds(ids, type)
  if (!LLM_CONNECTION_TYPES.includes(type)) clearOverrides(ids)
}

export const ModelSlotStore = {
  replacementCandidateOptions(slotIds: unknown, pendingConnection?: unknown): { slotIds: number[]; pendingAllowed?: boolean } {
    if (!Array.isArray(slotIds)) throw new ChatProfileError('삭제할 모델 목록을 다시 골라줘.')
    const validIds: number[] = []
    for (const id of slotIds) {
      if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new ChatProfileError('삭제할 모델 목록을 다시 골라줘.')
      validIds.push(id)
    }
    const pending = parsePendingConnection(pendingConnection)
    const ids = [...new Set(validIds)]
    if (!ids.length) return pending ? { slotIds: [], pendingAllowed: MODEL_CONNECTION_TYPES.includes(pending.providerType) } : { slotIds: [] }
    const rows = allRows()
    for (const id of ids) {
      const row = rows.get(id)
      if (!row) throw new ChatProfileError('모델을 찾을 수 없어.')
      if (routeKeyOf(row) !== null) throw new ChatProfileError('기본 대표모델은 지울 수 없어.')
    }
    const workflow = workflowNodeRefs()
    const candidates = [...rows.keys()].filter((id) => {
      try { replacementFor(ids, id, rows, workflow, pending); return true }
      catch (error) { if (error instanceof ChatProfileError) return false; throw error }
    })
    if (!pending) return { slotIds: candidates }
    let pendingAllowed = MODEL_CONNECTION_TYPES.includes(pending.providerType)
    if (pendingAllowed) {
      try { assertConsumerKinds(removedConsumers(ids, rows), pending.providerType, workflow) }
      catch (error) {
        if (error instanceof ChatProfileError) pendingAllowed = false
        else throw error
      }
    }
    return { slotIds: candidates, pendingAllowed }
  },
  replacementCandidates(slotIds: unknown): number[] {
    return ModelSlotStore.replacementCandidateOptions(slotIds).slotIds
  },
  /** A request-local, synchronous read batch; never retained across writes or async work. */
  withReadSnapshot<T>(read: () => T): T {
    if (readSnapshot) return read()
    const rows = allRows()
    const connections = getUserSettingsDb().prepare('SELECT provider_name, display_name, provider_type FROM external_api_providers').all() as Array<{ provider_name: string; display_name: string; provider_type: string }>
    const routes = new Map<RouteKey, SlotRow>()
    for (const row of [...rows.values()].sort((a, b) => a.id - b.id)) {
      const key = routeKeyOf(row)
      if (key && !routes.has(key)) routes.set(key, row)
    }
    readSnapshot = {
      rows,
      routes,
      connections: new Map(connections.map((provider) => [provider.provider_name, { label: provider.display_name || provider.provider_name, type: provider.provider_type }])),
    }
    try { return read() } finally { readSnapshot = null }
  },
  /** Routes, then the connections' models. */
  list(options: { usage?: boolean } = {}) {
    const rows = allRows()
    const usage = collectUsage(options.usage === false ? [] : undefined)
    const connections = new Map<string, { label: string; type: string | null }>()
    const routes = reverseRoutes(rows)
    const slots = [...rows.values()].sort(listOrder).map((row) => toSlot(row, rows, usage, connections, routes))
    const judge = slots.find((slot) => slot.routeKey === 'judge')
    if (judge && options.usage !== false) judge.unconfiguredConsumers = unconfiguredConsumers(rows)
    return slots
  },

  find(slotId: number) {
    const db = getUserSettingsDb()
    const row = db.prepare('SELECT * FROM llm_model_slots WHERE id = ?').get(slotId) as SlotRow | undefined
    if (!row) return null
    const target = reachedId(row)
    const related = db.prepare('SELECT * FROM llm_model_slots WHERE id = ? OR id = ? OR target_slot_id = ? OR route_key = ?').all(slotId, target, slotId, 'chat') as SlotRow[]
    const rows = new Map(related.map((entry) => [entry.id, entry]))
    return toSlot(row, rows, collectUsage([row.id]), new Map(), reverseRoutes(rows))
  },

  /** The built-in chat route. */
  findDefault() {
    const id = ModelSlotStore.routeId('chat')
    return id === null ? null : ModelSlotStore.find(id)
  },

  /** The id of a part's built-in route (what new profiles and imported cards store for it). */
  routeId(key: RouteKey): number | null {
    return routeRow(key)?.id ?? null
  },

  /** A part's default prompt ('' when it keeps the built-in text). */
  routePrompt(key: RouteKey): string {
    return routeRow(key)?.prompt?.trim() ?? ''
  },

  /** Whether the row is a summary / suggestion route with no target, which follows whatever the chat role uses. */
  followsChat(slotId: number | null | undefined): boolean {
    if (slotId === null || slotId === undefined) return false
    if (readSnapshot) {
      const row = readSnapshot.rows.get(slotId)
      return row ? followsChatRow(row) : false
    }
    const row = getUserSettingsDb().prepare('SELECT is_route, route_key, target_slot_id FROM llm_model_slots WHERE id = ?').get(slotId) as Pick<SlotRow, 'is_route' | 'route_key' | 'target_slot_id'> | undefined
    return row ? followsChatRow(row) : false
  },

  /** The connection + model a row reaches, without its usage (the request-time lookup); null when it reaches none. */
  target(slotId: number | null | undefined): ModelTarget | null {
    if (slotId === null || slotId === undefined) return null
    if (readSnapshot) {
      const row = readSnapshot.rows.get(slotId)
      if (!row) return null
      const targetId = row.is_route !== 1 ? row.id : followsChatRow(row) ? readSnapshot.routes.get('chat')?.target_slot_id : row.target_slot_id
      const target = targetId == null ? null : readSnapshot.rows.get(targetId)
      return target && target.is_route !== 1 ? plainTarget(target, row.is_route === 1 ? row.id : null) : null
    }
    const row = getUserSettingsDb().prepare('SELECT * FROM llm_model_slots WHERE id = ?').get(slotId) as SlotRow | undefined
    if (!row) return null
    if (row.is_route !== 1) return plainTarget(row, null)
    const reachedRowId = reachedId(row)
    const reached = reachedRowId === null ? undefined : getUserSettingsDb().prepare('SELECT id, provider_name, model FROM llm_model_slots WHERE id = ?').get(reachedRowId) as Pick<SlotRow, 'id' | 'provider_name' | 'model'> | undefined
    return reached ? plainTarget(reached, row.id) : null
  },

  /** What the chat route reaches. */
  defaultTarget(): ModelTarget | null {
    return ModelSlotStore.target(ModelSlotStore.routeId('chat'))
  },

  /** What the judge route reaches, or null when it points nowhere. */
  defaultJudgeTarget(): ModelTarget | null {
    return ModelSlotStore.target(ModelSlotStore.routeId('judge'))
  },

  /** A row's content rating ceiling (see ModelSlot.contentRatingTierId); null for no ceiling or no such row. */
  contentRatingTierId(slotId: number | null | undefined): number | null {
    if (slotId === null || slotId === undefined) return null
    const row = getUserSettingsDb().prepare('SELECT * FROM llm_model_slots WHERE id = ?').get(slotId) as SlotRow | undefined
    if (!row) return null
    if (row.content_rating_tier_id === NO_CEILING) return null
    if (row.content_rating_tier_id !== null || row.is_route !== 1) return row.content_rating_tier_id ?? null
    const reachedRowId = reachedId(row)
    return reachedRowId === null ? null : ModelSlotStore.contentRatingTierId(reachedRowId)
  },

  /** The id when that row exists, else null. */
  existing(slotId: unknown): number | null {
    const id = Number(slotId)
    if (slotId === null || slotId === undefined || slotId === '' || !Number.isSafeInteger(id) || id <= 0) return null
    return ModelSlotStore.existingIds([id])[0] ?? null
  },

  /** Batch existence checks for profile lists, without slot usage or route hydration. */
  existingIds(slotIds: number[]): number[] {
    const ids = [...new Set(slotIds.filter((id) => Number.isSafeInteger(id) && id > 0))]
    if (!ids.length) return []
    return (getUserSettingsDb().prepare(`SELECT id FROM llm_model_slots WHERE id IN (${ids.map(() => '?').join(', ')})`).all(...ids) as Array<{ id: number }>).map((row) => row.id)
  },

  /**
   * A row id for a saved field: null for empty, else the row, which must exist and reach a connection of `kinds`
   * rather than accepting an empty representative model as an assignment. `role` names the profile role in the message.
   */
  checked(slotId: unknown, kinds: readonly string[] = LLM_CONNECTION_TYPES, role?: ModelUseRole): number | null {
    if (slotId === null || slotId === undefined || slotId === '') return null
    const id = ModelSlotStore.existing(slotId)
    if (id === null) throw new ChatProfileError('모델을 찾을 수 없어.')
    const target = ModelSlotStore.target(id)
    if (!target?.model) throw new ChatProfileError('모델이 설정되지 않았어. 대표모델이 가리킬 모델을 먼저 골라줘.')
    const type = ExternalApiProvider.findByName(target.providerName)?.provider_type
    if (!type) throw new ChatProfileError(`${role ? `${ROLE_NAMES[role]} 모델` : '이 모델'}의 AI 연결을 찾을 수 없어. 다른 모델을 골라줘.`)
    if (!kinds.includes(type)) throw new ChatProfileError(kinds.includes('decision_typesafe') ? '판단에 쓸 수 없는 모델이야.' : '판단 모델은 채팅에 쓸 수 없어. LLM 연결의 모델을 골라줘.')
    return id
  },

  /**
   * The row of a connection's model, created when missing; null when it does not exist and `create` is false.
   * An empty model means the connection's primary model. Callers that still send a connection + model pair (old
   * clients, MCP, card import) land on a row this way.
   */
  ensure(providerName: unknown, model: unknown, options: { create?: boolean; kinds?: readonly string[] } = {}): number | null {
    const connection = modelConnectionName(providerName)
    const type = ExternalApiProvider.findByName(connection)!.provider_type
    if (options.kinds && !options.kinds.includes(type)) throw new ChatProfileError('판단 모델은 채팅에 쓸 수 없어. LLM 연결의 모델을 골라줘.')
    // A TypeSafe connection with no model of its own asks TypeSafe's default model.
    const fallback = () => primaryModelOf(connection) ?? (ExternalApiProvider.findByName(connection)?.provider_type === 'decision_typesafe' ? TYPESAFE_DEFAULT_MODEL : null)
    const name = typeof model === 'string' && model.trim() ? modelName(model) : fallback()
    if (!name) throw new ChatProfileError('이 연결에 등록된 모델이 없어. 설정 › LLM에서 모델을 먼저 추가해줘.')
    const found = findRowId(connection, name)
    if (found !== null || options.create === false) return found
    return insertRow(connection, name)
  },

  /** Model rows of one connection, in list order. */
  ofConnection(providerName: string) {
    const related = getUserSettingsDb().prepare(`SELECT * FROM llm_model_slots WHERE provider_name = ? OR target_slot_id IN
      (SELECT id FROM llm_model_slots WHERE provider_name = ? AND is_route = 0)`).all(providerName, providerName) as SlotRow[]
    const rows = new Map(related.map((row) => [row.id, row]))
    const models = related.filter((row) => row.is_route !== 1 && row.provider_name === providerName).sort(listOrder)
    const usage = collectUsage(models.map((row) => row.id))
    const routes = reverseRoutes(rows)
    const connections = new Map<string, { label: string; type: string | null }>()
    return models.map((row) => toSlot(row, rows, usage, connections, routes))
  },

  /**
   * Make a connection's rows exactly `models` (in that order): missing ones are added, the rest removed. A row still in
   * use requires an explicit replacement (null clears and disables affected roles, or `replacementModel` targets a model
   * in `models` registered in the same transaction).
   */
  syncConnection(providerName: unknown, models: unknown, replacementSlotId?: unknown, replacementModel?: unknown) {
    const connection = modelConnectionName(providerName)
    if (!Array.isArray(models)) throw new ChatProfileError('모델 목록이 필요해.')
    if (replacementSlotId !== undefined && replacementModel !== undefined) throw new ChatProfileError('대체 모델을 하나만 골라줘.')
    const wanted = [...new Set(models.map(modelName))]
    const replacementTargetModel = replacementModel === undefined ? undefined : modelName(replacementModel)
    if (replacementTargetModel !== undefined && !wanted.includes(replacementTargetModel)) {
      throw new ChatProfileError('삭제하지 않는 대체 모델을 골라줘.')
    }
    const db = getUserSettingsDb()
    db.transaction(() => {
      const current = ModelSlotStore.ofConnection(connection)
      const dropped = current.filter((slot) => !wanted.includes(slot.model))
      for (const model of wanted) {
        if (findRowId(connection, model) === null) insertRow(connection, model)
      }
      let resolvedReplacement = replacementSlotId
      if (replacementTargetModel !== undefined) {
        const targetId = findRowId(connection, replacementTargetModel)
        if (targetId === null) throw new ChatProfileError('대체 모델을 다시 골라줘.')
        resolvedReplacement = targetId
      }
      removeRows(dropped, resolvedReplacement, '뺄')
      // Rows of this connection follow the order of the list, inside the connection's place in the overall order.
      const ids = wanted.map((model) => findRowId(connection, model) as number)
      const orders = (db.prepare(`SELECT sort_order FROM llm_model_slots WHERE id IN (${ids.map(() => '?').join(', ') || 'NULL'}) ORDER BY sort_order ASC`).all(...ids) as Array<{ sort_order: number }>).map((row) => row.sort_order)
      ids.forEach((id, index) => db.prepare('UPDATE llm_model_slots SET sort_order = ? WHERE id = ?').run(orders[index], id))
      settleChatRoute()
    })()
    publishJudgeChange()
    return ModelSlotStore.ofConnection(connection)
  },

  /** Change a model row's model or content rating ceiling; everything that references the row follows. Null when the row does not exist. */
  update(slotId: number, input: { model?: unknown; isDefault?: unknown; contentRatingTierId?: unknown }) {
    const db = getUserSettingsDb()
    const row = db.prepare('SELECT is_route FROM llm_model_slots WHERE id = ?').get(slotId) as { is_route: number } | undefined
    if (row?.is_route === 1) return ModelSlotStore.updateRoute(slotId, { contentRatingTierId: input.contentRatingTierId })
    const current = ModelSlotStore.target(slotId)
    if (!current) return null
    const model = input.model === undefined ? current.model : modelName(input.model)
    db.transaction(() => {
      const taken = findRowId(current.providerName, model)
      if (taken !== null && taken !== slotId) throw new ChatProfileError('이 연결에 같은 모델이 이미 있어.')
      db.prepare("UPDATE llm_model_slots SET model = ?, updated_date = datetime('now') WHERE id = ?").run(model, slotId)
      if (input.contentRatingTierId !== undefined) {
        db.prepare('UPDATE llm_model_slots SET content_rating_tier_id = ? WHERE id = ?').run(contentRatingTier(input.contentRatingTierId), slotId)
      }
      if (input.isDefault === true) ModelSlotStore.setDefault(slotId)
    })()
    if (model !== current.model) publishJudgeChange()
    return ModelSlotStore.find(slotId)
  },

  /** Points the chat route at a model row (the older "make default"). */
  setDefault(slotId: number) {
    const target = ModelSlotStore.target(slotId)
    if (!target) return null
    const id = ModelSlotStore.routeId('chat')
    if (id === null) return null
    ModelSlotStore.updateRoute(id, { targetSlotId: slotId })
    return ModelSlotStore.find(slotId)
  },

  /** Points the judge route at a model row, or with `on` false clears it when it points there. Null when the row does not exist. */
  setDefaultJudge(slotId: number, on: boolean) {
    const target = ModelSlotStore.target(slotId)
    if (!target) return null
    const judge = routeRow('judge')
    if (!judge) return null
    if (on) ModelSlotStore.updateRoute(judge.id, { targetSlotId: slotId })
    else if (judge.target_slot_id === slotId) ModelSlotStore.updateRoute(judge.id, { targetSlotId: null })
    return ModelSlotStore.find(slotId)
  },

  /** A named route pointing at a model row. */
  createRoute(input: { name?: unknown; targetSlotId?: unknown; contentRatingTierId?: unknown }) {
    const db = getUserSettingsDb()
    const name = routeName(input.name, 0)
    const target = routeTarget(input.targetSlotId, null)
    const tier = input.contentRatingTierId === undefined ? null : routeRatingTier(input.contentRatingTierId)
    const sortOrder = ((db.prepare('SELECT MAX(sort_order) AS max FROM llm_model_slots WHERE is_route = 1').get() as { max: number | null }).max ?? -1) + 1
    const id = Number(db.prepare("INSERT INTO llm_model_slots (name, provider_name, model, sort_order, is_route, route_name, target_slot_id, content_rating_tier_id) VALUES (?, '', '', ?, 1, ?, ?, ?)")
      .run(randomUUID(), sortOrder, name, target, tier).lastInsertRowid)
    return ModelSlotStore.find(id)
  },

  /**
   * Changes a route: its target (everything that picked the route follows), its name (named routes), its part's
   * default prompt (built-in routes) or its own content rating ceiling. Null when the route does not exist.
   */
  updateRoute(routeId: number, input: { name?: unknown; targetSlotId?: unknown; prompt?: unknown; contentRatingTierId?: unknown }) {
    const db = getUserSettingsDb()
    const row = db.prepare('SELECT * FROM llm_model_slots WHERE id = ? AND is_route = 1').get(routeId) as SlotRow | undefined
    if (!row) return null
    const key = routeKeyOf(row)
    db.transaction(() => {
      if (input.name !== undefined && key === null) db.prepare('UPDATE llm_model_slots SET route_name = ? WHERE id = ?').run(routeName(input.name, routeId), routeId)
      if (input.targetSlotId !== undefined) {
        const target = routeTarget(input.targetSlotId, key)
        if (target !== null) {
          const provider = ModelSlotStore.target(target)?.providerName
          if (provider) {
            const type = ExternalApiProvider.findByName(provider)!.provider_type
            const rows = allRows()
            const consumers = [routeId, ...[...rows.values()].filter((entry) => key === 'chat' && followsChatRow(entry)).map((entry) => entry.id)]
            assertConsumerKinds(consumers, type)
            if (!LLM_CONNECTION_TYPES.includes(type)) clearOverrides(consumers)
          }
        }
        if (key) pointRoute(key, target)
        else db.prepare('UPDATE llm_model_slots SET target_slot_id = ? WHERE id = ?').run(target, routeId)
      }
      if (input.prompt !== undefined && key !== null) db.prepare('UPDATE llm_model_slots SET prompt = ? WHERE id = ?').run(routePrompt(input.prompt) || null, routeId)
      if (input.contentRatingTierId !== undefined) db.prepare('UPDATE llm_model_slots SET content_rating_tier_id = ? WHERE id = ?').run(routeRatingTier(input.contentRatingTierId), routeId)
      db.prepare("UPDATE llm_model_slots SET updated_date = datetime('now') WHERE id = ?").run(routeId)
    })()
    if (input.targetSlotId !== undefined) publishJudgeChange()
    return ModelSlotStore.find(routeId)
  },

  /**
   * Removes a model row or named route; configured consumers require an explicit replacement. Built-in routes stay.
   * The chat route moves to the first LLM row left when its model goes.
   */
  delete(slotId: number, replacementSlotId?: unknown) {
    const db = getUserSettingsDb()
    const deleted = db.transaction(() => {
      const slot = ModelSlotStore.find(slotId)
      if (!slot) return false
      if (slot.routeKey !== null) throw new ChatProfileError('기본 대표모델은 지울 수 없어.')
      removeRows([slot], replacementSlotId)
      return true
    })()
    if (deleted) publishJudgeChange()
    return deleted
  },
}

/** A connection's primary model: the chat route's model when it is on this connection, else its first row; null with none. */
export function primaryModelOf(providerName: string): string | null {
  const row = getUserSettingsDb().prepare('SELECT model FROM llm_model_slots WHERE is_route = 0 AND provider_name = ? ORDER BY is_default DESC, sort_order ASC, id ASC LIMIT 1').get(providerName) as { model: string } | undefined
  return row?.model ?? null
}

/** Rows of this connection that something still uses (what blocks deleting the connection), with who uses them. */
export function modelReferencesOfConnection(providerName: string): { models: string[] } {
  return { models: ModelSlotStore.ofConnection(providerName).filter(isSlotUsed).map((slot) => `${slot.model} (${describeUse(slot)})`) }
}

/** Drop a connection's rows and rewrite their references in the caller's transaction. */
export function deleteModelsOfConnection(providerName: string, replacementSlotId?: unknown) {
  const db = getUserSettingsDb()
  db.transaction(() => {
    removeRows(ModelSlotStore.ofConnection(providerName), replacementSlotId)
  })()
}

/**
 * A connection saved with a `default_model` key (an API caller, an old client): the model becomes one of its rows
 * and the key is dropped, since a connection no longer holds a model of its own.
 */
export function adoptConnectionDefaultModel(providerName: string) {
  const db = getUserSettingsDb()
  const row = db.prepare('SELECT provider_type, additional_config FROM external_api_providers WHERE provider_name = ?').get(providerName) as { provider_type: string; additional_config: string | null } | undefined
  if (!row?.additional_config || !MODEL_CONNECTION_TYPES.includes(row.provider_type)) return
  let config: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(row.additional_config)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    config = parsed as Record<string, unknown>
  } catch {
    return
  }
  if (!('default_model' in config) && !('model' in config)) return
  const model = [config.default_model, config.model].find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim()
  db.transaction(() => {
    if (model && findRowId(providerName, model) === null) insertRow(providerName, model)
    const next = { ...config }
    delete next.default_model
    delete next.model
    db.prepare('UPDATE external_api_providers SET additional_config = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_name = ?').run(JSON.stringify(next), providerName)
  })()
}

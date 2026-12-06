import path from 'path'
import { buildGroupAutoCollectFilter, type ComplexFilter } from '@conai/shared'
import { resolveUploadsPath } from '../../config/runtimePaths'
import { db } from '../../database/init'
import { GroupModel, ImageGroupModel } from '../../models/Group'
import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { parseJsonishInput } from '../../utils/jsonishInput'
import { MEDIA_HASH_PATTERN } from '../codex-chat/chatMediaLinks'
import { ComplexFilterService } from '../complexFilterService'
import { GroupPathService } from '../groupPathService'
import { ImageSafetyService } from '../imageSafetyService'
import { ImageUploadService } from '../imageUploadService'
import { MediaPostprocessVisibilityService } from '../mediaPostprocessVisibilityService'
import { getIncomingPortArtifact, saveCanonicalMediaArtifactReference } from './artifacts'
import { throwIfExecutionAborted } from './execution-abort'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import { parsePositiveIntegerish, type ExecutionContext, type ParsedModuleDefinition, type RuntimeArtifact } from './shared'

/** One library item in a node's list, the shape the reference nodes read. */
export type LibraryItem = { composite_hash: string; mime_type: string | null }

/** What a node narrows the library to; null is unset. */
export type LibraryFilter = { groupId: number | null; search: ComplexFilter | null; ratingLimit: number | null }

type LibraryKind = 'image' | 'video' | 'all'

const LIST_LIMIT_MAX = 100
const KIND_SQL: Record<LibraryKind, string> = { image: "AND f2.file_type = 'image'", video: "AND f2.file_type = 'video'", all: '' }

const isMediaHash = (value: unknown): value is string => typeof value === 'string' && MEDIA_HASH_PATTERN.test(value)

/** Tags (auto tags, all must match) and conditions (a library search filter or group auto-collect rules) as one filter. */
function searchFilterOf(tags: unknown, conditions: unknown): ComplexFilter | null {
  const tagList = typeof tags === 'string' ? tags.split(/[,\n]/).map((tag) => tag.trim()).filter(Boolean) : []
  const parsed = parseJsonishInput(conditions, null)
  if (parsed !== null && typeof parsed !== 'object') throw new Error('검색 조건은 JSON이어야 해.')
  const base = (Array.isArray(parsed) ? (parsed.length > 0 ? buildGroupAutoCollectFilter(parsed) : {}) : parsed ?? {}) as ComplexFilter
  const filter: ComplexFilter = {
    ...base,
    and_group: [...(base.and_group ?? []), ...tagList.map((tag) => ({ category: 'auto_tag' as const, type: 'auto_tag_any' as const, value: tag, min_score: 0, max_score: 1 }))],
  }
  if (!filter.and_group?.length && !filter.or_group?.length && !filter.exclude_group?.length) return null
  const validation = ComplexFilterService.validateFilter(filter)
  if (!validation.valid) throw new Error(`검색 조건이 올바르지 않아: ${validation.errors.join(', ')}`)
  return filter
}

/** The filter set by a node's group, tag, condition and rating inputs; null when all are empty. */
export function libraryFilterOf(inputs: Record<string, any>): LibraryFilter | null {
  const filter = {
    groupId: parsePositiveIntegerish(inputs.library_group_id),
    search: searchFilterOf(inputs.search_tags, inputs.search_filter),
    ratingLimit: parsePositiveIntegerish(inputs.max_rating),
  }
  return filter.groupId === null && filter.search === null && filter.ratingLimit === null ? null : filter
}

/** Library items the feed shows, with an active file of the kind, that pass the filter: newest first or shuffled. */
export async function findLibraryItems(kind: LibraryKind, filter: LibraryFilter | null, sort: 'newest' | 'random', limit: number): Promise<LibraryItem[]> {
  const conditions = [ImageSafetyService.buildVisibleScoreCondition('im.rating_score'), MediaPostprocessVisibilityService.buildReadyCondition('im')]
  const params: unknown[] = []
  if (filter?.search) {
    const matched = await ComplexFilterService.buildComplexSearchHashesQuery(filter.search)
    conditions.push(`im.composite_hash IN (${matched.query})`)
    params.push(...matched.params)
  }
  if (filter?.groupId != null) {
    conditions.push('im.composite_hash IN (SELECT composite_hash FROM image_groups WHERE group_id = ?)')
    params.push(filter.groupId)
  }
  if (filter?.ratingLimit != null) conditions.push(ImageSafetyService.buildRatingCeilingCondition('im.rating_score', filter.ratingLimit))
  // shortcut: RANDOM() reads every match; fine for one node run, switch to an indexed pivot pick if big libraries make it slow.
  return db.prepare(`
    SELECT im.composite_hash, f.mime_type
    FROM media_metadata im
    JOIN image_files f ON f.id = (
      SELECT MIN(f2.id) FROM image_files f2 WHERE f2.composite_hash = im.composite_hash AND f2.file_status = 'active' ${KIND_SQL[kind]}
    )
    WHERE ${conditions.join(' AND ')}
    ORDER BY ${sort === 'random' ? 'RANDOM()' : 'im.first_seen_date DESC, im.composite_hash DESC'}
    LIMIT ?
  `).all(...params, limit) as LibraryItem[]
}

/** One library item as an image or video artifact pointing at its file; a node that needs the bytes reads them. */
async function libraryItemArtifact(context: ExecutionContext, node: GraphWorkflowNode, portKey: string, item: LibraryItem): Promise<RuntimeArtifact> {
  const storedPath = ImageUploadService.getActiveFilePath(item.composite_hash)
  if (!storedPath) throw new Error(`라이브러리에서 파일을 찾을 수 없어: ${item.composite_hash}`)
  const filePath = resolveUploadsPath(storedPath)
  const type = item.mime_type?.startsWith('video/') ? 'video' : 'image'
  const mimeType = item.mime_type ?? (type === 'video' ? 'video/mp4' : 'image/png')
  const fileName = path.basename(filePath)
  const reference = await saveCanonicalMediaArtifactReference(context.executionId, node.id, portKey, type, filePath, {
    mimeType,
    originalFileName: fileName,
    compositeHash: item.composite_hash,
    metadata: { kind: 'system-library-item' },
  })
  return { type, value: { compositeHash: item.composite_hash, mimeType, fileName }, storagePath: reference.storagePath, metadata: reference.metadata }
}

const listLimit = (value: unknown) => Math.min(LIST_LIMIT_MAX, parsePositiveIntegerish(value) ?? 20)

/** The list, its count, and its first item as media when that port is wired. */
async function completeLibraryList(context: ExecutionContext, node: GraphWorkflowNode, items: LibraryItem[], itemPort: string) {
  const nodeArtifacts: Record<string, RuntimeArtifact> = {
    images: buildRuntimeArtifact('json', items, { kind: 'system-library-items' }),
    count: buildRuntimeArtifact('number', items.length),
  }
  if (items[0] && context.workflow.graph.edges.some((edge) => edge.source_node_id === node.id && edge.source_port_key === itemPort)) {
    throwIfExecutionAborted(context, node.id)
    nodeArtifacts[itemPort] = await libraryItemArtifact(context, node, itemPort, items[0])
  }
  completeSystemNode(context, node, nodeArtifacts)
}

/** The group a node names; it must still exist. */
function requireGroupId(value: unknown) {
  const groupId = parsePositiveIntegerish(value)
  if (groupId === null) throw new Error('그룹을 골라줘.')
  if (!GroupModel.findById(groupId)) throw new Error(`그룹을 찾을 수 없어: ${groupId}`)
  return groupId
}

/** Search the library by auto tags and conditions. */
export async function executeLibrarySearchNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  _moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const kind = (['image', 'video', 'all'] as const).find((entry) => entry === resolvedInputs.media_kind) ?? 'image'
  const sort = resolvedInputs.sort === 'random' ? 'random' : 'newest'
  const items = await findLibraryItems(kind, libraryFilterOf(resolvedInputs), sort, listLimit(resolvedInputs.limit))
  await completeLibraryList(context, node, items, 'first')
}

/** List a library group's items, newest first, or pick one at random. */
export async function executeGroupImagesNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  _moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const groupId = requireGroupId(resolvedInputs.library_group_id)
  const random = resolvedInputs.mode === 'random'
  const items = await findLibraryItems('all', { groupId, search: null, ratingLimit: null }, random ? 'random' : 'newest', random ? 1 : listLimit(resolvedInputs.limit))
  if (items.length === 0) throw new Error('그룹에 이미지가 없어.')
  await completeLibraryList(context, node, items, 'image')
}

/** Library hashes a value names: refs and lists of them, also inside JSON text. */
function libraryHashesIn(value: unknown): string[] {
  if (typeof value === 'string') {
    const parsed = parseJsonishInput(value, null)
    return parsed && typeof parsed === 'object' ? libraryHashesIn(parsed) : []
  }
  if (!value || typeof value !== 'object') return []
  const record = value as Record<string, unknown>
  const hash = record.composite_hash ?? record.compositeHash
  return isMediaHash(hash) ? [hash] : Object.values(record).flatMap(libraryHashesIn)
}

/** Target group for add-to-group: explicit path (auto-creating), legacy id when path is unset, else run's default group. */
function resolveAddToGroupTargetId(context: ExecutionContext, resolvedInputs: Record<string, any>): number {
  const rawPath = resolvedInputs.group_path
  if (typeof rawPath === 'string' && rawPath.trim().length > 0) {
    return GroupPathService.resolveOrCreate(rawPath).groupId
  }

  if (
    rawPath === undefined
    && resolvedInputs.library_group_id !== undefined
    && resolvedInputs.library_group_id !== null
    && resolvedInputs.library_group_id !== ''
  ) {
    return requireGroupId(resolvedInputs.library_group_id)
  }

  if (context.outputGroupId) {
    if (!GroupModel.findById(context.outputGroupId)) throw new Error(`그룹을 찾을 수 없어: ${context.outputGroupId}`)
    return context.outputGroupId
  }

  throw new Error('그룹 경로를 적거나 실행 결과 그룹을 지정해줘.')
}

/** Put library items into a group the way the library does (manual members); items already there stay as they are. */
export async function executeAddToGroupNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  _moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  // A media artifact names its library item in its metadata; a list names its items in its value.
  const metadata = (getIncomingPortArtifact(context, node.id, 'image')?.metadata ?? {}) as Record<string, unknown>
  const own = [metadata.actualCompositeHash, metadata.compositeHash, metadata.composite_hash].find(isMediaHash)
  const hashes = [...new Set(own ? [own] : libraryHashesIn(resolvedInputs.image))]
  if (hashes.length === 0) throw new Error('그룹에 넣을 라이브러리 이미지가 없어.')
  throwIfExecutionAborted(context, node.id)
  const groupId = resolveAddToGroupTargetId(context, resolvedInputs)
  const result = await ImageGroupModel.addImagesManuallyInPages(groupId, hashes)
  if (result.errors.length > 0) throw new Error(`그룹에 못 넣은 항목이 있어: ${result.errors.join(', ')}`)
  completeSystemNode(context, node, {
    images: buildRuntimeArtifact('json', hashes.map((composite_hash) => ({ composite_hash })), { kind: 'system-group-members' }),
    count: buildRuntimeArtifact('number', result.addedCount),
  })
}

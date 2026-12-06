import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { after, before, mock, test } from 'node:test'
import sharp from 'sharp'
import { findGraphPublishBlockers, GRAPH_NODE_META } from '@conai/shared'
import { getAuthDb, initializeAuthDb } from '../src/database/authDb'
import { closeApiGenerationDb, initializeApiGenerationDb } from '../src/database/apiGenerationDb'
import { closeDatabase, db, initializeDatabase } from '../src/database/init'
import { closeUserSettingsDb, getUserSettingsDb, initializeUserSettingsDb } from '../src/database/userSettingsDb'
import { AuthPermissionGroup } from '../src/models/AuthPermissionGroup'
import { GroupModel, ImageGroupModel } from '../src/models/Group'
import { GraphWorkflowModel } from '../src/models/GraphWorkflow'
import { MediaMetadataModel } from '../src/models/Image/MediaMetadataModel'
import { RatingScoreModel } from '../src/models/RatingScore'
import { invalidateConfiguredAuthCache } from '../src/services/auth/sessionAccess'
import { AutoTagIndexService } from '../src/services/autoTagIndexService'
import { BackgroundQueueService } from '../src/services/backgroundQueue'
import { ingestMedia } from '../src/services/codex-chat/chatCardAssets'
import { assertRunnerInputsAllowed } from '../src/services/graph-workflow-executor/graphRunRules'
import { NODE_OPTION_SOURCES } from '../src/services/graph-workflow-executor/node-option-sources'
import { executeAddToGroupNode, executeGroupImagesNode, executeLibrarySearchNode } from '../src/services/graph-workflow-executor/system-library-operations'
import { executeRandomImageFromLibrary } from '../src/services/graph-workflow-executor/system-reference-operations'
import { GraphWorkflowExecutor } from '../src/services/graphWorkflowExecutor'

/**
 * Library search, group image and add-to-group nodes, and the group/tag/rating filter of the random library nodes, on
 * real library rows. Library: a (cat, group G), b (cat dog), c (dog, group G), d (no tags).
 */

type Edge = [source: string, sourcePort: string, target: string, targetPort: string]
const hashes = { a: '', b: '', c: '', d: '' }
let groupG = 0
let lowTier = 0

const moduleIdOf = (operationKey: string) => getUserSettingsDb()
  .prepare("SELECT id FROM module_definitions WHERE json_extract(internal_fixed_values, '$.operation_key') = ?")
  .pluck().get(operationKey) as number

function graphOf(nodes: Record<string, [operationKey: string, inputValues?: Record<string, unknown>]>, edges: Edge[], runInputs: string[] = []) {
  const graphNodes = Object.entries(nodes).map(([id, [operationKey, input_values]]) => ({ id, module_id: moduleIdOf(operationKey), position: { x: 0, y: 0 }, input_values: input_values ?? {} }))
  return {
    nodes: graphNodes,
    edges: edges.map(([source_node_id, source_port_key, target_node_id, target_port_key], index) => ({ id: `e${index}`, source_node_id, source_port_key, target_node_id, target_port_key })),
    metadata: {
      exposed_inputs: runInputs.map((key) => {
        const [nodeId, portKey] = key.split('.')
        return { id: key, node_id: nodeId, port_key: portKey, label: portKey, data_type: 'text', required: false, module_id: graphNodes.find((node) => node.id === nodeId)!.module_id, direction: 'input' }
      }),
    },
  } as never
}

/** Run one handler; `wired` lists the output ports with an edge, as only those become media. */
async function run(operation: (...args: any[]) => unknown, inputs: Record<string, unknown>, wired: string[] = [], extraContext: Record<string, unknown> = {}) {
  const edges = wired.map((port) => ({ id: port, source_node_id: 'n', source_port_key: port, target_node_id: 'x', target_port_key: 'in' }))
  const context = { executionId: 7, workflow: { id: 1, graph: { nodes: [], edges } }, artifactsByNode: new Map(), signal: new AbortController().signal, getAbortReason: () => null, ...extraContext }
  await operation(context, { id: 'n' }, { name: 'node' }, inputs)
  return context.artifactsByNode.get('n') as Record<string, { type: string; value: any; storagePath?: string; metadata?: any }>
}

const listed = (artifacts: Record<string, { value: any }>) => (artifacts.images.value as Array<{ composite_hash: string }>).map((item) => item.composite_hash).sort()
const sorted = (...keys: Array<keyof typeof hashes>) => keys.map((key) => hashes[key]).sort()
const membersOf = (groupId: number) => db.prepare('SELECT composite_hash, collection_type FROM image_groups WHERE group_id = ? ORDER BY composite_hash').all(groupId) as Array<{ composite_hash: string; collection_type: string }>

before(async () => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  initializeApiGenerationDb()
  // Metadata extraction runs in the background and would outlive the databases this file closes.
  mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})

  const colors = { a: '#d04030', b: '#30d040', c: '#3040d0', d: '#d0d030' }
  for (const key of Object.keys(colors) as Array<keyof typeof colors>) {
    hashes[key] = (await ingestMedia(await sharp({ create: { width: 16, height: 16, channels: 3, background: colors[key] } }).png().toBuffer())).compositeHash
  }
  // The background metadata pass is stubbed here; a listed item must be one that pass has finished.
  db.prepare("UPDATE media_metadata SET postprocess_status = 'ready'").run()
  const tag = (key: keyof typeof hashes, tags: string[]) => {
    const json = JSON.stringify({ tagger: { general: Object.fromEntries(tags.map((name) => [name, 0.9])) } })
    db.prepare('UPDATE media_metadata SET auto_tags = ? WHERE composite_hash = ?').run(json, hashes[key])
    AutoTagIndexService.syncForHash(hashes[key], json)
  }
  tag('a', ['cat'])
  tag('b', ['cat', 'dog'])
  tag('c', ['dog'])

  groupG = GroupModel.create({ name: 'Library node G' })
  ImageGroupModel.addImagesToGroupManually(groupG, [hashes.a, hashes.c])

  // Two tiers: a below 10, b at 10 and above; c and d stay unrated.
  for (const tier of RatingScoreModel.getAllTiers()) RatingScoreModel.deleteTier(tier.id)
  lowTier = RatingScoreModel.createTier({ tier_name: 'Mild', min_score: 0, max_score: 10, tier_order: 1, feed_visibility: 'show' } as never).id
  RatingScoreModel.createTier({ tier_name: 'Strong', min_score: 10, max_score: null, tier_order: 2, feed_visibility: 'show' } as never)
  db.prepare('UPDATE media_metadata SET rating_score = ? WHERE composite_hash = ?').run(2, hashes.a)
  db.prepare('UPDATE media_metadata SET rating_score = ? WHERE composite_hash = ?').run(50, hashes.b)
})

after(async () => {
  getAuthDb().close()
  closeUserSettingsDb()
  closeApiGenerationDb()
  closeDatabase()
  const { logger } = await import('../src/utils/logger')
  await new Promise<void>((resolve) => logger.close(resolve))
})

test('library search: tags match auto tags (all of them), rating caps, the first item points at its library file', async () => {
  assert.deepEqual(listed(await run(executeLibrarySearchNode, { search_tags: 'cat' })), sorted('a', 'b'))
  assert.deepEqual(listed(await run(executeLibrarySearchNode, { search_tags: 'cat, dog' })), sorted('b'))
  // Conditions take the group editor's chip rules too.
  assert.deepEqual(listed(await run(executeLibrarySearchNode, { search_tags: 'dog', search_filter: [{ scope: 'auto_tag', operator: 'NOT', value: 'cat' }] })), sorted('c'))
  assert.deepEqual(listed(await run(executeLibrarySearchNode, { search_tags: 'cat', max_rating: String(lowTier) })), sorted('a'))
  assert.deepEqual(listed(await run(executeLibrarySearchNode, {})), sorted('a', 'b', 'c', 'd'))
  assert.equal((await run(executeLibrarySearchNode, { limit: 2 })).count.value, 2)
  assert.equal((await run(executeLibrarySearchNode, { media_kind: 'video' })).count.value, 0)

  const wired = await run(executeLibrarySearchNode, { search_tags: 'dog', sort: 'random' }, ['first'])
  assert.equal(wired.first.type, 'image')
  assert.ok([hashes.b, hashes.c].includes(wired.first.value.compositeHash))
  assert.equal(wired.first.metadata.compositeHash, wired.first.value.compositeHash)
  assert.ok(wired.first.storagePath)
  assert.equal((await run(executeLibrarySearchNode, { search_tags: 'cat' })).first, undefined, 'an unwired item port reads no file')
  await assert.rejects(run(executeLibrarySearchNode, { search_filter: 'cat' }), /JSON/)
})

test('group images: the list and the random pick come only from that group', async () => {
  assert.deepEqual(listed(await run(executeGroupImagesNode, { library_group_id: groupG })), sorted('a', 'c'))
  for (let i = 0; i < 12; i++) {
    const picked = await run(executeGroupImagesNode, { library_group_id: String(groupG), mode: 'random' }, ['image'])
    assert.equal(picked.count.value, 1)
    assert.ok([hashes.a, hashes.c].includes(picked.image.value.compositeHash))
  }
  await assert.rejects(run(executeGroupImagesNode, {}), /그룹을 골라줘/)
  await assert.rejects(run(executeGroupImagesNode, { library_group_id: GroupModel.create({ name: 'Library node empty' }) }), /그룹에 이미지가 없어/)
})

test('add to group: supports group_path (existing and nested), legacy library_group_id, and execution default group fallback', async () => {
  const target = GroupModel.create({ name: 'Library node target' })
  const items = [{ composite_hash: hashes.b }, { composite_hash: hashes.d }, { composite_hash: hashes.b }]
  assert.equal((await run(executeAddToGroupNode, { image: items, group_path: 'Library node target' })).count.value, 2)
  assert.equal((await run(executeAddToGroupNode, { image: JSON.stringify(items), group_path: 'Library node target' })).count.value, 0)
  assert.deepEqual(membersOf(target), sorted('b', 'd').map((composite_hash) => ({ composite_hash, collection_type: 'manual' })))

  // Nested path auto-creates missing parent and child groups.
  assert.equal((await run(executeAddToGroupNode, { image: [{ composite_hash: hashes.a }], group_path: 'Auto Created/Nested Target' })).count.value, 1)
  const parent = db.prepare('SELECT id FROM groups WHERE name = ? AND parent_id IS NULL').get('Auto Created') as { id: number } | undefined
  assert.ok(parent)
  const child = db.prepare('SELECT id FROM groups WHERE name = ? AND parent_id = ?').get('Nested Target', parent.id) as { id: number } | undefined
  assert.ok(child)
  assert.deepEqual(membersOf(child.id), [{ composite_hash: hashes.a, collection_type: 'manual' }])

  // Legacy saved graphs with library_group_id (and no group_path) keep working.
  const legacyTarget = GroupModel.create({ name: 'Library node legacy target' })
  assert.equal((await run(executeAddToGroupNode, { image: [{ composite_hash: hashes.c }], library_group_id: legacyTarget })).count.value, 1)
  assert.deepEqual(membersOf(legacyTarget), [{ composite_hash: hashes.c, collection_type: 'manual' }])

  // Empty group_path falls back to execution outputGroupId (and takes precedence over legacy id when group_path is explicitly empty).
  const defaultTarget = GroupModel.create({ name: 'Library node default target' })
  assert.equal((await run(executeAddToGroupNode, { image: [{ composite_hash: hashes.d }], group_path: '' }, [], { outputGroupId: defaultTarget })).count.value, 1)
  assert.deepEqual(membersOf(defaultTarget), [{ composite_hash: hashes.d, collection_type: 'manual' }])

  // Missing execution default group or neither path nor default group errors cleanly.
  await assert.rejects(run(executeAddToGroupNode, { image: items }, [], { outputGroupId: 999_999 }), /그룹을 찾을 수 없어: 999999/)
  await assert.rejects(run(executeAddToGroupNode, { image: items }), /그룹 경로를 적거나 실행 결과 그룹을 지정해줘/)
  await assert.rejects(run(executeAddToGroupNode, { image: 'data:image/png;base64,AAAA', group_path: 'Library node target' }), /라이브러리 이미지가 없어/)

  // Cancelled run aborts before creating any group path.
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(run(executeAddToGroupNode, { image: [{ composite_hash: hashes.a }], group_path: 'Cancelled/Never Created' }, [], { signal: controller.signal }))
  assert.equal(db.prepare('SELECT id FROM groups WHERE name = ?').get('Cancelled'), undefined)
})

test('random library image: a group, tag or rating filter picks only matching items; empty filters keep the old pick', async () => {
  const picks = async (inputs: Record<string, unknown>) => {
    const seen = new Set<string>()
    for (let i = 0; i < 12; i++) seen.add((await run(executeRandomImageFromLibrary, inputs)).image_ref.value.composite_hash)
    return [...seen].sort()
  }
  assert.ok((await picks({ library_group_id: groupG })).every((hash) => [hashes.a, hashes.c].includes(hash)))
  assert.deepEqual(await picks({ library_group_id: groupG, search_tags: 'cat' }), sorted('a'))
  assert.deepEqual(await picks({ max_rating: lowTier }), sorted('a'))
  await assert.rejects(run(executeRandomImageFromLibrary, { library_group_id: groupG, search_tags: 'nothing_like_this' }), /조건에 맞는 라이브러리 이미지가 없어/)

  const wholeLibrary = mock.method(MediaMetadataModel, 'getRandomImage')
  try {
    // Fields left empty in the editor arrive as '' or blanks.
    const picked = await run(executeRandomImageFromLibrary, { library_group_id: '', search_tags: '  ', max_rating: null })
    assert.ok(Object.values(hashes).includes(picked.image_ref.value.composite_hash))
    assert.equal(wholeLibrary.mock.callCount(), 1)
    await run(executeRandomImageFromLibrary, { library_group_id: groupG })
    assert.equal(wholeLibrary.mock.callCount(), 1, 'a filter never falls back to the whole library')
  } finally {
    wholeLibrary.mock.restore()
  }
})

test('a run: group random image goes to the final result and into another group by path or execution default', async () => {
  const target = GroupModel.create({ name: 'Library node run target' })
  const graph = graphOf({
    pick: ['system.group_images', { library_group_id: groupG, mode: 'random' }],
    add: ['system.add_to_group', { group_path: 'Library node run target' }],
    final: ['system.final_result'],
  }, [['pick', 'image', 'add', 'image'], ['pick', 'image', 'final', 'value']])
  const result = await GraphWorkflowExecutor.execute(GraphWorkflowModel.create({ name: 'library nodes', graph }), {})
  const row = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(result.executionId) as { status: string; error_message: string | null; outputs: string }
  assert.equal(row.status, 'completed', row.error_message ?? '')
  const [output] = JSON.parse(row.outputs) as Array<{ composite_hash: string }>
  assert.ok([hashes.a, hashes.c].includes(output.composite_hash))
  assert.deepEqual(membersOf(target).map((member) => member.composite_hash), [output.composite_hash])

  // When add_to_group leaves group_path empty, the run's outputGroupId receives the item.
  const fallbackTarget = GroupModel.create({ name: 'Library node run fallback target' })
  const fallbackGraph = graphOf({
    pick: ['system.group_images', { library_group_id: groupG, mode: 'random' }],
    add: ['system.add_to_group'],
    final: ['system.final_result'],
  }, [['pick', 'image', 'add', 'image'], ['pick', 'image', 'final', 'value']])
  const fallbackResult = await GraphWorkflowExecutor.execute(GraphWorkflowModel.create({ name: 'library nodes fallback', graph: fallbackGraph }), { outputGroupId: fallbackTarget })
  const fallbackRow = getUserSettingsDb().prepare('SELECT status, error_message, outputs FROM graph_executions WHERE id = ?').get(fallbackResult.executionId) as { status: string; error_message: string | null; outputs: string }
  assert.equal(fallbackRow.status, 'completed', fallbackRow.error_message ?? '')
  const [fallbackOutput] = JSON.parse(fallbackRow.outputs) as Array<{ composite_hash: string }>
  assert.ok([hashes.a, hashes.c].includes(fallbackOutput.composite_hash))
  assert.deepEqual(membersOf(fallbackTarget).map((member) => member.composite_hash), [fallbackOutput.composite_hash])
})

test('guests cannot set the ports that browse the library or pick the group written to', () => {
  assert.deepEqual(GRAPH_NODE_META['system.library_search'].guestBlockedPorts, ['search_tags', 'search_filter', 'max_rating'])
  assert.deepEqual(GRAPH_NODE_META['system.group_images'].guestBlockedPorts, ['library_group_id'])
  assert.deepEqual(GRAPH_NODE_META['system.add_to_group'].guestBlockedPorts, ['group_path'])
  for (const key of ['system.random_image_from_library', 'system.random_video_from_library']) {
    assert.deepEqual(GRAPH_NODE_META[key].guestBlockedPorts, ['library_group_id', 'search_tags', 'max_rating'])
  }

  const reached = graphOf({
    path: ['system.constant_text', { text: 'Library node target' }],
    add: ['system.add_to_group'],
    search: ['system.library_search'],
  }, [['path', 'text', 'add', 'group_path']], ['path.text', 'search.limit'])
  assert.deepEqual(findGraphPublishBlockers(reached), [{ inputNodeId: 'path', label: 'text', nodeId: 'add', portKey: 'group_path' }])

  // A signed-in runner who cannot read the library may not pick tags either.
  getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('library-admin', 'unused', 'admin')").run()
  const runner = Number(getAuthDb().prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('library-runner', 'unused', 'guest')").run().lastInsertRowid)
  AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: 'library-runner', permissionKeys: ['page.generation.view'] }).id, runner)
  invalidateConfiguredAuthCache()
  const tagged = graphOf({ search: ['system.library_search'] }, [], ['search.search_tags'])
  assert.throws(() => assertRunnerInputsAllowed(tagged, { 'search.search_tags': 'cat' }, { requester: { accountId: runner, accountType: null } }), { name: 'GraphRunInputError' })
})

test('option sources list groups by path and rating tiers in order', async () => {
  const child = GroupModel.create({ name: 'Child', parent_id: groupG })
  const groups = await NODE_OPTION_SOURCES.library_groups({ accountId: null })
  assert.ok(groups.some((option) => option.value === String(child) && option.label === 'Library node G/Child'))
  assert.deepEqual((await NODE_OPTION_SOURCES.rating_tiers({ accountId: null })).map((option) => option.label), ['Mild', 'Strong'])
})

import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import { initializeAuthDb, getAuthDb } from '../src/database/authDb'
import { initializeDatabase, closeDatabase } from '../src/database/init'
import { initializeUserSettingsDb, closeUserSettingsDb, getUserSettingsDb } from '../src/database/userSettingsDb'
import { ComfyUIServerModel } from '../src/models/ComfyUIServer'
import { GenerationQueueModel } from '../src/models/GenerationQueue'
import { PromptCollectionModel } from '../src/models/PromptCollection'
import { PromptGroupModel } from '../src/models/PromptGroup'
import { SIMILARITY_THRESHOLDS } from '../src/types/similarity'
import { executeApiRequestNode, executeBase64EncodeNode } from '../src/services/graph-workflow-executor/system-api-operations'
import { executeConstantNumberNode } from '../src/services/graph-workflow-executor/system-constant-operations'
import { executeFindSimilarImages } from '../src/services/graph-workflow-executor/system-image-analysis-operations'
import { executeJsonExtractNode } from '../src/services/graph-workflow-executor/system-json-operations'
import { executeLogicCompareNode, executeLogicValuePresenceNode } from '../src/services/graph-workflow-executor/system-logic-operations'
import { executeRandomPromptFromGroup } from '../src/services/graph-workflow-executor/system-prompt-operations'
import { executeReadRuntimeStatusNode } from '../src/services/graph-workflow-executor/system-runtime-operations'
import { executeRandomTextChoiceNode, executeWildcardTransformNode } from '../src/services/graph-workflow-executor/system-text-operations'

type NodeOperation = (context: any, node: any, moduleDefinition: any, inputs: Record<string, any>) => unknown

/** Run one node operation and read back its output values by port. */
async function run(operation: NodeOperation, inputs: Record<string, unknown>) {
  const context = { executionId: 1, workflow: { id: 1 }, artifactsByNode: new Map(), signal: new AbortController().signal, getAbortReason: () => null }
  await operation(context, { id: 'n' }, { name: 'node' }, inputs)
  const artifacts = context.artifactsByNode.get('n') as Record<string, { value: unknown }>
  return Object.fromEntries(Object.entries(artifacts).map(([port, artifact]) => [port, artifact.value])) as Record<string, any>
}

/** Distinct outputs of one port over repeated runs. */
async function outputsOf(runs: number, operation: NodeOperation, inputs: Record<string, unknown>, port: string) {
  const values = new Set<unknown>()
  for (let index = 0; index < runs; index += 1) values.add((await run(operation, inputs))[port])
  return values
}

test('node inputs read blank, null and numeric text the way the nodes document', { timeout: 60000 }, async (t) => {
  initializeAuthDb()
  await initializeDatabase()
  initializeUserSettingsDb()
  t.after(async () => {
    getAuthDb().close()
    closeUserSettingsDb()
    closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
  })

  await t.test('random prompt from group: a blank seed draws at random, a seed picks its index', async () => {
    const groupId = PromptGroupModel.create({ group_name: 'node-values' })
    for (let index = 0; index < 10; index += 1) PromptCollectionModel.addOrIncrement(`prompt-${index}`, groupId)
    for (const seed of ['', '   ', null]) {
      assert.ok((await outputsOf(20, executeRandomPromptFromGroup, { group_id: groupId, seed }, 'prompt')).size > 1, `seed ${JSON.stringify(seed)}`)
    }
    assert.equal((await run(executeRandomPromptFromGroup, { group_id: groupId, seed: '3' })).prompt, 'prompt-3')
  })

  await t.test('random text choice: blank rows in number mode are not candidates', async () => {
    const options = [{ key: 'a', value: '' }, { key: 'b', value: '5' }, { key: 'c', value: '   ' }]
    assert.deepEqual([...await outputsOf(20, executeRandomTextChoiceNode, { output_type: 'number', options }, 'text')], [5])
  })

  await t.test('compare: numeric text equals the number, objects ignore key order, ordering needs two numbers', async () => {
    const cases: Array<[unknown, string, unknown, boolean]> = [
      [1, 'equals', '1', true],
      ['1', 'not_equals', 1, false],
      [{ a: 1, b: [2] }, 'equals', { b: [2], a: 1 }, true],
      [{ a: 1 }, 'equals', { a: 2 }, false],
      ['', 'equals', 0, false],
      ['', 'greater_than', -1, false],
      [null, 'less_than', 1, false],
      [false, 'greater_than_or_equal', 0, false],
      ['  ', 'less_than_or_equal', 0, false],
      ['10', 'greater_than', '9', true],
      ['2026-12-04', 'greater_than', '2026-11-30', true],
      ['abc', 'greater_than', 5, false],
    ]
    for (const [left, operator, right, expected] of cases) {
      assert.equal((await run(executeLogicCompareNode, { left, operator, right })).result, expected, `${JSON.stringify(left)} ${operator} ${JSON.stringify(right)}`)
    }
  })

  await t.test('value presence: exists means connected to any value, not_empty also rejects blanks', async () => {
    const cases: Array<[string, unknown, boolean]> = [
      ['exists', '', true], ['exists', [], true], ['exists', {}, true], ['exists', 0, true],
      ['exists', null, false], ['exists', undefined, false],
      ['not_empty', '', false], ['not_empty', 'x', true], ['empty', '  ', true], ['empty', [1], false],
    ]
    for (const [mode, value, expected] of cases) {
      assert.equal((await run(executeLogicValuePresenceNode, { mode, value })).result, expected, `${mode} ${JSON.stringify(value)}`)
    }
  })

  await t.test('find similar images: blank limit and threshold use the defaults', async () => {
    const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#336699' } }).png().toBuffer()
    const image = `data:image/png;base64,${png.toString('base64')}`
    for (const blank of ['', '  ', null]) {
      const { matches } = await run(executeFindSimilarImages, { image, limit: blank, threshold: blank })
      assert.deepEqual(matches.query, { threshold: SIMILARITY_THRESHOLDS.SIMILAR, limit: 12, include_prompt: true }, JSON.stringify(blank))
    }
  })

  await t.test('constant number: blank text is a missing value, not 0', async () => {
    for (const blank of ['', '   ', null, undefined]) {
      await assert.rejects(run(executeConstantNumberNode, { number: blank }), /올바른 숫자 입력이 필요해/, JSON.stringify(blank))
    }
    assert.equal((await run(executeConstantNumberNode, { number: ' 0 ' })).number, 0)
  })

  await t.test('JSON extract: only the value\'s own keys resolve', async () => {
    for (const path of ['constructor', 'a.hasOwnProperty', '__proto__']) {
      await assert.rejects(run(executeJsonExtractNode, { json: { a: {} }, path }), /JSON 경로를 찾을 수 없어/, path)
    }
    assert.equal((await run(executeJsonExtractNode, { json: '{"a":{"b":2}}', path: 'a.b' })).json, 2)
  })

  await t.test('base64 encode: objects and arrays encode as JSON text', async () => {
    for (const value of [{ a: 1, list: [1, 2] }, [1, 'two']]) {
      const { base64 } = await run(executeBase64EncodeNode, { value })
      assert.equal(Buffer.from(base64, 'base64').toString('utf8'), JSON.stringify(value))
    }
  })

  await t.test('apply wildcards: the three tool outputs make the same picks', async () => {
    const db = getUserSettingsDb()
    const wildcard = db.prepare("INSERT INTO wildcards (name, parent_id, include_children, only_children, type, chain_option) VALUES (?, NULL, 0, 0, 'wildcard', 'replace')")
    const item = db.prepare('INSERT INTO wildcard_items (wildcard_id, tool, content, weight, order_index) VALUES (?, ?, ?, 1, ?)')
    const shared = Number(wildcard.run('values-shared').lastInsertRowid)
    const perTool = Number(wildcard.run('values-per-tool').lastInsertRowid)
    for (let index = 0; index < 10; index += 1) {
      item.run(shared, 'general', `shared-${index}`, index)
      for (const tool of ['general', 'nai', 'comfyui']) item.run(perTool, tool, `${tool}-${index}`, index)
    }
    for (let round = 0; round < 10; round += 1) {
      const { general, nai, comfyui } = await run(executeWildcardTransformNode, { text: '++values-shared++, ++values-per-tool++' })
      assert.equal(nai, general.replace('general-', 'nai-'))
      assert.equal(comfyui, general.replace('general-', 'comfyui-'))
    }
  })

  await t.test('API request: body mode, value types and error bodies', async (sub) => {
    let sent: { headers: Headers; body: unknown } | undefined
    let reply = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    sub.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
      sent = { headers: new Headers(init?.headers), body: init?.body }
      return reply()
    })
    const request = (inputs: Record<string, unknown>) => run(executeApiRequestNode, { url: 'http://127.0.0.1:1', method: 'POST', ...inputs })
    const image = `data:image/png;base64,${Buffer.from('png bytes').toString('base64')}`

    await request({ body_mode: 'json', payload: { image } })
    assert.equal(sent?.headers.get('content-type'), 'application/json')
    assert.deepEqual(JSON.parse(String(sent?.body)), { image })
    await request({ body_mode: 'auto', payload: { image } })
    assert.ok(sent?.body instanceof FormData, 'auto still sends file data as multipart')

    const values = [
      { key: 'zip', value: '007' }, { key: 'id', value: '12345678901234567890' }, { key: 'price', value: '1.50' },
      { key: 'count', value: '42' }, { key: 'flag', value: 'true' },
    ]
    const headers = [{ key: 'X-Zip', value: '007' }, { key: 'X-Null', value: 'null' }, { key: 'X-Json', value: '{ "a": 1 }' }]
    await request({ body_mode: 'json', values, headers })
    assert.deepEqual(JSON.parse(String(sent?.body)), { zip: '007', id: '12345678901234567890', price: '1.50', count: 42, flag: true })
    assert.deepEqual([sent?.headers.get('x-zip'), sent?.headers.get('x-null'), sent?.headers.get('x-json')], ['007', 'null', '{ "a": 1 }'])

    reply = () => new Response('Bad Gateway', { status: 502, headers: { 'content-type': 'application/json' } })
    await assert.rejects(request({ payload: { a: 1 } }), /HTTP 502.*Bad Gateway/)
    reply = () => new Response('plain words', { status: 200, headers: { 'content-type': 'application/json' } })
    assert.equal((await request({ payload: { a: 1 } })).response, 'plain words')
  })

  await t.test('runtime status: a server tag counts only the jobs those servers can take', async () => {
    for (const tag of ['fast', 'slow']) {
      ComfyUIServerModel.create({ name: `values-${tag}`, endpoint: 'http://127.0.0.1:1', backend_type: 'modal', routing_tags_json: JSON.stringify([tag]) })
    }
    GenerationQueueModel.create({ service_type: 'comfyui', requested_server_tag: 'slow', request_payload: {} })
    for (const [serverTag, waiting] of [['fast', 0], ['slow', 1], ['', 1]] as const) {
      assert.equal((await run(executeReadRuntimeStatusNode, { server_tag: serverTag })).queue_waiting, waiting, serverTag || 'no tag')
    }
  })
})

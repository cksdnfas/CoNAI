import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-custom-js-'))
process.env.RUNTIME_BASE_PATH = root
for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
  process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
}

const port = (key: string, data_type: string) => ({ key, label: key, data_type, required: false })

function makeModule(folder: string, outputs: Array<[string, string]>) {
  return {
    id: 1,
    name: 'Custom Sample',
    engine_type: 'custom_js',
    source_path: folder,
    template_defaults: { entry: 'index.js' },
    exposed_inputs: [],
    output_ports: outputs.map(([key, type]) => port(key, type)),
  } as never
}

function writeNode(code: string) {
  const folder = fs.mkdtempSync(path.join(root, 'node-'))
  fs.writeFileSync(path.join(folder, 'index.js'), code)
  return folder
}

function makeContext() {
  return { executionId: 7, workflow: { id: 1, name: 'wf' }, artifactsByNode: new Map(), signal: undefined } as never
}

test('custom node survives console.log, keeps an "outputs" port, logs and metadata, and runs without backend secrets', async () => {
  const { executeCustomJsModule } = await import('../src/services/graph-workflow-executor/execute-custom-js')
  process.env.CONAI_TEST_SECRET = 'leak-me'
  const folder = writeNode(`
    module.exports = async (ctx) => {
      console.log('hello from user code')
      process.stdout.write('stray stdout\\n')
      ctx.log('ctx line')
      return { outputs: { text: String(process.env.CONAI_TEST_SECRET) }, metadata: { note: 'kept' } }
    }
  `)
  const context = makeContext() as { artifactsByNode: Map<string, Record<string, { value: unknown; metadata: Record<string, unknown> }>> }
  // Declared "outputs" port: the result is flat, so {outputs: {...}} is the port value, not the wrapper.
  const flat = writeNode(`module.exports = async () => { console.log('x'); return { outputs: { a: 1 }, text: 'hi' } }`)
  await executeCustomJsModule(context as never, { id: 'n1' } as never, makeModule(flat, [['text', 'text'], ['outputs', 'json']]), {})
  assert.deepEqual(context.artifactsByNode.get('n1')?.outputs.value, { a: 1 })
  assert.equal(context.artifactsByNode.get('n1')?.text.value, 'hi')
  assert.deepEqual((context.artifactsByNode.get('n1')?.text.metadata.logs as Array<{ message: string }>).map((log) => log.message), ['x'])

  // Wrapper form with no "outputs" port declared.
  await executeCustomJsModule(context as never, { id: 'n2' } as never, makeModule(folder, [['text', 'text']]), {})
  const text = context.artifactsByNode.get('n2')?.text
  assert.equal(text?.value, 'undefined', 'backend env must not reach the child')
  assert.equal(text?.metadata.note, 'kept')
  assert.deepEqual((text?.metadata.logs as Array<{ message: string }>).map((log) => log.message), ['hello from user code', 'ctx line'])
})

test('custom node binary outputs stay inside the node or run temp folder', async () => {
  const { executeCustomJsModule, isPathInside } = await import('../src/services/graph-workflow-executor/execute-custom-js')
  assert.equal(isPathInside('/a/node', '/a/node/out.png'), true)
  assert.equal(isPathInside('/a/node', '/a/node-evil/out.png'), false)
  assert.equal(isPathInside('/a/node', '/a/other.png'), false)

  const secret = path.join(root, 'secret.png')
  fs.writeFileSync(secret, 'secret')
  for (const target of [secret, '../' + path.basename(secret)]) {
    const folder = writeNode(`module.exports = async () => ({ image: ${JSON.stringify(target)} })`)
    await assert.rejects(
      executeCustomJsModule(makeContext(), { id: 'n3' } as never, makeModule(folder, [['image', 'image']]), {}),
      /must stay inside/,
    )
  }
})

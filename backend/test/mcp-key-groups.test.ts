import './support/testTemp'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { Request } from 'express'

/** HTTP MCP keys hold the permissions of one permission group, like an account; there are no per-key permissions. */
test('mcp keys: a key holds its permission group\'s permissions and nothing else', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-mcp-key-groups-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  ;(await import('../src/database/authDb')).initializeAuthDb()
  const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
  const { mcpHttpSettingsService, MCP_HTTP_SCOPES } = await import('../src/services/mcpHttpSettingsService')
  const { isContextToolAllowed, requireMcpToolAccess } = await import('../src/mcp/toolAccess')

  const viewers = AuthPermissionGroup.createCustomGroup({ name: '이미지 조회', permissionKeys: ['content.read'] })
  const keyContext = (keyGroup: string | null) => ({ scopes: [...MCP_HTTP_SCOPES], keyId: 'k', keyGroup })

  await t.test('local stdio keeps its token private and grants all scopes only on direct loopback', async () => {
    const { registerLocalStdioEndpoint, authenticateLocalStdioRequest, clearLocalStdioEndpoint } =
      await import('../src/mcp/localStdioBridge')
    const filename = 'mcp-local-endpoint.json'
    const file = path.join(root, 'config', filename)
    const request = (remoteAddress: string, headers: Request['headers'] = {}) =>
      ({ socket: { remoteAddress, localAddress: remoteAddress }, headers } as Request)
    const loopback = request('127.0.0.1')
    registerLocalStdioEndpoint('http', 1666)
    const { token } = JSON.parse(fs.readFileSync(file, 'utf8'))
    try {
      assert.equal(fs.existsSync(path.join(root, 'temp', filename)), false)
      assert.match(token, /^conai_stdio_[\w-]{43}$/)
      const auth = authenticateLocalStdioRequest(loopback, token)
      assert.ok(auth)
      assert.equal(auth.source, 'stdio')
      assert.deepEqual(auth.scopes, [...MCP_HTTP_SCOPES])
      assert.ok(auth.scopes.includes('backup') && auth.scopes.includes('restore'))
      assert.equal(authenticateLocalStdioRequest(loopback, 'wrong-token'), null)
      assert.equal(authenticateLocalStdioRequest(request('192.0.2.1'), token), null)
      assert.equal(authenticateLocalStdioRequest(request('127.0.0.1', { 'x-forwarded-for': '192.0.2.1' }), token), null)
    } finally {
      clearLocalStdioEndpoint()
    }
    assert.equal(fs.existsSync(file), false)
    assert.equal(authenticateLocalStdioRequest(loopback, token), null)
  })

  await t.test('a key is created and updated with an existing group only', () => {
    assert.throws(() => mcpHttpSettingsService.createApiKey('키', 'no-such-group'), /permission group/)
    assert.throws(() => mcpHttpSettingsService.createApiKey('키', ''), /permission group/)
    const settings = mcpHttpSettingsService.createApiKey('조회 키', viewers.group_key)
    const key = settings.keys.find((item) => item.name === '조회 키')!
    assert.equal(key.groupKey, viewers.group_key)
    assert.equal('scopes' in key, false, 'no per-key permissions are stored')
    const auth = mcpHttpSettingsService.authenticate(key.apiKey)!
    assert.equal(auth.keyGroup, viewers.group_key)
    assert.deepEqual(auth.scopes, [...MCP_HTTP_SCOPES], 'scopes no longer narrow a key; its group does')
    assert.throws(() => mcpHttpSettingsService.updateApiKey(key.id, '조회 키', 'no-such-group'), /permission group/)
    assert.equal(mcpHttpSettingsService.updateApiKey(key.id, '조회 키', 'guest').keys.find((item) => item.id === key.id)!.groupKey, 'guest')
  })

  await t.test('a key from before groups (per-key scopes) starts with no group', () => {
    const file = path.join(root, 'config', 'mcp-http.json')
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'))
    stored.keys = [{ id: 'mcpkey_legacy', name: '옛 키', apiKey: `conai_mcp_${'a'.repeat(43)}`, scopes: ['read', 'generate'], createdAt: stored.updatedAt, updatedAt: stored.updatedAt }]
    fs.writeFileSync(file, JSON.stringify(stored))
    ;(mcpHttpSettingsService as unknown as { settings: unknown }).settings = null
    const legacy = mcpHttpSettingsService.loadSettings().keys[0]
    assert.equal(legacy.groupKey, null)
    assert.equal('scopes' in legacy, false)
    assert.equal(mcpHttpSettingsService.authenticate(legacy.apiKey)!.keyGroup, null)
  })

  await t.test('tools follow the group: what it holds is offered and runs, the rest is refused', () => {
    const context = keyContext(viewers.group_key)
    assert.equal(isContextToolAllowed(context, 'search_images'), true)
    assert.doesNotThrow(() => requireMcpToolAccess(context, 'search_images'))
    assert.equal(isContextToolAllowed(context, 'list_files'), true, 'reading covers files too')
    assert.equal(isContextToolAllowed(context, 'create_file_folder'), false, 'content.edit is not in the group')
    assert.throws(() => requireMcpToolAccess(context, 'create_file_folder'), /Permission required: content\.edit/)
    // Generating, also into an existing group, needs only a group; a group path may create a group, which edits.
    assert.doesNotThrow(() => requireMcpToolAccess(context, 'generate_nai', {}))
    assert.doesNotThrow(() => requireMcpToolAccess(context, 'generate_nai', { group_id: 1 }))
    assert.throws(() => requireMcpToolAccess(context, 'generate_nai', { group_path: 'new/place' }), /Permission required: content\.edit/)
  })

  await t.test('no group, a deleted group, or chat setup: nothing', () => {
    assert.equal(isContextToolAllowed(keyContext(null), 'search_images'), false)
    assert.throws(() => requireMcpToolAccess(keyContext(null), 'search_images'), /Permission required/)
    const gone = AuthPermissionGroup.createCustomGroup({ name: '지울 그룹', permissionKeys: ['content.read'] })
    AuthPermissionGroup.deleteCustomGroup(gone.id)
    assert.equal(isContextToolAllowed(keyContext(gone.group_key), 'search_images'), false)
    // A key is signed in only through its group: without one, even generating (which needs no right) is refused.
    for (const groupless of [keyContext(null), keyContext(gone.group_key)]) {
      assert.equal(isContextToolAllowed(groupless, 'generate_nai'), false)
      assert.throws(() => requireMcpToolAccess(groupless, 'generate_nai', {}), /Permission required/)
      assert.equal(isContextToolAllowed(groupless, 'resize_images'), false)
    }
    assert.equal(isContextToolAllowed(keyContext('guest'), 'generate_nai'), true, 'any group signs a key in')
    assert.doesNotThrow(() => requireMcpToolAccess(keyContext('guest'), 'generate_nai', {}))
    assert.equal(isContextToolAllowed(keyContext('admin'), 'list_chat_profiles'), false, 'configure is chat-only, never a key')
  })

  await t.test('changing the group\'s permissions changes the key at once', () => {
    AuthPermissionGroup.updateCustomGroup(viewers.id, { name: '이미지 조회', permissionKeys: ['content.read', 'content.edit'] })
    assert.equal(isContextToolAllowed(keyContext(viewers.group_key), 'create_file_folder'), true)
  })

  await t.test('shared files over a key: read tools only, audio-only signed downloads, import_audio, no private attachments', { timeout: 120000 }, async (tt) => {
    process.env.FRONTEND_DIST_PATH = path.join(root, 'no-frontend')
    const auth = (await import('../src/database/authDb')).getAuthDb()
    const main = await import('../src/database/init')
    await main.initializeDatabase()
    const user = await import('../src/database/userSettingsDb')
    user.initializeUserSettingsDb()
    ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
    const audioDbModule = await import('../src/database/audioDb')
    audioDbModule.initializeAudioDb()
    const express = (await import('express')).default
    const http = await import('node:http')
    const { mcpRoutes } = await import('../src/mcp/index')
    const app = express()
    app.use(mcpRoutes)
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      auth.close()
      user.closeUserSettingsDb()
      audioDbModule.closeAudioDb()
      main.closeDatabase()
      await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
      assert.ok(path.basename(root).startsWith('conai-mcp-key-groups-'))
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    })

    const { FileStoreService, chatAttachmentOwner } = await import('../src/services/fileStoreService')
    const { ensureFileStoreDirectories, fileStoreIncoming } = await import('../src/services/fileStorePaths')
    const { requireFileStoreReader } = await import('../src/services/fileStoreAccess')
    const audioService = await import('../src/services/audio/audioService')
    const { createMcpServer } = await import('../src/mcp/server')
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
    ensureFileStoreDirectories()
    const ffmpeg = createRequire(__filename)('ffmpeg-static') as string
    const wav = path.join(root, 'tone.wav')
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.3', '-ac', '1', wav], { windowsHide: true })
    const put = (owner: string, name: string) => {
      const incoming = path.join(fileStoreIncoming, `key-${Math.random().toString(36).slice(2)}.part`)
      fs.copyFileSync(wav, incoming)
      return FileStoreService.upload(owner, null, [{ path: incoming, originalname: name, size: fs.statSync(incoming).size } as never], true)[0]
    }
    const song = put('bootstrap', 'song.wav')
    const secret = put(chatAttachmentOwner(null), 'secret.wav')
    const notes = FileStoreService.writeText('bootstrap', null, 'notes.txt', 'hello', { create: true })

    const reader = AuthPermissionGroup.createCustomGroup({ name: '파일 읽기', permissionKeys: ['content.read'] })
    const editor = AuthPermissionGroup.createCustomGroup({ name: '파일 편집', permissionKeys: ['content.read', 'content.edit'] })
    const connect = async (keyGroup: string | null) => {
      const mcp = createMcpServer({ scopes: [...MCP_HTTP_SCOPES], source: 'http', keyId: 'file-key', keyGroup, baseUrl: origin })
      const client = new Client({ name: 'key-files-test', version: '1' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
      tt.after(async () => { await client.close(); await mcp.close() })
      return client
    }
    type McpClient = Awaited<ReturnType<typeof connect>>
    const call = async (client: McpClient, name: string, args: Record<string, unknown>) => {
      try {
        const reply = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
        return { isError: reply.isError === true, text: reply.content[0]?.text ?? '', data: reply.isError ? null : JSON.parse(reply.content[0].text) }
      } catch (error) { return { isError: true, text: String(error), data: null } }
    }
    const FILE_READ_TOOLS = ['get_file_download', 'get_file_info', 'list_file_versions', 'list_files', 'read_file_text', 'read_file_version', 'search_files']
    const fileTools = async (client: McpClient) => (await client.listTools()).tools.map((tool) => tool.name)
      .filter((name) => /file/.test(name) && !/audio|chat_attachment|lore/.test(name)).sort()

    const readerClient = await connect(reader.group_key)
    const editorClient = await connect(editor.group_key)
    assert.deepEqual(await fileTools(readerClient), FILE_READ_TOOLS)
    assert.deepEqual(await fileTools(editorClient), FILE_READ_TOOLS, 'even with content.edit a key gets no write, cleanup or delete file tools')
    const groupless = await connect(null)
    assert.deepEqual(await fileTools(groupless), [])
    assert.equal((await call(groupless, 'list_files', {})).isError, true)
    assert.equal(requireFileStoreReader({ keyGroup: reader.group_key, keyId: 'k' }), 'mcp-key:k')
    for (const context of [{ keyGroup: null, keyId: 'k' }, {}]) {
      assert.throws(() => requireFileStoreReader(context), (error: unknown) => (error as { status?: number }).status === 403)
    }

    const listed = await call(readerClient, 'list_files', {})
    assert.equal(listed.isError, false, listed.text)
    assert.deepEqual(listed.data.entries.map((entry: { name: string }) => entry.name).sort(), ['notes.txt', 'song.wav'], 'private chat attachments stay out')
    assert.equal((await call(readerClient, 'get_file_info', { file_id: secret.id })).isError, true)
    assert.equal((await call(readerClient, 'read_file_text', { file_id: notes.id })).data.text, 'hello')

    const download = await call(readerClient, 'get_file_download', { file_id: song.id })
    assert.equal(download.isError, false, download.text)
    assert.deepEqual([download.data.name, download.data.size_bytes, 'download_path' in download.data], ['song.wav', fs.statSync(wav).size, false])
    const url = download.data.artifact.download_url as string
    assert.ok(url.startsWith(`${origin}/mcp/artifacts/`))
    assert.ok(Date.parse(download.data.artifact.expires_at) - Date.now() <= 15 * 60 * 1000)
    const fetched = await fetch(url)
    assert.equal(fetched.status, 200)
    assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(fetched.headers.get('content-type'), 'audio/wav')
    assert.match(fetched.headers.get('content-disposition') ?? '', /^attachment; filename\*=UTF-8''song\.wav$/)
    assert.ok(Buffer.from(await fetched.arrayBuffer()).equals(fs.readFileSync(wav)))
    assert.match((await call(readerClient, 'get_file_download', { file_id: notes.id })).text, /오디오 파일만/)
    assert.equal((await call(readerClient, 'get_file_download', { file_id: secret.id })).isError, true)

    const realNow = Date.now()
    const clock = tt.mock.method(Date, 'now', () => realNow + 16 * 60 * 1000)
    assert.equal((await fetch(url)).status, 401, 'expired after 15 minutes')
    clock.mock.restore()

    // import_audio needs content.edit; a key links shared files only, never a private attachment.
    const project = audioService.createAudioProject({ name: '키 가져오기' }, null)
    assert.equal((await call(readerClient, 'import_audio', { group_id: project.inbox_group_id, file_id: song.id })).isError, true)
    const imported = await call(editorClient, 'import_audio', { group_id: project.inbox_group_id, file_id: song.id })
    assert.equal(imported.isError, false, imported.text)
    assert.equal(imported.data.origin, 'imported')
    assert.equal((await call(editorClient, 'import_audio', { group_id: project.inbox_group_id, file_id: song.id })).data.candidate_id, imported.data.candidate_id)
    const privateImport = await call(editorClient, 'import_audio', { group_id: project.inbox_group_id, file_id: secret.id })
    assert.equal(privateImport.isError, true)
    assert.match(privateImport.text, /찾을 수 없어/)

    FileStoreService.delete('bootstrap', [song.id], { trash: true })
    assert.equal((await fetch(url)).status, 404, 'a deleted or trashed file is gone at once, even with a valid URL')
  })
})

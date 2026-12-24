import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'

test('agent-pc routes and HTTP/WS display proxy enforce admin access, secret isolation, and same-origin', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-agent-pc-proxy-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  process.env.FRONTEND_DIST_PATH = path.join(root, 'no-frontend')

  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const auth = authModule.getAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
  const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
  const { attachAgentPcDisplayUpgradeProxy, closeAgentPcDisplayTunnels } = await import('../src/services/agentPcProxy')

  // Fake upstream KasmVNC + Agent PC /files server (HTTP + WebSocket requiring BasicAuth / Bearer).
  const expectedAuth = `Basic ${Buffer.from('admin:super-secret-pass', 'utf8').toString('base64')}`
  const expectedBearer = 'Bearer test-mcp-secret'
  const seenAuthHeaders: string[] = []
  const upstreamFiles = new Map<string, Buffer>([
    ['notes/sample.txt', Buffer.from('hello-from-agent-pc', 'utf8')],
  ])
  const upstreamServer = http.createServer((req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1')
    if (parsed.pathname === '/files' || parsed.pathname.startsWith('/files/')) {
      if (req.headers.authorization !== expectedBearer) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'Unauthorized' }))
        return
      }
      if (parsed.pathname === '/files/list' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            root: '.',
            entries: [...upstreamFiles.entries()].map(([p, buf]) => ({
              path: p,
              type: 'file',
              size: buf.length,
              modifiedAt: new Date().toISOString(),
            })),
            truncated: false,
          }),
        )
        return
      }
      if (parsed.pathname === '/files/download' && req.method === 'GET') {
        const rel = parsed.searchParams.get('path') || ''
        const buf = upstreamFiles.get(rel)
        if (!buf) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Not found' }))
          return
        }
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Length': String(buf.length),
          'Content-Disposition': `attachment; filename="${path.basename(rel)}"`,
        })
        res.end(buf)
        return
      }
      if (parsed.pathname === '/files/upload' && (req.method === 'PUT' || req.method === 'POST')) {
        const rel = parsed.searchParams.get('path') || ''
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const buf = Buffer.concat(chunks)
          upstreamFiles.set(rel, buf)
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ path: rel, size: buf.length, mimeType: 'application/octet-stream' }))
        })
        return
      }
      if (parsed.pathname === '/files' && req.method === 'DELETE') {
        const rel = parsed.searchParams.get('path') || ''
        upstreamFiles.delete(rel)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ deleted: true, path: rel }))
        return
      }
    }

    seenAuthHeaders.push(String(req.headers.authorization ?? ''))
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="KasmVNC"' })
      res.end('Unauthorized')
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'X-Frame-Options': 'DENY',
      'Set-Cookie': 'upstream_leak=1',
      'WWW-Authenticate': 'Basic realm="KasmVNC"',
    })
    res.end(`<html><body>upstream:${req.url}</body></html>`)
  })
  const wss = new WebSocketServer({ noServer: true })
  upstreamServer.on('upgrade', (req, socket, head) => {
    seenAuthHeaders.push(String(req.headers.authorization ?? ''))
    if (req.headers.authorization !== expectedAuth) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
      socket.destroy()
      return
    }
    // Mirror KasmVNC's requirement that /websockify upgrades carry a valid Origin header.
    if (!req.headers.origin || req.headers.origin !== upstreamBase) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => ws.send(`echo:${data.toString()}`))
    })
  })
  await new Promise<void>((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve))
  const upstreamPort = (upstreamServer.address() as { port: number }).port
  const upstreamBase = `http://127.0.0.1:${upstreamPort}`

  // CoNAI Express app + upgrade proxy using shared fake session middleware.
  const express = (await import('express')).default
  const { registerAppRoutes } = await import('../src/startup/registerAppRoutes')
  const app = express()
  const sessions = new Map<string, Record<string, unknown>>()
  const sessionMiddleware: import('express').RequestHandler = (req, _res, next) => {
    const idHeader = req.headers['x-test-account']
    const id = Number(Array.isArray(idHeader) ? idHeader[0] : idHeader) || undefined
    const sid = `test-${id ?? 'anonymous'}`
    if (!sessions.has(sid)) {
      sessions.set(sid, { authenticated: Boolean(id), accountId: id, accountType: id ? 'admin' : undefined })
    }
    Object.assign(req, { sessionID: sid, session: sessions.get(sid) })
    next()
  }
  app.use(express.json({ limit: '1mb' }))
  app.use(sessionMiddleware)
  const pass = (_req: unknown, _res: unknown, next: () => void) => next()
  registerAppRoutes(app, {
    uploadsDir: path.join(root, 'uploads'),
    tempDir: path.join(root, 'temp'),
    saveDir: path.join(root, 'save'),
    mcpLimiter: pass,
    readOnlyLimiter: pass,
    uploadLimiter: pass,
  })
  const server = http.createServer(app)
  attachAgentPcDisplayUpgradeProxy(server, sessionMiddleware)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  const origin = `http://127.0.0.1:${port}`

  t.after(async () => {
    closeAgentPcDisplayTunnels()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    await new Promise<void>((resolve) => upstreamServer.close(() => resolve()))
    await new Promise<void>((resolve) => server.close(() => resolve()))
    auth.close()
    user.closeUserSettingsDb()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    assert.ok(path.basename(root).startsWith('conai-agent-pc-proxy-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const addAccount = (name: string, type: 'admin' | 'guest') =>
    Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', ?)").run(name, type).lastInsertRowid)
  const adminId = addAccount('admin-agentpc', 'admin')
  auth.prepare("INSERT INTO auth_account_group_memberships (account_id, group_id) SELECT ?, id FROM auth_permission_groups WHERE group_key = 'admin'").run(adminId)
  const viewerGroup = AuthPermissionGroup.createCustomGroup({ name: 'viewer', permissionKeys: ['content.read'] })
  const guestId = addAccount('guest-agentpc', 'guest')
  AuthPermissionGroup.addAccountMembership(viewerGroup.id, guestId)
  invalidateConfiguredAuthCache()

  const callJson = async (urlPath: string, accountId: number, method = 'GET', body?: unknown) => {
    const res = await fetch(`${origin}${urlPath}`, {
      method,
      headers: {
        ...(accountId > 0 ? { 'x-test-account': String(accountId) } : {}),
        'Content-Type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }

  await t.test('HTTP management endpoints require active admin and never leak VNC passwords', async () => {
    assert.equal((await callJson('/api/agent-pc/instances', 0)).status, 401)
    assert.equal((await callJson('/api/agent-pc/instances', guestId)).status, 403)

    const created = await callJson('/api/agent-pc/instances', adminId, 'POST', {
      id: 'pc1',
      name: '테스트 PC',
      mcpUrl: `${upstreamBase}/mcp`,
      displayUrl: upstreamBase,
      vncUser: 'admin',
      vncPassword: 'super-secret-pass',
    })
    assert.equal(created.status, 201)
    assert.equal(created.body.data.id, 'pc1')
    assert.equal(created.body.data.hasVncPassword, true)
    assert.equal('vncPassword' in created.body.data, false)
    assert.equal(created.body.data.displayPath, '/api/agent-pc/instances/pc1/display/')

    // Adding another PC under a used ID must not replace the first one and its password.
    const taken = await callJson('/api/agent-pc/instances', adminId, 'POST', { id: 'pc1', name: '다른 PC', mcpUrl: 'http://other:3000/mcp', displayUrl: 'http://other:3001' })
    assert.equal(taken.status, 409)
    assert.equal((await callJson('/api/agent-pc/instances', adminId)).body.data.find((pc: { id: string }) => pc.id === 'pc1').name, '테스트 PC')

    // Omitting vncPassword on PUT keeps the stored password intact.
    const updated = await callJson('/api/agent-pc/instances/pc1', adminId, 'PUT', {
      id: 'pc1',
      name: '테스트 PC 2',
      mcpUrl: `${upstreamBase}/mcp`,
      displayUrl: upstreamBase,
      vncUser: 'admin',
    })
    assert.equal(updated.status, 200)
    assert.equal(updated.body.data.hasVncPassword, true)
    assert.equal('vncPassword' in updated.body.data, false)

    // Guest cannot access the display proxy over HTTP either.
    const guestDisplay = await fetch(`${origin}/api/agent-pc/instances/pc1/display/`, {
      headers: { 'x-test-account': String(guestId) },
    })
    assert.equal(guestDisplay.status, 403)
  })

  await t.test('HTTP display proxy redirects bare /display, injects BasicAuth, strips upstream headers, and blocks traversal', async () => {
    const redirectRes = await fetch(`${origin}/api/agent-pc/instances/pc1/display?autoconnect=1`, {
      headers: { 'x-test-account': String(adminId) },
      redirect: 'manual',
    })
    assert.equal(redirectRes.status, 302)
    assert.equal(redirectRes.headers.get('location'), '/api/agent-pc/instances/pc1/display/?autoconnect=1')

    const okRes = await fetch(`${origin}/api/agent-pc/instances/pc1/display/?autoconnect=1`, {
      headers: { 'x-test-account': String(adminId) },
    })
    assert.equal(okRes.status, 200)
    const html = await okRes.text()
    assert.ok(html.includes('upstream:/?autoconnect=1'))
    assert.equal(okRes.headers.get('www-authenticate'), null)
    assert.equal(okRes.headers.get('set-cookie'), null)
    assert.equal(okRes.headers.get('x-frame-options'), null)
    assert.ok(String(okRes.headers.get('content-security-policy')).includes("frame-ancestors 'self'"))

    // Traversal sent raw (like `curl --path-as-is`, bypassing client URL normalization) must be rejected 400 before reaching upstream.
    const beforeCount = seenAuthHeaders.length
    const traversalStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method: 'GET',
          path: '/api/agent-pc/instances/pc1/display/%2e%2e/secret',
          headers: { 'x-test-account': String(adminId) },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end()
    })
    assert.equal(traversalStatus, 400)
    assert.equal(seenAuthHeaders.length, beforeCount)
  })

  await t.test('WebSocket display upgrade proxy enforces same-origin, admin session, and tunnels frames', async () => {
    const expectWsReject = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent-pc/instances/pc1/display/websockify`, { headers })
        ws.once('open', () => {
          ws.close()
          reject(new Error('Expected WebSocket handshake to be rejected'))
        })
        ws.once('unexpected-response', (_req, res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        ws.once('error', () => {
          // Handled via unexpected-response
        })
      })

    // Missing Origin -> 403
    assert.equal(await expectWsReject({ 'x-test-account': String(adminId) }), 403)
    // Cross-origin Origin -> 403
    assert.equal(await expectWsReject({ Origin: 'https://evil.example', 'x-test-account': String(adminId) }), 403)
    // Same-origin anonymous -> 401
    assert.equal(await expectWsReject({ Origin: origin }), 401)
    // Same-origin guest -> 403
    assert.equal(await expectWsReject({ Origin: origin, 'x-test-account': String(guestId) }), 403)

    // Same-origin active admin -> 101 + clean bidirectional echo through BasicAuth upstream
    const echoed = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/agent-pc/instances/pc1/display/websockify`, {
        headers: { Origin: origin, 'x-test-account': String(adminId) },
      })
      ws.once('open', () => ws.send('hello-kasmvnc'))
      ws.once('message', (data) => {
        ws.close()
        resolve(data.toString())
      })
      ws.once('error', reject)
    })
    assert.equal(echoed, 'echo:hello-kasmvnc')
  })

  await t.test('bundled agent-pc plugin manifest validates against the host schema', async () => {
    const { parsePluginManifest } = await import('../src/services/plugins/pluginRegistry')
    const raw = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../plugins/agent-pc/plugin.json'), 'utf8'),
    ) as unknown
    const manifest = parsePluginManifest(raw)
    assert.equal(manifest.id, 'agent-pc')
    assert.deepEqual(manifest.skills, ['skills/agent-pc'])
    assert.equal(manifest.pages.length, 1)
    assert.equal(manifest.pages[0].actions.length, 7)
    assert.equal(manifest.pages[0].actions.find((action) => action.id === 'agent-pc.delete_items')?.tier, 'commit')
  })

  await t.test('workspace move and delete never leave the workspace, follow a link, or replace a folder', async () => {
    const { deleteWorkspaceEntry, moveWorkspaceEntry } = await import('../../docker/agent-pc/pc-tools.mjs')
    const workspace = path.join(root, 'workspace')
    const outside = path.join(root, 'outside')
    for (const folder of ['a/b', ' a', 'c/a', 'real']) fs.mkdirSync(path.join(workspace, folder), { recursive: true })
    fs.mkdirSync(outside)
    for (const file of ['1.txt', 'c/1.txt', 'real/kept.txt']) fs.writeFileSync(path.join(workspace, file), file)
    fs.writeFileSync(path.join(outside, 'kept.txt'), 'outside')
    fs.symlinkSync(path.join(workspace, 'real'), path.join(workspace, 'link'), 'junction')
    fs.symlinkSync(outside, path.join(workspace, 'escape'), 'junction')

    await assert.rejects(moveWorkspaceEntry(workspace, '1.txt', 'c/1.txt'), { status: 409 })
    await assert.rejects(moveWorkspaceEntry(workspace, 'a', 'c/a', { overwrite: true }), { status: 409 })
    await assert.rejects(moveWorkspaceEntry(workspace, 'a', 'a/b/a'), /into itself/)
    await assert.rejects(moveWorkspaceEntry(workspace, '1.txt', '../1.txt'), /escapes/)
    await assert.rejects(moveWorkspaceEntry(workspace, '1.txt', 'escape/1.txt'), /escapes/)
    await assert.rejects(deleteWorkspaceEntry(workspace, 'a'), /recursive/)
    for (const rootPath of ['', '.', '/', 'a/..']) await assert.rejects(deleteWorkspaceEntry(workspace, rootPath, { recursive: true }))
    assert.equal(fs.readFileSync(path.join(workspace, 'c/1.txt'), 'utf8'), 'c/1.txt')

    await moveWorkspaceEntry(workspace, '1.txt', 'c/1.txt', { overwrite: true })
    assert.equal(fs.readFileSync(path.join(workspace, 'c/1.txt'), 'utf8'), '1.txt')
    // A name is taken as it is: " a" is not "a".
    await deleteWorkspaceEntry(workspace, ' a', { recursive: true })
    assert.equal(fs.existsSync(path.join(workspace, 'a/b')), true)
    await deleteWorkspaceEntry(workspace, 'link', { recursive: true })
    await deleteWorkspaceEntry(workspace, 'escape', { recursive: true })
    await deleteWorkspaceEntry(workspace, 'a', { recursive: true })
    assert.deepEqual(fs.readdirSync(workspace).sort(), ['c', 'real'])
    assert.equal(fs.existsSync(path.join(workspace, 'real/kept.txt')), true)
    assert.equal(fs.existsSync(path.join(outside, 'kept.txt')), true)
  })

  await t.test('one-click profile setup locks toolAllowlist to x_<id>_* even before MCP discovery succeeds', async () => {
    const { ExternalApiProvider } = await import('../src/models/ExternalApiProvider')
    const { ModelSlotStore } = await import('../src/services/codex-chat/modelSlots')
    const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
    ExternalApiProvider.create({
      provider_name: 'agentpc-test-llm',
      display_name: 'Test LLM',
      provider_type: 'llm_ollama',
      base_url: 'http://unused.invalid',
    })
    const slotId = ModelSlotStore.ensure('agentpc-test-llm', 'test-model')!

    const setup = await callJson('/api/agent-pc/instances/pc1/setup', adminId, 'POST', {
      registerMcp: false,
      createProfile: true,
      profileName: '격리 테스트 PC',
      modelSlotId: slotId,
      linkSkill: false,
    })
    assert.equal(setup.status, 200)
    const profileId = setup.body.data.profileId as number
    assert.ok(profileId > 0)
    const profile = ChatProfileStore.find(profileId)!
    assert.ok(Array.isArray(profile.toolAllowlist))
    assert.equal(profile.toolAllowlist.length, 11)
    assert.ok(profile.toolAllowlist.includes('agent_pc_pull_file'))
    assert.ok(profile.toolAllowlist.includes('agent_pc_push_file'))
    assert.ok(
      profile.toolAllowlist.every(
        (name) => name.startsWith('x_pc1_') || name === 'agent_pc_pull_file' || name === 'agent_pc_push_file',
      ),
    )
    assert.ok(profile.systemPrompt.includes('Do not call any tools'))
    assert.equal(/[가-힣]/.test(profile.systemPrompt.replaceAll('테스트 PC 2', '')), false)

    // Bundled SKILL.md description and instructions must stay English for reliable model adherence.
    const skillMd = fs.readFileSync(
      path.resolve(__dirname, '../../plugins/agent-pc/skills/agent-pc/SKILL.md'),
      'utf8',
    )
    const skillBody = skillMd.replace(/^---[\s\S]*?---\s*/, '')
    const descMatch = /^description:\s*(.+)$/m.exec(skillMd)
    assert.ok(descMatch && descMatch[1].length > 20)
    assert.equal(/[가-힣]/.test(descMatch[1]), false)
    assert.equal(/[가-힣]/.test(skillBody), false)
  })

  await t.test('binary file bridge lists, downloads, pulls to CoNAI file store, and pushes back with admin guard', async () => {
    const { saveExternalMcpServer } = await import('../src/services/externalMcp/externalMcpServers')
    saveExternalMcpServer({
      id: 'pc1',
      name: 'PC1',
      enabled: true,
      transport: 'http',
      url: `${upstreamBase}/mcp`,
      headers: [{ name: 'Authorization', value: expectedBearer }],
      command: null,
      args: [],
      env: [],
      scope: 'configure',
      timeoutSeconds: 60,
      disabledTools: [],
    })

    // Non-admin must be blocked from all file transfer routes.
    assert.equal((await callJson('/api/agent-pc/instances/pc1/files', guestId)).status, 403)
    assert.equal((await callJson('/api/agent-pc/instances/pc1/files/pull', guestId, 'POST', { remotePath: 'notes/sample.txt' })).status, 403)

    // List workspace files via Bearer-authenticated bridge.
    const listRes = await callJson('/api/agent-pc/instances/pc1/files', adminId)
    assert.equal(listRes.status, 200)
    assert.equal(listRes.body.data.entries.length, 1)
    assert.equal(listRes.body.data.entries[0].path, 'notes/sample.txt')

    // Pull file from Agent PC into CoNAI shared file store.
    const pullRes = await callJson('/api/agent-pc/instances/pc1/files/pull', adminId, 'POST', {
      remotePath: 'notes/sample.txt',
    })
    assert.equal(pullRes.status, 200)
    const pulledFileId = pullRes.body.data.file_id as string
    assert.match(pulledFileId, /^[a-f0-9]{32}$/)
    assert.equal(pullRes.body.data.name, 'sample.txt')

    // Push the stored CoNAI file back into Agent PC under inbox/returned.txt and verify exact bytes.
    const pushRes = await callJson('/api/agent-pc/instances/pc1/files/push', adminId, 'POST', {
      fileId: pulledFileId,
      remotePath: 'inbox/returned.txt',
    })
    assert.equal(pushRes.status, 200)
    assert.equal(pushRes.body.data.path, 'inbox/returned.txt')
    assert.equal(upstreamFiles.get('inbox/returned.txt')?.toString('utf8'), 'hello-from-agent-pc')

    // Direct stream download returns exact bytes.
    const dlRes = await fetch(`${origin}/api/agent-pc/instances/pc1/files/download?path=inbox/returned.txt`, {
      headers: { 'x-test-account': String(adminId) },
    })
    assert.equal(dlRes.status, 200)
    assert.equal(await dlRes.text(), 'hello-from-agent-pc')

    // Delete file through bridge removes it upstream.
    const delRes = await callJson('/api/agent-pc/instances/pc1/files?path=inbox/returned.txt', adminId, 'DELETE')
    assert.equal(delRes.status, 200)
    assert.equal(upstreamFiles.has('inbox/returned.txt'), false)
  })
})

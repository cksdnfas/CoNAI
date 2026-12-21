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

  // Fake upstream KasmVNC server (HTTP + WebSocket requiring BasicAuth).
  const expectedAuth = `Basic ${Buffer.from('admin:super-secret-pass', 'utf8').toString('base64')}`
  const seenAuthHeaders: string[] = []
  const upstreamServer = http.createServer((req, res) => {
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
    assert.equal(manifest.pages[0].actions.length, 3)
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
    assert.ok(profile.toolAllowlist.length === 8)
    assert.ok(profile.toolAllowlist.every((name) => name.startsWith('x_pc1_')))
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
})

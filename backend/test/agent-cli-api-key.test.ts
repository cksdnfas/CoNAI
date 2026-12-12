import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

test('agent CLI API key parsing, validation, storage, usage gating, and admin guards', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-agent-cli-apikey-'))
  const codexHome = path.join(root, 'codex')
  const claudeDir = path.join(root, 'claude')
  fs.mkdirSync(codexHome, { recursive: true })
  fs.mkdirSync(claudeDir, { recursive: true })

  const originalEnv = {
    RUNTIME_BASE_PATH: process.env.RUNTIME_BASE_PATH,
    CODEX_HOME: process.env.CODEX_HOME,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  }
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  process.env.CODEX_HOME = codexHome
  process.env.CLAUDE_CONFIG_DIR = claudeDir
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN

  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const auth = authModule.getAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()

  t.after(async () => {
    auth.close()
    user.closeUserSettingsDb()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  const { parseCodexAvailabilityOutput, isCodexApiKeyConfiguredInAuthFile } = await import('../src/services/codexGenerationExecutor')
  const { parseAgentCliApiKey, validateAgentCliApiKey } = await import('../src/services/agentCliApiKeyValidation')
  const { claudeEnvironment, deleteClaudeApiKey, getStoredClaudeApiKey, hasStoredClaudeApiKey, isClaudeApiKeyActive, saveClaudeApiKey } = await import('../src/services/claudeCli')
  const { getAgentCliUsage, invalidateAgentCliUsage } = await import('../src/services/agentCliUsage')

  await t.test('parseCodexAvailabilityOutput recognizes modern and legacy API key status and scrubs key previews', () => {
    const modern = parseCodexAvailabilityOutput(
      'API key configured - sk-test-***67890\nAuthentication is checked when you send a request.',
      0,
      'codex',
    )
    assert.equal(modern.installed, true)
    assert.equal(modern.authenticated, true)
    assert.equal(modern.available, true)
    assert.equal(modern.authMode, 'api_key')
    assert.equal(modern.message, 'API key configured')
    assert.ok(!modern.rawOutput.includes('sk-test'))
    assert.ok(!modern.rawOutput.includes('67890'))

    const legacy = parseCodexAvailabilityOutput('Logged in using an API key - sk-old-***99999', 0, 'codex')
    assert.equal(legacy.authenticated, true)
    assert.equal(legacy.authMode, 'api_key')
    assert.ok(!legacy.rawOutput.includes('sk-old'))

    const chatgpt = parseCodexAvailabilityOutput('Logged in using ChatGPT', 0, 'codex')
    assert.equal(chatgpt.authenticated, true)
    assert.equal(chatgpt.authMode, 'ChatGPT')

    const loggedOut = parseCodexAvailabilityOutput('Not logged in', 1, 'codex')
    assert.equal(loggedOut.authenticated, false)
    assert.equal(loggedOut.available, false)
    assert.equal(loggedOut.authMode, null)
  })

  await t.test('validateAgentCliApiKey checks format and calls /v1/models without leaking secrets in errors', async () => {
    assert.throws(() => parseAgentCliApiKey(''), /API 키를 입력/)
    assert.throws(() => parseAgentCliApiKey('sk-key with space'), /형식이 올바르지/)
    assert.throws(() => parseAgentCliApiKey('sk-key\ninjection'), /형식이 올바르지/)

    const seen: Array<{ url: string; headers: Record<string, string> }> = []
    let nextStatus = 200
    const mockFetch = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> })
      return new Response('{}', { status: nextStatus })
    })
    try {
      const claudeKey = await validateAgentCliApiKey('claude', '  sk-ant-valid-123  ')
      assert.equal(claudeKey, 'sk-ant-valid-123')
      assert.equal(seen[0].url, 'https://api.anthropic.com/v1/models?limit=1')
      assert.equal(seen[0].headers['x-api-key'], 'sk-ant-valid-123')
      assert.equal(seen[0].headers['anthropic-version'], '2023-06-01')

      const codexKey = await validateAgentCliApiKey('codex', 'sk-openai-valid-456')
      assert.equal(codexKey, 'sk-openai-valid-456')
      assert.equal(seen[1].url, 'https://api.openai.com/v1/models')
      assert.equal(seen[1].headers.Authorization, 'Bearer sk-openai-valid-456')

      nextStatus = 401
      await assert.rejects(
        () => validateAgentCliApiKey('claude', 'sk-ant-secret-never-echo'),
        (error: unknown) => error instanceof Error && /유효하지 않거나/.test(error.message) && !error.message.includes('sk-ant-secret-never-echo'),
      )
      nextStatus = 403
      await assert.rejects(
        () => validateAgentCliApiKey('codex', 'sk-openai-secret-never-echo'),
        (error: unknown) => error instanceof Error && /유효하지 않거나/.test(error.message) && !error.message.includes('sk-openai-secret-never-echo'),
      )
    } finally {
      mockFetch.mock.restore()
    }
  })

  await t.test('Claude Code stores encrypted API key, injects into claudeEnvironment, and skips OAuth usage polling', async () => {
    const secret = 'sk-ant-api03-test-encrypted-987654'
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-token-should-be-shadowed'
    fs.writeFileSync(path.join(claudeDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'stale', expiresAt: 0 } }))

    const mockFetch = t.mock.method(globalThis, 'fetch', async () => new Response('{"data":[]}', { status: 200 }))
    try {
      assert.equal(hasStoredClaudeApiKey(), false)
      await saveClaudeApiKey(secret)

      assert.equal(hasStoredClaudeApiKey(), true)
      assert.equal(getStoredClaudeApiKey(), secret)
      assert.equal(isClaudeApiKeyActive(), true)

      const rawRow = user.getUserSettingsDb()
        .prepare("SELECT api_key FROM external_api_providers WHERE provider_name = 'claude_code_api_key'")
        .get() as { api_key: string } | undefined
      assert.ok(rawRow?.api_key, 'encrypted key row exists')
      assert.notEqual(rawRow.api_key, secret, 'API key must be encrypted at rest')

      const envWithCreds = claudeEnvironment(claudeDir, true)
      assert.equal(envWithCreds.ANTHROPIC_API_KEY, secret)
      assert.equal(envWithCreds.CLAUDE_CODE_OAUTH_TOKEN, undefined)

      const envWithoutCreds = claudeEnvironment(claudeDir, false)
      assert.equal(envWithoutCreds.ANTHROPIC_API_KEY, undefined)

      invalidateAgentCliUsage('claude')
      const usage = await getAgentCliUsage('claude', true, true)
      assert.equal(usage.windows.length, 0)
      assert.match(usage.message ?? '', /구독 로그인일 때만/)

      await deleteClaudeApiKey()
      assert.equal(hasStoredClaudeApiKey(), false)
      assert.equal(getStoredClaudeApiKey(), null)
      assert.equal(isClaudeApiKeyActive(), false)
      const afterDeleteEnv = claudeEnvironment(claudeDir, true)
      assert.equal(afterDeleteEnv.ANTHROPIC_API_KEY, undefined)
      assert.equal(afterDeleteEnv.CLAUDE_CODE_OAUTH_TOKEN, 'oauth-token-should-be-shadowed')
    } finally {
      mockFetch.mock.restore()
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    }
  })

  await t.test('Codex API key auth.json skips subscription usage probe immediately', async () => {
    assert.equal(isCodexApiKeyConfiguredInAuthFile(), false)
    fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test-local' }), { mode: 0o600 })
    assert.equal(isCodexApiKeyConfiguredInAuthFile(), true)

    invalidateAgentCliUsage('codex')
    const usage = await getAgentCliUsage('codex', true)
    assert.equal(usage.windows.length, 0)
    assert.match(usage.message ?? '', /Codex 구독 로그인일 때만/)
    fs.rmSync(path.join(codexHome, 'auth.json'), { force: true })
  })

  await t.test('live CLI round-trip saves and clears API keys in isolated config dirs when CLIs are installed', async () => {
    const { deleteCodexApiKey, getCodexAgentCliStatus, saveCodexApiKey } = await import('../src/services/codexDeviceLogin')
    const { getClaudeStatus } = await import('../src/services/claudeCli')
    const mockFetch = t.mock.method(globalThis, 'fetch', async () => new Response('{"data":[]}', { status: 200 }))
    try {
      const codexBefore = await getCodexAgentCliStatus()
      if (codexBefore.installed) {
        assert.equal(codexBefore.authenticated, false)
        const codexSaved = await saveCodexApiKey('sk-test-live-roundtrip-1234567890')
        assert.equal(codexSaved.authenticated, true)
        assert.equal(codexSaved.available, true)
        assert.equal(codexSaved.authMethod, 'api_key')
        assert.equal(codexSaved.apiKeyStored, true)

        const codexCleared = await deleteCodexApiKey()
        assert.equal(codexCleared.authenticated, false)
        assert.equal(codexCleared.apiKeyStored, false)
      }

      const claudeBefore = await getClaudeStatus()
      if (claudeBefore.installed) {
        assert.equal(claudeBefore.authenticated, false)
        const claudeSaved = await saveClaudeApiKey('sk-ant-api03-live-roundtrip-1234567890')
        assert.equal(claudeSaved.authenticated, true)
        assert.equal(claudeSaved.available, true)
        assert.equal(claudeSaved.authMethod, 'api_key')
        assert.equal(claudeSaved.apiKeyStored, true)

        const claudeCleared = await deleteClaudeApiKey()
        assert.equal(claudeCleared.authenticated, false)
        assert.equal(claudeCleared.apiKeyStored, false)
      }
    } finally {
      mockFetch.mock.restore()
    }
  })

  await t.test('agent-cli API key routes remain admin-only and validate agent parameter', async () => {
    const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
    const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
    const express = (await import('express')).default
    const { agentCliRoutes } = await import('../src/routes/settings/agent-cli.routes')

    const addAccount = (name: string, type: 'admin' | 'guest') =>
      Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', ?)").run(name, type).lastInsertRowid)
    const adminId = addAccount('cli-admin', 'admin')
    auth.prepare("INSERT INTO auth_account_group_memberships (account_id, group_id) SELECT ?, id FROM auth_permission_groups WHERE group_key = 'admin'").run(adminId)
    const group = AuthPermissionGroup.createCustomGroup({ name: 'cli-guest', permissionKeys: ['content.read'] })
    const guestId = addAccount('cli-guest', 'guest')
    AuthPermissionGroup.addAccountMembership(group.id, guestId)
    invalidateConfiguredAuthCache()

    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const id = Number(req.header('x-test-account')) || undefined
      Object.assign(req, { sessionID: `sid-${id ?? 'anon'}`, session: { authenticated: Boolean(id), accountId: id } })
      next()
    })
    app.use('/api/settings', agentCliRoutes)
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`

    const req = async (url: string, method: string, accountId?: number, body?: unknown) => {
      const response = await fetch(origin + url, {
        method,
        headers: {
          ...(accountId ? { 'x-test-account': String(accountId) } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: response.status, cacheControl: response.headers.get('cache-control') }
    }

    for (const agent of ['claude', 'codex']) {
      assert.equal((await req(`/api/settings/agent-cli/${agent}/api-key`, 'PUT', undefined, { apiKey: 'sk-test' })).status, 401)
      assert.equal((await req(`/api/settings/agent-cli/${agent}/api-key`, 'DELETE', undefined)).status, 401)
      assert.equal((await req(`/api/settings/agent-cli/${agent}/api-key`, 'PUT', guestId, { apiKey: 'sk-test' })).status, 403)
      assert.equal((await req(`/api/settings/agent-cli/${agent}/api-key`, 'DELETE', guestId)).status, 403)
    }
    assert.equal((await req('/api/settings/agent-cli/unknown/api-key', 'PUT', adminId, { apiKey: 'sk-test' })).status, 400)
    const badEmpty = await req('/api/settings/agent-cli/claude/api-key', 'PUT', adminId, { apiKey: '' })
    assert.equal(badEmpty.status, 400)
    assert.equal(badEmpty.cacheControl, 'no-store')
  })
})

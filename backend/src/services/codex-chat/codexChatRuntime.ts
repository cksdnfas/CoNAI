import { isPathInside } from '../../utils/pathResolver'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomUUID } from 'crypto'
import type { McpRequester } from '../../mcp/context'
import { runtimePaths } from '../../config/runtimePaths'
import type { CodexAppServerClient } from './codexAppServerClient'

const INERT_FEATURES = new Set(['secret_auth_storage', 'enable_request_compression'])
/**
 * Host features chat keeps on. Codex reaches MCP tools only through code mode (`exec` in the code-mode host); with it
 * off every CoNAI tool disappears ("code-mode host is disabled"). Its JS has no require/process, and the read-only
 * sandbox still blocks writes; shell, the experimental `code_mode` and every other host tool stay off.
 */
const KEPT_FEATURES = new Set(['skip_host_skill_discovery', 'code_mode_host'])
const REQUIRED_FEATURES = ['shell_tool', 'unified_exec', 'hooks', 'plugins', 'apps', 'code_mode_host', 'code_mode', 'browser_use', 'computer_use', 'multi_agent', 'image_generation', 'view_image', 'skill_mcp_dependency_install', 'skip_host_skill_discovery']

/** Strictly parse the installed CLI inventory; absence/malformed output never means an empty capability set. */
export function parseChatFeatureInventory(output: string): Set<string> {
  const names = new Set<string>()
  for (const line of output.split(/\r?\n/).filter((line) => line.trim())) {
    const match = /^([a-z][a-z0-9_.]*)\s+(stable|experimental|under development|removed|deprecated)\s+(?:true|false)\s*$/.exec(line.trim())
    if (!match || names.has(match[1])) throw new Error('Codex feature inventory could not be verified.')
    if (match[2] !== 'removed') names.add(match[1])
  }
  if (REQUIRED_FEATURES.some((feature) => !names.has(feature))) throw new Error('This Codex CLI cannot enforce the required chat capability restrictions.')
  return names
}

export function chatFeatureOverrides(features: Set<string>): Record<string, boolean> {
  return Object.fromEntries([...features].map((feature) => [feature, KEPT_FEATURES.has(feature) || INERT_FEATURES.has(feature)]))
}

/**
 * The switches as the CLI's own flags: `-c features={…}` refuses names that `codex features list` itself prints
 * (0.179: pets, defer_goal_tools, …), the flags take every listed one and still refuse an unknown one.
 */
export function chatFeatureArgs(features: Set<string>) {
  return Object.entries(chatFeatureOverrides(features)).flatMap(([feature, enabled]) => [enabled ? '--enable' : '--disable', feature])
}

/** A switch with settings of its own reads back as a table: `guardianv3: { enabled, shadow_enabled }`. */
function effectiveFeature(features: Record<string, unknown> | undefined, name: string) {
  if (typeof features?.[name] === 'boolean') return features[name]
  const [parent, part = 'enabled'] = name.split('.')
  return (features?.[parent] as Record<string, unknown> | null | undefined)?.[part]
}

/**
 * Account-private state and bounded auth reuse, outside every served runtime media directory. `research`: a separate
 * home for web research runs (chatWebResearch), the one place web search is on.
 */
export function prepareChatRuntime(requester: McpRequester, purpose: 'chat' | 'research' = 'chat', projectId?: string) {
  if (projectId !== undefined && !/^[a-f0-9]{32}$/.test(projectId)) throw new Error('Invalid project identity')
  const accountRoot = path.join(runtimePaths.basePath, purpose === 'research' ? 'private-codex-research' : 'private-codex-chat', requester.accountId === null ? 'bootstrap' : `account-${requester.accountId}`)
  const root = projectId ? path.join(accountRoot, 'projects', projectId) : accountRoot
  for (const served of [runtimePaths.uploadsDir, runtimePaths.tempDir, runtimePaths.saveDir, runtimePaths.artifactsDir]) {
    if (isPathInside(path.resolve(served), path.resolve(root))) throw new Error('Codex chat state must be outside served media directories.')
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 })
  const actualRoot = fs.realpathSync(root)
  for (const served of [runtimePaths.uploadsDir, runtimePaths.tempDir, runtimePaths.saveDir, runtimePaths.artifactsDir]) {
    const actualServed = fs.existsSync(served) ? fs.realpathSync(served) : path.resolve(served)
    if (isPathInside(actualServed, actualRoot)) throw new Error('Codex chat state must be outside served media directories.')
  }
  const home = path.join(actualRoot, 'home')
  const cwd = path.join(actualRoot, 'work')
  const temp = path.join(actualRoot, 'tmp')
  for (const directory of [home, cwd, temp]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (!isPathInside(actualRoot, fs.realpathSync(directory))) throw new Error('Codex chat runtime directory escaped its private root.')
  }
  const authSource = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json')
  if (!fs.existsSync(authSource) || !fs.statSync(authSource).isFile()) throw new Error('Codex chat needs file-backed authentication; unrestricted host-home fallback is disabled.')
  const authTarget = path.join(home, 'auth.json')
  if (fs.existsSync(authTarget) && fs.lstatSync(authTarget).isSymbolicLink()) throw new Error('Invalid private Codex authentication location.')
  const stagingAuth = path.join(home, `.auth-${randomUUID()}`)
  fs.copyFileSync(authSource, stagingAuth)
  fs.chmodSync(stagingAuth, 0o600)
  fs.renameSync(stagingAuth, authTarget)
  // Do not inherit user/project configuration, instructions, plugins, skills or environment credentials.
  const stagingConfig = path.join(home, `.config-${randomUUID()}`)
  fs.writeFileSync(stagingConfig, `approval_policy = "never"\nsandbox_mode = "read-only"\nweb_search = "${purpose === 'research' ? 'live' : 'disabled'}"\nproject_doc_max_bytes = 0\nproject_doc_fallback_filenames = []\nnotify = []\ncli_auth_credentials_store = "file"\n`, { mode: 0o600 })
  fs.renameSync(stagingConfig, path.join(home, 'config.toml'))
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (process.env[name]) env[name] = process.env[name]
  return { home, cwd, env: { ...env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, CODEX_HOME: home, TEMP: temp, TMP: temp, TMPDIR: temp, NO_COLOR: '1' } }
}

export function chatRuntimeArgs(features: Set<string>, cwd: string, port: string) {
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid CoNAI MCP port.')
  return [
    '--strict-config',
    ...chatFeatureArgs(features),
    '-c', `projects={${JSON.stringify(cwd)}={trust_level="untrusted"}}`,
    // Replace the table as a whole: inherited commands/header helpers can never survive URL overrides.
    // required: Codex starts the turn without an optional server's tools after 1 s, and the model answers that it has none.
    '-c', `mcp_servers={conai={url="http://127.0.0.1:${port}/mcp",bearer_token_env_var="CONAI_CHAT_MCP_TOKEN",required=true,default_tools_approval_mode="approve"}}`,
  ]
}

/** Verify supported effective controls and every page of MCP inventory before any model turn. */
/**
 * Fails closed unless the app-server's effective configuration is the chat's isolated one. `inventory`: also list the
 * live MCP servers, which makes the server shake hands with every one of them (a fresh CoNAI tool server each time, a
 * few hundred ms) — done once when a session starts; the configuration it checks against is fixed by the process
 * arguments for the session's life, so each turn re-reads the configuration only.
 */
export async function verifyChatRuntime(client: Pick<CodexAppServerClient, 'request'>, features: Set<string>, cwd: string, port: string, inventory = true) {
  const { config } = await client.request<{ config: Record<string, unknown> }>('config/read', { includeLayers: false })
  if (!config || config.approval_policy !== 'never' || config.sandbox_mode !== 'read-only' || config.web_search !== 'disabled' || config.project_doc_max_bytes !== 0) throw new Error('Codex chat effective safety configuration could not be verified.')
  const actualFeatures = config.features as Record<string, unknown> | undefined
  for (const [name, enabled] of Object.entries(chatFeatureOverrides(features))) {
    if (effectiveFeature(actualFeatures, name) !== enabled) throw new Error(`Codex chat feature restriction was not applied: ${name}`)
  }
  const servers = config.mcp_servers as Record<string, Record<string, unknown>> | undefined
  if (!servers || Object.keys(servers).length !== 1 || servers.conai?.url !== `http://127.0.0.1:${port}/mcp` || servers.conai.command || servers.conai.http_headers_helper) throw new Error('Codex chat MCP configuration is not isolated.')
  const projects = config.projects as Record<string, { trust_level?: unknown }> | undefined
  if (projects?.[cwd]?.trust_level !== 'untrusted') throw new Error('Codex chat project isolation could not be verified.')
  if (!inventory) return config
  let cursor: string | null = null
  const seen = new Set<string>()
  for (let page = 0; page < 20; page++) {
    const result: { data?: Array<{ name?: unknown }>; nextCursor?: unknown } = await client.request('mcpServerStatus/list', { cursor, limit: 100, detail: 'full' })
    if (!Array.isArray(result.data) || result.data.some((server) => server.name !== 'conai')) throw new Error('Codex chat reported an unexpected MCP server.')
    if (result.nextCursor === null || result.nextCursor === undefined) return config
    if (typeof result.nextCursor !== 'string' || !result.nextCursor || seen.has(result.nextCursor)) throw new Error('Codex chat MCP inventory pagination could not be verified.')
    cursor = result.nextCursor
    seen.add(cursor)
  }
  throw new Error('Codex chat MCP inventory was incomplete.')
}

export function chatTurnRestrictions(cwd: string) {
  return { cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } }
}

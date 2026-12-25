import { Worker } from 'worker_threads'
import { CHAT_PAGE_LIMITS, type ChatPageValue, type PluginGenerationActionResult, type PluginServerStatus } from '@conai/shared'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { publishRuntimeEvent, subscribeToRuntimeEvents } from '../runtime-events/runtimeEventBus'
import type { QueueJobEventPayload } from '../../types/runtimeEvents'
import { AuthAccount } from '../../models/AuthAccount'
import type { McpRequester, McpRequestContext } from '../../mcp/context'
import { getPlugin, listPlugins, packageFile } from './pluginRegistry'
import { onPluginChanged, pluginDb, pluginToken, PluginError } from './pluginStore'
import { pluginDataDir } from './pluginData'
import {
  PLUGIN_SERVER_TOOL_SCOPES, clearPluginServerTools, pluginServerToolName, setPluginServerTool, setPluginServerToolInvoker,
  type PluginServerTool, type PluginServerToolResult, type PluginServerToolScope,
} from './pluginServerTools'
import { callTrustedAppTool, trustedAppToolDefinitions } from './pluginAppBridge'
import { callPluginLlm } from './pluginLlm'
import { callPluginTask, setPluginTaskInvoker } from './pluginTasks'
import { callPluginServerMedia } from './pluginServerMedia'
import { callPluginServerNative } from './pluginServerNative'
import { callPluginServerChat } from './pluginServerChat'
import type { RuntimeJobContext } from '../runtimeJobs/runtimeJobRunner'
import { scopeForPlugin, type PluginPublicScope } from './pluginPublicScope'

/**
 * Optional server modules (`server.entry`): one worker thread per enabled plugin,
 * started with the app and on enable/update, stopped on disable/remove. The module's `activate(conai)` gets its own
 * SQLite database, hooks, app tool calls and tool registration (plugins/README.md). It is trusted code: the worker can
 * use every Node API, so only administrators install and enable it.
 */

/** Hooks a module may listen to; each one has a call site that waits for it. */
export const PLUGIN_SERVER_HOOKS = ['chat.instructions', 'generation.action', 'generation.queued', 'generation.finished'] as const
export type PluginServerHook = typeof PLUGIN_SERVER_HOOKS[number]
const ACTION_TIMEOUT_MS = 30_000
const NOTIFY_TIMEOUT_MS = 10_000
const CRASH_WINDOW_MS = 5 * 60_000
const CRASH_LIMIT = 3

/** `publicScope`: the plugin window behind the call (its own plugin only); a shared page lends its declarations to it. */
type Invocation = { requester: McpRequester | undefined; baseUrl?: string; workspace?: McpRequestContext['workspace']; signal?: AbortSignal; job?: RuntimeJobContext; publicScope?: PluginPublicScope }
type Waiting = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout | undefined; invocation: string; controller: AbortController; cleanup: () => void }
type Server = {
  pluginId: string; digest: string; worker: Worker | null
  state: PluginServerStatus['state']; error: string | null
  tools: Map<string, PluginServerTool>; hooks: Set<string>
  waiting: Map<number, Waiting>; invocations: Map<string, Invocation>; seq: number
  crashes: number[]; stopping: boolean; restartTimer: NodeJS.Timeout | null
}
const servers = new Map<string, Server>()
const syncing = new Map<string, Promise<void>>()
let started = false
/** A server state changed: plugin lists refetch. No plugin id, so disabled plugins stay hidden from non-administrators. */
const announceServerState = () => publishRuntimeEvent({ name: 'plugin.server.changed', topic: 'plugins', visibility: 'all', payload: {} })
let stopEvents: (() => void) | null = null
let stopPluginChanges: (() => void) | null = null

// The worker's side: `conai` for the module, and the message loop. Plain CommonJS run with `eval`, so no build step
// has to ship a separate file; it reaches better-sqlite3 through the absolute path the host resolved.
const BOOTSTRAP = `
const { parentPort, workerData } = require('worker_threads');
const { pathToFileURL } = require('url');
const { AsyncLocalStorage } = require('async_hooks');
const path = require('path');
const scope = new AsyncLocalStorage();
const pending = new Map();
const hooks = new Map();
const tools = new Map();
const controllers = new Map();
let seq = 0;
let onRequest = null;
let onJob = null;
let activating = true;
let shuttingDown = false;
let stoppedSent = false;
let db = null;
const send = (message) => parentPort.postMessage(message);
const finishShutdown = () => {
  if (stoppedSent) return;
  stoppedSent = true;
  try { if (db && db.open) db.close(); } catch {}
  send({ type: 'stopped' });
};
const text = (value) => {
  if (value instanceof Error) return value.stack || value.message;
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
};
const call = (method, params) => new Promise((resolve, reject) => {
  if (pending.size >= 64) { reject(new Error('Too many pending app calls')); return; }
  const id = ++seq;
  pending.set(id, { resolve, reject });
  const store = scope.getStore();
  send({ type: 'call', id, method, params, invocation: store ? store.invocation : null });
});
const conai = Object.freeze({
  id: workerData.pluginId,
  version: workerData.version,
  dataDir: workerData.dataDir,
  get db() {
    // Draining code may finish on the open database, but nothing opens or reopens it once shutdown began.
    if (shuttingDown && !(db && db.open)) throw new Error('Plugin stopped');
    if (!db) {
      const Database = require(workerData.sqlite);
      db = new Database(path.join(workerData.dataDir, 'data.db'));
      db.pragma('busy_timeout = 60000');
      db.pragma('journal_mode = WAL');
      db.pragma('synchronous = NORMAL');
      db.pragma('foreign_keys = ON');
    }
    return db;
  },
  hooks: Object.freeze({
    on(name, handler) {
      if (typeof name !== 'string' || typeof handler !== 'function') throw new TypeError('hooks.on(name, handler)');
      if (!workerData.hooks.includes(name)) throw new TypeError('Unknown hook: ' + name + ' (known: ' + workerData.hooks.join(', ') + ')');
      hooks.set(name, handler);
      send({ type: 'hook', name });
    },
  }),
  tools: Object.freeze({
    call: (name, args) => call('tool', { name, arguments: args || {} }),
    list: () => call('tools', {}),
    register(definition) {
      if (!definition || typeof definition.name !== 'string' || typeof definition.handler !== 'function') throw new TypeError('tools.register({ name, description, inputSchema, scope, handler })');
      tools.set(definition.name, definition);
      send({ type: 'tool', tool: { name: definition.name, description: String(definition.description || ''), inputSchema: definition.inputSchema || { type: 'object', properties: {} }, scope: definition.scope || 'organize' } });
    },
  }),
  onRequest(handler) {
    if (typeof handler !== 'function') throw new TypeError('onRequest(handler)');
    onRequest = handler;
  },
  onJob(handler) {
    if (typeof handler !== 'function') throw new TypeError('onJob(handler)');
    onJob = handler;
  },
  jobs: Object.freeze({
    start: (input) => call('jobs.start', input),
    get: (jobId) => call('jobs.get', { jobId }),
    cancel: (jobId) => call('jobs.cancel', { jobId }),
  }),
  media: Object.freeze({
    resolve: (reference) => call('media.resolve', reference),
    save: (input) => call('media.save', input),
  }),
  generationPresets: Object.freeze({
    list: () => call('generationPresets.list', {}),
    get: (id) => call('generationPresets.get', { id }),
  }),
  skills: Object.freeze({
    section: (input) => call('skills.section', input),
    list: () => call('skills.list', {}),
  }),
  app: Object.freeze({
    // The native feature routes a page reaches with api.app.fetch, as this call's account; resolves to a Response.
    async fetch(path, options = {}) {
      const raw = options.body;
      if (raw !== undefined && raw !== null && typeof raw !== 'string' && !(raw instanceof ArrayBuffer) && !ArrayBuffer.isView(raw)) throw new TypeError('app.fetch body: a string, ArrayBuffer or typed array');
      const body = raw === undefined || raw === null || typeof raw === 'string' || raw instanceof ArrayBuffer ? raw : raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
      const value = await call('app.fetch', { path, method: options.method, headers: options.headers, body });
      return new Response(value.body, { status: value.status, statusText: value.statusText, headers: value.headers });
    },
  }),
  llm: Object.freeze({
    profiles: () => call('llm.profiles', {}),
    profile: (input) => call('llm.profile', input),
    measure: (input) => call('llm.measure', input),
    decide: (input) => call('llm.decide', input),
    judgeTurn: (input) => call('llm.judgeTurn', input),
    asset: (input) => call('llm.asset', input),
    start: (input) => call('llm.start', input),
    room: (input) => call('llm.room', input),
    forgetRooms: (input) => call('llm.forgetRooms', input),
    discard: (input) => call('llm.discard', input),
    get: (jobId) => call('llm.get', { jobId }),
    cancel: (jobId) => call('llm.cancel', { jobId }),
  }),
  background: Object.freeze({
    account: () => call('background.account', {}),
  }),
  log: (...values) => send({ type: 'log', level: 'info', text: values.map(text).join(' ') }),
  warn: (...values) => send({ type: 'log', level: 'warn', text: values.map(text).join(' ') }),
});
parentPort.on('message', async (message) => {
  if (message.type === 'shutdown') {
    shuttingDown = true;
    for (const controller of controllers.values()) controller.abort(new Error('Plugin stopped'));
    if (!activating && !controllers.size) finishShutdown();
    return;
  }
  if (message.type === 'cancel') { controllers.get(message.invocation)?.abort(new Error('Plugin request cancelled')); return; }
  if (message.type === 'result') {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error !== undefined) entry.reject(Object.assign(new Error(message.error), message.status === undefined ? {} : { status: message.status }));
    else entry.resolve(message.value);
    return;
  }
  if (message.type !== 'invoke') return;
  if (shuttingDown) { send({ type: 'reply', id: message.id, error: 'Plugin stopped' }); return; }
  const controller = new AbortController();
  controllers.set(message.invocation, controller);
  const tool = message.kind === 'tool' ? tools.get(message.name) : null;
  const handler = message.kind === 'job' ? onJob : message.kind === 'hook' ? hooks.get(message.name) : message.kind === 'tool' ? (tool && tool.handler) : onRequest;
  try {
    if (!handler) throw new Error('No ' + message.kind + ' handler' + (message.name ? ': ' + message.name : ''));
    const value = await scope.run({ invocation: message.invocation }, () => handler(message.input, { ...message.context, signal: controller.signal, report: (progress) => call('job.progress', progress) }));
    send({ type: 'reply', id: message.id, value: value === undefined ? null : value });
  } catch (error) {
    send({ type: 'reply', id: message.id, error: text(error) });
  } finally { controllers.delete(message.invocation); if (shuttingDown && !activating && !controllers.size) finishShutdown(); }
});
(async () => {
  const loaded = await import(pathToFileURL(workerData.entry).href);
  const activate = loaded.activate || loaded.default;
  if (typeof activate === 'function') await activate(conai);
  if (!shuttingDown) send({ type: 'ready' });
})().catch((error) => { if (!shuttingDown) send({ type: 'fatal', error: text(error) }); })
  .finally(() => { activating = false; if (shuttingDown && !controllers.size) finishShutdown(); });
`

let sqlitePath: string | null = null
function sqliteModule() {
  return sqlitePath ??= require.resolve('better-sqlite3')
}

/** Who a call the module makes on its own (a timer, its startup) runs as: the administrator who turned it on. */
function backgroundRequester(pluginId: string): McpRequester | undefined {
  const row = pluginDb().prepare('SELECT enabled_by FROM plugins WHERE id = ?').get(pluginId) as { enabled_by: number | null } | undefined
  if (!row) return undefined
  if (row.enabled_by === null) return { accountId: null, accountType: null }
  const account = AuthAccount.findById(row.enabled_by)
  return account && account.status === 'active' ? { accountId: account.id, accountType: account.account_type } : undefined
}

function finish(server: Server, id: number, outcome: { value?: unknown; error?: string }) {
  const waiting = server.waiting.get(id)
  if (!waiting) return
  server.waiting.delete(id)
  clearTimeout(waiting.timer)
  waiting.cleanup()
  if (outcome.error !== undefined) {
    waiting.controller.abort(new Error(outcome.error))
    server.worker?.postMessage({ type: 'cancel', invocation: waiting.invocation })
  }
  server.invocations.delete(waiting.invocation)
  if (outcome.error !== undefined) waiting.reject(new PluginError(outcome.error.split('\n')[0].slice(0, 1000), 502))
  else waiting.resolve(outcome.value)
}

function failAll(server: Server, message: string) {
  for (const id of [...server.waiting.keys()]) finish(server, id, { error: message })
}

async function answerCall(server: Server, message: { id: number; method: string; params: Record<string, unknown>; invocation: string | null }) {
  const reply = (outcome: { value?: unknown; error?: string; status?: number }) => server.worker?.postMessage({ type: 'result', id: message.id, ...outcome })
  try {
    const invocation = message.invocation ? server.invocations.get(message.invocation) : undefined
    // A delayed handler must never inherit the enabling administrator after its caller's lease ended.
    if (message.invocation && !invocation) throw new PluginError('호출 문맥이 만료됐어. 새 요청에서 다시 호출해줘.', 410)
    const requester = invocation ? invocation.requester : backgroundRequester(server.pluginId)
    // Hooks and the module's background work never carry a window, so they never borrow a shared page's keys.
    const publicScope = scopeForPlugin(invocation?.publicScope, server.pluginId)
    if (message.method === 'background.account') {
      // Which account the module's own calls run as, so it can keep per-account data apart from them.
      reply({ value: accountOf(backgroundRequester(server.pluginId)) })
    } else if (message.method.startsWith('llm.')) {
      reply({ value: await callPluginLlm(server.pluginId, requester, message.method.slice(4), message.params) })
    } else if (message.method.startsWith('jobs.')) {
      if (invocation?.job && message.method === 'jobs.start') throw new PluginError('작업 안에서 새 작업을 시작할 수 없어.')
      reply({ value: callPluginTask(server.pluginId, requester, message.method.slice(5), message.params, publicScope) })
    } else if (message.method.startsWith('media.')) {
      reply({ value: await callPluginServerMedia(server.pluginId, requester, message.method.slice(6), message.params, invocation?.signal, publicScope) })
    } else if (message.method === 'app.fetch') {
      reply({ value: await callPluginServerNative(requester, message.params, invocation?.signal, publicScope) })
    } else if (message.method.startsWith('generationPresets.') || message.method.startsWith('skills.')) {
      reply({ value: callPluginServerChat(requester, message.method, message.params) })
    } else if (message.method === 'job.progress') {
      const job = invocation?.job
      if (!job) throw new PluginError('실행 중인 작업에서만 진행률을 보낼 수 있어.')
      const progress = message.params
      job.throwIfCancelled()
      job.report({ total: 100, processed: Math.max(0, Math.min(100, Number(progress.percent) || 0)),
        ...(typeof progress.phase === 'string' ? { phase: progress.phase.slice(0, 80) } : {}),
        ...(typeof progress.message === 'string' ? { message: progress.message.slice(0, 500) } : {}) })
      reply({ value: null })
    } else if (message.method === 'tool') {
      const name = String(message.params.name ?? '')
      const args = message.params.arguments && typeof message.params.arguments === 'object' && !Array.isArray(message.params.arguments) ? message.params.arguments as Record<string, unknown> : {}
      reply({ value: await callTrustedAppTool(requester, name, args, invocation?.baseUrl, invocation?.workspace, invocation?.signal, publicScope) })
    } else if (message.method === 'tools') {
      const tools = await trustedAppToolDefinitions(requester, invocation?.baseUrl, invocation?.workspace, publicScope)
      reply({ value: tools.map(tool => ({ name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema })) })
    } else reply({ error: `Unknown call: ${message.method}` })
  } catch (error) {
    // The HTTP-like status crosses with the message so a module can tell a rejection (version change, bad input,
    // busy) from a model failure; invalid input arrives as 400.
    const status = error instanceof PluginError ? error.status : error instanceof Error && error.name === 'ZodError' ? 400 : undefined
    reply({ error: error instanceof Error ? error.message : String(error), ...(status === undefined ? {} : { status }) })
  }
}

function onMessage(server: Server, message: Record<string, unknown>) {
  switch (message.type) {
    case 'ready':
      server.state = 'ready'; server.error = null
      announceServerState()
      return
    case 'fatal':
      server.state = 'error'; server.error = String(message.error ?? '').split('\n')[0].slice(0, 500)
      console.warn(`[plugin:${server.pluginId}] server module failed:`, message.error)
      announceServerState()
      void stopWorker(server)
      return
    case 'hook':
      server.hooks.add(String(message.name))
      return
    case 'tool': {
      const raw = message.tool as { name: string; description: string; inputSchema: unknown; scope: string }
      const name = pluginServerToolName(server.pluginId, raw.name)
      const scope = PLUGIN_SERVER_TOOL_SCOPES.includes(raw.scope as PluginServerToolScope) ? raw.scope as PluginServerToolScope : null
      const schema = raw.inputSchema && typeof raw.inputSchema === 'object' && !Array.isArray(raw.inputSchema) && (raw.inputSchema as { type?: unknown }).type === 'object' ? raw.inputSchema as Record<string, unknown> : null
      if (!name || !scope || !schema) {
        console.warn(`[plugin:${server.pluginId}] tool "${raw.name}" skipped: name a-z0-9_ (p_<plugin>_<tool> at most 64), scope ${PLUGIN_SERVER_TOOL_SCOPES.join('/')}, inputSchema { type: "object" }`)
        return
      }
      const tool: PluginServerTool = { name, pluginId: server.pluginId, localName: raw.name, description: raw.description.slice(0, 2000), inputSchema: schema, scope }
      server.tools.set(name, tool)
      setPluginServerTool(tool)
      return
    }
    case 'log': {
      const line = `[plugin:${server.pluginId}] ${String(message.text ?? '').slice(0, 4000)}`
      if (message.level === 'warn') console.warn(line)
      else console.log(line)
      return
    }
    case 'call':
      void answerCall(server, message as Parameters<typeof answerCall>[1])
      return
    case 'reply':
      finish(server, Number(message.id), message.error !== undefined ? { error: String(message.error) } : { value: message.value })
      return
  }
}

function startWorker(pluginId: string) {
  const plugin = getPlugin(pluginId)
  const entry = plugin.definition.server?.entry
  if (!entry) return
  const server: Server = servers.get(pluginId) ?? {
    pluginId, digest: plugin.digest, worker: null, state: 'starting', error: null, tools: new Map(), hooks: new Set(),
    waiting: new Map(), invocations: new Map(), seq: 0, crashes: [], stopping: false, restartTimer: null,
  }
  servers.set(pluginId, server)
  Object.assign(server, { digest: plugin.digest, state: 'starting', error: null, stopping: false })
  announceServerState()
  let worker: Worker
  try {
    worker = new Worker(BOOTSTRAP, {
      eval: true,
      name: `plugin:${pluginId}`,
      workerData: { pluginId, version: plugin.version, entry: packageFile(pluginId, plugin.version, entry), dataDir: pluginDataDir(pluginId), sqlite: sqliteModule(), hooks: [...PLUGIN_SERVER_HOOKS] },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    })
  } catch (error) {
    server.state = 'error'; server.error = error instanceof Error ? error.message : String(error)
    announceServerState()
    return
  }
  server.worker = worker
  worker.on('message', message => onMessage(server, message as Record<string, unknown>))
  worker.on('error', error => {
    server.error = error.message.split('\n')[0].slice(0, 500)
    console.warn(`[plugin:${pluginId}] server module error:`, error)
  })
  worker.on('exit', code => {
    if (server.worker !== worker) return
    server.worker = null
    clearPluginServerTools(pluginId)
    server.tools.clear(); server.hooks.clear()
    failAll(server, '플러그인 서버가 멈췄어.')
    // A crash: try again a few times, then leave it stopped with the reason.
    const now = Date.now()
    server.crashes = [...server.crashes.filter(at => now - at < CRASH_WINDOW_MS), now]
    server.state = 'error'
    server.error ??= `종료 코드 ${code}`
    if (server.crashes.length < CRASH_LIMIT) server.restartTimer = setTimeout(() => { server.restartTimer = null; if (started && !server.stopping) syncPluginServer(pluginId) }, 1_000)
    else server.error = `여러 번 멈춰서 중지했어: ${server.error}`
    announceServerState()
  })
}

async function stopWorker(server: Server) {
  if (server.restartTimer) { clearTimeout(server.restartTimer); server.restartTimer = null }
  const worker = server.worker
  server.stopping = true
  clearPluginServerTools(server.pluginId)
  server.tools.clear(); server.hooks.clear()
  failAll(server, '플러그인 서버가 멈췄어.')
  if (worker) {
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); worker.off('message', message); worker.off('exit', done); resolve() }
      const message = (value: { type?: string }) => { if (value.type === 'stopped') done() }
      const timer = setTimeout(done, 3000)
      worker.on('message', message); worker.once('exit', done)
      try { worker.postMessage({ type: 'shutdown' }) } catch { done() }
    })
    server.worker = null
    await worker.terminate().catch(() => undefined)
  }
  if (server.state !== 'error') server.state = 'off'
  announceServerState()
}

/** Brings one plugin's server in line with its row: running when enabled with a module, at the installed digest. */
export function syncPluginServer(pluginId: string) {
  if (!started) return
  const run = async () => {
    if (!started) return
    const desired = () => {
      try {
        const plugin = getPlugin(pluginId)
        return plugin.definition.server ? plugin : null
      } catch { return null }
    }
    let wanted = desired()
    const current = servers.get(pluginId)
    const restart = current && (!wanted || current.digest !== wanted.digest || (!current.worker && !current.restartTimer))
    if (current && restart) {
      await stopWorker(current)
      if (!started) return
      wanted = desired()
      if (!wanted) servers.delete(pluginId)
      else {
        // A new package starts with a clean record; a crash restart keeps counting.
        if (current.digest !== wanted.digest) current.crashes = []
        current.state = 'starting'
      }
    }
    if (wanted && !servers.get(pluginId)?.worker) startWorker(pluginId)
  }
  const queued = (syncing.get(pluginId) ?? Promise.resolve()).then(run)
    .catch(error => { console.warn(`[plugin:${pluginId}] server sync failed:`, error) })
  syncing.set(pluginId, queued)
  void queued.finally(() => { if (syncing.get(pluginId) === queued) syncing.delete(pluginId) })
  return queued
}

export function startPluginServers() {
  if (started) return
  started = true
  stopEvents = subscribeToRuntimeEvents(record => {
    if (record.name === 'queue.job.created' || record.name === 'queue.job.status') notifyGenerationHooks(record.name, record.payload as QueueJobEventPayload)
  })
  stopPluginChanges = onPluginChanged(syncPluginServer)
  for (const plugin of listPlugins()) if (plugin.manifest.server) void syncPluginServer(plugin.manifest.id)
}

export async function closePluginServers() {
  started = false
  stopEvents?.(); stopEvents = null
  stopPluginChanges?.(); stopPluginChanges = null
  await Promise.all(syncing.values())
  await Promise.all([...servers.values()].map(stopWorker))
  servers.clear()
}

export function pluginServerStatus(pluginId: string): PluginServerStatus {
  const server = servers.get(pluginId)
  if (!server) return { state: 'off', error: null, tools: [], hooks: [] }
  return { state: server.state, error: server.error, tools: [...server.tools.values()].map(tool => ({ name: tool.name, description: tool.description })), hooks: [...server.hooks].sort() }
}

function invoke(pluginId: string, kind: 'hook' | 'tool' | 'request' | 'job', name: string, input: unknown, context: Record<string, unknown>, invocation: Invocation, timeoutMs: number | undefined, signal?: AbortSignal) {
  const server = servers.get(pluginId)
  const worker = server?.worker
  if (!server || !worker || server.state !== 'ready') return Promise.reject(new PluginError('플러그인 서버가 실행 중이 아니야.', 503))
  if (signal?.aborted) return Promise.reject(signal.reason)
  const id = ++server.seq
  const token = pluginToken()
  const controller = new AbortController()
  server.invocations.set(token, { ...invocation, signal: controller.signal })
  return new Promise<unknown>((resolve, reject) => {
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => finish(server, id, { error: '플러그인 서버가 제때 답하지 않았어.' }), timeoutMs)
    const abort = () => finish(server, id, { error: '플러그인 요청을 취소했어.' })
    server.waiting.set(id, { resolve, reject, timer, invocation: token, controller, cleanup: () => signal?.removeEventListener('abort', abort) })
    signal?.addEventListener('abort', abort, { once: true })
    try { worker.postMessage({ type: 'invoke', id, kind, name, input, context, invocation: token }) } catch (error) {
      finish(server, id, { error: error instanceof Error ? error.message : String(error) })
    }
  })
}

const accountOf = (requester: McpRequester | undefined) => requester ? { id: requester.accountId, type: requester.accountType } : null

// A job a plugin window started keeps that window's page, so a shared page's declarations still apply inside it.
setPluginTaskInvoker((pluginId, data, requester, job) => invoke(pluginId, 'job', '', data,
  { account: accountOf(requester), jobId: job.jobId }, { requester, job, publicScope: scopeForPlugin(job.params.publicScope, pluginId) }, undefined, job.signal))

/** A plugin page's `api.server(body)`: the module's `onRequest({ body, account, page })`. */
export async function requestPluginServer(pluginId: string, body: unknown, requester: McpRequester | undefined, page: Record<string, unknown>, baseUrl?: string, workspace?: McpRequestContext['workspace'], signal?: AbortSignal, publicScope?: PluginPublicScope) {
  return invoke(pluginId, 'request', '', { body, account: accountOf(requester), page }, { account: accountOf(requester) }, { requester, baseUrl, workspace, publicScope: scopeForPlugin(publicScope, pluginId) }, undefined, signal)
}

/** Text, an MCP result as is (`{ content: [...] }`), or any other value as JSON. */
function toolResult(value: unknown): PluginServerToolResult {
  if (value && typeof value === 'object' && Array.isArray((value as { content?: unknown }).content)) return value as PluginServerToolResult
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2) }] }
}
setPluginServerToolInvoker(async (tool, args, requester, signal, run, publicScope) => {
  try {
    if (signal?.aborted) throw new PluginError('취소됐어.', 499)
    return toolResult(await invoke(tool.pluginId, 'tool', tool.localName, args, { account: accountOf(requester), tool: tool.name, ...(run ? { run } : {}) }, { requester, publicScope: scopeForPlugin(publicScope, tool.pluginId) }, undefined, signal))
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }
  }
})

export type ChatInstructionsContext = {
  engine: 'llm' | 'claude' | 'pi' | 'codex'; threadId: number | null; group: boolean
  profile: { id: number; name: string }
}
/**
 * `chat.instructions`: every listening module, in plugin id order, gets the finished instructions and may return
 * changed ones (a string). A failed hook is logged; cancellation follows the calling chat.
 */
export async function applyChatInstructionHooks(instructions: string, context: ChatInstructionsContext, requester: McpRequester | undefined, signal?: AbortSignal) {
  let current = instructions
  for (const server of listeningTo('chat.instructions')) {
    try {
      const value = await invoke(server.pluginId, 'hook', 'chat.instructions', { instructions: current, ...context, account: accountOf(requester) }, { account: accountOf(requester) }, { requester }, undefined, signal)
      if (typeof value === 'string') current = value
    } catch (error) {
      signal?.throwIfAborted()
      console.warn(`[plugin:${server.pluginId}] chat.instructions skipped:`, error instanceof Error ? error.message : error)
    }
  }
  return current
}
function listeningTo(name: PluginServerHook) {
  return [...servers.values()].filter(server => server.state === 'ready' && server.hooks.has(name)).sort((a, b) => a.pluginId.localeCompare(b.pluginId))
}

function actionValue(value: unknown): ChatPageValue {
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  if (typeof value === 'string' && value.length <= CHAT_PAGE_LIMITS.text) return value
  if (Array.isArray(value) && value.length <= 32 && value.every(item => typeof item === 'string' && item.length <= CHAT_PAGE_LIMITS.text)) return [...value]
  throw new PluginError('플러그인이 돌려준 입력값이 올바르지 않아.', 502)
}

/**
 * `generation.action`: a plugin's button next to Generate. The module gets the screen's form fields and may answer
 * `{ message, fill }`; the browser checks `fill` against the same fields before the form changes.
 */
export async function runGenerationActionHook(pluginId: string, input: { action: string; surface: string; fields: Array<{ id: string; label: string; type: string; value: ChatPageValue }> }, requester: McpRequester | undefined, signal?: AbortSignal): Promise<PluginGenerationActionResult> {
  const server = servers.get(pluginId)
  if (!server || server.state !== 'ready' || !server.hooks.has('generation.action')) throw new PluginError('플러그인 서버가 이 버튼에 답할 준비가 안 됐어.', 503)
  const value = await invoke(pluginId, 'hook', 'generation.action', { ...input, account: accountOf(requester) }, { account: accountOf(requester) }, { requester }, ACTION_TIMEOUT_MS, signal)
  if (value === null || value === undefined) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new PluginError('플러그인 답은 { message, fill } 객체여야 해.', 502)
  const { message, fill } = value as { message?: unknown; fill?: unknown }
  const result: PluginGenerationActionResult = {}
  if (typeof message === 'string' && message.trim()) result.message = message.trim().slice(0, 500)
  if (fill !== undefined && fill !== null) {
    if (typeof fill !== 'object' || Array.isArray(fill) || Object.keys(fill).length > CHAT_PAGE_LIMITS.changes) throw new PluginError('플러그인이 돌려준 입력값이 올바르지 않아.', 502)
    result.fill = Object.fromEntries(Object.entries(fill).map(([key, item]) => {
      if (key.length > 100) throw new PluginError('플러그인이 돌려준 입력값이 올바르지 않아.', 502)
      return [key, actionValue(item)]
    }))
  }
  return result
}

const FINISHED = new Set(['completed', 'failed', 'cancelled'])

/**
 * `generation.queued` / `generation.finished`: every listening module hears about each queue job (any service, any
 * caller) without holding it up. A finished job lists its history rows; images may still be post-processing then.
 */
function notifyGenerationHooks(name: 'queue.job.created' | 'queue.job.status', job: QueueJobEventPayload) {
  const hook: PluginServerHook | null = name === 'queue.job.created' ? 'generation.queued'
    : job.previous_status !== job.status && FINISHED.has(job.status) ? 'generation.finished' : null
  if (!hook) return
  const listening = listeningTo(hook)
  if (!listening.length) return
  const account = job.requested_by_account_id ? AuthAccount.findById(job.requested_by_account_id) : null
  const requester = account && account.status === 'active' ? { accountId: account.id, accountType: account.account_type } : undefined
  let history: Array<{ id: number; compositeHash: string | null }> = []
  if (hook === 'generation.finished') {
    try {
      history = (getUserSettingsDb().prepare('SELECT id, composite_hash FROM api_generation_history WHERE queue_job_id = ? ORDER BY id LIMIT 32').all(job.job_id) as Array<{ id: number; composite_hash: string | null }>)
        .map(row => ({ id: row.id, compositeHash: row.composite_hash }))
    } catch { history = [] }
  }
  const input = {
    jobId: job.job_id, service: job.service_type, status: job.status, workflowId: job.workflow_id,
    ...(hook === 'generation.finished' ? { failureCode: job.failure_code, history } : {}),
    account: accountOf(requester),
  }
  for (const server of listening) {
    invoke(server.pluginId, 'hook', hook, input, { account: accountOf(requester) }, { requester }, NOTIFY_TIMEOUT_MS)
      .catch(error => console.warn(`[plugin:${server.pluginId}] ${hook} skipped:`, error instanceof Error ? error.message : error))
  }
}

/** Whether any module listens to the hook, so callers can skip the work around it. */
export function hasPluginServerHook(name: PluginServerHook) {
  for (const server of servers.values()) if (server.state === 'ready' && server.hooks.has(name)) return true
  return false
}

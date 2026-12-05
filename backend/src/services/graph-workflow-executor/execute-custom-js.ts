import fs from 'fs'
import path from 'path'
import { spawn } from 'child_process'
import { type GraphWorkflowNode, type ModulePortDefinition } from '../../types/moduleGraph'
import { saveArtifactBuffer } from './artifacts'
import { GraphAbortError } from './execution-abort'
import { getGraphExecutionTempDir } from './reuse-cache'
import {
  bufferToDataUrl,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'

const CUSTOM_NODE_TIMEOUT_MS = 30_000
// stdout carries only this framed line, so stray console.log or package output cannot corrupt the result.
const CUSTOM_NODE_RESULT_MARKER = '__CONAI_CUSTOM_NODE_RESULT__'
const CUSTOM_NODE_MAX_LOGS = 100
// The child gets no backend secrets: only what Node and npm packages need to run.
const CUSTOM_NODE_ENV_KEYS = ['PATH', 'SystemRoot', 'windir', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'NODE_ENV', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']

const CUSTOM_NODE_CHILD_RUNNER_SOURCE = String.raw`
const { pathToFileURL } = require('url')
const { format } = require('util')
const RESULT_MARKER = '${CUSTOM_NODE_RESULT_MARKER}'
const writeResult = (payload) => process.stdout.write('\n' + RESULT_MARKER + JSON.stringify(payload) + '\n')
const checkedFetch = async (url, init) => {
  const response = await fetch(url, init)
  if (!response.ok) {
    const body = (await response.text().catch(() => '')).slice(0, 200)
    throw new Error('HTTP ' + response.status + ' from ' + url + (body ? ': ' + body : ''))
  }
  return response
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let buffer = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (chunk) => {
      buffer += chunk
    })
    process.stdin.on('end', () => resolve(buffer))
    process.stdin.on('error', reject)
  })
}

function resolveHandler(loadedModule) {
  if (typeof loadedModule === 'function') {
    return loadedModule
  }

  if (loadedModule && typeof loadedModule.default === 'function') {
    return loadedModule.default
  }

  if (loadedModule && typeof loadedModule.run === 'function') {
    return loadedModule.run
  }

  if (loadedModule && loadedModule.default && typeof loadedModule.default.run === 'function') {
    return loadedModule.default.run
  }

  return null
}

async function loadCustomNodeModule(entryPath) {
  try {
    return require(entryPath)
  } catch (requireError) {
    return await import(pathToFileURL(entryPath).href)
  }
}

;(async () => {
  const rawInput = await readStdin()
  const payload = JSON.parse(rawInput || '{}')
  const loadedModule = await loadCustomNodeModule(payload.entryPath)
  const handler = resolveHandler(loadedModule)

  if (!handler) {
    throw new Error('Custom node entry must export a function via module.exports, exports.run, export default, or export async function run')
  }

  const logs = []
  const appendLog = (level, message) => {
    logs.push({
      level: typeof level === 'string' && level.length > 0 ? level : 'info',
      message: typeof message === 'string' ? message : String(message),
    })
  }
  // console output goes to stderr (and the node log) so it never mixes into the result channel.
  for (const name of ['log', 'info', 'debug']) {
    console[name] = (...args) => {
      const message = format(...args)
      appendLog('info', message)
      process.stderr.write(message + '\n')
    }
  }

  const ctx = {
    inputs: payload.inputs ?? {},
    node: payload.node ?? {},
    workflow: payload.workflow ?? {},
    log: (message, level = 'info') => appendLog(level, message),
    helpers: {
      log: (message, level = 'info') => appendLog(level, message),
      fetchJson: async (url, init) => {
        return await (await checkedFetch(url, init)).json()
      },
      fetchText: async (url, init) => {
        return await (await checkedFetch(url, init)).text()
      },
    },
  }

  const result = await handler(ctx)
  writeResult({ success: true, result, logs })
})().catch((error) => {
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack : undefined
  if (stack) {
    process.stderr.write(stack)
  }
  writeResult({ success: false, error: message, stack })
  process.exit(1)
})
`

type CustomNodeProcessPayload = {
  entryPath: string
  inputs: Record<string, unknown>
  node: {
    id: string
    moduleId: number
    moduleName: string
  }
  workflow: {
    id: number
    name: string
    executionId: number
  }
}

type CustomNodeProcessResponse = {
  success: boolean
  result?: unknown
  logs?: Array<{ level?: 'info' | 'warn' | 'error'; message: string }>
  error?: string
  stack?: string
}

export type CustomNodeExecutionResult = {
  outputs: Record<string, unknown>
  metadata?: Record<string, unknown>
  logs: Array<{ level?: 'info' | 'warn' | 'error'; message: string }>
}

const CUSTOM_NODE_MIME_BY_EXTENSION: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
}

/** Guess one mime type from a file extension for custom-node binary outputs. */
function guessCustomNodeMimeType(filePath: string, dataType: string) {
  return CUSTOM_NODE_MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? (dataType === 'video' ? 'video/mp4' : dataType === 'audio' ? 'audio/mpeg' : 'image/png')
}

/** True when target is root itself or inside it (a bare startsWith would accept a sibling folder sharing the prefix). */
export function isPathInside(root: string, target: string) {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Resolve a custom-node binary output from either a data URL or a file path inside the node folder or this run's temp folder. */
async function resolveCustomNodeBinaryOutput(value: unknown, nodeFolderPath: string, dataType: string, executionId: number) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('Binary custom node outputs must be non-empty strings')
  }

  const trimmedValue = value.trim()
  const dataUrlMatch = trimmedValue.match(/^data:((?:image|video|audio)\/[^;]+);base64,(.+)$/)
  if (dataUrlMatch) {
    return {
      buffer: Buffer.from(dataUrlMatch[2], 'base64'),
      mimeType: dataUrlMatch[1],
      sourcePathForMetadata: undefined,
      originalFileName: undefined,
    }
  }

  const resolvedPath = path.resolve(nodeFolderPath, trimmedValue)
  if (!isPathInside(path.resolve(nodeFolderPath), resolvedPath) && !isPathInside(path.resolve(getGraphExecutionTempDir(executionId)), resolvedPath)) {
    throw new Error('Custom node binary output path must stay inside the node folder or the run temp folder')
  }
  const buffer = await fs.promises.readFile(resolvedPath)
  return {
    buffer,
    mimeType: guessCustomNodeMimeType(resolvedPath, dataType),
    sourcePathForMetadata: resolvedPath,
    originalFileName: path.basename(resolvedPath),
  }
}

function isCustomNodeBinaryType(dataType: string) {
  return dataType === 'image' || dataType === 'mask' || dataType === 'video' || dataType === 'audio'
}

/** Build one runtime artifact for a validated custom-node output value. */
async function buildCustomRuntimeArtifact(params: {
  executionId: number
  nodeId: string
  port: ModulePortDefinition
  value: unknown
  moduleName: string
  nodeFolderPath: string
  resultMetadata?: Record<string, unknown>
}): Promise<RuntimeArtifact> {
  const metadata = { ...params.resultMetadata, kind: 'custom-js-output', module: params.moduleName }
  if (isCustomNodeBinaryType(params.port.data_type)) {
    const resolvedBinary = await resolveCustomNodeBinaryOutput(params.value, params.nodeFolderPath, params.port.data_type, params.executionId)
    const { storagePath } = await saveArtifactBuffer(
      params.executionId,
      params.nodeId,
      params.port.key,
      params.port.data_type,
      resolvedBinary.buffer,
      {
        mimeType: resolvedBinary.mimeType,
        sourcePathForMetadata: resolvedBinary.sourcePathForMetadata,
        originalFileName: resolvedBinary.originalFileName,
      },
    )

    return {
      type: params.port.data_type,
      value: bufferToDataUrl(resolvedBinary.buffer, resolvedBinary.mimeType),
      storagePath,
      metadata,
    }
  }

  return {
    type: params.port.data_type,
    value: params.value,
    metadata,
  }
}

/** Ensure one custom-node output can be represented inside the existing artifact model. */
function validateCustomNodeOutputValue(port: ModulePortDefinition, value: unknown) {
  if (port.data_type === 'text' || port.data_type === 'prompt') {
    if (typeof value !== 'string') {
      throw new Error(`Custom node output ${port.key} must be a string for ${port.data_type}`)
    }
    return
  }

  if (port.data_type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`Custom node output ${port.key} must be a finite number`)
    }
    return
  }

  if (port.data_type === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new Error(`Custom node output ${port.key} must be a boolean`)
    }
    return
  }

  if (isCustomNodeBinaryType(port.data_type)) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new Error(`Custom node output ${port.key} must be a data URL or file path string for ${port.data_type}`)
    }
    return
  }

  try {
    JSON.stringify(value)
  } catch (error) {
    throw new Error(`Custom node output ${port.key} must be JSON-serializable`)
  }
}

/** Normalize the raw child-process result into the execution contract used by the graph executor. */
function normalizeCustomNodeExecutionResult(processResponse: CustomNodeProcessResponse, declaredOutputKeys: ReadonlySet<string>): CustomNodeExecutionResult {
  const rawResult = processResponse.result
  const rawLogs = Array.isArray(processResponse.logs) ? processResponse.logs : []

  if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
    return {
      outputs: {},
      logs: rawLogs,
    }
  }

  const resultRecord = rawResult as Record<string, unknown>
  // An output port literally named "outputs" means the result is flat; the {outputs, metadata, logs} wrapper only applies otherwise.
  const rawOutputs = !declaredOutputKeys.has('outputs') && 'outputs' in resultRecord && resultRecord.outputs && typeof resultRecord.outputs === 'object' && !Array.isArray(resultRecord.outputs)
    ? resultRecord.outputs as Record<string, unknown>
    : resultRecord

  const metadata = !declaredOutputKeys.has('metadata') && 'metadata' in resultRecord && resultRecord.metadata && typeof resultRecord.metadata === 'object' && !Array.isArray(resultRecord.metadata)
    ? resultRecord.metadata as Record<string, unknown>
    : undefined

  const resultLogs = !declaredOutputKeys.has('logs') && Array.isArray(resultRecord.logs)
    ? resultRecord.logs
      .filter((item): item is { level?: 'info' | 'warn' | 'error'; message: string } => !!item && typeof item === 'object' && 'message' in item && typeof item.message === 'string')
    : []

  return {
    outputs: rawOutputs,
    metadata,
    logs: [...rawLogs, ...resultLogs],
  }
}

/** Run one custom JS entry in a separate Node.js child process for stability. */
async function runCustomNodeProcess(payload: CustomNodeProcessPayload, signal?: AbortSignal): Promise<CustomNodeProcessResponse> {
  return await new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GraphAbortError({ kind: 'user_cancel', message: 'Custom node was aborted before start' }))
      return
    }

    const child = spawn(process.execPath, ['-e', CUSTOM_NODE_CHILD_RUNNER_SOURCE], {
      cwd: path.dirname(payload.entryPath),
      stdio: ['pipe', 'pipe', 'pipe'],
      env: Object.fromEntries(CUSTOM_NODE_ENV_KEYS.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]]))),
    })

    let stdout = ''
    let stderr = ''
    let settled = false
    const timeout = setTimeout(() => {
      if (settled) {
        return
      }

      settled = true
      signal?.removeEventListener('abort', onAbort)
      child.kill()
      reject(new Error(`Custom node timed out after ${CUSTOM_NODE_TIMEOUT_MS}ms`))
    }, CUSTOM_NODE_TIMEOUT_MS)

    // 실행이 abort 되면 자식 프로세스를 그대로 두지 않는다. 타임아웃 kill 과 같은 처리를 쓴다.
    const onAbort = () => {
      if (settled) {
        return
      }

      settled = true
      clearTimeout(timeout)
      child.kill()
      reject(new GraphAbortError({ kind: 'user_cancel', message: 'Custom node was aborted' }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
    })

    child.on('error', (error) => {
      if (settled) {
        return
      }

      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
      reject(error)
    })

    child.on('close', () => {
      if (settled) {
        return
      }

      settled = true
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)

      try {
        const markerIndex = stdout.lastIndexOf(CUSTOM_NODE_RESULT_MARKER)
        if (markerIndex < 0) {
          throw new Error(stderr || `Custom node produced no result: ${stdout.slice(0, 200)}`)
        }
        const parsed = JSON.parse(stdout.slice(markerIndex + CUSTOM_NODE_RESULT_MARKER.length)) as CustomNodeProcessResponse
        if (!parsed.success && stderr && !parsed.stack) {
          parsed.stack = stderr
        }
        resolve(parsed)
      } catch (error) {
        reject(new Error(stderr || `Failed to parse custom node result: ${stdout}`))
      }
    })

    // The child may exit before reading its input; the close handler reports why.
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })
}

/** Execute one custom JS module once and validate its declared outputs without persisting artifacts. */
export async function runCustomJsModuleOnce(params: {
  moduleDefinition: ParsedModuleDefinition
  resolvedInputs: Record<string, unknown>
  node: {
    id: string
    moduleId: number
    moduleName: string
  }
  workflow: {
    id: number
    name: string
    executionId: number
  }
  signal?: AbortSignal
}) {
  const entry = typeof params.moduleDefinition.template_defaults?.entry === 'string' ? params.moduleDefinition.template_defaults.entry : null
  const folderPath = typeof params.moduleDefinition.source_path === 'string' ? params.moduleDefinition.source_path : null
  const entryPath = entry && folderPath ? path.resolve(folderPath, entry) : null

  if (!folderPath || !entryPath) {
    throw new Error(`Custom JS module ${params.moduleDefinition.name} is missing source_path or entry`)
  }

  const processResponse = await runCustomNodeProcess({
    entryPath,
    inputs: params.resolvedInputs,
    node: params.node,
    workflow: params.workflow,
  }, params.signal)

  if (!processResponse.success) {
    throw new Error(processResponse.error || `Custom JS module failed: ${params.moduleDefinition.name}`)
  }

  const declaredOutputPorts = new Map(params.moduleDefinition.output_ports.map((port) => [port.key, port]))
  const executionResult = normalizeCustomNodeExecutionResult(processResponse, new Set(declaredOutputPorts.keys()))
  const outputKeys = Object.keys(executionResult.outputs)
  const unknownOutputKeys = outputKeys.filter((key) => !declaredOutputPorts.has(key))
  if (unknownOutputKeys.length > 0) {
    throw new Error(`Custom node returned undeclared outputs: ${unknownOutputKeys.join(', ')}`)
  }

  for (const port of params.moduleDefinition.output_ports) {
    if (!(port.key in executionResult.outputs)) {
      if (port.required) {
        throw new Error(`Custom node did not return required output: ${port.key}`)
      }
      continue
    }

    validateCustomNodeOutputValue(port, executionResult.outputs[port.key])
  }

  return {
    executionResult,
    entry,
    folderPath,
  }
}

/** Execute a file-backed local custom JS node and persist its declared outputs. */
export async function executeCustomJsModule(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, unknown>,
) {

  const { executionResult, folderPath } = await runCustomJsModuleOnce({
    moduleDefinition,
    resolvedInputs,
    node: {
      id: node.id,
      moduleId: moduleDefinition.id,
      moduleName: moduleDefinition.name,
    },
    workflow: {
      id: context.workflow.id,
      name: context.workflow.name,
      executionId: context.executionId,
    },
    signal: context.signal,
  })

  const nodeArtifacts: Record<string, RuntimeArtifact> = {}

  for (const port of moduleDefinition.output_ports) {
    if (!(port.key in executionResult.outputs)) {
      continue
    }

    const value = executionResult.outputs[port.key]
    nodeArtifacts[port.key] = await buildCustomRuntimeArtifact({
      executionId: context.executionId,
      nodeId: node.id,
      port,
      value,
      moduleName: moduleDefinition.name,
      nodeFolderPath: folderPath,
      resultMetadata: {
        ...executionResult.metadata,
        ...(executionResult.logs.length > 0 ? { logs: executionResult.logs.slice(-CUSTOM_NODE_MAX_LOGS) } : {}),
      },
    })
  }

  context.artifactsByNode.set(node.id, nodeArtifacts)
}

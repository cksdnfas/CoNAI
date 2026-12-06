import { isDeepStrictEqual } from 'util'
import { findReachedPorts } from '@conai/shared'
import type { McpRequester } from '../../mcp/context'
import { requesterPermissionKeys, requireContextRight, RUN_ACCESS_PERMISSIONS } from '../../middleware/featureAccess'
import { ModuleDefinitionModel } from '../../models/ModuleDefinition'
import type { GraphWorkflowDocument, GraphWorkflowExposedInput, GraphWorkflowRecord } from '../../types/moduleGraph'
import { parseJsonishInput } from '../../utils/jsonishInput'
import { hasConfiguredAuth } from '../auth/sessionAccess'
import { ChatLorebookStore } from '../codex-chat/chatLorebook'
import { OwnedLorebookStore } from '../codex-chat/chatLorebookFiles'
import { ChatProfileStore } from '../codex-chat/chatProfiles'
import { CodexChatStore } from '../codex-chat/codexChatStore'
import { fileOwnerKey } from '../fileStoreService'
import { GroupPathError, parseGroupPath } from '../groupPathService'
import { isLibraryAudioRef, isLibraryImageRef, isOwnInputImage, type LibraryAudioRef, type LibraryImageRef } from '../workflowInputImages'
import { resolveSystemOperationKey } from './operation-key'
import { parseModuleDefinition, parsePositiveIntegerish, type ExecutionContext } from './shared'
import { isProfileAllowedForRun } from './workflow-llm-runtime'
import { GraphRunInputError, normalizeGraphRunInputValues } from './graphRunInputKeys'

/**
 * The run rules. What a workflow does inside is its maker's responsibility: nodes do not check the account that runs
 * it. A runner answers only for the values they put in, and gets only their own results.
 */

/** Who starts a run: an account, an MCP key's permission group, or neither (a local caller, which is not checked). */
export type GraphRunner = { requester?: McpRequester; keyGroup?: string | null }

export { GraphRunInputError, graphInputKeyIn, legacyGraphInputKey, normalizeGraphRunInputValues, validateGraphExposedInputIds } from './graphRunInputKeys'

/** The library images, videos and sounds a value points at, also inside JSON text; each grant is checked for its own id. */
function libraryRefs(value: unknown): Array<(LibraryImageRef | LibraryAudioRef) & { grant?: unknown }> {
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text.startsWith('{') && !text.startsWith('[')) return []
    const parsed = parseJsonishInput(text, undefined)
    return typeof parsed === 'object' ? libraryRefs(parsed) : []
  }
  if (!value || typeof value !== 'object') return []
  const grant = (value as { grant?: unknown }).grant
  const refs = [
    ...(isLibraryImageRef(value) ? [{ composite_hash: value.composite_hash, grant }] : []),
    ...(isLibraryAudioRef(value) ? [{ audio_candidate_id: value.audio_candidate_id, grant }] : []),
  ]
  return refs.length > 0 ? refs : Object.values(value).flatMap(libraryRefs)
}

/** The value a run uses when the runner leaves this input alone. */
function storedInputValue(graph: GraphWorkflowDocument, input: GraphWorkflowExposedInput) {
  return graph.nodes.find((node) => node.id === input.node_id)?.input_values?.[input.port_key]
}

/** The graph's system modules, by id, with their operation keys. */
function systemModules(graph: GraphWorkflowDocument) {
  const ids = [...new Set(graph.nodes.map((node) => node.module_id))]
  return new Map(ModuleDefinitionModel.findByIds(ids).filter((module) => module.engine_type === 'system')
    .map((module) => [module.id, resolveSystemOperationKey(parseModuleDefinition(module)) ?? '']))
}

const isBlank = (value: unknown) => value === undefined || value === null || value === ''

export function hasMeaningfulValue(value: unknown) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  return true
}

/** The run values for a workflow's exposed inputs: supplied ones over defaults, each checked against its input. */
export function validateGraphRunInputs(exposedInputs: GraphWorkflowExposedInput[], supplied: Record<string, unknown>) {
  const inputById = new Map(exposedInputs.map(input => [input.id, input]))
  const unknownIds = Object.keys(supplied).filter(id => !inputById.has(id))
  if (unknownIds.length > 0) throw new Error(`Unknown graph workflow input(s): ${unknownIds.join(', ')}`)

  const runtimeInputs: Record<string, unknown> = {}
  for (const input of exposedInputs) {
    const suppliedValue = Object.prototype.hasOwnProperty.call(supplied, input.id) ? supplied[input.id] : undefined
    let value = suppliedValue !== undefined ? suppliedValue : input.default_value
    if (input.required && !hasMeaningfulValue(value)) {
      throw new Error(`Required graph workflow input is missing: ${input.label || input.id} (${input.id})`)
    }
    if (value === undefined) continue
    // An optional input left empty clears the saved value, so there is nothing to check.
    if (!hasMeaningfulValue(value)) {
      runtimeInputs[input.id] = value
      continue
    }
    // On/off inputs used to be a 'true' / 'false' select, and older clients still send that text.
    if (input.data_type === 'boolean' && typeof value === 'string' && /^(true|false)$/i.test(value.trim())) value = value.trim().toLowerCase() === 'true'
    // A select that also takes typed values (an image size) leaves them to the node's own request checks.
    if (input.options?.length && input.allow_custom_value !== true && typeof value === 'string' && !input.options.includes(value)) {
      throw new Error(`${input.label || input.id} must be one of: ${input.options.join(', ')}`)
    }
    if (input.data_type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) {
      throw new Error(`${input.label || input.id} must be a finite number`)
    }
    if (input.data_type === 'boolean' && typeof value !== 'boolean') {
      throw new Error(`${input.label || input.id} must be a boolean`)
    }
    runtimeInputs[input.id] = value
  }
  return runtimeInputs
}

/**
 * Check what the runner put in, once, when a run or a schedule is set up: a library item they picked must be one they
 * may read, and a character, room or lorebook must be theirs to use, at every port the value reaches. A value equal to
 * the stored one is the maker's.
 */
export function assertRunnerInputsAllowed(graph: GraphWorkflowDocument, inputValues: Record<string, unknown> | null | undefined, runner: GraphRunner) {
  if (!inputValues) return
  const exposedById = new Map((graph.metadata?.exposed_inputs ?? []).map((input) => [input.id, input]))
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  let modules: Map<number, string> | null = null
  const accountId = runner.requester?.accountId ?? null
  const requireLibraryRead = () => {
    try {
      requireContextRight(runner, 'read')
    } catch {
      throw new GraphRunInputError('라이브러리를 볼 권한이 없어서 이 값은 쓸 수 없어.')
    }
  }

  for (const [id, value] of Object.entries(inputValues)) {
    const input = exposedById.get(id)
    if (!input || isBlank(value)) continue
    const stored = storedInputValue(graph, input)
    if (isDeepStrictEqual(value, stored) || isDeepStrictEqual(value, input.default_value)) continue
    const refs = libraryRefs(value)
    if (refs.some((ref) => !isOwnInputImage(ref, accountId))) requireLibraryRead()

    modules ??= systemModules(graph)
    const numericId = parsePositiveIntegerish(value)
    for (const port of findReachedPorts(graph, input)) {
      const node = nodeById.get(port.nodeId)
      if (!node || !modules.has(node.module_id)) continue
      switch (port.portKey) {
        case 'composite_hash':
        case 'reference':
          // An image the runner brought comes as a granted ref; anything else names a library image.
          if (refs.length === 0) requireLibraryRead()
          break
        case 'character_setting_id':
        case 'library_group_id':
        case 'search_tags':
        case 'search_filter':
        case 'max_rating':
          requireLibraryRead()
          break
        case 'group_path': {
          try {
            requireContextRight(runner, 'edit')
          } catch {
            throw new GraphRunInputError('그룹을 만들거나 넣을 권한이 없어서 그룹 경로는 바꿀 수 없어.')
          }
          const isDirectGroupPath = (port.nodeId === input.node_id && port.portKey === 'group_path')
            || (modules.get(nodeById.get(input.node_id)?.module_id ?? -1)?.startsWith('system.constant_') === true
              && (graph.edges ?? []).some((edge) => edge.source_node_id === input.node_id && edge.target_node_id === port.nodeId && edge.target_port_key === 'group_path'))
          if (isDirectGroupPath && (typeof value !== 'string' || value.trim().length > 0)) {
            try {
              parseGroupPath(value)
            } catch (error) {
              if (error instanceof GroupPathError) throw new GraphRunInputError(error.message, 400)
              throw error
            }
          }
          break
        }
        case 'profile_id': {
          const profile = numericId === null ? null : ChatProfileStore.find(numericId)
          if (profile && !isProfileAllowedForRun(profile, accountId)) throw new GraphRunInputError(`이 캐릭터는 쓸 수 없어: ${profile.name}`)
          break
        }
        case 'room_id':
          if (numericId !== null && ((accountId === null && hasConfiguredAuth()) || !CodexChatStore.findThread(numericId, accountId))) {
            throw new GraphRunInputError('네 채팅방만 고를 수 있어.')
          }
          break
        case 'lorebook_id': {
          const book = numericId === null ? null : ChatLorebookStore.find(numericId)
          const mine = book && (accountId !== null || !hasConfiguredAuth()) ? OwnedLorebookStore.find(book.id, fileOwnerKey(accountId)) : null
          if (book && book.kind !== 'global' && !mine) throw new GraphRunInputError('네 로어북만 고를 수 있어.')
          break
        }
      }
    }
  }
}

/** The characters a graph stores, by the node port holding each: a profile port's own value, or a constant's that reaches one. */
function storedProfileChoices(graph: GraphWorkflowDocument | null): Map<string, unknown> {
  const choices = new Map<string, unknown>()
  if (!Array.isArray(graph?.nodes)) return choices
  const modules = systemModules(graph)
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]))
  const isProfilePort = (port: { nodeId: string; portKey: string }) => port.portKey === 'profile_id' && modules.has(nodeById.get(port.nodeId)?.module_id ?? -1)
  for (const node of graph.nodes) {
    const operation = modules.get(node.module_id)
    if (operation === undefined) continue
    for (const [portKey, value] of Object.entries(node.input_values ?? {})) {
      if (isBlank(value)) continue
      const ports = operation.startsWith('system.constant_') ? findReachedPorts(graph, { node_id: node.id, port_key: portKey }) : [{ nodeId: node.id, portKey }]
      if (ports.some(isProfilePort)) choices.set(`${node.id}.${portKey}`, value)
    }
  }
  return choices
}

/** A saved graph may only gain characters its saver may use; values that were already there are left alone. */
export function assertSaverMayUseProfiles(graph: GraphWorkflowDocument, previous: GraphWorkflowDocument | null, saverAccountId: number | null) {
  const choices = storedProfileChoices(graph)
  if (choices.size === 0) return
  const before = storedProfileChoices(previous)
  for (const [key, value] of choices) {
    if (before.get(key) === value) continue
    const profileId = parsePositiveIntegerish(value)
    const profile = profileId === null ? null : ChatProfileStore.find(profileId)
    if (profile && !isProfileAllowedForRun(profile, saverAccountId)) throw new GraphRunInputError(`네가 쓸 수 없는 캐릭터야: ${profile.name}`)
  }
}

/**
 * The account a run's chat, board and lorebook nodes act as: who last saved the workflow. Workflows saved before that
 * was kept act as the runner, as they always did; null is the owner of an install without accounts.
 */
export function makerAccountId(context: ExecutionContext): number | null {
  return context.workflow.savedByAccountId ?? context.requestedByAccountId ?? null
}

/**
 * The run values for a workflow a call node runs for the runner: only one the runner could run themselves, or a public
 * one. When a run input of the calling workflow reaches the node, the runner may have put the values in, so they meet
 * the run rules of the called workflow.
 */
export function resolveWorkflowCallInputs(
  context: ExecutionContext,
  nodeId: string,
  called: GraphWorkflowRecord,
  calledGraph: GraphWorkflowDocument,
  rawSupplied: Record<string, unknown>,
) {
  const supplied = normalizeGraphRunInputValues(calledGraph.metadata?.exposed_inputs ?? [], rawSupplied)
  const requester = { accountId: context.requestedByAccountId ?? null, accountType: context.requestedByAccountType ?? null }
  const keys = requesterPermissionKeys(requester)
  if (!(called.is_public_page && called.is_active) && !RUN_ACCESS_PERMISSIONS.some((key) => keys.includes(key))) {
    throw new GraphRunInputError(`이 워크플로를 실행할 권한이 없어: ${called.name}`)
  }
  const runtimeInputs = validateGraphRunInputs(calledGraph.metadata?.exposed_inputs ?? [], supplied)
  const graph = context.workflow.graph
  if ((graph.metadata?.exposed_inputs ?? []).some((input) => findReachedPorts(graph, input).some((port) => port.nodeId === nodeId))) {
    assertRunnerInputsAllowed(calledGraph, supplied, { requester })
  }
  return runtimeInputs
}

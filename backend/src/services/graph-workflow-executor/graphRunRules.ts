import { isDeepStrictEqual } from 'util'
import type { McpRequester } from '../../mcp/context'
import { requireContextRight } from '../../middleware/featureAccess'
import { ModuleDefinitionModel } from '../../models/ModuleDefinition'
import type { GraphWorkflowDocument, GraphWorkflowExposedInput } from '../../types/moduleGraph'
import { parseJsonishInput } from '../../utils/jsonishInput'
import { hasConfiguredAuth } from '../auth/sessionAccess'
import { ChatLorebookStore } from '../codex-chat/chatLorebook'
import { OwnedLorebookStore } from '../codex-chat/chatLorebookFiles'
import { ChatProfileStore } from '../codex-chat/chatProfiles'
import { CodexChatStore } from '../codex-chat/codexChatStore'
import { fileOwnerKey } from '../fileStoreService'
import { isLibraryImageRef, isOwnInputImage } from '../workflowInputImages'
import { parsePositiveIntegerish, type ExecutionContext } from './shared'
import { isProfileAllowedForRun } from './workflow-llm-runtime'

/**
 * The run rules. What a workflow does inside is its maker's responsibility: nodes do not check the account that runs
 * it. A runner answers only for the values they put in, and gets only their own results.
 */

/** Who starts a run: an account, an MCP key's permission group, or neither (a local caller, which is not checked). */
export type GraphRunner = { requester?: McpRequester; keyGroup?: string | null }

export class GraphRunInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GraphRunInputError'
  }
}

/** Whether the value points at a library image the runner did not bring themselves. */
function hasLibraryRef(value: unknown, accountId: number | null): boolean {
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text.startsWith('{') && !text.startsWith('[')) return false
    const parsed = parseJsonishInput(text, undefined)
    return typeof parsed === 'object' && hasLibraryRef(parsed, accountId)
  }
  if (!value || typeof value !== 'object') return false
  if (isLibraryImageRef(value)) return !isOwnInputImage(value, accountId)
  return Object.values(value).some((entry) => hasLibraryRef(entry, accountId))
}

/** The value a run uses when the runner leaves this input alone. */
function storedInputValue(graph: GraphWorkflowDocument, input: GraphWorkflowExposedInput) {
  return graph.nodes.find((node) => node.id === input.node_id)?.input_values?.[input.port_key]
}

function systemModuleIds(graph: GraphWorkflowDocument) {
  const ids = [...new Set(graph.nodes.map((node) => node.module_id))]
  return new Set(ModuleDefinitionModel.findByIds(ids).filter((module) => module.engine_type === 'system').map((module) => module.id))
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
    const value = suppliedValue !== undefined ? suppliedValue : input.default_value
    if (input.required && !hasMeaningfulValue(value)) {
      throw new Error(`Required graph workflow input is missing: ${input.label || input.id} (${input.id})`)
    }
    if (value === undefined) continue
    if (input.options?.length && typeof value === 'string' && !input.options.includes(value)) {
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
 * may read, and a character, room or lorebook must be theirs to use. A value equal to the stored one is the maker's.
 */
export function assertRunnerInputsAllowed(graph: GraphWorkflowDocument, inputValues: Record<string, unknown> | null | undefined, runner: GraphRunner) {
  if (!inputValues) return
  const exposedById = new Map((graph.metadata?.exposed_inputs ?? []).map((input) => [input.id, input]))
  let systemIds: Set<number> | null = null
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
    if (hasLibraryRef(value, accountId)) requireLibraryRead()

    const node = graph.nodes.find((entry) => entry.id === input.node_id)
    systemIds ??= systemModuleIds(graph)
    if (!node || !systemIds.has(node.module_id)) continue
    const numericId = parsePositiveIntegerish(value)
    switch (input.port_key) {
      case 'composite_hash':
      case 'reference':
      case 'character_setting_id':
        requireLibraryRead()
        break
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

/** A saved graph may only gain characters its saver may use; values that were already there are left alone. */
export function assertSaverMayUseProfiles(graph: GraphWorkflowDocument, previous: GraphWorkflowDocument | null, saverAccountId: number | null) {
  if (!Array.isArray(graph?.nodes)) return
  const before = new Map((previous?.nodes ?? []).map((node) => [node.id, node.input_values?.profile_id]))
  const changed = graph.nodes.filter((node) => !isBlank(node.input_values?.profile_id) && node.input_values?.profile_id !== before.get(node.id))
  if (changed.length === 0) return
  const systemIds = systemModuleIds(graph)
  for (const node of changed) {
    const profileId = systemIds.has(node.module_id) ? parsePositiveIntegerish(node.input_values?.profile_id) : null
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

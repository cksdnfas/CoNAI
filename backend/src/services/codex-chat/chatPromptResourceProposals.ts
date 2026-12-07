import type { ChatExecutionContext, ChatPromptResourceProposal, ChatProposal, ChatProposalDisplayRow } from '@conai/shared'
import { z } from 'zod'
import type { McpRequester } from '../../mcp/context'
import { PromptCollectionModel } from '../../models/PromptCollection'
import { PromptPresetModel } from '../../models/PromptPreset'
import { WildcardModel } from '../../models/Wildcard'
import { nativeEditRevision } from '../nativeEditRevision'
import { createPromptItem, PromptCollectionMutationError, PromptCollectionMutationService, promptAuthorInput, promptItemUpdateError, updatePromptItem } from '../promptCollectionMutationService'
import { createPromptPreset, updatePromptPreset } from '../promptPresetService'
import { WildcardService } from '../wildcardService'
import { ChatProposalApplyError, ChatProposalStore, openProposalOfKind, requireProposalActionRight } from './chatProposals'
import { requireActiveChatReply } from './chatReplyRegistry'

/**
 * Saved prompts, prompt presets and wildcards proposed from a chat with no screen open. Proposing reads and validates;
 * applying runs the prompt screen's own services (the same as POST/PUT/DELETE on their routes) with the page action's
 * live permission and the record's revision, and nothing is written before the person applies the card.
 */

type Target = ChatPromptResourceProposal['target']
type PromptType = 'positive' | 'negative' | 'auto'

export const promptResourceProposalSchema = z.object({
  target: z.enum(['prompt', 'preset', 'wildcard']),
  operation: z.enum(['create', 'update', 'delete']),
  id: z.number().int().positive().optional().describe('The prompt, preset or wildcard to update or delete'),
  prompt_type: z.enum(['positive', 'negative', 'auto']).optional().describe('Prompts only: which collection (default positive)'),
  fields: z.record(z.string(), z.unknown()).optional().describe('create/update: the screen save body. prompt {prompt, synonyms[], group_id (0 = ungrouped)}; preset {name, description, parent_id, items:[{description, value}]}; wildcard {name, description, parent_id, items:{general|nai|comfyui:[{content, weight}]}, include_children 0|1, only_children 0|1, type wildcard|chain, chain_option replace|append}. Update sends only what changes.'),
  cascade: z.boolean().optional().describe('Preset/wildcard delete: also delete its children'),
  expected_revision: z.string().optional().describe('assistant_revision you read; refused when the record changed since'),
}).strict()
export type PromptResourceProposalInput = z.infer<typeof promptResourceProposalSchema>

const ACTION = (target: Target, operation: ChatPromptResourceProposal['operation']) => `${target}.${operation}`
const fail = (message: string, status = 400) => new ChatProposalApplyError(message, status)

/** The record as its screen reads it (and as its revision is computed), or null. */
function currentRecord(target: Target, id: number, type: PromptType): Record<string, unknown> | null {
  if (target === 'prompt') return PromptCollectionModel.findById(id, type) ?? null
  if (target === 'preset') return (PromptPresetModel.findByIdWithItems(id) as unknown as Record<string, unknown> | undefined) ?? null
  return (WildcardModel.findByIdWithItems(id) as unknown as Record<string, unknown> | undefined) ?? null
}

function shown(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—'
  if (Array.isArray(value)) {
    return value.map((item) => item && typeof item === 'object'
      ? 'description' in item ? `${String((item as { description: unknown }).description)}: ${String((item as { value?: unknown }).value ?? '')}`
        : 'content' in item ? `${'tool' in item ? `[${String((item as { tool: unknown }).tool)}] ` : ''}${String((item as { content: unknown }).content)}${Number((item as { weight?: unknown }).weight ?? 1) !== 1 ? ` (${String((item as { weight?: unknown }).weight)})` : ''}` : JSON.stringify(item)
      : String(item)).join('\n') || '—'
  }
  if (typeof value === 'object') {
    // Wildcard items arrive grouped by tool.
    return Object.entries(value as Record<string, unknown>).flatMap(([tool, items]) => Array.isArray(items) ? items.map((item) => `[${tool}] ${shown([item])}`) : []).join('\n') || JSON.stringify(value)
  }
  const text = String(value)
  return text.length > 600 ? `${text.slice(0, 599)}…` : text
}

function displayRows(input: Record<string, unknown>, before: Record<string, unknown> | null): ChatProposalDisplayRow[] {
  return Object.entries(input).filter(([key]) => key !== 'type').map(([key, value]) => {
    let previous = before?.[key]
    if (key === 'synonyms' && typeof previous === 'string') { try { previous = JSON.parse(previous) } catch { /* shown as stored */ } }
    return { label: key, before: before ? shown(previous) : '—', after: shown(value) }
  }).filter((row) => row.before !== row.after)
}

/** Validates a proposed change as the screen's save would and returns the card to store. */
export function buildPromptResourceProposal(input: PromptResourceProposalInput): Omit<ChatPromptResourceProposal, 'saved'> {
  const { target, operation } = input
  const type: PromptType = input.prompt_type ?? 'positive'
  if (target !== 'prompt' && input.prompt_type) throw fail('prompt_type is only for target prompt.')
  if (operation === 'create' && input.id !== undefined) throw fail('create takes no id.')
  if (operation !== 'create' && input.id === undefined) throw fail(`${operation} needs the id of the ${target}.`)
  if (operation === 'delete' && input.fields) throw fail('delete takes no fields.')
  if (operation !== 'delete' && (!input.fields || Object.keys(input.fields).length === 0)) throw fail('fields are required for create and update.')
  if (input.cascade !== undefined && (operation !== 'delete' || target === 'prompt')) throw fail('cascade is only for preset or wildcard delete.')

  const current = input.id === undefined ? null : currentRecord(target, input.id, type)
  if (input.id !== undefined && !current) throw fail(`${target} ${input.id} not found.`, 404)
  const revision = current ? nativeEditRevision(current) : null
  if (input.expected_revision && input.expected_revision !== revision) throw fail('The record changed since you read it. Read it again and propose from the current values.', 409)
  const fields = input.fields ?? {}

  let body: Record<string, unknown> | null = null
  if (operation === 'delete') {
    body = input.cascade ? { cascade: true } : null
  } else if (target === 'prompt') {
    // The prompt screen saves the whole row: a change keeps what it does not name.
    const synonyms = current ? (() => { try { return JSON.parse(String(current.synonyms ?? '[]')) as unknown } catch { return [] } })() : []
    const merged = { prompt: current?.prompt, synonyms, group_id: current?.group_id ?? 0, ...fields, type }
    let author
    try { author = promptAuthorInput(merged) } catch (error) { throw fail(error instanceof Error ? error.message : String(error)) }
    body = { type, prompt: author.prompt, synonyms: author.synonyms, group_id: author.groupId ?? 0 }
  } else {
    const name = fields.name
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) throw fail('name must be a non-empty string.')
    if (operation === 'create' && typeof name !== 'string') throw fail('name is required.')
    if (operation === 'create' && fields.items === undefined) throw fail('items are required.')
    const byName = typeof name === 'string' ? (target === 'preset' ? PromptPresetModel.findByName(name.trim()) : WildcardModel.findByName(name)) : null
    if (byName && byName.id !== input.id) throw fail(`A ${target} named "${String(name)}" already exists.`, 409)
    body = fields
  }

  const name = target === 'prompt'
    ? String(body?.prompt ?? current?.prompt ?? '')
    : String((body as { name?: unknown } | null)?.name ?? current?.name ?? '')
  return {
    kind: 'prompt_resource', target, operation, targetId: input.id ?? null, name,
    input: target === 'prompt' && operation === 'delete' ? { type } : body,
    display: operation === 'delete' || !body ? [] : displayRows(body, current),
    revision,
  }
}

export function proposePromptResource(context: ChatExecutionContext, requester: McpRequester | undefined, input: PromptResourceProposalInput): ChatProposal {
  requireActiveChatReply(context)
  const value = promptResourceProposalSchema.parse(input)
  // The model learns at once what the person could not apply.
  if (requester) requireProposalActionRight(requester, ACTION(value.target, value.operation))
  return ChatProposalStore.add(context, buildPromptResourceProposal(value))
}

/**
 * Applies the card as the chat's owner: the action's live permission, then the screen's own service with the reviewed
 * revision. Every step is synchronous (better-sqlite3), so no other request runs between the open-card check, the write
 * and the saved mark: a second apply finds the card saved.
 */
export function applyPromptResourceProposal(requester: McpRequester, id: number): ChatProposal {
  const proposal = openProposalOfKind(id, 'prompt_resource')
  requireProposalActionRight(requester, ACTION(proposal.target, proposal.operation))
  const type = ((proposal.input as { type?: PromptType } | null)?.type ?? 'positive') as PromptType
  const targetId = proposal.targetId
  const sameRevision = (current: unknown) => proposal.revision === null || nativeEditRevision(current) === proposal.revision
  const changed = () => fail('제안 이후 내용이 바뀌었어. 새로 읽고 다시 제안해줘.', 409)
  if (targetId !== null) {
    const current = currentRecord(proposal.target, targetId, type)
    if (!current) throw fail('대상을 찾을 수 없어.', 404)
    if (!sameRevision(current)) throw changed()
  }
  let savedId: number | null = targetId
  if (proposal.operation === 'delete') {
    const cascade = (proposal.input as { cascade?: boolean } | null)?.cascade === true
    try {
      const deleted = proposal.target === 'prompt' ? PromptCollectionMutationService.deletePrompts([targetId!], type).length > 0
        : proposal.target === 'preset' ? PromptPresetModel.delete(targetId!, cascade) : WildcardModel.delete(targetId!, cascade)
      if (!deleted) throw fail('대상을 찾을 수 없어.', 404)
    } catch (error) {
      if (error instanceof PromptCollectionMutationError) throw fail(error.message, error.status)
      throw error
    }
  } else if (proposal.target === 'prompt') {
    let author
    try { author = promptAuthorInput(proposal.input ?? {}) } catch (error) { throw fail(error instanceof Error ? error.message : String(error)) }
    if (proposal.operation === 'create') {
      savedId = createPromptItem(author)
      if (savedId === null) throw fail('같은 프롬프트가 이미 있어.', 409)
    } else {
      const status = updatePromptItem(targetId!, author, sameRevision)
      if (status !== 200) throw fail(promptItemUpdateError(status), status)
    }
  } else {
    const body = (proposal.input ?? {}) as Record<string, any>
    const result = proposal.target === 'preset'
      ? proposal.operation === 'create' ? createPromptPreset(body) : updatePromptPreset(targetId!, body, sameRevision)
      : proposal.operation === 'create' ? WildcardService.createWildcard(body as never) : WildcardService.updateWildcard(targetId!, body, sameRevision)
    if (!result) throw changed()
    if (!result.ok) throw fail(result.error, result.status)
    savedId = ('preset' in result ? result.preset?.id : result.wildcard?.id) ?? savedId
  }
  const saved = ChatProposalStore.markSaved(id, savedId, { notify: false }) as ChatProposal
  ChatProposalStore.notifySaved(saved)
  return saved
}

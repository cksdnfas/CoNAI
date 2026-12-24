import { useSyncExternalStore } from 'react'
import type { GenerationServiceType } from '@/lib/api-image-generation-types'
import type { ImageRecord } from '@/types/image'
import type { SelectedImageDraft } from './image-generation-shared'

/** One "load these settings" request raised from the generation history, waiting for its provider form. */
export type HistorySettingsLoadRequest = {
  nonce: number
  historyId: number
  serviceType: GenerationServiceType
  workflowId: number | null
  payload: Record<string, unknown>
}

let pendingRequest: HistorySettingsLoadRequest | null = null
let nextNonce = 1
const listeners = new Set<() => void>()

function emit() {
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot() {
  return pendingRequest
}

/**
 * Queue settings from a history record for the matching provider form.
 * The page switches to the provider tab/workflow and the provider panel applies and consumes it.
 */
export function requestHistorySettingsLoad(input: Omit<HistorySettingsLoadRequest, 'nonce'>) {
  pendingRequest = { ...input, nonce: nextNonce }
  nextNonce += 1
  emit()
}

/** Drop the pending request once a panel handled it (applied, declined, or failed). */
export function consumeHistorySettingsLoad(nonce: number) {
  if (pendingRequest?.nonce !== nonce) {
    return
  }

  pendingRequest = null
  emit()
}

/** Read the pending history settings load request, if any. */
export function usePendingHistorySettingsLoad() {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export type GenerationCarryText = 'prompt' | 'tags'

/** The picture brought to the generation page (생성에 쓰기): the forms' strip offers it until it is put away. */
export type GenerationCarry = {
  /** New on every carry. */
  nonce: number
  /** The account that brought it (resolveAccountDraftOwner). */
  owner: string
  image: ImageRecord
  /** Text to write on arrival, asked by the icon of a prompt or tag heading. */
  pending: GenerationCarryText | null
  /** `${surface}:${slot}` already filled, where the form itself cannot show it: texts, settings, uploaded pictures. */
  done: readonly string[]
  /** The loaded picture, as is and converted by the save settings; a form that holds one shows its slot ticked. */
  drafts: { original?: SelectedImageDraft; converted?: SelectedImageDraft }
}

let carry: GenerationCarry | null = null

function getCarrySnapshot() {
  return carry
}

/** What the picture shows: a stored file keeps its id when its content is replaced, but its address carries the time of the change. */
export const carryIdentity = (image: ImageRecord) => image.stored_file_id ? `${image.stored_file_id} ${image.image_url}` : image.composite_hash ?? String(image.id)

function updateCarry(nonce: number, patch: Partial<GenerationCarry>) {
  if (carry?.nonce !== nonce) {
    return
  }

  carry = { ...carry, ...patch }
  emit()
}

/** Hold a picture for the generation forms. The same picture again keeps what was already placed. */
export function carryToGeneration(owner: string, image: ImageRecord, pending: GenerationCarryText | null = null) {
  const same = carry?.owner === owner && carryIdentity(carry.image) === carryIdentity(image) ? carry : null
  carry = { nonce: nextNonce, owner, image, pending, done: same?.done ?? [], drafts: same?.drafts ?? {} }
  nextNonce += 1
  emit()
}

/** The text asked for on arrival; cleared at once, so it is written a single time. */
export function takeCarryPending(nonce: number) {
  const pending = carry?.nonce === nonce ? carry.pending : null
  if (pending) {
    updateCarry(nonce, { pending: null })
  }
  return pending
}

export function markCarryDone(nonce: number, key: string) {
  if (carry && !carry.done.includes(key)) {
    updateCarry(nonce, { done: [...carry.done, key] })
  }
}

export function keepCarryDraft(nonce: number, kind: 'original' | 'converted', draft: SelectedImageDraft) {
  if (carry) {
    updateCarry(nonce, { drafts: { ...carry.drafts, [kind]: draft } })
  }
}

export function dropGenerationCarry() {
  carry = null
  emit()
}

/** Read the held picture; null for another account than the one that brought it. */
export function useGenerationCarry(owner: string) {
  const held = useSyncExternalStore(subscribe, getCarrySnapshot, getCarrySnapshot)
  return held?.owner === owner ? held : null
}

/** What a library screen sends to the generation forms: a character setting or art style to load, or prompts to write. */
export type GenerationItem =
  | { kind: 'character' | 'style'; id: number; name: string }
  | { kind: 'prompts'; negative: boolean; text: string }

/** The one item held until a form uses it or it is put away; a newer one takes its place. */
export type HeldGenerationItem = GenerationItem & {
  /** New on every send. */
  nonce: number
  /** The account that sent it (resolveAccountDraftOwner). */
  owner: string
  /** Nothing opens for it by itself: a form's load dialog is on it, or its question about a filled prompt was closed. */
  taken: boolean
}

let heldItem: HeldGenerationItem | null = null

function getHeldItemSnapshot() {
  return heldItem
}

export function holdGenerationItem(owner: string, item: GenerationItem) {
  heldItem = { ...item, nonce: nextNonce, owner, taken: false }
  nextNonce += 1
  emit()
}

export function markGenerationItemTaken(nonce: number, taken: boolean) {
  if (heldItem?.nonce !== nonce || heldItem.taken === taken) {
    return
  }

  heldItem = { ...heldItem, taken }
  emit()
}

/** Let go of the item; false when it was used or put away already, so nothing is written twice. */
export function dropGenerationItem(nonce: number) {
  if (heldItem?.nonce !== nonce) {
    return false
  }

  heldItem = null
  emit()
  return true
}

/** Read the held item; null for another account than the one that sent it. */
export function useHeldGenerationItem(owner: string) {
  const held = useSyncExternalStore(subscribe, getHeldItemSnapshot, getHeldItemSnapshot)
  return held?.owner === owner ? held : null
}

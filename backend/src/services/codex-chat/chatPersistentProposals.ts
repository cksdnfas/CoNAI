import type { ChatProposal } from '@conai/shared'
import type { McpRequester } from '../../mcp/context'
import { attachMainImagesDatabase } from '../../database/userSettingsBootstrap'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { isConfirmedAdminRequester, requesterHasRight } from '../../middleware/featureAccess'
import { createArtStyle, deleteArtStyle, patchArtStyle, requireArtStyleImageAccess } from '../artStyles'
import { characterChanged, characterSettingRow, createCharacterSetting, deleteCharacterLibrary, requireCharacterImageAccess, updateCharacterSetting } from '../characterLibrary'
import { fileOwnerKey } from '../fileStoreService'
import { ChatSharedBlockStore } from './chatDisplayBlocks'
import { assertLinkedFiles, normalizeLinkedFiles } from './chatLinkedFiles'
import { ChatRevisionConflict } from './chatProfileError'
import { checkedProfileFolder } from './chatProfileFolders'
import { ChatProfileStore, type ChatProfile, type ChatProfileInput } from './chatProfiles'
import { ChatProposalApplyError, ChatProposalStore } from './chatProposals'
import { ChatSkillStore } from './chatSkills'
import { ModelSlotStore } from './modelSlots'

/**
 * Saves the cards that create or change chat resources and library entries: the domain write, the optional profile link
 * and the card's saved mark commit together in one user.db write, so a failure leaves nothing half saved.
 */

const PERSISTENT_KINDS = ['display_block', 'skill', 'profile', 'profile_update', 'character_library', 'art_style'] as const
export type PersistentProposal = Extract<ChatProposal, { kind: typeof PERSISTENT_KINDS[number] }>
type ProposalOf<K extends PersistentProposal['kind']> = Extract<PersistentProposal, { kind: K }>
export type PersistentProposalResult = { proposal: ChatProposal; savedId: number; folderId?: number | null }
/** `published`: change events that must wait for the commit. */
type Applied = { savedId: number; folderId?: number | null; published?: () => void }

export function isPersistentProposal(proposal: ChatProposal | null): proposal is PersistentProposal {
  return proposal !== null && (PERSISTENT_KINDS as readonly string[]).includes(proposal.kind)
}

function openProposal(id: number): PersistentProposal {
  const proposal = ChatProposalStore.find(id)
  if (!isPersistentProposal(proposal)) throw new ChatProposalApplyError('제안을 찾을 수 없어.', 404)
  // A saved row always carries savedId (null when nothing was named) or, for profile updates, saved.
  if (proposal.dismissed || (proposal.kind === 'profile_update' ? proposal.saved : proposal.savedId !== undefined)) throw new ChatProposalApplyError('이미 적용하거나 넘긴 제안이야.', 409)
  return proposal
}

/** Deleting takes content.delete and saving content.edit in the libraries; chat resources are the administrator's. */
function requireApplyRight(requester: McpRequester, proposal: PersistentProposal) {
  if (proposal.kind !== 'character_library' && proposal.kind !== 'art_style') {
    if (!isConfirmedAdminRequester(requester)) throw new ChatProposalApplyError('관리자 권한이 필요해.', 403)
    return
  }
  const saving = proposal.action === 'save_setting' || proposal.action === 'save_style'
  const right = saving ? 'edit' : 'delete'
  if (!requesterHasRight(requester, right)) throw new ChatProposalApplyError(`Permission required: content.${right}`, 403)
  const canViewImages = requesterHasRight(requester, 'read')
  if (proposal.action === 'save_setting') requireCharacterImageAccess(proposal.input, canViewImages)
  if (proposal.action === 'save_style') requireArtStyleImageAccess(proposal.input, canViewImages)
}

function applyBlock(proposal: ProposalOf<'display_block'>, linkProfile: boolean): Applied {
  const created = ChatSharedBlockStore.create({ name: proposal.name, block: proposal.block })
  const profile = linkProfile && proposal.linkProfileId !== null ? ChatProfileStore.find(proposal.linkProfileId) : null
  // The editor forbids two linked blocks with one key, so a clash skips the link.
  if (profile && ![...ChatSharedBlockStore.byIds(profile.blockIds).values()].some((block) => block.key === created.block.key)) {
    ChatProfileStore.update(profile.id, { blockIds: [...profile.blockIds, created.id] }, getUserSettingsDb())
  }
  return { savedId: created.id }
}

function applySkill(proposal: ProposalOf<'skill'>, linkProfile: boolean): Applied {
  const { name, description, category, instructions } = proposal
  const sectionChanges = proposal.sectionChanges ?? []
  let skillId = proposal.skillId
  if (skillId === null) {
    skillId = ChatSkillStore.create({ name, description, category, instructions, sections: sectionChanges.flatMap((change) => change.action === 'add' ? [{ path: change.path, title: change.title, summary: change.summary, content: change.content }] : []) }).id
  } else {
    const current = ChatSkillStore.find(skillId)
    if (!current) throw new ChatProposalApplyError('스킬을 찾을 수 없어.', 404)
    const before = proposal.before
    // Cards from before categories have none to compare; each section change is checked against its own snapshot in update.
    if (before && (['name', 'description', 'category', 'instructions'] as const).some((key) => before[key] !== undefined && before[key] !== current[key])) throw new ChatRevisionConflict(current)
    ChatSkillStore.update(skillId, { name, description, category, instructions, ...(sectionChanges.length ? { sectionChanges } : {}) })
  }
  // A profile deleted since the proposal leaves the skill saved and unlinked.
  const profile = linkProfile && proposal.linkProfileId !== null ? ChatProfileStore.find(proposal.linkProfileId) : null
  if (profile && !profile.skillIds.includes(skillId)) ChatProfileStore.update(profile.id, { skillIds: [...profile.skillIds, skillId] }, getUserSettingsDb())
  return { savedId: skillId }
}

function applyProfile(requester: McpRequester, proposal: ProposalOf<'profile'>): Applied {
  const proposed = proposal.input as ChatProfileInput
  const input: ChatProfileInput = {
    ...proposed,
    engine: proposed.engine === 'codex' || proposed.engine === 'claude' ? proposed.engine : 'llm',
    mcpEnabled: proposed.mcpEnabled === true,
    isEnabled: proposed.isEnabled !== false,
  }
  // As the profile editor's save: without a model of its own the profile starts on the chat representative model.
  if (input.engine === 'llm' && !input.providerName && input.modelSlotId == null && ModelSlotStore.defaultTarget()) input.modelSlotId = ModelSlotStore.routeId('chat')
  assertLinkedFiles(fileOwnerKey(requester.accountId), normalizeLinkedFiles(input.linkedFiles))
  input.sortOrder = ChatProfileStore.nextSortOrder(checkedProfileFolder(input.folderId))
  const created = ChatProfileStore.create(input)
  const settingId = created.characterLink?.settingId
  return { savedId: created.id, ...(settingId === undefined ? {} : { published: () => characterChanged([], [settingId], [created.id]) }) }
}

/** A field as a review compares it: a link without its setting's live details, prompt sections without their row ids. */
function reviewedValue(key: string, value: unknown): string | undefined {
  if (key === 'characterLink' && value) {
    const link = value as NonNullable<ChatProfile['characterLink']>
    return JSON.stringify([link.settingId, link.synced, link.outfit ?? null])
  }
  if (key === 'promptSections' && Array.isArray(value)) return JSON.stringify(value.map(({ title, content, kind, enabled }) => [title, content, kind, enabled]))
  return JSON.stringify(value)
}

function applyProfileUpdate(requester: McpRequester, proposal: ProposalOf<'profile_update'>): Applied {
  const current = ChatProfileStore.find(proposal.profileId)
  if (!current) throw new ChatProposalApplyError('프로필을 찾을 수 없어.', 404)
  const stored = current as unknown as Record<string, unknown>
  if (Object.keys(proposal.before).some((key) => reviewedValue(key, proposal.before[key]) !== reviewedValue(key, stored[key]))) throw new ChatRevisionConflict({ id: current.id, revision: current.revision })
  const patch = proposal.patch as ChatProfileInput
  if (patch.linkedFiles !== undefined) assertLinkedFiles(fileOwnerKey(requester.accountId), normalizeLinkedFiles(patch.linkedFiles), current.linkedFiles)
  const updated = ChatProfileStore.update(current.id, patch, getUserSettingsDb()) as ChatProfile
  const settingIds = [current.characterLink?.settingId, updated.characterLink?.settingId].filter((id): id is number => id !== undefined)
  return { savedId: current.id, ...(patch.characterLink !== undefined && settingIds.length ? { published: () => characterChanged([], settingIds, [current.id]) } : {}) }
}

function applyCharacterLibrary(requester: McpRequester, proposal: ProposalOf<'character_library'>): Applied {
  let published: Applied['published']
  const deferNotify = (publish: () => void) => { published = publish }
  if (proposal.action === 'delete_folder') {
    deleteCharacterLibrary('folder', proposal.folderId, undefined, deferNotify)
    return { savedId: proposal.folderId, published }
  }
  if (proposal.action === 'delete_setting') {
    deleteCharacterLibrary('setting', proposal.settingId, proposal.revision, deferNotify)
    return { savedId: proposal.settingId, published }
  }
  const { settingId, input } = proposal
  const beforeFolder = settingId === null ? null : characterSettingRow(settingId).folder_id
  const setting = settingId === null
    ? createCharacterSetting({ ...input, folderId: input.folderId ?? null, name: input.name ?? proposal.settingName }, requesterHasRight(requester, 'read'))
    : updateCharacterSetting(settingId, { ...input, revision: proposal.revision ?? -1 })
  return { savedId: setting.id, folderId: setting.folderId, published: () => characterChanged([beforeFolder, setting.folderId], [setting.id]) }
}

/**
 * artStyles.ts copies image files asynchronously before its own write, and a user.db transaction cannot stay open across
 * that, so the mark follows the committed write directly instead of sharing its transaction. If the process stops between
 * the two, the open card cannot write twice: its revision or title is already taken (409).
 */
async function applyArtStyle(requester: McpRequester, proposal: ProposalOf<'art_style'>): Promise<Applied> {
  const actor = { owner: fileOwnerKey(requester.accountId), canViewImages: requesterHasRight(requester, 'read'), requester }
  if (proposal.action === 'delete_style') {
    await deleteArtStyle(proposal.styleId, proposal.revision, actor)
    return { savedId: proposal.styleId }
  }
  const style = proposal.styleId === null
    ? await createArtStyle({ ...proposal.input, title: proposal.input.title ?? proposal.title }, actor)
    : await patchArtStyle(proposal.styleId, { ...proposal.input, revision: proposal.revision ?? -1 }, actor)
  return { savedId: style.id }
}

/** Applies an open card as `requester`. `linkProfile` false saves a block or skill without the offered profile link. */
export async function applyPersistentProposal(requester: McpRequester, id: number, options: { linkProfile?: boolean } = {}): Promise<PersistentProposalResult> {
  const linkProfile = options.linkProfile !== false
  const mark = (proposal: PersistentProposal, savedId: number) => ChatProposalStore.markSaved(id, savedId, { notify: false }) ?? proposal
  const finish = ({ savedId, folderId, published }: Applied, proposal: ChatProposal): PersistentProposalResult => {
    published?.()
    ChatProposalStore.notifySaved(proposal)
    return { proposal, savedId, ...(folderId === undefined ? {} : { folderId }) }
  }

  const reviewed = openProposal(id)
  requireApplyRight(requester, reviewed)
  if (reviewed.kind === 'art_style') {
    const applied = await applyArtStyle(requester, reviewed)
    return finish(applied, mark(reviewed, applied.savedId))
  }

  const db = getUserSettingsDb()
  // Image groups are filed through this connection; ATTACH cannot run inside the transaction.
  attachMainImagesDatabase(db)
  const { applied, saved } = db.transaction(() => {
    const applied = reviewed.kind === 'display_block' ? applyBlock(reviewed, linkProfile)
      : reviewed.kind === 'skill' ? applySkill(reviewed, linkProfile)
        : reviewed.kind === 'profile' ? applyProfile(requester, reviewed)
          : reviewed.kind === 'profile_update' ? applyProfileUpdate(requester, reviewed)
            : applyCharacterLibrary(requester, reviewed)
    return { applied, saved: mark(reviewed, applied.savedId) }
  }).immediate()
  return finish(applied, saved)
}

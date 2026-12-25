import express, { type Request, type Response } from 'express'
import { asyncHandler } from '../middleware/asyncHandler'
import { requireAdmin, requireDelete, requireEdit } from '../middleware/authMiddleware'
import { requesterHasRight, requireRequesterRight } from '../middleware/featureAccess'
import { requireCharacterImageAccess } from '../services/characterLibrary'
import { requireArtStyleImageAccess } from '../services/artStyles'
import { ChatProposalStore } from '../services/codex-chat/chatProposals'
import { applyLoreProposal, undoLoreProposal, LoreProposalError } from '../services/codex-chat/chatLoreProposals'
import { LorebookError } from '../services/codex-chat/chatLorebookFiles'
import { FileStoreError } from '../services/fileStoreService'
import { CodexChatStore } from '../services/codex-chat/codexChatStore'
import { getRequester, getRequesterAccountId, getRequesterAccountType } from './requester-session-helpers'
import { ChatPageContextError, requireChatPageAccess, requireChatPageActionAccess, requireChatPageProposalBinding } from '../services/codex-chat/chatPageContext'
import { requireChatMcpAccountAccess } from '../services/codex-chat/codexChatAccess'
import { ChatProfileStore } from '../services/codex-chat/chatProfiles'
import type { ChatProposal } from '@conai/shared'
import { requireChatWorkflowModules } from '../services/codex-chat/chatWorkflowContext'
import { chatPageNativeActionRevision } from '../services/codex-chat/chatPageNativeActions'
import { applyProfileAssetsProposal } from '../services/codex-chat/chatAssetProposals'
import { ChatAssetError } from '../services/codex-chat/chatAssetAccess'
import { hasAdminAccess } from '../middleware/authMiddleware'
import { ChatTaskRunner, setTaskAutoApprove } from '../services/codex-chat/chatTasks'
import { isAutoApproveTab } from '../services/codex-chat/chatSendPreparation'
import { applyChatSettingsProposal, ChatSettingsError } from '../services/codex-chat/chatSettingsProposals'
import { applyProfileFolderProposal, ProfileFolderProposalError } from '../services/codex-chat/chatProfileFolderProposals'
import { ChatProfileError } from '../services/codex-chat/chatProfileError'
import { ChatProposalApplyError } from '../services/codex-chat/chatProposals'
import { applyPromptResourceProposal } from '../services/codex-chat/chatPromptResourceProposals'
import { applyAutomationProposal } from '../services/codex-chat/chatAutomationProposals'
import { applyPersistentProposal } from '../services/codex-chat/chatPersistentProposals'
import { sendChatError } from './codex-chat-route-helpers'

const router = express.Router()

/** This only authorizes an owned review card. The browser validates its live field state and applies locally. */
function pageProposal(req: Request, res: Response, receipt = false): Extract<ChatProposal, { kind: 'page_fields' | 'workflow_graph' | 'page_action' }> | null {
  const id = visibleProposalId(req, res)
  if (id === null) return null
  try {
    const proposal = ChatProposalStore.find(id)
    if (proposal?.kind !== 'page_fields' && proposal?.kind !== 'workflow_graph' && proposal?.kind !== 'page_action') throw new ChatPageContextError('페이지 편집 제안이 아니야.')
    // Legacy graph cards authorize their stored target, not an editor report that may no longer be in memory.
    const tool = proposal.kind === 'workflow_graph' ? 'get_current_page' : proposal.kind === 'page_action' ? 'propose_page_action' : 'page_fill'
    const thread = CodexChatStore.findThread(ChatProposalStore.threadIdOf(id)!, getRequesterAccountId(req))!
    const profile = thread.profile_id === null ? null : ChatProfileStore.find(thread.profile_id)
    // Page tools come with the person's connection, not the profile's tool list (isConnectedChatPageTool), so a card stays
    // appliable exactly as long as the profile keeps its page assistant. The account check below sees the card's page the same way.
    if (!profile?.isEnabled || !profile.pageAssist) throw new ChatPageContextError('프로필의 페이지 어시스턴트가 꺼졌어.', 403)
    const requester = { accountId: getRequesterAccountId(req), accountType: getRequesterAccountType(req) }
    const page = { ...proposal.page, fields: [] }
    requireChatMcpAccountAccess({ requester, scopes: ['read'], source: thread.engine === 'codex' ? 'codex-chat' : 'llm-chat', chatContext: { threadId: thread.id, profileId: profile.id, kind: 'direct', page } }, tool, page)
    if (proposal.kind === 'workflow_graph') requireRequesterRight(requester, 'read')
    requireChatPageAccess(requester, proposal.page)
    if (proposal.kind === 'page_action') requireChatPageActionAccess(requester, proposal.page, proposal.action.id, proposal.arguments)
    const undo = req.body?.undo === true
    if (proposal.dismissed || (!receipt && !undo && proposal.saved)) throw new ChatPageContextError('이미 적용하거나 무시한 제안이야.', 409)
    const started = receipt && (proposal.saved === true || ChatProposalStore.pageApplicationStarted(id))
    if (receipt && !started) throw new ChatPageContextError('적용 시작을 확인할 수 없어. 페이지를 다시 읽고 새 검토 카드를 제안해줘.', 409)
    requireChatPageProposalBinding(proposal, req.body, undo, started)
    if (!receipt && proposal.kind === 'page_action' && proposal.nativeRevision !== chatPageNativeActionRevision(proposal.page, proposal.action.id, proposal.arguments, proposal.before)) throw new ChatPageContextError('저장된 항목이 다른 작업에서 바뀌었어. 새로 읽고 다시 요청해줘.', 409)
    if (proposal.kind === 'workflow_graph') {
      try { requireChatWorkflowModules(proposal.modules) }
      catch (error) { throw new ChatPageContextError(error instanceof Error ? error.message : '모듈 정의를 확인하지 못했어.', 409) }
    }
    return proposal
  } catch (error) {
    res.status(error instanceof ChatPageContextError ? error.status : 403).json({ success: false, error: error instanceof Error ? error.message : '페이지 입력 권한을 확인하지 못했어.' })
    return null
  }
}

router.post('/:proposalId/page-check', (req: Request, res: Response) => {
  const proposal = pageProposal(req, res)
  if (!proposal) return
  if (req.body?.undo !== true && !ChatProposalStore.markPageStarted(proposal.id)) {
    res.status(409).json({ success: false, error: '검토 카드가 만료됐거나 사용할 수 없어. 페이지를 다시 읽고 새로 제안해줘.' })
    return
  }
  res.json({ success: true, data: proposal })
})

/** A receipt after the browser applied the registered form setters; never changes application data. */
router.post('/:proposalId/page-applied', (req: Request, res: Response) => {
  const proposal = pageProposal(req, res, true)
  if (proposal) res.json({ success: true, data: ChatProposalStore.markSaved(proposal.id, null) })
})

function parseId(value: unknown) {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/** The proposal id when it belongs to a chat the requester can see, or null. */
function ownProposalId(req: Request) {
  const proposalId = parseId(req.params.proposalId)
  const threadId = proposalId === null ? null : ChatProposalStore.threadIdOf(proposalId)
  return threadId !== null && CodexChatStore.findThread(threadId, getRequesterAccountId(req)) ? proposalId : null
}

/** ownProposalId, answering 404 without one (someone else's looks missing). */
function visibleProposalId(req: Request, res: Response) {
  const proposalId = ownProposalId(req)
  if (proposalId === null) {
    res.status(404).json({ success: false, error: '제안을 찾을 수 없어.' })
    return null
  }
  return proposalId
}

/**
 * Recording a save takes the same right as the change itself: library deletions content.delete, library saves content.edit,
 * the rest admin. Someone else's proposal is guarded like a missing one, so the answer never tells its kind.
 */
function savedGuard(req: Request) {
  const proposalId = ownProposalId(req)
  const proposal = proposalId === null ? null : ChatProposalStore.find(proposalId)
  if (proposal?.kind === 'character_library') return proposal.action === 'save_setting' ? requireEdit : requireDelete
  if (proposal?.kind === 'art_style') return proposal.action === 'save_style' ? requireEdit : requireDelete
  return requireAdmin
}

/**
 * POST /:proposalId/saved — a person saved a proposal in its editor (through the admin REST with their own session);
 * this records it so the card shows as saved after a reload. The card's own save button uses /apply. Display block and
 * profile proposals carry the id of what was created; profile updates need none.
 */
router.post('/:proposalId/saved', (req, res, next) => savedGuard(req)(req, res, next), asyncHandler(async (req: Request, res: Response) => {
  const proposalId = visibleProposalId(req, res)
  if (proposalId === null) return
  const proposal = ChatProposalStore.find(proposalId)
  const rawSavedId = (req.body as { savedId?: unknown } | undefined)?.savedId
  if (proposal?.kind === 'character_library' && proposal.action === 'save_setting') {
    try { requireCharacterImageAccess(proposal.input, requesterHasRight(getRequester(req), 'read')) }
    catch (error) { res.status(403).json({ success: false, error: error instanceof Error ? error.message : 'Permission required: content.read' }); return }
  }
  if (proposal?.kind === 'art_style' && proposal.action === 'save_style') {
    try { requireArtStyleImageAccess(proposal.input, requesterHasRight(getRequester(req), 'read')) }
    catch (error) { res.status(403).json({ success: false, error: error instanceof Error ? error.message : 'Permission required: content.read' }); return }
  }
  if (proposal?.kind === 'profile_folder' || proposal?.kind === 'prompt_resource' || proposal?.kind === 'automation') {
    res.status(400).json({ success: false, error: proposal.kind === 'profile_folder' ? '폴더 제안은 승인 경로에서 적용해줘.' : '이 제안은 승인 경로에서 적용해줘.' })
    return
  }
  if (proposal?.kind === 'profile_assets' || proposal?.kind === 'character_assets') {
    res.status(400).json({ success: false, error: '자산 제안은 승인 경로에서 적용해줘.' })
    return
  }
  const savedId = rawSavedId === undefined || rawSavedId === null ? null : parseId(rawSavedId)
  if (rawSavedId !== undefined && rawSavedId !== null && savedId === null) {
    res.status(400).json({ success: false, error: '저장한 항목의 id가 올바르지 않아.' })
    return
  }
  if (proposal?.kind !== 'profile_update' && proposal?.kind !== 'character_library' && proposal?.kind !== 'art_style' && savedId === null) {
    res.status(400).json({ success: false, error: '저장한 항목의 id가 필요해.' })
    return
  }
  ChatProposalStore.markSaved(proposalId, savedId)
  res.json({ success: true, data: { id: proposalId, savedId, saved: true } })
}))

/**
 * POST /:proposalId/apply — save the card on the server and mark it saved. Block, skill, profile and library cards take
 * the same right as /saved and an optional `{ linkProfile }` (false: without the offered profile link).
 */
router.post('/:proposalId/apply', asyncHandler(async (req: Request, res: Response) => {
  const proposalId = visibleProposalId(req, res)
  if (proposalId === null) return
  const proposal = ChatProposalStore.find(proposalId)
  switch (proposal?.kind) {
    // Saved prompts and automation: the screen's own services, under the live permission of the action the card stands for.
    case 'prompt_resource':
    case 'automation':
      try { res.json({ success: true, data: (proposal.kind === 'prompt_resource' ? applyPromptResourceProposal : applyAutomationProposal)(getRequester(req), proposalId) }) }
      catch (error) {
        if (error instanceof ChatProposalApplyError) { res.status(error.status).json({ success: false, error: error.message }); return }
        throw error
      }
      return
    case 'profile_folder':
      try { res.json({ success: true, data: applyProfileFolderProposal(getRequester(req), proposalId) }) }
      catch (error) {
        if (error instanceof ChatProfileError) { res.status(error instanceof ProfileFolderProposalError ? error.status : 400).json({ success: false, error: error.message }); return }
        throw error
      }
      return
    // The chat's own settings: saved by its owner (the visibility check above) with the context tab's rules.
    case 'chat_settings':
      try { res.json({ success: true, data: applyChatSettingsProposal(getRequester(req), proposalId) }) }
      catch (error) {
        if (error instanceof ChatSettingsError || error instanceof FileStoreError) { res.status(error.status).json({ success: false, error: error.message }); return }
        throw error
      }
      return
    case 'profile_assets':
    case 'character_assets':
      if (!hasAdminAccess(req)) { res.status(403).json({ success: false, error: '자산을 승인할 관리자 권한이 없어.' }); return }
      try { res.json({ success: true, data: await applyProfileAssetsProposal({ accountId: getRequesterAccountId(req), accountType: getRequesterAccountType(req) }, proposalId) }) }
      catch (error) {
        if (error instanceof ChatAssetError) { res.status(error.status).json({ success: false, error: error.message, ...error.details }); return }
        throw error
      }
      return
    case 'display_block':
    case 'skill':
    case 'profile':
    case 'profile_update':
    case 'character_library':
    case 'art_style': {
      let allowed = false
      savedGuard(req)(req, res, () => { allowed = true })
      if (!allowed) return
      const linkProfile = (req.body as { linkProfile?: unknown } | undefined)?.linkProfile
      if (linkProfile !== undefined && typeof linkProfile !== 'boolean') { res.status(400).json({ success: false, error: 'linkProfile must be a boolean' }); return }
      try { res.json({ success: true, data: await applyPersistentProposal(getRequester(req), proposalId, { linkProfile }) }) }
      catch (error) {
        if (error instanceof ChatProposalApplyError) { res.status(error.status).json({ success: false, error: error.message }); return }
        sendChatError(res, error)
      }
      return
    }
    case 'lore':
      try {
        const applied = applyLoreProposal(proposalId)
        res.json({ success: true, data: { proposal: applied.proposal, book: applied.book } })
      } catch (error) {
        if (error instanceof LoreProposalError || error instanceof LorebookError || error instanceof FileStoreError) { res.status(error.status).json({ success: false, error: error.message }); return }
        throw error
      }
      return
    default:
      res.status(400).json({ success: false, error: '이 제안은 카드에서 저장해줘.' })
  }
}))

router.post('/:proposalId/undo', asyncHandler(async (req: Request, res: Response) => {
  const proposalId = visibleProposalId(req, res)
  if (proposalId === null) return
  try {
    res.json({ success: true, data: undoLoreProposal(proposalId, req.body?.force === true, typeof req.body?.expectedHash === 'string' ? req.body.expectedHash : undefined) })
  } catch (error) {
    if (error instanceof LoreProposalError || error instanceof LorebookError || error instanceof FileStoreError) {
      res.status(error.status).json({ success: false, error: error.message })
      return
    }
    throw error
  }
}))

/** POST /:proposalId/dismiss — a person set the proposal aside (무시); a dismissed lore title is not proposed again. */
/** POST /:proposalId/task-approve — the person approved a task plan card; the task starts. */
router.post('/:proposalId/task-approve', (req: Request, res: Response) => {
  const proposalId = visibleProposalId(req, res)
  if (proposalId === null) return
  const proposal = ChatProposalStore.find(proposalId)
  if (proposal?.kind !== 'task_plan' || proposal.dismissed || proposal.savedId !== undefined) {
    res.status(409).json({ success: false, error: '승인할 수 있는 플랜이 아니야.' })
    return
  }
  try {
    // Approved with auto-approve on: the task's steps run their saves and save their cards like the person's own sends.
    setTaskAutoApprove(proposal.taskId, isAutoApproveTab(req.body?.autoApprove) ? req.body.autoApprove : undefined)
    ChatTaskRunner.approve(proposal.taskId)
    res.json({ success: true, data: ChatProposalStore.markSaved(proposalId, proposal.taskId) })
  } catch (error) {
    res.status(409).json({ success: false, error: error instanceof Error ? error.message : '플랜을 승인하지 못했어.' })
  }
})

router.post('/:proposalId/dismiss', asyncHandler(async (req: Request, res: Response) => {
  const proposalId = visibleProposalId(req, res)
  if (proposalId === null) return
  const proposal = ChatProposalStore.markDismissed(proposalId)
  if (!proposal) {
    res.status(409).json({ success: false, error: '이미 저장한 제안이야.' })
    return
  }
  res.json({ success: true, data: proposal })
}))

export default router

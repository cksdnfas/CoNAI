import type { ChatPageProposal, ChatPageSnapshot } from './chatPage'
import type { ChatWorkflowProposal } from './chatWorkflow'
import type { ChatPageActionProposal } from './chatPageAction'
import type { ChatCharacterAssetsProposal, ChatProfileAssetsProposal } from './chatAssets'
import type { ChatCharacterLibraryProposal } from './characterLibrary'
import type { ChatArtStyleProposal } from './artStyle'
import type { ChatTaskPlanProposal, ChatTaskRouting } from './chatTask'
import type { ChatRoutineRouting } from './chatRoutine'
import type { ChatAgentResultRouting } from './chatAgent'
import type { ChatChoiceProposal } from './chatChoice'
import type { ChatFormProposal } from './chatForm'
import type { PostKnowledgeTaskPurpose } from './postKnowledgeRuntime'

/** Native chat title storage limit; also used by plugin room title validation/composition. */
export const CHAT_THREAD_TITLE_MAX_LENGTH = 60

export type ChatToolDirective = { presetId: number } | { tool: string }
export type ChatToolDirectiveSnapshot = { presetId: number; name: string } | { tool: string }

/** A recipient is a member profile, the human, or a room announcement (no automatic reply). */
export type ChatRecipient = number | 'user' | 'room'

/** One section of a shared skill: `path` is how use_skill and the table of contents name it ('name' or 'group/name'). */
export type ChatSkillSectionFields = { path: string; title: string; summary: string; content: string }

/**
 * One edit to a skill's sections. `update` and `remove` carry the section as it was when the edit was made; the
 * server refuses them once that section has changed since, so a stale proposal never overwrites newer text.
 */
export type ChatSkillSectionChange =
  | ({ action: 'add' } & ChatSkillSectionFields)
  | { action: 'update'; path: string; newPath?: string; title?: string; summary?: string; content?: string; before: Omit<ChatSkillSectionFields, 'path'> }
  | { action: 'remove'; path: string; before: Omit<ChatSkillSectionFields, 'path'> }

export type ChatReplyQuote = {
  messageId: number
  role: 'user' | 'assistant'
  speakerProfileId: number | null
  speakerName: string
  excerpt: string
  alternative: number
  media?: { compositeHash: string; name: string; mimeType: string | null }
  unavailable?: boolean
}

export type ChatMessageRouting = {
  /** Stable for this particular generation, including before its message is stored. */
  replyId?: string
  replyTo: ChatReplyQuote | null
  recipients: ChatRecipient[]
  /** A request the server sent to move a task on (see ChatTask), not something the person typed. */
  task?: ChatTaskRouting
  /** A request an automation (routine or workflow) sent, not something the person typed. */
  routine?: ChatRoutineRouting
  /** A delegated profile's result, not the speaking room profile's own reply. */
  agent?: ChatAgentResultRouting
}

/** Server-issued MCP binding. Models cannot choose their sender, room, or active reply. */
export type ChatExecutionContext = {
  threadId: number
  profileId: number
  kind: 'direct' | 'group'
  replyId?: string
  /** Server root shared by retries, regenerated replies and members answering the same request. */
  rootExecutionId?: string
  /** Internal runtime facts; never populated from model arguments or browser input. */
  knowledgeExecutionId?: string
  knowledgeProvider?: string
  knowledgeModel?: string
  knowledgeOutputLimit?: number
  /** Captured only from an authorized server-side human order. Never a model/browser-supplied execution field. */
  knowledgeTaskPurpose?: PostKnowledgeTaskPurpose
  /** Server-validated turn selection. Changes exposure only, never tool authorization. */
  directTool?: string
  /** Validated, opted-in browser state for this reply only; never grants server-side authority. */
  page?: ChatPageSnapshot
  /**
   * The sending tab's id when the person sent this message with auto-approve on (a direct chat only). Registered saves on
   * the connected page then run in the turn, and review cards it creates carry the id so that tab saves them. Deletions
   * and plugin code installs stay review cards (chatAutoApprovable). Never populated from model arguments.
   */
  autoApprove?: string
}

/**
 * A text file one reply's tool wrote (a linked file, a lore file, a file store document). The chip under the reply
 * names it and offers undo: back to the text it had before that reply, or, for a file the reply made, removing it.
 */
export type ChatFileChange = {
  fileId: string
  name: string
  /** The folder it is in, from the store root (`/` at the top); null when the file is gone. */
  folder: string | null
  created: boolean
  undone: boolean
}

/** Wire contracts shared by the chat server and client. */
export type ChatPageOperation = { commandId: string; tier: 'view' | 'draft' | 'direct' | 'commit'; label: string }

export type ChatToolCall = {
  id: string
  tool: string
  status: 'running' | 'completed' | 'failed'
  arguments: unknown
  summary: string | null
  historyIds: number[]
  compositeHashes: string[]
  /**
   * Audio workspace candidates this call references or made (audio orders attach them as their jobs finish). The
   * client plays them through `/api/audio/candidates/:id/file`; absent when the call has none.
   */
  audioCandidateIds?: string[]
  /** Audio files of the shared file store this call listed or found; the client plays them through `/api/files/:id/view`. */
  audioFileIds?: string[]
  /** Truncated tool output retained for later model requests. */
  output?: string
  /** A view/draft operation the chat ran on the connected page; the reader's tab keeps the undo for drafts under this id. */
  pageOperation?: ChatPageOperation
  jobIds?: number[]
  pendingJobIds?: number[]
  /** Module-graph runs this call queued (a module-graph generation preset); their final results attach when read. */
  graphExecutionIds?: number[]
  /**
   * Those runs that have no attached media yet, derived when reading the reply: still going, or how they ended
   * (`message`: fixed wording, or the start of a finished run's text result).
   */
  graphRuns?: Array<{ executionId: number; status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; message: string | null }>
  /** Terminal linked jobs without a completed image, derived when reading the reply. */
  failedJobs?: Array<{ jobId: number; status: 'failed' | 'cancelled' | 'completed'; failureCode: string | null; failureMessage: string }>
  /** Results this call created; lookups retain references without claiming authorship. */
  generated?: boolean
  /**
   * A picture asked for under an `after` generation preset whose job is not queued yet: its prompt is being written
   * from the finished reply, or writing it failed (`error` says why). Derived when reading the reply.
   */
  deferred?: { state: 'writing' | 'failed'; error: string | null }
  /** A setting the model proposed with this call (propose_* tools); the card under the reply lets a person save it. */
  proposal?: ChatProposal
}

/** One changed value as a review card shows it (names, not ids). */
export type ChatProposalDisplayRow = { label: string; before: string; after: string }

/**
 * propose_prompt_resource: a saved prompt, prompt preset or wildcard to create, change or delete. Applied by the chat's
 * owner (POST /api/chat-proposals/:id/apply) through the same service and checks as the screen's own save, after the
 * live permission of the matching page action (prompt.create, preset.delete, …) and a revision check.
 */
export type ChatPromptResourceProposal = {
  kind: 'prompt_resource'
  target: 'prompt' | 'preset' | 'wildcard'
  operation: 'create' | 'update' | 'delete'
  /** The record changed or deleted; null for create. */
  targetId: number | null
  /** Prompt text, preset or wildcard name. */
  name: string
  /** The body the screen's save sends (validated when proposed); null for delete. Prompt bodies carry their type. */
  input: Record<string, unknown> | null
  display: ChatProposalDisplayRow[]
  /** nativeEditRevision of the record when proposed (update/delete); applying refuses a record changed since. */
  revision: string | null
  saved?: boolean
}

/**
 * propose_automation: a workflow autorun (예약) or chat routine change, applied by the chat's owner
 * (POST /api/chat-proposals/:id/apply) through the reservations tab's and routine editor's own services, after the live
 * permission of the matching action (workflow.schedule_save/pause/resume/delete, settings.routine) and a revision check.
 */
export type ChatAutomationProposal = {
  kind: 'automation'
  target: 'workflow_schedule' | 'chat_routine'
  operation: 'create' | 'update' | 'pause' | 'resume' | 'delete' | 'toggle' | 'run_now'
  targetId: number | null
  name: string
  /** The body the screen's save sends (create/update), `{ active }` for toggle; null otherwise. */
  input: Record<string, unknown> | null
  display: ChatProposalDisplayRow[]
  /** Schedule: its revision; routine: a hash of its settings and status. Null for create. */
  revision: number | string | null
  /** Schedule: the workflow version reviewed (expected_graph_version). */
  graphVersion: number | null
  saved?: boolean
}

/**
 * A setting proposed from a chat. The server validates the payload with the same normalizers as the admin routes before
 * it is attached, so the client can render it as is; saving goes through the admin REST with the viewer's own session.
 * `savedId` / `saved` are written back once a person saves the proposal from the card; `dismissed` once they set it
 * aside (무시).
 */
/** `autoApprove`: the tab id of an auto-approve send that created it (ChatExecutionContext.autoApprove); that tab saves it unasked. */
export type ChatProposal = { id: number; dismissed?: boolean; autoApprove?: string } & (
  | ChatPageProposal
  | ChatWorkflowProposal
  | ChatPageActionProposal
  | ChatProfileAssetsProposal
  | ChatCharacterAssetsProposal
  | ChatCharacterLibraryProposal
  | ChatArtStyleProposal
  | ChatTaskPlanProposal
  | ChatChoiceProposal
  | ChatFormProposal
  | ChatPromptResourceProposal
  | ChatAutomationProposal
  | {
      kind: 'profile_folder'
      action: 'create' | 'rename' | 'move' | 'delete'
      folderId: number | null
      name: string
      parentId: number | null
      beforePath: string[]
      afterPath: string[]
      /** Opaque snapshot of the reviewed target, destination and deletion members. */
      revision: string
      saved?: boolean
    }
  | {
      kind: 'display_block'
      /** Shared block name (defaults to the block key). */
      name: string
      /** Normalized ChatDisplayBlock: key, instruction, example, template, css, rules, summary, fields, enabled. */
      block: Record<string, unknown>
      /** Profile the card offers to link the block to (the speaking profile), or null. */
      linkProfileId: number | null
      savedId?: number | null
    }
  | {
      /** propose_skill: a new shared skill (`skillId` null) or changes to one. Saving goes through the admin REST. */
      kind: 'skill'
      skillId: number | null
      name: string
      description: string
      /** Absent on cards proposed before categories existed: treat as ''. */
      category?: string
      /** The overview: what use_skill returns first, above the table of sections. */
      instructions: string
      /**
       * Section edits: every section of a new skill as `add`; for a change, only the sections it adds, changes or
       * removes. Saving sends them as `sectionChanges`, so sections edited since stay unless the card changes them.
       * Absent on cards proposed before sections existed: treat as [].
       */
      sectionChanges?: ChatSkillSectionChange[]
      /** The skill as it was when proposed (changes only), for the before/after view. */
      before?: { name: string; description: string; category?: string; instructions: string }
      /** Profile the card offers to link the skill to (the speaking profile, when it does not link it yet), or null. */
      linkProfileId: number | null
      savedId?: number | null
    }
  | {
      kind: 'profile'
      /** Normalized ChatProfileInput subset: name, tagline, systemPrompt, promptSections, greeting, alternateGreetings, openingHistory, greetingPosition, modelSlotId, lorebookIds, blockIds, style, authorNote. */
      input: Record<string, unknown>
      savedId?: number | null
    }
  | {
      kind: 'profile_update'
      profileId: number
      profileName: string
      /** Only the fields that change, normalized. */
      patch: Record<string, unknown>
      /** The current values of those same fields, for the before/after view. */
      before: Record<string, unknown>
      /** How ids in a row read (a rating tier, judge preset, profile or linked files by name), when the raw value would not. */
      display?: Record<string, { before: string; after: string }>
      saved?: boolean
    }
  | {
      /**
       * propose_chat_settings: this chat's own settings (linked account lorebooks, record book, linked files, minutes
       * folder, direct/member chat models). The chat's owner saves it (POST /api/chat-proposals/:id/apply) with the context tab's rules.
       */
      kind: 'chat_settings'
      /** Only the keys that change. */
      patch: { lorebookIds?: number[]; loreRecordBookId?: number | null; linkedFiles?: Array<{ id: string; write: boolean }>; minutesFolderId?: string | null; chatModelSlotId?: number | null; chatModel?: string | null; memberChatModels?: Record<string, { chatModelSlotId?: number | null; chatModel?: string | null }> }
      before: { lorebookIds?: number[]; loreRecordBookId?: number | null; linkedFiles?: Array<{ id: string; write: boolean }>; minutesFolderId?: string | null; chatModelSlotId?: number | null; chatModel?: string | null; memberChatModels?: Record<string, { chatModelSlotId?: number | null; chatModel?: string | null }> }
      /** Each changed key as it reads on the card (names, not ids). */
      display: Record<string, { before: string; after: string }>
      saved?: boolean
    }
  | {
      /** save_lore: an entry for the chat's own lorebook. Saving it is done by the server (POST /api/chat-proposals/:id/apply). */
      kind: 'lore'
      language?: import('./loreTranslation').BilingualLore['language']
      translation?: import('./loreTranslation').LoreTranslation | null
      /** The account book the chat recorded into when proposed (its record book); absent: the chat's own book. */
      bookId?: number
      bookName?: string
      title: string
      keys: string[]
      content: string
      constant: boolean
      /** A text file to put in the book's 자료/ and link to the entry. */
      file?: { name: string; text: string }
      /** The book's entry with the same title: saving replaces it in place. */
      replaces?: string
      /** That entry as it was when proposed, for the before/after view. */
      before?: { title: string; keys: string[]; content: string; constant: boolean; file: string | null; translation?: import('./loreTranslation').LoreTranslation | null }
      /** The book the entry went into. */
      savedId?: number | null
      /** Snapshots for undoing the saved entry: the replaced entry (replacements only) and the entry as saved. */
      undoBefore?: Record<string, unknown>
      undoAfter?: Record<string, unknown>
      /** The 자료/ file the save made (removed again on undo while the entry still links it). */
      createdFileId?: string
      undone?: boolean
    }
)

/** Message storage and client presentation can differ; the event envelope must stay identical. */
export type ChatStreamEvent<Message> =
  | { type: 'user'; message: Message }
  | { type: 'rewind'; mode: 'regenerate' | 'edit'; message: Message }
  | { type: 'delta'; text: string; profileId?: number }
  | { type: 'reasoning'; text: string; profileId?: number }
  | { type: 'tool'; call: ChatToolCall; profileId?: number }
  /** A card the reply just stored (ChatProposalStore.add), as the thread read attaches it to its call. */
  | { type: 'card'; proposal: ChatProposal; profileId?: number }
  | { type: 'done'; message: Message }
  | { type: 'error'; message: string }
  | { type: 'speaker'; profileId: number; speakers: number[]; queue: number[] }
  | { type: 'queue'; speakers: number[]; queue: number[] }
  | { type: 'notice'; message: string }
  | { type: 'routing'; routing: ChatMessageRouting; profileId?: number }
  /** The reply is written; its translation for display is being made before it is stored. */
  | { type: 'translating'; profileId?: number }
  /** The reply waits for something before it starts (a running summary); repeated while it waits, keeping the stream alive. */
  | { type: 'waiting'; reason: 'summary' }
  /** The live reply's whole text so far, in place of what the deltas built (a paragraph the model repeated was dropped). */
  | { type: 'text'; text: string; profileId?: number }

/**
 * A goal the chat works through over several turns: a plan the person approves once, then steps the server keeps
 * moving (approvals, finished jobs and finished replies each start the next turn) until done, paused or out of budget.
 */
export type ChatTaskStepStatus = 'todo' | 'doing' | 'done' | 'skipped'
/** Who does a step in a group room: one member (profile id) or every member in room order (`all`). */
export type ChatTaskAssignee = number | 'all'
export type ChatTaskStep = {
  title: string
  status: ChatTaskStepStatus
  /** The step ends in a card the person saves. */
  approval?: boolean
  note?: string
  /** Group rooms: the member the runner wakes for this step (see ChatTaskAssignee). */
  assignee?: ChatTaskAssignee
  /** Group rooms, an `all` step: the members already woken for it. */
  heard?: number[]
}
export type ChatTaskStatus = 'awaiting_plan' | 'running' | 'waiting' | 'paused' | 'done' | 'failed' | 'cancelled'
/** What a waiting task waits for. */
export type ChatTaskWait = 'approval' | 'job' | 'page' | 'user'
/** tokens is optional; checked between automatic turns, using reported usage (estimates when unavailable). */
export type ChatTaskBudget = { continuations: number; images: number; tokens?: number }

export type ChatTask = {
  id: number
  threadId: number
  goal: string
  steps: ChatTaskStep[]
  status: ChatTaskStatus
  wait: ChatTaskWait | null
  /** Exact ids for the current wait: review cards, or generation-queue jobs (numbers) and runtime jobs such as plugin tasks and media edits (UUID strings); absent on older records. */
  waitIds?: Array<number | string>
  /** Why it waits, paused or ended, in the person's words. */
  reason: string | null
  budget: ChatTaskBudget
  used: ChatTaskBudget
  createdAt: string
  updatedAt: string
}

export const CHAT_TASK_DEFAULT_BUDGET: ChatTaskBudget = { continuations: 30, images: 16 }
export const CHAT_TASK_LIMITS = { steps: 12, stepTitle: 120, goal: 300, note: 300, continuations: 100, images: 64, tokens: 1_000_000_000 } as const

/** The plan card: approving it starts the task. */
export type ChatTaskPlanProposal = {
  kind: 'task_plan'
  taskId: number
  goal: string
  steps: Array<{ title: string; approval?: boolean; assignee?: ChatTaskAssignee }>
  budget: ChatTaskBudget
  savedId?: number | null
}

/** What a chat list row shows of the chat's unfinished task. */
export type ChatTaskSummary = { status: ChatTaskStatus; wait: ChatTaskWait | null; done: number; total: number; step: string | null }

/** A queue shortcut. Administrators can inspect a failed routine without access to its owner's room. */
export type ChatAttentionItem = { id: number; title: string; detail: string | null } & (
  | { kind: 'approval' | 'task_failure'; threadId: number }
  | { kind: 'routine_failure' }
)

/** Marks a request the server sent to move a task on; shown as one thin line instead of a user message. */
export type ChatTaskRouting = { id: number; step: number | null; total: number; title: string | null; event: string; /** Group rooms: the member this turn woke. */ assignee?: number }

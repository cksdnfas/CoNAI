import type { ChatAutomationProposal, ChatExecutionContext, ChatProposal, ChatProposalDisplayRow, ChatRoutine } from '@conai/shared'
import { z } from 'zod'
import type { McpRequester } from '../../mcp/context'
import { isRequesterAdmin, requesterHasRight, requesterPermissionKeys, RUN_ACCESS_PERMISSIONS } from '../../middleware/featureAccess'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphWorkflowScheduleModel } from '../../models/GraphWorkflowSchedule'
import type { GraphWorkflowScheduleRecord } from '../../types/moduleGraph'
import { GraphRunInputError } from '../graph-workflow-executor/graphRunRules'
import { createGraphWorkflowSchedule, resumeGraphWorkflowSchedule, updateGraphWorkflowSchedule, type ScheduleMutationResult } from '../graphWorkflowScheduleMutations'
import { GraphWorkflowScheduleService } from '../graphWorkflowScheduleService'
import { nativeEditRevision } from '../nativeEditRevision'
import { ComfyInputValidationError } from '../prepareComfyPromptData'
import { ChatProfileStore } from './chatProfiles'
import { ChatProposalApplyError, ChatProposalStore, openProposalOfKind, requireProposalActionRight } from './chatProposals'
import { requireActiveChatReply } from './chatReplyRegistry'
import { ChatRoutineRunner, ChatRoutineStore, deleteChatRoutine, normalizeChatRoutineInput, saveChatRoutine, setChatRoutineActive } from './chatRoutines'
import { CodexChatError } from './codexChatService'
import { CodexChatStore } from './codexChatStore'

/**
 * Workflow autoruns (예약) and chat routines without a screen: reads for the model, and changes as review cards the chat's
 * owner applies through the reservations tab's and routine editor's own services, under the live permission of the
 * matching screen action and the reviewed revision.
 */

type Target = ChatAutomationProposal['target']
type Operation = ChatAutomationProposal['operation']

const OPERATIONS: Record<Target, Operation[]> = {
  workflow_schedule: ['create', 'update', 'pause', 'resume', 'delete'],
  chat_routine: ['create', 'update', 'toggle', 'delete', 'run_now'],
}

/** The screen action each change stands for: its live permission is what applying needs. */
function actionOf(target: Target, operation: Operation) {
  if (target === 'chat_routine') return 'settings.routine'
  return operation === 'create' || operation === 'update' ? 'workflow.schedule_save' : `workflow.schedule_${operation}`
}

export const automationProposalSchema = z.object({
  target: z.enum(['workflow_schedule', 'chat_routine']),
  operation: z.enum(['create', 'update', 'pause', 'resume', 'delete', 'toggle', 'run_now']),
  id: z.number().int().positive().optional().describe('The schedule or routine to change (from list_workflow_schedules / list_chat_routines)'),
  fields: z.record(z.string(), z.unknown()).optional().describe('create/update. workflow_schedule (as the reservations tab saves): graph_workflow_id (create), name, schedule_type once|interval|daily, status active|paused, run_at ISO, interval_minutes, daily_time HH:mm, timezone, max_run_count (-1 = unlimited), run_enqueue_count, failure_policy stop|continue, input_values {input id: value}. chat_routine (as the routine editor saves): name, message, target dedicated|room, profileId (dedicated), threadId (room, your own chat), scheduleType once|interval|daily, runAt, intervalMinutes, dailyTime, timezone, chainLimit, maxRunCount, active. Update sends only what changes.'),
  active: z.boolean().optional().describe('chat_routine toggle: on (true) or off (false)'),
  expected_revision: z.union([z.number().int().positive(), z.string()]).optional().describe('The revision you listed; refused when it changed since'),
}).strict()
export type AutomationProposalInput = z.infer<typeof automationProposalSchema>

const fail = (message: string, status = 400) => new ChatProposalApplyError(message, status)

function shown(value: unknown) {
  if (value === undefined || value === null || value === '') return '—'
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
  return text.length > 600 ? `${text.slice(0, 599)}…` : text
}

function displayRows(fields: Record<string, unknown>, before: Record<string, unknown> | null): ChatProposalDisplayRow[] {
  return Object.entries(fields).map(([label, value]) => ({ label, before: before ? shown(before[label]) : '—', after: shown(value) }))
    .filter((row) => row.before !== row.after)
}

function scheduleView(schedule: GraphWorkflowScheduleRecord): Record<string, unknown> {
  let inputValues: unknown = null
  try { inputValues = schedule.input_values ? JSON.parse(schedule.input_values) : null } catch { inputValues = null }
  return { ...schedule, input_values: inputValues, max_run_count: schedule.max_run_count ?? -1 }
}

/** The routine settings a reviewed change is bound to (not its run bookkeeping, which moves on every run). */
function routineRevision(routine: ChatRoutine) {
  const { name, accountId, target, profileId, threadId, message, scheduleType, runAt, intervalMinutes, dailyTime, timezone, chainLimit, maxRunCount, status } = routine
  return nativeEditRevision({ name, accountId, target, profileId, threadId: target === 'room' ? threadId : null, message, scheduleType, runAt, intervalMinutes, dailyTime, timezone, chainLimit, maxRunCount, status })
}

/** The editor's whole body for a routine, which saves complete routines. */
function routineBody(routine: ChatRoutine) {
  const { name, message, target, profileId, threadId, scheduleType, runAt, intervalMinutes, dailyTime, timezone, chainLimit, maxRunCount } = routine
  return { name, message, target, profileId, threadId: target === 'room' ? threadId : null, scheduleType, runAt, intervalMinutes, dailyTime, timezone, chainLimit, maxRunCount }
}

const clip = (text: string | null, max: number) => text && text.length > max ? `${text.slice(0, max - 1)}…` : text

/** list_workflow_schedules: what the reservations tab shows, with what a change needs (revision, workflow_version). */
export function workflowScheduleSummaries(workflowId?: number) {
  const schedules = workflowId === undefined ? GraphWorkflowScheduleModel.findAll() : GraphWorkflowScheduleModel.findByWorkflowId(workflowId)
  const workflows = new Map(GraphWorkflowModel.findAllSummaries().map((workflow) => [workflow.id, workflow]))
  return schedules.slice(0, 200).map((schedule) => {
    const workflow = workflows.get(schedule.graph_workflow_id)
    const view = scheduleView(schedule)
    return {
      id: schedule.id, name: schedule.name, status: schedule.status, graph_workflow_id: schedule.graph_workflow_id,
      workflow_name: workflow?.name ?? null, workflow_version: workflow?.version ?? null, confirmed_graph_version: schedule.confirmed_graph_version ?? null,
      schedule_type: schedule.schedule_type, run_at: schedule.run_at ?? null, interval_minutes: schedule.interval_minutes ?? null, daily_time: schedule.daily_time ?? null,
      timezone: schedule.timezone, next_run_at: schedule.next_run_at ?? null, max_run_count: view.max_run_count, run_enqueue_count: schedule.run_enqueue_count,
      failure_policy: schedule.failure_policy, input_values: view.input_values, stop_reason: schedule.stop_reason_message ?? null,
      run_as_account_id: schedule.run_as_account_id ?? null, revision: schedule.revision,
    }
  })
}

/** list_chat_routines: the routine list (administrators), with the revision a change is bound to. */
export function chatRoutineSummaries() {
  return ChatRoutineStore.list('all').map((routine) => ({
    ...routineBody(routine), id: routine.id, message: clip(routine.message, 500), status: routine.status, running: ChatRoutineRunner.isRunning(routine.id),
    profileName: routine.profileId === null ? null : ChatProfileStore.find(routine.profileId)?.name ?? null,
    roomTitle: routine.threadId === null ? null : CodexChatStore.findThreadById(routine.threadId)?.title ?? null,
    nextRunAt: routine.nextRunAt, runCount: routine.runCount, lastRunAt: routine.lastRunAt, lastResult: routine.lastResult,
    lastError: clip(routine.lastError, 200), stopReason: routine.stopReason, accountId: routine.accountId, revision: routineRevision(routine),
  }))
}

/** Validates a proposed change and returns the card to store; nothing changes until the person applies it. */
export function buildAutomationProposal(input: AutomationProposalInput, requester: McpRequester | undefined): Omit<ChatAutomationProposal, 'saved'> {
  const { target, operation } = input
  if (!OPERATIONS[target].includes(operation)) throw fail(`${target} supports ${OPERATIONS[target].join(', ')}.`)
  if (operation === 'create' && input.id !== undefined) throw fail('create takes no id.')
  if (operation !== 'create' && input.id === undefined) throw fail(`${operation} needs the id.`)
  const takesFields = operation === 'create' || operation === 'update'
  if (takesFields !== Boolean(input.fields && Object.keys(input.fields).length)) throw fail(takesFields ? 'fields are required for create and update.' : `${operation} takes no fields.`)
  if ((operation === 'toggle') !== (input.active !== undefined)) throw fail('active goes with toggle (true: on, false: off).')
  const fields = input.fields ?? {}

  if (target === 'workflow_schedule') {
    const schedule = input.id === undefined ? null : GraphWorkflowScheduleModel.findById(input.id)
    if (input.id !== undefined && !schedule) throw fail(`Schedule ${input.id} not found.`, 404)
    if (input.expected_revision !== undefined && input.expected_revision !== schedule?.revision) throw fail('The schedule changed since you listed it. List it again and propose from the current values.', 409)
    if ('expected_revision' in fields || 'expected_graph_version' in fields) throw fail('Revisions are bound by the card; leave them out of fields.')
    const workflowId = schedule ? schedule.graph_workflow_id : Number(fields.graph_workflow_id)
    if (schedule && fields.graph_workflow_id !== undefined && Number(fields.graph_workflow_id) !== workflowId) throw fail('A schedule cannot move to another workflow; make a new one.')
    const workflow = Number.isSafeInteger(workflowId) ? GraphWorkflowModel.findById(workflowId) : null
    if (!workflow) throw fail('Graph workflow not found (graph_workflow_id).', 404)
    if (operation === 'create' && (typeof fields.name !== 'string' || !fields.name.trim())) throw fail('name is required.')
    return {
      kind: 'automation', target, operation, targetId: schedule?.id ?? null,
      name: String(fields.name ?? schedule?.name ?? ''),
      input: takesFields ? fields : null,
      display: [
        ...(operation === 'create' ? [{ label: 'workflow', before: '—', after: workflow.name }] : []),
        ...(takesFields ? displayRows(fields, schedule ? scheduleView(schedule) : null) : []),
      ],
      revision: schedule?.revision ?? null, graphVersion: workflow.version,
    }
  }

  if (requester && !isRequesterAdmin(requester)) throw fail('Chat routines are managed by administrators.', 403)
  const routine = input.id === undefined ? null : ChatRoutineStore.find(input.id)
  if (input.id !== undefined && !routine) throw fail(`Routine ${input.id} not found.`, 404)
  const revision = routine ? routineRevision(routine) : null
  if (input.expected_revision !== undefined && input.expected_revision !== revision) throw fail('The routine changed since you listed it. List it again and propose from the current values.', 409)
  let body: Record<string, unknown> | null = null
  if (takesFields) {
    body = { ...(routine ? routineBody(routine) : {}), ...fields }
    // The editor's own checks, as the account that will save it (its room must be theirs, its character must exist).
    try { normalizeChatRoutineInput(body, requester?.accountId ?? null) } catch (error) { throw fail(error instanceof Error ? error.message : String(error)) }
  }
  const before = routine ? { ...routineBody(routine), active: routine.status === 'active' } : null
  return {
    kind: 'automation', target, operation, targetId: routine?.id ?? null,
    name: String(body?.name ?? routine?.name ?? ''),
    input: operation === 'toggle' ? { active: input.active } : body && routine ? Object.fromEntries(Object.entries(body).filter(([key]) => key in fields)) : body,
    display: operation === 'toggle' ? [{ label: 'active', before: shown(before?.active), after: shown(input.active) }] : takesFields ? displayRows(fields, before) : [],
    revision, graphVersion: null,
  }
}

export function proposeAutomation(context: ChatExecutionContext, requester: McpRequester | undefined, input: AutomationProposalInput): ChatProposal {
  requireActiveChatReply(context)
  const value = automationProposalSchema.parse(input)
  if (requester) requireProposalActionRight(requester, actionOf(value.target, value.operation))
  return ChatProposalStore.add(context, buildAutomationProposal(value, requester))
}

function scheduleOutcome(result: ScheduleMutationResult | null) {
  if (!result) throw fail('자동 실행이나 워크플로가 바뀌었어. 새로 불러와줘.', 409)
  if (!result.ok) throw fail(result.error, result.status)
  return result.id
}

/** A schedule is its saver's own; anyone else needs the right the reservations route asks for. */
function requireScheduleOwnerOr(requester: McpRequester, schedule: GraphWorkflowScheduleRecord, right: 'edit' | 'delete') {
  const runAs = schedule.run_as_account_id ?? null
  if ((runAs !== null && runAs === requester.accountId) || isRequesterAdmin(requester) || requesterHasRight(requester, right)) return
  throw fail(`Permission required: content.${right}`, 403)
}

function applySchedule(requester: McpRequester, proposal: ChatAutomationProposal): number | null {
  const id = proposal.targetId
  const revision = typeof proposal.revision === 'number' ? proposal.revision : undefined
  const graphVersion = proposal.graphVersion ?? undefined
  try {
    if (proposal.operation === 'create') {
      // The reservations route's own gate: saving a schedule needs the right to run workflows.
      if (!isRequesterAdmin(requester) && !RUN_ACCESS_PERMISSIONS.some((key) => requesterPermissionKeys(requester).includes(key))) throw fail('Permission required: running a workflow needs content.read or page.generation.view.', 403)
      return scheduleOutcome(createGraphWorkflowSchedule({ ...proposal.input, expected_graph_version: graphVersion }, requester))
    }
    const schedule = GraphWorkflowScheduleModel.findById(id!)
    if (!schedule) throw fail('예약작업을 찾지 못했어.', 404)
    requireScheduleOwnerOr(requester, schedule, proposal.operation === 'delete' ? 'delete' : 'edit')
    if (proposal.operation === 'update') return scheduleOutcome(updateGraphWorkflowSchedule(id!, { ...proposal.input, expected_revision: revision, expected_graph_version: graphVersion }, requester))
    if (proposal.operation === 'resume') return scheduleOutcome(resumeGraphWorkflowSchedule(id!, { expectedRevision: revision, expectedGraphVersion: graphVersion }, requester, isRequesterAdmin(requester)))
    if (proposal.operation === 'pause') {
      if (!GraphWorkflowScheduleService.pauseSchedule(id!, revision ?? schedule.revision, graphVersion)) scheduleOutcome(null)
      return id
    }
    // Deleting has no compare-and-swap of its own: the reviewed revision is checked right before it, in the same tick.
    if (schedule.revision !== revision) scheduleOutcome(null)
    if (!GraphWorkflowScheduleService.deleteSchedule(id!)) throw fail('예약작업을 찾지 못했어.', 404)
    return id
  } catch (error) {
    if (error instanceof ComfyInputValidationError) throw fail(error.message, 400)
    if (error instanceof GraphRunInputError) throw fail(error.message, error.status)
    throw error
  }
}

function applyRoutine(requester: McpRequester, proposal: ChatAutomationProposal): number | null {
  const id = proposal.targetId
  try {
    if (proposal.operation === 'create') return saveChatRoutine(null, proposal.input ?? {}, requester.accountId).id
    const routine = ChatRoutineStore.find(id!)
    if (!routine) throw fail('루틴을 찾을 수 없어.', 404)
    if (routineRevision(routine) !== proposal.revision) throw fail('제안 이후 루틴이 바뀌었어. 새로 읽고 다시 제안해줘.', 409)
    if (proposal.operation === 'update') {
      // The editor saves whole routines: the reviewed fields over the routine as it is now (the same as when proposed).
      saveChatRoutine(id!, { ...routineBody(routine), ...proposal.input }, requester.accountId)
    } else if (proposal.operation === 'toggle') {
      setChatRoutineActive(id!, (proposal.input as { active?: unknown } | null)?.active === true)
    } else if (proposal.operation === 'delete') {
      if (!deleteChatRoutine(id!)) throw fail('루틴을 찾을 수 없어.', 404)
    } else {
      const run = ChatRoutineRunner.fire(id!, { manual: true })
      if (!run) throw fail('이미 실행 중이야.', 409)
      void run.catch((error: unknown) => {
        console.warn(`[chat-routine] manual run of ${id} failed:`, error instanceof Error ? error.message : error)
      })
    }
    return id
  } catch (error) {
    if (error instanceof CodexChatError) throw fail(error.message, error.status)
    throw error
  }
}

/**
 * Applies the card as the chat's owner: the screen action's live permission and the route's own rules, then the
 * shared service bound to the reviewed revision. Every step is synchronous (better-sqlite3), so nothing runs between
 * the open-card check, the change and the saved mark: a second apply finds the card saved.
 */
export function applyAutomationProposal(requester: McpRequester, id: number): ChatProposal {
  const proposal = openProposalOfKind(id, 'automation')
  requireProposalActionRight(requester, actionOf(proposal.target, proposal.operation))
  const savedId = proposal.target === 'workflow_schedule' ? applySchedule(requester, proposal) : applyRoutine(requester, proposal)
  const saved = ChatProposalStore.markSaved(id, savedId, { notify: false }) as ChatProposal
  ChatProposalStore.notifySaved(saved)
  return saved
}

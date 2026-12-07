import { GraphWorkflowModel } from '../models/GraphWorkflow'
import { GraphWorkflowScheduleModel } from '../models/GraphWorkflowSchedule'
import type { McpRequester } from '../mcp/context'
import type { GraphWorkflowDocument, GraphWorkflowRecord, GraphWorkflowScheduleRecord } from '../types/moduleGraph'
import { GraphWorkflowScheduleService } from './graphWorkflowScheduleService'
import { assertRunnerInputsAllowed, normalizeGraphRunInputValues } from './graph-workflow-executor/graphRunRules'
import { DEFAULT_SCHEDULE_TIMEZONE, resolveScheduleTimezone } from './scheduleTiming'
import { validateGraphMediaInputs } from '../routes/graph-workflows/run-handler'
import {
  MAX_BULK_SCHEDULE_ENQUEUE_COUNT,
  parseOptionalTrimmedString,
  parseScheduleFailurePolicy,
  parseScheduleInputValues,
  parseScheduleMaxRunCount,
  parseScheduleRunEnqueueCount,
  parseScheduleStatus,
  parseScheduleType,
} from '../routes/graph-workflows/route-helpers'
import { parsePositiveInteger } from '../routes/routeValidation'

/**
 * Saving, editing and resuming a workflow autorun (예약), as the reservations tab's routes do, shared with reviewed chat
 * proposals. Validation failures come back as results; input errors (ComfyInputValidationError, GraphRunInputError)
 * are thrown as the routes expect.
 */
export type ScheduleMutationResult = { ok: true; id: number } | { ok: false; status: 400 | 403 | 404 | 409; error: string }
type Body = Record<string, any> | undefined

const bad = (error: string): ScheduleMutationResult => ({ ok: false, status: 400, error })
const CHANGED = '자동 실행이나 워크플로가 바뀌었어. 새로 불러와줘.'

function scheduleContext(scheduleId: number): { schedule: GraphWorkflowScheduleRecord; workflow: GraphWorkflowRecord } | ScheduleMutationResult {
  const schedule = GraphWorkflowScheduleModel.findById(scheduleId)
  if (!schedule) return { ok: false, status: 404, error: '예약작업을 찾지 못했어.' }
  const workflow = GraphWorkflowModel.findById(schedule.graph_workflow_id)
  if (!workflow) return { ok: false, status: 404, error: 'Graph workflow not found' }
  return { schedule, workflow }
}

export function createGraphWorkflowSchedule(body: Body, requester: McpRequester): ScheduleMutationResult {
  const workflowId = Number(body?.graph_workflow_id)
  const name = typeof body?.name === 'string' ? body.name.trim() : ''
  const scheduleType = parseScheduleType(body?.schedule_type)
  const status = parseScheduleStatus(body?.status) ?? 'paused'
  const runAt = parseOptionalTrimmedString(body?.run_at)
  const intervalMinutes = parsePositiveInteger(body?.interval_minutes)
  const dailyTime = parseOptionalTrimmedString(body?.daily_time)
  const rawMaxRunCount = body?.max_run_count
  const maxRunCount = parseScheduleMaxRunCount(rawMaxRunCount)
  const failurePolicy = parseScheduleFailurePolicy(body?.failure_policy) ?? 'stop'
  const timezone = resolveScheduleTimezone(parseOptionalTrimmedString(body?.timezone) ?? DEFAULT_SCHEDULE_TIMEZONE)
  const rawInputValues = parseScheduleInputValues(body?.input_values)
  const runEnqueueCount = parseScheduleRunEnqueueCount(body?.run_enqueue_count)
  const expectedGraphVersion = body?.expected_graph_version

  if (expectedGraphVersion !== undefined && (!Number.isSafeInteger(expectedGraphVersion) || expectedGraphVersion < 1)) return bad('잘못된 워크플로 버전이야.')
  if (!Number.isFinite(workflowId)) return bad('워크플로 ID가 필요해.')
  if (!name) return bad('이름이 필요해.')
  if (!scheduleType) return bad('schedule_type은 once, interval, daily 중 하나여야 해.')
  if (body?.failure_policy !== undefined && !parseScheduleFailurePolicy(body.failure_policy)) return bad('실패 처리 방식은 stop 또는 continue여야 해.')

  const workflow = GraphWorkflowModel.findById(workflowId)
  if (!workflow) return { ok: false, status: 404, error: 'Graph workflow not found' }
  if (expectedGraphVersion !== undefined && workflow.version !== expectedGraphVersion) return { ok: false, status: 409, error: '워크플로가 바뀌었어. 새로 불러와줘.' }
  if (scheduleType === 'once' && !runAt) return bad('1회 실행 예약에는 실행 시각이 필요해.')
  if (scheduleType === 'interval' && !intervalMinutes) return bad('반복 예약에는 간격(분)이 필요해.')
  if (scheduleType === 'daily' && !dailyTime) return bad('매일 예약에는 실행 시각이 필요해.')
  if (rawMaxRunCount !== undefined && rawMaxRunCount !== null && rawMaxRunCount !== '' && maxRunCount === null && Number(rawMaxRunCount) !== -1) return bad('최대 예약 횟수는 양의 정수 또는 -1이어야 해.')
  if (runEnqueueCount === null) return bad(`1회 큐 등록수는 1부터 ${MAX_BULK_SCHEDULE_ENQUEUE_COUNT} 사이의 정수여야 해.`)

  const graph = JSON.parse(workflow.graph_json) as GraphWorkflowDocument
  const inputValues = normalizeGraphRunInputValues(graph.metadata?.exposed_inputs ?? [], rawInputValues)
  validateGraphMediaInputs(graph, inputValues ?? undefined)
  assertRunnerInputsAllowed(graph, inputValues, { requester })
  const nextRunAt = status === 'active'
    ? GraphWorkflowScheduleService.buildInitialNextRunAt({ scheduleType, runAt, intervalMinutes, dailyTime, timezone })
    : null

  const createData = {
    graph_workflow_id: workflow.id,
    name,
    schedule_type: scheduleType,
    status,
    timezone,
    run_at: runAt,
    interval_minutes: intervalMinutes,
    daily_time: dailyTime,
    max_run_count: maxRunCount,
    run_enqueue_count: runEnqueueCount,
    failure_policy: failurePolicy,
    input_values: inputValues,
    confirmed_graph_version: workflow.version,
    confirmed_input_signature: GraphWorkflowScheduleService.buildInputSignature(inputValues),
    next_run_at: nextRunAt,
    stop_reason_code: status === 'active' ? null : 'manual_pause',
    stop_reason_message: status === 'active' ? null : '예약작업이 일시정지 상태로 생성됐어.',
    run_as_account_id: requester.accountId,
  }
  const scheduleId = expectedGraphVersion === undefined
    ? GraphWorkflowScheduleModel.create(createData)
    : GraphWorkflowScheduleModel.create(createData, expectedGraphVersion)
  return scheduleId === null ? { ok: false, status: 409, error: '워크플로가 바뀌었어. 새로 불러와줘.' } : { ok: true, id: scheduleId }
}

export function updateGraphWorkflowSchedule(scheduleId: number, body: Body, requester: McpRequester): ScheduleMutationResult {
  const context = scheduleContext(scheduleId)
  if ('ok' in context) return context
  const { schedule, workflow } = context
  const expectedRevision = body?.expected_revision
  const expectedGraphVersion = body?.expected_graph_version
  const expectedStatus = body?.expected_status
  if ((expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1))
    || (expectedGraphVersion !== undefined && (!Number.isSafeInteger(expectedGraphVersion) || expectedGraphVersion < 1))
    || (expectedStatus !== undefined && !parseScheduleStatus(expectedStatus))) {
    return bad('잘못된 리비전이야.')
  }
  if ((expectedRevision !== undefined && expectedRevision !== schedule.revision)
    || (expectedGraphVersion !== undefined && expectedGraphVersion !== workflow.version)
    || (expectedStatus !== undefined && expectedStatus !== schedule.status)) {
    return { ok: false, status: 409, error: CHANGED }
  }

  const name = typeof body?.name === 'string' ? body.name.trim() : undefined
  const scheduleType = body?.schedule_type !== undefined ? parseScheduleType(body.schedule_type) : undefined
  const requestedStatus = body?.status !== undefined ? parseScheduleStatus(body.status) : undefined
  const runAt = body?.run_at !== undefined ? parseOptionalTrimmedString(body.run_at) : undefined
  const intervalMinutes = body?.interval_minutes !== undefined ? parsePositiveInteger(body.interval_minutes) : undefined
  const dailyTime = body?.daily_time !== undefined ? parseOptionalTrimmedString(body.daily_time) : undefined
  const rawMaxRunCount = body?.max_run_count
  const maxRunCount = body?.max_run_count !== undefined ? parseScheduleMaxRunCount(body.max_run_count) : undefined
  const failurePolicy = body?.failure_policy !== undefined ? parseScheduleFailurePolicy(body.failure_policy) : undefined
  const timezone = body?.timezone !== undefined ? resolveScheduleTimezone(parseOptionalTrimmedString(body.timezone)) : undefined
  const rawInputValues = body?.input_values !== undefined ? parseScheduleInputValues(body.input_values) : undefined
  const runEnqueueCount = body?.run_enqueue_count !== undefined ? parseScheduleRunEnqueueCount(body.run_enqueue_count) : undefined

  if (name !== undefined && !name) return bad('이름이 필요해.')
  if (body?.schedule_type !== undefined && !scheduleType) return bad('schedule_type은 once, interval, daily 중 하나여야 해.')
  if (body?.failure_policy !== undefined && !failurePolicy) return bad('실패 처리 방식은 stop 또는 continue여야 해.')
  if (rawMaxRunCount !== undefined && rawMaxRunCount !== null && rawMaxRunCount !== '' && maxRunCount === null && Number(rawMaxRunCount) !== -1) return bad('최대 예약 횟수는 양의 정수 또는 -1이어야 해.')
  if (runEnqueueCount === null) return bad(`1회 큐 등록수는 1부터 ${MAX_BULK_SCHEDULE_ENQUEUE_COUNT} 사이의 정수여야 해.`)

  const finalScheduleType = scheduleType ?? schedule.schedule_type
  const resuming = requestedStatus === 'active' && schedule.status !== 'active'
  const finalStatus = requestedStatus === 'paused' && schedule.status !== 'active'
    ? schedule.status
    : requestedStatus ?? schedule.status
  const finalRunAt = runAt === undefined ? schedule.run_at ?? null : runAt
  const finalIntervalMinutes = intervalMinutes === undefined ? schedule.interval_minutes ?? null : intervalMinutes
  const finalDailyTime = dailyTime === undefined ? schedule.daily_time ?? null : dailyTime
  const currentInputValues = schedule.input_values ? JSON.parse(schedule.input_values) as Record<string, unknown> : null
  const graph = JSON.parse(workflow.graph_json) as GraphWorkflowDocument
  const inputValues = normalizeGraphRunInputValues(graph.metadata?.exposed_inputs ?? [], rawInputValues)
  const finalInputValues = inputValues === undefined ? currentInputValues : inputValues
  const inputSignature = GraphWorkflowScheduleService.buildInputSignature(finalInputValues)
  const inputChanged = inputValues !== undefined
    && inputSignature !== GraphWorkflowScheduleService.buildInputSignature(currentInputValues)
  if (inputChanged) {
    validateGraphMediaInputs(graph, inputValues ?? undefined)
    assertRunnerInputsAllowed(graph, inputValues, { requester })
  }
  const sameRunAt = finalRunAt === (schedule.run_at ?? null)
    || (finalRunAt !== null && schedule.run_at != null && Date.parse(finalRunAt) === Date.parse(schedule.run_at))
  const timingChanged = finalScheduleType !== schedule.schedule_type || !sameRunAt
    || finalIntervalMinutes !== (schedule.interval_minutes ?? null)
    || finalDailyTime !== (schedule.daily_time ?? null)
    || (timezone !== undefined && timezone !== resolveScheduleTimezone(schedule.timezone))
  const nextRunAt = finalStatus === 'active' && (resuming || timingChanged)
    ? GraphWorkflowScheduleService.buildInitialNextRunAt({
      scheduleType: finalScheduleType,
      runAt: finalRunAt,
      intervalMinutes: finalIntervalMinutes,
      dailyTime: finalDailyTime,
      timezone: timezone ?? schedule.timezone,
    })
    : finalStatus !== 'active' && schedule.status === 'active' ? null : undefined

  const updated = GraphWorkflowScheduleModel.update(scheduleId, {
    name,
    schedule_type: scheduleType ?? undefined,
    status: finalStatus,
    timezone: timezone !== undefined && timezone !== resolveScheduleTimezone(schedule.timezone) ? timezone : undefined,
    run_at: sameRunAt ? undefined : runAt,
    interval_minutes: intervalMinutes,
    daily_time: dailyTime,
    max_run_count: maxRunCount,
    run_enqueue_count: runEnqueueCount,
    failure_policy: failurePolicy,
    input_values: inputChanged ? inputValues : undefined,
    confirmed_graph_version: resuming ? workflow.version : schedule.confirmed_graph_version,
    confirmed_input_signature: inputChanged || resuming ? inputSignature : undefined,
    last_execution_id: resuming ? GraphWorkflowScheduleService.lastExecutionIdOnResume(schedule) : undefined,
    next_run_at: nextRunAt,
    stop_reason_code: finalStatus === 'active' ? (resuming ? null : schedule.stop_reason_code) : schedule.status === 'active' ? 'manual_pause' : schedule.stop_reason_code,
    stop_reason_message: finalStatus === 'active' ? (resuming ? null : schedule.stop_reason_message) : schedule.status === 'active' ? '사용자가 예약작업을 일시정지했어.' : schedule.stop_reason_message,
    // Saving takes the schedule over: from now on it runs as the account that saved it.
    run_as_account_id: requester.accountId,
  }, expectedRevision ?? schedule.revision, expectedGraphVersion ?? (resuming ? workflow.version : undefined))

  return updated ? { ok: true, id: scheduleId } : { ok: false, status: 409, error: CHANGED }
}

/** Switching a schedule back on confirms the current workflow version; only its own account or an administrator may. */
export function resumeGraphWorkflowSchedule(scheduleId: number, expected: { expectedRevision?: number; expectedGraphVersion?: number }, requester: McpRequester, isAdmin: boolean): ScheduleMutationResult {
  const context = scheduleContext(scheduleId)
  if ('ok' in context) return context
  const { schedule, workflow } = context
  const runAs = schedule.run_as_account_id ?? null
  if (runAs !== null && runAs !== requester.accountId && !isAdmin) return { ok: false, status: 403, error: '이 예약은 저장한 계정이나 관리자만 다시 켤 수 있어.' }

  const nextRunAt = GraphWorkflowScheduleService.buildInitialNextRunAt({
    scheduleType: schedule.schedule_type,
    runAt: schedule.run_at,
    intervalMinutes: schedule.interval_minutes,
    dailyTime: schedule.daily_time,
    timezone: schedule.timezone,
  })

  const updated = GraphWorkflowScheduleModel.update(scheduleId, {
    status: 'active',
    confirmed_graph_version: workflow.version,
    last_execution_id: GraphWorkflowScheduleService.lastExecutionIdOnResume(schedule),
    next_run_at: nextRunAt,
    stop_reason_code: null,
    stop_reason_message: null,
  }, expected.expectedRevision ?? schedule.revision, expected.expectedGraphVersion ?? workflow.version)
  return updated ? { ok: true, id: scheduleId } : { ok: false, status: 409, error: CHANGED }
}

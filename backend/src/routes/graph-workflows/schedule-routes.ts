import { requireAuth, requireEdit, requireDelete, requireRunAccess } from '../../middleware/authMiddleware';
import { Router, type Request, type Response } from 'express'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphWorkflowFolderModel } from '../../models/GraphWorkflowFolder'
import { GraphExecutionModel } from '../../models/GraphExecution'
import { GraphWorkflowScheduleModel } from '../../models/GraphWorkflowSchedule'
import { enqueueScheduleRuns, parseStoredScheduleInputValues } from '../../services/graphWorkflowScheduleRuns'
import { GraphWorkflowScheduleService } from '../../services/graphWorkflowScheduleService'
import { decorateGraphWorkflowScheduleRecords, visibleSchedules } from '../../services/graphWorkflowViewService'
import { assertRunnerInputsAllowed, GraphRunInputError, normalizeGraphRunInputValues } from '../../services/graph-workflow-executor/graphRunRules'
import { ComfyInputValidationError } from '../../services/prepareComfyPromptData'
import { validateGraphMediaInputs } from './run-handler'
import { asyncHandler } from '../../middleware/asyncHandler'
import { parsePositiveInteger, sendRouteBadRequest } from '../routeValidation'
import type { GraphWorkflowDocument, ModuleGraphResponse } from '../../types/moduleGraph'
import { DEFAULT_SCHEDULE_TIMEZONE, resolveScheduleTimezone } from '../../services/scheduleTiming'
import { getRequester, getRequesterAccountId } from '../requester-session-helpers'
import {
  ensureScheduleAccountOrRespond,
  findGraphWorkflowFolderOrRespond,
  findGraphWorkflowOrRespond,
  findGraphWorkflowScheduleOrRespond,
  scheduleOwnerOr,
  findScheduleWorkflowContextOrRespond,
  graphViewScope,
  MAX_BULK_SCHEDULE_ENQUEUE_COUNT,
  parseOptionalGraphFolderId,
  parseOptionalTrimmedString,
  parseRequiredGraphRouteId,
  parseScheduleEnqueueCount,
  parseScheduleFailurePolicy,
  parseScheduleInputValues,
  parseScheduleMaxRunCount,
  parseScheduleRunEnqueueCount,
  parseScheduleStatus,
  parseScheduleType,
} from './route-helpers'

function readExpectedScheduleVersions(req: Request, res: Response) {
  const expectedRevision = req.body?.expected_revision
  const expectedGraphVersion = req.body?.expected_graph_version
  if ((expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1))
    || (expectedGraphVersion !== undefined && (!Number.isSafeInteger(expectedGraphVersion) || expectedGraphVersion < 1))) {
    sendRouteBadRequest(res, '잘못된 리비전이야.')
    return null
  }
  return { expectedRevision: expectedRevision as number | undefined, expectedGraphVersion: expectedGraphVersion as number | undefined }
}

export function createGraphWorkflowScheduleRoutes() {
  const router = Router()

  router.get('/schedules', asyncHandler(async (req: Request, res: Response) => {
    const workflowIdParam = typeof req.query.workflow_id === 'string' ? Number(req.query.workflow_id) : null
    const folderIdResult = parseOptionalGraphFolderId(req.query.folder_id)
    if (!folderIdResult.ok) {
      return sendRouteBadRequest(res, 'Invalid graph workflow folder ID')
    }

    const folderId = folderIdResult.value

    try {
      if (workflowIdParam !== null && Number.isFinite(workflowIdParam)) {
        return res.json({ success: true, data: decorateGraphWorkflowScheduleRecords(visibleSchedules(GraphWorkflowScheduleModel.findByWorkflowId(workflowIdParam), graphViewScope(req))) } as ModuleGraphResponse)
      }

      if (folderId !== null) {
        const folder = findGraphWorkflowFolderOrRespond(res, folderId)
        if (!folder) {
          return
        }

        const workflowIds = GraphWorkflowModel.findByFolderIds(GraphWorkflowFolderModel.getSubtreeFolderIds(folder.id), true).map((workflow) => workflow.id)
        return res.json({ success: true, data: decorateGraphWorkflowScheduleRecords(visibleSchedules(GraphWorkflowScheduleModel.findByWorkflowIds(workflowIds), graphViewScope(req))) } as ModuleGraphResponse)
      }

      return res.json({ success: true, data: decorateGraphWorkflowScheduleRecords(visibleSchedules(GraphWorkflowScheduleModel.findAll(), graphViewScope(req))) } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow schedules:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow schedules' } as ModuleGraphResponse)
    }
  }))

  router.post('/schedules', requireRunAccess, asyncHandler(async (req: Request, res: Response) => {
    const workflowId = Number(req.body?.graph_workflow_id)
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
    const scheduleType = parseScheduleType(req.body?.schedule_type)
    const status = parseScheduleStatus(req.body?.status) ?? 'paused'
    const runAt = parseOptionalTrimmedString(req.body?.run_at)
    const intervalMinutes = parsePositiveInteger(req.body?.interval_minutes)
    const dailyTime = parseOptionalTrimmedString(req.body?.daily_time)
    const rawMaxRunCount = req.body?.max_run_count
    const maxRunCount = parseScheduleMaxRunCount(rawMaxRunCount)
    const failurePolicy = parseScheduleFailurePolicy(req.body?.failure_policy) ?? 'stop'
    const timezone = resolveScheduleTimezone(parseOptionalTrimmedString(req.body?.timezone) ?? DEFAULT_SCHEDULE_TIMEZONE)
    const rawInputValues = parseScheduleInputValues(req.body?.input_values)
    const runEnqueueCount = parseScheduleRunEnqueueCount(req.body?.run_enqueue_count)
    const expectedGraphVersion = req.body?.expected_graph_version

    if (expectedGraphVersion !== undefined && (!Number.isSafeInteger(expectedGraphVersion) || expectedGraphVersion < 1)) {
      return sendRouteBadRequest(res, '잘못된 워크플로 버전이야.')
    }

    if (!Number.isFinite(workflowId)) {
      return sendRouteBadRequest(res, '워크플로 ID가 필요해.')
    }

    if (!name) {
      return sendRouteBadRequest(res, '이름이 필요해.')
    }

    if (!scheduleType) {
      return sendRouteBadRequest(res, 'schedule_type은 once, interval, daily 중 하나여야 해.')
    }

    if (req.body?.failure_policy !== undefined && !parseScheduleFailurePolicy(req.body.failure_policy)) {
      return sendRouteBadRequest(res, '실패 처리 방식은 stop 또는 continue여야 해.')
    }

    const workflow = findGraphWorkflowOrRespond(res, workflowId)
    if (!workflow) {
      return
    }
    if (expectedGraphVersion !== undefined && workflow.version !== expectedGraphVersion) {
      return res.status(409).json({ success: false, error: '워크플로가 바뀌었어. 새로 불러와줘.' })
    }

    if (scheduleType === 'once' && !runAt) {
      return sendRouteBadRequest(res, '1회 실행 예약에는 실행 시각이 필요해.')
    }

    if (scheduleType === 'interval' && !intervalMinutes) {
      return sendRouteBadRequest(res, '반복 예약에는 간격(분)이 필요해.')
    }

    if (scheduleType === 'daily' && !dailyTime) {
      return sendRouteBadRequest(res, '매일 예약에는 실행 시각이 필요해.')
    }

    if (rawMaxRunCount !== undefined && rawMaxRunCount !== null && rawMaxRunCount !== '' && maxRunCount === null && Number(rawMaxRunCount) !== -1) {
      return sendRouteBadRequest(res, '최대 예약 횟수는 양의 정수 또는 -1이어야 해.')
    }

    if (runEnqueueCount === null) {
      return sendRouteBadRequest(res, `1회 큐 등록수는 1부터 ${MAX_BULK_SCHEDULE_ENQUEUE_COUNT} 사이의 정수여야 해.`)
    }

    try {
      const graph = JSON.parse(workflow.graph_json) as GraphWorkflowDocument
      const inputValues = normalizeGraphRunInputValues(graph.metadata?.exposed_inputs ?? [], rawInputValues)
      validateGraphMediaInputs(graph, inputValues ?? undefined)
      assertRunnerInputsAllowed(graph, inputValues, { requester: getRequester(req) })
      const nextRunAt = status === 'active'
        ? GraphWorkflowScheduleService.buildInitialNextRunAt({
          scheduleType,
          runAt,
          intervalMinutes,
          dailyTime,
          timezone,
        })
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
        run_as_account_id: getRequesterAccountId(req),
      }
      const scheduleId = expectedGraphVersion === undefined
        ? GraphWorkflowScheduleModel.create(createData)
        : GraphWorkflowScheduleModel.create(createData, expectedGraphVersion)
      if (scheduleId === null) {
        return res.status(409).json({ success: false, error: '워크플로가 바뀌었어. 새로 불러와줘.' })
      }

      return res.status(201).json({ success: true, data: { id: scheduleId, message: '예약작업을 생성했어.' } } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof ComfyInputValidationError) return sendRouteBadRequest(res, error.message)
      if (error instanceof GraphRunInputError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      console.error('Error creating graph workflow schedule:', error)
      return res.status(500).json({ success: false, error: '예약작업 생성에 실패했어.' } as ModuleGraphResponse)
    }
  }))

  router.put('/schedules/:scheduleId', requireAuth, scheduleOwnerOr(requireEdit), asyncHandler(async (req: Request, res: Response) => {
    const scheduleId = parseRequiredGraphRouteId(res, req.params.scheduleId, '잘못된 예약작업 ID야.')
    if (scheduleId === null) {
      return
    }

    const scheduleContext = findScheduleWorkflowContextOrRespond(res, scheduleId)
    if (!scheduleContext) {
      return
    }

    const { schedule, workflow } = scheduleContext
    const expectedRevision = req.body?.expected_revision
    const expectedGraphVersion = req.body?.expected_graph_version
    const expectedStatus = req.body?.expected_status
    if ((expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1))
      || (expectedGraphVersion !== undefined && (!Number.isSafeInteger(expectedGraphVersion) || expectedGraphVersion < 1))
      || (expectedStatus !== undefined && !parseScheduleStatus(expectedStatus))) {
      return sendRouteBadRequest(res, '잘못된 리비전이야.')
    }
    if ((expectedRevision !== undefined && expectedRevision !== schedule.revision)
      || (expectedGraphVersion !== undefined && expectedGraphVersion !== workflow.version)
      || (expectedStatus !== undefined && expectedStatus !== schedule.status)) {
      return res.status(409).json({ success: false, error: '자동 실행이나 워크플로가 바뀌었어. 새로 불러와줘.' })
    }

    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : undefined
    const scheduleType = req.body?.schedule_type !== undefined ? parseScheduleType(req.body.schedule_type) : undefined
    const requestedStatus = req.body?.status !== undefined ? parseScheduleStatus(req.body.status) : undefined
    const runAt = req.body?.run_at !== undefined ? parseOptionalTrimmedString(req.body.run_at) : undefined
    const intervalMinutes = req.body?.interval_minutes !== undefined ? parsePositiveInteger(req.body.interval_minutes) : undefined
    const dailyTime = req.body?.daily_time !== undefined ? parseOptionalTrimmedString(req.body.daily_time) : undefined
    const rawMaxRunCount = req.body?.max_run_count
    const maxRunCount = req.body?.max_run_count !== undefined ? parseScheduleMaxRunCount(req.body.max_run_count) : undefined
    const failurePolicy = req.body?.failure_policy !== undefined ? parseScheduleFailurePolicy(req.body.failure_policy) : undefined
    const timezone = req.body?.timezone !== undefined ? resolveScheduleTimezone(parseOptionalTrimmedString(req.body.timezone)) : undefined
    const rawInputValues = req.body?.input_values !== undefined ? parseScheduleInputValues(req.body.input_values) : undefined
    const runEnqueueCount = req.body?.run_enqueue_count !== undefined ? parseScheduleRunEnqueueCount(req.body.run_enqueue_count) : undefined

    if (name !== undefined && !name) {
      return sendRouteBadRequest(res, '이름이 필요해.')
    }

    if (req.body?.schedule_type !== undefined && !scheduleType) {
      return sendRouteBadRequest(res, 'schedule_type은 once, interval, daily 중 하나여야 해.')
    }

    if (req.body?.failure_policy !== undefined && !failurePolicy) {
      return sendRouteBadRequest(res, '실패 처리 방식은 stop 또는 continue여야 해.')
    }

    if (rawMaxRunCount !== undefined && rawMaxRunCount !== null && rawMaxRunCount !== '' && maxRunCount === null && Number(rawMaxRunCount) !== -1) {
      return sendRouteBadRequest(res, '최대 예약 횟수는 양의 정수 또는 -1이어야 해.')
    }

    if (runEnqueueCount === null) {
      return sendRouteBadRequest(res, `1회 큐 등록수는 1부터 ${MAX_BULK_SCHEDULE_ENQUEUE_COUNT} 사이의 정수여야 해.`)
    }

    try {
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
        assertRunnerInputsAllowed(graph, inputValues, { requester: getRequester(req) })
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
        run_as_account_id: getRequesterAccountId(req),
      }, expectedRevision ?? schedule.revision, expectedGraphVersion ?? (resuming ? workflow.version : undefined))

      if (!updated) {
        return res.status(409).json({ success: false, error: '자동 실행이나 워크플로가 바뀌었어. 새로 불러와줘.' })
      }

      return res.json({ success: updated, data: { id: scheduleId, message: updated ? '예약작업을 업데이트했어.' : '예약작업 변경사항이 없어.' } } as ModuleGraphResponse)
    } catch (error) {
      if (error instanceof ComfyInputValidationError) return sendRouteBadRequest(res, error.message)
      if (error instanceof GraphRunInputError) return res.status(error.status).json({ success: false, error: error.message } as ModuleGraphResponse)
      console.error('Error updating graph workflow schedule:', error)
      return res.status(500).json({ success: false, error: '예약작업 수정에 실패했어.' } as ModuleGraphResponse)
    }
  }))

  router.post('/schedules/:scheduleId/pause', requireAuth, scheduleOwnerOr(requireEdit), asyncHandler(async (req: Request, res: Response) => {
    const scheduleId = parseRequiredGraphRouteId(res, req.params.scheduleId, '잘못된 예약작업 ID야.')
    if (scheduleId === null) {
      return
    }

    const schedule = findGraphWorkflowScheduleOrRespond(res, scheduleId)
    if (!schedule) {
      return
    }
    const expected = readExpectedScheduleVersions(req, res)
    if (!expected) return

    const queueCleanup = GraphWorkflowScheduleService.pauseSchedule(scheduleId, expected.expectedRevision ?? schedule.revision, expected.expectedGraphVersion)
    if (!queueCleanup) return res.status(409).json({ success: false, error: '자동 실행이나 워크플로가 바뀌었어. 새로 불러와줘.' })

    return res.json({ success: true, data: { id: scheduleId, message: '예약작업을 일시정지했어.', queue_cleanup: queueCleanup } } as ModuleGraphResponse)
  }))

  router.post('/schedules/:scheduleId/resume', requireAuth, asyncHandler(async (req: Request, res: Response) => {
    const scheduleId = parseRequiredGraphRouteId(res, req.params.scheduleId, '잘못된 예약작업 ID야.')
    if (scheduleId === null) {
      return
    }

    const scheduleContext = findScheduleWorkflowContextOrRespond(res, scheduleId)
    if (!scheduleContext) {
      return
    }

    const { schedule, workflow } = scheduleContext
    // Resuming confirms the current workflow version for runs that act as the schedule's account.
    if (!ensureScheduleAccountOrRespond(req, res, schedule, '이 예약은 저장한 계정이나 관리자만 다시 켤 수 있어.')) {
      return
    }
    const expected = readExpectedScheduleVersions(req, res)
    if (!expected) return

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
    if (!updated) return res.status(409).json({ success: false, error: '자동 실행이나 워크플로가 바뀌었어. 새로 불러와줘.' })

    return res.json({ success: updated, data: { id: scheduleId, message: '예약작업을 다시 켰어.' } } as ModuleGraphResponse)
  }))

  router.post('/schedules/:scheduleId/run-now', requireAuth, asyncHandler(async (req: Request, res: Response) => {
    const scheduleId = parseRequiredGraphRouteId(res, req.params.scheduleId, '잘못된 예약작업 ID야.')
    if (scheduleId === null) {
      return
    }

    const scheduleContext = findScheduleWorkflowContextOrRespond(res, scheduleId)
    if (!scheduleContext) {
      return
    }

    const { schedule } = scheduleContext
    if (!ensureScheduleAccountOrRespond(req, res, schedule, '이 예약은 저장한 계정이나 관리자만 바로 실행할 수 있어.')) {
      return
    }
    const enqueueCount = parseScheduleEnqueueCount(req.body?.enqueue_count ?? 1)
    if (enqueueCount === null || enqueueCount <= 0) {
      return sendRouteBadRequest(res, `즉시 실행 수는 1부터 ${MAX_BULK_SCHEDULE_ENQUEUE_COUNT} 사이의 정수여야 해.`)
    }

    try {
      const enqueueResult = enqueueScheduleRuns({
        scheduleId,
        workflowId: schedule.graph_workflow_id,
        inputValues: parseStoredScheduleInputValues(schedule.input_values),
        requestedCount: enqueueCount,
        maxRunCount: schedule.max_run_count,
        // The schedule's own account, so a run-now behaves like its timed runs; older schedules use the clicker.
        requestedByAccountId: schedule.run_as_account_id ?? getRequesterAccountId(req),
      })

      if (enqueueResult.enqueued_count > 0) {
        GraphWorkflowScheduleModel.update(scheduleId, {
          last_execution_id: enqueueResult.execution_ids.at(-1) ?? null,
          last_enqueued_at: new Date().toISOString(),
        })
      }

      return res.status(201).json({
        success: true,
        data: {
          executionId: enqueueResult.execution_ids[0] ?? null,
          status: 'queued',
          enqueue: enqueueResult,
          message: enqueueResult.enqueued_count > 0 ? '예약작업 즉시 실행을 등록했어.' : '남은 예약 횟수가 없어 새 실행을 등록하지 않았어.',
        },
      } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error running graph workflow schedule now:', error)
      return res.status(500).json({ success: false, error: '예약작업 즉시 실행 등록에 실패했어.' } as ModuleGraphResponse)
    }
  }))

  router.delete('/schedules/:scheduleId', requireAuth, scheduleOwnerOr(requireDelete), asyncHandler(async (req: Request, res: Response) => {
    const scheduleId = parseRequiredGraphRouteId(res, req.params.scheduleId, '잘못된 예약작업 ID야.')
    if (scheduleId === null) {
      return
    }

    const schedule = findGraphWorkflowScheduleOrRespond(res, scheduleId)
    if (!schedule) {
      return
    }

    const queueCleanup = GraphWorkflowScheduleService.deleteSchedule(scheduleId)
    if (!queueCleanup) return res.status(404).json({ success: false, error: '예약작업을 찾지 못했어.' })
    return res.json({ success: true, data: { id: scheduleId, message: '예약작업을 삭제했어.', queue_cleanup: queueCleanup } } as ModuleGraphResponse)
  }))

  return router
}

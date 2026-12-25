import { requireAuth, requireEdit, requireDelete, requireRunAccess } from '../../middleware/authMiddleware';
import { Router, type Request, type Response } from 'express'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphWorkflowFolderModel } from '../../models/GraphWorkflowFolder'
import { GraphWorkflowScheduleModel } from '../../models/GraphWorkflowSchedule'
import { enqueueScheduleRuns, parseStoredScheduleInputValues } from '../../services/graphWorkflowScheduleRuns'
import { GraphWorkflowScheduleService } from '../../services/graphWorkflowScheduleService'
import { decorateGraphWorkflowScheduleRecords, visibleSchedules } from '../../services/graphWorkflowViewService'
import { GraphRunInputError } from '../../services/graph-workflow-executor/graphRunRules'
import { ComfyInputValidationError } from '../../services/prepareComfyPromptData'
import { asyncHandler } from '../../middleware/asyncHandler'
import { parsePositiveIntegerQuery, sendRouteBadRequest } from '../routeValidation'
import type { ModuleGraphResponse } from '../../types/moduleGraph'
import { getRequester, getRequesterAccountId, isAdminRequest } from '../requester-session-helpers'
import { createGraphWorkflowSchedule, resumeGraphWorkflowSchedule, updateGraphWorkflowSchedule } from '../../services/graphWorkflowScheduleMutations'
import {
  ensureScheduleAccountOrRespond,
  findGraphWorkflowFolderOrRespond,
  findGraphWorkflowScheduleOrRespond,
  scheduleOwnerOr,
  findScheduleWorkflowContextOrRespond,
  graphViewScope,
  MAX_BULK_SCHEDULE_ENQUEUE_COUNT,
  parseOptionalGraphFolderId,
  parseRequiredGraphRouteId,
  parseScheduleEnqueueCount,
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

  router.get('/schedules/active-count', (req: Request, res: Response) => {
    res.json({ success: true, data: GraphWorkflowScheduleModel.countActive(graphViewScope(req).schedules) })
  })

  router.get('/schedules/preview', (req: Request, res: Response) => {
    const page = parsePositiveIntegerQuery(req.query.page, 1, {
      max: Math.floor(Number.MAX_SAFE_INTEGER / GraphWorkflowScheduleModel.previewPageSize), error: 'Invalid schedule page',
    })
    if (!page.ok) return sendRouteBadRequest(res, page.error)
    return res.json({ success: true, data: GraphWorkflowScheduleModel.previewPage(graphViewScope(req).schedules, page.value) })
  })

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

        const workflowIds = GraphWorkflowModel.findNameEntries(true, GraphWorkflowFolderModel.getSubtreeFolderIds(folder.id)).map((workflow) => workflow.id)
        return res.json({ success: true, data: decorateGraphWorkflowScheduleRecords(visibleSchedules(GraphWorkflowScheduleModel.findByWorkflowIds(workflowIds), graphViewScope(req))) } as ModuleGraphResponse)
      }

      return res.json({ success: true, data: decorateGraphWorkflowScheduleRecords(visibleSchedules(GraphWorkflowScheduleModel.findAll(), graphViewScope(req))) } as ModuleGraphResponse)
    } catch (error) {
      console.error('Error getting graph workflow schedules:', error)
      return res.status(500).json({ success: false, error: 'Failed to get graph workflow schedules' } as ModuleGraphResponse)
    }
  }))

  router.post('/schedules', requireRunAccess, asyncHandler(async (req: Request, res: Response) => {
    try {
      const result = createGraphWorkflowSchedule(req.body, getRequester(req))
      if (!result.ok) return res.status(result.status).json({ success: false, error: result.error } as ModuleGraphResponse)
      return res.status(201).json({ success: true, data: { id: result.id, message: '예약작업을 생성했어.' } } as ModuleGraphResponse)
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

    try {
      const result = updateGraphWorkflowSchedule(scheduleId, req.body, getRequester(req))
      if (!result.ok) return res.status(result.status).json({ success: false, error: result.error } as ModuleGraphResponse)
      return res.json({ success: true, data: { id: scheduleId, message: '예약작업을 업데이트했어.' } } as ModuleGraphResponse)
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
    if (!ensureScheduleAccountOrRespond(req, res, scheduleContext.schedule, '이 예약은 저장한 계정이나 관리자만 다시 켤 수 있어.')) {
      return
    }
    const expected = readExpectedScheduleVersions(req, res)
    if (!expected) return

    const result = resumeGraphWorkflowSchedule(scheduleId, expected, getRequester(req), isAdminRequest(req))
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error } as ModuleGraphResponse)
    return res.json({ success: true, data: { id: scheduleId, message: '예약작업을 다시 켰어.' } } as ModuleGraphResponse)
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

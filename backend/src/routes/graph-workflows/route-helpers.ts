import type { Request, RequestHandler, Response } from 'express'
import { GraphExecutionModel } from '../../models/GraphExecution'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphWorkflowFolderModel } from '../../models/GraphWorkflowFolder'
import { GraphWorkflowScheduleModel } from '../../models/GraphWorkflowSchedule'
import { requesterHasRight } from '../../middleware/featureAccess'
import type { GraphWorkflowViewScope } from '../../services/graphWorkflowViewService'
import { getRequester, getRequesterAccountId, isAdminRequest } from '../requester-session-helpers'
import { parseRouteIntegerParam, sendRouteBadRequest } from '../routeValidation'
import type {
  GraphWorkflowScheduleFailurePolicy,
  GraphWorkflowScheduleRecord,
  GraphWorkflowScheduleStatus,
  GraphWorkflowScheduleType,
  ModuleGraphResponse,
} from '../../types/moduleGraph'

export function parseScheduleType(value: unknown): GraphWorkflowScheduleType | null {
  return value === 'once' || value === 'interval' || value === 'daily' ? value : null
}

export function parseScheduleStatus(value: unknown): GraphWorkflowScheduleStatus | null {
  return value === 'active' || value === 'paused' || value === 'error_stopped' || value === 'overlap_stopped' || value === 'completed'
    ? value
    : null
}

export function parseScheduleFailurePolicy(value: unknown): GraphWorkflowScheduleFailurePolicy | null {
  return value === 'stop' || value === 'continue' ? value : null
}

export function parseOptionalTrimmedString(value: unknown) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

export function parseScheduleInputValues(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

export function parseScheduleMaxRunCount(value: unknown) {
  if (value === undefined || value === null || value === '') {
    return null
  }

  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    return null
  }

  if (parsed === -1) {
    return null
  }

  return parsed > 0 ? parsed : null
}

export function parseGraphRouteInteger(value: string | string[] | undefined) {
  return parseRouteIntegerParam(value)
}

export function parseOptionalGraphFolderId(value: unknown) {
  if (value === undefined || value === null || value === '') {
    return { ok: true, value: null } as const
  }

  if (typeof value !== 'string' && typeof value !== 'number') {
    return { ok: false, value: null } as const
  }

  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0
    ? { ok: true, value: parsed } as const
    : { ok: false, value: null } as const
}

export const MAX_BULK_SCHEDULE_ENQUEUE_COUNT = 100

export function parseBoundedScheduleEnqueueCount(value: unknown, defaultValue: number, minValue: number) {
  if (value === undefined || value === null || value === '') {
    return defaultValue
  }

  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    return null
  }

  return parsed >= minValue && parsed <= MAX_BULK_SCHEDULE_ENQUEUE_COUNT ? parsed : null
}

export function parseScheduleEnqueueCount(value: unknown) {
  return parseBoundedScheduleEnqueueCount(value, 0, 0)
}

export function parseScheduleRunEnqueueCount(value: unknown) {
  return parseBoundedScheduleEnqueueCount(value, 1, 1)
}

export function parseGraphExecutionInputValues(value: unknown) {
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

export function sendGraphRouteNotFound(res: Response, error: string) {
  res.status(404).json({ success: false, error } as ModuleGraphResponse)
  return null
}

export function parseRequiredGraphRouteId(
  res: Response,
  value: string | string[] | undefined,
  error: string,
) {
  const id = parseGraphRouteInteger(value)
  if (Number.isNaN(id)) {
    sendRouteBadRequest(res, error)
    return null
  }

  return id
}

export function findGraphWorkflowFolderOrRespond(
  res: Response,
  folderId: number,
  error = 'Graph workflow folder not found',
) {
  return GraphWorkflowFolderModel.findById(folderId) ?? sendGraphRouteNotFound(res, error)
}

export function findGraphWorkflowOrRespond(res: Response, workflowId: number) {
  return GraphWorkflowModel.findById(workflowId) ?? sendGraphRouteNotFound(res, 'Graph workflow not found')
}

export function findGraphWorkflowScheduleOrRespond(res: Response, scheduleId: number) {
  return GraphWorkflowScheduleModel.findById(scheduleId) ?? sendGraphRouteNotFound(res, '예약작업을 찾지 못했어.')
}

export function findScheduleWorkflowContextOrRespond(res: Response, scheduleId: number) {
  const schedule = findGraphWorkflowScheduleOrRespond(res, scheduleId)
  if (!schedule) {
    return null
  }

  const workflow = findGraphWorkflowOrRespond(res, schedule.graph_workflow_id)
  if (!workflow) {
    return null
  }

  return { schedule, workflow }
}

/**
 * A run and its results belong to the account that started it: administrators see every run (undefined, no filter),
 * everyone else only their own. Without an account nothing matches (-1), as no run is theirs.
 */
export function executionAccountScope(req: Request): number | undefined {
  return isAdminRequest(req) ? undefined : getRequesterAccountId(req) ?? -1
}

/** What lists show: own runs (see executionAccountScope); own schedules and covers for someone who may not read content. */
export function graphViewScope(req: Request): GraphWorkflowViewScope {
  const reader = requesterHasRight(getRequester(req), 'read') ? undefined : getRequesterAccountId(req) ?? -1
  return { executions: executionAccountScope(req), schedules: reader, covers: reader }
}

/** Another account's run answers as if it were not there. */
export function findOwnExecution(req: Request, executionId: number) {
  const execution = GraphExecutionModel.findById(executionId)
  const scope = executionAccountScope(req)
  return execution && (scope === undefined || execution.requested_by_account_id === scope) ? execution : null
}

/** A schedule is its saver's own: they may change or remove it; anyone else needs the given right (edit or delete). */
export const scheduleOwnerOr = (right: RequestHandler): RequestHandler => (req, res, next) => {
  const runAs = GraphWorkflowScheduleModel.findById(Number(req.params.scheduleId))?.run_as_account_id ?? null
  if (runAs !== null && runAs === getRequesterAccountId(req)) return next()
  right(req, res, next)
}

/**
 * A schedule's runs act as the account that saved it, so only that account or an administrator may start one now
 * or switch the schedule back on. Schedules saved before accounts were recorded stay open. Responds 403 otherwise.
 */
export function ensureScheduleAccountOrRespond(req: Request, res: Response, schedule: GraphWorkflowScheduleRecord, error: string) {
  const runAs = schedule.run_as_account_id ?? null
  if (runAs === null || runAs === getRequesterAccountId(req) || isAdminRequest(req)) {
    return true
  }

  res.status(403).json({ success: false, error } as ModuleGraphResponse)
  return false
}

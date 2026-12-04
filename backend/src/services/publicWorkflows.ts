import { findGraphPublishBlockers } from '@conai/shared'
import { GraphExecutionModel } from '../models/GraphExecution'
import { GraphWorkflowModel } from '../models/GraphWorkflow'
import { WorkflowModel, normalizePublicQueueMaxCount, normalizePublicQueueRoleLimits } from '../models/Workflow'
import type { GraphWorkflowDocument, GraphWorkflowPublicPage, GraphWorkflowRecord } from '../types/moduleGraph'

/** ComfyUI and node workflows share one set of public addresses (/public/workflows/<slug>). */

export class PublicWorkflowSettingsError extends Error {
  constructor(message: string, readonly status: 400 | 409) {
    super(message)
    this.name = 'PublicWorkflowSettingsError'
  }
}

export function normalizePublicSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return normalized.length > 0 ? normalized : null
}

/** Whether another workflow of either kind already holds the address. */
export function isPublicSlugTaken(slug: string, except: { workflowId?: number; graphWorkflowId?: number } = {}) {
  return WorkflowModel.existsByPublicSlug(slug, except.workflowId) || GraphWorkflowModel.existsByPublicSlug(slug, except.graphWorkflowId)
}

export function isPublicWorkflowSlug(value: unknown): boolean {
  const slug = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return slug !== '' && (WorkflowModel.findPublicBySlug(slug) !== null || GraphWorkflowModel.findPublicBySlug(slug) !== null)
}

/** The public page settings a save asks for; undefined leaves the stored ones. */
export function readGraphPublicPage(body: Record<string, unknown>, id?: number): GraphWorkflowPublicPage | undefined {
  if (body.is_public_page === undefined) return undefined
  if (body.is_public_page !== true) return { is_public_page: false, public_slug: null, public_queue_max_count: null, public_queue_role_limits: null }
  const slug = normalizePublicSlug(body.public_slug)
  if (!slug) throw new PublicWorkflowSettingsError('공용 페이지 주소를 정해줘.', 400)
  if (isPublicSlugTaken(slug, { graphWorkflowId: id })) throw new PublicWorkflowSettingsError('이미 쓰는 공용 페이지 주소야.', 409)
  return {
    is_public_page: true,
    public_slug: slug,
    public_queue_max_count: normalizePublicQueueMaxCount(body.public_queue_max_count),
    public_queue_role_limits: normalizePublicQueueRoleLimits(body.public_queue_role_limits),
  }
}

/** A node workflow's per-role limit counts the account's own queued and running runs of it. */
export function graphRoleLimitInput(workflow: Pick<GraphWorkflowRecord, 'id' | 'public_queue_role_limits'>, accountId: number | null, accountType: string | null) {
  return {
    workflow,
    accountId,
    accountType,
    countActive: (id: number) => {
      const counts = GraphExecutionModel.countByWorkflow(workflow.id, id)
      return counts.queued_count + counts.running_count
    },
  }
}

/** Whoever runs a published workflow must not be able to pick where the server goes. */
export function assertGraphPublishable(graph: GraphWorkflowDocument | null) {
  const [blocker] = findGraphPublishBlockers(graph)
  if (!blocker) return
  throw new PublicWorkflowSettingsError(
    blocker.portKey === 'url'
      ? `실행 입력 '${blocker.label}'이(가) API 주소로 이어져서 공용으로 열 수 없어.`
      : `실행 입력 '${blocker.label}'이(가) 채팅방 선택으로 이어져서 공용으로 열 수 없어.`,
    400,
  )
}

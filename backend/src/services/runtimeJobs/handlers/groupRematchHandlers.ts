import { GroupModel } from '../../../models/Group'
import { AutoCollectionService } from '../../autoCollectionService'
import { AutoFolderGroupService } from '../../autoFolderGroupService'
import { QueryCacheService } from '../../QueryCacheService'
import { SystemMaintenanceLockService } from '../../systemMaintenanceLockService'
import { RuntimeJobRunner, type RuntimeJobContext } from '../runtimeJobRunner'

/**
 * 그룹 재매칭 잡.
 *
 * 서버 프로세스 안에서 실행하고 상태는 `runtime_jobs` 테이블에 둔다. 유지보수 잠금과 조회 캐시가
 * 프로세스 메모리에 있으므로, 같은 프로세스여야 잠금을 지키고 변경 뒤 캐시를 비울 수 있다.
 */

export interface GroupAutoCollectJobParams {
  groupId: number
}

export type AllAutoCollectJobParams = Record<string, never>
export type AutoFolderRebuildJobParams = Record<string, never>

interface GroupAutoCollectEntry {
  group_id: number
  group_name: string
  images_added: number
  images_removed: number
  execution_time: number
}

export interface AllAutoCollectJobResult {
  results: GroupAutoCollectEntry[]
  total_groups: number
  total_images_added: number
  total_images_removed: number
}

function parseGroupId(params: GroupAutoCollectJobParams): number {
  const groupId = Number(params?.groupId)
  if (!Number.isInteger(groupId) || groupId <= 0) {
    throw new Error(`Invalid group id: ${String(params?.groupId)}`)
  }

  return groupId
}

/** Give the starting request its turn, then hold until exclusive maintenance ends. Cancel and shutdown end the wait. */
async function waitForMaintenance(ctx: RuntimeJobContext<any>): Promise<void> {
  await ctx.yield()
  ctx.throwIfCancelled()
  if (!SystemMaintenanceLockService.isExclusiveActive()) {
    return
  }

  await Promise.race([
    SystemMaintenanceLockService.waitUntilUnlocked(),
    new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true })),
  ])
  ctx.throwIfCancelled()
}

/** Collect one group and drop the cached lists its membership changes made stale. */
async function collectGroup(groupId: number, ctx: RuntimeJobContext<any>) {
  await waitForMaintenance(ctx)

  // A cancelled or failed run may already have committed some pages.
  let changed = true
  try {
    const result = await AutoCollectionService.runAutoCollectionForGroup(groupId, ctx)
    changed = result.images_added > 0 || result.images_removed > 0
    return result
  } finally {
    if (changed) {
      QueryCacheService.invalidateImageCache(undefined, true)
    }
  }
}

/** Run auto-collection for one group. 진행률 해상도는 1단계뿐이라 total=1 로 고정한다. */
async function runGroupAutoCollect(ctx: RuntimeJobContext<GroupAutoCollectJobParams>) {
  const groupId = parseGroupId(ctx.params)
  ctx.flush({ total: 1, processed: 0, currentLabel: `group:${groupId}` })

  const result = await collectGroup(groupId, ctx)
  ctx.flush({ total: 1, processed: 1, succeeded: 1, currentLabel: result.group_name })
  return result
}

/** Run auto-collection for every auto-collect enabled group, one group at a time. */
async function runAllAutoCollect(ctx: RuntimeJobContext<AllAutoCollectJobParams>): Promise<AllAutoCollectJobResult> {
  const groups = GroupModel.findAutoCollectEnabled()
  const results: GroupAutoCollectEntry[] = []

  ctx.flush({
    total: groups.length,
    processed: 0,
    succeeded: 0,
    failed: 0,
    currentLabel: groups[0]?.name ?? null,
  })

  let succeeded = 0
  let failed = 0

  for (const group of groups) {
    ctx.throwIfCancelled()
    ctx.report({ currentLabel: group.name })

    try {
      const result = await collectGroup(group.id, ctx)
      results.push(result)
      succeeded++
    } catch (error) {
      ctx.throwIfCancelled()
      console.error(`Auto collection failed for group ${group.name} (${group.id}):`, error)
      ctx.recordError(`group:${group.id}`, error)
      results.push({
        group_id: group.id,
        group_name: group.name,
        images_added: 0,
        images_removed: 0,
        execution_time: 0,
      })
      failed++
    }

    ctx.report({
      processed: succeeded + failed,
      succeeded,
      failed,
      currentLabel: group.name,
    })
    await ctx.yield()
  }

  ctx.flush({ processed: succeeded + failed, succeeded, failed, currentLabel: null })

  return {
    results,
    total_groups: results.length,
    total_images_added: results.reduce((sum, item) => sum + item.images_added, 0),
    total_images_removed: results.reduce((sum, item) => sum + item.images_removed, 0),
  }
}

/** Rebuild every auto-folder group. 단일 서비스 호출이라 진행률은 0% 또는 100% 다(취소는 페이지 경계에서 받는다). */
async function runAutoFolderRebuild(ctx: RuntimeJobContext<AutoFolderRebuildJobParams>) {
  ctx.flush({ total: 1, processed: 0, currentLabel: 'auto-folder-rebuild' })
  await waitForMaintenance(ctx)

  const result = await AutoFolderGroupService.rebuildAllFolderGroups({
    yield: () => ctx.yield(),
    throwIfCancelled: () => ctx.throwIfCancelled(),
  })
  // Failure is returned, not thrown, and may follow committed pages.
  QueryCacheService.invalidateImageCache(undefined, true)
  if (!result.success) {
    throw new Error(result.error || 'Failed to rebuild auto-folder groups')
  }

  ctx.flush({ total: 1, processed: 1, succeeded: 1, currentLabel: null })
  return result
}

/** The one live auto-collect job of a group is found by this key (`GET /api/groups/:id/auto-collect`). */
export function groupAutoCollectSingletonKey(groupId: number | null | undefined): string {
  return `group-auto-collect:${groupId ?? 'unknown'}`
}

export function registerGroupRematchJobHandlers(): void {
  RuntimeJobRunner.register<GroupAutoCollectJobParams, unknown>({
    kind: 'group-auto-collect',
    // 그룹별 1개. 다른 그룹의 재매칭은 서로를 막지 않는다.
    singletonKey: (params) => groupAutoCollectSingletonKey(params?.groupId),
    handler: runGroupAutoCollect,
  })

  RuntimeJobRunner.register<AllAutoCollectJobParams, AllAutoCollectJobResult>({
    kind: 'all-auto-collect',
    singletonKey: () => 'all-auto-collect',
    handler: runAllAutoCollect,
  })

  RuntimeJobRunner.register<AutoFolderRebuildJobParams, unknown>({
    kind: 'auto-folder-rebuild',
    singletonKey: () => 'auto-folder-rebuild',
    handler: runAutoFolderRebuild,
  })
}

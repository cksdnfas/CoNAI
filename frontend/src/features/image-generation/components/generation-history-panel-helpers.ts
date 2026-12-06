import type { InfiniteData, QueryClient } from '@tanstack/react-query'
import type { ImageRecord } from '@/types/image'
import type { GenerationHistoryResponse } from '@/lib/api-image-generation-history'
import type { GenerationHistoryRecord } from '@/lib/api-image-generation-types'
import {
  canRetryHistoryQueueJob,
  getRetryableHistoryQueueJobId,
  isHistoryPostprocessPending,
  resolveHistoryDisplayStatus,
  resolveHistoryImageSource,
} from '../image-generation-shared'

export const GENERATION_HISTORY_PAGE_SIZE = 40
export const GENERATION_HISTORY_ACTIVE_REFRESH_MS = 3_000
export const GENERATION_HISTORY_POSTPROCESS_REFRESH_MS = 5_000
/**
 * SSE 가 live 여도 진행 중/후처리 대기 행이 남아 있는 동안 유지하는 워치독 리페치 간격.
 * 이벤트 전달은 보장이 없어서, 완료/ready 이벤트가 한 건이라도 유실되면 live 상태에서는
 * 복구 경로가 없다(폴링 전면 꺼짐). 첫 페이지만 재조회하므로 비용은 페이지 요청 1회/15초다.
 */
export const GENERATION_HISTORY_STREAM_WATCHDOG_REFRESH_MS = 15_000
export const GENERATION_HISTORY_REFRESH_WATCH_MS = 30_000

export function hasActiveGenerationHistory(records: GenerationHistoryResponse['records']) {
  return records.some((record) => {
    const displayStatus = resolveHistoryDisplayStatus(record)
    if (displayStatus === 'failed' || isHistoryPostprocessPending(record)) {
      return false
    }

    return displayStatus === 'pending' || displayStatus === 'processing'
  })
}

export function hasPostprocessPendingHistory(records: GenerationHistoryResponse['records']) {
  return records.some(isHistoryPostprocessPending)
}

export function getGenerationHistorySelectionId(record: GenerationHistoryResponse['records'][number]) {
  return `generation-history-${record.id}`
}

export function dedupeHistoryRecords(records: GenerationHistoryResponse['records']) {
  const seenIds = new Set<number>()
  return records.filter((record) => {
    if (seenIds.has(record.id)) {
      return false
    }

    seenIds.add(record.id)
    return true
  })
}

/**
 * Read one already-cached history page for a stored page param.
 *
 * QLIST-4: 활성 리프레시(폴링/SSE 무효화)는 로드된 전 페이지를 다시 읽는 대신 첫 페이지만
 * 서버에서 가져온다. 나머지 페이지는 이 함수가 캐시 사본을 그대로 돌려주므로 요청이 나가지 않는다.
 */
export function readCachedHistoryPage(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  pageParam: number,
): GenerationHistoryResponse | undefined {
  const cached = queryClient.getQueryData<InfiniteData<GenerationHistoryResponse, number>>(queryKey)
  if (!cached) {
    return undefined
  }

  const pageIndex = cached.pageParams.findIndex((param) => param === pageParam)
  return pageIndex >= 0 ? cached.pages[pageIndex] : undefined
}

/**
 * Decide whether cached later pages still line up after the first page was refetched.
 *
 * 첫 페이지의 경계(행 수 + 마지막 행 id)가 그대로면 뒤 페이지의 offset 의미도 그대로다.
 * 신규 행이 끼어들어 경계가 밀리면 캐시 재사용을 포기하고 전 페이지를 다시 읽어야 행이 사라지지 않는다.
 */
export function hasStableHistoryPageBoundary(
  previousFirstPage: GenerationHistoryResponse | undefined,
  nextFirstPage: GenerationHistoryResponse,
) {
  if (!previousFirstPage) {
    return false
  }

  if (previousFirstPage.records.length !== nextFirstPage.records.length) {
    return false
  }

  const previousLastId = previousFirstPage.records[previousFirstPage.records.length - 1]?.id ?? null
  const nextLastId = nextFirstPage.records[nextFirstPage.records.length - 1]?.id ?? null
  return previousLastId === nextLastId
}

export type HistoryRecordStatusSummary = {
  inFlight: number
  cleanupFailed: number
}

/** Summarize loaded rows for UI state only (badges/enabled flags); never render these as totals. */
export function getHistoryRecordStatusSummary(records: GenerationHistoryResponse['records']): HistoryRecordStatusSummary {
  const summary: HistoryRecordStatusSummary = {
    inFlight: 0,
    cleanupFailed: 0,
  }

  for (const record of records) {
    const displayStatus = resolveHistoryDisplayStatus(record)
    // 실패 정리 대상은 화면에서 실패로 보이는 행과 같은 규칙이다(백엔드 findDisplayFailedIds 와 짝).
    if (displayStatus === 'failed') {
      summary.cleanupFailed += 1
    } else if (displayStatus === 'pending' || displayStatus === 'processing') {
      summary.inFlight += 1
    }
  }

  return summary
}

export function getHistoryMediaVersion(record: GenerationHistoryResponse['records'][number]) {
  return [
    record.actual_composite_hash ?? record.composite_hash ?? '',
    record.result_file_status ?? '',
    record.actual_width ?? record.width ?? '',
    record.actual_height ?? record.height ?? '',
    resolveHistoryDisplayStatus(record),
  ].join(':')
}

/**
 * One ImageRecord per history record object. Query refreshes keep unchanged records by reference (structural sharing),
 * so reusing their mapped object lets memoized list cells skip re-rendering; a changed record maps anew.
 */
const mappedHistoryImages = new WeakMap<GenerationHistoryResponse['records'][number], ImageRecord>()

export function mapHistoryRecordToImageRecord(record: GenerationHistoryResponse['records'][number]): ImageRecord {
  let image = mappedHistoryImages.get(record)
  if (!image) {
    image = buildHistoryImageRecord(record)
    mappedHistoryImages.set(record, image)
  }
  return image
}

function buildHistoryImageRecord(record: GenerationHistoryResponse['records'][number]): ImageRecord {
  const imageSource = resolveHistoryImageSource(record)
  const displayStatus = resolveHistoryDisplayStatus(record)
  const hasLinkedImage = Boolean(record.actual_composite_hash)
  const historyMediaBaseUrl = `/api/generation-history/${record.id}`
  const historyMediaVersion = encodeURIComponent(getHistoryMediaVersion(record))
  const audio = (record.audio_results ?? []).map((result) => ({
    id: result.id,
    name: result.name,
    fileHash: result.file_hash,
    duration: result.duration,
    groupId: result.group_id,
    src: `${historyMediaBaseUrl}/audio/${encodeURIComponent(result.id)}`,
  }))

  return {
    id: `generation-history-${record.id}`,
    composite_hash: hasLinkedImage ? imageSource.compositeHash : null,
    original_file_path: record.actual_file_name ?? (hasLinkedImage ? null : audio[0]?.name ?? null),
    thumbnail_url: hasLinkedImage ? `${historyMediaBaseUrl}/thumbnail?v=${historyMediaVersion}` : null,
    image_url: hasLinkedImage ? `${historyMediaBaseUrl}/file?v=${historyMediaVersion}` : null,
    detail_url: hasLinkedImage ? `${historyMediaBaseUrl}/image` : null,
    detail_scope_key: `generation-history:${record.id}`,
    generation_history_id: record.id,
    graph_execution_id: record.graph_execution_id ?? null,
    postprocess_status: record.postprocess_status,
    mime_type: record.actual_mime_type ?? (!hasLinkedImage && audio.length ? record.audio_results?.[0]?.mime_type ?? 'audio/*' : null),
    audio: audio.length ? audio : null,
    refmod_name: hasLinkedImage ? null : record.refmod_name ?? null,
    width: record.actual_width ?? null,
    height: record.actual_height ?? null,
    rating_score: record.rating_score ?? null,
    is_processing: displayStatus === 'pending' || displayStatus === 'processing',
    preview_status: displayStatus === 'failed'
      ? 'failed'
      : displayStatus === 'pending' || displayStatus === 'processing'
        ? 'processing'
        : undefined,
  }
}

/** "Load these settings" fills a provider form; a module-graph result has none (copying its prompt still works). */
export function canLoadHistorySettings(record: { graph_execution_id?: number | null } | null | undefined) {
  return record?.graph_execution_id == null
}

export function isHistoryRecordDownloadReady(record: GenerationHistoryResponse['records'][number]) {
  return resolveHistoryDisplayStatus(record) === 'completed' && Boolean(record.actual_composite_hash)
}

export function collectRetryableHistoryRecords(records: readonly GenerationHistoryRecord[]) {
  return records.filter(canRetryHistoryQueueJob)
}

export function getRetryableHistoryQueueJobIds(records: readonly GenerationHistoryRecord[]) {
  return records
    .map(getRetryableHistoryQueueJobId)
    .filter((queueJobId): queueJobId is number => queueJobId !== null)
}

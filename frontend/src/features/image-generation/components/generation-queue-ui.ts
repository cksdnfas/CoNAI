import type { TranslationInput, TranslationParams } from '@/i18n'
import type { GenerationQueueJobRecord } from '@/lib/api-image-generation-types'

type Translate = (input: TranslationInput, params?: TranslationParams) => string
type FormatNumber = (value: number) => string

type GenerationQueueHeaderQuerySnapshot<TRecord = GenerationQueueJobRecord> = {
  records?: readonly TRecord[] | null
  /** Server-side total; the list itself is capped, so badges must not use `records.length`. */
  total?: number
  isPending: boolean
  isError: boolean
  error?: unknown
}
type GenerationQueueHeaderRefreshTarget = 'globalQueue' | 'filteredQueue' | 'reservationSchedules' | 'reservationWorkflows'

export function getGenerationQueueHeaderQuerySnapshot<TRecord>({
  isFilteredQueueView,
  globalQueue,
  filteredQueue,
}: {
  isFilteredQueueView: boolean
  globalQueue: GenerationQueueHeaderQuerySnapshot<TRecord>
  filteredQueue: GenerationQueueHeaderQuerySnapshot<TRecord>
}) {
  return isFilteredQueueView ? filteredQueue : globalQueue
}

export function shouldEnableFilteredQueueHeaderQuery({
  canViewQueue,
  isFilteredQueueView,
  isOpen,
}: {
  /** 큐 목록 REST 는 인증만 요구하므로 페이지 권한이 아니라 세션 기준이다. */
  canViewQueue: boolean
  isFilteredQueueView: boolean
  isOpen: boolean
}) {
  // The filtered queue is popup-only; keep the global active query as the only closed-header poller.
  return canViewQueue && isFilteredQueueView && isOpen
}

export function getGenerationQueueHeaderRefreshTargets({
  activeTab,
  isFilteredQueueQueryEnabled,
}: {
  activeTab: 'jobs' | 'reservations'
  isFilteredQueueQueryEnabled: boolean
}): GenerationQueueHeaderRefreshTarget[] {
  const targets: GenerationQueueHeaderRefreshTarget[] = ['globalQueue']

  if (isFilteredQueueQueryEnabled) {
    targets.push('filteredQueue')
  }

  if (activeTab === 'reservations') {
    targets.push('reservationSchedules', 'reservationWorkflows')
  }

  return targets
}

const TERMINAL_QUEUE_STATUSES: GenerationQueueJobRecord['status'][] = ['completed', 'failed', 'cancelled']

/**
 * CR-3: 취소는 재요청 가능하다.
 * `queued` 는 라우트가 즉시 확정하므로 재시도 대상이 아니고, 아직 확정되지 않은
 * `dispatching`/`running` 만 "취소 재시도" 로 남는다.
 */
export function canRetryGenerationQueueCancellation(record: GenerationQueueJobRecord) {
  return record.cancel_requested > 0
    && !TERMINAL_QUEUE_STATUSES.includes(record.status)
    && record.status !== 'queued'
}

/** 취소가 확정됐는데도 업스트림 정리가 끝나지 않은 잡인지 판별한다. */
export function hasUnresolvedGenerationQueueUpstreamWork(record: GenerationQueueJobRecord) {
  return record.provider_submit_state === 'orphan_suspected'
    || record.provider_submit_state === 'orphan_unresolved'
    || record.provider_submit_state === 'cancel_unsupported'
}

/** Render the shared localized status label for queue rows and widgets. */
export function getGenerationQueueStatusLabel(record: GenerationQueueJobRecord, t: Translate) {
  if (record.cancel_requested > 0 && record.status === 'completed') {
    return t('image-generation.components.generation.queue.ui.completed.after.cancel.request')
  }

  if (record.cancel_requested > 0 && record.status === 'failed') {
    return t('image-generation.components.generation.queue.ui.failed.after.cancel.request')
  }

  // 취소는 됐지만 상류 작업이 남아 있을 수 있는 잡은 일반 취소와 구분해서 보여 준다.
  if (record.status === 'cancelled' && hasUnresolvedGenerationQueueUpstreamWork(record)) {
    return t({ ko: '취소됨 (업스트림 정리 중)', en: 'Cancelled (cleaning up upstream)' })
  }

  switch (record.status) {
    case 'queued':
      return t('image-generation.components.generation.queue.ui.queued')
    case 'dispatching':
      return t('image-generation.components.generation.queue.ui.submitting')
    case 'running':
      return t('image-generation.components.generation.queue.ui.running')
    case 'completed':
      return t('image-generation.components.generation.queue.ui.completed')
    case 'failed':
      return t('image-generation.components.generation.queue.ui.failed')
    case 'cancelled':
      return t('image-generation.components.generation.queue.ui.canceled')
    default:
      return record.status
  }
}

/** Convert raw ETA seconds into a short Korean duration label. */
function formatGenerationQueueEtaSeconds(value: number | null | undefined, t: Translate, formatNumber: FormatNumber) {
  if (value === undefined || value === null || value < 0) {
    return null
  }

  if (value < 60) {
    return t('image-generation.components.generation.queue.ui.values', { seconds: formatNumber(Math.max(1, Math.round(value))) })
  }

  const minutes = Math.round(value / 60)
  if (minutes < 60) {
    return t('image-generation.components.generation.queue.ui.valuemin', { minutes: formatNumber(minutes) })
  }

  const hours = Math.floor(minutes / 60)
  const remainMinutes = minutes % 60
  return remainMinutes > 0
    ? t('image-generation.components.generation.queue.ui.valuetime.valuemin', { hours: formatNumber(hours), minutes: formatNumber(remainMinutes) })
    : t('image-generation.components.generation.queue.ui.valuetime', { hours: formatNumber(hours) })
}

function formatGenerationQueueElapsedSeconds(value: number, t: Translate, formatNumber: FormatNumber) {
  if (!Number.isFinite(value) || value < 0) {
    return null
  }

  if (value < 60) {
    return t('image-generation.components.generation.queue.ui.values', { seconds: formatNumber(Math.max(1, Math.round(value))) })
  }

  const minutes = Math.floor(value / 60)
  if (minutes < 60) {
    return t('image-generation.components.generation.queue.ui.valuemin', { minutes: formatNumber(Math.max(1, minutes)) })
  }

  const hours = Math.floor(minutes / 60)
  const remainMinutes = minutes % 60
  return remainMinutes > 0
    ? t('image-generation.components.generation.queue.ui.valuetime.valuemin', { hours: formatNumber(hours), minutes: formatNumber(remainMinutes) })
    : t('image-generation.components.generation.queue.ui.valuetime', { hours: formatNumber(hours) })
}

function parseQueueTimestampMs(value?: string | null) {
  if (!value) {
    return null
  }

  const timestamp = new Date(value).getTime()
  return Number.isFinite(timestamp) ? timestamp : null
}

function formatQueueStartClock(value: string | null | undefined, locale: string) {
  if (!value) {
    return null
  }

  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return null
  }

  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

/** Render the short workflow label for one queue entry. */
export function getGenerationQueueWorkflowLabel(record: GenerationQueueJobRecord, t: Translate) {
  if (record.workflow_name && record.workflow_name.trim().length > 0) {
    return record.workflow_name.trim()
  }

  if (record.service_type === 'novelai') {
    return t('image-generation.components.generation.queue.ui.nai.generation.job')
  }

  if (record.service_type === 'codex') {
    return t('image-generation.components.generation.queue.ui.codex.job.value', { id: record.id })
  }

  if (record.service_type === 'image_api') {
    return t({ ko: 'API 작업 #{id}', en: 'API job #{id}' }, { id: record.id })
  }

  return t('image-generation.components.generation.queue.ui.comfyui.job.value', { id: record.id })
}

/** Render the creator label for one queue entry. */
export function getGenerationQueueRequesterLabel(record: GenerationQueueJobRecord, t: Translate) {
  if (record.requested_by_username && record.requested_by_username.trim().length > 0) {
    return record.requested_by_username.trim()
  }

  if (record.requested_by_account_type === 'admin') {
    return t('image-generation.components.generation.queue.ui.admin')
  }

  if (record.requested_by_account_id != null) {
    return t('image-generation.components.generation.queue.ui.account.value', { id: record.requested_by_account_id })
  }

  return t('image-generation.components.generation.queue.ui.unknown')
}

export function hasGenerationQueueLiveProgress(record: GenerationQueueJobRecord) {
  return record.status === 'running'
    && record.service_type === 'comfyui'
    && record.live_progress?.source === 'comfyui_ws'
}

/** Render only the current trusted node/step detail, keeping the queue card compact. */
export function getGenerationQueueProgressStageLabel(record: GenerationQueueJobRecord, t: Translate, formatNumber: FormatNumber) {
  if (record.status !== 'running') {
    return null
  }

  const progress = hasGenerationQueueLiveProgress(record) ? record.live_progress : null
  if (!progress) {
    if (isGenerationQueueOverrunningEstimate(record)) {
      return t({ ko: '예상 시간 초과 · 진행 중', en: 'Past estimate · still running' })
    }

    return getGenerationQueueProgressPercent(record) != null
      ? t({ ko: '예상 진행률', en: 'Estimated progress' })
      : t({ ko: '진행 중', en: 'In progress' })
  }

  if (progress.phase === 'preparing') {
    return t({ ko: '실행 준비 중', en: 'Preparing' })
  }

  if (progress.phase === 'finalizing') {
    return t({ ko: '후처리 중', en: 'Finalizing' })
  }

  const nodeLabel = progress.node_label?.trim() || null
  const hasSteps = progress.value != null && Number.isFinite(progress.value)
    && progress.max != null && Number.isFinite(progress.max) && progress.max > 0
  const stepLabel = hasSteps
    ? t({ ko: '{value} / {max} 스텝', en: '{value} / {max} steps' }, {
      value: formatNumber(Math.round(progress.value as number)),
      max: formatNumber(Math.round(progress.max as number)),
    })
    : null

  return [nodeLabel, stepLabel].filter(Boolean).join(' · ')
    || t({ ko: '실행 중', en: 'Running' })
}

/**
 * Render the "~N left" label for a running job, or null when there is no usable estimate.
 * Counts down from `started_at` + median duration so it stays current between queue refreshes;
 * falls back to the server snapshot (`estimated_total_seconds`) when the start time is unknown.
 */
export function getGenerationQueueRemainingLabel(record: GenerationQueueJobRecord, t: Translate, formatNumber: FormatNumber, nowMs = Date.now()) {
  if (record.status !== 'running' || isGenerationQueueOverrunningEstimate(record, nowMs)) {
    return null
  }

  const durationSeconds = record.estimated_duration_seconds
  const startedAtMs = parseQueueTimestampMs(record.started_at)
  const remainingSeconds = durationSeconds != null && durationSeconds > 0 && startedAtMs != null
    ? durationSeconds - Math.max(0, (nowMs - startedAtMs) / 1000)
    : record.estimated_total_seconds
  if (remainingSeconds == null || remainingSeconds <= 0) {
    return null
  }

  const remainingLabel = formatGenerationQueueEtaSeconds(remainingSeconds, t, formatNumber)
  return remainingLabel ? t({ ko: '약 {remainingLabel} 남음', en: '~{remainingLabel} left' }, { remainingLabel }) : null
}

/** Render the queue lane and position so operators can see where a job is waiting. */
export function getGenerationQueueLaneLabel(record: GenerationQueueJobRecord, t: Translate, formatNumber: FormatNumber) {
  const position = record.queue_position
  if (position === undefined || position === null || position <= 0) {
    return null
  }

  const positionLabel = t({ ko: '큐 {position}', en: 'Queue {position}' }, { position: formatNumber(position) })

  if (record.queue_position_scope === 'server' && record.queue_position_server_id != null) {
    return t({ ko: '서버 {serverId} · {positionLabel}', en: 'Server {serverId} · {positionLabel}' }, {
      serverId: formatNumber(record.queue_position_server_id),
      positionLabel,
    })
  }

  if (record.queue_position_scope === 'tag' && record.queue_position_server_tag) {
    return t({ ko: '#{serverTag} · {positionLabel}', en: '#{serverTag} · {positionLabel}' }, {
      serverTag: record.queue_position_server_tag,
      positionLabel,
    })
  }

  if (record.queue_position_scope === 'auto') {
    return t({ ko: '자동 · {positionLabel}', en: 'Auto · {positionLabel}' }, { positionLabel })
  }

  return positionLabel
}

/** Render queued wait time separately from total remaining time. */
export function getGenerationQueueWaitLabel(record: GenerationQueueJobRecord, t: Translate, formatNumber: FormatNumber) {
  if (record.status === 'running') {
    return null
  }

  const waitLabel = formatGenerationQueueEtaSeconds(record.estimated_wait_seconds, t, formatNumber)
  if (!waitLabel) {
    return null
  }

  return record.estimated_wait_seconds === 0
    ? t({ ko: '곧 시작', en: 'Starts soon' })
    : t({ ko: '대기 {waitLabel}', en: 'Wait {waitLabel}' }, { waitLabel })
}

/** Render the estimated start clock so throttled queued jobs do not look stalled. */
export function getGenerationQueueStartLabel(record: GenerationQueueJobRecord, t: Translate, locale: string) {
  if (record.status === 'running') {
    return null
  }

  const startClock = formatQueueStartClock(record.estimated_start_at, locale)
  if (!startClock) {
    return null
  }

  return t({ ko: '시작 {startClock}', en: 'Start {startClock}' }, { startClock })
}

/** Render the median duration estimate that backs queue wait/remaining labels. */
export function getGenerationQueueDurationLabel(record: GenerationQueueJobRecord, t: Translate, formatNumber: FormatNumber) {
  const durationLabel = formatGenerationQueueEtaSeconds(record.estimated_duration_seconds, t, formatNumber)
  if (!durationLabel) {
    return null
  }

  return t({ ko: '예상 {durationLabel}', en: 'Estimate {durationLabel}' }, { durationLabel })
}

/** Render active job age beside the compact queue timestamp. */
export function getGenerationQueueElapsedLabel(record: GenerationQueueJobRecord, t: Translate, formatNumber: FormatNumber, nowMs = Date.now()) {
  const anchorValue = record.status === 'running' ? record.started_at : record.queued_at
  const anchorMs = parseQueueTimestampMs(anchorValue)
  if (anchorMs == null || anchorMs > nowMs) {
    return null
  }

  const elapsedLabel = formatGenerationQueueElapsedSeconds((nowMs - anchorMs) / 1000, t, formatNumber)
  if (!elapsedLabel) {
    return null
  }

  if (record.status === 'running') {
    return t({ ko: '실행 {elapsedLabel}', en: 'Running {elapsedLabel}' }, { elapsedLabel })
  }

  if (record.status === 'dispatching') {
    return t({ ko: '전송 {elapsedLabel}', en: 'Dispatching {elapsedLabel}' }, { elapsedLabel })
  }

  return t({ ko: '대기 {elapsedLabel}', en: 'Queued {elapsedLabel}' }, { elapsedLabel })
}

/** Render progress only for jobs that actually started upstream execution. */
export function getGenerationQueueProgressPercent(record: GenerationQueueJobRecord, nowMs = Date.now()) {
  if (record.status !== 'running') {
    return null
  }

  if (hasGenerationQueueLiveProgress(record)) {
    const livePercent = record.live_progress?.percent
    return livePercent != null && Number.isFinite(livePercent)
      ? Math.max(0, Math.min(100, Math.round(livePercent)))
      : null
  }

  // 쓸 만한 예상치가 없거나 예상 시간을 넘긴 작업은 가짜 퍼센트 대신 indeterminate 로 둔다.
  const durationSeconds = record.estimated_duration_seconds
  if (durationSeconds == null || durationSeconds <= 0 || isGenerationQueueOverrunningEstimate(record, nowMs)) {
    return null
  }

  const startedAtMs = parseQueueTimestampMs(record.started_at)
  const elapsedSeconds = startedAtMs == null ? 0 : Math.max(0, (nowMs - startedAtMs) / 1000)
  const percent = Math.round((elapsedSeconds / durationSeconds) * 100)
  return Math.max(0, Math.min(percent, 99))
}

/** Estimated (non-live) running jobs that already passed their duration estimate. */
export function isGenerationQueueOverrunningEstimate(record: GenerationQueueJobRecord, nowMs = Date.now()) {
  if (record.status !== 'running' || hasGenerationQueueLiveProgress(record)) {
    return false
  }

  const durationSeconds = record.estimated_duration_seconds
  if (durationSeconds == null || durationSeconds <= 0) {
    return false
  }

  if (record.estimated_total_seconds != null && record.estimated_total_seconds <= 0) {
    return true
  }

  const startedAtMs = parseQueueTimestampMs(record.started_at)
  return startedAtMs != null && (nowMs - startedAtMs) / 1000 >= durationSeconds
}

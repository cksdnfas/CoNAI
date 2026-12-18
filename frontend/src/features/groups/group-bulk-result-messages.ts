import type { TranslationInput, TranslationParams } from '@/i18n'
import type { GroupBulkAddResult, GroupBulkMoveResult, GroupBulkRemoveResult } from '@/types/group'

type Translate = (input: TranslationInput, params?: TranslationParams) => string
type FormatNumber = (value: number) => string

interface GroupBulkResultNotice {
  message: string
  tone: 'info' | 'error'
}

function withDetails(head: string, details: string[]) {
  return details.length > 0 ? `${head} (${details.join(', ')})` : head
}

/** Build a localized notice from bulk-add counts instead of showing the backend's English summary. */
export function formatGroupBulkAddNotice(result: GroupBulkAddResult, t: Translate, formatNumber: FormatNumber): GroupBulkResultNotice {
  const failedCount = result.errors?.length ?? 0
  const head = result.added_count > 0
    ? t({ ko: '{count}개 추가', en: 'Added {count}' }, { count: formatNumber(result.added_count) })
    : t({ ko: '새로 추가된 이미지 없음', en: 'No new images added' })
  const details: string[] = []

  if (result.converted_count > 0) {
    details.push(t(
      { ko: '{count}개는 자동 수집에서 직접 추가로 전환', en: '{count} switched from auto-collected to added' },
      { count: formatNumber(result.converted_count) },
    ))
  }

  if (result.skipped_count > 0) {
    details.push(t({ ko: '{count}개는 이미 그룹에 있음', en: '{count} already in the group' }, { count: formatNumber(result.skipped_count) }))
  }

  if (failedCount > 0) {
    details.push(t({ ko: '{count}개 실패', en: '{count} failed' }, { count: formatNumber(failedCount) }))
  }

  const changedCount = result.added_count + result.converted_count
  return {
    message: withDetails(head, details),
    tone: failedCount > 0 && changedCount === 0 ? 'error' : 'info',
  }
}

export function formatGroupBulkMoveNotice(result: GroupBulkMoveResult, t: Translate, formatNumber: FormatNumber): GroupBulkResultNotice {
  const failedCount = result.errors?.length ?? 0
  const head = result.moved_count > 0
    ? t({ ko: '{count}개 이동', en: 'Moved {count}' }, { count: formatNumber(result.moved_count) })
    : t({ ko: '이동된 이미지 없음', en: 'No images moved' })
  const details: string[] = []
  if (result.converted_count > 0) {
    details.push(t({ ko: '{count}개 수동으로 전환', en: '{count} switched to manual' }, { count: formatNumber(result.converted_count) }))
  }
  if (result.skipped_count > 0) {
    details.push(t({ ko: '{count}개 건너뜀', en: '{count} skipped' }, { count: formatNumber(result.skipped_count) }))
  }
  if (failedCount > 0) {
    details.push(t({ ko: '{count}개 실패', en: '{count} failed' }, { count: formatNumber(failedCount) }))
  }
  const warning = result.auto_removed_count > 0
    ? t({ ko: '자동수집 {count}개 포함 · 다음 자동수집 시 다시 들어올 수 있어', en: 'Includes {count} auto-collected memberships · Auto-collect may add them back' }, { count: formatNumber(result.auto_removed_count) })
    : null
  return {
    message: [withDetails(head, details), warning].filter(Boolean).join(' · '),
    tone: failedCount > 0 && result.moved_count === 0 ? 'error' : 'info',
  }
}

/**
 * Build a localized notice from bulk-remove counts.
 *
 * The server removes the image from this group and all its subgroups; skipped ones were in none of them.
 */
export function formatGroupBulkRemoveNotice(result: GroupBulkRemoveResult, t: Translate, formatNumber: FormatNumber): GroupBulkResultNotice {
  const failedCount = result.errors?.length ?? 0
  const head = result.removed_count > 0
    ? t({ ko: '{count}개 제거', en: 'Removed {count}' }, { count: formatNumber(result.removed_count) })
    : t({ ko: '제거된 이미지 없음', en: 'No images removed' })
  const details: string[] = []

  if (result.skipped_count > 0) {
    details.push(t(
      { ko: '{count}개는 이미 그룹에 없음', en: '{count} not in the group' },
      { count: formatNumber(result.skipped_count) },
    ))
  }

  if (failedCount > 0) {
    details.push(t({ ko: '{count}개 실패', en: '{count} failed' }, { count: formatNumber(failedCount) }))
  }

  return {
    message: withDetails(head, details),
    tone: failedCount > 0 && result.removed_count === 0 ? 'error' : 'info',
  }
}

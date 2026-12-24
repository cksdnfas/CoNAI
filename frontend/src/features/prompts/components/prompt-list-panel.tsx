import type { RefObject } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { IconButton } from '@/components/ui/icon-button'
import { Skeleton } from '@/components/ui/skeleton'
import type { PromptCollectionItem } from '@/types/prompt'
import { useI18n } from '@/i18n'
import { resolvePromptListProgress } from '../prompt-list-progress'
import { PromptListItem } from './prompt-list-item'

interface PromptListPanelProps {
  items: PromptCollectionItem[]
  selectedPromptIdSet: ReadonlySet<number>
  isLoading: boolean
  isError: boolean
  errorMessage?: string | null
  isDraggingSelection?: boolean
  totalPages?: number
  page?: number
  limit?: number
  total?: number
  promptListRef: RefObject<HTMLDivElement | null>
  onPageChange: (page: number) => void
  onTogglePromptSelection: (promptId: number, checked: boolean) => void
  activePrompt?: { prompt: string; type: PromptCollectionItem['type'] } | null
  onAssignPrompt: (item: PromptCollectionItem) => void
  onDeletePrompt: (item: PromptCollectionItem) => void
  /** Left out without the generation page. */
  onUseInGeneration?: (item: PromptCollectionItem) => void
  onActivatePrompt: (item: PromptCollectionItem) => void
  isLockedPromptItem: (item: PromptCollectionItem) => boolean
  canDeletePromptItem: (item: PromptCollectionItem) => boolean
  getGroupName?: (item: PromptCollectionItem) => string | null | undefined
}

export function PromptListPanel({
  items,
  selectedPromptIdSet,
  isLoading,
  isError,
  errorMessage,
  isDraggingSelection = false,
  totalPages = 0,
  page = 1,
  limit = 40,
  total = 0,
  promptListRef,
  onPageChange,
  onTogglePromptSelection,
  activePrompt,
  onAssignPrompt,
  onDeletePrompt,
  onUseInGeneration,
  onActivatePrompt,
  isLockedPromptItem,
  canDeletePromptItem,
  getGroupName,
}: PromptListPanelProps) {
  const { t, formatNumber } = useI18n()
  const progress = resolvePromptListProgress({ page, pageSize: limit, visibleCount: items.length, totalCount: total })
  const progressLabel = progress.visibleCount > 0
    ? t(
      { ko: '표시 {start}-{end} / 전체 {total}', en: 'showing {start}-{end} / {total}' },
      {
        start: formatNumber(progress.start),
        end: formatNumber(progress.end),
        total: formatNumber(progress.totalCount),
      },
    )
    : t({ ko: '전체 {total}', en: 'total {total}' }, { total: formatNumber(progress.totalCount) })

  return (
    <section>
      {isError ? (
        <Alert variant="destructive" className="mb-4">
          <AlertTitle>{t('prompts.components.prompt.list.panel.failed.to.load.prompts')}</AlertTitle>
          <AlertDescription>{errorMessage ?? t('prompts.components.prompt.list.panel.an.unknown.error.occurred')}</AlertDescription>
        </Alert>
      ) : null}

      {!isLoading && items.length === 0 ? (
        <EmptyState size="compact" title={t('prompts.components.prompt.list.panel.no.items')} />
      ) : null}

      <div ref={promptListRef} className={isDraggingSelection ? 'select-none' : undefined}>
        {isLoading || items.length > 0 ? (
          <div className="flex h-8 items-center gap-3 border-b border-line px-2 text-xs text-muted-foreground/75">
            <span className="w-4 shrink-0" />
            <span className="flex-1">{t({ ko: '프롬프트', en: 'Prompt' })}</span>
            <span className="min-w-10 text-right">{t({ ko: '사용', en: 'Uses' })}</span>
          </div>
        ) : null}

        {isLoading
          ? Array.from({ length: 10 }).map((_, index) => (
            <div key={index} className="flex min-h-11 items-center border-b border-line px-2 last:border-b-0">
              <Skeleton radius="sm" className="h-4 w-full max-w-md" />
            </div>
          ))
          : null}

        {!isLoading && items.length > 0
          ? items.map((item) => {
            const isLocked = isLockedPromptItem(item)
            return (
              <PromptListItem
                key={`${item.type}-${item.id}`}
                item={item}
                groupName={getGroupName?.(item)}
                selected={selectedPromptIdSet.has(item.id)}
                active={activePrompt?.type === item.type && activePrompt?.prompt === item.prompt}
                canAssign={!isLocked}
                canDelete={canDeletePromptItem(item)}
                onToggleSelect={(checked) => onTogglePromptSelection(item.id, checked)}
                onAssignGroup={() => onAssignPrompt(item)}
                onDelete={() => onDeletePrompt(item)}
                onUseInGeneration={onUseInGeneration && (() => onUseInGeneration(item))}
                onActivate={() => onActivatePrompt(item)}
              />
            )
          })
          : null}
      </div>

      {totalPages > 0 ? (
        <div className="flex items-center justify-between gap-3 pt-4 text-xs text-muted-foreground">
          <span>
            {t(
              { ko: '페이지 {page} / {totalPages} · {progress}', en: 'page {page} / {totalPages} · {progress}' },
              { page, totalPages, progress: progressLabel },
            )}
          </span>
          <div className="flex gap-1">
            <IconButton size="icon-sm" variant="ghost" disabled={page <= 1} onClick={() => onPageChange(Math.max(1, page - 1))} label={t({ ko: '이전', en: 'Previous' })}>
              <ChevronLeft />
            </IconButton>
            <IconButton size="icon-sm" variant="ghost" disabled={page >= totalPages} onClick={() => onPageChange(page + 1)} label={t({ ko: '다음', en: 'Next' })}>
              <ChevronRight />
            </IconButton>
          </div>
        </div>
      ) : null}
    </section>
  )
}

import { Bot, ChevronLeft, Download, FolderInput, FolderPlus, MousePointer2, Pencil, Play, Trash2 } from 'lucide-react'
import { PageToolbar } from '@/components/common/page-toolbar'
import { PathBreadcrumbs } from '@/components/common/path-breadcrumbs'
import { ActionMenuButton } from '@/components/ui/action-menu'
import { Chip } from '@/components/ui/chip'
import { CountSummary } from '@/components/ui/count-summary'
import { IconButton } from '@/components/ui/icon-button'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { COUNT_UNITS, type CountState } from '@/lib/count-display'
import type { GroupBreadcrumbItem } from '@/types/group'
import type { DropTarget } from '@/lib/use-drop-target'
import { GROUP_IMAGE_DROP_LABELS, type GroupImageDropPreference } from '../group-image-drop-preference'
import { GROUP_ROOT_DROP_ID } from '../use-group-dnd'
import { GroupColorDot } from './group-color-dot'

interface GroupViewHeaderProps {
  name: string
  color?: string | null
  /** Root-to-current path; the last item is the current group. */
  pathItems: GroupBreadcrumbItem[]
  rootLabel: string
  countState: CountState
  isCustomSource: boolean
  canEdit: boolean
  dropTarget?: DropTarget
  imageDropPreference: GroupImageDropPreference
  onEditImageDropPreference: () => void
  /** The account may delete groups (the delete right). */
  canDelete?: boolean
  autoCollect?: { enabled: boolean; conditionCount: number }
  compact?: boolean
  isAutoCollectPending?: boolean
  isDownloadPending?: boolean
  isDeletePending?: boolean
  onOpenRoot: () => void
  onOpenGroup: (groupId: number) => void
  onRunAutoCollect: () => void
  onCreateSubgroup: () => void
  onEdit: () => void
  onDownload: () => void
  onMove: () => void
  onDelete: () => void
}

/**
 * The open group's toolbar row (PageToolbar): path, colour + name, count, auto-collect state, and icon actions.
 * Narrow screens swap the path for a back button; PageToolbar adds the tree (sidebar) toggle itself.
 */
export function GroupViewHeader({
  name,
  color,
  pathItems,
  rootLabel,
  countState,
  isCustomSource,
  canEdit,
  dropTarget,
  imageDropPreference,
  onEditImageDropPreference,
  canDelete = false,
  autoCollect,
  compact = false,
  isAutoCollectPending = false,
  isDownloadPending = false,
  isDeletePending = false,
  onOpenRoot,
  onOpenGroup,
  onRunAutoCollect,
  onCreateSubgroup,
  onEdit,
  onDownload,
  onMove,
  onDelete,
}: GroupViewHeaderProps) {
  const { t, formatNumber } = useI18n()
  const ancestors = pathItems.slice(0, -1)
  const parentItem = ancestors.at(-1)
  const autoCollectLabel = autoCollect?.enabled
    ? t({ ko: '자동수집 켜짐 · 조건 {count}개', en: 'Auto-collect on · {count} conditions' }, { count: formatNumber(autoCollect.conditionCount) })
    : t({ ko: '자동수집 꺼짐', en: 'Auto-collect off' })

  const countChip = (
    <Chip tone="muted" className="tabular-nums">
      <CountSummary {...countState} unit={COUNT_UNITS.images} />
    </Chip>
  )

  const autoCollectChip = isCustomSource && autoCollect ? (
    <Tip content={autoCollectLabel}>
      <span tabIndex={0} aria-label={autoCollectLabel} className="outline-none focus-visible:ring-2 focus-visible:ring-ring/40">
        <Chip tone={autoCollect.enabled ? 'primary' : 'muted'}>
          <Bot />
          {autoCollect.enabled ? formatNumber(autoCollect.conditionCount) : null}
        </Chip>
      </span>
    </Tip>
  ) : null

  const actions = (
    <div className="flex items-center gap-0.5">
      {isCustomSource ? (
        <>
          <IconButton
            label={isAutoCollectPending ? t('groups.components.group.detail.header.card.auto.collecting') : t('groups.components.group.detail.header.card.run.auto.collect')}
            variant="ghost"
            size="icon-sm"
            onClick={onRunAutoCollect}
            disabled={isAutoCollectPending}
          >
            <Play />
          </IconButton>
          <IconButton label={t({ ko: '하위 그룹 추가', en: 'Add subgroup' })} variant="ghost" size="icon-sm" onClick={onCreateSubgroup}>
            <FolderPlus />
          </IconButton>
          <IconButton label={t({ ko: '그룹 편집', en: 'Edit group' })} variant="ghost" size="icon-sm" onClick={onEdit}>
            <Pencil />
          </IconButton>
        </>
      ) : null}
      <ActionMenuButton label={t({ ko: '더 보기', en: 'More' })} entries={[
        { key: 'download', icon: Download, onSelect: onDownload, disabled: isDownloadPending, label: isDownloadPending ? t('groups.components.group.detail.header.card.preparing') : t('groups.components.group.detail.header.card.download') },
        isCustomSource && { key: 'move', icon: FolderInput, onSelect: onMove, label: t({ ko: '다른 위치로 옮기기', en: 'Move to…' }) },
        isCustomSource && canEdit && {
          key: 'image-drop', icon: MousePointer2, onSelect: onEditImageDropPreference,
          label: t({ ko: '이미지 드래그 동작 · {mode}', en: 'Image drop behavior · {mode}' }, { mode: t(GROUP_IMAGE_DROP_LABELS[imageDropPreference ?? 'ask']) }),
        },
        '-',
        isCustomSource && canDelete && { key: 'delete', icon: Trash2, onSelect: onDelete, disabled: isDeletePending, destructive: true, label: t({ ko: '그룹 삭제', en: 'Delete group' }) },
      ]} />
    </div>
  )

  const nameHeading = (
    <h1 className="flex min-w-0 items-center gap-2 text-base font-semibold tracking-tight text-foreground">
      <GroupColorDot color={color} size="md" />
      <span className="min-w-0 truncate">{name}</span>
    </h1>
  )

  const leading = compact ? (
    <div className="flex min-w-0 items-center gap-1.5">
      <IconButton
        label={parentItem ? t({ ko: '{name}(으)로', en: 'Back to {name}' }, { name: parentItem.name }) : rootLabel}
        variant="ghost"
        size="icon-sm"
        onClick={() => (parentItem ? onOpenGroup(parentItem.id) : onOpenRoot())}
      >
        <ChevronLeft />
      </IconButton>
      {nameHeading}
    </div>
  ) : (
    <div className="flex min-w-0 items-center gap-1">
      <PathBreadcrumbs
        ariaLabel={t({ ko: '그룹 경로', en: 'Group path' })}
        dropTarget={dropTarget}
        items={[
          { key: 'root', dropId: GROUP_ROOT_DROP_ID, label: rootLabel, onClick: onOpenRoot },
          ...pathItems.map((item) => ({ key: String(item.id), dropId: String(item.id), label: item.name, onClick: () => onOpenGroup(item.id) })),
        ]}
      />
      <GroupColorDot color={color} size="md" />
      <h1 className="sr-only">{name}</h1>
    </div>
  )

  return (
    <PageToolbar
      start={(
        <>
          {leading}
          <div className="flex items-center gap-1.5">
            {countChip}
            {autoCollectChip}
          </div>
        </>
      )}
      actions={actions}
    />
  )
}

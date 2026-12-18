import { MediaCard } from '@/components/common/media-card'
import { useI18n } from '@/i18n'
import type { GroupWithHierarchy } from '@/types/group'
import type { ImageRecord } from '@/types/image'
import { getGroupHierarchyTotalCount, type GroupCountMaps } from '@/features/groups/group-count-utils'
import { GroupColorDot } from './group-color-dot'
import { GroupCoverMosaic } from './group-cover-mosaic'
import type { GroupDndProps } from '../use-group-dnd'

interface GroupSubgroupStripProps extends GroupDndProps {
  groups: GroupWithHierarchy[]
  countMaps: GroupCountMaps
  sourceKey: 'custom' | 'folders'
  loadCoverImages: (groupId: number) => Promise<ImageRecord[]>
  onOpenGroup: (groupId: number) => void
}

/** The current group's direct children as one scrollable row of compact cover chips. */
export function GroupSubgroupStrip({
  groups, countMaps, sourceKey, loadCoverImages, onOpenGroup,
  dropTarget, canDragGroup, onGroupPointerDown, onGroupDragStart, onGroupDragEnd,
}: GroupSubgroupStripProps) {
  const { t, formatNumber } = useI18n()

  if (groups.length === 0) {
    return null
  }

  return (
    <nav {...dropTarget?.containerProps} aria-label={t({ ko: '하위 그룹', en: 'Subgroups' })} className="-mx-1 -mt-1 flex gap-4 scroll-x px-1 pt-1 pb-1">
      {[...groups].sort((left, right) => left.name.localeCompare(right.name)).map((group) => {
        const totalCount = getGroupHierarchyTotalCount(group, countMaps)
        return (
          <MediaCard
            key={group.id}
            {...dropTarget?.getTargetAttributes(String(group.id))}
            draggable={canDragGroup || undefined}
            onPointerDown={onGroupPointerDown}
            onDragStart={(event) => onGroupDragStart?.(group.id, event)}
            onDragEnd={onGroupDragEnd}
            inline
            className="shrink-0 py-1"
            onClick={() => onOpenGroup(group.id)}
            mediaClassName="size-9 shrink-0"
            media={<GroupCoverMosaic groupId={group.id} sourceKey={sourceKey} imageCount={totalCount} loadCoverImages={loadCoverImages} className="size-full" />}
            leading={<GroupColorDot color={group.color} />}
            title={<span className="block max-w-40 truncate">{group.name}</span>}
            meta={formatNumber(totalCount)}
          />
        )
      })}
    </nav>
  )
}

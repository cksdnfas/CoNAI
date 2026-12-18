import { useRef, useState, type DragEvent, type PointerEvent } from 'react'
import { useI18n } from '@/i18n'
import { useMoveDrag } from '@/lib/move-drag'
import { useDropTarget, type DropTarget } from '@/lib/use-drop-target'
import type { GroupWithHierarchy } from '@/types/group'
import { isGroupImageDrag, readGroupImageDrag } from './group-image-drag'
import { useGroupImageDropPreference, type GroupImageDropAction } from './group-image-drop-preference'
import { collectGroupSubtreeIds } from './group-option-utils'
import type { GroupSourceKey } from './group-page-shared'

const GROUP_MOVE_DRAG_TYPE = 'application/x-conai-group-move'
export const GROUP_ROOT_DROP_ID = 'root'

export interface GroupDndProps {
  dropTarget?: DropTarget
  canDragGroup?: boolean
  onGroupPointerDown?: (event: PointerEvent) => void
  onGroupDragStart?: (groupIds: number | number[], event: DragEvent) => void
  onGroupDragEnd?: () => void
}

export interface GroupImageDrop {
  sourceGroupId: number
  targetGroupId: number
  targetName: string
  compositeHashes: string[]
}

interface GroupDndOptions {
  sourceKey: GroupSourceKey
  canAssignGroups: boolean
  selectedGroupId?: number
  allGroups: GroupWithHierarchy[]
  groupById: ReadonlyMap<number, GroupWithHierarchy>
  busy: boolean
  onMoveGroups: (ids: number[], parentId: number | null) => void
  onAddImages: (drop: GroupImageDrop) => void
  onMoveImages: (drop: GroupImageDrop) => void
}

export function useGroupDnd({
  sourceKey, canAssignGroups, selectedGroupId, allGroups, groupById, busy, onMoveGroups, onAddImages, onMoveImages,
}: GroupDndOptions) {
  const { t } = useI18n()
  const dndEnabled = sourceKey === 'custom' && canAssignGroups
  const groupDrag = useMoveDrag(GROUP_MOVE_DRAG_TYPE)
  const [preference, savePreference] = useGroupImageDropPreference()
  const [pendingImageDrop, setPendingImageDrop] = useState<GroupImageDrop | null>(null)
  // 드롭은 커스텀에서만 시작하므로 원본 탭이 바뀌어도 즉시 닫힌다.
  if (pendingImageDrop && (!dndEnabled || pendingImageDrop.sourceGroupId !== selectedGroupId || !groupById.has(pendingImageDrop.targetGroupId))) {
    setPendingImageDrop(null)
  }

  // 같은 드래그의 dragover마다 전체 계층을 다시 순회하지 않는다. 실제 드롭은 새 배열로 재검사한다.
  const subtree = useRef<{ groups: GroupWithHierarchy[]; ids: string[]; blocked: Set<number> } | null>(null)
  const groupMove = (targetId: string, rawIds: string[] | null) => {
    if (!rawIds?.length) return null
    const parentId = targetId === GROUP_ROOT_DROP_ID ? null : Number(targetId)
    if (parentId !== null && (parentId <= 0 || !groupById.has(parentId))) return null
    const ids = rawIds.map(Number)
    if (!ids.every((id, index) => String(id) === rawIds[index] && groupById.has(id))) return null
    if (!ids.some((id) => (groupById.get(id)?.parent_id ?? null) !== parentId)) return null
    if (parentId !== null) {
      if (subtree.current?.groups !== allGroups || subtree.current.ids !== rawIds) {
        subtree.current = { groups: allGroups, ids: rawIds, blocked: collectGroupSubtreeIds(allGroups, ids) }
      }
      if (subtree.current.blocked.has(parentId)) return null
    }
    return { ids, parentId }
  }

  const imageTarget = (targetId: string) => {
    if (selectedGroupId === undefined || targetId === GROUP_ROOT_DROP_ID) return
    const id = Number(targetId)
    if (Number.isSafeInteger(id) && id > 0 && id !== selectedGroupId) return groupById.get(id)
  }

  const canStartDrag = dndEnabled && !busy && !pendingImageDrop
  const dropTarget = useDropTarget({
    accepts: (targetId, event) => {
      if (!canStartDrag) return false
      if (groupDrag.isDrag(event)) return Boolean(groupMove(targetId, groupDrag.getDraggedIds()))
      return isGroupImageDrag(event.dataTransfer) && Boolean(imageTarget(targetId))
    },
    dropEffect: (_, event) => groupDrag.isDrag(event) || preference === 'move' ? 'move' : 'copy',
    onDrop: (targetId, event) => {
      if (groupDrag.isDrag(event)) {
        const move = groupMove(targetId, groupDrag.readDrop(event))
        if (move) onMoveGroups(move.ids, move.parentId)
        return
      }
      const target = imageTarget(targetId)
      const compositeHashes = readGroupImageDrag(event.dataTransfer)
      if (!target || selectedGroupId === undefined || !compositeHashes.length) return
      const drop = { sourceGroupId: selectedGroupId, targetGroupId: target.id, targetName: target.name, compositeHashes }
      if (preference === null) setPendingImageDrop(drop)
      else if (preference === 'move') onMoveImages(drop)
      else onAddImages(drop)
    },
  })

  const confirmImageDrop = (action: GroupImageDropAction, remember: boolean) => {
    if (!pendingImageDrop || !dndEnabled || busy) return
    setPendingImageDrop(null)
    if (remember) savePreference(action)
    if (action === 'move') onMoveImages(pendingImageDrop)
    else onAddImages(pendingImageDrop)
  }

  const groupDndProps: GroupDndProps = {
    dropTarget: dndEnabled ? dropTarget : undefined,
    canDragGroup: canStartDrag,
    onGroupPointerDown: groupDrag.trackPointer,
    onGroupDragStart: (groupIds, event) => {
      if (!canStartDrag) {
        event.preventDefault()
        return
      }
      const ids = [...new Set(Array.isArray(groupIds) ? groupIds : [groupIds])]
      const badgeLabel = ids.length > 1 ? t({ ko: '{count}개 그룹', en: '{count} groups' }, { count: ids.length }) : undefined
      groupDrag.start(event, ids.map(String), badgeLabel)
    },
    onGroupDragEnd: () => {
      subtree.current = null
      groupDrag.end()
    },
  }

  return {
    groupDndProps, canStartDrag, preference, savePreference, pendingImageDrop, confirmImageDrop,
    cancelImageDrop: () => setPendingImageDrop(null),
  }
}

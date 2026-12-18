import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { createElement, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { GroupMoveOptions } from '@conai/shared'
import { GroupMergeConfirmationDetails } from './components/group-merge-confirmation-details'
import { downloadAutoFolderGroupArchive, startAutoFolderGroupRebuild } from '@/lib/api-auto-folder-groups'
import {
  addImagesToGroup,
  createGroup,
  deleteGroups,
  downloadGroupArchive,
  moveGroups,
  moveImagesBetweenGroups,
  removeImagesFromGroup,
  startAllGroupsAutoCollect,
  getLiveGroupAutoCollectJob,
  startGroupAutoCollect,
  updateGroup,
} from '@/lib/api-groups'
import { useRuntimeJobAction } from '@/lib/use-runtime-job'
import type { RuntimeJobRecord } from '@/types/runtime-job'
import { useConfirmImageDelete } from '@/features/images/chat-media-delete-warning'
import { removeBulkDeletedImagesFromListCaches } from '@/features/images/image-list-cache'
import { useImageDeleteUndo } from '@/features/images/use-image-delete-undo'
import { deleteImagesBulk } from '@/lib/api-images'
import type { GroupAutoCollectAllResult, GroupAutoCollectResult, GroupDownloadType, GroupMutationInput, GroupRecord, GroupWithHierarchy } from '@/types/group'
import type { GroupEditorState, GroupSourceDefinition } from './group-page-shared'
import { useI18n } from '@/i18n'
import { formatGroupBulkAddNotice, formatGroupBulkMoveNotice, formatGroupBulkRemoveNotice } from './group-bulk-result-messages'
import type { GroupImageDrop } from './use-group-dnd'
import { collectGroupSubtreeIds } from './group-option-utils'
import { useConfirm } from '@/components/ui/confirm-dialog'

/** The open group delete / move confirmation and the groups it acts on. */
export type GroupBulkDialogState = { kind: 'delete' | 'move'; ids: number[] }

/**
 * The group of each single-group auto-collect job seen this session (runtime job records do not carry it; the server
 * keys the job by group). Module scope, so a job resumed after leaving and returning to the page still knows its group.
 */
const autoCollectJobGroups = new Map<string, number>()
function rememberAutoCollectGroup<T extends { jobId: string }>(job: T, groupId: number): T {
  autoCollectJobGroups.set(job.jobId, groupId)
  return job
}

/** Own mutation wiring and user-triggered action handlers for the group page. */
export function useGroupPageActions({
  navigate,
  showSnackbar,
  selectedSource,
  isCustomSource,
  selectedGroupId,
  selectedGroup,
  allGroups,
  selectedGroupCompositeHashes,
  assignableCustomGroupsState,
  editorState,
  setEditorState,
  setSelectedGroupImageIds,
  setManagedGroupIds,
  setIsAssignModalOpen,
  setDownloadScope,
  refreshCustomGroupQueries,
  refreshFolderGroupQueries,
}: {
  navigate: (path: string) => void
  showSnackbar: (input: { message: string; tone: 'info' | 'error' }) => void
  selectedSource: GroupSourceDefinition
  isCustomSource: boolean
  selectedGroupId: number | undefined
  selectedGroup: GroupRecord | undefined
  /** The whole custom group tree, to tell which groups a cascade delete removes. */
  allGroups: GroupWithHierarchy[]
  selectedGroupCompositeHashes: string[]
  assignableCustomGroupsState: {
    isPending: boolean
    isError: boolean
    error: unknown
    count: number
  }
  editorState: GroupEditorState | null
  setEditorState: (state: GroupEditorState | null) => void
  setSelectedGroupImageIds: Dispatch<SetStateAction<string[]>>
  /** Groups checked in the management list. */
  setManagedGroupIds: (ids: number[]) => void
  setIsAssignModalOpen: (open: boolean) => void
  setDownloadScope: (scope: 'group' | 'selection' | null) => void
  refreshCustomGroupQueries: (options?: { skipGroupIds?: ReadonlySet<number>; includeMedia?: boolean }) => Promise<unknown>
  refreshFolderGroupQueries: () => Promise<unknown>
}) {
  const { t, formatNumber } = useI18n()
  const queryClient = useQueryClient()
  const confirm = useConfirm()
  const confirmDelete = useConfirmImageDelete()
  const notifyImageDeleted = useImageDeleteUndo()
  const { canDeleteImages } = useImagePermissions()
  const [groupDialog, setGroupDialog] = useState<GroupBulkDialogState | null>(null)

  const createGroupMutation = useMutation({
    mutationFn: createGroup,
    onSuccess: async (result, input) => {
      setEditorState(null)
      showSnackbar({ message: t('groups.use.group.page.actions.custom.group.created'), tone: 'info' })
      // Creation can also start auto-collection, which changes ancestor image lists.
      await refreshCustomGroupQueries({ includeMedia: Boolean(input.auto_collect_enabled && input.auto_collect_conditions) })
      navigate(`/groups/${result.id}?tab=custom`)
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.failed.to.create.the.custom.group'), tone: 'error' })
    },
  })

  const updateGroupMutation = useMutation({
    mutationFn: async ({ groupId: targetGroupId, input }: { groupId: number; input: GroupMutationInput }) => {
      const current = allGroups.find(g => g.id === targetGroupId)
      if (input.parent_id !== undefined && input.parent_id !== (current?.parent_id ?? null)) {
        const { parent_id, ...edit } = input
        return confirmAndMove([targetGroupId], parent_id, edit as GroupMoveOptions['edit'])
      }
      return updateGroup(targetGroupId, input)
    },
    onSuccess: async (result) => {
      setEditorState(null)
      const merged: Record<number, number> = 'merged' in result ? result.merged : {}
      if (selectedGroupId && merged[selectedGroupId]) navigate(`/groups/${merged[selectedGroupId]}?tab=custom`)
      showSnackbar({ message: t('groups.use.group.page.actions.custom.group.settings.saved'), tone: 'info' })
      await refreshCustomGroupQueries({ skipGroupIds: new Set(Object.keys(merged).map(Number)) })
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.custom.groups.save.failed'), tone: 'error' })
    },
  })

  const deleteGroupsMutation = useMutation({
    mutationFn: ({ ids, cascade }: { ids: number[]; cascade: boolean }) => deleteGroups(ids, { cascade }),
    onSuccess: async (result, variables) => {
      const removedIds = variables.cascade ? collectGroupSubtreeIds(allGroups, variables.ids) : new Set(variables.ids)
      setGroupDialog(null)
      setManagedGroupIds([])
      if (editorState?.mode === 'edit' && removedIds.has(editorState.group.id)) {
        setEditorState(null)
      }
      showSnackbar({
        message: variables.ids.length === 1 && result.deleted === 1
          ? t('groups.use.group.page.actions.custom.group.deleted')
          : t({ ko: '그룹 {count}개를 삭제했어.', en: '{count} groups deleted.' }, { count: formatNumber(result.deleted) }),
        tone: 'info',
      })
      if (selectedGroupId && removedIds.has(selectedGroupId)) {
        navigate('/groups?tab=custom')
      }
      // The deleted group's page stays mounted until the route change lands; refreshing its queries would refetch it (404).
      await refreshCustomGroupQueries({ skipGroupIds: removedIds })
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.failed.to.delete.the.custom.group'), tone: 'error' })
    },
  })

  const confirmAndMove = async (ids: number[], parentId: number | null, edit?: GroupMoveOptions['edit']) => {
      const preview = await moveGroups(ids, parentId, { preview: true, edit })
      if (preview.conflicts.length) {
        if (!canDeleteImages) throw new Error(t({ ko: '그룹 합치기에는 삭제 권한도 필요해.', en: 'Merging groups also requires delete permission.' }))
        const approved = await confirm({
          title: t({ ko: '같은 이름의 그룹 합치기', en: 'Merge same-name groups' }),
          description: createElement(GroupMergeConfirmationDetails, { conflicts: preview.conflicts }),
          confirmLabel: t({ ko: '합치고 옮기기', en: 'Merge and move' }),
          tone: 'destructive',
        })
        if (!approved) throw new Error(t({ ko: '합치기를 취소했어.', en: 'Merge cancelled.' }))
      }
      return moveGroups(ids, parentId, { merge_token: preview.merge_token ?? undefined, edit })
  }
  const moveGroupsMutation = useMutation({
    mutationFn: ({ ids, parentId }: { ids: number[]; parentId: number | null }) => confirmAndMove(ids, parentId),
    onSuccess: async (result) => {
      setGroupDialog(null)
      setManagedGroupIds([])
      if (selectedGroupId && result.merged[selectedGroupId]) navigate(`/groups/${result.merged[selectedGroupId]}?tab=custom`)
      showSnackbar({ message: t({ ko: '그룹 {count}개를 옮겼어.', en: '{count} groups moved.' }, { count: formatNumber(result.moved) }), tone: 'info' })
      await refreshCustomGroupQueries({ skipGroupIds: new Set(Object.keys(result.merged).map(Number)) })
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '그룹을 옮기지 못했어.', en: 'Failed to move the groups.' }), tone: 'error' })
    },
  })

  // Rematch work runs as runtime jobs: the page follows their progress, and leaving it does not leave a request waiting.
  const jobFailure = (fallback: string) => (job: RuntimeJobRecord) => showSnackbar({ message: job.failureMessage || fallback, tone: 'error' })
  const startFailure = (fallback: string) => (error: unknown) => showSnackbar({ message: error instanceof Error ? error.message : fallback, tone: 'error' })
  const autoCollectTargetRef = useRef<number | null>(null)
  // The group shown pending while its start request is still out (no job record yet).
  const [autoCollectStartGroupId, setAutoCollectStartGroupId] = useState<number | null>(null)
  const autoCollectJob = useRuntimeJobAction<GroupAutoCollectResult>(() => {
    const groupId = autoCollectTargetRef.current
    if (groupId === null) return Promise.reject(new Error(t('groups.use.group.page.actions.auto.collect.failed')))
    return startGroupAutoCollect(groupId).then((job) => rememberAutoCollectGroup(job, groupId))
  }, {
    // Opening a group again picks up its job still running (started here before, or by the assistant).
    resume: isCustomSource && selectedGroupId
      ? { key: `group-auto-collect:${selectedGroupId}`, find: () => getLiveGroupAutoCollectJob(selectedGroupId).then((job) => job && rememberAutoCollectGroup(job, selectedGroupId)) }
      : undefined,
    onCompleted: (job) => {
      if (job.result) {
        showSnackbar({
          message: t({ ko: '자동수집 실행 완료: {added}개 추가, {removed}개 정리', en: 'Auto-collect complete: {added} added, {removed} removed' }, { added: formatNumber(job.result.images_added), removed: formatNumber(job.result.images_removed) }),
          tone: 'info',
        })
      }
      void refreshCustomGroupQueries()
    },
    onFailed: jobFailure(t('groups.use.group.page.actions.auto.collect.failed')),
    onCancelled: () => void refreshCustomGroupQueries(),
    onStartError: startFailure(t('groups.use.group.page.actions.auto.collect.failed')),
  })

  const autoCollectAllJob = useRuntimeJobAction<GroupAutoCollectAllResult>(startAllGroupsAutoCollect, {
    resumeKind: 'all-auto-collect',
    onCompleted: (job) => {
      if (job.result) {
        showSnackbar({
          message: t({ ko: '전체 자동수집 완료: {groups}개 그룹, {added}개 추가, {removed}개 정리', en: 'All auto-collect jobs complete: {groups} groups, {added} added, {removed} removed' }, { groups: formatNumber(job.result.total_groups), added: formatNumber(job.result.total_images_added), removed: formatNumber(job.result.total_images_removed) }),
          tone: 'info',
        })
      }
      void refreshCustomGroupQueries()
    },
    onFailed: jobFailure(t('groups.use.group.page.actions.failed.to.run.auto.collect.for.all')),
    onCancelled: () => void refreshCustomGroupQueries(),
    onStartError: startFailure(t('groups.use.group.page.actions.failed.to.run.auto.collect.for.all')),
  })

  const rebuildAutoFolderGroupsJob = useRuntimeJobAction(startAutoFolderGroupRebuild, {
    resumeKind: 'auto-folder-rebuild',
    onCompleted: () => {
      showSnackbar({ message: t('groups.use.group.page.actions.watched.folder.groups.were.rebuilt'), tone: 'info' })
      void refreshFolderGroupQueries()
    },
    onFailed: jobFailure(t('groups.use.group.page.actions.failed.to.rebuild.watched.folder.groups')),
    onCancelled: () => void refreshFolderGroupQueries(),
    onStartError: startFailure(t('groups.use.group.page.actions.failed.to.rebuild.watched.folder.groups')),
  })
  const isAutoCollectRunning = autoCollectJob.isStarting || autoCollectJob.isRunning
  /** Start (or join) one group's auto-collect job; the assistant's group.auto_collect uses it too. */
  const runAutoCollect = (groupId: number) => {
    autoCollectTargetRef.current = groupId
    setAutoCollectStartGroupId(groupId)
    return autoCollectJob.run()
  }

  const downloadGroupArchiveMutation = useMutation({
    mutationFn: async ({ type, scope }: { type: GroupDownloadType; scope: 'group' | 'selection' }) => {
      if (!selectedGroupId) {
        throw new Error(t('groups.use.group.page.actions.no.group.selected.for.download'))
      }

      if (scope === 'selection' && selectedGroupCompositeHashes.length === 0) {
        throw new Error(t('groups.use.group.page.actions.select.images.to.download.first'))
      }

      const compositeHashes = scope === 'selection' ? selectedGroupCompositeHashes : undefined

      if (isCustomSource) {
        return downloadGroupArchive(selectedGroupId, { type, compositeHashes, includeChildren: true })
      }

      return downloadAutoFolderGroupArchive(selectedGroupId, { type, compositeHashes, includeChildren: true })
    },
    onSuccess: (_, variables) => {
      setDownloadScope(null)
      showSnackbar({
        message: variables.scope === 'selection' ? t('groups.use.group.page.actions.preparing.selected.image.download') : t('groups.use.group.page.actions.preparing.current.group.download'),
        tone: 'info',
      })
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.group.download.failed'), tone: 'error' })
    },
  })

  const deleteSelectedImagesMutation = useMutation({
    mutationFn: (compositeHashes: string[]) => deleteImagesBulk(compositeHashes),
    onSuccess: async (result, compositeHashes) => {
      const deleted = await removeBulkDeletedImagesFromListCaches(queryClient, compositeHashes, result.details)
      setSelectedGroupImageIds(current => current.filter(id => !deleted.has(id)))
      notifyImageDeleted(result.details)
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.failed.to.delete.selected.items'), tone: 'error' })
    },
  })

  const assignToGroupMutation = useMutation({
    mutationFn: ({ groupId: targetGroupId, compositeHashes }: { groupId: number; compositeHashes: string[] }) => addImagesToGroup(targetGroupId, compositeHashes),
    onSuccess: async (result) => {
      setIsAssignModalOpen(false)
      setSelectedGroupImageIds([])
      showSnackbar(formatGroupBulkAddNotice(result, t, formatNumber))
      await refreshCustomGroupQueries()
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.failed.to.add.to.group'), tone: 'error' })
    },
  })

  // 드래그로 추가할 때는 이미지 선택을 유지한다.
  const dropImagesToGroupMutation = useMutation({
    mutationFn: ({ targetGroupId, compositeHashes }: GroupImageDrop) => addImagesToGroup(targetGroupId, compositeHashes),
    onSuccess: async (result, variables) => {
      const notice = formatGroupBulkAddNotice(result, t, formatNumber)
      showSnackbar({ ...notice, message: `${variables.targetName} · ${notice.message}` })
      await refreshCustomGroupQueries()
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.failed.to.add.to.group'), tone: 'error' })
    },
  })

  const dropMoveImagesToGroupMutation = useMutation({
    mutationFn: ({ sourceGroupId, targetGroupId, compositeHashes }: GroupImageDrop) =>
      moveImagesBetweenGroups(sourceGroupId, targetGroupId, compositeHashes),
    onSuccess: async (result, { sourceGroupId, targetName, compositeHashes }) => {
      if (isCustomSource && sourceGroupId === selectedGroupId) {
        const moved = new Set(compositeHashes)
        setSelectedGroupImageIds((current) => current.filter((id) => !moved.has(id)))
      }
      const notice = formatGroupBulkMoveNotice(result, t, formatNumber)
      showSnackbar({ ...notice, message: `${targetName} · ${notice.message}` })
      await refreshCustomGroupQueries()
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '이미지를 옮기지 못했어.', en: 'Failed to move images.' }), tone: 'error' })
    },
  })

  const removeGroupImagesMutation = useMutation({
    mutationFn: ({ groupId: targetGroupId, compositeHashes }: { groupId: number; compositeHashes: string[] }) => removeImagesFromGroup(targetGroupId, compositeHashes),
    onSuccess: async (result) => {
      setSelectedGroupImageIds([])
      showSnackbar(formatGroupBulkRemoveNotice(result, t, formatNumber))
      await refreshCustomGroupQueries()
    },
    onError: (error) => {
      showSnackbar({ message: error instanceof Error ? error.message : t('groups.use.group.page.actions.failed.to.remove.group.images'), tone: 'error' })
    },
  })

  const handleOpenGroup = (nextGroupId: number) => {
    navigate(`/groups/${nextGroupId}?tab=${selectedSource.key}`)
  }

  const handleOpenRoot = () => {
    navigate(`/groups?tab=${selectedSource.key}`)
  }

  const handleSelectSource = (nextSource: 'custom' | 'folders') => {
    setEditorState(null)
    navigate(`/groups?tab=${nextSource}`)
  }

  const handleOpenCreateModal = () => {
    setEditorState({
      mode: 'create',
      defaultParentId: isCustomSource ? (selectedGroupId ?? null) : null,
    })
  }

  const openCreateSubgroup = (parentId: number) => {
    setEditorState({ mode: 'create', defaultParentId: parentId })
  }

  const openEditGroup = (group: GroupRecord) => {
    setEditorState({ mode: 'edit', group })
  }

  const handleOpenEditModal = () => {
    if (!selectedGroup || !isCustomSource) {
      return
    }

    openEditGroup(selectedGroup)
  }

  const openGroupDialog = (kind: GroupBulkDialogState['kind'], ids: number[]) => {
    if (ids.length === 0) return
    // A group made elsewhere (another tab, an assistant) may be missing from the cached tree; the dialog opens once it loads.
    if (ids.some((id) => !allGroups.some((group) => group.id === id))) {
      void refreshCustomGroupQueries({ includeMedia: false })
    }
    setGroupDialog({ kind, ids })
  }

  const openDeleteGroups = (ids: number[]) => openGroupDialog('delete', ids)

  const openMoveGroups = (ids: number[]) => openGroupDialog('move', ids)

  const closeGroupDialog = () => setGroupDialog(null)

  const handleConfirmDeleteGroups = (cascade: boolean) => {
    if (groupDialog?.kind !== 'delete' || deleteGroupsMutation.isPending) return
    deleteGroupsMutation.mutate({ ids: groupDialog.ids, cascade })
  }

  const handleConfirmMoveGroups = (parentId: number | null) => {
    if (groupDialog?.kind !== 'move' || moveGroupsMutation.isPending) return
    moveGroupsMutation.mutate({ ids: groupDialog.ids, parentId })
  }

  const handleSubmitGroup = async (input: GroupMutationInput) => {
    if (!editorState) {
      return
    }

    if (editorState.mode === 'create') {
      await createGroupMutation.mutateAsync(input)
      return
    }

    await updateGroupMutation.mutateAsync({
      groupId: editorState.group.id,
      input,
    })
  }

  const handleRunAutoCollect = async () => {
    if (!selectedGroupId || !isCustomSource) {
      return
    }

    await runAutoCollect(selectedGroupId)
  }

  const handleRunAutoCollectAll = async () => {
    const confirmed = await confirm({
      title: t({ ko: '전체 자동수집', en: 'Auto-collect all' }),
      description: t('groups.use.group.page.actions.run.auto.collect.once.for.all.custom'),
      confirmLabel: t({ ko: '실행', en: 'Run' }),
    })
    if (!confirmed) {
      return
    }

    await autoCollectAllJob.run()
  }

  const handleRebuildAutoFolderGroups = async () => {
    const confirmed = await confirm({
      title: t({ ko: '감시폴더 그룹 재구축', en: 'Rebuild watched folder groups' }),
      description: t('groups.use.group.page.actions.reload.and.rebuild.the.watched.folder.group'),
      confirmLabel: t({ ko: '재구축', en: 'Rebuild' }),
    })
    if (!confirmed) {
      return
    }

    await rebuildAutoFolderGroupsJob.run()
  }

  const handleOpenGroupDownloadModal = () => {
    if (!selectedGroupId) {
      return
    }

    setDownloadScope('group')
  }

  const handleOpenSelectionDownloadModal = () => {
    if (selectedGroupCompositeHashes.length === 0) {
      return
    }

    setDownloadScope('selection')
  }

  const handleDownloadArchive = async (type: GroupDownloadType, downloadScope: 'group' | 'selection' | null) => {
    if (!downloadScope) {
      return
    }

    await downloadGroupArchiveMutation.mutateAsync({ type, scope: downloadScope })
  }

  const handleDeleteSelectedImages = async () => {
    if (!canDeleteImages) {
      showSnackbar({ message: t('groups.use.group.page.actions.only.administrators.can.delete.items'), tone: 'error' })
      return
    }

    if (selectedGroupCompositeHashes.length === 0 || deleteSelectedImagesMutation.isPending) {
      return
    }

    const confirmed = await confirmDelete(selectedGroupCompositeHashes, t({ ko: '선택한 {count}개 삭제', en: 'Delete {count} selected items' }, { count: formatNumber(selectedGroupCompositeHashes.length) }))
    if (!confirmed) {
      return
    }

    await deleteSelectedImagesMutation.mutateAsync(selectedGroupCompositeHashes)
  }

  const handleOpenAssignModal = () => {
    if (selectedGroupCompositeHashes.length === 0) {
      return
    }

    if (assignableCustomGroupsState.isPending) {
      showSnackbar({ message: t('groups.use.group.page.actions.loading.custom.groups'), tone: 'info' })
      return
    }

    if (assignableCustomGroupsState.isError) {
      showSnackbar({ message: assignableCustomGroupsState.error instanceof Error ? assignableCustomGroupsState.error.message : t('groups.use.group.page.actions.failed.to.load.groups'), tone: 'error' })
      return
    }

    if (assignableCustomGroupsState.count === 0) {
      showSnackbar({ message: t('groups.use.group.page.actions.create.a.custom.group.first'), tone: 'error' })
      return
    }

    setIsAssignModalOpen(true)
  }

  const handleAssignSelectedImages = async (targetGroupId: number) => {
    await assignToGroupMutation.mutateAsync({
      groupId: targetGroupId,
      compositeHashes: selectedGroupCompositeHashes,
    })
  }

  const moveSelectedImagesToGroup = async (targetGroupId: number) => {
    const target = allGroups.find((group) => group.id === targetGroupId)
    if (!isCustomSource || !selectedGroupId || !target || targetGroupId === selectedGroupId || !selectedGroupCompositeHashes.length) {
      throw new Error('옮길 이미지와 대상 그룹을 다시 확인해줘.')
    }
    const result = await dropMoveImagesToGroupMutation.mutateAsync({
      sourceGroupId: selectedGroupId, targetGroupId, targetName: target.name, compositeHashes: selectedGroupCompositeHashes,
    })
    if (result.errors?.length) throw new Error(result.errors.join(', '))
  }

  const handleRemoveSelectedImages = async () => {
    if (!selectedGroupId || !isCustomSource || selectedGroupCompositeHashes.length === 0) {
      return
    }

    const confirmed = await confirm({
      title: t({ ko: '그룹에서 제거', en: 'Remove from group' }),
      description: t({ ko: '선택한 {count}개 이미지를 이 그룹과 하위 그룹에서 제거할까?', en: 'Remove {count} selected images from this group and its subgroups?' }, { count: formatNumber(selectedGroupCompositeHashes.length) }),
      confirmLabel: t({ ko: '제거', en: 'Remove' }),
      tone: 'destructive',
    })
    if (!confirmed) {
      return
    }

    await removeGroupImagesMutation.mutateAsync({
      groupId: selectedGroupId,
      compositeHashes: selectedGroupCompositeHashes,
    })
  }

  return {
    createGroupMutation,
    updateGroupMutation,
    deleteGroupsMutation,
    moveGroupsMutation,
    autoCollectJob,
    // Pending only on the group whose job it is.
    isAutoCollectPending: isAutoCollectRunning && (autoCollectJob.job ? autoCollectJobGroups.get(autoCollectJob.job.jobId) : autoCollectStartGroupId) === selectedGroupId,
    runAutoCollect,
    autoCollectAllJob,
    rebuildAutoFolderGroupsJob,
    downloadGroupArchiveMutation,
    assignToGroupMutation,
    dropImagesToGroupMutation,
    dropMoveImagesToGroupMutation,
    removeGroupImagesMutation,
    deleteSelectedImagesMutation,
    canDeleteImages,
    handleOpenGroup,
    handleOpenRoot,
    handleSelectSource,
    handleOpenCreateModal,
    handleOpenEditModal,
    handleSubmitGroup,
    openCreateSubgroup,
    openEditGroup,
    groupDialog,
    openDeleteGroups,
    openMoveGroups,
    closeGroupDialog,
    handleConfirmDeleteGroups,
    handleConfirmMoveGroups,
    handleRunAutoCollect,
    handleRunAutoCollectAll,
    handleRebuildAutoFolderGroups,
    handleOpenGroupDownloadModal,
    handleOpenSelectionDownloadModal,
    handleDownloadArchive,
    handleDeleteSelectedImages,
    handleOpenAssignModal,
    handleAssignSelectedImages,
    moveSelectedImagesToGroup,
    handleRemoveSelectedImages,
  }
}

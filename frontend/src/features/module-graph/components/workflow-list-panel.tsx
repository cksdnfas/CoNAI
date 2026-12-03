import { Fragment, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Copy, Download, Folder, FolderInput, FolderPlus, ListTree, Plus, Search, Settings2, Trash2, Upload, Workflow } from 'lucide-react'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { SearchField } from '@/components/common/search-field'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import { Badge } from '@/components/ui/badge'
import { EmptyState } from '@/components/ui/empty-state'
import { IconButton } from '@/components/ui/icon-button'
import { RowGroup } from '@/components/ui/row-group'
import { SidebarItem } from '@/components/ui/sidebar'
import { SectionLabel, WorkflowListRow } from '@/features/image-generation/components/workflow-list-row'
import { useI18n } from '@/i18n'
import type { GraphWorkflowFolderRecord, GraphWorkflowSummaryRecord } from '@/lib/api-module-graph'
import { cn } from '@/lib/utils'

type WorkflowListPanelProps = {
  graphs: GraphWorkflowSummaryRecord[]
  folders: GraphWorkflowFolderRecord[]
  selectedFolderId: number | null
  /** Highlights the open workflow in the picker popover. */
  selectedGraphId?: number | null
  onSelectFolder: (folderId: number | null) => void
  onOpenGraph: (graph: GraphWorkflowSummaryRecord) => void
  onEditGraph?: (graph: GraphWorkflowSummaryRecord) => void
  onDuplicateGraph?: (graph: GraphWorkflowSummaryRecord) => void
  onExportGraph?: (graph: GraphWorkflowSummaryRecord) => void
  onMoveGraph?: (graph: GraphWorkflowSummaryRecord) => void
  onDeleteGraph?: (graph: GraphWorkflowSummaryRecord) => void
  onCreateWorkflow?: () => void
  onCreateFolder?: () => void
  onImportWorkflow?: (file: File) => void
  onFolderSettings?: (folder: GraphWorkflowFolderRecord) => void
  onDeleteFolder?: (folder: GraphWorkflowFolderRecord) => void
  /** Compact mode for the picker popover: no header, no row actions. */
  variant?: 'panel' | 'picker'
  className?: string
}

function compareLabels(left: string, right: string, locale: string) {
  return left.localeCompare(right, locale, { numeric: true, sensitivity: 'base' })
}

/**
 * The workflows tab's list: the ComfyUI home's rows as a folder tree. Folders are collapsible rows that also set the
 * scope (the folder new workflows land in).
 */
export function WorkflowListPanel({
  graphs,
  folders,
  selectedFolderId,
  selectedGraphId = null,
  onSelectFolder,
  onOpenGraph,
  onEditGraph,
  onDuplicateGraph,
  onExportGraph,
  onMoveGraph,
  onDeleteGraph,
  onCreateWorkflow,
  onCreateFolder,
  onImportWorkflow,
  onFolderSettings,
  onDeleteFolder,
  variant = 'panel',
  className,
}: WorkflowListPanelProps) {
  const { canEdit, canDelete } = useFeaturePermissions()
  const { t, locale, formatNumber } = useI18n()
  const [query, setQuery] = useState('')
  const [collapsedFolderIds, setCollapsedFolderIds] = useState<Set<number>>(() => new Set())
  const importInputRef = useRef<HTMLInputElement | null>(null)
  const isPicker = variant === 'picker'
  const normalizedQuery = query.trim().toLowerCase()

  const foldersByParent = useMemo(() => {
    const map = new Map<number | null, GraphWorkflowFolderRecord[]>()
    for (const folder of folders) {
      const bucket = map.get(folder.parent_id ?? null) ?? []
      bucket.push(folder)
      map.set(folder.parent_id ?? null, bucket)
    }
    for (const bucket of map.values()) bucket.sort((left, right) => compareLabels(left.name, right.name, locale))
    return map
  }, [folders, locale])

  const graphsByFolder = useMemo(() => {
    const map = new Map<number | null, GraphWorkflowSummaryRecord[]>()
    for (const graph of graphs) {
      const matches = !normalizedQuery || `${graph.name} ${graph.description ?? ''}`.toLowerCase().includes(normalizedQuery)
      if (!matches) continue
      const bucket = map.get(graph.folder_id ?? null) ?? []
      bucket.push(graph)
      map.set(graph.folder_id ?? null, bucket)
    }
    for (const bucket of map.values()) bucket.sort((left, right) => compareLabels(left.name, right.name, locale))
    return map
  }, [graphs, locale, normalizedQuery])

  // While searching, a folder stays visible when its name or anything below it matches.
  const visibleFolderIds = useMemo(() => {
    if (!normalizedQuery) return null
    const visible = new Set<number>()
    const visit = (parentId: number | null): boolean => {
      let any = false
      for (const folder of foldersByParent.get(parentId) ?? []) {
        const childMatch = visit(folder.id)
        const selfMatch = folder.name.toLowerCase().includes(normalizedQuery) || (graphsByFolder.get(folder.id)?.length ?? 0) > 0
        if (childMatch || selfMatch) {
          visible.add(folder.id)
          any = true
        }
      }
      return any
    }
    visit(null)
    return visible
  }, [foldersByParent, graphsByFolder, normalizedQuery])

  const folderGraphCount = useMemo(() => {
    const direct = new Map<number, number>()
    for (const graph of graphs) {
      if (graph.folder_id != null) direct.set(graph.folder_id, (direct.get(graph.folder_id) ?? 0) + 1)
    }
    const total = new Map<number, number>()
    const sum = (folderId: number): number => {
      const cached = total.get(folderId)
      if (cached !== undefined) return cached
      const value = (direct.get(folderId) ?? 0) + (foldersByParent.get(folderId) ?? []).reduce((acc, child) => acc + sum(child.id), 0)
      total.set(folderId, value)
      return value
    }
    for (const folder of folders) sum(folder.id)
    return total
  }, [folders, foldersByParent, graphs])

  const toggleFolder = (folderId: number) => {
    setCollapsedFolderIds((current) => {
      const next = new Set(current)
      if (next.has(folderId)) next.delete(folderId)
      else next.add(folderId)
      return next
    })
  }

  const renderGraphRow = (graph: GraphWorkflowSummaryRecord, depth: number) => {
    if (isPicker) {
      const isOpen = selectedGraphId === graph.id
      return <SidebarItem key={`graph-${graph.id}`} icon={<Workflow className="size-4 text-muted-foreground" />} label={graph.name} depth={depth} active={isOpen} aria-current={isOpen || undefined} onClick={() => onOpenGraph(graph)} />
    }
    const entries: ActionMenuEntry[] = [
      onDuplicateGraph ? { key: 'duplicate', icon: Copy, label: t({ ko: '복제', en: 'Duplicate' }), disabled: !canEdit, onSelect: () => onDuplicateGraph(graph) } : null,
      onExportGraph ? { key: 'export', icon: Download, label: t({ ko: '내보내기', en: 'Export' }), onSelect: () => onExportGraph(graph) } : null,
      onMoveGraph ? { key: 'move', icon: FolderInput, label: t({ ko: '폴더 이동', en: 'Move to folder' }), disabled: !canEdit, onSelect: () => onMoveGraph(graph) } : null,
      onDeleteGraph ? { key: 'delete', icon: Trash2, label: t({ ko: '삭제', en: 'Delete' }), destructive: true, disabled: !canDelete, onSelect: () => onDeleteGraph(graph) } : null,
    ]
    return (
      <WorkflowListRow
        key={`graph-${graph.id}`}
        name={graph.name}
        description={graph.description}
        badges={graph.final_result_node_count === 0 ? <Badge variant="secondary">{t({ ko: '결과 미지정', en: 'No result' })}</Badge> : null}
        depth={depth}
        entries={entries}
        onSelect={() => onOpenGraph(graph)}
        onEdit={onEditGraph ? () => onEditGraph(graph) : undefined}
        editDisabled={!canEdit}
      />
    )
  }

  const renderFolder = (folder: GraphWorkflowFolderRecord, depth: number): ReactNode => {
    if (visibleFolderIds && !visibleFolderIds.has(folder.id)) return null
    // Searching opens every matching folder.
    const isExpanded = Boolean(normalizedQuery) || !collapsedFolderIds.has(folder.id)
    const isSelected = selectedFolderId === folder.id
    const childFolders = foldersByParent.get(folder.id) ?? []
    const childGraphs = graphsByFolder.get(folder.id) ?? []
    const entries: ActionMenuEntry[] = [
      onFolderSettings ? { key: 'settings', icon: Settings2, label: t({ ko: '폴더 설정', en: 'Folder settings' }), disabled: !canEdit, onSelect: () => onFolderSettings(folder) } : null,
      onDeleteFolder ? { key: 'delete', icon: Trash2, label: t({ ko: '폴더 삭제', en: 'Delete folder' }), destructive: true, disabled: !canDelete, onSelect: () => onDeleteFolder(folder) } : null,
    ]
    const folderRow = isPicker ? (
      <SidebarItem
        icon={<ChevronRight className={cn('size-4 text-muted-foreground transition-transform', isExpanded && 'rotate-90')} />}
        label={folder.name}
        count={formatNumber(folderGraphCount.get(folder.id) ?? 0)}
        depth={depth}
        aria-expanded={isExpanded}
        onClick={() => toggleFolder(folder.id)}
      />
    ) : (
      <WorkflowListRow
        name={folder.name}
        marker={<Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
        leading={(
          <IconButton
            size="icon-sm"
            variant="ghost"
            onClick={() => toggleFolder(folder.id)}
            tooltip={false}
            label={isExpanded ? t({ ko: '폴더 접기', en: 'Collapse folder' }) : t({ ko: '폴더 펼치기', en: 'Expand folder' })}
          >
            {isExpanded ? <ChevronDown /> : <ChevronRight />}
          </IconButton>
        )}
        badges={<span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{formatNumber(folderGraphCount.get(folder.id) ?? 0)}</span>}
        depth={depth}
        selected={isSelected}
        pressed={isSelected}
        entries={entries}
        menuLabel={t({ ko: '폴더 메뉴', en: 'Folder menu' })}
        onSelect={() => onSelectFolder(isSelected ? null : folder.id)}
      />
    )
    return (
      <Fragment key={`folder-${folder.id}`}>
        {folderRow}
        {isExpanded ? (
          <>
            {childFolders.map((child) => renderFolder(child, depth + 1))}
            {childGraphs.map((graph) => renderGraphRow(graph, depth + 1))}
          </>
        ) : null}
      </Fragment>
    )
  }

  const rootFolders = foldersByParent.get(null) ?? []
  const rootGraphs = graphsByFolder.get(null) ?? []
  const hasRows = rootGraphs.length > 0 || rootFolders.some((folder) => !visibleFolderIds || visibleFolderIds.has(folder.id))

  const searchField = (
    <SearchField
      value={query}
      onChange={setQuery}
      placeholder={t({ ko: '워크플로 검색', en: 'Search workflows' })}
      autoFocus={isPicker}
      className="shrink-0"
    />
  )
  const rows = (
    <>
      {rootFolders.map((folder) => renderFolder(folder, 0))}
      {rootGraphs.map((graph) => renderGraphRow(graph, 0))}
      {graphs.length === 0 && folders.length === 0 ? (
        <EmptyState size="compact" icon={Workflow} title={t({ ko: '저장된 워크플로가 없어', en: 'No saved workflows' })} />
      ) : !hasRows ? (
        <EmptyState size="compact" icon={Search} title={t({ ko: '검색 결과가 없어', en: 'No search results' })} />
      ) : null}
    </>
  )

  if (isPicker) {
    return (
      <div className={cn('flex min-h-0 flex-col gap-2', className)}>
        {searchField}
        <nav aria-label={t({ ko: '워크플로', en: 'Workflows' })} className="ring-room-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain">{rows}</nav>
      </div>
    )
  }

  return (
    <nav aria-label={t({ ko: '워크플로', en: 'Workflows' })} className={className}>
      <RowGroup
        heading={<SectionLabel icon={<ListTree />}>{t({ ko: '모듈 그래프 워크플로', en: 'Module graph workflows' })}</SectionLabel>}
        count={graphs.length}
        actions={(
          <>
            {onCreateFolder ? (
              <IconButton size="icon-sm" variant="ghost" onClick={onCreateFolder} disabled={!canEdit} label={t({ ko: '폴더 만들기', en: 'New folder' })}>
                <FolderPlus />
              </IconButton>
            ) : null}
            {onImportWorkflow ? (
              <>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json,.conai-workflow.json"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0]
                    event.currentTarget.value = ''
                    if (file) onImportWorkflow(file)
                  }}
                />
                <IconButton size="icon-sm" variant="ghost" onClick={() => importInputRef.current?.click()} disabled={!canEdit} label={t({ ko: '워크플로 가져오기', en: 'Import workflow' })}>
                  <Upload />
                </IconButton>
              </>
            ) : null}
            {onCreateWorkflow ? (
              <IconButton size="icon-sm" variant="ghost" onClick={onCreateWorkflow} disabled={!canEdit} label={t({ ko: '새 워크플로', en: 'New workflow' })}>
                <Plus />
              </IconButton>
            ) : null}
          </>
        )}
      >
        <div className="py-2">{searchField}</div>
        {rows}
      </RowGroup>
    </nav>
  )
}

import { CONTENT_PERMISSIONS } from '@conai/shared'
import { useEffect, useEffectEvent, useState } from 'react'
import type { StoredFileEntry, SystemFolderRootId } from '@conai/shared'
import { useSearchParams } from 'react-router-dom'
import { FolderKanban, Plus } from 'lucide-react'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { PageToolbar } from '@/components/common/page-toolbar'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingState } from '@/components/ui/loading-state'
import { SidebarNav } from '@/components/ui/sidebar'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { getStoredFile } from '@/lib/api-files'
import { getErrorMessage } from '@/lib/error-message'
import { FileBrowser } from './file-browser'
import { StoreFolderSidebarGroup } from './store-folders'
import { SystemFolderSidebarGroup, type SystemFolderLocation } from './system-folder-browser'
import { TrashBrowser, TrashSidebarItem, type TrashTab } from './trash-browser'
import { WorkspaceBrowser } from './workspace-browser'
import { WorkspaceProjectDialog } from './workspace-dialogs'
import { useWorkspaceProjects, WorkspaceSidebarGroup } from './workspace-projects'

const SYSTEM_ROOTS: readonly SystemFolderRootId[] = ['recycle-bin', 'uploads', 'save', 'temp', 'logs']

/** `?view=workspaces` without a project: open the newest one, or offer to make the first. */
function WorkspaceLanding({ onProject, onCreate, onStore, onTrash, onSystem }: { onProject: (id: string) => void; onCreate: (() => void) | undefined; onStore: (id: string | null) => void; onTrash: () => void; onSystem: (location: SystemFolderLocation) => void }) {
  const { t } = useI18n()
  const auth = useAuthStatusQuery()
  const { projects, query } = useWorkspaceProjects()
  const first = projects[0]?.id
  useEffect(() => { if (first) onProject(first) }, [first, onProject])
  return (
    <PageWithSidebar
      storageKey="files"
      sidebarLabel={t({ ko: '파일함', en: 'Files' })}
      sidebar={(
        <SidebarNav aria-label={t({ ko: '폴더', en: 'Folders' })}>
          <WorkspaceSidebarGroup activeId={null} onOpen={onProject} onCreate={onCreate} />
          <StoreFolderSidebarGroup activeId={undefined} onOpen={onStore} />
          <TrashSidebarItem active={false} onOpen={onTrash} />
          {auth.data?.isAdmin ? <SystemFolderSidebarGroup active={null} onOpen={(root) => onSystem({ root, path: '' })} /> : null}
        </SidebarNav>
      )}
      toolbar={<PageToolbar sticky title={t('pageAccessCatalog.files')} />}
    >
      {query.isPending || first ? <LoadingState /> : (
        <EmptyState
          icon={FolderKanban}
          title={t({ ko: '아직 작업 공간이 없어', en: 'No workspaces yet' })}
          action={onCreate ? <Button size="sm" onClick={onCreate}><Plus />{t({ ko: '새 작업 공간', en: 'New workspace' })}</Button> : undefined}
        />
      )}
    </PageWithSidebar>
  )
}

export function FilesPage() {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [params, setParams] = useSearchParams()
  const auth = useAuthStatusQuery()
  const canCreateProject = auth.data?.permissionKeys?.includes(CONTENT_PERMISSIONS.edit) === true
  const [creating, setCreating] = useState(false)
  const openProject = (id: string) => setParams({ view: 'workspaces', workspace: id })
  const openStore = (folder: string | null) => setParams(folder ? { folder } : {})
  const openTrash = (tab?: TrashTab) => setParams(tab === 'system' ? { view: 'trash', tab: 'system' } : { view: 'trash' })
  const openSystem = (location: SystemFolderLocation) => {
    if (location.root === 'recycle-bin') { openTrash('system'); return }
    setParams(location.path ? { system: location.root, path: location.path } : { system: location.root })
  }
  // `?file=`: its folder replaces it in the address, with the file's window open there once.
  const fileId = params.get('file')
  const [linkedFile, setLinkedFile] = useState<StoredFileEntry | null>(null)
  const openLinked = useEffectEvent((entry: StoredFileEntry | null) => {
    const folder = entry?.kind === 'folder' ? entry.id : entry?.parentId
    setLinkedFile(entry?.kind === 'file' ? entry : null)
    setParams(folder ? { folder } : {}, { replace: true })
  })
  const failLinked = useEffectEvent((error: unknown) => {
    showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '파일을 열지 못했어.', en: 'Could not open the file.' })) })
    openLinked(null)
  })
  useEffect(() => {
    if (!fileId) {
      setLinkedFile(null)
      return
    }
    let left = false
    getStoredFile(fileId).then((entry) => { if (!left) openLinked(entry) }, (error: unknown) => { if (!left) failLinked(error) })
    return () => { left = true }
  }, [fileId])
  const createProject = canCreateProject ? () => setCreating(true) : undefined
  const projectDialog = (
    <WorkspaceProjectDialog open={creating} project={null} canEdit={canCreateProject} onClose={() => setCreating(false)} onSaved={(project) => { setCreating(false); openProject(project.id) }} />
  )

  if (fileId) return <LoadingState />

  if (params.get('view') === 'trash' || params.get('system') === 'recycle-bin') {
    const tab: TrashTab = params.get('system') === 'recycle-bin' || params.get('tab') === 'system' ? 'system' : 'files'
    return (
      <>
        <TrashBrowser
          tab={tab}
          onTabChange={openTrash}
          sidebar={(
            <SidebarNav aria-label={t({ ko: '폴더', en: 'Folders' })}>
              <WorkspaceSidebarGroup activeId={null} onOpen={openProject} onCreate={createProject} />
              <StoreFolderSidebarGroup activeId={undefined} onOpen={openStore} />
              <TrashSidebarItem active onOpen={() => openTrash()} />
              {auth.data?.isAdmin ? <SystemFolderSidebarGroup active={null} onOpen={(root) => openSystem({ root, path: '' })} /> : null}
            </SidebarNav>
          )}
        />
        {projectDialog}
      </>
    )
  }

  if (params.get('view') === 'workspaces') {
    const workspace = params.get('workspace')
    return (
      <>
        {workspace ? (
          <WorkspaceBrowser
            key={workspace}
            projectId={workspace}
            dir={params.get('dir') ?? ''}
            onNavigate={(dir) => setParams(dir ? { view: 'workspaces', workspace, dir } : { view: 'workspaces', workspace })}
            onProject={openProject}
            onCreateProject={createProject}
            onStore={openStore}
            onOpenTrash={() => openTrash()}
            onSystem={openSystem}
          />
        ) : <WorkspaceLanding onProject={(id) => setParams({ view: 'workspaces', workspace: id }, { replace: true })} onCreate={createProject} onStore={openStore} onTrash={() => openTrash()} onSystem={openSystem} />}
        {projectDialog}
      </>
    )
  }
  const parentId = params.get('folder') || null
  // `system` + `path`: a server folder (admins) instead of the store.
  const systemRoot = params.get('system')
  const system = systemRoot && SYSTEM_ROOTS.includes(systemRoot as SystemFolderRootId)
    ? { root: systemRoot as SystemFolderRootId, path: params.get('path') ?? '' }
    : null
  return (
    <>
      <FileBrowser
        key={system ? 'system' : `shared:${parentId ?? 'root'}`}
        parentId={parentId}
        workspaces={{ onOpen: openProject, onCreate: createProject }}
        onOpenTrash={() => openTrash()}
        onNavigate={openStore}
        system={system}
        onSystemNavigate={openSystem}
        initialPreview={linkedFile}
      />
      {projectDialog}
    </>
  )
}

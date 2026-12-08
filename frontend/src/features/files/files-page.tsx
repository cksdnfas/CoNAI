import { CONTENT_PERMISSIONS } from '@conai/shared'
import { useCallback, useEffect, useState } from 'react'
import type { SystemFolderRootId } from '@conai/shared'
import { useSearchParams } from 'react-router-dom'
import { FolderKanban, Music, Plus } from 'lucide-react'
import { PageWithSidebar } from '@/components/common/page-with-sidebar'
import { PageToolbar } from '@/components/common/page-toolbar'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { LoadingState } from '@/components/ui/loading-state'
import { SidebarNav } from '@/components/ui/sidebar'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { AudioLibraryBrowser } from './audio-library-browser'
import { AudioMountDialog, AudioMountSidebarGroup, useAudioMounts } from './audio-mounts-sidebar'
import { FileBrowser } from './file-browser'
import { StoreFolderSidebarGroup } from './store-folders'
import { SystemFolderSidebarGroup, type SystemFolderLocation } from './system-folder-browser'
import { TrashBrowser, TrashSidebarItem, type TrashTab } from './trash-browser'
import { WorkspaceBrowser } from './workspace-browser'
import { WorkspaceProjectDialog } from './workspace-dialogs'
import { useWorkspaceProjects, WorkspaceSidebarGroup } from './workspace-projects'

const SYSTEM_ROOTS: readonly SystemFolderRootId[] = ['recycle-bin', 'uploads', 'save', 'temp', 'logs']

/** `?view=audio` without a folder: open the first mounted one, or offer to mount one. */
function AudioLanding({ onAudio, onProject, onCreate, onStore, onTrash, onSystem }: { onAudio: (id: string, replace?: boolean) => void; onProject: (id: string) => void; onCreate: (() => void) | undefined; onStore: (id: string | null) => void; onTrash: () => void; onSystem: (location: SystemFolderLocation) => void }) {
  const { t } = useI18n()
  const auth = useAuthStatusQuery()
  const { mounts, query, canEdit } = useAudioMounts()
  const [mounting, setMounting] = useState(false)
  const first = mounts[0]?.folderId
  useEffect(() => { if (first) onAudio(first, true) }, [first, onAudio])
  return (
    <PageWithSidebar
      storageKey="files"
      sidebarLabel={t({ ko: '파일 보관함', en: 'Files' })}
      sidebar={(
        <SidebarNav aria-label={t({ ko: '폴더', en: 'Folders' })}>
          <WorkspaceSidebarGroup activeId={null} onOpen={onProject} onCreate={onCreate} />
          <AudioMountSidebarGroup activeId={undefined} onOpen={onAudio} onOpenStore={onStore} />
          <StoreFolderSidebarGroup activeId={undefined} onOpen={onStore} />
          <TrashSidebarItem active={false} onOpen={onTrash} />
          {auth.data?.isAdmin ? <SystemFolderSidebarGroup active={null} onOpen={(root) => onSystem({ root, path: '' })} /> : null}
        </SidebarNav>
      )}
      toolbar={<PageToolbar sticky title={t({ ko: '오디오', en: 'Audio' })} />}
    >
      {query.isPending || first ? <LoadingState /> : (
        <EmptyState
          icon={Music}
          title={t({ ko: '마운트된 오디오 폴더가 없어', en: 'No mounted audio folders' })}
          action={canEdit ? <Button size="sm" onClick={() => setMounting(true)}><Plus />{t({ ko: '폴더 마운트', en: 'Mount folder' })}</Button> : undefined}
        />
      )}
      <AudioMountDialog open={mounting} onClose={() => setMounting(false)} onMounted={(id) => { setMounting(false); onAudio(id) }} />
    </PageWithSidebar>
  )
}

/** `?view=workspaces` without a project: open the newest one, or offer to make the first. */
function WorkspaceLanding({ onProject, onCreate, onStore, onAudio, onTrash, onSystem }: { onProject: (id: string) => void; onCreate: (() => void) | undefined; onStore: (id: string | null) => void; onAudio: (id: string) => void; onTrash: () => void; onSystem: (location: SystemFolderLocation) => void }) {
  const { t } = useI18n()
  const auth = useAuthStatusQuery()
  const { projects, query } = useWorkspaceProjects()
  const first = projects[0]?.id
  useEffect(() => { if (first) onProject(first) }, [first, onProject])
  return (
    <PageWithSidebar
      storageKey="files"
      sidebarLabel={t({ ko: '파일 보관함', en: 'Files' })}
      sidebar={(
        <SidebarNav aria-label={t({ ko: '폴더', en: 'Folders' })}>
          <WorkspaceSidebarGroup activeId={null} onOpen={onProject} onCreate={onCreate} />
          <AudioMountSidebarGroup activeId={undefined} onOpen={onAudio} onOpenStore={onStore} />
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
  const [params, setParams] = useSearchParams()
  const auth = useAuthStatusQuery()
  const canCreateProject = auth.data?.permissionKeys?.includes(CONTENT_PERMISSIONS.edit) === true
  const [creating, setCreating] = useState(false)
  const openProject = (id: string) => setParams({ view: 'workspaces', workspace: id })
  const openStore = (folder: string | null) => setParams(folder ? { folder } : {})
  const openAudio = useCallback((folder: string, replace = false) => setParams({ view: 'audio', folder }, { replace }), [setParams])
  const openTrash = (tab?: TrashTab) => setParams(tab === 'system' ? { view: 'trash', tab: 'system' } : { view: 'trash' })
  const openSystem = (location: SystemFolderLocation) => {
    if (location.root === 'recycle-bin') { openTrash('system'); return }
    setParams(location.path ? { system: location.root, path: location.path } : { system: location.root })
  }
  const createProject = canCreateProject ? () => setCreating(true) : undefined
  const projectDialog = (
    <WorkspaceProjectDialog open={creating} project={null} canEdit={canCreateProject} onClose={() => setCreating(false)} onSaved={(project) => { setCreating(false); openProject(project.id) }} />
  )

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
              <AudioMountSidebarGroup activeId={undefined} onOpen={openAudio} onOpenStore={openStore} />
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
            onAudio={openAudio}
            onOpenTrash={() => openTrash()}
            onSystem={openSystem}
          />
        ) : <WorkspaceLanding onProject={(id) => setParams({ view: 'workspaces', workspace: id }, { replace: true })} onCreate={createProject} onStore={openStore} onAudio={openAudio} onTrash={() => openTrash()} onSystem={openSystem} />}
        {projectDialog}
      </>
    )
  }
  if (params.get('view') === 'audio') {
    const folder = params.get('folder')
    return (
      <>
        {folder ? (
          <AudioLibraryBrowser folderId={folder} onNavigate={openAudio} onStore={openStore} onOpenTrash={() => openTrash()} onSystem={openSystem} workspaces={{ onOpen: openProject, onCreate: createProject }} />
        ) : <AudioLanding onAudio={openAudio} onProject={openProject} onCreate={createProject} onStore={openStore} onTrash={() => openTrash()} onSystem={openSystem} />}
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
        onOpenAudio={openAudio}
        onOpenTrash={() => openTrash()}
        onNavigate={openStore}
        system={system}
        onSystemNavigate={openSystem}
      />
      {projectDialog}
    </>
  )
}

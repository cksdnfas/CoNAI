import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { isPublicWorkflowPage } from '@/lib/public-workflow-scope'

/** What the attach window offers this account: its own files (첨부), and the library with the file store (라이브러리). */
export function useAttachAccess() {
  const { canAttach: holdsAttach, canBrowseLibrary } = useFeaturePermissions()
  // A published workflow's page grants the inputs it needs, as the server does.
  const canAttach = holdsAttach || isPublicWorkflowPage()
  return { canAttach, canBrowseLibrary, canPick: canAttach || canBrowseLibrary }
}

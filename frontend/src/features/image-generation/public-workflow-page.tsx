import { lazy, Suspense } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Navigate, useLocation, useParams } from 'react-router-dom'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { LoadingState } from '@/components/ui/loading-state'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { getPublicWorkflow } from '@/lib/api-public-workflows'
import { getErrorMessage } from './image-generation-shared'
import { GenerationLayoutProvider } from './layout/generation-layout-context'

const PublicComfyWorkflowPageLazy = lazy(() => import('./public-comfy-workflow-page').then((module) => ({ default: module.PublicComfyWorkflowPage })))
const PublicGraphWorkflowPageLazy = lazy(() => import('@/features/module-graph/public-graph-workflow-page').then((module) => ({ default: module.PublicGraphWorkflowPage })))

/** A workflow shared by link: the ComfyUI or the node workflow holding the address. */
export function PublicWorkflowPage() {
  const { slug = '' } = useParams()
  const location = useLocation()
  const { t } = useI18n()
  const authStatusQuery = useAuthStatusQuery()
  const workflowQuery = useQuery({
    queryKey: ['public-workflow', slug],
    queryFn: () => getPublicWorkflow(slug),
    enabled: slug.trim().length > 0 && authStatusQuery.data?.hasCredentials === true && authStatusQuery.data.authenticated === true,
    // The limit notice counts the viewer's active runs, so it follows them until they finish.
    refetchInterval: (query) => ((query.state.data?.viewer_queue_role_active ?? 0) > 0 ? 5_000 : false),
  })

  if (authStatusQuery.isLoading) {
    return <div className="ui-tone-plinth min-h-[40vh] animate-pulse rounded-sm" />
  }

  if (authStatusQuery.data?.hasCredentials === false) {
    return (
      <Alert variant="destructive">
        <AlertTitle>{t({ ko: '게스트 로그인 전용 페이지야', en: 'Guest login only' })}</AlertTitle>
        <AlertDescription>{t({ ko: '로컬 인증과 게스트 계정 설정이 필요해.', en: 'Requires local authentication and guest account setup.' })}</AlertDescription>
      </Alert>
    )
  }

  if (authStatusQuery.data?.hasCredentials && authStatusQuery.data.authenticated !== true) {
    const nextPath = `${location.pathname}${location.search}` || '/'
    return <Navigate to={`/login?next=${encodeURIComponent(nextPath)}`} replace />
  }

  const workflow = workflowQuery.data
  const loading = <LoadingState variant="inline" label={t({ ko: '공용 워크플로우 불러오는 중…', en: 'Loading public workflow…' })} />
  return (
    <>
      {workflowQuery.isError ? (
        <Alert variant="destructive" className="my-4">
          <AlertTitle>{t({ ko: '공용 워크플로우를 불러오지 못했어', en: 'Failed to load the public workflow' })}</AlertTitle>
          <AlertDescription>{getErrorMessage(workflowQuery.error, t({ ko: '공용 워크플로우 조회 실패', en: 'Failed to load the public workflow' }))}</AlertDescription>
        </Alert>
      ) : null}
      {workflow ? (
        <GenerationLayoutProvider>
          <Suspense fallback={loading}>
            {workflow.engine === 'graph'
              ? <PublicGraphWorkflowPageLazy key={slug} slug={slug} workflow={workflow} refetch={workflowQuery.refetch} />
              : <PublicComfyWorkflowPageLazy key={slug} slug={slug} workflow={workflow} refetch={workflowQuery.refetch} />}
          </Suspense>
        </GenerationLayoutProvider>
      ) : workflowQuery.isLoading ? loading : null}
    </>
  )
}

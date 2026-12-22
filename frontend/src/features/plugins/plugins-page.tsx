import { CONTENT_PERMISSIONS, type PluginPage } from '@conai/shared'
import { useCallback, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ChevronRight, Files, History, Puzzle, ShieldCheck } from 'lucide-react'
import { pluginPageIcon } from './plugin-page-icon'
import { ListPager } from '@/components/common/list-pager'
import { PageToolbar } from '@/components/common/page-toolbar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { IconButton } from '@/components/ui/icon-button'
import { ListRow } from '@/components/ui/list-row'
import { LoadingState } from '@/components/ui/loading-state'
import { Modal, ModalBody } from '@/components/ui/modal'
import { RowGroup } from '@/components/ui/row-group'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { FILES_QUERY_KEY, getStoredFile } from '@/lib/api-files'
import { usePluginList } from './use-plugin-list'
import { PluginAppRequestList, usePendingAppRequests, usePluginAppRequests } from './plugin-app-requests'
import { PluginManagement } from './plugin-management'
import { PluginReviewModal } from './plugin-review'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { pageAction, pageFreeText, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import type { PluginManagementPage } from './plugin-authoring'
import { pageTakesFiles } from './use-plugin-pages'

const HISTORY_PAGE = 20

/** Every app operation plugins asked for, newest first, 20 a page. */
function AppRequestHistory({ open, onClose, pluginName, onReview }: { open: boolean; onClose: () => void; pluginName: (id: string) => string; onReview: (id: string) => void }) {
  const { t } = useI18n()
  const [offset, setOffset] = useState(0)
  const requests = usePluginAppRequests(offset)
  // Read the page once: React Compiler memoized `requests.data?.requests.length` and `requests.data!.nextOffset!` as
  // plain `requests.data.…` reads during render, which threw before the first page arrived and broke /extensions.
  const items = requests.data?.requests
  const nextOffset = requests.data?.nextOffset ?? null
  return (
    <Modal open={open} onClose={onClose} title={t({ ko: '작업 기록', en: 'Operation history' })} size="lg">
      <ModalBody spacing="sm">
        {requests.isPending ? <LoadingState /> : requests.error ? <ErrorState error={requests.error} onRetry={() => void requests.refetch()} /> : null}
        {items?.length === 0 ? <EmptyState icon={History} title={t({ ko: '아직 작업이 없어', en: 'No operations yet' })} /> : null}
        <div><PluginAppRequestList requests={items ?? []} pluginName={pluginName} onReview={onReview} /></div>
        <ListPager hasPrevious={offset > 0} hasNext={nextOffset !== null} onPrevious={() => setOffset(Math.max(0, offset - HISTORY_PAGE))} onNext={() => { if (nextOffset !== null) setOffset(nextOffset) }} />
      </ModalBody>
    </Modal>
  )
}

/** The plugin page: pending operations and one plugin list, with management controls for administrators. */
export function PluginsPage() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const auth = useAuthStatusQuery()
  const plugins = usePluginList()
  const requests = usePendingAppRequests()
  const [history, setHistory] = useState(false)
  const [reviewId, setReviewId] = useState<string | null>(null)
  const closeReview = useCallback(() => setReviewId(null), [])
  const files = params.get('files') ?? ''
  const contextParams = new URLSearchParams()
  if (files) contextParams.set('files', files)
  const clearFiles = () => setParams((previous) => { const next = new URLSearchParams(previous); next.delete('files'); return next })
  const enabled = (plugins.data ?? []).filter((plugin) => plugin.enabled)
  const pluginName = (id: string) => plugins.data?.find((plugin) => plugin.manifest.id === id)?.manifest.name ?? id
  const pending = (requests.data?.requests ?? []).filter((request) => request.status === 'pending')
  const fileCount = files ? files.split(',').filter(Boolean).length : 0
  const pageOpenBlocked = fileCount && !auth.data?.permissionKeys.includes(CONTENT_PERMISSIONS.read)
    ? t({ ko: '파일 조회 권한이 필요해', en: 'File access required' }) : null
  // The carried files' names decide which pages are offered. 20 is what one page opens; a file that is gone counts for nothing.
  const lookups = useQueries({ queries: (pageOpenBlocked ? [] : [...new Set(files.split(',').filter(Boolean))].slice(0, 20)).map((id) => ({ queryKey: [...FILES_QUERY_KEY, 'entry', id], queryFn: () => getStoredFile(id), retry: false })) })
  const namesPending = lookups.some((lookup) => lookup.isPending)
  const names = lookups.flatMap((lookup) => lookup.data ? [lookup.data.name] : [])
  const takes = names.length ? (page: PluginPage) => pageTakesFiles(page, names) : undefined
  const pages = enabled.flatMap(({ manifest }) => manifest.pages.filter((page) => page.menu !== false && (!takes || takes(page))).map((page) => {
    // A page opened with files needs file access.
    return { manifest, page, blocked: pageOpenBlocked }
  }))

  const chatPages = pages.slice(0, 100)
  const assistantPage: PluginManagementPage = {
    localRevision: JSON.stringify([files]),
    data: { pages: chatPages.map(({ manifest, page, blocked }) => ({ pluginId: manifest.id, pageId: page.id, plugin: pageFreeText(manifest.name), title: pageFreeText(page.title), blocked: !!blocked })) },
    actions: pages.some(({ blocked }) => !blocked) ? [pageAction('plugins.open', t({ ko: '플러그인 열기', en: 'Open plugin' }), t({ ko: 'data.pages의 플러그인과 페이지를 열어. 승인 요청은 사람이 검토해.', en: 'Open a page in data.pages. Pending requests remain human-only.' }), pageObject({ pluginId: pageText(48), pageId: pageText(48) }, ['pluginId', 'pageId']))] : [],
    applyAction: async (id, args) => {
      const target = pages.find(({ manifest, page, blocked }) => !blocked && manifest.id === args.pluginId && page.id === args.pageId)
      if (id !== 'plugins.open' || !target) throw new Error('열 수 있는 플러그인 페이지를 찾지 못했어.')
      navigate(`/ext/${target.manifest.id}/${target.page.id}${contextParams.size ? `?${contextParams.toString()}` : ''}`)
    },
  }
  useChatPageRegistration({
    kind: 'page', title: t({ ko: '플러그인', en: 'Plugins' }), resourceId: 'extensions', fields: [],
    ...assistantPage,
    apply: () => {},
    applyAction: async (id, args, assertCurrent) => { assertCurrent(); await assistantPage.applyAction(id, args) },
  })

  return (
    <div className="pb-6">
      <PageToolbar
        title={t('pageAccessCatalog.extensions')}
        start={fileCount ? (
          <div className="flex flex-wrap items-center gap-1">
            <Chip tone="muted" onRemove={clearFiles} removeLabel={t({ ko: '파일 연결 빼기', en: 'Remove files' })}><Files />{t({ ko: '파일 {count}개', en: '{count} files' }, { count: fileCount })}</Chip>
          </div>
        ) : null}
        actions={(
          <>
            <IconButton variant="ghost" label={t({ ko: '작업 기록', en: 'Operation history' })} onClick={() => setHistory(true)}><History /></IconButton>
          </>
        )}
      />
      <div className="space-y-8">
        {pending.length ? (
          <RowGroup heading={t({ ko: '승인 대기', en: 'Awaiting approval' })} count={pending.length} headingClassName="text-warning">
            {pending.map((request) => (
              <ListRow
                key={request.id}
                size="lg"
                leading={<ShieldCheck className="size-4 text-warning" aria-hidden />}
                trailing={<Button size="sm" variant="secondary" onClick={() => setReviewId(request.id)}>{t({ ko: '검토', en: 'Review' })}</Button>}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="flex min-w-0 items-center gap-2"><span className="truncate font-semibold">{request.label}</span>{request.scope === 'generate' ? <Badge variant="warning">{t({ ko: '비용 발생', en: 'Costs' })}</Badge> : null}</span>
                  <span className="truncate text-xs text-muted-foreground">{[pluginName(request.pluginId), request.project?.name, request.tool].filter(Boolean).join(' · ')}</span>
                </span>
              </ListRow>
            ))}
          </RowGroup>
        ) : null}

        {namesPending ? <LoadingState /> : auth.data?.isAdmin ? <PluginManagement assistantPage={assistantPage} pageContext={{ search: contextParams.toString(), blocked: pageOpenBlocked, takes }} /> : plugins.isPending ? <LoadingState /> : plugins.error ? <ErrorState error={plugins.error} onRetry={() => void plugins.refetch()} /> : pages.length === 0 ? (
          <EmptyState icon={Puzzle} title={takes ? t({ ko: '이 파일을 여는 플러그인이 없어', en: 'No plugin opens this file' }) : t({ ko: '쓸 수 있는 플러그인이 없어', en: 'No plugins available' })} />
        ) : (
          <RowGroup heading={t({ ko: '도구', en: 'Tools' })} count={pages.length}>
            {pages.map(({ manifest, page, blocked }) => {
              const Icon = pluginPageIcon(page.icon)
              return (
                <ListRow
                  key={`${manifest.id}/${page.id}`}
                  asChild
                  interactive
                  size="lg"
                  leading={<Icon className="size-4 text-muted-foreground" aria-hidden />}
                  trailing={<ChevronRight className="size-4" aria-hidden />}
                >
                  <button type="button" disabled={!!blocked} onClick={() => navigate(`/ext/${manifest.id}/${page.id}${contextParams.size ? `?${contextParams.toString()}` : ''}`)}>
                    <span className="flex min-w-0 flex-col">
                      <span className="flex min-w-0 items-center gap-2"><span className="truncate font-semibold">{page.title}</span>{blocked ? <Chip size="sm" tone="muted">{blocked}</Chip> : null}</span>
                      {manifest.name.trim().toLowerCase() !== page.title.trim().toLowerCase() ? <span className="truncate text-xs text-muted-foreground">{manifest.name}</span> : null}
                    </span>
                  </button>
                </ListRow>
              )
            })}
          </RowGroup>
        )}

      </div>
      <AppRequestHistory open={history} onClose={() => setHistory(false)} pluginName={pluginName} onReview={(id) => { setHistory(false); setReviewId(id) }} />
      {reviewId ? <PluginReviewModal
        onClose={closeReview}
        proposals={[]}
        requests={pending}
        initialKey={`r:${reviewId}`}
        busy={false}
        closed={false}
        onApply={() => undefined}
        onDiscard={() => undefined}
      /> : null}
    </div>
  )
}

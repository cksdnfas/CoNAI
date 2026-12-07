import { useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { ExternalLink, FileText, GitBranch, Globe, Link2, PackageCheck, Puzzle, RefreshCw, ServerCog, TriangleAlert, Upload, Webhook, Wrench } from 'lucide-react'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { EmptyState } from '@/components/ui/empty-state'
import type { InstalledPlugin, PluginInstallResult, PluginServerStatus, PluginSourceProvider } from '@conai/shared'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { ErrorState } from '@/components/ui/error-state'
import { FieldInfo } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { ListRow } from '@/components/ui/list-row'
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal'
import { ResourceRow, ResourceRowStat, ResourceRowStatus } from '@/components/ui/resource-row'
import { RowGroup } from '@/components/ui/row-group'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Switch } from '@/components/ui/switch'
import { SwitchLine } from '@/components/ui/switch-line'
import { Text } from '@/components/ui/text'
import { Tip } from '@/components/ui/tooltip'
import { copyTextToClipboard } from '@/lib/clipboard'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { pageAction, pageChoice, pageFreeText, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { resolveStreamFallbackInterval } from '@/features/runtime-events/runtime-event-fallback'
import { useRuntimeEventStream } from '@/features/runtime-events/use-runtime-event-stream'
import { useI18n } from '@/i18n'
import { BUNDLED_PLUGINS_QUERY_KEY, checkPluginSources, getBundledPluginStatus, listPlugins, pluginRequest, PLUGINS_QUERY_KEY, PUBLIC_PLUGIN_PAGES_QUERY_KEY, setPluginPagePublic, syncBundledPlugins, unlinkPluginSource } from '@/lib/api-plugins'
import { getErrorMessage } from '@/lib/error-message'
import { PluginAuthoring, type PluginManagementPage } from './plugin-authoring'
import { PluginSourceInstall, usePluginSourceInstall } from './plugin-source-install'
import { createPluginDraft, downloadPluginPackage, PLUGIN_DRAFTS_QUERY_KEY } from '@/lib/api-plugin-authoring'
import { createRandomUuid } from '@/lib/random-uuid'

/** Settings › 플러그인 관리 and the 플러그인 page: install a package, switch plugins on and off, see what each may do, remove one. */
export function PluginManagement({ assistantPage, pageContext }: { assistantPage?: PluginManagementPage; pageContext?: { search: string; blocked: string | null } } = {}) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [, setParams] = useSearchParams()
  const cache = useQueryClient()
  const confirm = useConfirm()
  const auth = useAuthStatusQuery()
  const isAdmin = auth.data?.isAdmin === true
  const { showSnackbar } = useSnackbar()
  // A server module comes up a moment after it is turned on: `plugin.server.changed` follows it; polling is the stream fallback.
  const { status: streamStatus } = useRuntimeEventStream()
  const plugins = useQuery({ queryKey: PLUGINS_QUERY_KEY, queryFn: listPlugins, refetchInterval: (query) => resolveStreamFallbackInterval(streamStatus, query.state.data?.some((plugin) => plugin.server?.state === 'starting') ? 1000 : false) })
  const fileInput = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [detail, setDetail] = useState<string | null>(null)
  const opened = plugins.data?.find((plugin) => plugin.manifest.id === detail) ?? null
  const run = async (operation: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await operation(); await plugins.refetch() }
    catch (reason) { setError(getErrorMessage(reason, t({ ko: '플러그인 작업에 실패했어.', en: 'Plugin operation failed.' }))) }
    finally { setBusy(false); if (fileInput.current) fileInput.current.value = '' }
  }
  // Official packages follow the app build at startup; an admin can also apply them on demand, and one that could not be applied is listed here.
  const bundled = useQuery({ queryKey: BUNDLED_PLUGINS_QUERY_KEY, queryFn: getBundledPluginStatus, enabled: isAdmin })
  const bundledFailures = bundled.data?.failures ?? []
  const retryBundled = () => run(async () => {
    const status = await syncBundledPlugins()
    cache.setQueryData(BUNDLED_PLUGINS_QUERY_KEY, status)
    showSnackbar({
      tone: status.failures.length ? 'error' : 'info',
      message: status.failures.length
        ? t({ ko: '공식 플러그인 {count}개를 아직 적용하지 못했어.', en: '{count} official plugins still could not be applied.' }, { count: status.failures.length })
        : status.updated?.length
          ? t({ ko: '공식 플러그인 {count}개를 업데이트했어. 열려 있는 플러그인 화면은 다시 열어줘.', en: 'Updated {count} official plugins. Reopen any plugin page that is open.' }, { count: status.updated.length })
          : t({ ko: '공식 플러그인이 이미 최신이야.', en: 'Official plugins are already up to date.' }),
    })
  })
  const setEnabled = (plugin: InstalledPlugin, enabled: boolean) => run(async () => {
    const { manifest } = plugin
    await pluginRequest(`/${manifest.id}/enabled`, 'PUT', { enabled })
  })
  // A shared page opens at /public/ext/… for every signed-in account and lends what its package declares (appTools,
  // server actions, capabilities) to each viewer; everything else still runs with the viewer's own permissions.
  const lentFeatures = (plugin: InstalledPlugin) => [...(plugin.manifest.appTools ?? []), ...(plugin.manifest.appRoutes ?? []), ...(plugin.manifest.serverActions ?? []).map((action) => action.tool), ...plugin.manifest.capabilities.filter((capability) => capability !== 'server')]
    .filter((name, index, all) => all.indexOf(name) === index)
  const shareTip = (plugin: InstalledPlugin) => {
    const lent = lentFeatures(plugin)
    return (
      <>
        <span className="block">{t({ ko: '공용 페이지: 로그인한 누구나 열 수 있어', en: 'Shared page: any signed-in account can open it' })}</span>
        {lent.length ? <span className="block font-mono font-normal text-muted-foreground">{t({ ko: '권한 없이 쓰는 기능', en: 'Usable without own permission' })}: {lent.join(', ')}</span> : null}
      </>
    )
  }
  const publicPageUrl = (pluginId: string, pageId: string) => `${window.location.origin}${window.location.pathname}#/public/ext/${pluginId}/${pageId}`
  const setPagePublic = (plugin: InstalledPlugin, pageId: string, value: boolean) => run(async () => {
    await setPluginPagePublic(plugin.manifest.id, pageId, value)
    await cache.invalidateQueries({ queryKey: PUBLIC_PLUGIN_PAGES_QUERY_KEY })
  })
  // Pages whose share no longer lends (an update changed the declarations), shared again under the current list.
  const reshareStale = (plugin: InstalledPlugin) => run(async () => {
    for (const pageId of plugin.publicLendStale ?? []) await setPluginPagePublic(plugin.manifest.id, pageId, true)
    await cache.invalidateQueries({ queryKey: PUBLIC_PLUGIN_PAGES_QUERY_KEY })
  })
  const pageTitles = (plugin: InstalledPlugin, pageIds: string[]) => pageIds.map((id) => plugin.manifest.pages.find((page) => page.id === id)?.title ?? id).join(', ')
  const copyPublicPageUrl = async (pluginId: string, pageId: string) => {
    try {
      await copyTextToClipboard(publicPageUrl(pluginId, pageId))
      showSnackbar({ tone: 'info', message: t({ ko: '공용 페이지 주소를 복사했어.', en: 'Copied the shared page address.' }) })
    } catch { showSnackbar({ tone: 'error', message: t({ ko: '주소를 복사하지 못했어.', en: 'Could not copy the address.' }) }) }
  }
  const showInstallResult = (result: PluginInstallResult) => {
    const { name, version } = result.plugin.manifest
    showSnackbar({
      tone: result.reenable ? 'error' : 'info',
      message: result.reenable
        ? t({ ko: '{name} {version}로 복구했어. 다시 켜줘.', en: 'Recovered {name} to {version}. Enable it again.' }, { name, version })
        : result.updated ? t({ ko: '{name} {version}로 업데이트했어.', en: 'Updated {name} to {version}.' }, { name, version }) : t({ ko: '{name}을 설치했어.', en: 'Installed {name}.' }, { name }),
    })
  }
  const install = (file: File) => run(async () => {
    const body = new FormData(); body.append('package', file)
    const result = await pluginRequest<PluginInstallResult>('/install', 'POST', body)
    showInstallResult(result)
  })
  const remove = (plugin: InstalledPlugin) => run(async () => {
    const description = plugin.manifest.server
      ? t({ ko: '플러그인 코드와 플러그인 데이터를 지워. 파일함의 결과 파일은 남아.', en: 'Removes the plugin code and its data. Your files are kept.' })
      : t({ ko: '플러그인 코드를 지워. 파일함의 결과 파일은 남아.', en: 'Removes the plugin code. Your files are kept.' })
    if (!await confirm({ title: t({ ko: '{name} 제거', en: 'Remove {name}' }, { name: plugin.manifest.name }), description, confirmLabel: t({ ko: '제거', en: 'Remove' }), tone: 'destructive' })) return
    await pluginRequest(`/${plugin.manifest.id}`, 'DELETE')
    setDetail(null)
  })
  const sourceInstall = usePluginSourceInstall(async result => {
    showInstallResult(result)
    await plugins.refetch()
  })
  const linked = (plugins.data ?? []).filter(plugin => plugin.source)
  const removable = (plugins.data ?? []).filter(plugin => !plugin.bundled)
  const checking = useRef(false)
  const checkSources = async () => {
    if (busy || sourceInstall.busy || checking.current) throw new Error(t({ ko: '진행 중인 작업이 끝나면 다시 요청해줘.', en: 'Wait for the current operation to finish.' }))
    checking.current = true; setBusy(true); setError('')
    try {
      const results = await checkPluginSources()
      await plugins.refetch()
      const updates = results.filter(result => result.source.updateAvailable && !result.source.checkError).length
      const failed = results.filter(result => result.source.checkError).length
      showSnackbar({
        tone: failed ? 'error' : 'info',
        message: failed
          ? t({ ko: '업데이트 {updates}개를 찾았어. {failed}개는 확인하지 못했어.', en: 'Found {updates} updates. {failed} checks failed.' }, { updates, failed })
          : t({ ko: '업데이트 {count}개를 찾았어.', en: 'Found {count} updates.' }, { count: updates }),
      })
    } catch (reason) {
      setError(getErrorMessage(reason, t({ ko: '업데이트 확인에 실패했어.', en: 'Could not check for updates.' })))
      throw reason
    } finally { checking.current = false; setBusy(false) }
  }
  const reviewLinked = async (plugin: InstalledPlugin) => {
    if (!plugin.source) throw new Error(t({ ko: 'Git에 연결된 플러그인이 아니야.', en: 'This plugin is not linked to Git.' }))
    setDetail(null)
    await sourceInstall.openAndReview(plugin.source, plugin.manifest.id)
  }
  const unlink = (plugin: InstalledPlugin) => run(async () => {
    if (!await confirm({
      title: t({ ko: 'Git 연결 해제', en: 'Unlink Git source' }),
      description: t({ ko: '{name}의 Git 연결만 지워. 설치한 플러그인과 데이터는 그대로 남아.', en: 'Only removes the Git link for {name}. The installed plugin and its data are kept.' }, { name: plugin.manifest.name }),
      confirmLabel: t({ ko: '연결 해제', en: 'Unlink' }),
    })) return
    await unlinkPluginSource(plugin.manifest.id)
  })
  // Page data and arguments never carry URLs (shared page-data rule), so the repository travels as host/owner/repo.
  const sourcePage: PluginManagementPage = {
    localRevision: JSON.stringify([busy, detail, sourceInstall.input, sourceInstall.review?.reviewId, sourceInstall.busy, bundledFailures.length, assistantPage?.localRevision]),
    data: {
      ...assistantPage?.data,
      bundledFailures: bundledFailures.map(({ pluginId, error: reason }) => ({ pluginId, error: pageFreeText(reason) })),
      linkedPlugins: linked.slice(0, 80).map(({ manifest, source }) => ({
        pluginId: manifest.id, name: pageFreeText(manifest.name), version: manifest.version,
        repository: source!.url.replace(/^https:\/\//, ''), ref: source!.ref, path: source!.path, commit: source!.commit, latestCommit: source!.latestCommit,
        updateAvailable: source!.updateAvailable, modified: source!.modified, checkError: source!.checkError,
      })),
      linkedPluginCount: linked.length,
      plugins: (plugins.data ?? []).slice(0, 100).map(({ manifest, enabled, bundled }) => ({ pluginId: manifest.id, name: pageFreeText(manifest.name), version: manifest.version, enabled, official: !!bundled })),
      review: sourceInstall.input && sourceInstall.review ? {
        pluginId: sourceInstall.review.pluginId, version: sourceInstall.review.version, commit: sourceInstall.review.source.commit, server: sourceInstall.review.server,
        files: sourceInstall.review.files.filter(file => file.change !== 'unchanged').slice(0, 80).map(file => ({ ...file })),
        skippedCount: sourceInstall.review.skipped.length,
      } : null,
      error: sourceInstall.input ? sourceInstall.error : error,
    },
    actions: [
      pageAction('plugin_source.check', t({ ko: '업데이트 확인', en: 'Check for updates' }), 'Check all linked public Git repositories for updates. Installs nothing.'),
      pageAction('plugin_source.review', t({ ko: 'Git 패키지 검토', en: 'Review Git package' }), 'Review a linked plugin (pluginId) or a public Git repository (host/owner/repo without scheme, e.g. github.com/owner/repo; provider only for hosts other than github.com, gitlab.com, codeberg.org; optional ref and folder). Installs nothing.', pageObject({
        pluginId: pageText(48), repository: pageText(2000), provider: pageChoice(['github', 'gitlab', 'gitea']), ref: pageText(200), folder: pageText(200),
      })),
      ...(sourceInstall.input && sourceInstall.review ? [pageAction('plugin_source.install', t({ ko: '검토한 패키지 적용', en: 'Apply reviewed package' }), 'Install exactly the displayed Git package review. A new package stays disabled; an enabled update restarts its code.', undefined, 'save')] : []),
      ...(isAdmin ? [pageAction('plugin_bundled.sync', t({ ko: '공식 플러그인 업데이트', en: 'Update official plugins' }), 'Apply the official plugins that ship with the app now, including those listed in bundledFailures. Only packages whose build differs from the installed one are replaced.', undefined, 'save')] : []),
      // plugins.* belongs to the 플러그인 page (/extensions), the mount that passes assistantPage.
      ...(isAdmin && assistantPage && plugins.data?.length ? [pageAction('plugins.toggle', t({ ko: '플러그인 켜기/끄기', en: 'Turn plugin on/off' }), 'Turn an installed plugin (data.plugins) on or off, like its switch. Turning off stops its server module and open pages.', pageObject({ pluginId: pageChoice(plugins.data.map(({ manifest }) => manifest.id)), enabled: { type: 'boolean' } }, ['pluginId', 'enabled']), 'save')] : []),
      ...(isAdmin && assistantPage && removable.length ? [pageAction('plugins.remove', t({ ko: '플러그인 제거', en: 'Remove plugin' }), 'Remove an installed plugin\'s code and data. Official plugins (official: true) can only be turned off. Files it saved stay.', pageObject({ pluginId: pageChoice(removable.map(({ manifest }) => manifest.id)) }, ['pluginId']), 'save')] : []),
      ...assistantPage?.actions ?? [],
    ],
    applyAction: async (id, args) => {
      if (assistantPage?.actions.some((action) => action.id === id)) { await assistantPage.applyAction(id, args); return }
      if (busy || sourceInstall.busy) throw new Error(t({ ko: '진행 중인 작업이 끝나면 다시 요청해줘.', en: 'Wait for the current operation to finish.' }))
      if (id === 'plugin_bundled.sync') await retryBundled()
      else if (id === 'plugin_source.check') await checkSources()
      else if (id === 'plugins.toggle' || id === 'plugins.remove') {
        const plugin = plugins.data?.find((item) => item.manifest.id === args.pluginId)
        if (!plugin) throw new Error(t({ ko: '설치한 플러그인을 찾지 못했어.', en: 'Could not find the installed plugin.' }))
        if (id === 'plugins.toggle') await pluginRequest(`/${plugin.manifest.id}/enabled`, 'PUT', { enabled: args.enabled === true })
        else {
          if (plugin.bundled) throw new Error(t({ ko: '공식 플러그인은 제거할 수 없어. 끄기만 할 수 있어.', en: 'Official plugins cannot be removed, only turned off.' }))
          await pluginRequest(`/${plugin.manifest.id}`, 'DELETE')
          setDetail(null)
        }
        await plugins.refetch()
      }
      else if (id === 'plugin_source.review') {
        if (args.pluginId) {
          const plugin = linked.find(item => item.manifest.id === args.pluginId)
          if (!plugin) throw new Error(t({ ko: 'Git에 연결된 플러그인을 찾지 못했어.', en: 'Could not find a linked plugin.' }))
          await reviewLinked(plugin)
        } else {
          if (typeof args.repository !== 'string' || !args.repository.trim()) throw new Error(t({ ko: '플러그인 ID나 저장소 주소를 입력해줘.', en: 'Provide a plugin ID or repository URL.' }))
          setDetail(null)
          await sourceInstall.openAndReview({
            url: `https://${args.repository.trim()}`, provider: args.provider as PluginSourceProvider | undefined,
            ...(typeof args.ref === 'string' ? { ref: args.ref } : {}), ...(typeof args.folder === 'string' ? { path: args.folder } : {}),
          })
        }
      } else if (id === 'plugin_source.install') await sourceInstall.install()
    },
  }

  return (
    <div className="space-y-4">
      {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
      {bundledFailures.length ? (
        <Alert variant="warning">
          <TriangleAlert />
          <AlertDescription className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1">
              {t({ ko: '공식 플러그인 적용 실패 (이전 버전 유지)', en: 'Official plugin update failed (previous version kept).' })}
              {bundledFailures.map((failure) => <span key={failure.file} className="block break-all font-mono text-xs">{failure.pluginId ?? failure.file}: {failure.error}</span>)}
            </span>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void retryBundled()}>{t({ ko: '다시 적용', en: 'Reapply' })}</Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <RowGroup
        heading={t({ ko: '설치한 플러그인', en: 'Installed plugins' })}
        count={plugins.data?.length}
        actions={isAdmin ? (
          <>
            <input ref={fileInput} type="file" accept=".zip" className="hidden" aria-label={t({ ko: '플러그인 패키지', en: 'Plugin package' })} onChange={(event) => {
              const file = event.target.files?.[0]
              if (file) void install(file)
            }} />
            <IconButton size="icon-sm" variant="ghost" disabled={busy} label={t({ ko: '패키지 설치 (.zip)', en: 'Install package (.zip)' })} onClick={() => fileInput.current?.click()}><Upload /></IconButton>
            <IconButton size="icon-sm" variant="ghost" disabled={busy || sourceInstall.busy} label={t({ ko: 'Git에서 설치', en: 'Install from Git' })} onClick={() => sourceInstall.open()}><GitBranch /></IconButton>
            <IconButton size="icon-sm" variant="ghost" disabled={busy} label={t({ ko: '공식 플러그인 업데이트', en: 'Update official plugins' })} onClick={() => void retryBundled()}><PackageCheck /></IconButton>
            {linked.length ? <IconButton size="icon-sm" variant="ghost" disabled={busy || sourceInstall.busy} label={t({ ko: '업데이트 확인', en: 'Check for updates' })} onClick={() => void checkSources().catch(() => undefined)}><RefreshCw /></IconButton> : null}
          </>
        ) : undefined}
      >
        {plugins.error ? <ErrorState error={plugins.error} onRetry={() => void plugins.refetch()} /> : null}
        {plugins.data?.length === 0 ? <EmptyState size="compact" icon={Puzzle} title={t({ ko: '아직 설치한 플러그인이 없어', en: 'No plugins installed yet' })} /> : null}
        {plugins.data?.map((plugin) => {
          const { manifest, enabled } = plugin
          return (
            <ResourceRow
              key={manifest.id}
              leading={<Puzzle className={enabled ? undefined : 'opacity-50'} />}
              name={manifest.name}
              extra={(
                <>
                  <Chip size="sm" tone="muted" mono>{manifest.version}</Chip>
                  {plugin.bundled ? <Chip size="sm">{t({ ko: '공식', en: 'Official' })}</Chip> : null}
                  {plugin.bundledUpdated ? <Chip size="sm">{t({ ko: '업데이트됨', en: 'Updated' })}</Chip> : null}
                  {bundledFailures.some((failure) => failure.pluginId === manifest.id) ? <ResourceRowStatus tone="destructive" tip={bundledFailures.find((failure) => failure.pluginId === manifest.id)?.error}>{t({ ko: '업데이트 실패', en: 'Update failed' })}</ResourceRowStatus> : null}
                  {isAdmin && plugin.source?.updateAvailable ? <Chip size="sm">{t({ ko: '업데이트', en: 'Update' })}</Chip> : null}
                  {plugin.server?.state === 'error' ? <ResourceRowStatus tone="destructive" tip={plugin.server.error}>{t({ ko: '서버 오류', en: 'Server error' })}</ResourceRowStatus> : null}
                </>
              )}
              aside={(
                <>
                  <ResourceRowStat icon={FileText} tip={manifest.pages.map((page) => page.title).join(', ')}>{manifest.pages.length}</ResourceRowStat>
                  {plugin.server ? <ResourceRowStat icon={ServerCog} tip={serverStateLabel(plugin.server, t)}>{plugin.server.tools.length}</ResourceRowStat> : null}
                  {isAdmin && plugin.source ? <ResourceRowStat icon={GitBranch} tip={`${plugin.source.url}@${plugin.source.ref}`}>Git</ResourceRowStat> : null}
                  {plugin.publicPages?.length ? <ResourceRowStat icon={Globe} tip={`${t({ ko: '공용 페이지', en: 'Shared pages' })}: ${pageTitles(plugin, plugin.publicPages)}`}>{plugin.publicPages.length}</ResourceRowStat> : null}
                </>
              )}
              trailing={isAdmin ? (
                <>
                  {plugin.publicLendStale?.length ? <IconButton size="icon-sm" variant="destructive-ghost" disabled={busy} label={t({ ko: '업데이트로 기능 목록이 바뀌어서 공용 페이지({pages})가 멈췄어. 눌러서 다시 공개해', en: 'An update changed what {pages} uses, so sharing lends nothing. Click to share again' }, { pages: pageTitles(plugin, plugin.publicLendStale) })} onClick={() => void reshareStale(plugin)}><TriangleAlert /></IconButton> : null}
                  <Switch checked={enabled} disabled={busy} aria-label={t({ ko: '{name} 켜기', en: 'Enable {name}' }, { name: manifest.name })} onCheckedChange={(value) => void setEnabled(plugin, value)} />
                </>
              ) : undefined}
              onOpen={() => setDetail(manifest.id)}
              openLabel={t({ ko: '자세히', en: 'Details' })}
            />
          )
        })}
      </RowGroup>

      {isAdmin ? <PluginAuthoring page={sourcePage} /> : null}
      {isAdmin ? <PluginSourceInstall state={sourceInstall} /> : null}

      <Modal open={opened !== null} onClose={() => setDetail(null)} title={opened ? <span className="flex items-center gap-2">{opened.manifest.name}<Chip size="sm" tone="muted" mono>{opened.manifest.version}</Chip>{opened.bundled ? <><Chip size="sm">{t({ ko: '공식', en: 'Official' })}</Chip><FieldInfo>{t({ ko: '앱 내장 공식 플러그인 · 앱 업데이트와 함께 갱신', en: 'Official bundled plugin · updates with the app' })}</FieldInfo></> : null}</span> : ''} size="md">
        {opened ? (
          <>
            <ModalBody spacing="lg">
              {opened.manifest.description ? <p className="text-sm">{opened.manifest.description}</p> : null}
              {opened.updatedAt ? (
                <Text variant="caption">
                  {opened.bundledUpdated ? t({ ko: '이번 앱 시작에서 업데이트됨', en: 'Updated at this app start' }) : t({ ko: '마지막 업데이트', en: 'Last update' })}
                  {' · '}<time dateTime={opened.updatedAt}>{new Date(opened.updatedAt).toLocaleString()}</time>
                  {opened.previousVersion && opened.previousVersion !== opened.manifest.version ? <span className="font-mono"> · {opened.previousVersion} → {opened.manifest.version}</span> : null}
                </Text>
              ) : null}
              {isAdmin && opened.source ? <RowGroup heading={t({ ko: 'Git 연결', en: 'Git source' })}>
                <ListRow size="sm"><span className="shrink-0 text-xs text-muted-foreground">{t({ ko: '저장소 주소', en: 'Repository URL' })}</span><span className="min-w-0 break-all text-sm">{opened.source.url}</span></ListRow>
                <ListRow size="sm"><span className="shrink-0 text-xs text-muted-foreground">{t({ ko: '브랜치·태그', en: 'Branch / tag' })}</span><span className="min-w-0 break-all font-mono text-xs">{opened.source.ref}</span></ListRow>
                <ListRow size="sm"><span className="shrink-0 text-xs text-muted-foreground">{t({ ko: '플러그인 폴더', en: 'Plugin folder' })}</span><span className="min-w-0 break-all font-mono text-xs">{opened.source.path || '/'}</span></ListRow>
                <ListRow size="sm"><span className="shrink-0 text-xs text-muted-foreground">{t({ ko: '설치한 커밋', en: 'Installed commit' })}</span><span className="font-mono text-xs" title={opened.source.commit}>{opened.source.commit.slice(0, 7)}</span></ListRow>
                <ListRow size="sm">
                  <span className="shrink-0 text-xs text-muted-foreground">{t({ ko: '마지막 확인', en: 'Last check' })}</span>
                  <div className="min-w-0">
                    {opened.source.checkError ? <Text variant="caption" tone="destructive" className="break-all">{opened.source.checkError}</Text> : <Text variant="caption" mono title={opened.source.latestCommit ?? undefined}>{opened.source.latestCommit?.slice(0, 7) ?? t({ ko: '아직 확인하지 않았어.', en: 'Not checked yet.' })}</Text>}
                    {opened.source.checkedAt ? <Text variant="caption"><time dateTime={opened.source.checkedAt}>{new Date(opened.source.checkedAt).toLocaleString()}</time></Text> : null}
                  </div>
                </ListRow>
                {opened.source.modified ? <p className="py-2 text-sm text-warning">{t({ ko: '로컬 설치본이라 Git 재설치 시 덮어써.', en: 'Installed locally; reinstalling from Git overwrites it.' })}</p> : null}
                <div className="flex flex-wrap gap-2 pt-2">
                  <Button size="sm" variant="secondary" disabled={busy || sourceInstall.busy} onClick={() => void reviewLinked(opened).catch(() => undefined)}>{t({ ko: '업데이트 검토', en: 'Review update' })}</Button>
                  <Button size="sm" variant="ghost" disabled={busy || sourceInstall.busy} onClick={() => void unlink(opened)}>{t({ ko: '연결 해제', en: 'Unlink' })}</Button>
                </div>
              </RowGroup> : null}
              {opened.server ? (
                <RowGroup heading={t({ ko: '서버', en: 'Server' })} actions={<span className={opened.server.state === 'error' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'}>{serverStateLabel(opened.server, t)}</span>}>
                  {opened.server.error ? <p className="py-1.5 font-mono text-xs break-all text-destructive">{opened.server.error}</p> : null}
                  {opened.server.tools.map((tool) => (
                    <ListRow key={tool.name} size="sm" leading={<Wrench className="size-4 text-muted-foreground" aria-hidden />}>
                      <span className="truncate font-mono text-xs" title={tool.description}>{tool.name}</span>
                    </ListRow>
                  ))}
                  {opened.server.hooks.map((hook) => (
                    <ListRow key={hook} size="sm" leading={<Webhook className="size-4 text-muted-foreground" aria-hidden />}>
                      <span className="truncate font-mono text-xs">{hook}</span>
                    </ListRow>
                  ))}
                </RowGroup>
              ) : null}
              <RowGroup heading={t({ ko: '페이지', en: 'Pages' })}>
                {opened.manifest.pages.map((page) => (
                  <ListRow
                    key={page.id}
                    size="sm"
                    leading={<FileText className="size-4 text-muted-foreground" aria-hidden />}
                    trailing={(
                      <>
                        {page.accepts.length ? <span className="text-xs">{page.accepts.join(' ')}</span> : null}
                        {isAdmin && opened.publicPages?.includes(page.id) ? <IconButton size="icon-sm" variant="ghost" label={t({ ko: '공용 주소 복사', en: 'Copy shared address' })} onClick={() => void copyPublicPageUrl(opened.manifest.id, page.id)}><Link2 /></IconButton> : null}
                        {isAdmin && opened.publicLendStale?.includes(page.id) ? <IconButton size="icon-sm" variant="destructive-ghost" disabled={busy} label={t({ ko: '업데이트로 기능 목록이 바뀌어서 공용 사용자에게 멈췄어. 눌러서 다시 공개해', en: 'An update changed what this page uses, so sharing it lends nothing. Click to share again' })} onClick={() => void setPagePublic(opened, page.id, true)}><TriangleAlert /></IconButton> : null}
                        {isAdmin ? <Tip content={shareTip(opened)}><span className="inline-flex"><Switch size="sm" checked={!!opened.publicPages?.includes(page.id)} disabled={busy} aria-label={t({ ko: '{name} 공용 페이지', en: 'Share {name}' }, { name: page.title })} onCheckedChange={(value) => void setPagePublic(opened, page.id, value)} /></span></Tip> : null}
                        <IconButton size="icon-sm" variant="ghost" disabled={!opened.enabled || !!pageContext?.blocked} label={pageContext?.blocked ?? t({ ko: '열기', en: 'Open' })} onClick={() => navigate(`/ext/${opened.manifest.id}/${page.id}${pageContext?.search ? `?${pageContext.search}` : ''}`)}><ExternalLink /></IconButton>
                      </>
                    )}
                  >
                    <span className="truncate font-semibold">{page.title}</span>
                  </ListRow>
                ))}
              </RowGroup>
            </ModalBody>
            {isAdmin ? (
              <ModalFooter>
                {opened.bundled ? null : <Button variant="destructive-ghost" size="sm" disabled={busy} onClick={() => void remove(opened)}>{t({ ko: '제거', en: 'Remove' })}</Button>}
                {opened.bundled ? null : <Button variant="secondary" size="sm" disabled={busy} onClick={() => void run(async () => {
                  const draft = await createPluginDraft({ requestId: createRandomUuid(), pluginId: opened.manifest.id, fromInstalled: true })
                  await cache.invalidateQueries({ queryKey: PLUGIN_DRAFTS_QUERY_KEY })
                  setDetail(null)
                  // The editor follows ?draft= on whichever page holds this list.
                  setParams((previous) => { const next = new URLSearchParams(previous); next.set('draft', draft.id); return next })
                })}>{t({ ko: '소스 수정', en: 'Edit source' })}</Button>}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(() => downloadPluginPackage(`${opened.manifest.id}-${opened.manifest.version}.zip`, { pluginId: opened.manifest.id }))}>{t({ ko: 'ZIP 내보내기', en: 'Export ZIP' })}</Button>
                <SwitchLine label={t({ ko: '켜짐', en: 'Enabled' })} checked={opened.enabled} disabled={busy} onCheckedChange={(value) => void setEnabled(opened, value)} />
                <span className="flex-1" />
                <Button variant="ghost" size="sm" onClick={() => setDetail(null)}>{t({ ko: '닫기', en: 'Close' })}</Button>
              </ModalFooter>
            ) : null}
          </>
        ) : null}
      </Modal>
    </div>
  )
}

function serverStateLabel(server: PluginServerStatus, t: ReturnType<typeof useI18n>['t']) {
  if (server.state === 'ready') return t({ ko: '실행 중', en: 'Running' })
  if (server.state === 'starting') return t({ ko: '시작하는 중', en: 'Starting' })
  if (server.state === 'error') return t({ ko: '오류', en: 'Error' })
  return t({ ko: '꺼짐', en: 'Off' })
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { ChevronDown, Files, RefreshCw, TriangleAlert } from 'lucide-react'
import { EmptyState } from '@/components/ui/empty-state'
import { copyChatPageData, type ChatPageData, type GenerationLayoutSurface, type PluginInstance, type PluginLaunch, type PluginMediaPickOptions, type PluginMediaPickItem, type PluginSnapshot, type PluginWorkspaceProposal, type PluginMediaProposal, type StoredFileEntry } from '@conai/shared'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { LoadingState } from '@/components/ui/loading-state'
import { ErrorState } from '@/components/ui/error-state'
import { PageToolbar } from '@/components/common/page-toolbar'
import type { ImageSourceLocationState } from '@/features/images/image-source-navigation'
import { useChatPage, useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { closePlugin, listPlugins, openPlugin, pluginRequest, proposePluginWrite, PLUGINS_QUERY_KEY } from '@/lib/api-plugins'
import { usePluginList } from './use-plugin-list'
import { ApiRequestError } from '@/lib/api-request'
import { FILES_QUERY_KEY } from '@/lib/api-files'
import { useI18n } from '@/i18n'
import { useUnsavedSettingsGuard } from '@/features/settings/use-unsaved-settings-guard'
import { createRandomUuid } from '@/lib/random-uuid'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { APP_REQUESTS_KEY, AppRequestJob, useAppRequestsById } from './plugin-app-requests'
import { PluginReviewBar, PluginReviewModal, type PluginMediaJob, type PluginProposal } from './plugin-review'
import { PLUGIN_NATIVE_API_ROOTS, PLUGIN_REQUEST_TIMEOUT_MS, PLUGIN_SDK_FEATURES, chatPagePermission, pluginInLanguage, pluginNativeApiPath } from '@conai/shared'
import { buildApiUrl } from '@/lib/api-url'
import { cn } from '@/lib/utils'
import { listAppFontFaces } from '@/lib/appearance-theme'
import { fetchPluginNative, pluginNativeResponse } from './plugin-native-api'
import { createRuntimeEventStream } from '@/lib/runtime-event-stream'
import { useCodexChat } from '@/features/codex-chat/codex-chat-context'
import { getCodexChatThread } from '@/lib/api-codex-chat'
import { AttachModal, type MediaLibrarySelection } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { FeaturePermissionsContext, useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { getImagesBatch, IMAGE_BATCH_MAX_COUNT } from '@/lib/api-images'
import { openPluginLendWindow } from '@/lib/plugin-lend-window'
import { ImagePermissionsContext, useImagePermissions } from '@/features/auth/use-image-permissions'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
/** A short FNV-1a hash of a snapshot, for pages that publish without their own revision. */
function contentRevision(text: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193)
  return (hash >>> 0).toString(16)
}
/** A library item's composite hash: 32 or 48 hex characters. */
const LIBRARY_HASH_PATTERN = /^(?:[a-f0-9]{32}|[a-f0-9]{48})$/i
const libraryHash = (value: string | null) => value && LIBRARY_HASH_PATTERN.test(value) ? value.toLowerCase() : ''
const proposalRoute = (proposal: PluginProposal) => 'source' in proposal ? proposal.source === 'media' ? 'media-proposals' : 'workspace-proposals' : 'proposals'
function appResultSummary(result: unknown) {
  return JSON.stringify(result, (_key, value: unknown) => {
    if (value && typeof value === 'object' && 'type' in value && ['image', 'audio'].includes(String(value.type)) && 'data' in value) return { type: value.type, preview: 'available in app result' }
    return value
  }).slice(0, 8000)
}

/** App tokens a plugin's conai-plugin.css reads, so its page follows the app's theme and fonts. */
const THEME_VARS = ['background', 'foreground', 'muted-foreground', 'primary', 'primary-foreground', 'primary-text', 'line', 'field', 'fill', 'surface-high', 'destructive', 'success', 'warning', 'font-sans', 'font-mono'] as const
function hostTheme() {
  const root = document.documentElement
  const style = getComputedStyle(root)
  const vars: Record<string, string> = {}
  for (const name of THEME_VARS) {
    const value = style.getPropertyValue(`--${name}`).trim()
    if (value) vars[name] = value
  }
  // The appearance settings a page cannot inherit: corners, UI and text scale, and the font files themselves.
  const scale = (name: string) => Number(style.getPropertyValue(name)) || 1
  const uiScale = scale('--theme-ui-scale')
  vars['app-radius'] = style.getPropertyValue('--radius').trim() || '0.5rem'
  vars['ui-scale'] = String(uiScale)
  vars['text-scale'] = String(Math.round(uiScale * scale('--theme-text-scale') * 1000) / 1000)
  return { scheme: root.classList.contains('light') ? 'light' as const : 'dark' as const, vars, fonts: listAppFontFaces(`${vars['font-sans']} ${vars['font-mono']}`) }
}

export function PluginPage() {
  const { pluginId = '', pageId = '' } = useParams()
  // One plugin page's drafts, reopen count and handed-over image never carry over to the next one on the same route.
  return <OpenPluginPage key={`${pluginId}/${pageId}`} pluginId={pluginId} pageId={pageId} />
}

function OpenPluginPage({ pluginId, pageId }: { pluginId: string; pageId: string }) {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const files = params.get('files') ?? ''
  // The detail view opens image- and video-aware pages with ?image= or ?video=<library hash>. It is taken out of the address
  // and handed over once: a reload or the way back opens the page with its own draft, not with the item again.
  const imageParam = params.get('image'), videoParam = params.get('video')
  const [launch, setLaunch] = useState<{ item: PluginLaunch | null; count: number }>({ item: null, count: 0 })
  useEffect(() => {
    if (!imageParam && !videoParam) return
    const image = libraryHash(imageParam), video = libraryHash(videoParam)
    setLaunch((previous) => ({ item: image ? { image: { compositeHash: image } } : video ? { video: { compositeHash: video } } : null, count: previous.count + 1 }))
    setParams((previous) => { const next = new URLSearchParams(previous); next.delete('image'); next.delete('video'); return next }, { replace: true, state: location.state })
  }, [imageParam, videoParam, setParams, location.state])
  const [hasDraft, setHasDraft] = useState(false)
  const [reload, setReload] = useState(0)
  const confirm = useConfirm()
  const plugins = usePluginList()
  const plugin = plugins.data?.find((item) => item.enabled && item.manifest.id === pluginId)
  // The shared address (/public/ext/…) opens only while an administrator keeps that page shared.
  const shared = location.pathname.startsWith('/public/ext/')
  const definition = shared && !plugin?.publicPages?.includes(pageId) ? undefined : plugin?.manifest
  const page = definition?.pages.find((item) => item.id === pageId)
  // Without a file there is no frame to register the screen: the chat still reads that the page is open.
  const waitsForFiles = page !== undefined && page.accepts.length > 0 && !files
  useChatPageRegistration(waitsForFiles && definition ? { kind: 'extension', title: page.title, resourceId: definition.version, fields: [], data: { files: [] }, apply: () => {} } : null)
  const [picker, setPicker] = useState(false)
  const { canBrowseLibrary } = useAttachAccess()
  const { t } = useI18n()
  const pick = (items: StoredFileEntry[]) => {
    setParams((previous) => { const next = new URLSearchParams(previous); if (items.length) next.set('files', items.map((item) => item.id).join(',')); else next.delete('files'); return next })
    setPicker(false)
  }
  const discardDraft = async () => !hasDraft || await confirm({ title: t({ ko: '지금 초안과 검토를 닫고 다시 열까?', en: 'Discard current drafts and reopen?' }) })
  if (plugins.isPending || imageParam || videoParam) return <LoadingState />
  if (!page || !definition) return <ErrorState className="mt-4" description={shared && plugin ? t({ ko: '공용으로 열린 페이지가 아니야.', en: 'This page is not shared.' }) : t({ ko: '플러그인이 없거나 꺼져 있어.', en: 'The plugin is unavailable or disabled.' })} />
  const reopen = async () => {
    if (!await discardDraft()) return
    setLaunch((previous) => ({ ...previous, item: null }))
    setReload(value => value + 1)
  }
  const opens = launch.item && ('image' in launch.item ? page.opensImages : page.opensVideos)
  const opened = { onDirty: setHasDraft, pluginId, pageId, launch: opens ? launch.item : null }
  // An "app" page draws its own title row; a page that declares file types keeps the host's row for the file picker.
  if (page.layout === 'app' && page.accepts.length === 0) return <PluginConnection key={`${launch.count}/${reload}`} {...opened} fileIds="" app={{ title: page.title, onReopen: () => void reopen() }} />
  // Only pages that declare the file types they open need a host file picker; other plugins manage their own inputs.
  const usesFiles = canBrowseLibrary && page.accepts.length > 0
  const fileCount = files ? files.split(',').filter(Boolean).length : 0
  return <div>
    <PageToolbar
      title={<span className="flex min-w-0 items-baseline gap-2"><span className="truncate">{page.title}</span>{definition.name !== page.title ? <span className="truncate text-sm font-normal text-muted-foreground">{definition.name}</span> : null}</span>}
      start={usesFiles ? <div className="flex min-w-0 flex-wrap items-center gap-1"><Button variant="field" size="field" onClick={() => setPicker(true)}><Files />{t({ ko: '파일 {count}개', en: '{count} files' }, { count: fileCount })}<ChevronDown /></Button></div> : undefined}
      actions={<IconButton variant="ghost" label={t({ ko: '다시 열기', en: 'Reopen' })} onClick={() => void reopen()}><RefreshCw /></IconButton>}
    />
    {!waitsForFiles ? <PluginConnection key={`${files}/${launch.count}/${reload}`} {...opened} fileIds={files} onReopen={() => void reopen()} /> : <EmptyState icon={Files} title={t({ ko: '열린 파일이 없어', en: 'No files open' })} action={canBrowseLibrary ? <IconButton label={t({ ko: '파일 고르기', en: 'Choose files' })} onClick={() => setPicker(true)}><Files /></IconButton> : undefined} />}
    {picker ? <AttachModal title={t({ ko: '플러그인에 연결할 파일', en: 'Files for this plugin' })} onClose={() => setPicker(false)} files={{ accept: page.accepts.length ? page.accepts : undefined, pickLabel: (count) => t({ ko: '{count}개 연결', en: 'Connect {count}' }, { count }), onPick: pick }} /> : null}
  </div>
}

/** Shown inside a generation layout instead of on its own page: fixed height, no chat registration, reads the screen's form. */
export type PluginEmbed = { surface: GenerationLayoutSurface; height: number }
/** A page with `layout: 'app'`: the host shows the title and a way to reopen only while the page itself is not there. */
type PluginApp = { title: string; onReopen: () => void }

/** The area an "app" page fills, and the host's title row over it until the page has drawn its own. */
function AppFrame({ app, cover, children }: { app: PluginApp; cover: ReactNode; children?: ReactNode }) {
  const { t } = useI18n()
  return <div className="page-bleed relative flex h-[max(420px,var(--shell-content-height))] flex-col">
    {children}
    {cover ? <div className="absolute inset-0 z-10 bg-background px-(--theme-shell-inline-padding)">
      <PageToolbar sticky={false} title={app.title} actions={<IconButton variant="ghost" label={t({ ko: '다시 열기', en: 'Reopen' })} onClick={app.onReopen}><RefreshCw /></IconButton>} />
      {cover}
    </div> : null}
  </div>
}

export function PluginConnection({ pluginId, pageId, fileIds, launch = null, onDirty, embed, app, onReopen = app?.onReopen }: { pluginId: string; pageId: string; fileIds: string; launch?: PluginLaunch | null; onDirty: (value: boolean) => void; embed?: PluginEmbed; app?: PluginApp; onReopen?: () => void }) {
  const [instance, setInstance] = useState<PluginInstance | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let disposed = false, active: PluginInstance | null = null
    void openPlugin(pluginId, pageId, fileIds ? fileIds.split(',') : []).then((value) => {
      active = value
      if (disposed) void closePlugin(value.id)
      else setInstance(value)
    }).catch((reason: unknown) => { if (!disposed) setError(reason instanceof Error ? reason.message : String(reason)) })
    const onHide = (event: PageTransitionEvent) => { if (!event.persisted && active) void closePlugin(active.id) }
    window.addEventListener('pagehide', onHide)
    return () => { disposed = true; window.removeEventListener('pagehide', onHide); if (active) void closePlugin(active.id) }
  }, [pluginId, pageId, fileIds])
  if (app && (error || !instance)) return <AppFrame app={app} cover={error ? <ErrorState description={error} onRetry={app.onReopen} /> : <LoadingState />} />
  return error ? <ErrorState description={error} /> : instance ? <PluginFrame instance={instance} onDirty={onDirty} embed={embed} app={app} onReopen={onReopen} launch={launch} /> : <LoadingState />
}

function PluginFrame({ instance, onDirty, embed, app, onReopen, launch }: { instance: PluginInstance; onDirty: (value: boolean) => void; embed?: PluginEmbed; app?: PluginApp; onReopen?: () => void; launch: PluginLaunch | null }) {
  const chat = useCodexChat()
  const { showSnackbar, closeSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const [barHeight, setBarHeight] = useState(0)
  // An "app" page is covered until it says its first screen is drawn (or, for a page that never does, a moment after connecting).
  const [drawn, setDrawn] = useState(!app)
  const [connected, setConnected] = useState(false)
  useEffect(() => {
    if (!connected || drawn) return
    const timer = setTimeout(() => setDrawn(true), 4000)
    return () => clearTimeout(timer)
  }, [connected, drawn])
  const hostPage = useChatPage()
  const { t, language } = useI18n()
  const page = pluginInLanguage(instance.plugin, language).pages.find((item) => item.id === instance.page.id) ?? instance.page
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const frame = useRef<HTMLIFrameElement>(null)
  const channel = useRef<MessagePort | null>(null)
  const initialized = useRef(false)
  const alive = useRef(true)
  const requests = useRef(new Map<string, { controller: AbortController; finish: () => void }>())
  const imagePermissions = useImagePermissions()
  const featurePermissions = useFeaturePermissions()
  // Leaving for a page this account cannot open would lose the plugin's screen; a ref for the channel handler, bound once.
  const pageKeys = useAuthStatusQuery().data?.permissionKeys
  const mayOpen = (path: string) => { const key = chatPagePermission(path); return key === '' || (key !== null && hasAuthPermission(pageKeys, key)) }
  const mayOpenPage = useRef(mayOpen)
  useEffect(() => { mayOpenPage.current = mayOpen })
  // A shared page that declares media.pick lends the library to its picker (the server checks the same).
  const shared = useQuery({ queryKey: PLUGINS_QUERY_KEY, queryFn: listPlugins }).data?.find((item) => item.manifest.id === instance.plugin.id)?.publicPages?.includes(instance.page.id) === true
  const sharedPlugins = useQuery({ queryKey: PLUGINS_QUERY_KEY, queryFn: listPlugins })
  // A shared page that declares media.pick lends its library view to the host picker (backend pluginAppRoutes); a ref so
  // the channel handler, bound once, reads the current answer.
  const pickLends = useRef(false)
  pickLends.current = instance.plugin.capabilities.includes('media.pick')
    && !!sharedPlugins.data?.find((item) => item.manifest.id === instance.plugin.id)?.publicPages?.includes(instance.page.id)
  // The channel handler is bound once; the current callback knows whether there is a draft to ask about.
  const reopen = useRef(onReopen)
  useEffect(() => { reopen.current = onReopen })
  // Notices whose button runs in this page: they go when its connection does.
  const actionNotices = useRef(new Set<string>())
  const eventSubscription = useRef<(() => void) | null>(null)
  // Snapshots follow typing; the latest one is taken at most every 150 ms and never counts as a request.
  const latestSnapshot = useRef<PluginSnapshot | null>(null)
  const snapshotTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const commands = useRef(new Map<string, { resolve: () => void; reject: (error: Error) => void }>())
  const [snapshot, setSnapshot] = useState<PluginSnapshot>({ revision: '0', data: { files: instance.files } })
  const [proposals, setProposals] = useState<PluginProposal[]>([])
  const [appRequestIds, setAppRequestIds] = useState<string[]>([])
  const [appResult, setAppResult] = useState('')
  const [review, setReview] = useState(false)
  const [mediaPicks, setMediaPicks] = useState<Array<{ id: string; input: PluginMediaPickOptions; resolve: (items: MediaLibrarySelection[]) => void }>>([])
  const appRequestsQuery = useAppRequestsById(appRequestIds)
  const appRequests = appRequestsQuery.data?.requests ?? []
  const appCall = async (method: 'call' | 'action', args: unknown, signal?: AbortSignal) => {
    const result = await pluginRequest<import('@conai/shared').PluginAppRequest | { status: 'completed'; result: unknown }>(`/instances/${instance.id}/app/${method}`, 'POST', args, signal)
    if ('id' in result) {
      setAppRequestIds(ids => [...new Set([...ids, result.id])].slice(-16))
      await queryClient.invalidateQueries({ queryKey: APP_REQUESTS_KEY })
    } else setAppResult(appResultSummary(result.result))
    return result
  }
  const [jobs, setJobs] = useState<PluginMediaJob[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [closed, setClosed] = useState(false)
  const [blockedFrame, setBlockedFrame] = useState(false)
  const [connectionError, setConnectionError] = useState('')
  const checking = useRef(false)
  useEffect(() => { onDirty(!!snapshot.dirty || proposals.length > 0 || busy); return () => onDirty(false) }, [snapshot.dirty, proposals.length, busy, onDirty])
  const stop = useCallback(() => {
    eventSubscription.current?.(); eventSubscription.current = null
    for (const request of requests.current.values()) { request.controller.abort(); request.finish() }
    channel.current?.postMessage({ type: 'closed' })
    channel.current?.close(); channel.current = null
    for (const pending of commands.current.values()) pending.reject(new Error('플러그인 연결이 닫혔어.'))
    commands.current.clear()
    for (const key of actionNotices.current) closeSnackbar(key)
    actionNotices.current.clear()
  }, [closeSnackbar])
  const checkConnection = useCallback(async () => {
    if (checking.current || closed) return
    checking.current = true
    try {
      await pluginRequest(`/instances/${instance.id}/renew`, 'POST')
      if (alive.current) setConnectionError('')
    } catch (reason) {
      if (!alive.current) return
      if (reason instanceof ApiRequestError && [401, 403, 404, 409, 410].includes(reason.status)) {
        stop(); setClosed(true)
        setConnectionError(t({ ko: '연결이 끝났어. 남은 초안을 복사한 뒤 플러그인을 다시 열어줘.', en: 'The connection ended. Copy your draft before reopening the plugin.' }))
      } else {
        setConnectionError(t({ ko: '연결을 확인하지 못했어. 초안은 그대로야. 네트워크가 돌아오면 다시 확인해줘.', en: 'Could not check the connection. Your draft is kept. Retry when the network returns.' }))
      }
    } finally { checking.current = false }
  }, [closed, instance.id, stop, t])
  useUnsavedSettingsGuard(!!snapshot.dirty || proposals.length > 0 || busy, t({ ko: '플러그인에 저장 안 한 초안이나 검토 중인 변경이 있어. 떠날까?', en: 'This plugin has unsaved drafts or pending changes. Leave?' }), true)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; stop(); if (snapshotTimer.current) clearTimeout(snapshotTimer.current) }
  }, [stop])
  // A theme switched while the plugin is open reaches it too (conai-plugin.css reads the same tokens).
  useEffect(() => {
    const observer = new MutationObserver(() => channel.current?.postMessage({ type: 'theme', theme: hostTheme() }))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    return () => observer.disconnect()
  }, [])
  // A short server lease collects crashed tabs. Network failures must never destroy the draft iframe.
  useEffect(() => {
    if (closed) return
    const check = () => { void checkConnection() }
    const visible = () => { if (document.visibilityState === 'visible') check() }
    const timer = setInterval(check, 60_000)
    document.addEventListener('visibilitychange', visible)
    window.addEventListener('online', check)
    window.addEventListener('pageshow', check)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', visible); window.removeEventListener('online', check); window.removeEventListener('pageshow', check) }
  }, [checkConnection, closed])

  const perform = (actionId: string, args: Record<string, ChatPageData>, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return }
    const port = channel.current
    if (!port || closed) { reject(new Error('플러그인 화면이 준비되지 않았어.')); return }
    const id = createRandomUuid()
    const cleanup = () => { commands.current.delete(id); signal?.removeEventListener('abort', abort) }
    const pending = { resolve: () => { cleanup(); resolve() }, reject: (error: Error) => { cleanup(); reject(error) } }
    const abort = () => {
      port.postMessage({ type: 'action-cancel', id })
      pending.reject(signal?.reason ?? new DOMException('작업을 취소했어.', 'AbortError'))
    }
    commands.current.set(id, pending)
    signal?.addEventListener('abort', abort, { once: true })
    try { port.postMessage({ type: 'action', id, actionId, args }) }
    catch (error) { pending.reject(error instanceof Error ? error : new Error(String(error))) }
  })
  // An embedded block is part of the screen it sits on; that screen's own editor stays the chat's page.
  useChatPageRegistration(closed || embed ? null : {
    title: page.title,
    kind: 'extension', resourceId: instance.plugin.version, fields: [], actions: page.actions,
    localRevision: `${snapshot.revision}:${proposals.map(item => item.id.slice(0, 6)).join(',')}:${jobs.map(item => item.status).join(',')}`,
    data: { ...snapshot.data, extensionHost: {
      pendingReviews: proposals.map(item => ({ proposalId: item.id, name: item.name, state: 'awaiting_user_apply' })),
      appRequests: appRequests.map(item => ({ requestId: item.id, label: item.label, tool: item.tool, status: item.status, jobId: item.jobId })),
      appResult,
      jobs: jobs.map(item => ({ jobId: item.jobId, proposalId: item.proposalId, status: item.status })),
      note: 'Explicit propose* reviews belong to the extension host, not get_proposal_status, and need human Apply. Direct actions execute normally.',
    } }, dirty: snapshot.dirty,
    apply: () => { throw new Error('등록된 플러그인 작업을 사용해줘.') },
    applyAction: async (actionId, args, assertCurrent, _nativeRevision, signal) => {
      assertCurrent()
      if (instance.page.serverActions?.includes(actionId)) await appCall('action', { action: actionId, arguments: args, requestId: createRandomUuid() }, signal)
      else await perform(actionId, args, signal)
      assertCurrent()
    },
  })

  const takeSnapshot = (state: PluginSnapshot | null) => {
    try {
      const serialized = JSON.stringify(state)
      if (serialized.length > 200_000) throw new Error('화면 정보가 너무 커.')
      if (!state || (state.revision !== undefined && (typeof state.revision !== 'string' || state.revision.length > 100)) || !state.data || typeof state.data !== 'object' || Array.isArray(state.data)) throw new Error('화면 정보가 올바르지 않아.')
      const data = copyChatPageData(state.data) as Record<string, ChatPageData>
      // A page that leaves out revision (the old template did) gets one from its content: the same screen keeps the same revision.
      setSnapshot({ revision: state.revision ?? `auto-${contentRevision(serialized)}`, dirty: state.dirty === true, data })
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
  }
  const connect = () => {
    // A second document load invalidates the channel instead of handing privileges to a navigated document.
    if (initialized.current) { stop(); setClosed(true); setBlockedFrame(true); setError(t({ ko: '플러그인 페이지가 이동했어. 다시 열어줘.', en: 'The plugin navigated. Open it again.' })); return }
    initialized.current = true
    const connection = new MessageChannel()
    channel.current = connection.port1
    connection.port1.onmessage = (event: MessageEvent) => {
      if (!alive.current) return
      const message = event.data as { type?: string; id?: string; method?: string; args?: unknown; error?: string; snapshot?: PluginSnapshot; timeoutMs?: number; height?: number }
      if (!message || typeof message !== 'object') return
      if (message.type === 'cancel' && typeof message.id === 'string') { requests.current.get(message.id)?.controller.abort(); return }
      if (message.type === 'ready') { setDrawn(true); return }
      if (message.type === 'bar') { if (app) setBarHeight(Math.max(0, Math.min(window.innerHeight - 160, Number(message.height) || 0))); return }
      if (message.type === 'snapshot') {
        latestSnapshot.current = message.snapshot ?? null
        snapshotTimer.current ??= setTimeout(() => { snapshotTimer.current = null; if (alive.current) takeSnapshot(latestSnapshot.current) }, 150)
        return
      }
      if (message.type === 'action-result' && typeof message.id === 'string') {
        const pending = commands.current.get(message.id)
        if (!pending) return
        if (message.error) pending.reject(new Error(String(message.error).slice(0, 500)))
        else pending.resolve()
        return
      }
      if (message.type !== 'request' || typeof message.id !== 'string' || message.id.length > 100) return
      const requestId = message.id
      const respond = (result: unknown, failed = false, transfer: Transferable[] = []) => {
        if (alive.current) connection.port1.postMessage({ type: 'response', id: requestId, ...(failed ? {
          error: (result instanceof Error ? result.message : String(result)).slice(0, 1500),
          errorInfo: { name: result instanceof Error ? result.name : 'Error', status: result instanceof ApiRequestError ? result.status : undefined, code: result instanceof ApiRequestError ? result.code : undefined },
        } : { result }) }, transfer)
      }
      if (requests.current.has(requestId)) { respond(new ApiRequestError('이미 실행 중인 요청 ID야.', 409, 'DUPLICATE_REQUEST'), true); return }
      const controller = new AbortController()
      const timeoutMs = Number.isFinite(message.timeoutMs) && message.timeoutMs! > 0 ? Math.min(2_147_483_647, message.timeoutMs!) : PLUGIN_REQUEST_TIMEOUT_MS
      const timeout = timeoutMs ? setTimeout(() => controller.abort(new DOMException('요청 제한 시간을 넘었어.', 'TimeoutError')), timeoutMs) : undefined
      const finish = () => {
        clearTimeout(timeout)
        controller.signal.removeEventListener('abort', finish)
        if (requests.current.get(requestId)?.controller === controller) requests.current.delete(requestId)
      }
      requests.current.set(requestId, { controller, finish })
      controller.signal.addEventListener('abort', finish, { once: true })
      let streaming = false
      const request = <T,>(suffix: string, method = 'GET', body?: unknown) => pluginRequest<T>(suffix, method, body, controller.signal)
      void (async () => {
        if (message.method === 'app.fetch') return fetchPluginNative(instance.id, message.args, controller.signal)
        if (JSON.stringify(message.args ?? null).length > 4_500_000) throw new Error('요청이 너무 커.')
        const args = message.args as Record<string, unknown> | undefined
        if (message.method === 'ui.notify') {
          const text = typeof args?.message === 'string' ? args.message.slice(0, 500) : ''
          const key = typeof args?.key === 'string' ? `plugin:${instance.plugin.id}:${args.key.slice(0, 100)}` : undefined
          if (!text && key) { closeSnackbar(key); return { shown: false } }
          if (!text) throw new ApiRequestError('알릴 문구가 비어 있어.', 400)
          const noticeId = typeof args?.id === 'string' ? args.id.slice(0, 100) : ''
          const actionLabel = typeof args?.actionLabel === 'string' ? args.actionLabel.slice(0, 40) : ''
          const durationMs = Number(args?.durationMs)
          const hasAction = !!noticeId && !!actionLabel
          const cardKey = key ?? (hasAction ? `plugin:${instance.id}:${noticeId}` : undefined)
          if (cardKey) { if (hasAction) actionNotices.current.add(cardKey); else actionNotices.current.delete(cardKey) }
          showSnackbar({
            message: text, tone: args?.tone === 'error' ? 'error' : 'info', key: cardKey,
            durationMs: durationMs > 0 ? Math.min(60_000, durationMs) : undefined,
            action: hasAction ? { label: actionLabel, onClick: () => channel.current?.postMessage({ type: 'notice-action', id: noticeId }) } : undefined,
          })
          return { shown: true }
        }
        if (message.method === 'ui.confirm') {
          const text = (key: string, limit: number) => typeof args?.[key] === 'string' && args[key] ? args[key].slice(0, limit) : undefined
          const title = text('title', 200)
          if (!title) throw new ApiRequestError('물어볼 문구가 비어 있어.', 400)
          return confirm({ title, description: text('description', 1000), confirmLabel: text('confirmLabel', 40), cancelLabel: text('cancelLabel', 40), tone: args?.danger === true ? 'destructive' : 'default' })
        }
        if (message.method === 'ui.reopen') { reopen.current?.(); return { reopening: !!reopen.current } }
        if (message.method === 'pickMedia') {
          if ((args?.kind !== undefined && (typeof args.kind !== 'string' || !['image', 'video', 'all'].includes(args.kind)))
            || (args?.max !== undefined && (typeof args.max !== 'number' || !Number.isInteger(args.max) || args.max < 0))
            || (args?.title !== undefined && typeof args.title !== 'string')) {
            throw new ApiRequestError(t({ ko: '미디어 선택 옵션을 확인해줘.', en: 'Check the media picker options.' }), 400)
          }
          await request(`/instances/${instance.id}`)
          controller.signal.throwIfAborted()
          // On a shared page that declares media.pick, the picker's requests name this window until the picks are read.
          const releaseLend = pickLends.current ? openPluginLendWindow(instance.id) : () => {}
          try {
          const selected = await new Promise<MediaLibrarySelection[]>((resolve, reject) => {
            const remove = () => {
              controller.signal.removeEventListener('abort', abort)
              setMediaPicks(items => items.filter(item => item.id !== requestId))
            }
            const abort = () => { remove(); reject(controller.signal.reason) }
            controller.signal.addEventListener('abort', abort, { once: true })
            setMediaPicks(items => [...items, { id: requestId, input: (args ?? {}) as PluginMediaPickOptions, resolve: result => { remove(); resolve(result) } }])
          })
          const result: PluginMediaPickItem[] = []
          for (let offset = 0; offset < selected.length; offset += IMAGE_BATCH_MAX_COUNT) {
            const batch = selected.slice(offset, offset + IMAGE_BATCH_MAX_COUNT)
            const records = await getImagesBatch(batch.map(item => item.compositeHash), { signal: controller.signal })
            const byHash = new Map(records.map(item => [item.composite_hash, item]))
            for (const item of batch) {
              const record = byHash.get(item.compositeHash)
              result.push({ ...item, kind: item.mimeType?.startsWith('video/') ? 'video' : 'image', width: record?.width ?? null, height: record?.height ?? null })
            }
          }
          return result
          } finally { releaseLend() }
        }
        if (message.method === 'app.download') {
          const path = pluginNativeApiPath(String(args?.path ?? ''), [window.location.origin, new URL(buildApiUrl('/'), window.location.href).origin])
          await request(`/instances/${instance.id}`)
          const link = document.createElement('a')
          link.href = buildApiUrl(path); link.download = Array.from(String(args?.filename ?? '')).map(char => char.charCodeAt(0) < 32 || '/\\'.includes(char) ? '_' : char).join('').slice(0, 200)
          document.body.append(link); link.click(); link.remove()
          return { started: true }
        }
        if (message.method === 'app.tools') return request(`/instances/${instance.id}/app/tools`, 'POST', args ?? {})
        if (message.method === 'app.call' || message.method === 'app.action') return appCall(message.method === 'app.call' ? 'call' : 'action', args, controller.signal)
        if (message.method === 'app.getRequest') return request(`/instances/${instance.id}/app/requests/${encodeURIComponent(String(args?.requestId ?? ''))}`)
        if (message.method === 'app.cancel') return request(`/instances/${instance.id}/app/requests/${encodeURIComponent(String(args?.requestId ?? ''))}/cancel`, 'POST')
        if (message.method === 'server.request') return request(`/instances/${instance.id}/server`, 'POST', { body: args?.body ?? null })
        if (message.method === 'page.form.get' || message.method === 'page.form.fill') {
          if (!embed || !hostPage) throw new ApiRequestError('화면 입력은 생성 화면 블록에서만 쓸 수 있어.', 400)
          if (message.method === 'page.form.get') return hostPage.form()
          const values = args?.values
          if (!values || typeof values !== 'object' || Array.isArray(values)) throw new ApiRequestError('채울 값은 { 필드 ID: 값 } 객체여야 해.', 400)
          hostPage.fillForm(values as Record<string, unknown>)
          return { filled: Object.keys(values) }
        }
        if (['storage.get', 'storage.set', 'storage.delete'].includes(message.method ?? '')) return request(`/instances/${instance.id}/storage/${message.method!.split('.')[1]}`, 'POST', args)
        if (message.method === 'media.open') {
          const media = await request<{ token: string; expiresAt: number; name: string; mimeType: string }>(`/instances/${instance.id}/artifact-media`, 'POST', args)
          return { url: new URL(`/api/plugin-media/artifact/${media.token}`, window.location.href).href, expiresAt: media.expiresAt, name: media.name, mimeType: media.mimeType }
        }
        if (message.method === 'preview.open' || message.method === 'preview.update') {
          const { url, ...content } = (args ?? {}) as { url?: unknown }
          const token = message.method === 'preview.update' ? /^\/api\/plugin-media\/preview\/([a-f0-9]{48})\/$/.exec(new URL(String(url ?? ''), window.location.href).pathname)?.[1] : undefined
          if (message.method === 'preview.update' && !token) throw new ApiRequestError('이 화면에서 연 미리보기 주소를 넘겨줘.', 400)
          const preview = await request<{ token: string; expiresAt: number }>(`/instances/${instance.id}/previews${token ? `/${token}` : ''}`, token ? 'PUT' : 'POST', content)
          return { url: new URL(`/api/plugin-media/preview/${preview.token}/`, window.location.href).href, expiresAt: preview.expiresAt }
        }
        if (message.method === 'navigation.openChat') {
          const threadId = Number(args?.threadId)
          if (!chat?.canUse || !Number.isSafeInteger(threadId) || threadId < 1) throw new ApiRequestError('열 수 있는 대화를 선택해줘.', 400)
          if (!mayOpenPage.current('/chat')) throw new ApiRequestError(t({ ko: '이 계정으로는 열 수 없는 페이지야.', en: 'This account cannot open that page.' }), 403)
          await request(`/instances/${instance.id}`)
          await getCodexChatThread(threadId, 1)
          controller.signal.throwIfAborted()
          chat.selectThread(threadId); navigate('/chat'); return { navigated: true }
        }
        if (message.method === 'navigation.open') {
          const path = String(args?.path ?? '')
          if (!path.startsWith('/') || path.startsWith('//') || /[\\#]/.test(path) || chatPagePermission(path.split('?')[0]) === null) throw new ApiRequestError('등록된 앱 페이지 경로를 사용해줘.', 400)
          if (!mayOpenPage.current(path)) throw new ApiRequestError(t({ ko: '이 계정으로는 열 수 없는 페이지야.', en: 'This account cannot open that page.' }), 403)
          // Image pages go back to their source screen; without it closing an image opened here would land on Home.
          // The app uses a hash router, so the current page path is location.hash without its "#".
          navigate(path, { state: { sourcePath: window.location.hash.slice(1) } satisfies ImageSourceLocationState }); return { navigated: true }
        }
        if (message.method === 'events.subscribe') {
          eventSubscription.current?.()
          eventSubscription.current = args?.enabled === false ? null : createRuntimeEventStream({
            onEnvelope: envelope => connection.port1.postMessage({ type: 'event', event: envelope }),
            onStatusChange: status => connection.port1.postMessage({ type: 'event', event: { name: 'connection', status } }),
            onResync: () => connection.port1.postMessage({ type: 'event', event: { name: 'resync' } }),
            onSessionExpired: stop,
          })
          return { subscribed: args?.enabled !== false }
        }
        if (['llm.profiles', 'llm.profile', 'llm.measure', 'llm.asset', 'llm.start', 'llm.get', 'llm.cancel', 'llm.decide', 'llm.judgeTurn', 'llm.room', 'llm.forgetRooms', 'llm.discard'].includes(message.method ?? '')) return request(`/instances/${instance.id}/llm/${message.method!.split('.')[1]}`, 'POST', args ?? {})
        if (['workspace.list', 'workspace.read', 'workspace.stat'].includes(message.method ?? '')) return request(`/instances/${instance.id}/workspace/${message.method!.split('.')[1]}`, 'POST', args)
        if (message.method === 'workspace.proposeChanges' || message.method === 'media.proposeProcess') {
          const suffix = message.method === 'workspace.proposeChanges' ? 'workspace/changes' : 'media-proposals'
          const proposal = await request<PluginWorkspaceProposal | PluginMediaProposal>(`/instances/${instance.id}/${suffix}`, 'POST', args)
          if (alive.current) setProposals(items => [...items, proposal].slice(-4))
          return { proposalId: proposal.id, status: 'pending' }
        }
        if (message.method === 'workspace.proposeWrite') {
          const proposal = await request<PluginWorkspaceProposal>(`/instances/${instance.id}/workspace/proposals`, 'POST', args)
          if (alive.current) setProposals(items => [...items, proposal].slice(-4))
          return { proposalId: proposal.id, status: 'pending' }
        }
        if (message.method === 'workspace.media') {
          const media = await request<{ token: string; expiresAt: number }>(`/instances/${instance.id}/workspace/media`, 'POST', args)
          return { url: new URL(`/api/plugin-media/workspace/${media.token}`, window.location.href).href, expiresAt: media.expiresAt }
        }
        if (message.method === 'files.readText') return request(`/instances/${instance.id}/files/${encodeURIComponent(String(args?.fileId ?? ''))}`)
        if (message.method === 'files.proposeWrite') {
          const proposal = await proposePluginWrite(instance.id, message.args, controller.signal)
          if (alive.current) setProposals((items) => [...items, proposal].slice(-4))
          return { proposalId: proposal.id, status: 'pending' }
        }
        if (message.method === 'files.media') {
          const media = await request<{ token: string; expiresAt: number }>(`/instances/${instance.id}/media/${encodeURIComponent(String(args?.fileId ?? ''))}`, 'POST')
          return { url: new URL(`/api/plugin-media/${media.token}`, window.location.href).href, expiresAt: media.expiresAt }
        }
        throw new Error('등록되지 않은 SDK 호출이야.')
      })().then((result) => {
        if (result instanceof Response) {
          const response = pluginNativeResponse(result, finish)
          respond(response, false, response.body ? [response.body] : [])
          streaming = response.body !== null
        } else respond(result)
      }).catch((reason: unknown) => { controller.abort(); respond(reason, true) }).finally(() => { if (!streaming) finish() })
    }
    // Named only for accounts that can open those pages or edit by their own right, so a plugin can leave out what would fail.
    const allowed = [featurePermissions.canEdit && 'account.edit', imagePermissions.canOpenDetailPage && 'navigation.images', mayOpen('/files') && 'navigation.files', mayOpen('/chat') && 'navigation.chat'].filter(Boolean)
    frame.current?.contentWindow?.postMessage({ type: 'conai-plugin-connect', version: 1, instance: instance.id, features: [...PLUGIN_SDK_FEATURES, ...allowed], nativeApiRoots: PLUGIN_NATIVE_API_ROOTS, files: instance.files, workspace: instance.workspace, actions: instance.page.actions, language: document.documentElement.lang || 'ko', theme: hostTheme(), layout: app ? 'app' : 'page', context: embed ? { kind: 'generation-block', surface: embed.surface } : null, launch }, '*', [connection.port2])
    setConnected(true)
  }
  const apply = async (proposal: PluginProposal) => {
    setBusy(true); setError('')
    try {
      const route = proposalRoute(proposal)
      const approval = await pluginRequest<{ applied: boolean; approval?: string; result?: unknown }>(`/${route}/${proposal.id}/approve`, 'POST')
      const result = approval.applied ? approval.result : await pluginRequest(`/${route}/${proposal.id}/apply`, 'POST', { approval: approval.approval })
      setProposals((items) => items.filter((item) => item.id !== proposal.id))
      await queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })
      if ('source' in proposal && proposal.source === 'media') {
        const job = result as { jobId: string }
        setJobs(items => [...items.filter(item => item.jobId !== job.jobId), { jobId: job.jobId, proposalId: proposal.id, status: 'running' }].slice(-4))
      } else channel.current?.postMessage({ type: 'saved', proposalId: proposal.id, result })
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)) }
    finally { setBusy(false) }
  }
  const discard = (proposal: PluginProposal) => {
    void pluginRequest(`/${proposalRoute(proposal)}/${proposal.id}`, 'DELETE').catch(() => undefined)
    setProposals((items) => items.filter((item) => item.id !== proposal.id))
  }
  const closeReview = useCallback(() => setReview(false), [])
  const notices = <>
    {error ? <Alert variant="destructive" className="mb-2"><TriangleAlert /><AlertDescription>{error}</AlertDescription></Alert> : null}
    {connectionError ? <Alert variant="warning" className="mb-2"><TriangleAlert /><AlertDescription className="flex flex-wrap items-center gap-2"><span className="min-w-0 flex-1">{connectionError}</span>{closed ? app ? <Button size="sm" variant="secondary" onClick={app.onReopen}>{t({ ko: '다시 열기', en: 'Reopen' })}</Button> : null : <Button size="sm" variant="secondary" onClick={() => void checkConnection()}>{t({ ko: '다시 확인', en: 'Retry' })}</Button>}</AlertDescription></Alert> : null}
  </>
  const view = blockedFrame ? null : <iframe ref={frame} title={page.title} allow="autoplay; fullscreen; clipboard-read; clipboard-write" referrerPolicy="no-referrer" src={`/api/plugin-assets/${instance.plugin.id}/${instance.plugin.version}/${instance.page.entry}`} onLoad={connect} style={embed ? { height: embed.height } : undefined} className={cn('w-full border-0', !embed && 'min-h-0 flex-1', !app && 'rounded-sm')} />
  // The review bar floats over the bottom of the page: while it shows, the frame ends above it.
  const reviewing = proposals.length > 0 || appRequests.some((request) => request.status === 'pending') || jobs.some((job) => job.status === 'running')
  const bottomBar = `calc(${barHeight}px + ${reviewing ? 5 : 0}rem)`
  // The app's notices stay above both.
  useEffect(() => {
    document.documentElement.style.setProperty('--page-bottom-bar', bottomBar)
    return () => { document.documentElement.style.removeProperty('--page-bottom-bar') }
  }, [bottomBar])
  const barRoom = reviewing ? <div className="h-20 shrink-0" /> : null
  return <>
    {app ? <AppFrame app={app} cover={blockedFrame ? <ErrorState description={error} onRetry={app.onReopen} /> : drawn ? null : <LoadingState />}>
      <div className="px-(--theme-shell-inline-padding) pt-2 empty:hidden">{blockedFrame ? null : notices}</div>
      {view}
      {barRoom}
    </AppFrame> : embed ? <>{notices}{view}</> : (
      // A notice takes its room from the frame, so the window never scrolls beside it. The height is everything but the
      // shell header, the page toolbar (3.5rem) and the shell's bottom padding.
      <div className="flex h-[max(420px,calc(100dvh-var(--theme-shell-header-height)-var(--theme-shell-main-padding-bottom)-var(--shell-bottom-inset,0px)-3.5rem))] flex-col">
        {notices}
        {view}
        {barRoom}
      </div>
    )}
    {mediaPicks[0] ? <FeaturePermissionsContext.Provider value={pickLends.current && shared ? { ...featurePermissions, canBrowseLibrary: true } : featurePermissions}><ImagePermissionsContext.Provider value={pickLends.current ? { ...imagePermissions, canViewImages: true } : imagePermissions}>
      <AttachModal key={mediaPicks[0].id} title={mediaPicks[0].input.title ?? t({ ko: '라이브러리에서 고르기', en: 'Choose from the library' })} onClose={() => mediaPicks[0].resolve([])} library={{ mediaKind: mediaPicks[0].input.kind ?? 'all', maxCount: mediaPicks[0].input.max ?? Infinity, onPick: mediaPicks[0].resolve }} />
    </ImagePermissionsContext.Provider></FeaturePermissionsContext.Provider> : null}
    {/* App operations started here report their job result back to the plugin page. */}
    {appRequests.filter(request => request.jobId).map(request => <AppRequestJob key={request.id} jobId={request.jobId!} showProgress={false} onFinished={result => { channel.current?.postMessage({ type: 'saved', proposalId: request.id, result }); setAppResult(appResultSummary(result)) }} />)}
    <PluginReviewBar
      proposals={proposals}
      requests={appRequests}
      jobs={jobs}
      onReview={() => setReview(true)}
      onJobFinished={(job, status, result, failure) => {
        setJobs(items => items.map(item => item.jobId === job.jobId ? { ...item, status } : item))
        void queryClient.invalidateQueries({ queryKey: FILES_QUERY_KEY })
        if (status === 'completed') channel.current?.postMessage({ type: 'saved', proposalId: job.proposalId, result })
        if (status === 'failed' && failure) setError(failure)
      }}
    />
    {review ? <PluginReviewModal
      onClose={closeReview}
      proposals={proposals}
      requests={appRequests}
      busy={busy}
      closed={closed}
      onApply={apply}
      onDiscard={discard}
      location={(proposal) => 'source' in proposal ? [instance.workspace?.name, proposal.target].filter(Boolean).join(' / ') : proposal.name}
    /> : null}
  </>
}

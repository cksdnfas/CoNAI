import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { GenerationLayoutSurface } from '@conai/shared'
import { Navigate, useSearchParams } from 'react-router-dom'
import { ProviderIcon } from '@/components/common/provider-icons'
import { SegmentedControl } from '@/components/common/segmented-control'
import { useI18n } from '@/i18n'
import { useDesktopPageLayout } from '@/lib/use-desktop-page-layout'
import { cn } from '@/lib/utils'
import { getGenerationWorkflows } from '@/lib/api-image-generation-workflows'
import { formatCountDisplay, countStateFromQuery } from '@/lib/count-display'
import { GenerationNarrowSplit, type GenerationNarrowView } from './components/generation-narrow-split'
import { usePhoneToolsInMenu } from './components/generation-phone-menu'
import { GENERATION_TOOLBAR_STATUS_SLOT_ID } from './components/generation-toolbar-status'
import { useGenerationHistoryFeed } from './components/use-generation-history-feed'
import { resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useChatPage } from '@/features/codex-chat/chat-page-context'
import { useGenerationCarry, useHeldGenerationItem, usePendingHistorySettingsLoad } from './history-settings-load-store'
import { GenerationLayoutControls } from './layout/generation-layout-controls'
import { GenerationLayoutProvider, useGenerationLayout } from './layout/generation-layout-context'
import { GenerationLayoutListEditor } from './layout/generation-layout-list-editor'
import { resolveRecentStripPlacement } from './layout/generation-layout-ops'
import {
  IMAGE_GENERATION_GRAPH_EDIT_PARAM,
  IMAGE_GENERATION_GRAPH_PARAM,
  IMAGE_GENERATION_WORKFLOW_PARAM,
  getImageGenerationTabs,
  parseImageGenerationTab,
  parseImageGenerationWorkflowId,
  rememberGenerationTab,
  type ImageGenerationTab,
} from './image-generation-tabs'

const NaiGenerationPanelLazy = lazy(async () => {
  const module = await import('./components/nai-generation-panel')
  return { default: module.NaiGenerationPanel }
})

const ComfyGenerationPanelLazy = lazy(async () => {
  const module = await import('./components/comfy-generation-panel')
  return { default: module.ComfyGenerationPanel }
})

const CodexGenerationPanelLazy = lazy(async () => {
  const module = await import('./components/codex-generation-panel')
  return { default: module.CodexGenerationPanel }
})
const ImageApiGenerationPanelLazy = lazy(async () => {
  const module = await import('./components/image-api-generation-panel')
  return { default: module.ImageApiGenerationPanel }
})

const GenerationResultAreaLazy = lazy(async () => {
  const module = await import('./components/generation-result-area')
  return { default: module.GenerationResultArea }
})

const HeldItemStripLazy = lazy(async () => {
  const module = await import('./components/generation-carry-strip')
  return { default: module.HeldItemStrip }
})

const WorkflowArtifactExplorerPanelLazy = lazy(async () => {
  const module = await import('./components/workflow-artifact-explorer-panel')
  return { default: module.WorkflowArtifactExplorerPanel }
})

const ModuleWorkflowWorkspaceLazy = lazy(async () => {
  const module = await import('@/features/module-graph/module-graph-page')
  return { default: module.ModuleWorkflowWorkspace }
})

const WorkflowReservationsPanelLazy = lazy(async () => {
  const module = await import('./components/workflow-reservations-panel')
  return { default: module.WorkflowReservationsPanel }
})

const PROVIDER_TABS: ImageGenerationTab[] = ['nai', 'codex', 'api', 'comfyui']
/** The toolbar's tabs; reservations are a screen of the row above and show none. */
const TOOLBAR_TABS: ImageGenerationTab[] = [...PROVIDER_TABS, 'workflows']
/** Fixed bottom slot the provider panels portal their sticky Generate bar into on narrow screens. */
const STICKY_ACTION_BAR_SLOT_ID = 'generation-sticky-action-bar'


function PanelFallback() {
  return <div className="min-h-[16rem] animate-pulse rounded-sm bg-fill" />
}

/** Codex chat moved out of the generation tabs into its own panel and page; old `?tab=chat` links land there. */
export function ImageGenerationPage() {
  const [searchParams] = useSearchParams()
  return searchParams.get('tab') === 'chat' ? <Navigate to="/chat" replace /> : (
    <GenerationLayoutProvider>
      <ImageGenerationPageContent />
    </GenerationLayoutProvider>
  )
}

function ImageGenerationPageContent() {
  const { t, formatNumber } = useI18n()
  const chatPage = useChatPage()
  const [searchParams, setSearchParams] = useSearchParams()
  const [historyRefreshNonce, setHistoryRefreshNonce] = useState(0)
  const [narrowView, setNarrowView] = useState<GenerationNarrowView>('edit')
  const isWideLayout = useDesktopPageLayout()
  const rawTab = searchParams.get('tab')
  const activeTab = parseImageGenerationTab(rawTab)
  const isProviderTab = PROVIDER_TABS.includes(activeTab)
  // 선택한 ComfyUI 워크플로우는 URL 에 둔다. 새로고침/뒤로가기에도 같은 워크플로우로 돌아온다.
  const requestedComfyWorkflowId = parseImageGenerationWorkflowId(searchParams.get(IMAGE_GENERATION_WORKFLOW_PARAM))
  const selectedComfyWorkflowId = activeTab === 'comfyui' ? requestedComfyWorkflowId : null
  const setSelectedComfyWorkflowId = useCallback((workflowId: number | null, options?: { replace?: boolean }) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current)
      if (workflowId === null) {
        next.delete(IMAGE_GENERATION_WORKFLOW_PARAM)
      } else {
        next.set(IMAGE_GENERATION_WORKFLOW_PARAM, String(workflowId))
      }
      return next
    }, { replace: options?.replace })
  }, [setSearchParams])
  // The result view comes from the same workflow list the ComfyUI panel reads (and refetches after an editor save);
  // null while that list loads, so neither the history nor the explorer is fetched for the wrong mode. A failed list or
  // a workflow missing from it falls back to the history view, so the result area never waits forever.
  const selectedComfyWorkflowResultModeQuery = useQuery({
    queryKey: ['image-generation-workflows'],
    queryFn: () => getGenerationWorkflows(true, 'all'),
    enabled: activeTab === 'comfyui' && selectedComfyWorkflowId !== null,
    select: (workflows) => workflows.find((workflow) => workflow.id === selectedComfyWorkflowId)?.result_view_mode ?? null,
  })
  const selectedComfyWorkflowResultMode = activeTab === 'comfyui' && selectedComfyWorkflowId !== null
    ? selectedComfyWorkflowResultModeQuery.data ?? (selectedComfyWorkflowResultModeQuery.isPending ? null : 'history')
    : null
  const isComfyResultModePending = activeTab === 'comfyui' && selectedComfyWorkflowId !== null && selectedComfyWorkflowResultMode === null
  const shouldShowArtifactExplorer = selectedComfyWorkflowResultMode === 'artifact_explorer'
  const shouldShowHistory = activeTab === 'nai' || activeTab === 'codex' || activeTab === 'api' || selectedComfyWorkflowResultMode === 'history'
  const shouldShowResultPanel = shouldShowHistory || shouldShowArtifactExplorer || isComfyResultModePending
  const historyServiceType = activeTab === 'nai'
    ? 'novelai'
    : activeTab === 'codex'
      ? 'codex'
      : activeTab === 'api'
        ? 'image_api'
        : 'comfyui'
  const historyWorkflowId = activeTab === 'comfyui' ? selectedComfyWorkflowId : null
  const useWideSplitPaneScroll = isWideLayout && shouldShowResultPanel
  // 좁은 화면은 편집 먼저: 편집 | 결과 전환, 생성 바는 화면 아래에 고정.
  const useNarrowTabs = !isWideLayout && shouldShowResultPanel
  const historyFeed = useGenerationHistoryFeed({
    refreshNonce: historyRefreshNonce,
    serviceType: historyServiceType,
    workflowId: historyWorkflowId,
    enabled: shouldShowHistory || (chatPage?.enabled === true && activeTab === 'comfyui' && selectedComfyWorkflowId !== null),
  })

  // "이 설정 불러오기": 기록의 제공자 탭/워크플로우로 옮기고, 좁은 화면에서는 편집 보기로 돌린다.
  // 실제 폼 적용과 덮어쓰기 확인은 해당 제공자 패널이 맡는다.
  const pendingHistorySettingsLoad = usePendingHistorySettingsLoad()
  const handledHistorySettingsLoadNonceRef = useRef(0)
  useEffect(() => {
    if (!pendingHistorySettingsLoad || handledHistorySettingsLoadNonceRef.current === pendingHistorySettingsLoad.nonce) {
      return
    }

    handledHistorySettingsLoadNonceRef.current = pendingHistorySettingsLoad.nonce
    const targetTab: ImageGenerationTab = pendingHistorySettingsLoad.serviceType === 'novelai'
      ? 'nai'
      : pendingHistorySettingsLoad.serviceType === 'codex'
        ? 'codex'
        : pendingHistorySettingsLoad.serviceType === 'image_api'
          ? 'api'
          : 'comfyui'
    const targetWorkflowId = targetTab === 'comfyui' ? pendingHistorySettingsLoad.workflowId : null
    if (activeTab !== targetTab || selectedComfyWorkflowId !== targetWorkflowId) {
      setSearchParams((current) => {
        const next = new URLSearchParams(current)
        next.set('tab', targetTab)
        if (targetWorkflowId !== null) {
          next.set(IMAGE_GENERATION_WORKFLOW_PARAM, String(targetWorkflowId))
        } else {
          next.delete(IMAGE_GENERATION_WORKFLOW_PARAM)
        }
        return next
      })
    }
    setNarrowView('edit')
  }, [activeTab, pendingHistorySettingsLoad, selectedComfyWorkflowId, setSearchParams])

  // "생성에 쓰기": 들고 온 그림은 마지막으로 보던 엔진 탭의 편집 칸 맨 위에 놓인다.
  useEffect(() => {
    if (isProviderTab) {
      rememberGenerationTab(activeTab, selectedComfyWorkflowId)
    }
  }, [activeTab, isProviderTab, selectedComfyWorkflowId])
  const accountOwner = resolveAccountDraftOwner(useAuthStatusQuery().data)
  const carryNonce = useGenerationCarry(accountOwner)?.nonce
  useEffect(() => {
    if (carryNonce !== undefined) {
      setNarrowView('edit')
    }
  }, [carryNonce])

  // 생성 요청이 큐에 들어가면 좁은 화면은 결과 보기로 넘겨 진행 상황을 바로 보여 준다.
  // 결과/기록 중 보고 있던 쪽은 그대로 둔다(기록을 보던 사람을 결과로 끌어가지 않는다).
  const handleHistoryRefresh = () => {
    setHistoryRefreshNonce((current) => current + 1)
    if (!isWideLayout) {
      setNarrowView('result')
    }
  }

  // What the ComfyUI and module graph tabs showed when they were left (null: the list); coming back shows it again.
  const lastTabParamsRef = useRef<{ comfyWorkflowId: string | null; graphId: string | null; graphEdit: string | null }>({
    comfyWorkflowId: null,
    graphId: null,
    graphEdit: null,
  })

  const handleChangeTab = (nextTab: ImageGenerationTab) => {
    if (activeTab === 'comfyui') {
      lastTabParamsRef.current.comfyWorkflowId = searchParams.get(IMAGE_GENERATION_WORKFLOW_PARAM)
    }
    if (activeTab === 'workflows') {
      lastTabParamsRef.current.graphId = searchParams.get(IMAGE_GENERATION_GRAPH_PARAM)
      lastTabParamsRef.current.graphEdit = searchParams.get(IMAGE_GENERATION_GRAPH_EDIT_PARAM)
    }

    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.set('tab', nextTab)
    if (nextTab === 'comfyui') {
      if (!nextSearchParams.get(IMAGE_GENERATION_WORKFLOW_PARAM) && lastTabParamsRef.current.comfyWorkflowId) {
        nextSearchParams.set(IMAGE_GENERATION_WORKFLOW_PARAM, lastTabParamsRef.current.comfyWorkflowId)
      }
    } else {
      nextSearchParams.delete(IMAGE_GENERATION_WORKFLOW_PARAM)
    }
    if (nextTab === 'workflows') {
      if (!nextSearchParams.get(IMAGE_GENERATION_GRAPH_PARAM) && lastTabParamsRef.current.graphId) {
        nextSearchParams.set(IMAGE_GENERATION_GRAPH_PARAM, lastTabParamsRef.current.graphId)
        if (lastTabParamsRef.current.graphEdit) {
          nextSearchParams.set(IMAGE_GENERATION_GRAPH_EDIT_PARAM, lastTabParamsRef.current.graphEdit)
        }
      }
    } else {
      nextSearchParams.delete(IMAGE_GENERATION_GRAPH_PARAM)
      nextSearchParams.delete(IMAGE_GENERATION_GRAPH_EDIT_PARAM)
    }
    setNarrowView('edit')
    setSearchParams(nextSearchParams)
  }

  useEffect(() => {
    if (activeTab !== 'comfyui' && requestedComfyWorkflowId !== null) {
      setSelectedComfyWorkflowId(null, { replace: true })
    }
  }, [activeTab, requestedComfyWorkflowId, setSelectedComfyWorkflowId])

  // 알 수 없는 tab 값은 기본 제공자로 바로잡는다(`workflow` 같은 별칭은 그대로 둔다).
  useEffect(() => {
    if (rawTab === null || rawTab === 'workflow' || rawTab === activeTab) {
      return
    }

    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.set('tab', activeTab)
    setSearchParams(nextSearchParams, { replace: true })
  }, [activeTab, rawTab, searchParams, setSearchParams])

  const stickyActionBarTargetId = useNarrowTabs ? STICKY_ACTION_BAR_SLOT_ID : undefined

  const generationLayout = useGenerationLayout()
  const layoutSurface: GenerationLayoutSurface | null = activeTab === 'nai'
    ? 'nai'
    : activeTab === 'codex'
      ? 'codex'
      : activeTab === 'api'
        ? 'image-api'
        : activeTab === 'comfyui'
          ? (selectedComfyWorkflowId !== null ? 'comfy' : 'comfy-home')
          : null
  // Provider tabs on wide screens: the preset's columns hold the form blocks and the result block together.
  const useBlockLayout = isProviderTab && isWideLayout && shouldShowResultPanel
  const useComfyHomeBlockLayout = activeTab === 'comfyui' && selectedComfyWorkflowId === null && isWideLayout
  const layoutEditingSurface = generationLayout.editing
  // On a phone the engine status and the layout picker live in the Generate bar's "…" menu (the editor stays here).
  const phoneToolsInMenu = usePhoneToolsInMenu()
  const isNarrowLayoutEditing = !isWideLayout && layoutEditingSurface !== null

  const resultPanel = shouldShowArtifactExplorer && selectedComfyWorkflowId !== null ? (
    <WorkflowArtifactExplorerPanelLazy
      refreshNonce={historyRefreshNonce}
      workflowId={selectedComfyWorkflowId}
      splitPaneScroll={useWideSplitPaneScroll}
    />
  ) : shouldShowHistory ? (
    <GenerationResultAreaLazy
      key={`${historyServiceType}:${historyWorkflowId ?? ''}`}
      feed={historyFeed}
      serviceType={historyServiceType}
      workflowId={historyWorkflowId}
      splitPaneScroll={useWideSplitPaneScroll}
      compact={!isWideLayout}
      recentStrip={layoutSurface ? resolveRecentStripPlacement(generationLayout.presetOf(layoutSurface)) : undefined}
    />
  ) : isComfyResultModePending ? <PanelFallback /> : null

  const blockLayoutProps = useBlockLayout ? { result: <Suspense fallback={<PanelFallback />}>{resultPanel}</Suspense> } : undefined
  const controllerPanel = activeTab === 'nai'
    ? (
      <NaiGenerationPanelLazy
        onHistoryRefresh={handleHistoryRefresh}
        historyRecords={historyFeed.historyRecords}
        splitPaneScroll={useWideSplitPaneScroll}
        compactActionBar={useWideSplitPaneScroll || useNarrowTabs}
        compactActionBarContentTargetId={stickyActionBarTargetId}
        statusPortalTargetId={GENERATION_TOOLBAR_STATUS_SLOT_ID}
        blockLayout={blockLayoutProps}
      />
    )
    : activeTab === 'codex'
      ? (
        <CodexGenerationPanelLazy
          onHistoryRefresh={handleHistoryRefresh}
          historyRecords={historyFeed.historyRecords}
          splitPaneScroll={useWideSplitPaneScroll}
          compactActionBarContentTargetId={stickyActionBarTargetId}
          statusPortalTargetId={GENERATION_TOOLBAR_STATUS_SLOT_ID}
          blockLayout={blockLayoutProps}
        />
      )
      : activeTab === 'api'
        ? (
          <ImageApiGenerationPanelLazy
            onHistoryRefresh={handleHistoryRefresh}
            historyRecords={historyFeed.historyRecords}
            splitPaneScroll={useWideSplitPaneScroll}
            compactActionBarContentTargetId={stickyActionBarTargetId}
            statusPortalTargetId={GENERATION_TOOLBAR_STATUS_SLOT_ID}
            blockLayout={blockLayoutProps}
          />
        )
      : activeTab === 'comfyui'
        ? (
          <ComfyGenerationPanelLazy
            onHistoryRefresh={handleHistoryRefresh}
            historyRecords={historyFeed.historyRecords}
            selectedWorkflowId={selectedComfyWorkflowId}
            onSelectedWorkflowChange={setSelectedComfyWorkflowId}
            splitPaneScroll={useWideSplitPaneScroll}
            compactActionBarContentTargetId={stickyActionBarTargetId}
            statusPortalTargetId={GENERATION_TOOLBAR_STATUS_SLOT_ID}
            blockLayout={blockLayoutProps}
            homeBlockLayout={useComfyHomeBlockLayout}
          />
        )
        : null

  // 엔진 4개와 모듈 그래프를 아이콘 한 줄로, 이름은 툴팁으로.
  const tabItems = getImageGenerationTabs(t)
    .filter((item) => TOOLBAR_TABS.includes(item.value))
    .map((item) => ({ value: item.value, label: <ProviderIcon provider={item.value} />, ariaLabel: item.label }))
  const historyTotal = historyFeed.historyQuery.data?.pages[0]?.total
  const resultCountLabel = shouldShowHistory && historyTotal !== undefined
    ? formatCountDisplay(countStateFromQuery({ total: historyTotal, isError: historyFeed.historyQuery.isError }), { t, formatNumber }).text
    : null

  const toolbar = (
    <div data-slot="page-toolbar" className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 py-2 sm:gap-3">
      <SegmentedControl
        value={activeTab}
        items={tabItems}
        onChange={(next) => handleChangeTab(next as ImageGenerationTab)}
        size={isWideLayout ? 'sm' : 'xs'}
        semantics="tabs"
        ariaLabel={t({ ko: '생성 메뉴', en: 'Generation sections' })}
        className="max-w-full"
      />
      {/* 폰 폭에서는 연결 상태를 탭 아랫줄로 내린다. 비어 있으면(워크플로우·예약작업) 줄을 차지하지 않는다. */}
      <div
        id={GENERATION_TOOLBAR_STATUS_SLOT_ID}
        className={cn('flex min-w-0 flex-1 flex-wrap items-center max-sm:order-last max-sm:basis-full max-sm:empty:hidden', !isProviderTab && 'invisible', phoneToolsInMenu && 'hidden')}
      />
      {/* 레이아웃 버튼은 폰 폭에서도 탭 줄 오른쪽 끝에 남는다(상태 줄 뒤로 밀려 혼자 한 줄을 차지하지 않게). */}
      <div className={cn('ml-auto flex shrink-0 items-center empty:hidden', phoneToolsInMenu && layoutEditingSurface === null && 'hidden')}>
        <GenerationLayoutControls wide={isWideLayout} />
      </div>
      <h1 className="sr-only">{t('pageAccessCatalog.generation')}</h1>
    </div>
  )

  // The module graph and the reservations have no form with a strip of its own: what a library sent waits here.
  const heldItemStrip = useHeldGenerationItem(accountOwner) ? <Suspense fallback={null}><HeldItemStripLazy /></Suspense> : null

  // The workflows tab sits in the same frame as the other tabs (toolbar in the same place); on wide screens an open
  // workflow fills the remaining height, so its form, results and node editor scroll inside themselves.
  if (activeTab === 'workflows') {
    const isGraphOpen = searchParams.has(IMAGE_GENERATION_GRAPH_PARAM) || searchParams.has(IMAGE_GENERATION_GRAPH_EDIT_PARAM)
    const fillsHeight = isWideLayout && isGraphOpen
    return (
      <div
        className={cn(
          fillsHeight
            ? 'flex h-[calc(100vh-var(--theme-shell-header-height)-var(--theme-shell-main-padding-bottom)-var(--shell-bottom-inset)-var(--page-top-offset,0px))] min-h-0 flex-col ring-room-clip'
            : isWideLayout || isGraphOpen ? 'pb-0' : 'pb-6',
        )}
      >
        <div className="shrink-0 pb-2">
          {toolbar}
        </div>
        {isNarrowLayoutEditing ? <GenerationLayoutListEditor surface={layoutEditingSurface} /> : null}
        <div className={isNarrowLayoutEditing ? 'hidden' : 'contents'}>
          {heldItemStrip}
          <Suspense fallback={<PanelFallback />}>
            <ModuleWorkflowWorkspaceLazy isWideLayout={isWideLayout} />
          </Suspense>
        </div>
      </div>
    )
  }

  const useFixedHeightLayout = useWideSplitPaneScroll

  return (
    <div
      className={cn(
        useNarrowTabs && narrowView === 'edit' ? 'pb-28' : isWideLayout ? 'pb-0' : 'pb-6',
        useFixedHeightLayout && 'flex h-[calc(100vh-var(--theme-shell-header-height)-var(--theme-shell-main-padding-bottom)-var(--shell-bottom-inset)-var(--page-top-offset,0px))] min-h-0 flex-col ring-room-clip',
      )}
    >
      {/* Every screen keeps the same gap under the toolbar; reservations bring their own. */}
      {activeTab === 'reservations' ? null : <div className="shrink-0 pb-2">{toolbar}</div>}

      {activeTab === 'reservations' ? (
        <>
          {heldItemStrip}
          <Suspense fallback={<PanelFallback />}>
            <WorkflowReservationsPanelLazy />
          </Suspense>
        </>
      ) : null}

      {isNarrowLayoutEditing ? <GenerationLayoutListEditor surface={layoutEditingSurface} /> : null}

      {isProviderTab && controllerPanel ? (
        useBlockLayout ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <Suspense fallback={<PanelFallback />}>
              {controllerPanel}
            </Suspense>
          </div>
        ) : isWideLayout ? (
          <div
            className={cn(
              'grid items-start gap-8',
              shouldShowResultPanel ? 'grid-cols-[minmax(360px,4fr)_minmax(0,6fr)]' : 'grid-cols-1',
              useWideSplitPaneScroll && 'min-h-0 flex-1 items-stretch',
            )}
          >
            <div className={cn('min-w-0', useWideSplitPaneScroll && 'flex min-h-0 flex-col ring-room-clip')}>
              <Suspense fallback={<PanelFallback />}>
                {controllerPanel}
              </Suspense>
            </div>
            {shouldShowResultPanel ? (
              <div className={cn('min-w-0', useWideSplitPaneScroll && 'flex min-h-0 flex-col ring-room-clip')}>
                <Suspense fallback={<PanelFallback />}>
                  {resultPanel}
                </Suspense>
              </div>
            ) : null}
          </div>
        ) : useNarrowTabs ? (
          <GenerationNarrowSplit
            view={narrowView}
            onViewChange={setNarrowView}
            resultLabel={resultCountLabel ? `${t({ ko: '결과', en: 'Result' })} (${resultCountLabel})` : undefined}
            controller={<Suspense fallback={<PanelFallback />}>{controllerPanel}</Suspense>}
            result={<Suspense fallback={<PanelFallback />}>{resultPanel}</Suspense>}
            stickySlotId={STICKY_ACTION_BAR_SLOT_ID}
            className={cn(isNarrowLayoutEditing && 'hidden')}
          />
        ) : (
          <div className={cn('min-w-0', isNarrowLayoutEditing && 'hidden')}>
            <Suspense fallback={<PanelFallback />}>
              {controllerPanel}
            </Suspense>
          </div>
        )
      ) : null}
    </div>
  )
}

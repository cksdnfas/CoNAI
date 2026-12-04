import { CONTENT_PERMISSIONS } from '@conai/shared'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useI18n } from '@/i18n'
import type { GenerationWorkflowDetail, PublicComfyWorkflow } from '@/lib/api-image-generation-types'
import { DEFAULT_COMFY_MODEL_API_PATHS, getGenerationWorkflow, getGenerationCustomDropdownLists, scanGenerationComfyUIModelDropdownLists } from '@/lib/api-image-generation-workflows'
import { queuePublicGenerationWorkflowJob } from '@/lib/api-public-workflows'
import { useDesktopPageLayout } from '@/lib/use-desktop-page-layout'
import { IMAGE_GENERATION_TARGET_GROUP_KEY, useGenerationTargetGroupPath } from '@/features/groups/generation-target-group-store'
import { useGenerationFileName } from './generation-file-name-store'
import { refreshGenerationQueueViews } from './components/generation-queue-actions'
import type { GenerationNarrowView } from './components/generation-narrow-split'
import { PublicQueueLimitNotice } from './components/public-queue-limit-notice'
import { PUBLIC_STICKY_ACTION_BAR_SLOT_ID, PublicWorkflowFrame } from './components/public-workflow-frame'
import { GenerationResultArea } from './components/generation-result-area'
import { ComfyWorkflowControllerPanel } from './components/comfy-workflow-controller-panel'
import { useComfyWorkflowDraft } from './components/use-comfy-workflow-draft'
import { useComfyFieldValidation } from './components/use-comfy-field-validation'
import { useHistorySettingsLoad } from './components/use-history-settings-load'
import { useChatPage } from '@/features/codex-chat/chat-page-context'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { WorkflowArtifactExplorerPanel } from './components/workflow-artifact-explorer-panel'
import { useComfyChatPage } from './components/use-comfy-chat-page'
import { findAutoCollectedPowerLoraOptions } from './components/power-lora-loader-utils'

const ComfyWorkflowAuthoringModalLazy = lazy(() => import('./components/comfy-workflow-authoring-modal').then((module) => ({ default: module.ComfyWorkflowAuthoringModal })))
import { useGenerationHistoryFeed } from './components/use-generation-history-feed'
import { useGenerationLayout } from './layout/generation-layout-context'
import { resolveRecentStripPlacement } from './layout/generation-layout-ops'
import {
  buildWorkflowDraft,
  buildWorkflowPromptData,
} from './image-generation-drafts'
import { buildComfyDraftFromHistoryPayload, confirmHistorySettingsOverwrite, getHistorySettingsLoadedMessage, hasWorkflowDraftDifference } from './history-settings-mapping'
import {
  getErrorMessage,
  parseNumberInput,
  type ComfyUIServerTestState,
  type SelectedImageDraft,
  type WorkflowFieldDraftValue,
} from './image-generation-shared'

const PUBLIC_QUEUE_REGISTRATION_MIN = 1
const PUBLIC_QUEUE_REGISTRATION_MAX_FALLBACK = 32
const NO_SERVER_TESTS: Record<number, ComfyUIServerTestState> = {}
const ignoreTargetChange = () => {}

function resolvePublicQueueMaxCount(value?: number | null) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return PUBLIC_QUEUE_REGISTRATION_MAX_FALLBACK
  }

  return Math.min(PUBLIC_QUEUE_REGISTRATION_MAX_FALLBACK, Math.max(PUBLIC_QUEUE_REGISTRATION_MIN, Math.trunc(value)))
}

function clampQueueRegistrationCount(value: string, maxCount: number) {
  const parsed = Math.trunc(parseNumberInput(value, PUBLIC_QUEUE_REGISTRATION_MIN))
  return Math.min(maxCount, Math.max(PUBLIC_QUEUE_REGISTRATION_MIN, parsed))
}

/**
 * A ComfyUI workflow shared by link. It is the generation page's workflow screen (same controller, result area and
 * layout presets); only the data routes differ: the public ones, where the server picks the ComfyUI target and
 * applies the viewer's queue limits.
 */
export function PublicComfyWorkflowPage({ slug, workflow, refetch }: { slug: string; workflow: PublicComfyWorkflow; refetch: () => Promise<{ error: unknown }> }) {
  const navigate = useNavigate()
  const isWideLayout = useDesktopPageLayout()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const { t, formatNumber } = useI18n()
  const chatPage = useChatPage()
  const confirm = useConfirm()
  const generationLayout = useGenerationLayout()
  const authStatusQuery = useAuthStatusQuery()
  const draftStorageOwner = resolveAccountDraftOwner(authStatusQuery.data)
  const [historyRefreshNonce, setHistoryRefreshNonce] = useState(0)
  const [narrowView, setNarrowView] = useState<GenerationNarrowView>('edit')
  const [queueRegistrationCount, setQueueRegistrationCount] = useState('1')
  const { requestFileName } = useGenerationFileName()
  const { requestPath: targetGroupPath } = useGenerationTargetGroupPath(IMAGE_GENERATION_TARGET_GROUP_KEY)
  const [authoringWorkflow, setAuthoringWorkflow] = useState<GenerationWorkflowDetail | null>(null)
  const [isAuthoringOpen, setIsAuthoringOpen] = useState(false)
  const authoringDropdowns = useQuery({ queryKey: ['image-generation-custom-dropdown-lists'], queryFn: getGenerationCustomDropdownLists, enabled: isAuthoringOpen || authStatusQuery.data?.permissionKeys.includes(CONTENT_PERMISSIONS.read) === true })
  const [isQueueSubmitting, setIsQueueSubmitting] = useState(false)
  const [isRefreshingDropdownLists, setIsRefreshingDropdownLists] = useState(false)

  const workflowFields = workflow.marked_fields
  const { workflowDraft, setWorkflowDraft, workflowDraftOwnerId, persistDraft, resetDraft } = useComfyWorkflowDraft(draftStorageOwner, workflow, workflowFields)
  const { fieldIssues, clearFieldIssue, clearFieldIssues, validate } = useComfyFieldValidation(workflow.id, workflowFields, workflowDraft, showSnackbar)
  const shouldShowArtifactExplorer = workflow.result_view_mode === 'artifact_explorer'
  const publicQueueMaxCount = resolvePublicQueueMaxCount(workflow.public_queue_max_count)
  const historyFeed = useGenerationHistoryFeed({
    refreshNonce: historyRefreshNonce,
    serviceType: 'comfyui',
    workflowId: workflow.id,
    publicWorkflowSlug: slug,
    enabled: !shouldShowArtifactExplorer || chatPage?.enabled === true,
  })

  useEffect(() => {
    setQueueRegistrationCount((current) => String(clampQueueRegistrationCount(current, publicQueueMaxCount)))
  }, [publicQueueMaxCount])

  const handleFieldChange = (fieldId: string, value: WorkflowFieldDraftValue) => {
    setWorkflowDraft((current) => ({
      ...current,
      [fieldId]: value,
    }))
    clearFieldIssue(fieldId)
  }

  const handleImageChange = (fieldId: string, image?: SelectedImageDraft) => {
    handleFieldChange(fieldId, image ?? '')
  }

  useHistorySettingsLoad('comfyui', (request) => {
    if (request.workflowId !== workflow.id) {
      showSnackbar({ message: t({ ko: '이 기록의 워크플로우가 현재 공유 화면과 달라.', en: 'This record belongs to a different workflow.' }), tone: 'error' })
      return
    }
    if (workflowDraftOwnerId !== workflow.id) return false
    const result = buildComfyDraftFromHistoryPayload(request.payload, workflowFields, workflowDraft)
    if (!result) {
      showSnackbar({ message: t({ ko: '이 기록에는 불러올 워크플로우 입력이 없어.', en: 'This record has no workflow inputs to load.' }), tone: 'error' })
      return
    }
    void (async () => {
      const dirty = hasWorkflowDraftDifference(workflowFields, workflowDraft, buildWorkflowDraft(workflowFields))
      if (dirty && hasWorkflowDraftDifference(workflowFields, workflowDraft, result.draft) && !(await confirmHistorySettingsOverwrite(confirm, t))) return
      if (!persistDraft(result.draft)) return
      setWorkflowDraft(result.draft)
      clearFieldIssues()
      showSnackbar({ message: getHistorySettingsLoadedMessage(t, request.historyId, result.hasImageInputs), tone: 'info' })
    })()
  })

  const loraOptions = findAutoCollectedPowerLoraOptions(authoringDropdowns.data ?? [])
  useComfyChatPage(workflow, workflowFields, workflowDraft, workflowDraftOwnerId, handleFieldChange, {
    enabled: !isAuthoringOpen,
    generate: () => handleQueueSubmit(),
    records: historyFeed.historyRecords,
    queueCount: clampQueueRegistrationCount(queueRegistrationCount, publicQueueMaxCount),
    replaceDraft: (next) => { if (!persistDraft(next)) throw new Error('워크플로우 초안이 바뀌었어.'); setWorkflowDraft(next); clearFieldIssues() },
    loraOptions,
    onRefresh: async () => { const result = await refetch(); if (result.error) throw result.error },
    onOpenCreate: authStatusQuery.data?.permissionKeys.includes(CONTENT_PERMISSIONS.edit) ? () => { setAuthoringWorkflow(null); setIsAuthoringOpen(true) } : undefined,
    onOpenEdit: authStatusQuery.data?.permissionKeys.includes(CONTENT_PERMISSIONS.edit) ? async (id, assertCurrent) => { const detail = await getGenerationWorkflow(id); assertCurrent(); setAuthoringWorkflow(detail); setIsAuthoringOpen(true) } : undefined,
  })

  const handleResetDraft = async () => {
    if (await resetDraft()) clearFieldIssues()
  }

  const handleRefreshDropdownLists = async () => {
    if (isRefreshingDropdownLists) {
      return
    }

    try {
      setIsRefreshingDropdownLists(true)
      const response = await scanGenerationComfyUIModelDropdownLists({ apiPaths: DEFAULT_COMFY_MODEL_API_PATHS })
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['image-generation-custom-dropdown-lists'] }),
        refetch(),
      ])
      showSnackbar({ message: response.data.message || t({ ko: '자동수집 목록을 갱신했어.', en: 'Refreshed the auto-collect list.' }), tone: response.data.failedPaths.length > 0 ? 'error' : 'info' })
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '자동수집 목록 생성에 실패했어.', en: 'Failed to create the auto-collect list.' })), tone: 'error' })
    } finally {
      setIsRefreshingDropdownLists(false)
    }
  }

  const handleQueueSubmit = async () => {
    if (isQueueSubmitting) {
      return false
    }

    if (!validate()) return false

    const promptData = buildWorkflowPromptData(workflowFields, workflowDraft)
    const registrationCount = clampQueueRegistrationCount(queueRegistrationCount, publicQueueMaxCount)

    try {
      setIsQueueSubmitting(true)
      const result = await queuePublicGenerationWorkflowJob(slug, {
        enqueue_count: registrationCount,
        request_summary: `${workflow.name} public queue job`,
        ...(targetGroupPath && !shouldShowArtifactExplorer ? { requested_group_path: targetGroupPath } : {}),
        request_payload: {
          prompt_data: promptData,
          // Only the name: the server applies the publisher's other image-save settings.
          ...(requestFileName && !shouldShowArtifactExplorer ? { imageSaveOptions: { fileName: requestFileName } } : {}),
        },
      })

      const successCount = result.enqueued_count ?? result.records?.filter(Boolean).length ?? (result.record ? 1 : 0)

      void refreshGenerationQueueViews(queryClient, () => setHistoryRefreshNonce((current) => current + 1))
      showSnackbar({ message: t({ ko: '{name} 큐에 {count}건 등록했어.', en: 'Queued {count} job(s) for {name}.' }, { name: workflow.name, count: successCount }), tone: 'info' })
      return successCount >= registrationCount ? true : successCount > 0 ? { queued: successCount, requested: registrationCount } : false
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '공용 워크플로우 큐 등록에 실패했어.', en: 'Failed to enqueue the public workflow.' })), tone: 'error' })
      return false
    } finally {
      setIsQueueSubmitting(false)
      // 등급별 제한 배너의 진행 중 개수를 서버 기준으로 다시 맞춘다.
      if (typeof workflow.viewer_queue_role_limit === 'number') void refetch()
    }
  }

  const resultPanel = shouldShowArtifactExplorer ? (
    <WorkflowArtifactExplorerPanel
      workflowId={workflow.id}
      publicWorkflowSlug={slug}
      refreshNonce={historyRefreshNonce}
      splitPaneScroll={isWideLayout}
    />
  ) : (
    <GenerationResultArea
      feed={historyFeed}
      serviceType="comfyui"
      workflowId={workflow.id}
      publicWorkflowSlug={slug}
      splitPaneScroll={isWideLayout}
      compact={!isWideLayout}
      recentStrip={resolveRecentStripPlacement(generationLayout.presetOf('comfy'))}
    />
  )

  const controllerPanel = (
    <ComfyWorkflowControllerPanel
      workflowName={workflow.name}
      workflowDescription={workflow.description ?? undefined}
      workflowFields={workflowFields}
      servers={[]}
      serverTests={NO_SERVER_TESTS}
      selectedTarget="auto"
      serverRouting={false}
      queueMaxCount={publicQueueMaxCount}
      notice={<PublicQueueLimitNotice workflow={workflow} />}
      workflowDraft={workflowDraft}
      queueRegistrationCount={queueRegistrationCount}
      isGenerating={isQueueSubmitting}
      loraOptions={loraOptions}
      isRefreshingDropdownLists={isRefreshingDropdownLists}
      fieldIssues={fieldIssues}
      splitPaneScroll={isWideLayout}
      compactActionBarContentTargetId={isWideLayout ? undefined : PUBLIC_STICKY_ACTION_BAR_SLOT_ID}
      blockLayout={isWideLayout ? { result: resultPanel } : undefined}
      savesToLibrary={!shouldShowArtifactExplorer}
      onBack={() => navigate('/access')}
      onSelectTarget={ignoreTargetChange}
      onQueueRegistrationCountChange={setQueueRegistrationCount}
      onFieldChange={handleFieldChange}
      onImageChange={handleImageChange}
      onRefreshDropdownLists={handleRefreshDropdownLists}
      onResetDraft={() => void handleResetDraft()}
      onGenerateSelected={() => void handleQueueSubmit()}
      onRevealFieldIssues={() => { validate({ announce: false }) }}
    />
  )

  const historyTotal = historyFeed.historyQuery.data?.pages[0]?.total

  return (
    <PublicWorkflowFrame
      view={narrowView}
      onViewChange={setNarrowView}
      resultLabel={!shouldShowArtifactExplorer && historyTotal !== undefined ? `${t({ ko: '결과', en: 'Result' })} (${formatNumber(historyTotal)})` : undefined}
      form={controllerPanel}
      result={resultPanel}
    >
      {isAuthoringOpen ? (
        <Suspense fallback={null}>
          <ComfyWorkflowAuthoringModalLazy open={isAuthoringOpen} mode={authoringWorkflow ? 'edit' : 'create'} initialData={authoringWorkflow ? { workflow: authoringWorkflow } : null} dropdownLists={authoringDropdowns.data ?? []} onClose={() => { setIsAuthoringOpen(false); setAuthoringWorkflow(null) }} onSaved={() => { setIsAuthoringOpen(false); setAuthoringWorkflow(null); void refetch() }} />
        </Suspense>
      ) : null}
    </PublicWorkflowFrame>
  )
}

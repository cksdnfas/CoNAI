import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, BookmarkPlus, Server } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Heading } from '@/components/ui/heading'
import { resolveFloatingLayer, type FloatingLayer } from '@/components/ui/floating-surface'
import { IconButton } from '@/components/ui/icon-button'
import { useOverlayBackClose } from '@/components/ui/use-overlay-back-close'
import { SNAPREF_SIMPLE_MAX_REFERENCES } from '@conai/shared'
import { useI18n } from '@/i18n'
import type { ComfyUIServer, WorkflowMarkedField } from '@/lib/api-image-generation-types'
import { cn } from '@/lib/utils'
import { collectWorkflowNodeDraftIssues, hasWorkflowFieldValue, isSelectedImageDraft } from '../image-generation-drafts'
import type { ComfyUIServerTestState, SelectedImageDraft, WorkflowFieldDraftValue } from '../image-generation-shared'
import { GenerationControllerFieldStack } from './shared-generation-controller'
import { GenerateActionBar, GenerateActionBarIconButton } from './generate-action-bar'
import { IMAGE_GENERATION_TARGET_GROUP_KEY } from '@/features/groups/generation-target-group-store'
import { GenerationFileNameField } from './generation-file-name-field'
import { WorkflowFieldGroupList } from './workflow-field-group-list'
import { WorkflowFormShell } from './workflow-form-shell'
import { selectedImageToFile } from './image-attachment-picker'
import { appendSnapRefSimplePictures } from './snapref-simple-utils'
import { uploadWorkflowInputAsset } from '@/lib/api-workflow-input-assets'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { getErrorMessage } from '@/lib/error-message'
import { formatWorkflowFieldLabel } from './workflow-field-disclosure-card'
import { floatingDropdownMenuClassName, getFloatingDropdownStyle, resolveFloatingDropdownRect, type FloatingDropdownRect } from './floating-dropdown-utils'
import {
  buildComfyWorkflowServerRoutingSummary,
  isComfyWorkflowModalServer,
  isComfyWorkflowServerRoutable,
} from './comfy-workflow-routing'

type WorkflowTargetOption = {
  value: string
  label: string
  description?: string
}

/** Icon-only generation-target picker for the action bar; the portal menu is not clipped by controller chrome. */
function WorkflowTargetSelect({
  value,
  options,
  ready,
  disabled = false,
  menuMinWidth = 220,
  onChange,
}: {
  value: string
  options: WorkflowTargetOption[]
  /** Whether the selected target can take a job right now (status dot on the icon). */
  ready: boolean
  disabled?: boolean
  menuMinWidth?: number
  onChange: (value: string) => void
}) {
  const { t } = useI18n()
  const [isOpen, setIsOpen] = useState(false)
  const [menuRect, setMenuRect] = useState<FloatingDropdownRect | null>(null)
  const [menuLayer, setMenuLayer] = useState<FloatingLayer>('popover')
  const triggerRef = useRef<HTMLDivElement | null>(null)
  const selectedOption = options.find((option) => option.value === value) ?? options[0] ?? null

  useOverlayBackClose({ open: isOpen, onClose: () => setIsOpen(false) })

  useEffect(() => {
    if (!isOpen) {
      return
    }

    const updateMenuRect = () => {
      const triggerElement = triggerRef.current
      if (!triggerElement) {
        return
      }

      setMenuRect(resolveFloatingDropdownRect(triggerElement, { minWidth: menuMinWidth }))
      setMenuLayer(resolveFloatingLayer(triggerElement))
    }

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (triggerRef.current?.contains(target)) {
        return
      }

      const menuElement = document.getElementById('comfy-workflow-target-select-menu')
      if (menuElement?.contains(target)) {
        return
      }

      setIsOpen(false)
    }

    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        setIsOpen(false)
      }
    }

    updateMenuRect()
    window.addEventListener('resize', updateMenuRect)
    window.addEventListener('scroll', updateMenuRect, true)
    window.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleEscape)

    return () => {
      window.removeEventListener('resize', updateMenuRect)
      window.removeEventListener('scroll', updateMenuRect, true)
      window.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleEscape)
    }
  }, [isOpen, menuMinWidth])

  const selectedText = selectedOption
    ? (selectedOption.description ? `${selectedOption.label} · ${selectedOption.description}` : selectedOption.label)
    : t({ ko: '선택 안 됨', en: 'None' })
  const triggerLabel = t({ ko: '생성 서버: {target}', en: 'Generation server: {target}' }, { target: selectedText })

  return (
    <>
      <div ref={triggerRef} className="inline-flex shrink-0">
        <GenerateActionBarIconButton
          label={triggerLabel}
          disabled={disabled || options.length === 0}
          onClick={() => setIsOpen((current) => !current)}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          className="relative"
        >
          <Server />
          <span
            aria-hidden="true"
            className={cn('absolute top-1.5 right-1.5 size-1.5 rounded-full', ready ? 'bg-success' : 'bg-destructive')}
          />
        </GenerateActionBarIconButton>
      </div>

      {isOpen && menuRect && typeof document !== 'undefined'
        ? createPortal(
            <div
              id="comfy-workflow-target-select-menu"
              data-surface="high"
              className={cn(floatingDropdownMenuClassName(menuLayer), 'overflow-auto p-1')}
              style={getFloatingDropdownStyle(menuRect)}
              role="listbox"
              aria-label={t({ ko: '생성 타겟 선택', en: 'Select generation target' })}
            >
              {options.map((option) => {
                const isSelected = option.value === value
                return (
                  <Button
                    key={option.value}
                    type="button"
                    variant="nav"
                    size="sm"
                    role="option"
                    aria-selected={isSelected}
                    data-active={isSelected || undefined}
                    className="justify-between"
                    onClick={() => {
                      onChange(option.value)
                      setIsOpen(false)
                    }}
                  >
                    <span className="min-w-0 truncate">{option.label}</span>
                    {option.description ? <span className="shrink-0 text-2xs text-muted-foreground">{option.description}</span> : null}
                  </Button>
                )
              })}
            </div>,
            document.body,
          )
        : null}
    </>
  )
}

type ComfyWorkflowControllerPanelProps = {
  workflowName: string
  workflowDescription?: string
  workflowFields: WorkflowMarkedField[]
  servers: ComfyUIServer[]
  serverTests: Record<number, ComfyUIServerTestState>
  selectedTarget: string
  workflowDraft: Record<string, WorkflowFieldDraftValue>
  /** The generation page, once this workflow's draft is open: the picture brought by 생성에 쓰기 sits above the form. */
  carrySurface?: string
  queueRegistrationCount: string
  isGenerating: boolean
  loraOptions?: string[]
  isRefreshingDropdownLists?: boolean
  /** Per-field messages from the last failed generate validation. */
  fieldIssues?: Record<string, string>
  /** The workflow only saves a RefMod (DaSiWa export node): the Director runs without a model connection. */
  refModExportOnly?: boolean
  /** Whether the workflow only saves a RefMod is still loading; the model-connection issue waits for it. */
  refModExportPending?: boolean
  /** Loading the workflow detail that decides `refModExportOnly` failed. */
  refModExportError?: string | null
  splitPaneScroll?: boolean
  compactActionBarContentTargetId?: string
  /** Wide page: render the form and `result` as the shared block layout instead of a single scroll column. */
  blockLayout?: { result: ReactNode }
  /** False for artifact explorer workflows: their results keep ComfyUI's names outside the library, so there is no file name or result group to set. */
  savesToLibrary: boolean
  /** The page sends the generation save options (not public pages): offer the shared lossless PNG switch. */
  losslessToggle?: boolean
  /** Where the form's own header goes back to; the owner may instead pass `workflowPicker`, which takes the header and its own back arrow. */
  onBack?: () => void
  /** Replaces the back arrow and the plain title (the generation page's workflow picker). */
  workflowPicker?: ReactNode
  onSelectTarget: (target: string) => void
  onQueueRegistrationCountChange: (value: string) => void
  onFieldChange: (fieldId: string, value: WorkflowFieldDraftValue) => void
  onImageChange: (fieldId: string, image?: SelectedImageDraft) => Promise<void> | void
  onRefreshDropdownLists?: () => Promise<void> | void
  /** Omitted where the viewer cannot author modules (public pages): no save-as-module action. */
  onOpenModuleSave?: () => void
  onOpenCreateServer?: () => void
  /**
   * False when the server picks the ComfyUI target itself (public pages): no target picker and no server readiness checks.
   * The page still sends the job; the server answers if nothing can run it.
   */
  serverRouting?: boolean
  /** Upper bound of the repeat counter (public pages can lower it). */
  queueMaxCount?: number
  /** Extra message above the fields, e.g. the viewer's queue limit on a public page. */
  notice?: ReactNode
  onResetDraft: () => void
  onGenerateSelected: () => void
  /** Mark and focus the fields behind the readiness issues without submitting. */
  onRevealFieldIssues?: () => void
}

/** Render the ComfyUI workflow form with compact top actions and simplified server targeting. */
export function ComfyWorkflowControllerPanel({
  workflowName,
  workflowDescription,
  workflowFields,
  servers,
  serverTests,
  selectedTarget,
  workflowDraft,
  carrySurface,
  queueRegistrationCount,
  isGenerating,
  loraOptions,
  isRefreshingDropdownLists = false,
  fieldIssues,
  refModExportOnly = false,
  refModExportPending = false,
  refModExportError = null,
  splitPaneScroll = false,
  compactActionBarContentTargetId,
  blockLayout,
  savesToLibrary,
  losslessToggle = false,
  onBack,
  workflowPicker,
  onSelectTarget,
  onQueueRegistrationCountChange,
  onFieldChange,
  onImageChange,
  onRefreshDropdownLists,
  onOpenModuleSave,
  onOpenCreateServer,
  serverRouting = true,
  queueMaxCount = 32,
  notice,
  onResetDraft,
  onGenerateSelected,
  onRevealFieldIssues,
}: ComfyWorkflowControllerPanelProps) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const routingSummary = useMemo(
    () => buildComfyWorkflowServerRoutingSummary(servers, serverTests),
    [serverTests, servers],
  )
  const selectedServer = selectedTarget.startsWith('server:')
    ? routingSummary.serverById.get(Number(selectedTarget.slice('server:'.length))) ?? null
    : null
  const selectedTag = selectedTarget.startsWith('tag:') ? selectedTarget.slice('tag:'.length) : null
  const selectedTagRoutableCount = selectedTag
    ? routingSummary.tagRoutableCounts.get(selectedTag) ?? 0
    : 0
  const routingCanGenerate = !serverRouting ? true : selectedTarget === 'auto'
    ? routingSummary.autoRoutableCount > 0
    : selectedTag !== null
      ? selectedTagRoutableCount > 0
      : selectedServer
        ? isComfyWorkflowServerRoutable(selectedServer, serverTests[selectedServer.id])
        : false
  // "캐릭터·스타일 불러오기": tags go into a marked text field, images into a marked image field (one) or a SnapRef node (several).
  const characterTextTargets = workflowFields.filter((field) => field.type === 'text' || field.type === 'textarea').map((field) => ({ id: field.id, label: formatWorkflowFieldLabel(field), role: field.role, isLong: field.type === 'textarea' }))
  const snapRefFieldIds = new Set(workflowFields.filter((field) => field.type === 'node' && field.node_editor === 'snapref_simple').map((field) => field.id))
  const nodeValue = (value: WorkflowFieldDraftValue | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const snapRefFull = t({ ko: 'SnapRef 사진은 {count}장까지야', en: 'At most {count} SnapRef pictures' }, { count: SNAPREF_SIMPLE_MAX_REFERENCES })
  const characterImageTargets = workflowFields.filter((field) => field.type === 'image' || snapRefFieldIds.has(field.id)).map((field) => ({
    id: field.id,
    label: formatWorkflowFieldLabel(field),
    multiple: snapRefFieldIds.has(field.id),
    disabledReason: snapRefFieldIds.has(field.id) && appendSnapRefSimplePictures(nodeValue(workflowDraft[field.id]), [null]).added === 0 ? snapRefFull : undefined,
  }))
  // Loading and uploading take a while: a SnapRef node is read when it is written, so an edit made meanwhile stays.
  const latestDraft = useRef(workflowDraft)
  useEffect(() => { latestDraft.current = workflowDraft }, [workflowDraft])
  const readSnapRefNode = (fieldId: string) => nodeValue(latestDraft.current[fieldId])
  /** Loaded images into their field: an image field takes the first; a SnapRef node gets them uploaded and appended. False when nothing went in. */
  const loadImages = async (fieldId: string, images: SelectedImageDraft[]) => {
    if (!images.length) return false
    if (!snapRefFieldIds.has(fieldId)) { await onImageChange(fieldId, images[0]); return true }
    // Only what fits is uploaded, so nothing is left stored for pictures the node cannot take.
    const room = appendSnapRefSimplePictures(readSnapRefNode(fieldId), images).added
    try {
      const assets = await Promise.all(images.slice(0, room).map((image) => uploadWorkflowInputAsset(selectedImageToFile(image))))
      onFieldChange(fieldId, appendSnapRefSimplePictures(readSnapRefNode(fieldId), assets).value as WorkflowFieldDraftValue)
      if (room < images.length) showSnackbar({ message: t({ ko: 'SnapRef 자리가 모자라서 {count}장만 넣었어.', en: 'SnapRef had room for only {count}.' }, { count: room }), tone: 'info' })
      return room > 0
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '사진 업로드에 실패했어.', en: 'Failed to upload the picture.' })), tone: 'error' })
      return false
    }
  }
  const missingRequiredFields = useMemo(
    () => workflowFields.filter((field) => field.required && !hasWorkflowFieldValue(workflowDraft[field.id])),
    [workflowDraft, workflowFields],
  )
  const workflowNodeIssues = useMemo(
    () => collectWorkflowNodeDraftIssues(workflowFields, workflowDraft, { refModExportOnly: refModExportOnly || refModExportPending }),
    [refModExportOnly, refModExportPending, workflowDraft, workflowFields],
  )
  const queueRegistrationNumber = Number(queueRegistrationCount)
  const queueRegistrationCountValid = Number.isInteger(queueRegistrationNumber) && queueRegistrationNumber >= 1 && queueRegistrationNumber <= queueMaxCount
  const readinessIssues = useMemo(() => {
    const issues: string[] = []

    if (workflowFields.length === 0) {
      issues.push(t({ ko: '노출된 입력 필드가 없어.', en: 'This workflow has no exposed input fields.' }))
    }

    if (missingRequiredFields.length > 0) {
      const labels = missingRequiredFields.slice(0, 3).map(formatWorkflowFieldLabel).join(', ')
      const suffix = missingRequiredFields.length > 3
        ? t({ ko: ' 외 {count}개', en: ' and {count} more' }, { count: missingRequiredFields.length - 3 })
        : ''
      issues.push(t({ ko: '필수 입력 누락: {labels}{suffix}', en: 'Missing required inputs: {labels}{suffix}' }, { labels, suffix }))
    }

    if (!serverRouting) {
      // The server routes the job; nothing to check here.
    } else if (servers.length === 0) {
      issues.push(t({ ko: '활성 ComfyUI 서버가 없어.', en: 'No active ComfyUI servers.' }))
    } else if (!routingCanGenerate) {
      if (selectedTarget === 'auto') {
        issues.push(t({ ko: '자동 분산 가능한 ComfyUI 서버가 없어. 연결 테스트나 서버 선택을 확인해.', en: 'No connected ComfyUI server for auto routing. Test or select a server.' }))
      } else if (selectedTag) {
        issues.push(t({ ko: '#{tag} 태그에 사용 가능한 서버가 없어.', en: 'No available server for #{tag}.' }, { tag: selectedTag }))
      } else {
        issues.push(t({ ko: '선택한 서버를 사용할 수 없어. 연결 상태를 확인해.', en: 'The selected server is not ready. Check its connection.' }))
      }
    }

    if (!queueRegistrationCountValid) {
      issues.push(t({ ko: '큐 등록 개수는 1~{max} 정수여야 해.', en: 'Queue count must be an integer from 1 to {max}.' }, { max: queueMaxCount }))
    }

    if (refModExportError !== null) {
      issues.push(t(
        { ko: '워크플로 정보 확인 실패: {message}', en: 'Could not check workflow details: {message}' },
        { message: refModExportError },
      ))
    }

    if (workflowNodeIssues.length > 0) {
      // A one-line summary: the Director lists all of its problems in its own panel.
      const firstIssue = workflowNodeIssues[0]
      issues.push(t(
        { ko: '{label}: {message}', en: '{label}: {message}' },
        { label: formatWorkflowFieldLabel(firstIssue.field), message: t({ ko: firstIssue.issue.ko, en: firstIssue.issue.en }) },
      ))
    }

    return issues
  }, [missingRequiredFields, queueMaxCount, queueRegistrationCountValid, refModExportError, routingCanGenerate, selectedTag, selectedTarget, serverRouting, servers.length, t, workflowFields.length, workflowNodeIssues])
  const canGenerateSelected = routingCanGenerate && missingRequiredFields.length === 0 && workflowNodeIssues.length === 0 && queueRegistrationCountValid && !refModExportPending
  const targetOptions = useMemo<WorkflowTargetOption[]>(() => {
    if (servers.length === 0) {
      return [{ value: 'auto', label: t({ ko: '서버 없음', en: 'No servers' }) }]
    }

    return [
      {
        value: 'auto',
        label: t({ ko: '자동 분산', en: 'Auto routing' }),
        description: routingSummary.autoRoutableCount > 0 ? t({ ko: '연결 {count}', en: '{count} connected' }, { count: routingSummary.autoRoutableCount }) : t({ ko: '연결 없음', en: 'Not connected' }),
      },
      ...routingSummary.routingTags.map((tag) => {
        const routableCount = routingSummary.tagRoutableCounts.get(tag) ?? 0
        return {
          value: `tag:${tag}`,
          label: `#${tag}`,
          description: routableCount > 0 ? t({ ko: '사용 가능 {count}', en: '{count} available' }, { count: routableCount }) : t({ ko: '연결 없음', en: 'Not connected' }),
        }
      }),
      ...servers.map((server) => {
        const connectionStatus = serverTests[server.id]?.status
        const statusLabel = isComfyWorkflowModalServer(server, serverTests[server.id])
          ? t({ ko: 'Modal · 생성 시 호출', en: 'Modal · Called on generation' })
          : connectionStatus?.is_connected === true
            ? connectionStatus.is_idle
              ? 'idle'
              : t({ ko: '실행 {running} · 대기 {pending}', en: 'Running {running} · Pending {pending}' }, { running: connectionStatus.running_count ?? 0, pending: connectionStatus.pending_count ?? 0 })
            : connectionStatus
              ? t({ ko: '실패', en: 'Failed' })
              : t({ ko: '미확인', en: 'Unchecked' })

        return {
          value: `server:${server.id}`,
          label: server.name,
          description: statusLabel,
        }
      }),
    ]
  }, [routingSummary, serverTests, servers, t])

  const generateLabel = t({ ko: '생성', en: 'Generate' })
  const generatingLabel = t({ ko: '큐 등록 중…', en: 'Queueing…' })
  const generateDisabled = workflowFields.length === 0 || !canGenerateSelected
  const queueRepeat = {
    value: queueRegistrationCount,
    min: 1,
    max: queueMaxCount,
    onChange: onQueueRegistrationCountChange,
    disabled: workflowFields.length === 0,
  }
  const saveModuleLabel = t({ ko: '모듈로 저장', en: 'Save as module' })
  const saveModuleAction = onOpenModuleSave ? (
    <GenerateActionBarIconButton type="button" label={saveModuleLabel} onClick={onOpenModuleSave} disabled={isGenerating}>
      <BookmarkPlus />
    </GenerateActionBarIconButton>
  ) : null
  const resetLabel = t({ ko: '워크플로우 설정 초기화', en: 'Reset workflow settings' })

  const actionBar = (variant: 'inline' | 'sticky') => (
    <GenerateActionBar
      variant={variant}
      generateLabel={generateLabel}
      generatingLabel={generatingLabel}
      onGenerate={onGenerateSelected}
      generateDisabled={generateDisabled}
      isGenerating={isGenerating}
      repeat={queueRepeat}
      secondaryActions={saveModuleAction}
      onReset={workflowFields.length > 0 ? onResetDraft : undefined}
      resetLabel={resetLabel}
      leading={serverRouting && servers.length > 0 ? (
        <WorkflowTargetSelect
          value={selectedTarget}
          options={targetOptions}
          ready={routingCanGenerate}
          disabled={isGenerating}
          menuMinWidth={variant === 'sticky' ? 180 : undefined}
          onChange={onSelectTarget}
        />
      ) : null}
      targetGroupStorageKey={savesToLibrary ? IMAGE_GENERATION_TARGET_GROUP_KEY : null}
    />
  )

  const header = (
    <div>
      {workflowPicker ?? (
        <div className="flex items-center gap-3">
          <IconButton
            variant="ghost"
            size="icon-sm"
            onClick={onBack}
            label={t({ ko: '워크플로우 목록으로 돌아가기', en: 'Back to workflow list' })}
          >
            <ArrowLeft />
          </IconButton>

          <div className="min-w-0 flex-1">
            <Heading level={3} as="div" className="truncate" title={workflowDescription || undefined}>{workflowName}</Heading>
          </div>
        </div>
      )}
    </div>
  )

  return (
    <WorkflowFormShell
      header={header}
      fileNameField={savesToLibrary ? <GenerationFileNameField losslessToggle={losslessToggle} /> : undefined}
      textTargets={characterTextTargets}
      imageTargets={characterImageTargets}
      readText={(fieldId) => {
        const current = workflowDraft[fieldId]
        return typeof current === 'string' || Array.isArray(current) ? current : ''
      }}
      writeText={onFieldChange}
      onLoadImages={loadImages}
      carrySurface={carrySurface}
      readImage={(fieldId) => {
        const current = workflowDraft[fieldId]
        return isSelectedImageDraft(current) ? current : undefined
      }}
      notice={(
        <>
          {notice}
          {serverRouting && servers.length === 0 ? (
            <EmptyState
              size="compact"
              title={t({ ko: '활성 ComfyUI 서버가 없어', en: 'No active ComfyUI servers' })}
              action={onOpenCreateServer ? <Button size="sm" onClick={onOpenCreateServer}>{t({ ko: '서버 등록', en: 'Register server' })}</Button> : undefined}
            />
          ) : null}
        </>
      )}
      readinessIssues={readinessIssues}
      onRevealFieldIssues={missingRequiredFields.length > 0 || workflowNodeIssues.length > 0 ? onRevealFieldIssues : undefined}
      fields={workflowFields.length > 0 ? (
        <GenerationControllerFieldStack>
          <WorkflowFieldGroupList
            fields={workflowFields}
            values={workflowDraft}
            loraOptions={loraOptions}
            isRefreshingOptions={isRefreshingDropdownLists}
            onRefreshOptions={onRefreshDropdownLists}
            fieldIssues={fieldIssues}
            comfyServerId={selectedServer?.id}
            refModExportOnly={refModExportOnly}
            onChange={onFieldChange}
            onImageChange={onImageChange}
          />
        </GenerationControllerFieldStack>
      ) : (
        <EmptyState size="compact" title={t({ ko: '노출된 입력 필드 없음', en: 'No exposed input fields' })} />
      )}
      actionBar={actionBar}
      blockLayout={blockLayout}
      splitPaneScroll={splitPaneScroll}
      compactActionBarContentTargetId={compactActionBarContentTargetId}
    />
  )
}

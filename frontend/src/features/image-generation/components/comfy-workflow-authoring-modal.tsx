import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  Background,
  ControlButton,
  Controls,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { ArrowLeft, Braces, ChevronDown, ChevronUp, CircleCheck, CloudOff, LayoutGrid, Loader2, LoaderCircle, Search, SlidersHorizontal, TriangleAlert, Upload, Workflow } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ModalFooter } from '@/components/ui/modal'
import { SaveConflictAlert, SaveConflictOverwriteButton } from '@/components/common/save-conflict-alert'
import { TextTabs } from '@/components/common/text-tabs'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { IconButton } from '@/components/ui/icon-button'
import { Tip } from '@/components/ui/tooltip'
import { Textarea } from '@/components/ui/textarea'
import { useOverlayBackClose } from '@/components/ui/use-overlay-back-close'
import { useUnsavedSettingsGuard } from '@/features/settings/use-unsaved-settings-guard'
import { useI18n } from '@/i18n'
import type { CustomDropdownList } from '@/lib/api-image-generation-types'
import { useDesktopPageLayout } from '@/lib/use-desktop-page-layout'
import { getReactFlowAriaLabels } from '@/lib/react-flow-aria-labels'
import { cn } from '@/lib/utils'
import { nodeTypes, styleAuthoringEdges, type AuthoringEdge, type AuthoringNode } from './comfy-workflow-authoring-graph'
import { ComfyWorkflowAuthoringSettings } from './comfy-workflow-authoring-settings'
import { ComfyWorkflowMarkedFieldEditor } from './comfy-workflow-marked-field-editor'
import { ComfyWorkflowMarkedFieldList } from './comfy-workflow-marked-field-list'
import {
  INITIAL_AUTHORING_FIT_VIEW_OPTIONS,
  INITIAL_AUTHORING_VIEWPORT,
  useComfyWorkflowAuthoringController,
  type ComfyWorkflowAuthoringModalInitialData,
  type ComfyWorkflowEditorTab,
} from './use-comfy-workflow-authoring-controller'
import { resolveWorkflowMarkedFieldNodeSource } from '../workflow-marked-field-groups'
import { lockBodyScroll } from '@/lib/body-scroll-lock'

type ComfyWorkflowAuthoringModalProps = {
  open: boolean
  mode?: 'create' | 'edit'
  initialData?: ComfyWorkflowAuthoringModalInitialData | null
  dropdownLists: CustomDropdownList[]
  onClose: () => void
  onSaved?: (workflowId: number) => void
}

/** Files the editor loads: workflow JSON, or ComfyUI images and videos that carry their workflow. */
const WORKFLOW_FILE_ACCEPT = '.json,application/json,image/png,image/webp,video/webm,video/mp4'

/** Search text with match count and previous/next, shared by the graph canvas and the JSON tab. */
function AuthoringSearchBox({ query, count, index, placeholder, onQueryChange, onStep, className }: {
  query: string
  count: number
  index: number
  placeholder: string
  onQueryChange: (value: string) => void
  onStep: (direction: 1 | -1) => void
  className?: string
}) {
  const { t, formatNumber } = useI18n()
  const hasQuery = query.trim().length > 0

  return (
    <div className={cn('flex h-10 items-center gap-0.5 rounded-md bg-surface-container pr-1 pl-3', className)}>
      <Search className="size-4 shrink-0 text-muted-foreground" />
      <input
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          onStep(event.shiftKey ? -1 : 1)
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-8 w-44 min-w-0 bg-transparent px-2 text-sm text-foreground outline-none placeholder:text-muted-foreground sm:w-52"
      />
      {hasQuery ? (
        <span className="shrink-0 px-1 font-mono text-2xs text-muted-foreground tabular-nums">
          {count === 0 ? '0' : `${formatNumber(Math.min(index, count - 1) + 1)}/${formatNumber(count)}`}
        </span>
      ) : null}
      <IconButton size="icon-sm" variant="ghost" disabled={count === 0} onClick={() => onStep(-1)} label={t({ ko: '이전 결과', en: 'Previous result' })}>
        <ChevronUp />
      </IconButton>
      <IconButton size="icon-sm" variant="ghost" disabled={count === 0} onClick={() => onStep(1)} label={t({ ko: '다음 결과', en: 'Next result' })}>
        <ChevronDown />
      </IconButton>
    </div>
  )
}

/**
 * Full-screen ComfyUI workflow editor (create and edit), under the app header and beside a docked chat panel.
 * Top bar: name, graph / JSON / settings tabs and upload; footer: Cancel and Save. The graph tab pairs the canvas with a field panel:
 * picking an input on the canvas selects its field, and the selected field's node is ringed on the canvas.
 */
export function ComfyWorkflowAuthoringModal({
  open,
  mode = 'create',
  initialData,
  dropdownLists,
  onClose,
  onSaved,
}: ComfyWorkflowAuthoringModalProps) {
  const { t } = useI18n()
  const ariaLabelConfig = useMemo(() => getReactFlowAriaLabels(t), [t])
  const confirm = useConfirm()
  const isWideLayout = useDesktopPageLayout()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const {
    activeSearchCount,
    authoringMiniMapBgColor,
    authoringMiniMapMaskColor,
    authoringMiniMapNodeColor,
    conflict,
    overwriteConflict,
    draft,
    editorTab,
    graphNodes,
    handleFieldLocate,
    handleFieldPatch,
    handleFieldRemove,
    handleFieldSelect,
    handleFileUpload,
    handleReorderMarkedField,
    handleReorderMarkedFieldGroup,
    handleSave,
    handleWorkflowJsonChange,
    focusNextCheckIssue,
    graphLayout,
    handleSuggestFields,
    isCoarsePointer,
    isConvertingUiWorkflow,
    missingFieldIds,
    serverCheckSummary,
    toggleGraphLayout,
    isDirty,
    isSaving,
    jsonError,
    jsonTextareaRef,
    markedFieldsWithNodeSources,
    parsedGraph,
    patchDraft,
    reactFlowColorMode,
    searchIndex,
    searchQuery,
    selectedField,
    selectedFieldInputChoices,
    setAuthoringFlowInstance,
    setEditorTab,
    setSearchQuery,
    stepSearch,
  } = useComfyWorkflowAuthoringController({
    initialData,
    mode,
    onClose,
    onSaved,
    open,
  })

  const [isFileDragOver, setIsFileDragOver] = useState(false)
  const unsavedMessage = t({ ko: '저장하지 않은 변경이 사라져.', en: 'Unsaved changes will be lost.' })
  const shouldGuard = open && isDirty && !isSaving

  // Leaving with unsaved changes asks first: the back arrow, browser back, and app navigation.
  const requestClose = useCallback(async () => {
    if (isSaving) return
    if (isDirty) {
      const confirmed = await confirm({
        title: t({ ko: '저장하지 않은 변경', en: 'Unsaved changes' }),
        description: unsavedMessage,
        confirmLabel: t({ ko: '나가기', en: 'Leave' }),
        cancelLabel: t({ ko: '머무르기', en: 'Stay' }),
        tone: 'destructive',
      })
      if (!confirmed) return
    }
    onClose()
  }, [confirm, isDirty, isSaving, onClose, t, unsavedMessage])
  useOverlayBackClose({ open, onClose: () => { void requestClose() } })
  useUnsavedSettingsGuard(shouldGuard, unsavedMessage, true)

  // The editor covers the page: lock its scroll and move focus in, so keyboard users start inside the editor.
  useEffect(() => {
    if (!open) return
    const releaseScroll = lockBodyScroll()
    containerRef.current?.focus({ preventScroll: true })
    return releaseScroll
  }, [open])

  // Mod+S and Escape. Apart from the focus effect: these handlers change with every edit, and re-running that one would pull focus out of the field being typed in.
  useEffect(() => {
    if (!open) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        void requestClose()
        return
      }
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.code === 'KeyS' || event.key.toLowerCase() === 's')) {
        event.preventDefault()
        if (!event.repeat && !isSaving) {
          void handleSave()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [handleSave, isSaving, open, requestClose])

  if (!open || typeof document === 'undefined') return null

  const title = mode === 'edit' ? t({ ko: 'ComfyUI 워크플로우 수정', en: 'Edit ComfyUI workflow' }) : t({ ko: 'ComfyUI 워크플로우 등록', en: 'Register ComfyUI workflow' })
  const saveLabel = mode === 'edit' ? t({ ko: '저장', en: 'Save' }) : t({ ko: '등록', en: 'Register' })
  const selectedFieldNodeId = selectedField ? resolveWorkflowMarkedFieldNodeSource(selectedField).nodeId : null
  const openFilePicker = () => fileInputRef.current?.click()
  // Only files react; the field list's own reordering drags carry text, not files.
  const isFileDrag = (event: DragEvent) => Array.from(event.dataTransfer.types).includes('Files')
  const fileDropHandlers = {
    onDragOver: (event: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      setIsFileDragOver(true)
    },
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setIsFileDragOver(false)
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      if (!isFileDrag(event)) return
      event.preventDefault()
      setIsFileDragOver(false)
      void handleFileUpload(event.dataTransfer.files[0])
    },
  }
  const serverCheckIndicator = serverCheckSummary ? (
    <Tip content={<div className="space-y-0.5">{serverCheckSummary.lines.map((line) => <div key={line}>{line}</div>)}</div>}>
      {serverCheckSummary.status === 'issues' ? (
        <IconButton size="icon-sm" variant="ghost" className="shrink-0" onClick={focusNextCheckIssue} label={t({ ko: '서버 점검 문제 노드로 이동', en: 'Go to a flagged node' })}>
          <TriangleAlert className="text-warning" />
        </IconButton>
      ) : (
        <span role="img" aria-label={serverCheckSummary.lines.join(', ')} className="flex size-8 shrink-0 items-center justify-center text-muted-foreground">
          {serverCheckSummary.status === 'unreachable' ? <CloudOff className="size-4" /> : <CircleCheck className="size-4" />}
        </span>
      )}
    </Tip>
  ) : null

  const bar = (
    <div className={cn('flex h-11 shrink-0 items-center gap-1 border-b border-line', isWideLayout ? 'px-2' : 'px-1')}>
      <IconButton size="icon-sm" variant="ghost" onClick={() => void requestClose()} label={t({ ko: '편집 끝내기', en: 'Leave editor' })}>
        <ArrowLeft />
      </IconButton>
      <div className="relative flex min-w-0 items-center">
        <input
          value={draft.name}
          onChange={(event) => patchDraft({ name: event.target.value })}
          aria-label={t({ ko: '워크플로우 이름', en: 'Workflow name' })}
          placeholder={t({ ko: '이름 없음', en: 'Untitled' })}
          className={cn(
            'h-8 min-w-20 rounded-sm bg-transparent px-1.5 text-sm font-semibold text-foreground outline-none [field-sizing:content] placeholder:text-muted-foreground hover:bg-fill focus:bg-field',
            isWideLayout ? 'max-w-72' : 'max-w-28',
          )}
        />
        {isDirty ? (
          <Tip content={t({ ko: '저장 안 한 변경 있음', en: 'Unsaved changes' })}>
            <span role="img" aria-label={t({ ko: '저장 안 한 변경 있음', en: 'Unsaved changes' })} className="size-1.5 shrink-0 rounded-full bg-warning" />
          </Tip>
        ) : null}
      </div>
      <span className="mx-1 h-4 w-px shrink-0 bg-line" />
      <div className="flex h-full min-w-0 flex-1 items-end overflow-hidden">
        <TextTabs<ComfyWorkflowEditorTab>
          value={editorTab}
          onChange={setEditorTab}
          ariaLabel={t({ ko: '편집 화면', en: 'Editor view' })}
          hairline={false}
          className="flex-1"
          items={[
            { value: 'graph', label: t({ ko: '그래프', en: 'Graph' }), icon: Workflow },
            { value: 'json', label: 'JSON', icon: Braces },
            { value: 'settings', label: t({ ko: '설정', en: 'Settings' }), icon: SlidersHorizontal },
          ]}
        />
      </div>
      {serverCheckIndicator}
      <input ref={fileInputRef} type="file" accept={WORKFLOW_FILE_ACCEPT} hidden onChange={(event) => { void handleFileUpload(event.target.files?.[0]); event.target.value = '' }} />
      <Button size="sm" variant="ghost" className="shrink-0" onClick={openFilePicker} aria-label={t({ ko: '워크플로 불러오기 (JSON·이미지·영상)', en: 'Load workflow (JSON, image, video)' })}>
        {t({ ko: '불러오기', en: 'Load' })}
      </Button>
    </div>
  )

  const graphCanvas = parsedGraph ? (
    <ReactFlowProvider>
      <ReactFlow<AuthoringNode, AuthoringEdge>
        className={isCoarsePointer ? 'theme-graph-flow touch-scroll-safe' : 'theme-graph-flow'}
        nodes={graphNodes}
        edges={styleAuthoringEdges(parsedGraph.edges, selectedFieldNodeId, parsedGraph.nodes)}
        nodeTypes={nodeTypes}
        onInit={setAuthoringFlowInstance}
        fitViewOptions={INITIAL_AUTHORING_FIT_VIEW_OPTIONS}
        defaultViewport={INITIAL_AUTHORING_VIEWPORT}
        colorMode={reactFlowColorMode}
        proOptions={{ hideAttribution: true }}
        ariaLabelConfig={ariaLabelConfig}
        defaultMarkerColor="var(--foreground)"
        defaultEdgeOptions={{ animated: false }}
        nodesDraggable
        nodesConnectable={false}
        elementsSelectable
        panOnDrag={!isCoarsePointer}
      >
        {isWideLayout ? (
          <MiniMap
            pannable
            zoomable
            nodeColor={authoringMiniMapNodeColor}
            nodeStrokeColor={authoringMiniMapNodeColor}
            nodeStrokeWidth={3}
            maskColor={authoringMiniMapMaskColor}
            bgColor={authoringMiniMapBgColor}
            className="!bg-surface-lowest"
          />
        ) : null}
        <Controls>
          {parsedGraph.hasComfyPositions ? (
            <ControlButton
              onClick={toggleGraphLayout}
              title={graphLayout === 'auto' ? t({ ko: 'ComfyUI 배치로 보기', en: 'Show the ComfyUI arrangement' }) : t({ ko: '자동 정렬로 보기', en: 'Show the automatic layout' })}
              aria-label={graphLayout === 'auto' ? t({ ko: 'ComfyUI 배치로 보기', en: 'Show the ComfyUI arrangement' }) : t({ ko: '자동 정렬로 보기', en: 'Show the automatic layout' })}
            >
              {graphLayout === 'auto' ? <Workflow /> : <LayoutGrid />}
            </ControlButton>
          ) : null}
        </Controls>
        <Background color="color-mix(in srgb, var(--foreground) 10%, transparent)" />
      </ReactFlow>
    </ReactFlowProvider>
  ) : isConvertingUiWorkflow ? (
    <div role="status" className="flex h-full items-center justify-center gap-2 px-6 text-sm text-muted-foreground">
      <Loader2 className="size-4 animate-spin" />
      {t({ ko: '일반 워크플로를 API 형식으로 바꾸는 중…', en: 'Converting the workflow to the API format…' })}
    </div>
  ) : (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
      {jsonError ? <div className="text-sm text-muted-foreground">{jsonError}</div> : null}
      <Button size="sm" variant="default" aria-label={t({ ko: 'JSON 불러오기', en: 'Load JSON' })} onClick={openFilePicker}>
        {t({ ko: '불러오기', en: 'Load' })}
      </Button>
    </div>
  )

  const fieldPanel = (
    <aside
      aria-label={t({ ko: '필드', en: 'Fields' })}
      className={cn('flex min-h-0 flex-col', isWideLayout ? 'border-l border-line' : 'border-t border-line')}
    >
      <ComfyWorkflowMarkedFieldList
        markedFields={markedFieldsWithNodeSources}
        missingFieldIds={missingFieldIds}
        onSuggestFields={parsedGraph ? handleSuggestFields : undefined}
        selectedFieldId={selectedField?.id ?? null}
        onFieldSelect={handleFieldSelect}
        onReorderMarkedField={handleReorderMarkedField}
        onReorderMarkedFieldGroup={handleReorderMarkedFieldGroup}
      />
      {selectedField ? (
        <div className="max-h-[62%] shrink-0 overflow-y-auto overscroll-contain border-t border-line px-4 py-3">
          <ComfyWorkflowMarkedFieldEditor
            key={selectedField.id}
            field={selectedField}
            workflowKind={draft.kind}
            dropdownLists={dropdownLists}
            inputChoices={selectedFieldInputChoices}
            canLocate={Boolean(parsedGraph && selectedFieldNodeId)}
            onPatch={(patch) => handleFieldPatch(selectedField.id, patch)}
            onRemove={() => handleFieldRemove(selectedField.id)}
            onLocate={() => handleFieldLocate(selectedField.id)}
          />
        </div>
      ) : null}
    </aside>
  )

  return createPortal(
    <div
      ref={containerRef}
      role="dialog"
      aria-label={title}
      tabIndex={-1}
      data-slot="comfy-workflow-editor"
      style={{ '--editor-side-inset': 'var(--chat-dock-width, 0px)' } as CSSProperties}
      className="fixed inset-x-0 bottom-0 top-(--theme-shell-header-height) z-modal flex flex-col bg-background outline-none lg:right-(--editor-side-inset)"
      {...fileDropHandlers}
    >
      {bar}
      {conflict ? (
        <SaveConflictAlert>
          <SaveConflictOverwriteButton disabled={isSaving} onClick={() => void overwriteConflict()} />
        </SaveConflictAlert>
      ) : null}
      {isFileDragOver ? (
        <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 bg-primary/8 text-sm font-medium text-foreground ring-2 ring-inset ring-primary/50">
          <Upload className="size-4" />
          {t({ ko: '놓으면 워크플로를 불러와', en: 'Drop to load the workflow' })}
        </div>
      ) : null}
      <div className="relative min-h-0 flex-1">
        {editorTab === 'graph' ? (
          <div className={cn('grid h-full min-h-0', isWideLayout ? 'grid-cols-[minmax(0,1fr)_minmax(320px,380px)]' : 'grid-rows-[minmax(0,1fr)_minmax(0,1fr)]')}>
            <div className="relative min-h-0 min-w-0 bg-surface-lowest">
              {graphCanvas}
              {parsedGraph ? (
                <AuthoringSearchBox
                  className="absolute top-3 left-3 z-10 shadow-elevation-2"
                  query={searchQuery}
                  count={activeSearchCount}
                  index={searchIndex}
                  placeholder={t({ ko: '노드·입력 검색', en: 'Search nodes and inputs' })}
                  onQueryChange={setSearchQuery}
                  onStep={stepSearch}
                />
              ) : null}
            </div>
            {fieldPanel}
          </div>
        ) : editorTab === 'json' ? (
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 items-center justify-end border-b border-line px-2 py-1.5">
              <AuthoringSearchBox
                className="h-9 bg-transparent"
                query={searchQuery}
                count={activeSearchCount}
                index={searchIndex}
                placeholder={t({ ko: 'JSON 검색', en: 'Search JSON' })}
                onQueryChange={setSearchQuery}
                onStep={stepSearch}
              />
            </div>
            <Textarea
              ref={jsonTextareaRef}
              variant="settings"
              value={draft.workflowJson}
              onChange={(event) => handleWorkflowJsonChange(event.target.value)}
              placeholder="ComfyUI API workflow JSON"
              aria-label="Workflow JSON"
              spellCheck={false}
              mono
              textSize="xs"
              className="min-h-0 flex-1 resize-none"
            />
            {jsonError ? <div role="alert" className="shrink-0 bg-destructive-soft/40 px-4 py-3 text-xs text-destructive-soft-foreground">{jsonError}</div> : null}
          </div>
        ) : (
          <ComfyWorkflowAuthoringSettings draft={draft} onPatch={patchDraft} />
        )}
      </div>
      <div
        // eslint-disable-next-line shadcn/no-arbitrary-values -- The standalone fullscreen footer must clear the device safe area.
        className="shrink-0 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
      >
        <ModalFooter separated>
          <span className="flex-1" />
          <Button type="button" size="sm" variant="ghost" disabled={isSaving} onClick={() => void requestClose()}>{t({ ko: '취소', en: 'Cancel' })}</Button>
          <Button type="button" size="sm" variant="default" onClick={() => void handleSave()} disabled={isSaving} aria-busy={isSaving || undefined}>
            {isSaving ? <LoaderCircle className="animate-spin" /> : null}
            {saveLabel}
          </Button>
        </ModalFooter>
      </div>
    </div>,
    document.body,
  )
}

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowLeft, Box, History, LayoutGrid, Loader2, Maximize, PanelRight, Play, Plus, Redo2, SlidersHorizontal, TextCursorInput, Undo2, Workflow, X } from 'lucide-react'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { TextTabs } from '@/components/common/text-tabs'
import { ActionMenuButton, type ActionMenuEntry } from '@/components/ui/action-menu'
import { IconButton } from '@/components/ui/icon-button'
import { FloatingSaveBar } from '@/components/ui/floating-save-bar'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { usePageSaveShortcut, withShortcut } from '@/lib/keyboard-shortcut'
import { cn } from '@/lib/utils'
import { NEW_WORKFLOW_NAME } from '../module-graph-status-labels'
import type { WorkflowValidationIssue } from '../module-graph-types'
import { WorkflowValidationIndicator } from './workflow-validation-indicator'

type WorkflowEditorTab = 'graph' | 'settings'
export type WorkflowEditorDockTab = 'node' | 'inputs' | 'runs'

const DOCK_STORAGE_KEY = 'conai:workflow-editor-dock-open'

function readDockOpen() {
  try {
    return window.localStorage.getItem(DOCK_STORAGE_KEY) !== 'false'
  } catch {
    return true
  }
}

function writeDockOpen(open: boolean) {
  try {
    window.localStorage.setItem(DOCK_STORAGE_KEY, open ? 'true' : 'false')
  } catch {
    // Storage blocked: the toggle still works for this visit.
  }
}

interface ModuleWorkflowEditorViewProps {
  isWideLayout: boolean
  workflowName: string
  onWorkflowNameChange: (value: string) => void
  isDirty: boolean
  isNew: boolean
  isSavingGraph: boolean
  isExecuting: boolean
  nodesCount: number
  inputsCount: number
  runsCount: number
  /** A node or edge is selected: the dock jumps to the node tab. */
  selectionKey: string | null
  /** Changes when a node asks to be edited in the panel: the canvas shows and the dock opens on the node tab. */
  panelFocusNonce: number | null
  graphCanvas: ReactNode
  nodePanel: ReactNode
  inputsPanel: ReactNode
  runsPanel: ReactNode
  /** The settings tab: description, save folder and the public page. */
  settingsPanel: ReactNode
  workflowSaveModal?: ReactNode
  validationIssues: WorkflowValidationIssue[]
  canUndo: boolean
  canRedo: boolean
  onValidationIssueSelect: (issue: WorkflowValidationIssue) => void
  onBack: () => void
  onAddNode: () => void
  onAutoLayout: () => void
  onUndo: () => void
  onRedo: () => void
  onFitView: () => void
  onTestRun: () => void
  onSave: () => void
  onRevert?: () => void
}

/**
 * The node editor fills the screen under the app header (like the ComfyUI workflow editor): one bar (back, name, the
 * graph and settings tabs, and the graph's own tools), the canvas or the settings with a floating save bar, and beside
 * the canvas a dock (a bottom sheet on narrow screens) with node / inputs / runs tabs.
 */
export function ModuleWorkflowEditorView({
  isWideLayout,
  workflowName,
  onWorkflowNameChange,
  isDirty,
  isNew,
  isSavingGraph,
  isExecuting,
  nodesCount,
  inputsCount,
  runsCount,
  selectionKey,
  panelFocusNonce,
  graphCanvas,
  nodePanel,
  inputsPanel,
  runsPanel,
  settingsPanel,
  workflowSaveModal,
  validationIssues,
  canUndo,
  canRedo,
  onValidationIssueSelect,
  onBack,
  onAddNode,
  onAutoLayout,
  onUndo,
  onRedo,
  onFitView,
  onTestRun,
  onSave,
  onRevert,
}: ModuleWorkflowEditorViewProps) {
  const { canEdit } = useFeaturePermissions()
  const { t } = useI18n()
  const [dockTab, setDockTab] = useState<WorkflowEditorDockTab>(selectionKey ? 'node' : 'inputs')
  const [isDockOpen, setIsDockOpen] = useState(() => (isWideLayout ? readDockOpen() : false))
  const [tab, setTab] = useState<WorkflowEditorTab>('graph')
  const isGraph = tab === 'graph'

  // Picking a node or edge shows its properties (the node a workflow opens with does not pop the phone sheet open);
  // clearing the selection falls back to the run inputs.
  const initialSelectionKeyRef = useRef(selectionKey)
  useEffect(() => {
    if (!selectionKey) {
      setDockTab((current) => (current === 'node' ? 'inputs' : current))
      return
    }
    if (selectionKey === initialSelectionKeyRef.current) {
      setDockTab('node')
      return
    }
    initialSelectionKeyRef.current = null
    setDockTab('node')
    if (!isWideLayout) setIsDockOpen(true)
  }, [isWideLayout, selectionKey])

  useEffect(() => {
    if (panelFocusNonce === null) return
    setDockTab('node')
    setIsDockOpen(true)
    // Asked from the settings (a publish blocker's "go to node"): the node shows on the canvas.
    setTab('graph')
  }, [panelFocusNonce])

  const toggleDock = () => {
    setIsDockOpen((open) => {
      if (isWideLayout) writeDockOpen(!open)
      return !open
    })
  }

  const dockTabs = (
    <div className="px-4 pt-2">
    <TextTabs
      value={dockTab}
      onChange={setDockTab}
      ariaLabel={t({ ko: '편집기 패널', en: 'Editor panel' })}
      items={[
        ...(selectionKey ? [{ value: 'node' as const, label: t({ ko: '노드', en: 'Node' }), icon: Box }] : []),
        { value: 'inputs', label: t({ ko: '입력', en: 'Inputs' }), icon: TextCursorInput, count: inputsCount || null },
        { value: 'runs', label: t({ ko: '실행', en: 'Runs' }), icon: History, count: runsCount || null },
      ]}
      actions={(
        <IconButton size="icon-xs" variant="ghost" onClick={toggleDock} label={t({ ko: '패널 닫기', en: 'Close panel' })}>
          {isWideLayout ? <PanelRight /> : <X />}
        </IconButton>
      )}
    />
    </div>
  )
  const dockBody = (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3">
      {dockTab === 'node' && selectionKey ? nodePanel : dockTab === 'runs' ? runsPanel : inputsPanel}
    </div>
  )

  const separator = <span className="mx-1 h-4 w-px shrink-0 bg-line" aria-hidden />
  const moreEntries: ActionMenuEntry[] = [
    { key: 'auto-layout', label: t({ ko: '자동 정렬', en: 'Auto layout' }), icon: LayoutGrid, onSelect: onAutoLayout, disabled: nodesCount === 0 },
    { key: 'fit-view', label: t({ ko: '화면에 맞추기', en: 'Fit to view' }), icon: Maximize, onSelect: onFitView, disabled: nodesCount === 0 },
  ]
  const viewTabs = (
    <TextTabs<WorkflowEditorTab>
      value={tab}
      onChange={setTab}
      ariaLabel={t({ ko: '편집 화면', en: 'Editor view' })}
      hairline={!isWideLayout}
      stripClassName={isWideLayout ? undefined : 'px-4'}
      items={[
        { value: 'graph', label: t({ ko: '그래프', en: 'Graph' }), icon: Workflow },
        { value: 'settings', label: t({ ko: '설정', en: 'Settings' }), icon: SlidersHorizontal },
      ]}
    />
  )
  const bar = (
    <div className={cn('flex h-11 shrink-0 items-center gap-0.5 px-2', isWideLayout && 'border-b border-line')}>
      <IconButton size="icon-sm" variant="ghost" onClick={onBack} label={t({ ko: '편집 끝내기', en: 'Leave editor' })}>
        <ArrowLeft />
      </IconButton>
      <div className="relative flex min-w-0 items-center gap-1">
        <input
          value={workflowName}
          onChange={(event) => onWorkflowNameChange(event.target.value)}
          aria-label={t({ ko: '워크플로 이름', en: 'Workflow name' })}
          placeholder={t({ ko: '이름 없음', en: 'Untitled' })}
          className="h-8 max-w-72 min-w-0 rounded-sm bg-transparent px-1.5 text-sm font-semibold sm:min-w-20 text-foreground outline-none [field-sizing:content] hover:bg-fill focus:bg-field"
        />
        {isDirty ? (
          <Tip content={t({ ko: '저장 안 한 변경 있음', en: 'Unsaved changes' })}>
            <span role="img" aria-label={t({ ko: '저장 안 한 변경 있음', en: 'Unsaved changes' })} className="size-1.5 shrink-0 rounded-full bg-warning" />
          </Tip>
        ) : null}
      </div>
      {isWideLayout ? (
        <>
          {separator}
          <div className="flex h-full shrink-0 items-end">{viewTabs}</div>
        </>
      ) : null}
      {isGraph ? (
        <>
          {separator}
          <IconButton size="icon-sm" variant="ghost" onClick={onAddNode} disabled={!canEdit} label={t({ ko: '노드 추가 (더블클릭)', en: 'Add node (double-click)' })}>
            <Plus />
          </IconButton>
          <IconButton size="icon-sm" variant="ghost" onClick={onUndo} disabled={!canUndo} label={withShortcut(t({ ko: '되돌리기', en: 'Undo' }), 'Mod+Z')}>
            <Undo2 />
          </IconButton>
          <IconButton size="icon-sm" variant="ghost" onClick={onRedo} disabled={!canRedo} label={withShortcut(t({ ko: '다시 하기', en: 'Redo' }), 'Mod+Shift+Z')}>
            <Redo2 />
          </IconButton>
        </>
      ) : null}
      <WorkflowValidationIndicator
        issues={validationIssues}
        onIssueSelect={(issue) => {
          setTab('graph')
          onValidationIssueSelect(issue)
        }}
      />
      <span className="min-w-2 flex-1" />
      {isGraph ? (
        <>
          <IconButton size="icon-sm" variant="ghost" onClick={onTestRun} disabled={isExecuting || nodesCount === 0} label={t({ ko: '시험 실행', en: 'Test run' })}>
            {isExecuting ? <Loader2 className="motion-safe:animate-spin" /> : <Play />}
          </IconButton>
          {!isDockOpen ? (
            <IconButton size="icon-sm" variant="ghost" onClick={toggleDock} label={t({ ko: '패널 열기', en: 'Open panel' })}>
              <PanelRight />
            </IconButton>
          ) : null}
          <ActionMenuButton entries={moreEntries} label={t({ ko: '더 보기', en: 'More' })} />
        </>
      ) : null}
    </div>
  )

  const saveBar = isNew || isDirty || isSavingGraph ? (
    <div className="pointer-events-none absolute inset-x-(--page-gutter) bottom-4 z-30">
      <div className="pointer-events-auto">
        <FloatingSaveBar
          label={isDirty ? t({ ko: '저장 안 한 변경', en: 'Unsaved changes' }) : workflowName.trim() || t(NEW_WORKFLOW_NAME)}
          unsaved={isDirty}
          saving={isSavingGraph}
          canSave={canEdit && nodesCount > 0}
          onSave={onSave}
          onDiscard={onRevert}
        />
      </div>
    </div>
  ) : null

  // The bar floats over the canvas bottom, so the canvas zoom keys and minimap move up above it instead of hiding under it.
  const canvasClassName = cn('relative min-h-0', saveBar && '[&_.bottom]:!mb-20')

  const noop = () => {}
  // Ctrl+S stays on the editor even when there is nothing it can save yet, so the browser's "save page" never opens.
  usePageSaveShortcut(canEdit && nodesCount > 0 ? onSave : noop, isSavingGraph)

  if (!isWideLayout) {
    // Phone: the editor takes the whole screen between the app header and the bottom tabs; the dock is a bottom sheet.
    return (
      <div className="fixed inset-x-0 bottom-(--shell-bottom-inset) top-(--theme-shell-header-height) z-30 flex flex-col bg-background">
        {bar}
        {viewTabs}
        <div className={cn(canvasClassName, 'flex-1')}>
          {isGraph ? graphCanvas : settingsPanel}
          {isGraph && isDockOpen ? (
            // eslint-disable-next-line shadcn/no-arbitrary-values -- Device safe-area inset keeps the editor dock clear of the home indicator.
            <div className={cn('absolute inset-x-0 bottom-0 flex max-h-[55%] min-h-[40%] flex-col rounded-t-lg bg-surface-container shadow-elevation-2', saveBar ? 'pb-[calc(env(safe-area-inset-bottom)+5rem)]' : 'pb-[env(safe-area-inset-bottom)]')}>
              <div className="mx-auto mt-1.5 h-1 w-9 shrink-0 rounded-full bg-foreground/20" aria-hidden />
              {dockTabs}
              {dockBody}
            </div>
          ) : null}
          {saveBar}
        </div>
        {workflowSaveModal}
      </div>
    )
  }

  return (
    <div
      className="fixed inset-x-0 bottom-0 top-(--theme-shell-header-height) z-30 flex flex-col bg-background lg:right-(--editor-side-inset)"
      style={{ '--editor-side-inset': 'var(--chat-dock-width, 0px)' } as CSSProperties}
    >
      {bar}
      <div className={cn('grid min-h-0 flex-1', isGraph && isDockOpen ? 'grid-cols-[minmax(0,1fr)_minmax(300px,360px)]' : 'grid-cols-1')}>
        <div className={cn(canvasClassName, 'min-w-0')}>
          {isGraph ? graphCanvas : settingsPanel}
          {saveBar}
        </div>
        {isGraph && isDockOpen ? (
          <aside aria-label={t({ ko: '편집기 패널', en: 'Editor panel' })} className="flex min-h-0 flex-col border-l border-line">
            {dockTabs}
            {dockBody}
          </aside>
        ) : null}
      </div>
      {workflowSaveModal}
    </div>
  )
}

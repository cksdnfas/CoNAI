import type { ReactNode } from 'react'
import { useDesktopPageLayout } from '@/lib/use-desktop-page-layout'
import { cn } from '@/lib/utils'
import { GenerationLayoutControls } from '../layout/generation-layout-controls'
import { useGenerationLayout } from '../layout/generation-layout-context'
import { GenerationLayoutListEditor } from '../layout/generation-layout-list-editor'
import { GenerationNarrowSplit, type GenerationNarrowView } from './generation-narrow-split'

/** Fixed bottom slot a public page's generate bar is portalled into on narrow screens. */
export const PUBLIC_STICKY_ACTION_BAR_SLOT_ID = 'public-workflow-sticky-action-bar'

/** The generation page's workflow screen around a public workflow's form and results: the layout controls, then one or two columns. */
export function PublicWorkflowFrame({ view, onViewChange, resultLabel, form, result, children }: {
  view: GenerationNarrowView
  onViewChange: (view: GenerationNarrowView) => void
  resultLabel?: string
  form: ReactNode
  /** On wide screens the form lays it out itself. */
  result: ReactNode
  children?: ReactNode
}) {
  const isWideLayout = useDesktopPageLayout()
  const generationLayout = useGenerationLayout()
  const isNarrowLayoutEditing = !isWideLayout && generationLayout.editing !== null

  return (
    <div
      className={cn(
        isWideLayout
          ? 'flex h-[calc(100vh-var(--theme-shell-header-height)-var(--theme-shell-main-padding-bottom)-var(--shell-bottom-inset))] min-h-0 flex-col ring-room-clip'
          : 'space-y-4',
        !isWideLayout && view === 'edit' && 'pb-28',
      )}
    >
      {/* Same toolbar end as the generation page: the preset picker, and the editor for admins. */}
      <div className="flex shrink-0 items-center justify-end gap-2 py-2 empty:hidden">
        <GenerationLayoutControls wide={isWideLayout} />
      </div>

      {isNarrowLayoutEditing && generationLayout.editing ? <GenerationLayoutListEditor surface={generationLayout.editing} /> : null}

      {isWideLayout ? (
        <div className="flex min-h-0 flex-1 flex-col">{form}</div>
      ) : (
        <GenerationNarrowSplit
          view={view}
          onViewChange={onViewChange}
          resultLabel={resultLabel}
          controller={form}
          result={result}
          stickySlotId={PUBLIC_STICKY_ACTION_BAR_SLOT_ID}
          className={cn(isNarrowLayoutEditing && 'hidden')}
        />
      )}
      {children}
    </div>
  )
}

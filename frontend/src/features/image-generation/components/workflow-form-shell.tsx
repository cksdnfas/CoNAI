import type { ReactNode } from 'react'
import type { WorkflowFieldRole } from '@conai/shared'
import { createPortal } from 'react-dom'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { SelectedImageDraft } from '../image-generation-shared'
import { GenerationBlockLayout, StackedPluginBlocks } from '../layout/generation-block-layout'
import { useGenerationLayoutSurface } from '../layout/generation-layout-context'
import { stackedLayoutBlocks } from '../layout/generation-layout-ops'
import type { CharacterSettingLoadTarget } from './character-setting-load-button'
import { GenerateActionDock } from './generate-action-bar'
import { GenerationCarryStrip } from './generation-carry-strip'
import { usePortalTargetById } from './generation-toolbar-status'
import { LibraryLoadRow } from './library-load-row'
import { appendPromptText } from './prompt-text-segment-helpers'

type WorkflowFormText = string | string[]

type WorkflowFormShellProps = {
  /** The `workflow` block: the picker (or back arrow) and its edit key. */
  header: ReactNode
  /** The `filename` block (the stored name of results); omitted where results keep their own names. */
  fileNameField?: ReactNode
  /** Fields that take a loaded character's or style's text, with the role their author gave them. */
  textTargets: Array<CharacterSettingLoadTarget & { role?: WorkflowFieldRole; isLong?: boolean }>
  /** Fields that take its images; a `multiple` one takes several. */
  imageTargets: Array<CharacterSettingLoadTarget & { disabledReason?: string }>
  readText: (fieldId: string) => WorkflowFormText
  writeText: (fieldId: string, value: WorkflowFormText) => void
  /** Resolves to false when nothing was placed. */
  onLoadImages: (fieldId: string, images: SelectedImageDraft[]) => void | Promise<boolean>
  /** Names this form for what 생성에 쓰기 brings; without it (public pages, module graph) nothing lands here. */
  carrySurface?: string
  /** The picture an image field holds now, to tick it on that strip. */
  readImage?: (fieldId: string) => SelectedImageDraft | undefined
  /** Messages above the readiness alert. */
  notice?: ReactNode
  /** Why Generate is blocked or needs attention; empty hides the alert. */
  readinessIssues: string[]
  onRevealFieldIssues?: () => void
  fields: ReactNode
  actionBar: (variant: 'inline' | 'sticky') => ReactNode
  /** Wide page: the form and `result` as the shared block layout instead of a single scroll column. */
  blockLayout?: { result: ReactNode }
  splitPaneScroll?: boolean
  /** Narrow page: the generate bar is portalled into this fixed bottom slot. */
  compactActionBarContentTargetId?: string
}

/** Frame of a workflow's input form, the same for ComfyUI and module-graph workflows; each owner gives its fields and its generate bar. */
export function WorkflowFormShell({
  header,
  fileNameField,
  textTargets,
  imageTargets,
  readText,
  writeText,
  onLoadImages,
  carrySurface,
  readImage,
  notice,
  readinessIssues,
  onRevealFieldIssues,
  fields,
  actionBar,
  blockLayout,
  splitPaneScroll = false,
  compactActionBarContentTargetId,
}: WorkflowFormShellProps) {
  const { t } = useI18n()
  const useStickyActionBar = Boolean(compactActionBarContentTargetId) && !splitPaneScroll
  const compactActionBarPortalTarget = usePortalTargetById(compactActionBarContentTargetId)
  // Narrow screens follow the preset's order of the name row and the fields; the generate bar keeps its own slot.
  const { preset: layoutPreset } = useGenerationLayoutSurface('comfy')

  // "스타일 불러오기" uses the same fields as "캐릭터 불러오기"; a negative prompt, by its role or else its name, starts as the negative target and last as a positive one.
  const negativeLike = (target: WorkflowFormShellProps['textTargets'][number]) => (
    target.role ? target.role === 'negative' : /negative|부정|네거티브/i.test(`${target.id} ${target.label}`)
  )
  const stylePositiveTargets = [...textTargets.filter((target) => !negativeLike(target)), ...textTargets.filter(negativeLike)]

  // The load buttons share the file name's line; without a shown file name (hidden, public page) they top the fields.
  const fileNameShown = Boolean(fileNameField) && !layoutPreset.hidden.includes('filename')
  const loadRow = (leading?: ReactNode) => (
    <LibraryLoadRow
      leading={leading}
      textTargets={textTargets}
      stylePositiveTargets={stylePositiveTargets}
      styleNegativeTargets={textTargets}
      defaultStyleNegativeTargetId={textTargets.find(negativeLike)?.id ?? null}
      referenceTargets={imageTargets}
      takesHeldItem={Boolean(carrySurface)}
      onCharacterLoad={({ appearance, textTargetId, references, referenceTarget }) => {
        if (appearance && textTargetId) writeText(textTargetId, appendPromptText(readText(textTargetId), appearance))
        if (referenceTarget) onLoadImages(referenceTarget.id, references)
      }}
      onStyleLoad={({ positive, negative, positiveTargetId, negativeTargetId, references, referenceTarget }) => {
        // Both prompts may go into the same field: append to what the first one wrote.
        const written: Record<string, WorkflowFormText> = {}
        for (const [fieldId, text] of [[positiveTargetId, positive], [negativeTargetId, negative]] as const) {
          if (!fieldId || !text) continue
          written[fieldId] = appendPromptText(written[fieldId] ?? readText(fieldId), text)
        }
        for (const [fieldId, value] of Object.entries(written)) writeText(fieldId, value)
        if (referenceTarget) onLoadImages(referenceTarget.id, references)
      }}
    />
  )
  const fileNameRow = fileNameShown ? loadRow(fileNameField) : null

  const carryText = (target: CharacterSettingLoadTarget) => ({ value: readText(target.id), onChange: (value: WorkflowFormText) => writeText(target.id, value) })
  // The brought prompt goes by role, as in the chat presets (backend comfyAssetFields); without one, to the likeliest field that has no other role.
  const carryTargets = textTargets.filter((target) => !target.role && !negativeLike(target))
  const carryPositive = textTargets.find((target) => target.role === 'positive')
    ?? carryTargets.find((target) => /positive|prompt|프롬프트|긍정/i.test(`${target.id} ${target.label}`))
    ?? carryTargets.find((target) => target.isLong)
    ?? carryTargets[0]
  const carryNegative = textTargets.find((target) => target.role === 'negative') ?? textTargets.find(negativeLike)
  const carryStrip = carrySurface ? (
    <GenerationCarryStrip
      surface={carrySurface}
      slots={imageTargets.map((target) => ({
        id: target.id,
        label: target.label,
        // A `multiple` field (SnapRef) keeps an upload, not the picture itself.
        holds: target.multiple ? undefined : [readImage?.(target.id)],
        disabledReason: target.disabledReason,
        place: (image) => onLoadImages(target.id, [image]),
      }))}
      text={carryPositive ? { positive: carryText(carryPositive), negative: carryNegative ? carryText(carryNegative) : undefined, inlineCharacters: true } : undefined}
    />
  ) : null

  const fieldsContent = (
    <div className="space-y-6">
      {notice}
      {readinessIssues.length > 0 ? (
        // From md up it pins to the top of whichever container scrolls so the reason Generate is blocked stays in view; on phones it stays in the flow so it never covers the form.
        <div className={cn('md:sticky md:z-sticky', splitPaneScroll || blockLayout ? 'md:top-0' : 'md:top-[calc(var(--theme-shell-header-height)+0.5rem)]')}>
          <Alert variant="destructive">
            <AlertTitle>{t({ ko: '실행 준비 필요', en: 'Run readiness needs attention' })}</AlertTitle>
            <AlertDescription>
              <ul className="list-disc space-y-1 break-words break-keep pl-4">
                {readinessIssues.map((issue) => (
                  <li key={issue}>{issue}</li>
                ))}
              </ul>
              {onRevealFieldIssues ? (
                <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={onRevealFieldIssues}>
                  {t({ ko: '문제 필드로 이동', en: 'Go to invalid field' })}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        </div>
      ) : null}

      <section className="space-y-3">
        {fileNameShown ? null : loadRow()}
        {fields}
      </section>
    </div>
  )

  const stackedBlocks = stackedLayoutBlocks(layoutPreset)
  const workflowAfterFields = stackedBlocks.indexOf('workflow') > stackedBlocks.indexOf('fields')
  // The name row follows the preset too: above the workflow header when it comes first, else on top of the fields.
  const fileNameAt = !fileNameRow || !stackedBlocks.includes('filename') ? null
    : !workflowAfterFields && stackedBlocks.indexOf('filename') < stackedBlocks.indexOf('workflow') ? 'header' : 'fields'

  if (blockLayout) {
    return (
      <GenerationBlockLayout surface="comfy" leading={carryStrip} blocks={{ filename: fileNameRow, workflow: header, fields: fieldsContent, action: actionBar('inline'), result: blockLayout.result }} />
    )
  }

  return (
    <section className={cn(splitPaneScroll ? 'flex min-h-0 flex-1 flex-col gap-6' : 'space-y-6')}>
      {carryStrip}
      {workflowAfterFields ? null : (
        <div className="shrink-0 space-y-3">
          {fileNameAt === 'header' ? fileNameRow : null}
          {header}
        </div>
      )}

      <div className={cn('space-y-6', splitPaneScroll && 'ring-room-scroll min-h-0 flex-1 overflow-y-auto pr-2 pb-1')}>
        {fileNameAt === 'fields' ? fileNameRow : null}
        {fieldsContent}
        {workflowAfterFields ? header : null}
        <StackedPluginBlocks surface="comfy" />

        {useStickyActionBar && compactActionBarPortalTarget ? createPortal(actionBar('sticky'), compactActionBarPortalTarget) : null}
      </div>

      {/* 생성 버튼·서버·결과 그룹은 필드 아래에 고정해 스크롤 위치와 상관없이 바로 누를 수 있게 한다. */}
      {useStickyActionBar ? null : <GenerateActionDock>{actionBar('inline')}</GenerateActionDock>}
    </section>
  )
}

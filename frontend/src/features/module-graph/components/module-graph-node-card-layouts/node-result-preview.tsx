import { useState } from 'react'
import { graphRunMediaUrl, type GraphExecutionOutput } from '@/lib/api-module-graph'
import { libraryThumbnailUrl } from '@/lib/api-sprite'
import { Button } from '@/components/ui/button'
import { CodeBlock } from '@/components/ui/code-block'
import { Modal } from '@/components/ui/modal'
import { useI18n } from '@/i18n'
import { outputText } from '../graph-execution-panel-helpers'
import { stopNodeEvent } from '../module-graph-node-controls'

/** What a final-result node got in the newest finished run: the library thumbnail, the value, or why nothing was kept. */
export function NodeResultPreview({ outputs, title }: { outputs: GraphExecutionOutput[]; title: string }) {
  const { t } = useI18n()
  const [openText, setOpenText] = useState<string | null>(null)

  return (
    <div className="space-y-1 border-t border-line px-2 py-1.5">
      {outputs.map((output, index) => {
        if (output.error) {
          return <p key={index} className="px-1 text-2xs leading-4 break-words text-destructive">{output.error}</p>
        }
        if (output.composite_hash) {
          return <img key={index} src={libraryThumbnailUrl(output.composite_hash)} alt={title} loading="lazy" className="max-h-24 w-full object-contain" />
        }
        const text = outputText(output.value)
        if (!text) return null
        return (
          <div key={index} className="rounded-sm bg-surface-lowest px-1 py-1 text-2xs leading-4 text-foreground">
            <div className="max-h-[6.25rem] overflow-hidden break-words whitespace-pre-wrap [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:5]">{text}</div>
            {text.length > 140 || text.includes('\n') ? (
              <Button type="button" variant="ghost" size="xs" className="mt-1" onMouseDown={stopNodeEvent} onClick={() => setOpenText(text)}>{t({ ko: '열기', en: 'Open' })}</Button>
            ) : null}
          </div>
        )
      })}
      <Modal open={openText !== null} title={title || t({ ko: '출력 내용', en: 'Output content' })} size="lg" onClose={() => setOpenText(null)}>
        <CodeBlock maxHeight="screen">{openText ?? ''}</CodeBlock>
      </Modal>
    </div>
  )
}

/** A run's kept results inside its opened log row: values in full, library images as thumbnails. */
export function RunOutputList({ executionId, outputs, labels }: { executionId: number; outputs: GraphExecutionOutput[]; labels?: Record<string, string> }) {
  return (
    <>
      {outputs.map((output, index) => {
        const label = outputs.length > 1 ? labels?.[output.node_id] : null
        return (
          <div key={index} className="space-y-1">
            {label ? <div className="text-xs text-muted-foreground">{label}</div> : null}
            {output.error ? (
              <p className="border-l-2 border-destructive py-0.5 pl-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">{output.error}</p>
            ) : output.composite_hash ? (
              <img src={graphRunMediaUrl(executionId, output.composite_hash)} alt={label ?? ''} loading="lazy" className="max-h-40 rounded-sm" />
            ) : (
              <p className="max-h-60 overflow-y-auto border-l-2 border-line py-0.5 pl-3 text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">{outputText(output.value)}</p>
            )}
          </div>
        )
      })}
    </>
  )
}

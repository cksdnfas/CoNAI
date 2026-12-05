import { useRef, useState } from 'react'
import { Pause, Play } from 'lucide-react'
import { graphRunAudioUrl, graphRunMediaFileUrl, graphRunMediaUrl, type GraphExecutionOutput } from '@/lib/api-module-graph'
import { audioCandidateFileUrl } from '@/lib/api-audio'
import { libraryMediaFileUrl, libraryThumbnailUrl } from '@/lib/api-sprite'
import { Button } from '@/components/ui/button'
import { CodeBlock } from '@/components/ui/code-block'
import { IconButton } from '@/components/ui/icon-button'
import { Modal } from '@/components/ui/modal'
import { formatSeconds } from '@/features/audio/audio-candidate-list'
import { HISTORY_FLOATING_BAR_CLASS, HistoryAudioRow, HistorySoundBar } from '@/features/audio/history-audio-result'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { isVideoOutput, outputSound, outputText } from '../graph-execution-panel-helpers'
import { stopNodeEvent } from '../module-graph-node-controls'

/** A video on a node card: its first frame with a play bar like a history tile's sound bar; plays in place. */
function NodeResultVideo({ src, poster }: { src: string; poster: string }) {
  const { t } = useI18n()
  const videoRef = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  const [duration, setDuration] = useState<number | null>(null)
  const toggle = () => {
    const video = videoRef.current
    if (video?.paused) void video.play()
    else video?.pause()
  }
  return (
    <div className="relative">
      <video
        ref={videoRef}
        src={src}
        poster={poster}
        preload="metadata"
        playsInline
        className="max-h-24 w-full object-contain"
        onLoadedMetadata={(event) => setDuration(Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : null)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
      />
      <div className={cn('nodrag absolute bottom-1 left-1 flex items-center gap-1', HISTORY_FLOATING_BAR_CLASS)}>
        <IconButton variant={playing ? 'secondary' : 'ghost'} size="icon-xs" label={playing ? t({ ko: '정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onMouseDown={stopNodeEvent} onClick={toggle}>
          {playing ? <Pause className="fill-current" /> : <Play className="fill-current" />}
        </IconButton>
        <span className="pr-1 font-mono text-2xs opacity-80">{formatSeconds(duration)}</span>
      </div>
    </div>
  )
}

/** What a final-result node got in the newest finished run: the library thumbnail, a video or sound to play, the value, or why nothing was kept. */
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
          return isVideoOutput(output)
            ? <NodeResultVideo key={index} src={libraryMediaFileUrl(output.composite_hash)} poster={libraryThumbnailUrl(output.composite_hash)} />
            : <img key={index} src={libraryThumbnailUrl(output.composite_hash)} alt={title} loading="lazy" className="max-h-24 w-full object-contain" />
        }
        const sound = outputSound(output, audioCandidateFileUrl)
        if (sound) return <div key={index} className="nodrag"><HistorySoundBar sounds={[sound]} nameless /></div>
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

/** A run's kept results inside its opened log row: values in full, library images as thumbnails, videos and sounds to play. */
export function RunOutputList({ executionId, outputs, labels }: { executionId: number; outputs: GraphExecutionOutput[]; labels?: Record<string, string> }) {
  return (
    <>
      {outputs.map((output, index) => {
        const label = outputs.length > 1 ? labels?.[output.node_id] : null
        const sound = outputSound(output, (candidateId) => graphRunAudioUrl(executionId, candidateId))
        return (
          <div key={index} className="space-y-1">
            {label ? <div className="text-xs text-muted-foreground">{label}</div> : null}
            {output.error ? (
              <p className="border-l-2 border-destructive py-0.5 pl-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">{output.error}</p>
            ) : output.composite_hash && isVideoOutput(output) ? (
              <video src={graphRunMediaFileUrl(executionId, output.composite_hash)} poster={graphRunMediaUrl(executionId, output.composite_hash)} controls preload="metadata" aria-label={label ?? undefined} className="max-h-40 rounded-sm" />
            ) : output.composite_hash ? (
              <img src={graphRunMediaUrl(executionId, output.composite_hash)} alt={label ?? ''} loading="lazy" className="max-h-40 rounded-sm" />
            ) : sound ? (
              <HistoryAudioRow sound={sound} stage={false} />
            ) : (
              <p className="max-h-60 overflow-y-auto border-l-2 border-line py-0.5 pl-3 text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground">{outputText(output.value)}</p>
            )}
          </div>
        )
      })}
    </>
  )
}

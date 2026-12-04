import { Check, Loader2, X } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { Progress } from '@/components/ui/progress'
import { useI18n } from '@/i18n'
import { parseServerDate } from '@/lib/server-time'
import { useNow } from '@/lib/use-now'
import type { GraphExecutionRecord, GraphWorkflowRecord } from '@/lib/api-module-graph'
import { cn } from '@/lib/utils'
import { getGraphExecutionStatusLabel } from '../module-graph-shared'
import { useGraphNodeProgress } from '../use-graph-run-progress'

type ExecutionStatus = GraphExecutionRecord['status']

const STATUS_PILL_CLASS: Record<string, string> = {
  completed: 'bg-success/12 text-success',
  failed: 'bg-destructive-soft text-destructive-soft-foreground',
  running: 'bg-primary/12 text-primary-text',
  queued: 'bg-primary/8 text-primary-text',
}

export function isActiveGraphExecution(status: ExecutionStatus | undefined) {
  return status === 'queued' || status === 'running'
}

/** Small status label of the active-run card. */
function GraphExecutionStatusPill({ status }: { status: ExecutionStatus }) {
  const { t } = useI18n()
  return (
    <span className={cn('inline-flex h-5 shrink-0 items-center gap-1 rounded-sm px-1.5 text-2xs font-semibold whitespace-nowrap', STATUS_PILL_CLASS[status] ?? 'bg-fill text-muted-foreground')}>
      {status === 'running' ? <Loader2 className="size-3 animate-spin" aria-hidden /> : null}
      {getGraphExecutionStatusLabel(status, t)}
    </span>
  )
}

function useElapsedLabel(startIso: string | null | undefined, active: boolean) {
  const now = useNow(1000, active)
  if (!startIso) return null
  const started = parseServerDate(startIso).getTime()
  if (!Number.isFinite(started)) return null
  const seconds = Math.max(0, Math.floor((now - started) / 1000))
  const minutes = Math.floor(seconds / 60)
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

/** A queued or running run: status, time, node progress and cancel. */
export function WorkflowActiveRunCard({
  execution,
  selectedGraph,
  nodeLabelOverrides,
  isCancelling,
  onCancel,
}: {
  execution: GraphExecutionRecord
  selectedGraph: GraphWorkflowRecord | null
  nodeLabelOverrides?: Record<string, string> | null
  isCancelling: boolean
  onCancel: (execution: GraphExecutionRecord) => void
}) {
  const { t, formatNumber } = useI18n()
  const isRunning = execution.status === 'running'
  const { nodes: progress, doneCount } = useGraphNodeProgress(execution, selectedGraph, nodeLabelOverrides)
  const elapsed = useElapsedLabel(execution.started_at ?? execution.created_date, true)

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <GraphExecutionStatusPill status={execution.status} />
        <span className="font-mono text-xs text-muted-foreground">
          #{execution.id}
          {elapsed ? ` · ${elapsed}` : null}
          {execution.status === 'queued' && execution.queue_position ? ` · ${t({ ko: '순번 {position}', en: 'position {position}' }, { position: execution.queue_position })}` : null}
        </span>
        <span className="flex-1" />
        <IconButton
          size="icon-xs"
          variant="ghost"
          onClick={() => onCancel(execution)}
          disabled={isCancelling || execution.cancel_requested}
          label={execution.cancel_requested ? t({ ko: '취소 요청됨', en: 'Cancel requested' }) : t({ ko: '실행 취소', en: 'Cancel run' })}
        >
          <X />
        </IconButton>
      </div>
      {isRunning && progress.length > 0 ? (
        <>
          <Progress value={(doneCount / progress.length) * 100} className="h-1" aria-label={t({ ko: '노드 {done}/{total}', en: 'Nodes {done}/{total}' }, { done: formatNumber(doneCount), total: formatNumber(progress.length) })} />
          {selectedGraph?.run_only ? null : <div className="flex flex-wrap gap-1">
            {progress.map((node) => (
              <span
                key={node.nodeId}
                className={cn(
                  'inline-flex h-5 items-center gap-1 rounded-sm px-1.5 text-2xs',
                  node.state === 'done' && 'bg-success/10 text-success',
                  node.state === 'now' && 'bg-primary/12 text-primary-text',
                  node.state === 'failed' && 'bg-destructive-soft text-destructive-soft-foreground',
                  node.state === 'pending' && 'bg-fill text-muted-foreground',
                  node.state === 'skipped' && 'bg-fill text-muted-foreground line-through',
                )}
              >
                {node.state === 'done' ? <Check className="size-3" aria-hidden /> : node.state === 'now' ? <Loader2 className="size-3 animate-spin" aria-hidden /> : null}
                {node.label}
              </span>
            ))}
          </div>}
        </>
      ) : null}
    </div>
  )
}

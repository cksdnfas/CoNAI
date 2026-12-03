import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { FeaturePermissionNotice } from '@/features/auth/feature-permission-notice'
import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RefreshCw } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { resolveStreamFallbackInterval } from '@/features/runtime-events/runtime-event-fallback'
import { useRuntimeEventStream } from '@/features/runtime-events/use-runtime-event-stream'
import { useI18n } from '@/i18n'
import { useConfirm } from '@/components/ui/confirm-dialog'
import {
  deleteGraphWorkflowSchedule,
  getGraphWorkflowReservations,
  pauseGraphWorkflowSchedule,
  resumeGraphWorkflowSchedule,
  runGraphWorkflowScheduleNow,
} from '@/lib/api-module-graph'
import type { GraphWorkflowNameRecord, GraphWorkflowScheduleRecord } from '@/lib/api-module-graph'
import { getErrorMessage } from '../image-generation-shared'
import { ModuleWorkflowSchedulesPanel } from '@/features/module-graph/components/module-workflow-schedules-panel'
import { useWorkflowCovers } from '@/features/module-graph/components/workflow-picker'
import { useWorkflowReservationsChatPage } from './use-workflow-reservations-chat-page'
import { getActiveScheduledExecutions, isActiveReservationExecution, sortWorkflowReservationSchedules } from './workflow-reservations-ui'
import { LoadingState } from '@/components/ui/loading-state'
import { Badge } from '@/components/ui/badge'
import { AUTOMATION_SWITCH_QUERY_KEY, getAutomationSwitch } from '@/lib/api-chat-routines'
import { ErrorState } from '@/components/ui/error-state'

/** Render the dedicated workflow reservation page inside image generation. */
function WorkflowReservationsPanelContent() {
  const { showSnackbar } = useSnackbar()
  const { t, formatNumber } = useI18n()
  const automationSwitchQuery = useQuery({ queryKey: AUTOMATION_SWITCH_QUERY_KEY, queryFn: getAutomationSwitch, staleTime: 30_000 })
  const confirm = useConfirm()
  const covers = useWorkflowCovers()
  const [isMutatingSchedules, setIsMutatingSchedules] = useState(false)
  const [isSavingScheduleEditor, setIsSavingScheduleEditor] = useState(false)
  // SSE 가 살아 있으면 폴링을 끄고, 끊기면 아래 2초 폴링이 그대로 되살아난다.
  const { status: runtimeStreamStatus } = useRuntimeEventStream()

  // WF-2: 예약 탭은 browse-content 전체 덤프 대신 예약 전용 경량 스냅샷을 폴링한다.
  const reservationsQuery = useQuery({
    queryKey: ['graph-workflow-reservations', 'generation-reservations'],
    queryFn: () => getGraphWorkflowReservations(),
    refetchInterval: (query) => {
      const legacyInterval = query.state.data?.executions.some((execution) => isActiveReservationExecution(execution.status)) ? 2_000 : false
      return resolveStreamFallbackInterval(runtimeStreamStatus, legacyInterval)
    },
  })

  const reservationContent = reservationsQuery.data
  const workflows = useMemo(() => reservationContent?.workflows ?? [], [reservationContent?.workflows])
  const schedules = useMemo(() => sortWorkflowReservationSchedules(reservationContent?.schedules ?? []), [reservationContent?.schedules])
  const reservationExecutions = useMemo(() => getActiveScheduledExecutions(reservationContent?.executions ?? []), [reservationContent?.executions])

  const workflowNameById = useMemo(
    () => new Map<number, string>(workflows.map((workflow: GraphWorkflowNameRecord) => [workflow.id, workflow.name])),
    [workflows],
  )

  const handleRefresh = async () => {
    await reservationsQuery.refetch()
  }

  useWorkflowReservationsChatPage({
    enabled: !!reservationContent && !isMutatingSchedules && !isSavingScheduleEditor,
    automationPaused: automationSwitchQuery.data?.paused === true,
    workflows,
    schedules,
    executions: reservationExecutions,
    refresh: handleRefresh,
  })

  const handlePauseSchedule = async (schedule: GraphWorkflowScheduleRecord) => {
    try {
      setIsMutatingSchedules(true)
      await pauseGraphWorkflowSchedule(schedule.id, { expected_revision: schedule.revision })
      showSnackbar({ message: t({ ko: '예약 작업을 일시정지했어.', en: 'Paused the reservation job.' }), tone: 'info' })
      await handleRefresh()
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '예약 작업 일시정지에 실패했어.', en: 'Failed to pause the reservation job.' }), tone: 'error' })
    } finally {
      setIsMutatingSchedules(false)
    }
  }

  const handleResumeSchedule = async (schedule: GraphWorkflowScheduleRecord) => {
    if (schedule.workflow_version == null) {
      showSnackbar({ message: t({ ko: '워크플로를 새로 불러와줘.', en: 'Reload the workflow first.' }), tone: 'error' })
      return
    }
    try {
      setIsMutatingSchedules(true)
      await resumeGraphWorkflowSchedule(schedule.id, { expected_revision: schedule.revision, expected_graph_version: schedule.workflow_version })
      showSnackbar({ message: t({ ko: '예약 작업을 다시 켰어.', en: 'Resumed the reservation job.' }), tone: 'info' })
      await handleRefresh()
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '예약 작업 재개에 실패했어.', en: 'Failed to resume the reservation job.' }), tone: 'error' })
    } finally {
      setIsMutatingSchedules(false)
    }
  }

  const handleRunScheduleNow = async (scheduleId: number) => {
    try {
      setIsMutatingSchedules(true)
      const result = await runGraphWorkflowScheduleNow(scheduleId)
      const enqueuedCount = result.enqueue?.enqueued_count ?? 1
      showSnackbar({ message: result.executionId ? t({ ko: '예약 작업에서 즉시 실행 {count}개를 등록했어. 첫 실행 #{executionId}', en: 'Queued {count} immediate runs from the reservation job. First run #{executionId}.' }, { count: formatNumber(enqueuedCount), executionId: result.executionId }) : result.message, tone: 'info' })
      await handleRefresh()
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '즉시 실행 요청에 실패했어.', en: 'Failed to request an immediate run.' }), tone: 'error' })
    } finally {
      setIsMutatingSchedules(false)
    }
  }

  const handleDeleteSchedule = async (scheduleId: number) => {
    const confirmed = await confirm({
      title: t({ ko: '예약 작업 삭제', en: 'Delete reservation job' }),
      description: t({ ko: '이 예약 작업을 삭제할까? 연결된 대기 중 실행도 함께 삭제될 수 있어.', en: 'Delete this scheduled job? Its waiting runs may also be removed.' }),
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (!confirmed) {
      return
    }

    try {
      setIsMutatingSchedules(true)
      await deleteGraphWorkflowSchedule(scheduleId)
      showSnackbar({ message: t({ ko: '예약 작업을 삭제했어.', en: 'Deleted the reservation job.' }), tone: 'info' })
      await handleRefresh()
    } catch (error) {
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '예약 작업 삭제에 실패했어.', en: 'Failed to delete the reservation job.' }), tone: 'error' })
    } finally {
      setIsMutatingSchedules(false)
    }
  }

  const toolbar = (
    <>
      {automationSwitchQuery.data?.paused ? <Badge variant="warning">{t({ ko: '전체 멈춤 중', en: 'All stopped' })}</Badge> : null}
      <IconButton size="icon-sm" variant="ghost" onClick={() => void handleRefresh()} label={t({ ko: '예약 작업 새로고침', en: 'Refresh reservation jobs' })}>
        <RefreshCw />
      </IconButton>
    </>
  )

  return (
    <section className="space-y-6">
      {!reservationContent ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">{toolbar}</div>
          {reservationsQuery.isError ? (
            <ErrorState
              title={t({ ko: '예약 작업을 불러오지 못했어', en: 'Could not load reservation jobs' })}
              description={getErrorMessage(reservationsQuery.error, t({ ko: '예약 작업 조회 실패', en: 'Failed to load reservation jobs' }))}
            />
          ) : <LoadingState variant="inline" label={t({ ko: '예약 작업 불러오는 중…', en: 'Loading reservation jobs…' })} />}
        </div>
      ) : null}

      {reservationContent ? (
        <ModuleWorkflowSchedulesPanel
          toolbar={toolbar}
          covers={covers}
          schedules={schedules}
          workflows={workflows}
          workflowNameById={workflowNameById}
          isMutating={isMutatingSchedules || isSavingScheduleEditor}
          onSavingChange={setIsSavingScheduleEditor}
          onPauseSchedule={(schedule) => void handlePauseSchedule(schedule)}
          onResumeSchedule={(schedule) => void handleResumeSchedule(schedule)}
          onDeleteSchedule={(scheduleId) => void handleDeleteSchedule(scheduleId)}
          onRunNow={(scheduleId) => void handleRunScheduleNow(scheduleId)}
        />
      ) : null}
    </section>
  )
}

export function WorkflowReservationsPanel() {
  const { canRead } = useFeaturePermissions()
  return canRead ? <WorkflowReservationsPanelContent /> : <FeaturePermissionNotice />
}

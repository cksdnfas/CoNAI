import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { useI18n } from '@/i18n'
import type { PublicWorkflow } from '@/lib/api-image-generation-types'

/** The viewer's own per-role limit on a public workflow, as of the last load; the server decides on each request. */
export function PublicQueueLimitNotice({ workflow }: { workflow: PublicWorkflow }) {
  const { t } = useI18n()
  const limit = workflow.viewer_queue_role_limit
  if (typeof limit !== 'number') return null
  const active = workflow.viewer_queue_role_active ?? 0
  const role = workflow.viewer_queue_role_label ?? t({ ko: '현재', en: 'current' })
  const reached = limit <= 0 || active >= limit

  return (
    <Alert variant={reached ? 'destructive' : undefined}>
      <AlertTitle>{t({ ko: '대기열 생성 제한', en: 'Queue creation limit' })}</AlertTitle>
      <AlertDescription>
        {limit <= 0
          ? t({ ko: '{role} 등급은 대기열을 만들 수 없어.', en: 'The {role} role cannot enqueue jobs here.' }, { role })
          : reached
            ? t({ ko: '{role} 등급 동시 대기열 한도 도달 ({active}/{limit}). 진행 중인 작업 완료 후 등록 가능.', en: '{role} concurrent queue limit reached ({active}/{limit}). Wait for active jobs to finish.' }, { role, limit, active })
            : t({ ko: '{role} 등급 동시 대기열 한도: {active}/{limit}', en: '{role} concurrent queue limit: {active}/{limit}' }, { role, limit, active })}
      </AlertDescription>
    </Alert>
  )
}

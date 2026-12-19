import { useEffect, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { EditorFooter } from '@/components/ui/editor-footer'
import { ErrorState } from '@/components/ui/error-state'
import { ListRow } from '@/components/ui/list-row'
import { LoadingState } from '@/components/ui/loading-state'
import { Modal, ModalBody } from '@/components/ui/modal'
import { resolveVisibleWorkflowFields } from '@/features/image-generation/workflow-field-choices'
import { useI18n } from '@/i18n'
import { createAudioOrder, type AudioGroup, type AudioOrder, type AudioOrderInput } from '@/lib/api-audio'
import { getGenerationCustomDropdownLists } from '@/lib/api-image-generation-workflows'
import { ApiRequestError } from '@/lib/api-request'
import { getErrorMessage } from '@/lib/error-message'
import { createRandomUuid } from '@/lib/random-uuid'
import type { AudioGenerateDraft } from './audio-generate-bar'
import { audioCustomFields, defaultText, isTextField, loadAudioSettings, prepareAudioOrder, selectedWorkflow, workflowValues } from './audio-generation'

interface BatchRow {
  name: string
  workflow: string
  input: AudioOrderInput | null
  error: string | null
  orderId?: string
}

/** Mounted for one selection. Each effect keeps the same payload and request key on a retry. */
export function AudioBatchGenerateDialog({ groups, draft, canGenerate, onOrdered, onClose }: {
  groups: AudioGroup[]
  draft: AudioGenerateDraft
  canGenerate: boolean
  onOrdered: (order: AudioOrder) => void
  onClose: (submittedIds: string[]) => void
}) {
  const { t } = useI18n()
  const [targets] = useState(() => [...new Map(groups.map((group) => [group.id, group])).values()].map((group) => ({
    group,
    settings: group.id === draft.groupId ? draft.prefs : loadAudioSettings(draft.owner, group.id),
    requestKey: createRandomUuid(),
  })))
  const needsDropdowns = targets.some(({ settings }) => selectedWorkflow(draft.usable, settings.workflowId)?.fields.some((field) => field.dropdown_list_name))
  const dropdowns = useQuery({
    queryKey: ['image-generation-custom-dropdown-lists'],
    queryFn: () => getGenerationCustomDropdownLists(),
    enabled: canGenerate && needsDropdowns,
    staleTime: 60_000,
  })
  const [submitted, setSubmitted] = useState<BatchRow[] | null>(null)
  const [sending, setSending] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const run = useRef<{ stop: boolean } | null>(null)
  useEffect(() => () => { run.current = null }, [])

  const error = draft.workflows.error ?? draft.servers.error ?? (needsDropdowns ? dropdowns.error : null)
  const loading = draft.workflows.isPending || draft.servers.isPending || (needsDropdowns && dropdowns.isPending)
  const blocked = !canGenerate ? t({ ko: '생성 권한이 없어.', en: 'No permission to generate.' })
    : !targets.length || targets.some(({ group }) => group.is_inbox || group.project_id !== targets[0].group.project_id)
      ? t({ ko: '한 프로젝트에서 생성할 작업을 골라 줘.', en: 'Choose tasks from one project.' }) : null
  const noServers = draft.servers.isSuccess && !draft.servers.data.length

  const preview = (): BatchRow[] => {
    if (blocked || loading || error) return []
    const choices = new Map((dropdowns.data ?? []).map((entry) => [entry.name, entry]))
    return targets.map(({ group, settings, requestKey }) => {
      const workflow = selectedWorkflow(draft.usable, settings.workflowId)
      const fields = workflow ? resolveVisibleWorkflowFields(audioCustomFields(workflow.fields, workflow.roles), choices) : []
      const prefs: Record<string, string> = workflow ? workflowValues(settings, workflow.id) : {}
      const values = Object.fromEntries(fields.map((field) => [field.id, (isTextField(field) ? group.inputs[field.id] : prefs[field.id]) ?? defaultText(field)]))
      const current = draft.groupId === group.id
      const plan = current ? draft.plan : prepareAudioOrder(group.id, group.prompt, settings, workflow, fields, values, t)
      const issue = plan.problem ?? (noServers ? t({ ko: 'ComfyUI 서버가 없어.', en: 'No ComfyUI server.' })
        : current && !draft.ready ? t({ ko: '참조 음성과 설정을 확인해 줘.', en: 'Check references and settings.' }) : null)
      return {
        name: group.name,
        workflow: workflow?.name ?? '',
        input: plan.input && !issue ? { ...plan.input, request_key: requestKey } : null,
        error: issue,
      }
    })
  }
  const rows = submitted ?? preview()
  const pending = rows.filter((row) => row.input && !row.orderId)
  const count = pending.reduce((sum, row) => sum + (row.input?.count ?? 0), 0)
  const sent = rows.filter((row) => row.orderId).length
  const skipped = rows.filter((row) => !row.input).length
  const send = async () => {
    if (run.current || blocked || !count || draft.ordering) return
    const active = { stop: false }
    run.current = active
    const batch = rows.slice()
    setSubmitted(rows)
    try {
      for (const [index, row] of batch.entries()) {
        if (active.stop || run.current !== active) break
        if (!row.input || row.orderId) continue
        setSending(row.input.group_id)
        let order: AudioOrder
        try {
          order = await createAudioOrder(row.input)
        } catch (reason) {
          if (run.current !== active) return
          if (reason instanceof ApiRequestError && [401, 403, 429].includes(reason.status)) active.stop = true
          batch[index] = { ...row, error: getErrorMessage(reason, t({ ko: '주문 실패', en: 'Could not submit.' })) }
          setSubmitted(batch.slice())
          continue
        }
        if (run.current !== active) return
        batch[index] = { ...row, orderId: order.id, error: null }
        setSubmitted(batch.slice())
        onOrdered(order)
      }
    } finally {
      run.current = null
      setSending(null)
      setStopping(false)
    }
  }

  return (
    <Modal open size="md" title={t({ ko: '일괄 생성', en: 'Batch generation' })} onClose={() => { if (!run.current) onClose(rows.flatMap((row) => row.orderId && row.input ? [row.input.group_id] : [])) }}>
      <ModalBody>
        {blocked ? <ErrorState title={blocked} /> : !submitted && error ? (
          <ErrorState title={t({ ko: '생성 설정을 불러오지 못했어.', en: 'Could not load generation settings.' })} error={error} onRetry={() => {
            if (draft.workflows.isError) void draft.workflows.refetch()
            if (draft.servers.isError) void draft.servers.refetch()
            if (dropdowns.isError) void dropdowns.refetch()
          }} />
        ) : !submitted && loading ? <LoadingState /> : (
          <>
            <p className="mb-2 text-sm tabular-nums" role="status">
              {t({ ko: '작업 {all}개 · 접수 {sent}개 · 제외 {skipped}개', en: '{all} tasks · {sent} submitted · {skipped} excluded' }, { all: rows.length, sent, skipped })}
            </p>
            {rows.map((row, index) => (
              <ListRow key={targets[index].group.id}>
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="truncate font-medium" title={row.name}>{row.name}</span>
                  {row.input ? <>
                    <span className="line-clamp-2 break-words text-xs text-muted-foreground" title={row.input.text}>{row.input.text}</span>
                    <span className="break-words text-xs text-muted-foreground">{[row.workflow, row.input.seconds != null ? `${row.input.seconds}s` : '', row.input.server_tag ?? (row.input.server_id ? `#${row.input.server_id}` : '')].filter(Boolean).join(' · ')}</span>
                  </> : null}
                  {row.error ? <span className="break-words text-xs text-destructive">{row.error}</span> : null}
                </span>
                <span className="shrink-0 text-xs tabular-nums">
                  {row.orderId ? t({ ko: '접수됨', en: 'Submitted' })
                    : !row.input ? t({ ko: '제외', en: 'Excluded' })
                    : sending === row.input.group_id ? t({ ko: '보내는 중', en: 'Sending' }) : `× ${row.input.count}`}
                </span>
              </ListRow>
            ))}
          </>
        )}
      </ModalBody>
      <EditorFooter
        onSave={count > 0 && !blocked ? () => void send() : undefined}
        canSave={!draft.ordering && count > 0}
        saving={sending !== null}
        saveLabel={submitted ? t({ ko: '남은 후보 {count}개 생성', en: 'Generate remaining {count}' }, { count }) : t({ ko: '후보 {count}개 생성', en: 'Generate {count} candidates' }, { count })}
        cancel={!sending}
      >
        {sending ? (
          <Button size="sm" variant="secondary" disabled={stopping} onClick={() => { if (run.current) run.current.stop = true; setStopping(true) }}>
            {stopping ? t({ ko: '중단 중', en: 'Stopping' }) : t({ ko: '남은 주문 중단', en: 'Stop remaining' })}
          </Button>
        ) : null}
      </EditorFooter>
    </Modal>
  )
}

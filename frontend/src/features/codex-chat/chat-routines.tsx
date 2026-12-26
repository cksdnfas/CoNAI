import { useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import { useSearchParams } from 'react-router-dom'
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlarmClock, MessageSquare, Pause, Play, Plus, Rocket, SquarePen, Trash2 } from 'lucide-react'
import { CHAT_ROUTINE_LIMITS, type ChatPageData, type ChatRoutineCursor, type ChatRoutinePage, type ChatRoutineSummary } from '@conai/shared'
import { FieldTabs, FramedField } from '@/components/common/field-tabs'
import { ListPager } from '@/components/common/list-pager'
import { PageToolbar } from '@/components/common/page-toolbar'
import { ScheduleField, shortRunLabel, toDateTimeLocal, type ScheduleValue } from '@/components/common/schedule-field'
import { ScheduleRow } from '@/components/common/schedule-row'
import { Button } from '@/components/ui/button'
import { Chip } from '@/components/ui/chip'
import { useConfirm } from '@/components/ui/confirm-dialog'
import { CountSummary } from '@/components/ui/count-summary'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EmptyState } from '@/components/ui/empty-state'
import { ErrorState } from '@/components/ui/error-state'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { LoadingState } from '@/components/ui/loading-state'
import { Modal } from '@/components/ui/modal'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { resolveStreamFallbackInterval } from '@/features/runtime-events/runtime-event-fallback'
import { useRuntimeEventStream } from '@/features/runtime-events/use-runtime-event-stream'
import { useI18n, type TranslationInput } from '@/i18n'
import {
  AUTOMATION_SWITCH_QUERY_KEY, CHAT_ROUTINES_QUERY_KEY, createChatRoutine, deleteChatRoutine, getAutomationSwitch, getChatRoutine, listChatRoutinePage,
  refreshAutomationSwitch, runChatRoutine, setAutomationSwitch, setChatRoutineActive, updateChatRoutine, useAutomationSwitch,
  type ChatRoutineDetail, type ChatRoutineInput, type ChatRoutineTarget,
} from '@/lib/api-chat-routines'
import { CHAT_PROFILES_QUERY_KEY, listChatProfiles } from '@/lib/api-codex-chat'
import { COUNT_UNITS } from '@/lib/count-display'
import { getErrorMessage } from '@/lib/error-message'
import { ChatProfileAvatar } from './chat-profile-avatar'
import { ChatProfileSelect, ChatRoomFace, ChatRoomPicker } from './chat-room-picker'
import { scheduleChatDirectoryRefresh } from './chat-query-refresh'
import { ChatUnavailable } from './chat-unavailable'
import { useCodexChat } from './codex-chat-context'
import { useChatPage, useChatPageRegistration } from './chat-page-context'
import { pageAction, pageChoice, pageFreeText, pageNumber, pageObject, pageText } from './page-action-helpers'
import { useChatRoomPages, useChatRoomSummaries } from './use-chat-room-directory'

/**
 * Chat routines: wake a chat on a schedule (채팅 › 루틴, and 채팅 메뉴 › 루틴 for the open room).
 * Administrators make them; each runs as the account that saved it.
 */

type Translate = (input: TranslationInput, values?: Record<string, string | number>) => string

/** Active routines change on their own (runs finish in the background): `chat.routine.changed` refreshes the list; polling is the stream fallback. */
function useChatRoutines(cursor: ChatRoutineCursor | undefined, enabled: boolean, preview: boolean) {
  const { status: streamStatus } = useRuntimeEventStream()
  const accountId = useAuthStatusQuery().data?.accountId
  return useQuery({
    queryKey: [...CHAT_ROUTINES_QUERY_KEY, 'page', accountId, cursor, preview],
    queryFn: ({ signal }) => listChatRoutinePage(cursor, preview, signal),
    enabled, gcTime: 0, staleTime: 5_000,
    refetchInterval: (query) => resolveStreamFallbackInterval(streamStatus, query.state.data?.hasActive ? 10_000 : false),
  })
}

function statusLabel(routine: ChatRoutineSummary, t: Translate) {
  if (routine.status === 'active') return t({ ko: '활성', en: 'Active' })
  if (routine.status === 'error_stopped') return t({ ko: '오류로 중지', en: 'Stopped on errors' })
  if (routine.status === 'completed') return t({ ko: '완료', en: 'Done' })
  return t({ ko: '일시정지', en: 'Paused' })
}

function scheduleLabel(routine: ChatRoutineSummary, t: Translate, formatDate: (value: Date | string | number, options?: Intl.DateTimeFormatOptions) => string) {
  if (routine.scheduleType === 'once') return t({ ko: '1회 · {time}', en: 'Once · {time}' }, { time: routine.runAt ? shortRunLabel(routine.runAt, t, formatDate) : '-' })
  if (routine.scheduleType === 'interval') return t({ ko: '{count}분마다', en: 'Every {count} min' }, { count: routine.intervalMinutes ?? 0 })
  return t({ ko: '매일 {time}', en: 'Daily {time}' }, { time: routine.dailyTime ?? '' })
}

function lastResultLabel(routine: ChatRoutineSummary, t: Translate) {
  if (routine.running) return <span className="text-primary-text">{t({ ko: '실행 중', en: 'Running' })}</span>
  if (routine.lastResult === 'ok') return <span>{t({ ko: '최근 성공', en: 'Last ok' })}</span>
  if (routine.lastResult === 'skipped') return <span>{t({ ko: '최근 건너뜀', en: 'Last skipped' })}</span>
  if (routine.lastResult === 'failed') return <span className="text-destructive">{t({ ko: '최근 실패', en: 'Last failed' })}</span>
  return null
}

/** The rows of a routine list, with their actions. `onEdit` opens the editor. */
export function ChatRoutineRows({ routines, onEdit }: { routines: ChatRoutineSummary[]; onEdit: (id: number) => void }) {
  const { t, formatDate } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const confirm = useConfirm()
  const chat = useCodexChat()
  const myAccountId = useAuthStatusQuery().data?.accountId ?? null
  const profilesQuery = useQuery({ queryKey: CHAT_PROFILES_QUERY_KEY, queryFn: listChatProfiles, staleTime: 30_000, enabled: !!chat?.canUse })
  const threadsQuery = useChatRoomSummaries(routines.flatMap((routine) => routine.threadId === null || routine.accountId !== myAccountId ? [] : [routine.threadId]), !!chat?.canUse)
  const profilesById = useMemo(() => new Map((profilesQuery.data ?? []).map((profile) => [profile.id, profile])), [profilesQuery.data])
  const threadsById = useMemo(() => new Map((threadsQuery.data ?? []).map((thread) => [thread.id, thread])), [threadsQuery.data])
  const refresh = () => queryClient.invalidateQueries({ queryKey: CHAT_ROUTINES_QUERY_KEY })
  const onError = (error: unknown) => showSnackbar({ message: getErrorMessage(error, t({ ko: '처리하지 못했어.', en: 'Could not do that.' })), tone: 'error' })
  const action = useMutation({
    mutationFn: async ({ kind, routine }: { kind: 'pause' | 'resume' | 'run' | 'delete'; routine: ChatRoutineSummary }) => {
      if (kind === 'run') return runChatRoutine(routine.id)
      if (kind === 'delete') return deleteChatRoutine(routine.id)
      return setChatRoutineActive(routine.id, kind === 'resume')
    },
    onSuccess: (_data, { kind }) => {
      if (kind === 'delete') void scheduleChatDirectoryRefresh(queryClient)
      if (kind === 'run') showSnackbar({ message: t({ ko: '방을 깨웠어. 답이 끝나면 결과가 남아.', en: 'Woke the room. The outcome shows when it has answered.' }) })
      void refresh()
    },
    onError,
  })
  const remove = async (routine: ChatRoutineSummary) => {
    const confirmed = await confirm({
      title: t({ ko: '루틴 삭제', en: 'Delete routine' }),
      description: t({ ko: '「{name}」을 지울까? 이미 보낸 메시지와 전용 방은 남아.', en: 'Delete "{name}"? Messages already sent and its room stay.' }, { name: routine.name }),
      confirmLabel: t({ ko: '삭제', en: 'Delete' }),
      tone: 'destructive',
    })
    if (confirmed) action.mutate({ kind: 'delete', routine })
  }
  const openRoom = (threadId: number) => {
    chat?.selectThread(threadId)
    chat?.openPanel()
  }

  return (
    <div>
      {routines.map((routine) => {
        const roomId = chat?.canUse && routine.accountId === myAccountId ? routine.threadId : null
        const thread = roomId !== null ? threadsById.get(roomId) : undefined
        const dedicatedProfile = routine.target === 'dedicated' && routine.profileId !== null ? profilesById.get(routine.profileId) : undefined
        const roomProfile = routine.roomProfileId !== null ? profilesById.get(routine.roomProfileId) : undefined
        const reason = routine.status !== 'active' ? routine.stopReason : routine.lastResult === 'failed' ? routine.lastError : null
        const busy = action.isPending && action.variables?.routine.id === routine.id
        const isGroup = routine.roomKind === 'group'
        const roomName = routine.target === 'dedicated'
          ? t({ ko: '전용 방', en: 'Own room' })
          : routine.roomTitle?.trim() || roomProfile?.name || t({ ko: '채팅 {id}', en: 'Chat {id}' }, { id: routine.threadId ?? '-' })
        const who = routine.target === 'dedicated'
          ? routine.profileName ?? t({ ko: '없는 캐릭터', en: 'Missing character' })
          : isGroup ? null : roomProfile?.name ?? null
        // A dedicated room shows before its first run made it: the character's face stands in.
        const faceProfile = dedicatedProfile ?? roomProfile
        const face = thread
          ? <ChatRoomFace thread={thread} profilesById={profilesById} ringClassName="ring-background" />
          : faceProfile
            ? <ChatProfileAvatar name={faceProfile.name} profile={faceProfile} engine={faceProfile.engine} size="md" />
            : <span className="size-8 shrink-0 rounded-full bg-surface-highest" aria-hidden="true" />
        const runs = routine.maxRunCount !== null
          ? t({ ko: '{count} / {max}회', en: '{count} / {max} runs' }, { count: routine.runCount, max: routine.maxRunCount })
          : t({ ko: '{count}회', en: '{count} runs' }, { count: routine.runCount })
        return (
          <ScheduleRow
            key={routine.id}
            leading={<span className="flex shrink-0 pt-0.5">{face}</span>}
            status={routine.status === 'active' ? 'active' : routine.status === 'error_stopped' ? 'stopped' : 'idle'}
            statusLabel={statusLabel(routine, t)}
            name={routine.name}
            cadence={scheduleLabel(routine, t, formatDate)}
            nextRunAt={routine.nextRunAt}
            notice={reason}
            noticeTone={routine.status === 'error_stopped' || routine.lastResult === 'failed' ? 'destructive' : 'warning'}
            details={<>
              <span className="truncate">{roomName}</span>
              {isGroup ? <Chip size="sm" tone="muted">{t({ ko: '그룹 {count}', en: 'Group {count}' }, { count: thread?.member_profile_ids?.length ?? 0 })}</Chip> : null}
              {who ? <><span aria-hidden="true">·</span><span className="truncate">{who}</span></> : null}
              {isGroup && routine.chainLimit !== null ? <><span aria-hidden="true">·</span><span>{t({ ko: '이어 부르기 {count}', en: 'Chain {count}' }, { count: routine.chainLimit })}</span></> : null}
              {routine.accountName && routine.accountId !== myAccountId ? <><span aria-hidden="true">·</span><span>{routine.accountName}</span></> : null}
            </>}
            stats={<>
              <span>{runs}</span>
              {lastResultLabel(routine, t) ? <><span aria-hidden="true">·</span>{lastResultLabel(routine, t)}</> : null}
            </>}
            actions={<>
              {roomId !== null && <IconButton size="icon-sm" variant="ghost" onClick={() => openRoom(roomId)} label={t({ ko: '방 열기', en: 'Open room' })}><MessageSquare /></IconButton>}
              <IconButton size="icon-sm" variant="ghost" disabled={busy || routine.running} onClick={() => action.mutate({ kind: 'run', routine })} label={t({ ko: '지금 실행', en: 'Run now' })}><Rocket /></IconButton>
              <IconButton size="icon-sm" variant="ghost" disabled={busy || routine.running} onClick={() => onEdit(routine.id)} label={t({ ko: '루틴 수정', en: 'Edit routine' })}><SquarePen /></IconButton>
              {routine.status === 'active'
                ? <IconButton size="icon-sm" variant="ghost" disabled={busy} onClick={() => action.mutate({ kind: 'pause', routine })} label={t({ ko: '일시정지', en: 'Pause' })}><Pause /></IconButton>
                : <IconButton size="icon-sm" variant="ghost" disabled={busy} onClick={() => action.mutate({ kind: 'resume', routine })} label={t({ ko: '다시 켜기', en: 'Resume' })}><Play /></IconButton>}
              <IconButton size="icon-sm" variant="ghost" disabled={busy || routine.running} onClick={() => void remove(routine)} label={t({ ko: '루틴 삭제', en: 'Delete routine' })}><Trash2 /></IconButton>
            </>}
          />
        )
      })}
    </div>
  )
}

type Draft = {
  name: string
  target: ChatRoutineTarget
  profileId: string
  threadId: string
  message: string
  schedule: ScheduleValue
  chainLimit: number
  active: boolean
}

function draftOf(routine: ChatRoutineDetail | null, presetThreadId: number | null, presetProfileId: string): Draft {
  if (!routine) {
    return {
      name: '', target: presetThreadId !== null ? 'room' : 'dedicated', profileId: presetProfileId, threadId: presetThreadId !== null ? String(presetThreadId) : '', message: '',
      schedule: { type: 'daily', runAt: toDateTimeLocal(null), intervalMinutes: 60, dailyTime: '09:00', maxRuns: null },
      chainLimit: 3, active: true,
    }
  }
  return {
    name: routine.name, target: routine.target, profileId: routine.profileId !== null ? String(routine.profileId) : '',
    threadId: routine.target === 'room' && routine.threadId !== null ? String(routine.threadId) : '', message: routine.message,
    schedule: {
      type: routine.scheduleType, runAt: toDateTimeLocal(routine.runAt), intervalMinutes: routine.intervalMinutes ?? 60,
      dailyTime: routine.dailyTime ?? '09:00', maxRuns: routine.maxRunCount,
    },
    chainLimit: routine.chainLimit ?? 3, active: routine.status === 'active',
  }
}

/** Add or edit one routine. `presetThreadId` starts a new routine on that room (the chat menu). */
export function ChatRoutineEditor({ open, routine, presetThreadId = null, presetProfileId = '', onClose, onCreated }: {
  open: boolean
  routine: ChatRoutineDetail | null
  presetThreadId?: number | null
  presetProfileId?: string
  onClose: () => void
  onCreated?: () => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const [draft, setDraft] = useState<Draft>(() => draftOf(routine, presetThreadId, presetProfileId))
  const canUse = useCodexChat()?.canUse === true
  const [baseline, setBaseline] = useState(() => JSON.stringify(draft))
  useEffect(() => {
    if (!open) return
    const next = draftOf(routine, presetThreadId, presetProfileId)
    setDraft(next)
    setBaseline(JSON.stringify(next))
  }, [open, routine, presetThreadId, presetProfileId])
  const profilesQuery = useQuery({ queryKey: CHAT_PROFILES_QUERY_KEY, queryFn: listChatProfiles, staleTime: 30_000, enabled: open && canUse })
  const threadsQuery = useChatRoomSummaries(draft.threadId ? [Number(draft.threadId)] : [], open && canUse)
  const profiles = useMemo(() => profilesQuery.data ?? [], [profilesQuery.data])
  const profilesById = useMemo(() => new Map(profiles.map((profile) => [profile.id, profile])), [profiles])
  const threads = useMemo(() => threadsQuery.data ?? [], [threadsQuery.data])
  const pickedThread = threads.find((thread) => String(thread.id) === draft.threadId)
  const isGroup = draft.target === 'room' && (pickedThread?.kind ?? (routine?.threadId === Number(draft.threadId) ? routine.roomKind : null)) === 'group'
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }))

  const save = useMutation({
    mutationFn: () => {
      const { schedule } = draft
      const input: ChatRoutineInput = {
        name: draft.name,
        target: draft.target,
        profileId: draft.target === 'dedicated' && draft.profileId ? Number(draft.profileId) : null,
        threadId: draft.target === 'room' && draft.threadId ? Number(draft.threadId) : null,
        message: draft.message,
        scheduleType: schedule.type,
        runAt: schedule.type === 'once' && schedule.runAt ? new Date(schedule.runAt).toISOString() : null,
        intervalMinutes: schedule.type === 'interval' ? schedule.intervalMinutes : null,
        dailyTime: schedule.type === 'daily' ? schedule.dailyTime : null,
        maxRunCount: schedule.type !== 'once' ? schedule.maxRuns : null,
        chainLimit: isGroup ? draft.chainLimit : null,
        active: draft.active,
      }
      return routine ? updateChatRoutine(routine.id, input, routine.revision) : createChatRoutine(input)
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: CHAT_ROUTINES_QUERY_KEY })
      void scheduleChatDirectoryRefresh(queryClient)
      onClose()
      if (!routine) onCreated?.()
    },
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '루틴을 저장하지 못했어.', en: 'Could not save the routine.' })), tone: 'error' }),
  })
  const dirty = JSON.stringify(draft) !== baseline
  const scheduleReady = draft.schedule.type === 'once' ? Boolean(draft.schedule.runAt) : draft.schedule.type === 'daily' ? /^\d{2}:\d{2}$/.test(draft.schedule.dailyTime) : draft.schedule.intervalMinutes > 0
  const targetReady = draft.target === 'room' ? !!draft.threadId : profilesById.has(Number(draft.profileId)) || (!canUse && routine?.profileId === Number(draft.profileId))
  const canSave = !save.isPending && !!draft.name.trim() && !!draft.message.trim() && targetReady && scheduleReady && (dirty || !routine)
  const submit = (event?: SyntheticEvent) => {
    event?.preventDefault()
    if (canSave) save.mutate()
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={routine ? t({ ko: '루틴 수정', en: 'Edit routine' }) : t({ ko: '루틴 추가', en: 'Add routine' })}
      size="lg"
      dirty={dirty}
      onSave={canSave ? () => submit() : undefined}
    >
      <form className="space-y-5" onSubmit={submit}>
        <Field label={t({ ko: '이름', en: 'Name' })}>
          <Input variant="settings" value={draft.name} maxLength={CHAT_ROUTINE_LIMITS.name} onChange={(event) => set('name', event.target.value)} disabled={save.isPending} />
        </Field>
        <FramedField label={t({ ko: '보낼 곳', en: 'Send to' })}>
          {canUse ? <FieldTabs
            value={draft.target}
            onChange={(value) => set('target', value)}
            disabled={save.isPending}
            ariaLabel={t({ ko: '보낼 곳', en: 'Send to' })}
            items={[
              { value: 'dedicated', label: t({ ko: '전용 방', en: 'Own room' }) },
              { value: 'room', label: t({ ko: '고른 방', en: 'Picked room' }) },
            ]}
          /> : null}
          {!canUse ? <div className="p-3 text-sm">{routine?.profileName ?? routine?.roomTitle ?? t({ ko: '채팅이 꺼져 있어.', en: 'Chat is turned off.' })}</div>
            : draft.target === 'room'
              ? <ChatRoomPicker profilesById={profilesById} value={draft.threadId} onChange={(value) => set('threadId', value)} disabled={save.isPending} />
              : profilesQuery.isError
                ? <ErrorState size="compact" title={t({ ko: '캐릭터를 불러오지 못했어.', en: 'Could not load characters.' })} onRetry={() => void profilesQuery.refetch()} isRetrying={profilesQuery.isFetching} />
                : <ChatProfileSelect profiles={profiles} value={draft.profileId} onChange={(value) => set('profileId', value)} disabled={save.isPending || profilesQuery.isPending} />}
        </FramedField>
        <Field label={t({ ko: '지시', en: 'Instruction' })}>
          <Textarea variant="settings" rows={5} value={draft.message} maxLength={CHAT_ROUTINE_LIMITS.message} onChange={(event) => set('message', event.target.value)} disabled={save.isPending} />
        </Field>
        <ScheduleField
          value={draft.schedule}
          minIntervalMinutes={CHAT_ROUTINE_LIMITS.minIntervalMinutes}
          disabled={save.isPending}
          onChange={(patch) => setDraft((current) => ({ ...current, schedule: { ...current.schedule, ...patch } }))}
        />
        {isGroup ? (
          <Field label={t({ ko: '이어 부르기', en: 'Chain' })} className="md:w-1/2">
            <NumberStepperInput variant="settings" min={0} max={CHAT_ROUTINE_LIMITS.chain} value={draft.chainLimit} onValueCommit={(value) => set('chainLimit', Math.max(0, Number(value) || 0))} disabled={save.isPending} />
          </Field>
        ) : null}
        <div className="border-t border-line">
          <SettingsSwitchRow label={t({ ko: '활성', en: 'Active' })} checked={draft.active} disabled={save.isPending} onCheckedChange={(checked) => set('active', checked)} />
        </div>
        <EditorFooter saveSubmit canSave={canSave} saving={save.isPending} saveLabel={routine ? t({ ko: '저장', en: 'Save' }) : t({ ko: '추가', en: 'Add' })} />
      </form>
    </Modal>
  )
}

/** The stop-everything switch (chat routines and workflow schedules). */
function AutomationSwitchControl() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const query = useAutomationSwitch(useRuntimeEventStream().isLive)
  const mutation = useMutation({
    mutationFn: setAutomationSwitch,
    onSuccess: () => refreshAutomationSwitch(queryClient),
    onError: (error) => showSnackbar({ message: getErrorMessage(error, t({ ko: '바꾸지 못했어.', en: 'Could not change it.' })), tone: 'error' }),
  })
  return (
    <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground md:min-h-8">
      {t({ ko: '전체 멈춤', en: 'Stop all' })}
      <Switch size="sm" checked={query.data?.paused === true} disabled={!query.data || mutation.isPending} onCheckedChange={(checked) => mutation.mutate(checked)} aria-label={t({ ko: '루틴과 자동 실행 전체 멈춤', en: 'Stop every routine and autorun' })} />
    </label>
  )
}

function linkId(params: URLSearchParams, key: string) {
  const values = params.getAll(key)
  return values.length === 1 && /^[1-9]\d*$/.test(values[0]) && Number.isSafeInteger(Number(values[0])) ? Number(values[0]) : null
}

/**
 * The routines that wake chats at set times: the workspace's 루틴. `active` is whether this
 * list owns the page snapshot for a connected chat.
 */
export function ChatSettingsRoutines({ active = true }: { active?: boolean }) {
  const { t } = useI18n()
  const heading = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState<ChatRoutineCursor>()
  const page = useChatPage()
  const canUse = useCodexChat()?.canUse === true
  const query = useChatRoutines(cursor, active, canUse && page?.enabled === true)
  const list = query.isSuccess ? query.data : undefined
  const routines = list?.items ?? []
  const changePage = (next?: ChatRoutineCursor) => {
    heading.current?.focus()
    heading.current?.scrollIntoView({ block: 'start' })
    setCursor(next)
  }
  const move = (direction: 'previous' | 'next') => {
    if (direction === 'next' && list?.nextAfter) changePage({ after: list.nextAfter })
    else if (direction === 'previous' && list?.previousBefore) changePage({ before: list.previousBefore })
    else throw new Error('이동할 루틴 목록이 없어.')
  }
  const showCreated = () => {
    if (list && (list.nextAfter || list.items.length >= 50)) changePage({ before: Number.MAX_SAFE_INTEGER })
  }
  // A deletion can empty the last page, including when another tab did it.
  useEffect(() => {
    if (cursor && list && !list.items.length) setCursor(undefined)
  }, [cursor, list])
  const [params, setParams] = useSearchParams()
  const [editor, setEditor] = useState<{ id: number | null; profileId?: string } | null>(null)
  const editId = editor?.id
  const accountId = useAuthStatusQuery().data?.accountId
  // A single snapshot per opening. List events must never replace an editor's draft.
  const detail = useQuery({
    queryKey: ['chat-routine-editor', accountId, editId],
    queryFn: editId != null ? ({ signal }) => getChatRoutine(editId, signal) : skipToken,
    gcTime: 0, staleTime: 'static', retry: false,
  })
  // Consume a link once so a background refresh cannot replace an in-progress draft.
  useEffect(() => {
    if (editor || (!params.has('routine') && (!params.has('newProfile') || !canUse))) return
    const id = linkId(params, 'routine')
    const profileId = linkId(params, 'newProfile')
    if (id) setEditor({ id })
    else if (!params.has('routine') && profileId) setEditor({ id: null, profileId: String(profileId) })
    const next = new URLSearchParams(params)
    next.delete('routine')
    next.delete('newProfile')
    setParams(next, { replace: true })
  }, [params, setParams, editor, canUse])
  useRoutinesChatPage(active && canUse && page?.actionsWanted ? list : undefined, move, showCreated)
  const createButton = <Button size="sm" className="max-md:min-h-11" onClick={() => setEditor({ id: null })}><Plus />{t({ ko: '루틴 추가', en: 'Add routine' })}</Button>
  const title = t({ ko: '루틴', en: 'Routines' })
  return (
    <div ref={heading} tabIndex={-1} role="region" aria-label={title} className="scroll-mt-36" data-settings-group="routines" data-setting-id="chat.routines">
      <PageToolbar
        title={title}
        start={list ? <CountSummary aria-live="polite" status="known" total={list.total} unit={COUNT_UNITS.items} /> : null}
        actions={<div className="flex items-center gap-3"><AutomationSwitchControl />{canUse && routines.length > 0 && createButton}</div>}
      />
      {(query.isPending || (cursor && list && !routines.length)) && <LoadingState variant="inline" />}
      {query.isError && <ErrorState title={t({ ko: '루틴 목록을 불러오지 못했어.', en: 'Could not load routines.' })} error={query.error} onRetry={() => void query.refetch()} isRetrying={query.isFetching} />}
      {query.isError && cursor && <Button variant="ghost" onClick={() => changePage()}>{t({ ko: '첫 페이지', en: 'First page' })}</Button>}
      {!canUse && query.isSuccess && <ChatUnavailable compact={routines.length > 0} />}
      {canUse && !cursor && list?.total === 0 && <EmptyState icon={AlarmClock} title={t({ ko: '아직 루틴이 없어', en: 'No routines yet' })} action={createButton} />}
      {list && routines.length > 0 && <div className="border-t border-line">
        <ChatRoutineRows routines={routines} onEdit={(id) => setEditor({ id })} />
        <ListPager className="max-sm:[&_button]:min-h-11" rangeLabel={t({ ko: '이 페이지 {count}개', en: 'Showing {count}' }, { count: routines.length })}
          hasPrevious={list.previousBefore !== null} hasNext={list.nextAfter !== null} onPrevious={() => move('previous')} onNext={() => move('next')} />
      </div>}
      {editor && (editor.id !== null && !detail.data
        ? <Modal open size="lg" title={t({ ko: '루틴 수정', en: 'Edit routine' })} onClose={() => setEditor(null)}>
          {detail.isError
            ? <ErrorState title={t({ ko: '루틴을 불러오지 못했어.', en: 'Could not load the routine.' })} error={detail.error} onRetry={() => void detail.refetch()} isRetrying={detail.isFetching} />
            : <LoadingState />}
        </Modal>
        : <ChatRoutineEditor open routine={detail.data ?? null} presetProfileId={editor.profileId} onClose={() => setEditor(null)} onCreated={showCreated} />)}
    </div>
  )
}

/** The routine fields a chat may pass; omitted ones keep the routine's (or a new routine's) value. */
function routineInput(args: Record<string, ChatPageData>, base: ChatRoutineDetail | null): ChatRoutineInput {
  const pick = <T,>(key: string, fallback: T): T => (args[key] === undefined ? fallback : args[key] as T)
  const target = pick<ChatRoutineTarget>('target', base?.target ?? 'dedicated')
  const scheduleType = pick('scheduleType', base?.scheduleType ?? 'daily')
  const rawRunAt = pick<string | null>('runAt', base?.runAt ?? null)
  const runAt = scheduleType === 'once' && rawRunAt ? new Date(rawRunAt) : null
  if (runAt && Number.isNaN(runAt.getTime())) throw new Error('runAt 날짜를 읽지 못했어.')
  if (scheduleType === 'once' && !runAt) throw new Error('1회 루틴은 runAt이 필요해.')
  const dailyTime = pick<string | null>('dailyTime', base?.dailyTime ?? '09:00')
  if (scheduleType === 'daily' && !/^\d{2}:\d{2}$/.test(dailyTime ?? '')) throw new Error('dailyTime은 HH:MM이어야 해.')
  const input: ChatRoutineInput = {
    name: pick('name', base?.name ?? '').trim(),
    target,
    profileId: target === 'dedicated' ? pick<number | null>('profileId', base?.profileId ?? null) : null,
    threadId: target === 'room' ? pick<number | null>('threadId', base?.target === 'room' ? base.threadId : null) : null,
    message: pick('message', base?.message ?? ''),
    scheduleType,
    runAt: runAt ? runAt.toISOString() : null,
    intervalMinutes: scheduleType === 'interval' ? pick<number>('intervalMinutes', base?.intervalMinutes ?? 60) : null,
    dailyTime: scheduleType === 'daily' ? dailyTime : null,
    maxRunCount: scheduleType !== 'once' ? (pick<number>('maxRunCount', base?.maxRunCount ?? 0) || null) : null,
    chainLimit: target === 'room' ? pick<number | null>('chainLimit', base?.chainLimit ?? null) : null,
    active: pick('active', base ? base.status === 'active' : true),
  }
  if (!input.name || !input.message.trim()) throw new Error('루틴 이름과 보낼 메시지가 필요해.')
  if (target === 'dedicated' ? !input.profileId : !input.threadId) throw new Error(target === 'dedicated' ? '전용 방 루틴은 캐릭터(profileId)가 필요해.' : '고른 방 루틴은 방(threadId)이 필요해.')
  return input
}

/** The routines screen for a connected chat: the routines, the rooms and characters they can wake, and review cards for every change. */
function useRoutinesChatPage(list: ChatRoutinePage | undefined, move: (direction: 'previous' | 'next') => void, showCreated: () => void) {
  const active = list !== undefined
  const routines = list?.items ?? []
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const profiles = useQuery({ queryKey: CHAT_PROFILES_QUERY_KEY, queryFn: listChatProfiles, staleTime: 30_000, enabled: active }).data ?? []
  const { rooms, data: roomPages, hasNextPage, isFetching, isError, fetchNextPage } = useChatRoomPages({ archive: 'active', limit: 100 }, active)
  const loadedPages = roomPages?.pages.length ?? 0
  useEffect(() => {
    if (active && loadedPages < 2 && hasNextPage && !isFetching && !isError) void fetchNextPage()
  }, [active, loadedPages, hasNextPage, isFetching, isError, fetchNextPage])
  const threads = rooms.slice(0, 200)
  const paused = useQuery({ queryKey: AUTOMATION_SWITCH_QUERY_KEY, queryFn: getAutomationSwitch, staleTime: 10_000 }).data?.paused ?? null
  const clip = (text: string | null, max = 120) => (text && text.length > max ? `${text.slice(0, max)}…` : text)
  // Lists sit at the top of data: a long one shows as a count until read_page_data reads it.
  const data: Record<string, ChatPageData> = active ? {
    automationPaused: paused,
    routinePage: {
      total: list.total, firstId: routines[0]?.id ?? null, lastId: routines.at(-1)?.id ?? null,
      hasPrevious: list.previousBefore !== null, hasMore: list.nextAfter !== null,
    },
    routines: routines.map((routine) => ({
      id: routine.id, name: routine.name, status: routine.status, ...(routine.running ? { running: true } : {}), target: routine.target,
      ...(routine.target === 'dedicated' ? { profileId: routine.profileId, profile: routine.profileName } : { threadId: routine.threadId, room: routine.roomTitle }),
      messagePreview: routine.messagePreview ? clip(pageFreeText(routine.messagePreview)) : null, scheduleType: routine.scheduleType,
      ...(routine.scheduleType === 'once' ? { runAt: routine.runAt } : routine.scheduleType === 'interval' ? { intervalMinutes: routine.intervalMinutes } : { dailyTime: routine.dailyTime }),
      runs: routine.maxRunCount ? `${routine.runCount}/${routine.maxRunCount}` : routine.runCount, ...(routine.chainLimit !== null ? { chainLimit: routine.chainLimit } : {}),
      nextRunAt: routine.nextRunAt, lastResult: routine.lastResult, ...(routine.stopReason || routine.lastError ? { problem: clip(routine.stopReason ?? routine.lastError) } : {}),
    })),
    characters: profiles.map((profile) => ({ id: profile.id, name: profile.name })),
    rooms: threads.map((thread) => ({ id: thread.id, title: thread.title, ...(thread.kind === 'group' ? { group: true } : {}) })),
  } : {}
  useChatPageRegistration(active ? {
    kind: 'settings', title: t({ ko: '채팅 · 루틴', en: 'Chat · Routines' }), resourceId: 'chat-routines', priority: 5, fields: [], data,
    localRevision: routines.map(routine => `${routine.updatedAt}/${routine.messageHash}`).join('|'),
    actions: [
      pageAction('settings.routine_page', t({ ko: '루틴 목록 이동', en: 'Browse routines' }), t({
        ko: 'routinePage의 hasPrevious 또는 hasMore를 확인하고 이전·다음 50개를 열어.',
        en: 'Check routinePage.hasPrevious or hasMore and open the previous or next 50 routines.',
      }), pageObject({ direction: pageChoice(['previous', 'next']) }, ['direction'])),
      pageAction('settings.routine', t({ ko: '루틴 만들기·바꾸기', en: 'Make or change a routine' }), t({
        ko: '정해진 때 방을 깨워 message를 보내(저장한 계정으로). save: id 있으면 넘긴 것만 수정, 없으면 추가. target dedicated=캐릭터(profileId) 전용 방, room=고른 방(threadId). once는 runAt(ISO), interval은 intervalMinutes, daily는 dailyTime(HH:MM). maxRunCount 0=무제한. pause/resume/run(지금 한 번)/delete는 id만.',
        en: 'Wakes a room at set times with message (as the saving account). save: with id edits what is passed, without adds. target dedicated = own room of a character (profileId), room = a picked room (threadId). once: runAt (ISO), interval: intervalMinutes, daily: dailyTime (HH:MM). maxRunCount 0 = no limit. pause/resume/run (once now)/delete need only id.',
      }), pageObject({
        operation: pageChoice(['save', 'pause', 'resume', 'run', 'delete']), id: pageNumber(1, Number.MAX_SAFE_INTEGER, true),
        name: pageText(CHAT_ROUTINE_LIMITS.name), target: pageChoice(['dedicated', 'room']), profileId: pageNumber(0, Number.MAX_SAFE_INTEGER, true),
        threadId: pageNumber(0, Number.MAX_SAFE_INTEGER, true), message: pageText(CHAT_ROUTINE_LIMITS.message),
        scheduleType: pageChoice(['once', 'interval', 'daily']), runAt: pageText(40), intervalMinutes: pageNumber(CHAT_ROUTINE_LIMITS.minIntervalMinutes, 100_000, true),
        dailyTime: pageText(5), maxRunCount: pageNumber(0, 1_000_000, true), chainLimit: pageNumber(0, CHAT_ROUTINE_LIMITS.chain, true), active: { type: 'boolean' },
      }, ['operation']), 'save'),
      pageAction('settings.automation_switch', t({ ko: '자동화 전체 멈춤', en: 'Stop all automation' }), t({ ko: '모든 채팅 루틴과 워크플로 예약을 멈추거나(paused true) 다시 돌려.', en: 'Pause (paused true) or resume every chat routine and workflow schedule.' }), pageObject({ paused: { type: 'boolean' } }, ['paused']), 'save'),
    ],
    apply: () => {},
    applyAction: async (id, args, assertCurrent, nativeRevision, signal) => {
      assertCurrent()
      if (id === 'settings.routine_page') return move(args.direction === 'previous' ? 'previous' : 'next')
      if (id === 'settings.automation_switch') {
        // Sent as given: the server refuses anything but an explicit true or false.
        await setAutomationSwitch(args.paused as boolean)
        await refreshAutomationSwitch(queryClient)
        return
      }
      if (id !== 'settings.routine') throw new Error('이 화면에 없는 작업이야.')
      const routineId = args.id
      if (routineId !== undefined && (typeof routineId !== 'number' || !Number.isSafeInteger(routineId) || routineId <= 0 || !nativeRevision)) {
        throw new Error('루틴 번호와 검토한 버전을 확인할 수 없어. 다시 읽고 새로 제안해 줘.')
      }
      if (args.operation === 'save') {
        // 0 stands for "none" in the id choices (an empty list cannot be a choice).
        const values = Object.fromEntries(Object.entries(args).filter(([key, value]) => key !== 'operation' && key !== 'id' && !((key === 'profileId' || key === 'threadId') && value === 0)))
        if (routineId === undefined) {
          await createChatRoutine(routineInput(values, null))
          showCreated()
        } else {
          const detail = await getChatRoutine(routineId, signal)
          assertCurrent()
          if (detail.revision !== nativeRevision) throw new Error('검토한 루틴이 바뀌었어. 다시 읽고 새로 제안해 줘.')
          await updateChatRoutine(routineId, routineInput(values, detail), nativeRevision)
        }
      } else {
        if (routineId === undefined) throw new Error('루틴 id가 필요해.')
        if (args.operation === 'run') await runChatRoutine(routineId, nativeRevision)
        else if (args.operation === 'delete') await deleteChatRoutine(routineId, nativeRevision)
        else if (args.operation === 'pause' || args.operation === 'resume') await setChatRoutineActive(routineId, args.operation === 'resume', nativeRevision)
        else throw new Error('이 화면에 없는 작업이야.')
      }
      if (args.operation === 'save' || args.operation === 'delete') void scheduleChatDirectoryRefresh(queryClient)
      await queryClient.invalidateQueries({ queryKey: CHAT_ROUTINES_QUERY_KEY })
    },
  } : null, { preserveOnSearchChange: true })
}

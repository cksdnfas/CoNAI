import { useEffect, useState, type FormEvent } from 'react'
import { useQuery } from '@tanstack/react-query'
import { CheckCheck, CircleMinus, Clock, Link2, Link2Off, List, Pencil } from 'lucide-react'
import { TextTabs, type TextTabItem } from '@/components/common/text-tabs'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { EditorFooter } from '@/components/ui/editor-footer'
import { EmptyState } from '@/components/ui/empty-state'
import { Field } from '@/components/ui/field'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { LoadingState } from '@/components/ui/loading-state'
import { Modal, ModalBody, ModalFooter } from '@/components/ui/modal'
import { Select } from '@/components/ui/select'
import { SettingsSwitchRow } from '@/components/ui/settings-switch-row'
import { Textarea } from '@/components/ui/textarea'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import {
  AUDIO_QUERY_KEY,
  audioDeletionPlan,
  audioProjectCleanupPlan,
  createAudioComment,
  createAudioProject,
  deleteAudioComment,
  deleteAudioGroupCandidates,
  deleteAudioProjectUnselectedCandidates,
  listAudioCandidates,
  listAudioComments,
  listAudioGroups,
  restoreAudioCandidateIds,
  restoreAudioCandidates,
  setAudioCommentStatus,
  updateAudioComment,
  updateAudioGroup,
  updateAudioProject,
  type AudioComment,
  type AudioCommentStatus,
  type AudioFolder,
  type AudioGroup,
  type AudioProject,
} from '@/lib/api-audio'
import { getErrorMessage } from '@/lib/error-message'
import { cn } from '@/lib/utils'
import { autoAudioLabel, followsAudioName } from './audio-naming'

/* ------------------------------------------------------------------------------------------------ project */

export function AudioProjectDialog({ open, project, onClose, onSaved }: {
  open: boolean
  project: AudioProject | null
  onClose: () => void
  onSaved: (project: AudioProject) => void
}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setName(project?.name ?? '')
    setDescription(project?.description ?? '')
  }, [open, project])

  const dirty = open && (name !== (project?.name ?? '') || description !== (project?.description ?? ''))
  const canSave = !busy && name.trim().length > 0 && (dirty || !project)

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!canSave) return
    setBusy(true)
    try {
      onSaved(project ? await updateAudioProject(project.id, { name, description }) : await createAudioProject({ name, description }))
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal open={open} title={project ? t({ ko: '프로젝트 수정', en: 'Edit project' }) : t({ ko: '새 프로젝트', en: 'New project' })} onClose={() => { if (!busy) onClose() }} size="md" dirty={dirty} onSave={canSave ? () => void submit() : undefined}>
      <form onSubmit={(event) => void submit(event)}>
        <ModalBody>
          <Field label={t({ ko: '이름', en: 'Name' })}><Input variant="settings" autoFocus value={name} maxLength={120} onChange={(event) => setName(event.target.value)} /></Field>
          <Field label={t({ ko: '설명', en: 'Description' })}><Textarea variant="settings" rows={2} value={description} onChange={(event) => setDescription(event.target.value)} /></Field>
        </ModalBody>
        <EditorFooter saveSubmit canSave={canSave} saving={busy} />
      </form>
    </Modal>
  )
}

/* ------------------------------------------------------------------------------------------------ effect */

/**
 * Edit an effect (an audio group): name, folder (그룹), description, representative prompt and file name. The file
 * name follows the name (`이름_[00]`) until it is typed over; the link button ties it back. 받은 파일 only has a name.
 */
export function AudioGroupDialog({ open, group, folders, takenLabels, onClose, onSaved, onDelete }: {
  open: boolean
  group: AudioGroup | null
  /** Folders of the effect's project. */
  folders: AudioFolder[]
  /** Loaded sibling labels for the preview; save checks all matching labels on the server. */
  takenLabels: Array<string | null>
  onClose: () => void
  onSaved: (group: AudioGroup) => void
  onDelete: () => void
}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [name, setName] = useState('')
  const [label, setLabel] = useState('')
  const [follows, setFollows] = useState(true)
  const [description, setDescription] = useState('')
  const [prompt, setPrompt] = useState('')
  const [folderId, setFolderId] = useState('')
  const [busy, setBusy] = useState(false)
  /** The fields as the dialog opened (null until the opened values have rendered), to tell unsaved edits. */
  const [openedSnapshot, setOpenedSnapshot] = useState<string | null>(null)
  useEffect(() => {
    if (!open || !group) return
    setName(group.name)
    setLabel(group.label ?? '')
    setFollows(group.label ? followsAudioName(group.label, group.name) : true)
    setDescription(group.description)
    setPrompt(group.prompt)
    setFolderId(group.folder_id ?? '')
    setOpenedSnapshot(null)
  }, [open, group])
  const inbox = group?.is_inbox === true
  const effectiveLabel = follows ? autoAudioLabel(name, takenLabels) : label
  const snapshot = JSON.stringify([name, effectiveLabel, description, prompt, folderId])
  useEffect(() => {
    if (open && group && openedSnapshot === null) setOpenedSnapshot(snapshot)
  }, [group, open, openedSnapshot, snapshot])
  const dirty = open && openedSnapshot !== null && snapshot !== openedSnapshot
  const canSave = !busy && name.trim().length > 0 && (inbox || effectiveLabel.trim().length > 0) && dirty

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!group || !canSave) return
    setBusy(true)
    try {
      const conflicts = !inbox && follows && effectiveLabel !== group.label
        ? await listAudioGroups(group.project_id, { search: autoAudioLabel(name).replace(/_\[00\]$/, '') }) : []
      const savedLabel = follows && effectiveLabel !== group.label ? autoAudioLabel(name, conflicts.filter((entry) => entry.id !== group.id).map((entry) => entry.label)) : effectiveLabel
      onSaved(await updateAudioGroup(group.id, inbox ? { name } : { name, label: savedLabel, description, prompt, folder_id: folderId || null }))
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} title={inbox ? t({ ko: '받은 파일', en: 'Inbox' }) : t({ ko: '작업 수정', en: 'Edit task' })} onClose={() => { if (!busy) onClose() }} size="md" dirty={dirty} onSave={canSave ? () => void submit() : undefined}>
      <form onSubmit={(event) => void submit(event)}>
        <ModalBody>
          <Field label={t({ ko: '이름', en: 'Name' })}><Input variant="settings" autoFocus value={name} maxLength={120} onChange={(event) => setName(event.target.value)} /></Field>
          {!inbox ? (
            <>
              <Field label={t({ ko: '그룹', en: 'Group' })}>
                <Select variant="settings" value={folderId} onChange={(event) => setFolderId(event.target.value)}>
                  <option value="">{t({ ko: '없음', en: 'None' })}</option>
                  {folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
                </Select>
              </Field>
              <Field label={t({ ko: '설명', en: 'Description' })}><Textarea variant="settings" rows={2} value={description} maxLength={4000} onChange={(event) => setDescription(event.target.value)} /></Field>
              <Field label={t({ ko: '대표 프롬프트', en: 'Representative prompt' })}><Textarea variant="settings" rows={3} value={prompt} maxLength={8000} onChange={(event) => setPrompt(event.target.value)} /></Field>
              <Field label={t({ ko: '파일명', en: 'File name' })} info={t({ ko: '채택본을 내보낼 때의 파일 이름. [00]은 번호 자리야.', en: 'File name of exported takes. [00] is the number slot.' })}>
                <div className="flex items-center gap-1">
                  <Input
                    variant="settings"
                    mono
                    value={effectiveLabel}
                    maxLength={120}
                    onChange={(event) => {
                      setFollows(false)
                      setLabel(event.target.value)
                    }}
                  />
                  <IconButton
                    variant="ghost"
                    size="icon-sm"
                    active={follows}
                    label={follows ? t({ ko: '이름을 따라가는 중', en: 'Following the name' }) : t({ ko: '이름 따라가기', en: 'Follow the name' })}
                    onClick={() => {
                      if (follows) setLabel(effectiveLabel)
                      setFollows(!follows)
                    }}
                  >
                    {follows ? <Link2 /> : <Link2Off />}
                  </IconButton>
                </div>
              </Field>
            </>
          ) : null}
        </ModalBody>
        <EditorFooter
          onDelete={group && !inbox ? onDelete : undefined}
          deleteLabel={t({ ko: '작업 삭제', en: 'Delete task' })}
          saveSubmit
          canSave={canSave}
          saving={busy}
        />
      </form>
    </Modal>
  )
}

/* ------------------------------------------------------------------------------------------------ comments */

const COMMENT_PAGE = 20

export function AudioCommentsDialog({ open, inline = false, group, canEdit, canDelete, onClose, onChanged }: {
  open: boolean
  inline?: boolean
  group: AudioGroup
  canEdit: boolean
  canDelete: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const { t, formatDateTime } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [status, setStatus] = useState<AudioCommentStatus | 'all'>('pending')
  const [offset, setOffset] = useState(0)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null)
  const query = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'comments', group.id, status, offset],
    queryFn: () => listAudioComments(group.id, status === 'all' ? null : status, offset, COMMENT_PAGE + 1),
    enabled: open,
  })
  const items = (query.data ?? []).slice(0, COMMENT_PAGE)
  const hasMore = (query.data?.length ?? 0) > COMMENT_PAGE
  useEffect(() => { setOffset(0) }, [status, group.id])

  const [saving, setSaving] = useState(false)
  const run = async (work: () => Promise<unknown>) => {
    if (saving) return
    setSaving(true)
    try {
      await work()
      await query.refetch()
      onChanged()
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
      await query.refetch()
    } finally { setSaving(false) }
  }
  const send = () => {
    const text = draft.trim()
    if (!text) return
    void run(async () => {
      await createAudioComment(group.id, text)
      setDraft((value) => value.trim() === text ? '' : value)
    })
  }
  const saveEditing = (comment: AudioComment) => {
    if (!editing) return
    const text = editing.text.trim()
    setEditing(null)
    if (text && text !== comment.text) void run(() => updateAudioComment(group.id, comment.id, text))
  }
  const tabs: Array<TextTabItem<AudioCommentStatus | 'all'>> = [{ value: 'pending', label: t({ ko: '대기', en: 'Pending' }), icon: Clock }, { value: 'completed', label: t({ ko: '완료', en: 'Completed' }), icon: CheckCheck }, { value: 'all', label: t({ ko: '전체', en: 'All' }), icon: List }]

  const content = (
    <>
      <ModalBody spacing="sm">
        <TextTabs value={status} items={tabs} onChange={setStatus} />
        {query.isPending ? <LoadingState /> : query.error ? <p role="alert" className="text-sm text-destructive">{query.error.message}</p> : !items.length ? <EmptyState size="compact" title={t({ ko: '코멘트가 없어', en: 'No comments' })} /> : null}
        <ul className="divide-y divide-line">
          {items.map((comment) => (
            <li key={comment.id} className="flex items-start gap-3 py-3">
              <Checkbox
                aria-label={t({ ko: '완료', en: 'Done' })}
                className="mt-0.5"
                disabled={!canEdit}
                checked={comment.status === 'completed'}
                onCheckedChange={(checked) => void run(() => setAudioCommentStatus(group.id, comment, checked === true ? 'completed' : 'pending'))}
              />
              <div className="min-w-0 flex-1 space-y-1">
                {editing?.id === comment.id ? (
                  <div className="space-y-2">
                    <Textarea
                      variant="settings"
                      autoFocus
                      rows={2}
                      value={editing.text}
                      onChange={(event) => setEditing({ id: comment.id, text: event.target.value })}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                          event.preventDefault()
                          saveEditing(comment)
                        }
                        if (event.key === 'Escape') setEditing(null)
                      }}
                    />
                    <div className="flex justify-end gap-2">
                      <Button type="button" variant="ghost" size="xs" onClick={() => setEditing(null)}>{t({ ko: '취소', en: 'Cancel' })}</Button>
                      <Button type="button" variant="default" size="xs" onClick={() => saveEditing(comment)}>{t({ ko: '저장', en: 'Save' })}</Button>
                    </div>
                  </div>
                ) : (
                  <p className={cn('text-sm whitespace-pre-wrap break-words', comment.status === 'completed' && 'text-muted-foreground')}>{comment.text}</p>
                )}
                <p className="text-2xs text-muted-foreground">
                  {formatDateTime(comment.created_at)}
                  {comment.completion_note ? ` · ${comment.completion_note}` : ''}
                </p>
              </div>
              {canEdit ? (
                <div className="flex shrink-0 gap-0.5">
                  <IconButton variant="ghost" size="icon-xs" label={t({ ko: '수정', en: 'Edit' })} onClick={() => setEditing({ id: comment.id, text: comment.text })}><Pencil /></IconButton>
                  {canDelete ? <Button variant="destructive-ghost" size="xs" onClick={() => void run(() => deleteAudioComment(group.id, comment.id))}>{t({ ko: '삭제', en: 'Delete' })}</Button> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
        {offset > 0 || hasMore ? (
          <div className="flex justify-end gap-1">
            <Button variant="ghost" size="xs" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - COMMENT_PAGE))}>{t({ ko: '이전', en: 'Previous' })}</Button>
            <Button variant="ghost" size="xs" disabled={!hasMore} onClick={() => setOffset(offset + COMMENT_PAGE)}>{t({ ko: '다음', en: 'Next' })}</Button>
          </div>
        ) : null}
      </ModalBody>
      {canEdit ? (
        <ModalFooter>
          <Textarea
            variant="settings"
            rows={2}
            className="flex-1"
            placeholder={t({ ko: '코멘트', en: 'Comment' })}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault()
                send()
              }
            }}
          />
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t({ ko: '닫기', en: 'Close' })}</Button>
          <Button type="button" size="sm" variant="default" disabled={saving || !draft.trim()} onClick={send}>{t({ ko: '남기기', en: 'Post' })}</Button>
        </ModalFooter>
      ) : null}
    </>
  )
  if (inline) return content
  return (
    <Modal open={open} title={t({ ko: '{name} 코멘트', en: '{name} comments' }, { name: group.name })} onClose={onClose} size="md" height="medium">
      {content}
    </Modal>
  )
}

/* ------------------------------------------------------------------------------------------------ cleanup */

export function AudioCleanupDialog({ open, group, onClose, onDone, onRestored }: { open: boolean; group: AudioGroup; onClose: () => void; onDone: () => void; onRestored: () => void }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [scope, setScope] = useState<'unselected' | 'all'>('unselected')
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (open) setScope('unselected') }, [open])
  // The plan is the frozen list the confirmation shows; the delete uses exactly these ids.
  const plan = useQuery({
    // Outside the 'audio' prefix: queue events must not refresh a plan the user is confirming.
    queryKey: ['audio-deletion-plan', group.id, scope],
    queryFn: () => audioDeletionPlan(group.id, scope),
    enabled: open,
    staleTime: Infinity,
    gcTime: 0,
  })

  const run = async () => {
    if (!plan.data || plan.data.count === 0) return
    setBusy(true)
    try {
      const result = await deleteAudioGroupCandidates(group.id, plan.data.candidate_ids, scope === 'all')
      const ids = result.deleted_ids
      const undo = async () => {
        try {
          const restored = await restoreAudioCandidates(ids)
          showSnackbar({ message: t({ ko: '후보 {count}개를 되돌렸어.', en: 'Brought back {count} takes.' }, { count: restored.restored }) })
        } catch (error) {
          showSnackbar({ message: getErrorMessage(error, t({ ko: '되돌리지 못했어.', en: 'Could not bring them back.' })), tone: 'error' })
        } finally {
          onRestored()
        }
      }
      showSnackbar({
        message: t({ ko: '후보 {count}개를 지웠어.', en: 'Deleted {count} takes.' }, { count: result.deleted }),
        ...(ids.length ? { action: { label: t({ ko: '되돌리기', en: 'Undo' }), onClick: () => { void undo() } } } : {}),
      })
      onDone()
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
      await plan.refetch()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} title={t({ ko: '후보 정리', en: 'Clean up takes' })} onClose={() => { if (!busy) onClose() }} size="md">
      <ModalBody>
        <TextTabs value={scope} items={[{ value: 'unselected', label: t({ ko: '미채택만', en: 'Unselected only' }), icon: CircleMinus }, { value: 'all', label: t({ ko: '전체', en: 'Everything' }), icon: List }]} onChange={setScope} />
        <p className="text-sm">
          {plan.data
            ? t({ ko: '후보 {count}개를 지워. 나중에 되돌릴 수 있어.', en: 'Deletes {count} takes. You can bring them back later.' }, { count: plan.data.count })
            : '…'}
          {plan.data && plan.data.selected_count > 0 ? <span className="text-destructive"> {t({ ko: '채택본 {count}개 포함', en: 'Includes {count} selected takes' }, { count: plan.data.selected_count })}</span> : null}
        </p>
      </ModalBody>
      <ModalFooter separated className="mt-4">
        <span className="flex-1" />
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t({ ko: '취소', en: 'Cancel' })}</Button>
        <Button variant="destructive" disabled={busy || !plan.data || plan.data.count === 0} onClick={() => void run()}>{t({ ko: '정리', en: 'Clean up' })}</Button>
      </ModalFooter>
    </Modal>
  )
}

/* ------------------------------------------------------------------------------------------------ project cleanup */

export function AudioProjectCleanupDialog({ open, project, onClose, onDone, onRestored }: {
  open: boolean
  project: AudioProject | null
  onClose: () => void
  onDone: () => void
  onRestored: () => void
}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [excludeUnadoptedGroups, setExcludeUnadoptedGroups] = useState(true)
  const [excludeInbox, setExcludeInbox] = useState(true)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setExcludeUnadoptedGroups(true)
    setExcludeInbox(true)
  }, [open, project?.id])

  const plan = useQuery({
    // Outside the 'audio' prefix: queue events must not shift the plan under confirmation.
    queryKey: ['audio-project-cleanup-plan', project?.id, excludeUnadoptedGroups, excludeInbox],
    queryFn: () => audioProjectCleanupPlan(project!.id, { excludeUnadoptedGroups, excludeInbox }),
    enabled: open && Boolean(project),
    staleTime: Infinity,
    gcTime: 0,
  })
  const data = plan.data
  const skipped = data ? [
    data.skipped_unadopted_group_count > 0 ? t({ ko: '채택 없는 작업 {count}개', en: '{count} tasks with no adopted take' }, { count: data.skipped_unadopted_group_count }) : null,
    data.skipped_inbox_count > 0 ? t({ ko: '받은 파일 후보 {count}개', en: '{count} inbox takes' }, { count: data.skipped_inbox_count }) : null,
  ].filter((part): part is string => Boolean(part)) : []

  const run = async () => {
    if (!project || !data || data.count === 0) return
    setBusy(true)
    try {
      const result = await deleteAudioProjectUnselectedCandidates(project.id, data.plan_revision, { excludeUnadoptedGroups, excludeInbox })
      const ids = result.deleted_ids
      const canUndo = ids.length > 0 && ids.length === result.deleted
      const undo = async () => {
        try {
          const restored = await restoreAudioCandidateIds(ids)
          showSnackbar({ message: t({ ko: '후보 {count}개를 되돌렸어.', en: 'Brought back {count} takes.' }, { count: restored.restored }) })
        } catch (error) {
          showSnackbar({ message: getErrorMessage(error, t({ ko: '되돌리지 못했어.', en: 'Could not bring them back.' })), tone: 'error' })
        } finally {
          onRestored()
        }
      }
      showSnackbar({
        message: t({ ko: '작업 {groups}개에서 후보 {count}개를 지웠어.', en: 'Deleted {count} takes across {groups} tasks.' }, { groups: result.group_count, count: result.deleted }),
        ...(canUndo ? { action: { label: t({ ko: '되돌리기', en: 'Undo' }), onClick: () => { void undo() } } } : {}),
      })
      onDone()
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
      await plan.refetch()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open && Boolean(project)} title={t({ ko: '미채택 후보 일괄 정리', en: 'Clean up unselected takes' })} onClose={() => { if (!busy) onClose() }} size="md">
      <ModalBody>
        <div className="border-y border-line">
          <SettingsSwitchRow
            label={t({ ko: '채택본 없는 작업 건너뛰기', en: 'Skip tasks with no adopted take' })}
            checked={excludeUnadoptedGroups}
            disabled={busy}
            onCheckedChange={setExcludeUnadoptedGroups}
          />
          <SettingsSwitchRow
            label={t({ ko: '받은 파일 제외', en: 'Exclude inbox' })}
            checked={excludeInbox}
            disabled={busy}
            onCheckedChange={setExcludeInbox}
          />
        </div>
        <div className="space-y-1">
          <p className="text-sm">
            {plan.isError
              ? t({ ko: '정리 대상을 불러오지 못했어.', en: 'Could not load takes to clean up.' })
              : !data
                ? '…'
                : data.count === 0
                  ? t({ ko: '정리할 미채택 후보가 없어.', en: 'No unselected takes to clean up.' })
                  : t({ ko: '작업 {groups}개에서 미채택 후보 {count}개를 지워. 나중에 되돌릴 수 있어.', en: 'Deletes {count} unselected takes across {groups} tasks. You can bring them back later.' }, { groups: data.group_count, count: data.count })}
          </p>
          {skipped.length > 0 ? (
            <p className="text-xs text-muted-foreground">{t({ ko: '건너뜀: {items}', en: 'Skipped: {items}' }, { items: skipped.join(' · ') })}</p>
          ) : null}
        </div>
      </ModalBody>
      <ModalFooter separated className="mt-4">
        <span className="flex-1" />
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t({ ko: '취소', en: 'Cancel' })}</Button>
        {plan.isError ? <Button variant="secondary" disabled={busy} onClick={() => void plan.refetch()}>{t({ ko: '다시 시도', en: 'Retry' })}</Button> : null}
        <Button variant="destructive" disabled={busy || !data || data.count === 0} onClick={() => void run()}>{t({ ko: '정리', en: 'Clean up' })}</Button>
      </ModalFooter>
    </Modal>
  )
}

/* ------------------------------------------------------------------------------------------------ deleted takes */

const DELETED_PAGE = 50

/** An effect's deleted takes, newest first; the picked ones come back. */
export function AudioDeletedTakesDialog({ open, group, onClose, onDone }: { open: boolean; group: AudioGroup; onClose: () => void; onDone: () => void }) {
  const { t, formatDateTime } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [offset, setOffset] = useState(0)
  const [picked, setPicked] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    setOffset(0)
    setPicked(new Set())
  }, [open, group.id])
  const query = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'deleted-takes', group.id, offset],
    queryFn: () => listAudioCandidates(group.id, { deleted: 'only', limit: DELETED_PAGE, offset }),
    enabled: open,
  })
  const items = query.data?.items ?? []
  const total = query.data?.total ?? 0
  const pageIds = items.map((item) => item.id)
  const pagePicked = pageIds.length > 0 && pageIds.every((id) => picked.has(id))
  const pick = (ids: string[], on: boolean) => setPicked((current) => {
    const next = new Set(current)
    for (const id of ids) {
      if (on) next.add(id)
      else next.delete(id)
    }
    return next
  })

  const restore = async () => {
    if (picked.size === 0) return
    setBusy(true)
    try {
      const result = await restoreAudioCandidates([...picked])
      showSnackbar({ message: t({ ko: '후보 {count}개를 되돌렸어.', en: 'Brought back {count} takes.' }, { count: result.restored }) })
      onDone()
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '실패했어.', en: 'Failed.' })), tone: 'error' })
      await query.refetch()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal open={open} title={t({ ko: '지운 후보', en: 'Deleted takes' })} onClose={() => { if (!busy) onClose() }} size="md" height="medium">
      <ModalBody spacing="sm">
        {query.isPending ? <LoadingState /> : items.length === 0 ? <EmptyState size="compact" title={t({ ko: '지운 후보가 없어', en: 'No deleted takes' })} /> : (
          <>
            <label className="flex items-center gap-3 py-1 text-sm text-muted-foreground">
              <Checkbox checked={pagePicked} onCheckedChange={(checked) => pick(pageIds, checked === true)} />
              {t({ ko: '모두 고르기', en: 'Pick all' })}
            </label>
            <ul className="divide-y divide-line">
              {items.map((item) => (
                <li key={item.id}>
                  <label className="flex items-center gap-3 py-2">
                    <Checkbox checked={picked.has(item.id)} onCheckedChange={(checked) => pick([item.id], checked === true)} />
                    <span className="min-w-0 flex-1 truncate text-sm">{item.name}</span>
                    <span className="shrink-0 text-2xs text-muted-foreground">{formatDateTime(item.deleted_at ?? item.updated_at)}</span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
        {offset > 0 || offset + DELETED_PAGE < total ? (
          <div className="flex justify-end gap-1">
            <Button variant="ghost" size="xs" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - DELETED_PAGE))}>{t({ ko: '이전', en: 'Previous' })}</Button>
            <Button variant="ghost" size="xs" disabled={offset + DELETED_PAGE >= total} onClick={() => setOffset(offset + DELETED_PAGE)}>{t({ ko: '다음', en: 'Next' })}</Button>
          </div>
        ) : null}
      </ModalBody>
      <ModalFooter separated className="mt-4">
        <span className="flex-1" />
        <Button variant="ghost" disabled={busy} onClick={onClose}>{t({ ko: '취소', en: 'Cancel' })}</Button>
        <Button variant="default" disabled={busy || picked.size === 0} onClick={() => void restore()}>
          {picked.size > 0 ? t({ ko: '{count}개 되돌리기', en: 'Bring back {count}' }, { count: picked.size }) : t({ ko: '되돌리기', en: 'Bring back' })}
        </Button>
      </ModalFooter>
    </Modal>
  )
}

export type { AudioComment }

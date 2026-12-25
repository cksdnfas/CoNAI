import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { CompactPager } from '@/components/common/list-pager'
import { Checkbox } from '@/components/ui/checkbox'
import { EditorFooter } from '@/components/ui/editor-footer'
import { ErrorState } from '@/components/ui/error-state'
import { Field } from '@/components/ui/field'
import { LoadingState } from '@/components/ui/loading-state'
import { Modal, ModalBody } from '@/components/ui/modal'
import { Select } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import { AUDIO_QUERY_KEY, type AudioExportOptions, type AudioFolder, type AudioGroup } from '@/lib/api-audio'
import { createAudioWork, getAudioExportPreview, listAudioWork, moveAudioWork } from '@/lib/api-audio-workspace'
import { getErrorMessage } from '@/lib/error-message'
import type { AudioGenerateDraft } from './audio-generate-bar'

export function AudioWorkDialog({ projectId, folders, initialFolder, moving, source, draft, onClose, onDone }: {
  projectId: string
  folders: AudioFolder[]
  initialFolder: string | null
  moving?: AudioGroup[]
  source: AudioGroup | null
  draft: AudioGenerateDraft
  onClose: () => void
  onDone: (created: AudioGroup[]) => void
}) {
  const { t } = useI18n()
  const [text, setText] = useState('')
  const [folder, setFolder] = useState(initialFolder ?? '')
  const [prompt, setPrompt] = useState('')
  const [copy, setCopy] = useState(false)
  const names = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const invalid = names.length > 40 || names.some((name) => [...name].length > 120)
  const mutation = useMutation({
    mutationFn: async () => {
      if (moving) {
        await moveAudioWork(projectId, moving.map((task) => task.id), folder || null)
        return []
      }
      const inputs = copy ? draft.copyInputs() : undefined
      const created = await createAudioWork(projectId, names.map((name) => ({ name, folder_id: folder || null, prompt: prompt.trim(), inputs })))
      if (copy) draft.copySettingsTo(created.map((item) => item.id))
      return created
    },
    onSuccess: onDone,
    retry: false,
  })
  const canSave = moving ? moving.some((item) => item.folder_id !== (folder || null)) : names.length > 0 && !invalid
  const submit = () => { if (canSave && !mutation.isPending) mutation.mutate() }
  return (
    <Modal open size="md" title={moving ? t({ ko: '그룹 이동', en: 'Move tasks' }) : t({ ko: '새 작업', en: 'New tasks' })}
      onClose={() => { if (!mutation.isPending) onClose() }} dirty={!moving && Boolean(text.trim() || prompt.trim())} onSave={canSave ? submit : undefined}>
      <ModalBody>
        {moving ? (
          <ul className="max-h-56 overflow-auto text-sm">{moving.map((task) => <li key={task.id} className="break-words border-b border-line py-2">{task.name}</li>)}</ul>
        ) : (
          <Field label={t({ ko: '작업명 · 한 줄에 하나씩', en: 'Task names · one per line' })}>
            <Textarea autoFocus variant="settings" rows={4} value={text} disabled={mutation.isPending} maxLength={5000} onChange={(event) => setText(event.target.value)} />
          </Field>
        )}
        <Field label={t({ ko: '그룹', en: 'Group' })}>
          <Select variant="settings" value={folder} disabled={mutation.isPending} onChange={(e) => setFolder(e.target.value)}>
            <option value="">{t({ ko: '그룹 없음', en: 'Unfiled' })}</option>
            {folders.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
          </Select>
        </Field>
        {!moving && source && !source.is_inbox ? (
          <label className="flex min-w-0 items-center gap-2 text-sm">
            <Checkbox checked={copy} disabled={mutation.isPending} onCheckedChange={(value) => {
              const enabled = value === true
              setCopy(enabled)
              if (enabled && !prompt.trim()) setPrompt(draft.text)
              else if (!enabled && prompt === draft.text) setPrompt('')
            }} />
            <span className="min-w-0 truncate">{t({ ko: '‘{name}’ 생성 설정 복사 · 시드 자동', en: 'Copy settings from “{name}” · random seed' }, { name: source.name })}</span>
          </label>
        ) : null}
        {!moving ? (
          <Field label={t({ ko: '공통 프롬프트 (선택)', en: 'Shared prompt (optional)' })}>
            <Textarea variant="settings" rows={3} value={prompt} disabled={mutation.isPending} maxLength={8000} onChange={(e) => setPrompt(e.target.value)} />
          </Field>
        ) : null}
        {invalid ? <p role="alert" className="text-sm text-destructive">{t({ ko: '작업명은 120자 이내로, 한 번에 40개까지 입력해 줘.', en: 'Enter up to 40 tasks, 120 characters each.' })}</p> : null}
        {mutation.error ? <p role="alert" className="text-sm text-destructive">{getErrorMessage(mutation.error, t({ ko: '작업을 저장하지 못했어.', en: 'Could not save tasks.' }))}</p> : null}
      </ModalBody>
      <EditorFooter canSave={canSave} saving={mutation.isPending} onSave={submit}
        saveLabel={moving ? t({ ko: '{n}개 이동', en: 'Move {n}' }, { n: moving.length }) : t({ ko: '{n}개 추가', en: 'Add {n}' }, { n: names.length })} />
    </Modal>
  )
}

const PREVIEW_LIMIT = 40

export function AudioExportPreviewDialog({ projectId, groupId, busy, onClose, onExport }: {
  projectId: string
  groupId?: string
  busy: boolean
  onClose: () => void
  onExport: (format: AudioExportOptions['format']) => void
}) {
  const { t } = useI18n()
  const [format, setFormat] = useState<AudioExportOptions['format']>()
  const [page, setPage] = useState(0)
  const options = { groupId, format, limit: PREVIEW_LIMIT, offset: page * PREVIEW_LIMIT }
  const preview = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'groups', projectId, 'manifest', options],
    queryFn: ({ signal }) => getAudioExportPreview(projectId, options, signal),
    retry: false,
  })
  const skipped = useQuery({
    queryKey: [AUDIO_QUERY_KEY, 'groups', projectId, 'unselected'],
    queryFn: ({ signal }) => listAudioWork(projectId, { filter: 'unselected', limit: PREVIEW_LIMIT }, signal),
    enabled: !groupId,
  })
  const result = preview.data
  return (
    <Modal open title={t({ ko: '채택본 내보내기', en: 'Export adopted takes' })} onClose={() => { if (!busy) onClose() }} size="md">
      <ModalBody>
        {preview.isPending ? <LoadingState /> : preview.isError ? <ErrorState error={preview.error} onRetry={() => void preview.refetch()} /> : result ? (
          <>
            <div className="flex items-center justify-between gap-3">
              <span className="text-sm font-medium">{t({ ko: '채택본 {n}개', en: '{n} adopted takes' }, { n: result.count })}{result.unconfirmed_count ? <span className="ml-2 text-warning">{t({ ko: '미확인 {n}개', en: '{n} unconfirmed' }, { n: result.unconfirmed_count })}</span> : null}</span>
              <Select aria-label={t({ ko: '출력 형식', en: 'Format' })} className="w-auto" disabled={busy} value={format ?? result.options.format}
                onChange={(e) => { setFormat(e.target.value as AudioExportOptions['format']); setPage(0) }}>
                <option value="wav">WAV</option><option value="ogg">OGG</option>
              </Select>
            </div>
            {!result.count ? <p className="text-sm text-muted-foreground">{t({ ko: '후보를 채택하면 내보낼 파일이 여기에 표시돼.', en: 'Adopt a take to include it in this export.' })}</p> : null}
            <div className="max-h-64 overflow-auto">{result.files.map((file) => (
              <div key={file.id} className="flex flex-wrap items-baseline justify-between gap-x-3 border-b border-line py-2 text-sm">
                <span className="min-w-0 truncate">{file.group_name}</span>
                <span className="min-w-0 font-mono text-xs break-all text-muted-foreground">{file.filename}</span>
              </div>
            ))}</div>
            <CompactPager page={page} pages={Math.ceil(result.count / PREVIEW_LIMIT)} onPageChange={setPage} />
          </>
        ) : null}
        {skipped.data?.total ? (
          <details className="text-sm">
            <summary className="cursor-pointer">{t({ ko: '채택본이 없어 제외되는 작업 {n}개', en: '{n} skipped tasks without picks' }, { n: skipped.data.total })}</summary>
            <p className="mt-2 break-words text-muted-foreground">{skipped.data.items.map((task) => task.name).join(', ')}{skipped.data.total > skipped.data.items.length ? ' …' : ''}</p>
          </details>
        ) : null}
      </ModalBody>
      <EditorFooter canSave={Boolean(result?.count) && !preview.isFetching} saving={busy} onSave={() => { if (result) onExport(format ?? result.options.format) }} saveLabel={t({ ko: '내보내기', en: 'Export' })} />
    </Modal>
  )
}

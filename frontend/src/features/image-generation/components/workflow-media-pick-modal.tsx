import { useLayoutEffect, useRef, useState } from 'react'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { AttachModal } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { AttachAudioTab } from '@/features/posts/post-attach-audio-tab'
import { useI18n } from '@/i18n'
import { WORKFLOW_INPUT_AUDIO_EXTENSIONS } from '@/lib/api-module-graph'
import { deleteWorkflowInputAsset, importWorkflowInputAsset, type WorkflowInputAssetRef } from '@/lib/api-workflow-input-assets'

const VIDEO_FILE_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.ogv', '.mkv', '.avi']

/**
 * Pick a video or a sound for a workflow input. The person's own files come back as they are; library media, 파일함
 * files and audio takes come back as copies in the workflow input store, which the receiver keeps or deletes.
 */
export function WorkflowMediaPickModal({ kind, title, maxCount = 1, onPick, onClose }: {
  kind: 'video' | 'audio'
  title: string
  maxCount?: number
  onPick: (picked: Array<File | WorkflowInputAssetRef>) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const { canBrowseLibrary } = useAttachAccess()
  const [busy, setBusy] = useState(false)
  // A copy takes a while: it goes to the receiver's latest render, and to nobody once this window is gone.
  const receiver = useRef<typeof onPick | null>(null)
  useLayoutEffect(() => {
    receiver.current = onPick
    return () => { receiver.current = null }
  })

  const bring = async (source: 'library' | 'files' | 'audio', ids: string[]) => {
    if (busy) return
    setBusy(true)
    const copies: WorkflowInputAssetRef[] = []
    const discard = () => copies.forEach((copy) => void deleteWorkflowInputAsset(copy.id).catch(() => undefined))
    try {
      for (const id of ids) copies.push(await importWorkflowInputAsset(source, id))
    } catch (error) {
      discard()
      setBusy(false)
      showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '파일을 가져오지 못했어.', en: 'Could not bring in the file.' }), tone: 'error' })
      return
    }
    if (!receiver.current) { discard(); return }
    receiver.current(copies)
    onClose()
  }

  return (
    <AttachModal
      title={title}
      busy={busy}
      upload={{ accept: kind === 'audio' ? 'audio/*,video/*' : 'video/*', multiple: maxCount > 1, onPick: (files) => { onPick(files); onClose() } }}
      library={kind === 'video' ? {
        maxCount,
        mediaKind: 'video',
        applyLabel: t({ ko: '불러오기', en: 'Load' }),
        onPick: (items) => void bring('library', items.map((item) => item.compositeHash)),
      } : undefined}
      files={{
        // A video also serves as a sound source, as in the upload.
        accept: kind === 'audio' ? [...WORKFLOW_INPUT_AUDIO_EXTENSIONS, ...VIDEO_FILE_EXTENSIONS] : VIDEO_FILE_EXTENSIONS,
        onPick: (entries) => {
          if (entries.length > maxCount) {
            showSnackbar({ message: t({ ko: '파일은 {count}개까지 고를 수 있어.', en: 'Choose up to {count} file(s).' }, { count: maxCount }), tone: 'error' })
            return
          }
          void bring('files', entries.map((entry) => entry.id))
        },
      }}
      extraTabs={kind === 'audio' && canBrowseLibrary ? [{
        value: 'audio',
        label: t({ ko: '오디오', en: 'Audio' }),
        // A take is picked by clicking it: the tab adds it to an empty selection.
        content: <AttachAudioTab selected={[]} setSelected={(action) => {
          const [item] = typeof action === 'function' ? action([]) : action
          if (item?.kind === 'audio') void bring('audio', [item.id])
        }} />,
      }] : []}
      onClose={onClose}
    />
  )
}

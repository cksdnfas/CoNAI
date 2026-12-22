import { useState } from 'react'
import { FolderDown, Reply } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import { useChatReferenceEntry } from '@/features/codex-chat/chat-reference'
import { CHAT_DOCK_MIN_WIDTH_PX, CODEX_CHAT_ROUTE, useCodexChat, type CodexChatApi } from '@/features/codex-chat/codex-chat-context'
import { useItemTransfer } from '@/features/item-tools/item-transfer-context'
import { useOpenPage } from '@/features/item-tools/use-open-page'
import { attachKey } from '@/features/posts/post-attach-shared'
import { useAddToPost } from '@/features/posts/use-add-to-post'
import { useI18n } from '@/i18n'
import { audioCandidateFileUrl, fetchNamedFile, type AudioCandidate } from '@/lib/api-audio'
import { getErrorMessage } from '@/lib/error-message'
import { useMinWidth } from '@/lib/use-min-width'

/** ⋯ entries that take a finished sound out of the audio workspace. The take goes to the returned function, so a list calls the hook once. */
export function useAudioTakeActions(): (take: Pick<AudioCandidate, 'id' | 'name'>) => ActionMenuEntry[] {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const { pathname } = useLocation()
  const { canEdit, canAttach } = useFeaturePermissions()
  const wide = useMinWidth(CHAT_DOCK_MIN_WIDTH_PX)
  const chat = useCodexChat()
  const transfer = useItemTransfer()
  const reference = useChatReferenceEntry()
  const addToPost = useAddToPost(useOpenPage())
  const onWallpaper = pathname === '/wallpaper/runtime'
  // From the press, not only from the upload: a second press while the sound is still fetched would attach it twice.
  const [referencing, setReferencing] = useState(false)

  // The chat takes library items and files by id but not takes, so the sound goes along as a private attachment.
  const referenceInChat = async ({ uploadAttachments, openPanel }: CodexChatApi, take: Pick<AudioCandidate, 'id' | 'name'>) => {
    // Beside a wide page the chat opens first: it shows the upload and, with no chat chosen, the ones to choose from.
    if (wide && !onWallpaper && pathname !== CODEX_CHAT_ROUTE) openPanel()
    setReferencing(true)
    try {
      const file = await fetchNamedFile(audioCandidateFileUrl(take.id), take.name)
      const entries = await uploadAttachments([file])
      // They are on the message already; the shared entry shows them, or on a phone says so with the way to the chat.
      reference({ kind: 'files', entries })?.onSelect()
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: '채팅에 참조하지 못했어.', en: 'Could not reference it in chat.' })), tone: 'error' })
    }
    setReferencing(false)
  }

  return (take) => [
    chat?.canUse && canAttach ? {
      key: 'chat-reference',
      icon: Reply,
      label: t({ ko: '채팅에 참조', en: 'Reference in chat' }),
      disabled: referencing || chat.attachmentsUploading,
      onSelect: () => void referenceInChat(chat, take),
    } : null,
    onWallpaper ? null : addToPost({ kind: 'audio', key: attachKey.audio(take.id), id: take.id, name: take.name }),
    transfer && canEdit ? {
      key: 'to-files',
      icon: FolderDown,
      label: t({ ko: '파일함에 저장', en: 'Save to files' }),
      onSelect: () => transfer.saveToFiles({ audioCandidateId: take.id }),
    } : null,
  ]
}

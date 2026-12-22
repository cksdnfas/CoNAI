import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { refreshRatedImageListCaches } from '@/features/images/image-list-cache'
import { tagStoredFile } from '@/lib/api-files'
import { tagLibraryImage } from '@/lib/api-images'
import type { ImageRecord } from '@/types/image'

/** The tag runs of one item started in this tab; closing or stepping the viewer leaves them running. */
export const mediaTaggingKey = (id: string) => ['media-tagging', id] as const

/** Tag extraction of a library item, a 파일함 file or the account's own chat attachment. Its progress is `image.tagging`, which the open detail polls. */
export function useMediaTagging(image: ImageRecord | undefined) {
  const { canEditImages } = useImagePermissions()
  const queryClient = useQueryClient()
  const fileId = image?.stored_file_id
  // A private chat attachment: its owner tags it without the edit right.
  const isPrivate = image?.detail_scope_key === 'chat-attachment'
  const id = fileId ?? image?.composite_hash ?? ''
  // Every scope of the detail (gallery, chat, 파일함).
  const queryKey = ['image-detail', id]
  const { mutate } = useMutation({
    mutationKey: mediaTaggingKey(id),
    mutationFn: () => (fileId ? tagStoredFile({ id: fileId, chatAttachment: isPrivate || undefined }) : tagLibraryImage(id)),
    onMutate: () => {
      queryClient.setQueriesData<ImageRecord>({ queryKey }, (current) => current && { ...current, tagging: { status: 'running', phase: 'queued', startedAt: new Date().toISOString() } })
    },
    onSuccess: async (tagged) => {
      // A poll sent before the run ended would bring its running state back.
      await queryClient.cancelQueries({ queryKey })
      // From the answer itself: the gallery detail refuses a picture whose new rating hides it.
      queryClient.setQueriesData<ImageRecord>({ queryKey }, (current) => current && { ...current, tagging: null, ...tagged })
      void queryClient.invalidateQueries({ queryKey })
      if (!fileId) void refreshRatedImageListCaches(queryClient, { [id]: tagged.rating_score })
    },
    // The server knows whether the run failed or only this connection was lost.
    onError: () => queryClient.invalidateQueries({ queryKey }),
  })
  return {
    canTag: (canEditImages || isPrivate) && Boolean(image?.composite_hash || (fileId && /^(image|video)\//.test(image?.mime_type ?? ''))),
    start: () => mutate(),
  }
}

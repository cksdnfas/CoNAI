import { useQueryClient } from '@tanstack/react-query'
import { Tags } from 'lucide-react'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import type { ImageViewModalAccessOptions } from '@/features/images/components/detail/image-view-modal-context'
import { useI18n } from '@/i18n'
import { getImageDetailQueryKey } from '@/lib/api-images'
import type { ImageRecord } from '@/types/image'
import { useStartMediaTagJob } from './media-tag-job'
import { useItemMenu } from './use-item-menu'

/**
 * The shared item menu for an image list, to pass as `getItemMenu`; `access` is what its viewer gets. A tile cannot
 * show a running extraction, so tags are extracted as a job with its own progress card.
 */
export function useTileMenu(access: ImageViewModalAccessOptions, onDeleted?: (compositeHash: string) => void): (image: ImageRecord) => ActionMenuEntry[] {
  const { t } = useI18n()
  const { canEditImages } = useImagePermissions()
  const queryClient = useQueryClient()
  const itemMenu = useItemMenu({ onDeleted })
  const startTagJob = useStartMediaTagJob()

  return (image) => {
    const hash = image.composite_hash
    // Resting on a tile loads its detail, which knows whether a generation record is behind it.
    const loaded = hash ? queryClient.getQueryData<ImageRecord>(getImageDetailQueryKey(hash, image)) : undefined
    return itemMenu({ kind: 'image', image: loaded ?? image }, {
      access,
      tag: hash && canEditImages && access.allowEditAction !== false ? {
        key: 'tag',
        icon: Tags,
        label: t({ ko: '태그 추출', en: 'Extract tags' }),
        onSelect: () => void startTagJob({ compositeHashes: [hash] }),
      } : null,
    })
  }
}

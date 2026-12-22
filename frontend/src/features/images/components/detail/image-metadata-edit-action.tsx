import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { Pencil } from 'lucide-react'
import { useLocation, type NavigateOptions } from 'react-router-dom'
import type { ActionMenuAction } from '@/components/ui/action-menu'
import { prepareImageSourceState } from '@/features/images/image-source-navigation'
import { useI18n } from '@/i18n'
import type { ImageRecord } from '@/types/image'

/** ⋯ menu entry that opens the metadata editor for one still image through `openPage`; null for other media. */
export function useImageMetadataEditMenuAction(openPage: (to: string, options?: NavigateOptions) => void): (image?: ImageRecord) => ActionMenuAction | null {
  const { canEditMetadata, canOpenMetadataEditor } = useImagePermissions()
  const location = useLocation()
  const { t } = useI18n()

  return (image) => {
    if (!canEditMetadata || !canOpenMetadataEditor || !image?.composite_hash || image.file_type !== 'image') {
      return null
    }

    const compositeHash = image.composite_hash

    return {
      key: 'metadata',
      icon: Pencil,
      label: t({ ko: '메타 수정', en: 'Edit metadata' }),
      onSelect: () => openPage(`/images/${compositeHash}/metadata`, { state: prepareImageSourceState(location) }),
    }
  }
}

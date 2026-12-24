import { isViewerMediaName } from '@conai/shared'
import { useLocation } from 'react-router-dom'
import { hasAuthPermission, resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useOptionalHomeSearch } from '@/features/home/home-search-context'
import { getImageListMediaKind } from '@/features/images/components/image-list/image-list-utils'
import { useOpenPage, useShowPage } from '@/features/item-tools/use-open-page'
import { isPublicWorkflowPage } from '@/lib/public-workflow-scope'
import type { ImageRecord } from '@/types/image'
import { carryToGeneration, holdGenerationItem, type GenerationCarryText, type GenerationItem } from './history-settings-load-store'
import { lastGenerationPath, parseImageGenerationTab } from './image-generation-tabs'

// The image viewer loads this file on every page: keep the strip, the picker and the metadata mapping out of it.

/** Still pictures only; of the 파일함 files, the ones the viewer shows (a record of any other file counts as an image too). */
export function canSendToGeneration(image: ImageRecord | null | undefined): image is ImageRecord {
  return Boolean(image && getImageListMediaKind(image) === 'image' && (image.composite_hash || image.image_url)
    && (!image.stored_file_id || isViewerMediaName(image.original_file_path ?? '')))
}

/** Hold something for the generation forms and go there. Null where the generation page is out of reach. */
function useGoToGeneration(onLeave?: () => void): ((hold: (owner: string) => void) => void) | null {
  const auth = useAuthStatusQuery().data
  // Outside the app shell (a wallpaper) there is no page to go to.
  const inApp = Boolean(useOptionalHomeSearch())
  const { pathname, search } = useLocation()
  const openPage = useOpenPage(onLeave)
  const showPage = useShowPage(onLeave)

  if (!inApp || isPublicWorkflowPage() || !hasAuthPermission(auth?.permissionKeys, 'page.generation.view')) return null
  return (hold) => {
    hold(resolveAccountDraftOwner(auth))
    const tab = parseImageGenerationTab(new URLSearchParams(search).get('tab'))
    if (pathname === '/generation' && tab !== 'workflows' && tab !== 'reservations') showPage()
    else openPage(lastGenerationPath())
  }
}

/** 생성에 쓰기 of a picture. */
export function useSendToGeneration(onLeave?: () => void): ((image: ImageRecord, pending?: GenerationCarryText) => void) | null {
  const go = useGoToGeneration(onLeave)
  return go && ((image, pending) => go((owner) => carryToGeneration(owner, image, pending)))
}

/** 생성에 쓰기 of a character setting or an art style, 생성에 넣기 of prompts. */
export function useSendItemToGeneration(): ((item: GenerationItem) => void) | null {
  const go = useGoToGeneration()
  return go && ((item) => go((owner) => holdGenerationItem(owner, item)))
}

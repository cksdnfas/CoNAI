import { isLibraryMediaName, type StoredFileEntry } from '@conai/shared'
import { Film, FolderDown, Images, Paintbrush, WandSparkles, type LucideIcon } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import type { ActionMenuEntry } from '@/components/ui/action-menu'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { isChatResultImage } from '@/features/codex-chat/chat-image-record'
import { useChatReferenceEntry } from '@/features/codex-chat/chat-reference'
import { listedRecord } from '@/features/files/file-media-viewer'
import { canLoadHistorySettings } from '@/features/image-generation/components/generation-history-panel-helpers'
import { useGenerationHistoryReuse } from '@/features/image-generation/components/generation-history-reuse-actions'
import { canSendToGeneration, useSendToGeneration } from '@/features/image-generation/use-generation-carry'
import { useImageDeleteMenuAction } from '@/features/images/components/detail/image-delete-action'
import { useImageMetadataEditMenuAction } from '@/features/images/components/detail/image-metadata-edit-action'
import { useImagePluginActions } from '@/features/images/components/detail/image-plugin-action'
import { useImageSpriteMenuAction } from '@/features/images/components/detail/image-sprite-action'
import type { ImageViewModalAccessOptions } from '@/features/images/components/detail/image-view-modal-context'
import { pageTakesFiles, usePluginFilePages, usePluginMediaPages } from '@/features/plugins/use-plugin-pages'
import { attachKey } from '@/features/posts/post-attach-shared'
import { useAddToPost } from '@/features/posts/use-add-to-post'
import { useI18n } from '@/i18n'
import type { ImageRecord } from '@/types/image'
import { useItemTransfer } from './item-transfer-context'
import { useOpenPage } from './use-open-page'

export type MenuItem =
  /** A library item, known by its `composite_hash`. */
  | { kind: 'image'; image: ImageRecord }
  /** A 파일함 file or folder; the viewer adds the record it has loaded of an open picture. */
  | { kind: 'file'; entry: StoredFileEntry; image?: ImageRecord }

/** What only the screen can do, put at its fixed place in the one order. */
export type ItemMenuSlots = {
  /** Show in folder, send to Audio, download. */
  top?: ActionMenuEntry[]
  /** Tag extraction, while the info column with its own button is closed. */
  tag?: ActionMenuEntry
  /** Files: extract again, cut, rename, move. */
  organize?: ActionMenuEntry[]
  /** Images: the detail page's similar / duplicate scan. */
  similarity?: ActionMenuEntry
  /** Files: delete. */
  remove?: ActionMenuEntry
  /** Images: the view's own edit, history and delete switches. */
  access?: ImageViewModalAccessOptions
  /** The toolbar already shows the reference button. */
  referenceShown?: boolean
  /** The toolbar already shows the prompt-matched plugin pages. */
  pluginButtonsShown?: boolean
}

const STORED_VIDEO = /\.(mp4|m4v|mov|webm|avi)$/i
const EDITABLE_PICTURE = /\.(png|jpe?g|webp|avif)$/i

/**
 * The one ordered ⋯ list for whatever is in view. The hook runs once per screen and the item goes to the returned
 * function, so a long list calls it only when a menu opens. `onLeave` closes the surface the menu is on once an entry
 * has opened another page.
 */
export function useItemMenu({ onLeave, onDeleted }: { onLeave?: () => void; onDeleted?: (compositeHash: string) => void } = {}): (item: MenuItem, slots?: ItemMenuSlots) => ActionMenuEntry[] {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const { canViewImages, canEditImages, canOpenDetailPage } = useImagePermissions()
  const signedIn = useAuthStatusQuery().data?.authenticated === true
  const openPage = useOpenPage(onLeave)
  const sendToGeneration = useSendToGeneration(onLeave)
  const transfer = useItemTransfer()
  const reference = useChatReferenceEntry(onLeave)
  const addToPost = useAddToPost(openPage)
  const editMetadata = useImageMetadataEditMenuAction(openPage)
  const makeSprites = useImageSpriteMenuAction(openPage)
  const imagePlugins = useImagePluginActions(openPage)
  const filePlugins = usePluginFilePages()
  const mediaPlugins = { image: usePluginMediaPages('image'), video: usePluginMediaPages('video') }
  const history = useGenerationHistoryReuse()
  const deleteImage = useImageDeleteMenuAction(onDeleted)
  // The wallpaper's chat panel opens the same viewer: going to another page would replace the wallpaper.
  const onWallpaper = pathname === '/wallpaper/runtime'

  const pluginPath = (page: { pluginId: string; pageId: string }) => `/ext/${encodeURIComponent(page.pluginId)}/${encodeURIComponent(page.pageId)}`
  const pluginEntry = (page: { key: string; icon: LucideIcon; title: string }, onSelect: () => void) => ({
    key: page.key,
    icon: page.icon,
    label: t({ ko: '{title}에서 열기', en: 'Open in {title}' }, { title: page.title }),
    onSelect,
  })

  return (item, slots = {}) => {
    const { access } = slots
    const image = item.kind === 'image' ? item.image : undefined
    const hash = image?.composite_hash
    const mimeType = image?.mime_type ?? null
    const file = item.kind === 'file' && item.entry.kind === 'file' ? item.entry : undefined
    // A chat attachment is private to its account: only its own tags, the generation forms and a copy in the 파일함.
    const stored = file && !file.chatAttachment ? file : null
    const picture = item.kind === 'image' ? item.image : file && (item.image ?? listedRecord(file))
    const savable = hash ? { compositeHash: hash } : file?.chatAttachment ? { chatAttachmentId: file.id } : null
    const editable = transfer && canEditImages ? stored : null
    // Sprites and the plugins' image and video pages work on library items: a stored file goes there as its library copy.
    const copied = editable && isLibraryMediaName(editable.name) ? editable : null
    const copiedKind = !copied || /\.gif$/i.test(copied.name) ? null : STORED_VIDEO.test(copied.name) ? 'video' : 'image'
    const fileTakers = stored && canViewImages && !onWallpaper ? filePlugins.filter((page) => pageTakesFiles(page, [stored.name])) : []
    const canEdit = access?.allowEditAction !== false
    // A library list does not know its pictures' generation records (undefined, while null means none): found on the press.
    // Signed out, there is never one to find.
    const run = signedIn && image?.generation_history_id === undefined && !image?.detail_url ? hash : image?.generation_history_id
    const reuse = run && access?.allowHistoryReuseActions !== false
      ? history.getMenuActions(run, !onWallpaper && canLoadHistorySettings(image))
      : null
    const plugins = imagePlugins(image)

    return [
      // Use it somewhere.
      ...(slots.top ?? []),
      slots.tag ?? null,
      sendToGeneration && canSendToGeneration(picture) && { key: 'use-in-generation', icon: WandSparkles, label: t({ ko: '생성에 쓰기', en: 'Use in generation' }), onSelect: () => sendToGeneration(picture) },
      stored ? reference({ kind: 'files', entries: [stored] }) : null,
      hash && !slots.referenceShown ? reference({ kind: 'media', items: [{ compositeHash: hash, name: t({ ko: '참조 이미지', en: 'Referenced image' }), mimeType }], delivered: isChatResultImage(image) }) : null,
      stored && !onWallpaper ? addToPost({ kind: 'file', key: attachKey.file(stored.id), id: stored.id, name: stored.name, mimeType: stored.mimeType }) : null,
      hash && !onWallpaper ? addToPost({ kind: 'media', key: attachKey.media(hash), hash, mimeType }) : null,
      '-',
      // Keep and change it.
      copied && {
        key: 'to-library',
        icon: Images,
        label: picture?.library_hash && canOpenDetailPage ? t({ ko: '라이브러리에서 열기', en: 'Open in the library' }) : t({ ko: '라이브러리에 저장', en: 'Save to the library' }),
        onSelect: () => transfer?.saveToLibrary(copied, onLeave),
      },
      editable && EDITABLE_PICTURE.test(editable.name) && { key: 'edit', icon: Paintbrush, label: t({ ko: '편집', en: 'Edit' }), onSelect: () => transfer?.editStoredImage(editable, onLeave) },
      ...(slots.organize ?? []),
      copied && copiedKind === 'video' && {
        key: 'sprite',
        icon: Film,
        label: t({ ko: '스프라이트로', en: 'Make sprites' }),
        onSelect: () => transfer?.openLibraryCopy(copied, (compositeHash) => `/sprite?video=${encodeURIComponent(compositeHash)}`, onLeave),
      },
      savable && transfer && canEditImages ? { key: 'to-files', icon: FolderDown, label: t({ ko: '파일함에 저장', en: 'Save to files' }), onSelect: () => transfer.saveToFiles(savable, onLeave) } : null,
      canEdit && editMetadata(image),
      ...(reuse ? [reuse.copy, reuse.load] : []),
      slots.similarity ?? null,
      canEdit && !onWallpaper && makeSprites(image),
      '-',
      ...plugins.menu,
      ...(slots.pluginButtonsShown ? [] : plugins.buttons),
      ...fileTakers.map((page) => pluginEntry(page, () => stored && openPage(`${pluginPath(page)}?files=${encodeURIComponent(stored.id)}`))),
      // A page that takes the file itself needs no copy.
      ...(copied && copiedKind ? mediaPlugins[copiedKind].filter((page) => !fileTakers.some(({ key }) => key === page.key)).map((page) => (
        pluginEntry(page, () => transfer?.openLibraryCopy(copied, (compositeHash) => `${pluginPath(page)}?${copiedKind}=${encodeURIComponent(compositeHash)}`, onLeave))
      )) : []),
      '-',
      slots.remove ?? null,
      access?.allowDeleteAction === true && deleteImage(image),
    ]
  }
}

import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, Palette, PenLine, RefreshCw, Tags, UserRound, X } from 'lucide-react'
import { ActionMenuButton } from '@/components/ui/action-menu'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Spinner } from '@/components/ui/loading-state'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Text } from '@/components/ui/text'
import { Tip } from '@/components/ui/tooltip'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { getDownloadName, getImageAutoPromptCopyText } from '@/features/images/components/detail/image-detail-utils'
import { getImageListItemId } from '@/features/images/components/image-list/image-list-utils'
import { useI18n } from '@/i18n'
import { storedFileThumbnailUrl } from '@/lib/api-files'
import { getImage, getImageDetailQueryKey, IMAGE_DETAIL_STALE_TIME_MS } from '@/lib/api-images'
import { getImageViewerSettings } from '@/lib/api-settings'
import { cn } from '@/lib/utils'
import type { ImageRecord } from '@/types/image'
import {
  carryIdentity,
  dropGenerationCarry,
  dropGenerationItem,
  keepCarryDraft,
  markCarryDone,
  markGenerationItemTaken,
  takeCarryPending,
  useGenerationCarry,
  useHeldGenerationItem,
  type GenerationCarry,
  type HeldGenerationItem,
} from '../history-settings-load-store'
import type { SelectedImageDraft } from '../image-generation-shared'
import { generationTextFromImage } from '../image-metadata-form'
import { loadImageRecordDraft } from './image-attachment-picker'
import { appendPromptText, getTextSegmentSpreadsheetRows } from './prompt-text-segment-helpers'

export type CarryImageSlot = {
  id: string
  label: string
  /** The form's pictures this slot fills: it is ticked while one of them is the brought picture. Left out when the form cannot show it. */
  holds?: ReadonlyArray<SelectedImageDraft | null | undefined>
  /** Pixel-sensitive inputs take the file as it is, not converted by the save settings. */
  preserveOriginal?: boolean
  disabledReason?: string
  /** false: it was not placed. */
  place: (image: SelectedImageDraft) => void | boolean | Promise<void | boolean>
}
/** `onChange` must update functionally: a prompt and its negative are written one right after the other. */
export type CarryTextField = { value: string | string[]; onChange: (value: string | string[]) => void }
export type CarryMode = 'replace' | 'append'

type GenerationCarryStripProps = {
  /** The form on screen: 'nai', 'codex', 'image-api', `comfy:${id}` or 'comfy-home'. */
  surface: string
  slots?: CarryImageSlot[]
  text?: { positive: CarryTextField; negative?: CarryTextField; nai?: boolean; inlineCharacters?: boolean }
  /** What the picture's settings do to this form (`asks`: replace or add); null when it brings none. */
  settings?: (image: ImageRecord) => { asks: boolean; apply: (mode: CarryMode) => void } | null
}

/** One 프롬프트 / 태그 / 설정 button; `missing` says why it has nothing to bring. */
type CarryWrite = { key: string; label: string; missing: string | null; asks: boolean; apply: (mode: CarryMode) => void }

const hasText = (value: string | string[]) => getTextSegmentSpreadsheetRows(value).some((row) => row.trim().length > 0)

const writeField = (field: CarryTextField, value: string, mode: CarryMode) => {
  field.onChange(mode === 'append' ? appendPromptText(field.value, value) : Array.isArray(field.value) ? [value] : value)
}

/** The newest arrival already scrolled to: switching forms leaves the page where it is. */
let shownNonce = 0

/** The picture and the library item brought by 생성에 쓰기, above a form. Their buttons only fill the form; nothing is ever submitted. */
export function GenerationCarryStrip(props: GenerationCarryStripProps): ReactNode {
  const carry = useGenerationCarry(resolveAccountDraftOwner(useAuthStatusQuery().data))
  return (
    <>
      <HeldItemStrip key={`item:${props.surface}`} text={props.text} />
      {carry ? <CarryStrip key={props.surface} carry={carry} {...props} /> : null}
    </>
  )
}

/** The library item held: a character or style until a form's load dialog takes it, prompts until they are written. Without `text` there is no form to write to. */
export function HeldItemStrip({ text }: Pick<GenerationCarryStripProps, 'text'>) {
  const item = useHeldGenerationItem(resolveAccountDraftOwner(useAuthStatusQuery().data))
  if (!item || (item.kind !== 'prompts' && item.taken)) return null
  return <HeldItemRow key={item.nonce} item={item} text={text} />
}

const HELD_ITEM_ICONS = { character: UserRound, style: Palette, prompts: Tags }

function HeldItemRow({ item, text }: Pick<GenerationCarryStripProps, 'text'> & { item: HeldGenerationItem }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const [menuOpen, setMenuOpen] = useState(false)
  const Icon = HELD_ITEM_ICONS[item.kind]
  const name = item.kind === 'prompts' ? item.text : item.name
  const negative = item.kind === 'prompts' && item.negative
  const field = item.kind !== 'prompts' ? undefined : negative ? text?.negative : text?.positive
  const fieldLabel = negative ? t('image-generation.components.prompt.toggle.field.negative') : t('image-generation.components.prompt.toggle.field.positive')
  const asks = field !== undefined && hasText(field.value)

  const write = (mode: CarryMode) => {
    if (item.kind !== 'prompts' || !field || !dropGenerationItem(item.nonce)) return
    writeField(field, item.text, mode)
    showSnackbar({ message: t({ ko: '{field}에 넣었어.', en: 'Added to {field}.' }, { field: fieldLabel }), tone: 'info' })
  }
  // Prompts write into an empty field, or ask when it is filled. Before paint, so a row that is not needed never flashes.
  const arrive = useEffectEvent(() => {
    if (item.taken) return
    if (asks) setMenuOpen(true)
    else write('replace')
  })
  const hasField = field !== undefined
  useLayoutEffect(() => {
    if (hasField) arrive()
  }, [hasField])

  return (
    <div className="mb-6 flex shrink-0 items-center gap-3 border-b border-line pb-4">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <Text variant="body" className="min-w-0 flex-1 truncate" title={name}>{name}</Text>
      {item.kind === 'prompts' && text ? (
        <CarryWriteButton
          label={fieldLabel}
          disabled={!field}
          reason={field ? null : t({ ko: '이 입력엔 네거티브 칸이 없어', en: 'This form has no negative prompt' })}
          asks={asks}
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open)
            // Waved away: the button stays, but the next form does not ask by itself.
            if (!open) markGenerationItemTaken(item.nonce, true)
          }}
          onWrite={write}
        />
      ) : null}
      <IconButton size="icon-sm" variant="ghost" className="-my-1.5" label={t({ ko: '치우기', en: 'Put away' })} onClick={() => dropGenerationItem(item.nonce)}><X /></IconButton>
    </div>
  )
}

function CarryStrip({ carry, surface, slots = [], text, settings }: GenerationCarryStripProps & { carry: GenerationCarry }) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const { showSnackbar } = useSnackbar()
  const { canPick } = useAttachAccess()
  const { canViewImages } = useImagePermissions()
  const [loadingSlot, setLoadingSlot] = useState<string | null>(null)
  const [openMenu, setOpenMenu] = useState<string | null>(null)

  // The viewer's own query, so a picture brought from it is already here.
  const imageId = getImageListItemId(carry.image)
  const canLoadDetail = canViewImages || Boolean(carry.image.detail_url)
  const detailQuery = useQuery({
    queryKey: getImageDetailQueryKey(imageId, carry.image),
    queryFn: ({ signal }) => getImage(imageId, { signal }, carry.image),
    enabled: canLoadDetail,
    placeholderData: carry.image,
    staleTime: IMAGE_DETAIL_STALE_TIME_MS,
  })
  const image = detailQuery.data ?? carry.image
  const isSettled = !canLoadDetail || detailQuery.isError || !detailQuery.isPlaceholderData
  const name = getDownloadName(image.original_file_path, image.composite_hash)
  const thumbnailUrl = image.thumbnail_url || (image.stored_file_id && image.detail_scope_key === 'file-store' ? storedFileThumbnailUrl(image.stored_file_id) : image.image_url)

  // The strip is the page's first row and the page may open scrolled down. The wait lets the image viewer close first,
  // which puts the old scroll position back, and the narrow page turn from its results to the form.
  const rowRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (shownNonce >= carry.nonce) return
    const timer = window.setTimeout(() => {
      shownNonce = carry.nonce
      rowRef.current?.scrollIntoView({ block: 'nearest' })
    }, 150)
    return () => window.clearTimeout(timer)
  }, [carry.nonce])

  const isTicked = (key: string) => carry.done.includes(`${surface}:${key}`)
  const holdsPicture = (slot: CarryImageSlot) => slot.holds?.some((held) => held && (held === carry.drafts.original || held === carry.drafts.converted)) === true

  const placePicture = async (slot: CarryImageSlot) => {
    if (holdsPicture(slot)) return
    const kind = slot.preserveOriginal ? 'original' : 'converted'
    setLoadingSlot(slot.id)
    try {
      // A stored file whose content was replaced since it was brought is read again.
      let draft = carryIdentity(image) === carryIdentity(carry.image) ? carry.drafts[kind] : undefined
      if (!draft) {
        const saveSettings = slot.preserveOriginal
          ? undefined
          : await queryClient.ensureQueryData({ queryKey: ['image-viewer-settings'], queryFn: getImageViewerSettings })
            .then((viewerSettings) => viewerSettings.imageSave, () => undefined)
        draft = await loadImageRecordDraft(image, { saveSettings, preserveOriginal: slot.preserveOriginal })
        keepCarryDraft(carry.nonce, kind, draft)
      }
      if (await slot.place(draft) !== false && !slot.holds) markCarryDone(carry.nonce, `${surface}:${slot.id}`)
    } catch {
      showSnackbar({ message: t({ ko: '그림을 불러오지 못했어.', en: 'Could not load the picture.' }), tone: 'error' })
    } finally {
      setLoadingSlot(null)
    }
  }

  const textWrite = (key: string, label: string, missing: string, targets: Array<{ field?: CarryTextField; value: string | null }>): CarryWrite => {
    const writes = targets.flatMap(({ field, value }) => (field && value ? [{ field, value }] : []))
    return {
      key,
      label,
      missing: writes.length > 0 ? null : missing,
      asks: writes.some(({ field }) => hasText(field.value)),
      apply: (mode) => writes.forEach(({ field, value }) => writeField(field, value, mode)),
    }
  }

  const writes: CarryWrite[] = []
  if (text) {
    const brought = generationTextFromImage(image, { nai: text.nai === true, inlineCharacters: text.inlineCharacters === true })
    writes.push(
      textWrite('prompt', t({ ko: '프롬프트', en: 'Prompt' }), t({ ko: '프롬프트가 없어', en: 'It has no prompt' }), [
        { field: text.positive, value: brought.positive },
        { field: text.negative, value: brought.negative },
      ]),
      textWrite('tags', t({ ko: '태그', en: 'Tags' }), t({ ko: '태그가 없어', en: 'It has no tags' }), [
        { field: text.positive, value: getImageAutoPromptCopyText(image) },
      ]),
    )
  }
  if (settings) {
    const brought = settings(image)
    writes.push({
      key: 'settings',
      label: t({ ko: '설정', en: 'Settings' }),
      missing: brought ? null : t({ ko: '가져올 설정이 없어', en: 'It has no settings to bring' }),
      asks: brought?.asks === true,
      apply: (mode) => brought?.apply(mode),
    })
  }

  const write = (target: CarryWrite, mode: CarryMode) => {
    target.apply(mode)
    markCarryDone(carry.nonce, `${surface}:${target.key}`)
  }

  // Brought by the icon of a prompt or tag heading: write it now, or ask when the field is filled.
  const writePending = useEffectEvent(() => {
    const asked = takeCarryPending(carry.nonce)
    const target = writes.find((item) => item.key === asked)
    if (!target || target.missing) return
    if (target.asks) setOpenMenu(target.key)
    else write(target, 'replace')
  })
  const canWritePending = carry.pending !== null && isSettled && text !== undefined
  useEffect(() => {
    if (canWritePending) writePending()
  }, [canWritePending])

  const shownSlots = canPick ? slots : []
  return (
    <div ref={rowRef} className="mb-6 flex shrink-0 scroll-mt-[calc(var(--theme-shell-header-height)+1rem)] gap-3 border-b border-line pb-4 max-sm:flex-wrap">
      {thumbnailUrl ? <img src={thumbnailUrl} alt="" draggable={false} className="size-14 shrink-0 rounded-sm object-cover max-sm:size-10" /> : null}
      {/* Phones: the name stays beside the picture and the buttons take the whole width below. */}
      <div className="min-w-0 flex-1 space-y-2 max-sm:contents">
        <div className="flex min-w-0 items-center gap-2 max-sm:flex-1">
          <Text variant="body" className="min-w-0 flex-1 truncate" title={name}>{name}</Text>
          <IconButton size="icon-sm" variant="ghost" className="-my-1.5" label={t({ ko: '치우기', en: 'Put away' })} onClick={dropGenerationCarry}><X /></IconButton>
        </div>
        {shownSlots.length > 0 || writes.length > 0 ? (
          <div className="flex flex-wrap gap-2 max-sm:basis-full">
            {shownSlots.map((slot, index) => {
              const ticked = slot.holds ? holdsPicture(slot) : isTicked(slot.id)
              return (
                // The gap between pictures and texts belongs to the last picture button, so a wrapped row starts at the edge.
                <span key={slot.id} className={cn('inline-flex max-w-full min-w-0', index === shownSlots.length - 1 && writes.length > 0 && 'mr-4')}>
                  <WithReason reason={ticked ? undefined : slot.disabledReason}>
                    <CarryButton
                      ticked={ticked}
                      loading={loadingSlot === slot.id}
                      disabled={loadingSlot !== null || (!ticked && Boolean(slot.disabledReason))}
                      onClick={() => void placePicture(slot)}
                      label={slot.label}
                    />
                  </WithReason>
                </span>
              )
            })}
            {writes.map((item) => (
              <CarryWriteButton
                key={item.key}
                label={item.label}
                ticked={isTicked(item.key)}
                disabled={loadingSlot !== null || !isSettled || item.missing !== null}
                reason={isSettled ? item.missing : null}
                asks={item.asks && !item.missing}
                open={openMenu === item.key}
                onOpenChange={(open) => setOpenMenu(open ? item.key : null)}
                onWrite={(mode) => write(item, mode)}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  )
}

/** Writes at once, or asks 바꾸기 / 뒤에 붙이기 first when that touches a filled field. `reason`: why it is disabled. */
function CarryWriteButton({ label, ticked = false, disabled = false, reason, asks, open, onOpenChange, onWrite }: {
  label: string
  ticked?: boolean
  disabled?: boolean
  reason: string | null
  asks: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onWrite: (mode: CarryMode) => void
}) {
  const { t } = useI18n()
  if (!asks) return <WithReason reason={reason}><CarryButton label={label} ticked={ticked} disabled={disabled} onClick={() => onWrite('replace')} /></WithReason>
  return (
    <ActionMenuButton
      label={label}
      align="start"
      open={open}
      onOpenChange={onOpenChange}
      trigger={<CarryButton label={label} ticked={ticked} disabled={disabled} />}
      entries={[
        { key: 'replace', icon: RefreshCw, label: t({ ko: '바꾸기', en: 'Replace' }), onSelect: () => onWrite('replace') },
        { key: 'append', icon: PenLine, label: t({ ko: '뒤에 붙이기', en: 'Add to the end' }), onSelect: () => onWrite('append') },
      ]}
    />
  )
}

function CarryButton({ label, ticked, loading = false, ...props }: ComponentProps<typeof Button> & { label: string; ticked: boolean; loading?: boolean }) {
  return (
    <Button type="button" variant="secondary" size="sm" className="min-w-0 shrink" aria-pressed={ticked} data-pressed={ticked ? 'true' : undefined} {...props}>
      {loading ? <Spinner /> : ticked ? <Check /> : null}
      <span className="truncate" title={label}>{label}</span>
    </Button>
  )
}

/** A disabled button swallows hover, so a span carries the "why" tooltip. */
function WithReason({ reason, children }: { reason?: string | null; children: ReactElement }) {
  return reason ? <Tip content={reason}><span className="inline-flex min-w-0" tabIndex={0}>{children}</span></Tip> : children
}

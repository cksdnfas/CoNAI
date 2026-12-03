import { useEffect, useRef, useState, type RefObject } from 'react'
import { useMutation } from '@tanstack/react-query'
import { ChevronDown, Image, Link, Trash2, Wand } from 'lucide-react'
import { NameDialog } from '@/components/common/entry-dialogs'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Spinner } from '@/components/ui/loading-state'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { AttachModal } from '@/features/attach/attach-modal'
import { useAttachAccess } from '@/features/attach/use-attach-access'
import { useI18n } from '@/i18n'
import { downloadChatProfileAsset, importChatProfileAssetFromFileStore, uploadChatProfileAsset, type ChatAssetUploadTarget, type ChatProfileAssetResult } from '@/lib/api-codex-chat'
import { getErrorMessage } from '@/lib/error-message'
import { characterGroupName } from './chat-profile-asset-slots'

export const PROFILE_IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'
const FILE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif']

/** All import paths end in the same library pipeline before changing the draft. */
export function useChatProfileAssetImport(onChange: (hash: string) => void, onBusyChange: (busy: boolean) => void) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const active = useRef(true)
  const busy = useRef(false)
  const reportBusy = useRef(onBusyChange)
  reportBusy.current = onBusyChange
  useEffect(() => {
    active.current = true
    return () => { active.current = false; if (busy.current) { busy.current = false; reportBusy.current(false) } }
  }, [])
  return useMutation({
    mutationFn: (task: () => Promise<ChatProfileAssetResult>) => task(),
    onMutate: () => { busy.current = true; reportBusy.current(true) },
    onSuccess: (result) => { if (active.current) onChange(result.compositeHash) },
    onError: (error) => { if (active.current) showSnackbar({ message: getErrorMessage(error, t({ ko: '이미지를 가져오지 못했어.', en: 'Could not import the image.' })), tone: 'error' }) },
    onSettled: () => { if (busy.current) { busy.current = false; reportBusy.current(false) } },
  })
}

/**
 * The one "이미지 바꾸기 ▾" menu of reference images, avatars, expression slots and backgrounds: pick one in the attach
 * window (upload, library, file store), import from a URL, generate (`onGenerate`) or clear (`onClear`). Imports land
 * with the `target` (a profile's character name, or a library setting, resolved when the import starts so a new one
 * can be saved first); without a target only the library pick and the owner's own entries are offered.
 */
export function ChatProfileAssetInput({ target, libraryGroupId = null, onChange, onBusyChange, uploadRef, uploadEntry = true, busy = false, label, ariaLabel, iconOnly = false, variant = 'secondary', size = 'sm', onGenerate, generateLabel, generateBlocked = null, onClear, clearLabel }: {
  target: ChatAssetUploadTarget | (() => Promise<ChatAssetUploadTarget>) | null
  /** The group the library pick opens at (a library setting's candidates); otherwise a profile's own folder. */
  libraryGroupId?: number | null
  onChange: (hash: string) => void
  onBusyChange: (busy: boolean) => void
  busy?: boolean
  uploadRef?: RefObject<HTMLInputElement | null>
  /** False when the owner shows its own upload key (wired through `uploadRef`), so the window does not repeat it. */
  uploadEntry?: boolean
  /** The menu key's words (default 이미지 바꾸기). */
  label?: string
  ariaLabel?: string
  iconOnly?: boolean
  variant?: 'secondary' | 'ghost' | 'overlay'
  size?: 'sm' | 'compact'
  /** Adds "새로 생성". */
  onGenerate?: () => void
  generateLabel?: string
  /** Why generating cannot start now (the entry shows it, disabled). */
  generateBlocked?: string | null
  /** Adds "이미지 지우기" (there is an image to clear). */
  onClear?: () => void
  clearLabel?: string
}) {
  const { t } = useI18n()
  const { canViewImages } = useImagePermissions()
  const { showSnackbar } = useSnackbar()
  const localRef = useRef<HTMLInputElement>(null)
  const fileRef = uploadRef ?? localRef
  const { canAttach, canBrowseLibrary } = useAttachAccess()
  const [picking, setPicking] = useState(false)
  const [urlOpen, setUrlOpen] = useState(false)
  const [url, setUrl] = useState('')
  const mutation = useChatProfileAssetImport(onChange, onBusyChange)
  const disabled = busy || mutation.isPending || !canViewImages
  const uploads = Boolean(target) && uploadEntry && canAttach
  const resolve = async () => (typeof target === 'function' ? target() : target!)
  const upload = (file: File) => mutation.mutate(async () => uploadChatProfileAsset(file, await resolve()))
  // A profile's own images sit in "채팅 캐릭터/<name>" (characterMediaGroupPath on the server).
  const initialGroupPath = target && typeof target !== 'function' && 'characterName' in target ? `채팅 캐릭터/${characterGroupName(target.characterName)}` : undefined
  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {iconOnly ? <IconButton size="icon-sm" variant={variant} label={ariaLabel ?? label ?? t({ ko: '이미지 바꾸기', en: 'Change image' })} disabled={busy || mutation.isPending}>{mutation.isPending ? <Spinner className="size-3.5" /> : <Image />}</IconButton> : <Button size={size} variant={variant} aria-label={ariaLabel} disabled={busy || mutation.isPending}>
          {label ?? t({ ko: '이미지 바꾸기', en: 'Change image' })}
          {mutation.isPending ? <Spinner className="size-3.5" /> : <ChevronDown />}
        </Button>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-52">
        {canBrowseLibrary || uploads ? <DropdownMenuItem disabled={disabled} onSelect={() => setPicking(true)}><Image />{t({ ko: '이미지 고르기', en: 'Choose image' })}</DropdownMenuItem> : null}
        {target && canAttach ? <DropdownMenuItem disabled={disabled} onSelect={() => setUrlOpen(true)}><Link />{t({ ko: 'URL로 가져오기', en: 'Import from URL' })}</DropdownMenuItem> : null}
        {onGenerate ? (
          <DropdownMenuItem disabled={busy || Boolean(generateBlocked)} onSelect={onGenerate}>
            <Wand />
            <span className="flex min-w-0 flex-col">
              <span>{generateLabel ?? t({ ko: '새로 생성', en: 'Generate' })}</span>
              {generateBlocked ? <span className="text-xs text-muted-foreground">{generateBlocked}</span> : null}
            </span>
          </DropdownMenuItem>
        ) : null}
        {onClear ? <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={busy} onSelect={onClear}><Trash2 />{clearLabel ?? t({ ko: '이미지 지우기', en: 'Remove image' })}</DropdownMenuItem>
        </> : null}
      </DropdownMenuContent>
    </DropdownMenu>
    <input ref={fileRef} type="file" accept={PROFILE_IMAGE_ACCEPT} className="hidden" disabled={disabled || !canAttach} onChange={(event) => {
      const file = event.target.files?.[0]
      event.target.value = ''
      if (file && !disabled) upload(file)
    }} />
    {urlOpen ? (
      <NameDialog
        open
        title={t({ ko: 'URL로 가져오기', en: 'Import from URL' })}
        label={t({ ko: '이미지 URL', en: 'Image URL' })}
        submitLabel={t({ ko: '가져오기', en: 'Import' })}
        value={url}
        busy={mutation.isPending}
        onChange={setUrl}
        onClose={() => { setUrlOpen(false); setUrl('') }}
        onSubmit={() => {
          if (disabled) return
          const link = url.trim()
          mutation.mutate(async () => downloadChatProfileAsset(link, await resolve()), { onSuccess: () => { setUrlOpen(false); setUrl('') } })
        }}
      />
    ) : null}
    {picking ? (
      <AttachModal
        title={t({ ko: '이미지 고르기', en: 'Choose image' })}
        onClose={() => setPicking(false)}
        upload={uploads ? { accept: PROFILE_IMAGE_ACCEPT, onPick: ([file]) => { setPicking(false); if (!disabled) upload(file) } } : undefined}
        library={{ maxCount: 1, mediaKind: 'image', initialGroupId: libraryGroupId ?? undefined, initialGroupPath, onPick: ([item]) => { setPicking(false); if (!disabled) onChange(item.compositeHash) } }}
        files={target ? {
          accept: FILE_EXTENSIONS,
          pickLabel: () => t({ ko: '선택', en: 'Select' }),
          onPick: (items) => {
            if (disabled) return
            if (items.length !== 1) { showSnackbar({ message: t({ ko: '이미지 한 장을 골라줘.', en: 'Choose one image.' }), tone: 'error' }); return }
            setPicking(false)
            const fileId = items[0].id
            mutation.mutate(async () => importChatProfileAssetFromFileStore(fileId, await resolve()))
          },
        } : undefined}
      />
    ) : null}
  </>
}

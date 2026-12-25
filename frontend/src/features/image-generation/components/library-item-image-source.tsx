import { Activity, useId, useState } from 'react'
import { Palette, UserRound } from 'lucide-react'
import { ImageChoiceGrid } from '@/components/common/image-choice-grid'
import { Button } from '@/components/ui/button'
import { EditorFooter } from '@/components/ui/editor-footer'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { Text } from '@/components/ui/text'
import { ArtStylePickerContent } from '@/features/art-styles/components/art-style-picker-dialog'
import { characterImageUrl, characterThumbnailUrl } from '@/features/characters/character-library-shared'
import { CharacterSettingPickerContent } from '@/features/characters/components/character-setting-picker-dialog'
import { useI18n } from '@/i18n'
import { artStyleImageUrl, artStyleThumbnailUrl, type ArtStyle } from '@/lib/api-art-styles'
import type { CharacterSetting } from '@/lib/api-character-library'
import { characterSettingImages } from '../character-setting-load'

/** One image of a character setting or an art style, picked to go into an image slot. */
export type LibraryItemImage = { url: string; name: string; libraryHash?: string }

type Picked = { kind: 'character'; setting: CharacterSetting } | { kind: 'style'; style: ArtStyle }

/** Keep the list and its filters while choosing among several images in the same tab. */
export function LibraryItemImageSource({ kind, busy, onPick }: { kind: 'character' | 'style'; busy: boolean; onPick: (image: LibraryItemImage) => void }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const captionId = useId()
  const [picked, setPicked] = useState<Picked | null>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const isCharacter = kind === 'character'
  const Icon = isCharacter ? UserRound : Palette

  const load = (item: Picked, key: string) => onPick(item.kind === 'character'
    ? { url: characterImageUrl(key), name: item.setting.name, libraryHash: key }
    : { url: artStyleImageUrl(item.style.id, key), name: item.style.title, libraryHash: undefined })

  const choose = (item: Picked) => {
    const images = item.kind === 'character' ? characterSettingImages(item.setting) : item.style.images
    const first = images[0]
    if (!first) {
      showSnackbar({ message: t({ ko: '등록된 이미지가 없어.', en: 'No images registered.' }), tone: 'info' })
      return
    }
    const key = 'hash' in first ? first.hash : first.id
    if (images.length === 1) return load(item, key)
    setPicked(item)
    setChosen(key)
  }

  const images = !picked ? [] : picked.kind === 'character'
    ? characterSettingImages(picked.setting).map((image, index, all) => ({ key: image.hash, src: characterThumbnailUrl(image.hash), marked: image.isReference, label: `${image.category ?? t({ ko: '이미지', en: 'Image' })} ${index + 1}/${all.length}` }))
    : picked.style.images.map((image, index, all) => ({ key: image.id, src: artStyleThumbnailUrl(picked.style.id, image.id), marked: index === 0, label: `${index === 0 ? t({ ko: '대표', en: 'Cover' }) : t({ ko: '이미지', en: 'Image' })} ${index + 1}/${all.length}` }))
  const name = !picked ? '' : picked.kind === 'character' ? picked.setting.name : picked.style.title

  return (
    <>
      <Activity mode={picked ? 'hidden' : 'visible'}>
        {isCharacter
          ? <CharacterSettingPickerContent busy={busy} onPick={(setting) => choose({ kind: 'character', setting })} />
          : <ArtStylePickerContent busy={busy} onPick={(style) => choose({ kind: 'style', style })} />}
      </Activity>
      {picked ? (
        <>
          <div className="space-y-3">
            <div className="flex items-center gap-2">
              <Text as="span" variant="label" id={captionId} className="min-w-0 flex-1 truncate">{name}</Text>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => setPicked(null)}>
                {isCharacter ? t({ ko: '다른 캐릭터 고르기', en: 'Choose another character' }) : t({ ko: '다른 스타일 고르기', en: 'Choose another style' })}
              </Button>
            </div>
            <ImageChoiceGrid labelledBy={captionId} disabled={busy} chosen={chosen ? [chosen] : []} onToggle={(key) => setChosen((current) => (current === key ? null : key))} images={images}
              fallback={<span className="flex size-full items-center justify-center text-muted-foreground"><Icon className="size-6" /></span>} />
          </div>
          <EditorFooter onSave={() => { if (chosen) load(picked, chosen) }} canSave={Boolean(chosen) && !busy} saving={busy} saveLabel={t({ ko: '불러오기', en: 'Load' })} />
        </>
      ) : null}
    </>
  )
}

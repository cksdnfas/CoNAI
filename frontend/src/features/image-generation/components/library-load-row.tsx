import type { ReactNode } from 'react'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { resolveAccountDraftOwner } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { useHeldGenerationItem } from '../history-settings-load-store'
import { ArtStyleLoadButton, type ArtStyleLoad } from './art-style-load-button'
import { CharacterSettingLoadButton, type CharacterSettingLoad, type CharacterSettingLoadTarget } from './character-setting-load-button'

/**
 * "캐릭터 불러오기" and "스타일 불러오기" of a generation form (NAI, Codex, ComfyUI), in one place: on the file name's
 * line (`leading`) when the layout shows it, otherwise right-aligned above the form's fields. Every form gives the
 * same kinds of targets; it writes what was loaded with its own setters.
 */
export function LibraryLoadRow({ leading, textTargets, stylePositiveTargets = textTargets, styleNegativeTargets = [], defaultStyleNegativeTargetId, referenceTargets, takesHeldItem = true, onCharacterLoad, onStyleLoad }: {
  /** The file name field, sharing the line. */
  leading?: ReactNode
  /** Where a character's appearance tags can go. */
  textTargets: CharacterSettingLoadTarget[]
  /** Where a style's positive prompt can go (default: `textTargets`). */
  stylePositiveTargets?: CharacterSettingLoadTarget[]
  /** Where a style's negative prompt can go; empty: the form has none. */
  styleNegativeTargets?: CharacterSettingLoadTarget[]
  defaultStyleNegativeTargetId?: string | null
  /** Where the images can go; a `multiple` target takes several. */
  referenceTargets: CharacterSettingLoadTarget[]
  /** false: 생성에 쓰기 of the library does not land here (public pages, module graph). */
  takesHeldItem?: boolean
  onCharacterLoad: (load: CharacterSettingLoad) => void
  onStyleLoad: (load: ArtStyleLoad) => void
}) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const heldItem = useHeldGenerationItem(resolveAccountDraftOwner(useAuthStatusQuery().data))
  const heldCharacter = takesHeldItem && textTargets.length > 0 && heldItem?.kind === 'character' ? heldItem : null
  const heldStyle = takesHeldItem && stylePositiveTargets.length > 0 && heldItem?.kind === 'style' ? heldItem : null
  // Nobody pressed anything here for an item sent by 생성에 쓰기, and its field may be out of sight.
  const tellPlaced = (name: string, places: Array<CharacterSettingLoadTarget | null | undefined>) => {
    const labels = new Set(places.flatMap((place) => (place ? [place.label] : [])))
    showSnackbar({ message: [t({ ko: '‘{name}’ 넣었어', en: 'Added ‘{name}’' }, { name }), ...labels].join(' · '), tone: 'info' })
  }
  const loadCharacter = (load: CharacterSettingLoad) => {
    onCharacterLoad(load)
    if (heldCharacter) tellPlaced(load.setting.name, [load.appearance ? textTargets.find((target) => target.id === load.textTargetId) : null, load.referenceTarget])
  }
  const loadStyle = (load: ArtStyleLoad) => {
    onStyleLoad(load)
    if (heldStyle) tellPlaced(load.style.title, [
      load.positive ? stylePositiveTargets.find((target) => target.id === load.positiveTargetId) : null,
      styleNegativeTargets.find((target) => target.id === load.negativeTargetId),
      load.referenceTarget,
    ])
  }
  const hasTargets = textTargets.length > 0 || referenceTargets.length > 0
  if (!hasTargets && !leading) return null
  return (
    <div className="flex items-center gap-1">
      {leading ? <div className="min-w-0 flex-1">{leading}</div> : null}
      {hasTargets ? (
        <div className="ml-auto flex shrink-0 gap-1">
          <CharacterSettingLoadButton label={t({ ko: '캐릭터 불러오기', en: 'Load character' })} textTargets={textTargets} referenceTargets={referenceTargets} heldItem={heldCharacter} onLoad={loadCharacter} />
          <ArtStyleLoadButton positiveTargets={stylePositiveTargets} negativeTargets={styleNegativeTargets} defaultNegativeTargetId={defaultStyleNegativeTargetId} referenceTargets={referenceTargets} heldItem={heldStyle} onLoad={loadStyle} />
        </div>
      ) : null}
    </div>
  )
}

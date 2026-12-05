import { GroupModel } from '../../models/Group'
import { RatingScoreModel } from '../../models/RatingScore'
import { listArtStyles } from '../artStyles'
import { listCharacterSettings } from '../characterLibrary'
import { GroupPathService } from '../groupPathService'
import type { NodeOption, NodeOptionSource } from './node-option-sources'

/** Every page of a library list (the services cap a page at 200), names only. */
function allPages<T>(page: (offset: number) => { items: T[]; hasMore: boolean }): T[] {
  const items: T[] = []
  for (let offset = 0, more = true; more; offset = items.length) {
    const result = page(offset)
    items.push(...result.items)
    more = result.hasMore && result.items.length > 0
  }
  return items
}

/** Option lists for the character and art style libraries, image groups and rating tiers. */
export const ASSET_NODE_OPTION_SOURCES: Record<string, NodeOptionSource> = {
  character_settings: (): NodeOption[] => allPages((offset) => listCharacterSettings({ limit: 200, offset }, false))
    .map((setting) => ({ value: String(setting.id), label: setting.name })),
  art_styles: (): NodeOption[] => allPages((offset) => listArtStyles({ limit: 200, offset }, false))
    .map((style) => ({ value: String(style.id), label: style.title })),
  library_groups: (): NodeOption[] => GroupModel.findAllWithStats()
    .map((group) => ({ value: String(group.id), label: GroupPathService.getPathLabel(group.id) ?? group.name }))
    .sort((left, right) => left.label.localeCompare(right.label)),
  rating_tiers: (): NodeOption[] => RatingScoreModel.getAllTiers().map((tier) => ({ value: String(tier.id), label: tier.tier_name })),
}

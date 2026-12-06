import { IMAGE_API_MODELS_SOURCE } from './module-graph-node-option-values'
import type { ModuleGraphNode } from './module-graph-types'
import { resolveNodeInputValue } from './module-graph-value-utils'

/** The input key that names a character library setting by id (picked from the library, not typed). */
export const CHARACTER_SETTING_INPUT_KEY = 'character_setting_id'

/**
 * Inputs a node takes one of, never both: a chat profile or a character library setting (generate with a chat
 * generation preset). Giving one a value clears the other on that node.
 */
const EXCLUSIVE_INPUT_PARTNERS: Readonly<Record<string, string>> = {
  profile_id: CHARACTER_SETTING_INPUT_KEY,
  [CHARACTER_SETTING_INPUT_KEY]: 'profile_id',
}

/**
 * The node's input values after setting `portKey` (`undefined` removes it), without the partner input the new value
 * excludes.
 */
export function setExclusiveNodeInputValue(node: ModuleGraphNode, portKey: string, value: unknown) {
  const values = { ...node.data.inputValues, [portKey]: value }
  if (value === undefined) delete values[portKey]
  const partner = EXCLUSIVE_INPUT_PARTNERS[portKey]
  const hasValue = value !== undefined && value !== null && value !== ''
  const takesBoth = partner && (node.data.module.exposed_inputs ?? []).some((port) => port.key === partner)
  if (hasValue && takesBoth) delete values[partner]
  // An outfit names one of the setting's outfits, so it leaves with the setting (a profile wears its own outfit).
  if (portKey === CHARACTER_SETTING_INPUT_KEY ? !hasValue : portKey === 'profile_id' && hasValue) delete values.character_outfit
  // An image API model names one provider's model, so it leaves when the provider the node runs with changes.
  const picksImageApiModel = node.data.module.ui_schema?.some((field) => field.key === 'model' && field.options_source === IMAGE_API_MODELS_SOURCE)
  if (portKey === 'provider' && picksImageApiModel
    && resolveNodeInputValue(node.data, 'provider') !== resolveNodeInputValue({ module: node.data.module, inputValues: values }, 'provider')) delete values.model
  return values
}

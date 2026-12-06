import type { ModuleUiFieldDefinition } from '@/lib/api-module-graph'
import { resolveModuleGraphNodeLayout } from './components/module-graph-node-card-operation-registry'
import { getModuleOperationKey } from './module-graph-module-helpers'
import type { ModuleGraphNode, ModuleGraphNodeData } from './module-graph-types'
import { hasMeaningfulValue } from './module-graph-value-utils'

/** Inputs a node card edits with its own controls (preset pickers) instead of a plain row. */
const NODE_CONTROL_KEYS: Readonly<Record<string, readonly string[]>> = {
  'system.load_llm_preset': ['preset_type', 'preset_name'],
}

/**
 * Whether a node field shows under its `visible_when` rule: the field it follows (that field's default while unset)
 * holds one of the listed values, or a link feeds either field (the value is then known only at run time). The card
 * and the panel both ask here; a hidden field keeps its saved value.
 */
export function isNodeFieldShown(data: ModuleGraphNodeData, key: string) {
  const rule = data.module.ui_schema?.find((field) => field.key === key)?.visible_when
  const linked = data.connectedInputKeys ?? []
  if (!rule || linked.includes(key) || linked.includes(rule.key)) return true
  const stored = data.inputValues?.[rule.key]
  const value = hasMeaningfulValue(stored)
    ? stored
    : data.module.exposed_inputs?.find((port) => port.key === rule.key)?.default_value ?? data.module.ui_schema?.find((field) => field.key === rule.key)?.default_value
  return rule.values.includes(String(value))
}

/**
 * Whether a value is edited right on the node card (selects, live-list pickers, numbers, switches, one-line text and
 * the node's own pickers). The side panel leaves those out so one value never has two editors; long text, JSON,
 * images, lists and composite editors stay in the panel.
 */
export function isEditedOnNodeCard(node: ModuleGraphNode, port: Pick<ModuleUiFieldDefinition, 'key' | 'data_type'>, uiField?: ModuleUiFieldDefinition | null) {
  if (uiField?.node_editor) return false
  const operationKey = getModuleOperationKey(node.data.module)
  if (operationKey && NODE_CONTROL_KEYS[operationKey]?.includes(port.key)) return true
  if (uiField?.options_source) return true
  if (uiField?.ui_hint === 'group_path') return true
  if (node.data.module.engine_type === 'nai' && port.key === 'model') return true
  if (uiField?.data_type === 'select' && Array.isArray(uiField.options) && uiField.options.length > 0) return true
  if (port.data_type === 'number' || port.data_type === 'boolean') return true
  if (uiField?.data_type === 'number' || uiField?.data_type === 'boolean') return true
  return (port.data_type === 'text' || port.data_type === 'any') && uiField?.ui_hint === 'inline'
}

/**
 * Whether the node card edits a setting that is not an input port (operator, mode, separator…). A card with its own
 * layout places its settings and leaves long text and JSON to the panel; the default card shows the ones a row can
 * edit. The side panel shows the rest, so the card and the panel never both edit one setting on a desktop.
 */
export function isSettingEditedOnNodeCard(node: ModuleGraphNode, field: ModuleUiFieldDefinition) {
  if (resolveModuleGraphNodeLayout(node.data.module) === 'default') return isEditedOnNodeCard(node, field, field)
  return !field.node_editor && field.data_type !== 'json' && field.data_type !== 'prompt'
}

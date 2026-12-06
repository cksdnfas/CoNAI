import type { GraphWorkflowExposedInput, ModuleDefinitionRecord } from '@/lib/api-module-graph'
import { normalizeOptionalString } from '@/lib/primitive-normalizers'
import { buildWorkflowExposedInputId } from './module-graph-workflow-input-ids'
import { getModuleBaseDisplayName, getModuleNodeDisplayLabel, getModuleOperationKey, normalizeModulePortDescription } from './module-graph-module-helpers'
import { resolveNodeOptionSource } from './module-graph-node-option-values'
import { parseHandleId } from './module-graph-ports'
import type { ModuleGraphEdge, ModuleGraphNode } from './module-graph-types'
import { hasMeaningfulValue } from './module-graph-value-utils'

export const WORKFLOW_INPUT_ENABLED_KEY = '__workflow_input_enabled'
export const WORKFLOW_INPUT_LABEL_KEY = '__workflow_input_label'
export const WORKFLOW_INPUT_DESCRIPTION_KEY = '__workflow_input_description'
export const WORKFLOW_INPUT_REQUIRED_KEY = '__workflow_input_required'
/** Fixed run-input key (MCP, chat presets and run values name the input by it); empty keeps `node:port`. */
export const WORKFLOW_INPUT_KEY_KEY = '__workflow_input_key'

const CONSTANT_INPUT_OPERATION_KEYS = new Set([
  'system.constant_text',
  'system.constant_prompt',
  'system.constant_json',
  'system.constant_image',
  'system.constant_video',
  'system.constant_audio',
  'system.constant_number',
  'system.constant_boolean',
])

function normalizeBooleanFlag(value: unknown) {
  if (typeof value === 'boolean') {
    return value
  }

  if (typeof value === 'string') {
    const normalizedValue = value.trim().toLowerCase()
    if (normalizedValue === 'true') return true
    if (normalizedValue === 'false') return false
  }

  return false
}

/** Resolve whether one module can act as a graph-defined workflow input source. */
export function isWorkflowInputSourceModule(module: ModuleDefinitionRecord) {
  return module.engine_type === 'system' && CONSTANT_INPUT_OPERATION_KEYS.has(getModuleOperationKey(module) ?? '')
}

/** Resolve the single exposed input port used by one constant-input node. */
export function getWorkflowInputSourcePort(node: ModuleGraphNode) {
  if (!isWorkflowInputSourceModule(node.data.module)) {
    return null
  }

  return node.data.module.exposed_inputs[0] ?? null
}

/** Resolve whether one node is currently marked for workflow-run input exposure. */
export function isWorkflowInputEnabledForNode(node: ModuleGraphNode) {
  return normalizeBooleanFlag(node.data.inputValues?.[WORKFLOW_INPUT_ENABLED_KEY])
}

/** A run input is required unless its node turns that off. */
export function isWorkflowInputRequiredForNode(node: ModuleGraphNode) {
  const flag = node.data.inputValues?.[WORKFLOW_INPUT_REQUIRED_KEY]
  return flag === undefined || normalizeBooleanFlag(flag)
}

function normalizeWorkflowSelectOptions(options: unknown) {
  return Array.isArray(options)
    ? options
        .map((option) => (typeof option === 'string' ? option : option && typeof option === 'object' ? String((option as { value?: unknown }).value ?? '') : ''))
        .filter((option) => option.trim().length > 0)
    : undefined
}

/**
 * The ui field of a port this node feeds, preferring one with a live list (a character list for `profile_id`) or a
 * special picker hint (`group_path`). The list is the one the fed node picks from (an image API node's provider models);
 * fed nodes that pick from different narrowings of one list share the whole list.
 */
function findFedUiField(node: ModuleGraphNode, nodes: ModuleGraphNode[], edges: ModuleGraphEdge[]) {
  const fed = edges.flatMap((edge) => {
    if (edge.source !== node.id) return []
    const portKey = parseHandleId(edge.targetHandle)?.portKey
    const targetNode = nodes.find((candidate) => candidate.id === edge.target)
    const field = targetNode?.data.module.ui_schema?.find((entry) => entry.key === portKey)
    if (!targetNode || !field) return []
    const linkedKeys = edges.flatMap((link) => (link.target === targetNode.id ? [parseHandleId(link.targetHandle)?.portKey ?? ''] : []))
    return [{ field, source: field.options_source ? resolveNodeOptionSource(targetNode.data, field.options_source, linkedKeys) : undefined }]
  })
  const listed = fed.find(({ field }) => field.options_source)
  if (listed) {
    const agreed = fed.every(({ field, source }) => field.options_source !== listed.field.options_source || source === listed.source)
    return { ...listed.field, options_source: agreed ? listed.source : listed.field.options_source }
  }
  return (fed.find(({ field }) => field.ui_hint === 'group_path') ?? fed[0])?.field
}

/** Build one runtime-exposed input definition from one configured node; the run form picks it as the port it feeds does. */
export function buildWorkflowInputDefinitionFromNode(node: ModuleGraphNode, nodes: ModuleGraphNode[], edges: ModuleGraphEdge[]): GraphWorkflowExposedInput | null {
  const sourcePort = getWorkflowInputSourcePort(node)
  if (!sourcePort || !isWorkflowInputEnabledForNode(node)) {
    return null
  }

  const uiField = node.data.module.ui_schema?.find((field) => field.key === sourcePort.key)
  const fedField = findFedUiField(node, nodes, edges)
  const nodeDisplayLabel = getModuleNodeDisplayLabel(node)
  // A value node has one port, so its name says it all; older saves stored "<node> · <port>" as the label.
  const savedLabel = normalizeOptionalString(node.data.inputValues?.[WORKFLOW_INPUT_LABEL_KEY])
  const label = savedLabel && savedLabel !== `${nodeDisplayLabel} · ${sourcePort.label}` ? savedLabel : nodeDisplayLabel
  const description = normalizeOptionalString(node.data.inputValues?.[WORKFLOW_INPUT_DESCRIPTION_KEY])
    ?? normalizeModulePortDescription(sourcePort.description)
    ?? undefined
  // A text value fed into a port with fixed choices (an image size, a quality) is picked from the same list.
  const fedOptions = (sourcePort.data_type === 'text' || sourcePort.data_type === 'prompt') && !fedField?.options_source
    ? normalizeWorkflowSelectOptions(fedField?.options)
    : undefined

  return {
    id: normalizeOptionalString(node.data.inputValues?.[WORKFLOW_INPUT_KEY_KEY]) ?? buildWorkflowExposedInputId(node.id, sourcePort.key),
    node_id: node.id,
    port_key: sourcePort.key,
    label,
    data_type: sourcePort.data_type,
    ui_data_type: fedOptions?.length ? 'select' : uiField?.data_type,
    description,
    required: isWorkflowInputRequiredForNode(node),
    placeholder: fedField?.ui_hint === 'group_path' && fedField.placeholder ? fedField.placeholder : (uiField?.placeholder || sourcePort.label),
    // An untouched node runs with its module default, as the server resolves it.
    default_value: node.data.inputValues?.[sourcePort.key] ?? sourcePort.default_value ?? uiField?.default_value,
    options: fedOptions?.length ? fedOptions : normalizeWorkflowSelectOptions(uiField?.options),
    options_source: fedField?.options_source,
    allow_custom_value: fedOptions?.length && fedField?.allow_custom_value === true ? true : undefined,
    ui_hint: uiField?.ui_hint ?? (fedField?.ui_hint === 'group_path' ? 'group_path' : undefined),
    min: fedField?.min,
    max: fedField?.max,
    step: fedField?.step,
    module_id: node.data.module.id,
    module_name: getModuleBaseDisplayName(node.data.module),
  }
}

/** A run input's label for display: saved labels like "텍스트 · 텍스트" (node and port named alike) show once. */
export function formatWorkflowInputLabel(label: string) {
  const parts = label.split(' · ')
  return parts.length === 2 && parts[0] === parts[1] ? parts[0] : label
}

/** Derive the complete workflow-run input definition list directly from configured graph nodes. */
export function deriveWorkflowExposedInputsFromNodes(nodes: ModuleGraphNode[], edges: ModuleGraphEdge[]) {
  return nodes.flatMap((node) => {
    const definition = buildWorkflowInputDefinitionFromNode(node, nodes, edges)
    return definition ? [definition] : []
  })
}

/** Required run inputs still empty, as the run form, the editor and autoruns check them; `false` and `0` are values. */
export function findMissingWorkflowRunInputs(inputDefinitions: GraphWorkflowExposedInput[], values: Record<string, unknown>) {
  return inputDefinitions.filter((definition) => definition.required && !hasMeaningfulValue(values[definition.id]))
}

/** Build default runtime-input values from one exposed-input definition list. */
export function buildWorkflowRunInputDefaults(exposedInputs: GraphWorkflowExposedInput[]) {
  return exposedInputs.reduce<Record<string, unknown>>((acc, inputDefinition) => {
    if (inputDefinition.default_value !== undefined) {
      acc[inputDefinition.id] = inputDefinition.default_value
    }
    return acc
  }, {})
}

/** Copy legacy saved workflow-input metadata into constant nodes so node-local config becomes the source of truth. */
export function applySavedWorkflowInputMetadataToNodes(
  nodes: ModuleGraphNode[],
  exposedInputs: GraphWorkflowExposedInput[] | undefined,
) {
  if (!exposedInputs || exposedInputs.length === 0) {
    return nodes
  }

  // Matched by node and port, so an input saved under a fixed key finds its node too.
  const exposedInputMap = new Map(exposedInputs.map((inputDefinition) => [buildWorkflowExposedInputId(inputDefinition.node_id, inputDefinition.port_key), inputDefinition]))

  return nodes.map((node) => {
    const sourcePort = getWorkflowInputSourcePort(node)
    if (!sourcePort) {
      return node
    }

    const defaultId = buildWorkflowExposedInputId(node.id, sourcePort.key)
    const inputDefinition = exposedInputMap.get(defaultId)
    if (!inputDefinition) {
      return node
    }

    // A saved label that only repeats the node name stays empty, so renaming the node renames the input.
    const nodeDisplayLabel = getModuleNodeDisplayLabel(node)
    const followsNodeName = inputDefinition.label === nodeDisplayLabel || inputDefinition.label === `${nodeDisplayLabel} · ${sourcePort.label}`
    const nextInputValues: Record<string, unknown> = {
      ...node.data.inputValues,
      [WORKFLOW_INPUT_ENABLED_KEY]: true,
      [WORKFLOW_INPUT_LABEL_KEY]: followsNodeName ? '' : inputDefinition.label,
      [WORKFLOW_INPUT_DESCRIPTION_KEY]: normalizeModulePortDescription(inputDefinition.description) ?? '',
      [WORKFLOW_INPUT_REQUIRED_KEY]: inputDefinition.required !== false,
      [WORKFLOW_INPUT_KEY_KEY]: inputDefinition.id === defaultId ? '' : inputDefinition.id,
    }

    if (nextInputValues[sourcePort.key] === undefined && inputDefinition.default_value !== undefined) {
      nextInputValues[sourcePort.key] = inputDefinition.default_value
    }

    return {
      ...node,
      data: {
        ...node.data,
        inputValues: nextInputValues,
      },
    }
  })
}

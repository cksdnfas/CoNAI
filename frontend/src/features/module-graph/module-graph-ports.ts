import { GRAPH_ROW_PORT_FIELDS, findGraphInputPort, getModulePortCompatibility, isGraphInputPortActive, listGraphRowInputPorts } from '@conai/shared'
import { getModuleOperationKey, getPortTypeColor } from './module-graph-module-helpers'
import type { ModuleGraphNode } from './module-graph-types'
import type { ModuleDefinitionRecord, ModulePortDataType, ModulePortDefinition } from '@/lib/api-module-graph'

export { getModulePortCompatibility }

/** Parse a React Flow handle id and recover the port key. */
export function parseHandleId(handleId?: string | null) {
  if (!handleId) {
    return null
  }

  const [direction, ...rest] = handleId.split(':')
  return {
    direction,
    portKey: rest.join(':'),
  }
}

/** Build a stable React Flow handle id for module ports. */
export function buildHandleId(direction: 'in' | 'out', portKey: string) {
  return `${direction}:${portKey}`
}


type NodePortState = { module: ModuleDefinitionRecord; inputValues?: Record<string, unknown> }

/** Input ports a link can land on: active declared inputs (a row field gives way to its rows) and the live rows. */
export function getConnectableInputPorts(state: NodePortState) {
  const rowFields = GRAPH_ROW_PORT_FIELDS[getModuleOperationKey(state.module) ?? ''] ?? {}
  return [
    ...(state.module.exposed_inputs ?? []).filter((port) => !Object.hasOwn(rowFields, port.key) && isGraphInputPortActive(state.module, state.inputValues, port)),
    ...listGraphRowInputPorts(state.module, state.inputValues),
  ]
}

/** Resolve one module port from a node/handle pair. */
export function findNodePort(node: ModuleGraphNode | undefined, direction: 'in' | 'out', portKey?: string | null): ModulePortDefinition | null {
  if (!node || !portKey) {
    return null
  }

  return direction === 'out'
    ? node.data.module.output_ports.find((port) => port.key === portKey) ?? null
    : findGraphInputPort(node.data.module, node.data.inputValues, portKey)
}

/** A port whose value is picked from a list or a custom editor takes a link only when it is dropped right on it. */
function isPickerPort(module: ModuleDefinitionRecord, port: ModulePortDefinition) {
  const field = module.ui_schema?.find((candidate) => candidate.key === port.key)
  return Boolean(field && (field.data_type === 'select' || field.options?.length || field.options_source || field.dropdown_list_name || field.node_editor))
}

/**
 * The input a link of `sourceType` takes when it was not aimed at one (new node, node body): required inputs, then
 * prompt inputs, then declaration order; an exact type beats text↔prompt only between equally ranked inputs.
 */
export function pickAutoConnectPort(ports: ModulePortDefinition[], sourceType: ModulePortDataType | null | undefined, module: ModuleDefinitionRecord) {
  let best: { port: ModulePortDefinition; rank: number } | null = null
  for (const port of ports) {
    const compatibility = getModulePortCompatibility(sourceType, port.data_type)
    if (compatibility === 'incompatible' || isPickerPort(module, port)) continue
    const rank = (port.required ? 4 : 0) + (port.data_type === 'prompt' ? 2 : 0) + (compatibility === 'exact' ? 1 : 0)
    if (!best || rank > best.rank) best = { port, rank }
  }
  return best?.port ?? null
}

/** Every link is a solid line in its source port's type color (text→prompt included); the module edge draws it. */
export function buildModuleEdgePresentation(sourcePort: ModulePortDefinition | null, targetPort: ModulePortDefinition | null): { type: string; style: { stroke: string } } {
  const dataType = sourcePort?.data_type ?? targetPort?.data_type ?? null

  return {
    type: 'module',
    style: { stroke: dataType ? getPortTypeColor(dataType) : '#94a3b8' },
  }
}

import { isGraphInputPortActive } from '@conai/shared'
import type {
  ModuleDefinitionRecord,
  ModulePortDefinition,
} from '@/lib/api-module-graph'

const MINIMAX_DIRECTOR_NODE_EDITOR = 'minimax_h3_director_dasiwa'

export function isMiniMaxDirectorInputPort(port: ModulePortDefinition) {
  return port.node_binding?.node_editor === MINIMAX_DIRECTOR_NODE_EDITOR
}

export function getMiniMaxDirectorInputPort(
  module: ModuleDefinitionRecord,
  inputValues: Record<string, unknown> | undefined,
  fieldKey: string,
  inputKey: string,
) {
  return (module.exposed_inputs ?? []).find((port) => (
    port.node_binding?.node_editor === MINIMAX_DIRECTOR_NODE_EDITOR
    && port.node_binding.field_key === fieldKey
    && port.node_binding.input_key === inputKey
    && isGraphInputPortActive(module, inputValues, port)
  )) ?? null
}

export function resolveMiniMaxDirectorLegacyOutputPortKey(module: ModuleDefinitionRecord, portKey: string) {
  if (portKey !== 'image' && portKey !== 'video') return portKey
  const isDirectorModule = module.ui_schema?.some((field) => field.node_editor === MINIMAX_DIRECTOR_NODE_EDITOR) === true
  const hasMediaOutput = module.output_ports.some((port) => port.key === 'media' && port.data_type === 'any')
  return isDirectorModule && hasMediaOutput ? 'media' : portKey
}

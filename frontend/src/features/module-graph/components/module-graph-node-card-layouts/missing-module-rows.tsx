import { useI18n } from '@/i18n'
import type { ModulePortDefinition } from '@/lib/api-module-graph'
import type { ModuleGraphNode } from '../../module-graph-shared'
import { buildInputSourceKey, useModuleGraphCanvasContext } from '../module-graph-canvas-context'
import { ModuleGraphPortHandle } from '../module-graph-port-handle'
import { NodeLinkedSource, NodeRow, NodeRowDivider, getCompactValuePreview } from '../module-graph-node-rows'
import { NodeOutputRows } from './default-port-rows'

/** A node whose module is gone: its links on ports named by their keys, its saved values as plain rows. */
export function MissingModuleRows({ id, data, connectedInputKeys, outputPorts }: {
  id: string
  data: ModuleGraphNode['data']
  connectedInputKeys: Set<string>
  outputPorts: ModulePortDefinition[]
}) {
  const { t } = useI18n()
  const { inputSources } = useModuleGraphCanvasContext()
  const inputPorts = data.module.exposed_inputs
  return (
    <>
      <NodeOutputRows id={id} ports={outputPorts} />
      {outputPorts.length > 0 && inputPorts.length > 0 ? <NodeRowDivider /> : null}
      {inputPorts.map((port) => {
        const connected = connectedInputKeys.has(port.key)
        return (
          <NodeRow
            key={port.key}
            label={port.key}
            labelTitle={port.key}
            linked={connected}
            handle={<ModuleGraphPortHandle nodeId={id} port={port} side="input" connected={connected} reveal tooltip={port.key} />}
          >
            {connected
              ? <NodeLinkedSource source={inputSources.get(buildInputSourceKey(id, port.key))} />
              : <span className="truncate pr-1.5 text-xs text-foreground">{getCompactValuePreview(data.inputValues[port.key], t)}</span>}
          </NodeRow>
        )
      })}
    </>
  )
}

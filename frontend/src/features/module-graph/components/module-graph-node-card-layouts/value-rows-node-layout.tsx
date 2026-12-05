import { useI18n } from '@/i18n'
import { normalizeKeyValueEntries } from '../module-graph-key-value-list-input'
import { NodeInputRow, NodeRowDivider } from '../module-graph-node-rows'
import type { ModuleGraphNodeLayoutProps } from '../module-graph-node-layout-renderer'
import { NodeOutputRows } from './default-port-rows'
import { KeyValueEntryRows } from './key-value-entry-rows'

/** Template and JSON build: outputs, the other inputs, then the named values (each one can also take a link). */
export function ValueRowsNodeLayout({ id, data, connectedInputKeys, uiFieldByKey, visibleOutputPorts }: ModuleGraphNodeLayoutProps) {
  const { t } = useI18n()
  const ports = data.module.exposed_inputs ?? []
  const valuesPort = ports.find((port) => port.key === 'values')

  return (
    <>
      <NodeOutputRows id={id} ports={visibleOutputPorts} />
      <NodeRowDivider />
      {ports.filter((port) => port !== valuesPort).map((port) => (
        <NodeInputRow key={port.key} nodeId={id} data={data} port={port} uiField={uiFieldByKey.get(port.key) ?? null} connected={connectedInputKeys.has(port.key)} />
      ))}
      {valuesPort ? (
        <div>
          <div className="flex h-6 items-center px-3 text-2xs font-semibold tracking-wide text-muted-foreground">{valuesPort.label}</div>
          <KeyValueEntryRows
            nodeId={id}
            fieldKey="values"
            parentPort={valuesPort}
            entries={normalizeKeyValueEntries(data.inputValues?.values ?? valuesPort.default_value ?? uiFieldByKey.get('values')?.default_value)}
            portDataType="any"
            keyPlaceholder={t({ ko: '이름', en: 'Name' })}
            valuePlaceholder={t({ ko: '값', en: 'Value' })}
          />
        </div>
      ) : null}
    </>
  )
}

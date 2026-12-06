import { useState } from 'react'
import { Asterisk, Eraser, Pencil } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { ImageAttachmentPickerButton } from '@/features/image-generation/components/image-attachment-picker'
import { InlineMediaPreview } from '@/features/images/components/inline-media-preview'
import { TypedFieldInput } from '@/features/shared-fields/typed-field-input'
import { useI18n } from '@/i18n'
import { getImageValueSrc } from '@/lib/library-image-ref'
import { normalizeOptionalString } from '@/lib/primitive-normalizers'
import { hasMeaningfulValue } from '../module-graph-field-shared'
import { WORKFLOW_INPUT_KEY_PATTERN, buildWorkflowExposedInputId } from '../../module-graph-workflow-input-ids'
import {
  WORKFLOW_INPUT_DESCRIPTION_KEY,
  WORKFLOW_INPUT_ENABLED_KEY,
  WORKFLOW_INPUT_KEY_KEY,
  WORKFLOW_INPUT_LABEL_KEY,
  WORKFLOW_INPUT_REQUIRED_KEY,
  isWorkflowInputEnabledForNode,
  isWorkflowInputRequiredForNode,
} from '../../module-graph-workflow-inputs'
import { getModuleNodeDisplayLabelFromData, type ModuleGraphNode } from '../../module-graph-shared'
import { useModuleGraphNodeActions } from '../module-graph-canvas-context'
import { NodeNumberControl, NodeSwitchControl, NodeTextControl, stopNodeEvent } from '../module-graph-node-controls'
import { NodeRow, NodeRowDivider, NodeValuePreview } from '../module-graph-node-rows'
import type { ModuleGraphNodeLayoutProps } from '../module-graph-node-layout-renderer'
import { NodeOutputRows } from './default-port-rows'

/** A value node (text, number, image…): its output, the value itself, and whether a run asks for it. */
export function WorkflowInputSourceBody({ id, data, visibleOutputPorts }: ModuleGraphNodeLayoutProps) {
  const { t } = useI18n()
  const actions = useModuleGraphNodeActions()
  const [isNaming, setIsNaming] = useState(false)
  const sourcePort = data.module.exposed_inputs[0] ?? null
  const outputPorts = data.module.output_ports.length > 0 ? data.module.output_ports : visibleOutputPorts
  if (!sourcePort) {
    return <NodeOutputRows id={id} ports={outputPorts} />
  }

  const rawValue = data.inputValues?.[sourcePort.key]
  const runInput = isWorkflowInputEnabledForNode({ id, data } as ModuleGraphNode)
  const required = isWorkflowInputRequiredForNode({ id, data } as ModuleGraphNode)
  const isImage = sourcePort.data_type === 'image' || sourcePort.data_type === 'mask'
  const imageSrc = isImage ? getImageValueSrc(rawValue) : null
  const isLong = sourcePort.data_type === 'prompt' || sourcePort.data_type === 'text' || sourcePort.data_type === 'json'
  const typedKey = normalizeOptionalString(data.inputValues?.[WORKFLOW_INPUT_KEY_KEY])

  return (
    <>
      <NodeOutputRows id={id} ports={outputPorts} />
      <NodeRowDivider />

      {isLong ? (
        <div className="px-2.5">
          <NodeValuePreview
            nodeId={id}
            fieldKey={sourcePort.key}
            text={typeof rawValue === 'string' ? rawValue : rawValue == null ? '' : JSON.stringify(rawValue)}
            placeholder={runInput ? t({ ko: '실행할 때 입력', en: 'Entered at run time' }) : t({ ko: '비어 있음', en: 'Empty' })}
          />
        </div>
      ) : null}

      {sourcePort.data_type === 'number' ? (
        <NodeRow label={sourcePort.label}>
          <NodeNumberControl ariaLabel={sourcePort.label} value={rawValue} onChange={(value) => actions.changeValue(id, sourcePort.key, value)} />
        </NodeRow>
      ) : null}

      {sourcePort.data_type === 'boolean' ? (
        <NodeRow label={sourcePort.label}>
          <NodeSwitchControl ariaLabel={sourcePort.label} checked={rawValue === true || rawValue === 'true'} onChange={(checked) => actions.changeValue(id, sourcePort.key, checked)} />
        </NodeRow>
      ) : null}

      {isImage ? (
        <div className="space-y-1.5 px-3 pb-1.5" onMouseDown={stopNodeEvent}>
          {imageSrc ? (
            <InlineMediaPreview src={imageSrc} alt={sourcePort.label} frameClassName="rounded-sm bg-surface-high p-1" mediaClassName="max-h-32 w-full object-contain" />
          ) : null}
          <div className="nodrag flex items-center gap-1">
            <ImageAttachmentPickerButton
              label={hasMeaningfulValue(rawValue) ? t({ ko: '이미지 변경', en: 'Change image' }) : t({ ko: '이미지 선택', en: 'Select image' })}
              modalTitle={sourcePort.label}
              allowSaveDialog={false}
              onSelect={(image) => void actions.changeImage(id, sourcePort.key, image)}
            />
            {hasMeaningfulValue(rawValue) ? (
              <IconButton size="icon-xs" variant="ghost" onClick={() => actions.clearValue(id, sourcePort.key)} label={t({ ko: '지우기', en: 'Clear' })}>
                <Eraser />
              </IconButton>
            ) : null}
          </div>
        </div>
      ) : null}

      {sourcePort.data_type === 'video' || sourcePort.data_type === 'audio' ? (
        <div className="nodrag px-3 pb-1.5" onMouseDown={stopNodeEvent}>
          <TypedFieldInput kind={sourcePort.data_type} density="compact" value={rawValue} onChange={(value) => actions.changeValue(id, sourcePort.key, value)} imageModalTitle={sourcePort.label} imageRemovable />
        </div>
      ) : null}

      <NodeRow
        label={t({ ko: '실행 입력', en: 'Run input' })}
        labelTitle={t({ ko: '켜면 저장한 워크플로를 실행할 때 이 값을 입력받아.', en: 'When on, runs of the saved workflow ask for this value.' })}
        below={runInput && isNaming ? (
          <div className="nodrag space-y-1 pt-1" onMouseDown={stopNodeEvent}>
            <NodeTextControl
              ariaLabel={t({ ko: '입력 이름', en: 'Input name' })}
              value={data.inputValues?.[WORKFLOW_INPUT_LABEL_KEY]}
              placeholder={getModuleNodeDisplayLabelFromData(data)}
              onChange={(value) => actions.changeValue(id, WORKFLOW_INPUT_LABEL_KEY, value)}
            />
            <NodeTextControl
              ariaLabel={t({ ko: '입력 설명', en: 'Input description' })}
              value={data.inputValues?.[WORKFLOW_INPUT_DESCRIPTION_KEY]}
              placeholder={t({ ko: '설명', en: 'Description' })}
              onChange={(value) => actions.changeValue(id, WORKFLOW_INPUT_DESCRIPTION_KEY, value)}
            />
            <NodeTextControl
              ariaLabel={t({ ko: '입력 키', en: 'Input key' })}
              value={data.inputValues?.[WORKFLOW_INPUT_KEY_KEY]}
              placeholder={t({ ko: '입력 키 (예: prompt, size)', en: 'Input key (e.g. prompt, size)' })}
              onChange={(value) => actions.changeValue(id, WORKFLOW_INPUT_KEY_KEY, value)}
            />
            {typedKey && typedKey !== buildWorkflowExposedInputId(id, sourcePort.key) && !WORKFLOW_INPUT_KEY_PATTERN.test(typedKey) ? (
              <p className="text-2xs text-destructive">{t({ ko: '영문·숫자로 시작, 영문·숫자·. _ -만 써줘 (: 불가).', en: 'Start with a letter or digit; use letters, digits, . _ - only (no :).' })}</p>
            ) : null}
          </div>
        ) : null}
      >
        {runInput ? (
          <span className="nodrag flex items-center" onMouseDown={stopNodeEvent}>
            <IconButton size="icon-xs" variant="ghost" active={required} label={t({ ko: '필수', en: 'Required' })} onClick={() => actions.changeValue(id, WORKFLOW_INPUT_REQUIRED_KEY, !required)}>
              <Asterisk />
            </IconButton>
            <IconButton size="icon-xs" variant="ghost" active={isNaming} label={t({ ko: '이름·설명·키', en: 'Name, description and key' })} onClick={() => setIsNaming((current) => !current)}>
              <Pencil />
            </IconButton>
          </span>
        ) : null}
        <NodeSwitchControl ariaLabel={t({ ko: '실행 입력', en: 'Run input' })} checked={runInput} onChange={(checked) => actions.changeValue(id, WORKFLOW_INPUT_ENABLED_KEY, checked)} />
      </NodeRow>
    </>
  )
}

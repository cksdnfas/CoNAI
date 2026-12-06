import { useState } from 'react'
import { SwitchLine } from '@/components/ui/switch-line'
import { Tip } from '@/components/ui/tooltip'
import type { SelectedImageDraft } from '@/features/image-generation/image-generation-shared'
import { GenerationControllerFieldStack } from '@/features/image-generation/components/shared-generation-controller'
import { WorkflowFieldDisclosure } from '@/features/image-generation/components/workflow-field-disclosure'
import { TypedFieldInput } from '@/features/shared-fields/typed-field-input'
import { useI18n } from '@/i18n'
import type { GraphWorkflowExposedInput } from '@/lib/api-module-graph'
import { normalizeModulePortDescription } from '../module-graph-shared'
import { formatWorkflowInputLabel } from '../module-graph-workflow-inputs'
import type { WorkflowTextRows } from '../workflow-text-rows'
import { hasMeaningfulValue } from './module-graph-field-shared'
import { OptionSourceFieldInput } from './module-graph-node-option-source'
import { GroupPathInput, isGroupPathUiField } from './module-graph-group-path-input'
import { formatModuleGraphDefaultOptionLabel } from './module-graph-simple-value-input'
import { NaiCharacterPromptsInput, isNaiCharacterPromptPort } from './nai-character-prompts-input'
import { NaiReusableAssetInput, isNaiCharacterReferencePort, isNaiVibePort } from './nai-reusable-assets-input'
import { WorkflowTextInput } from './workflow-text-input'

function hasDefaultValue(value: unknown) {
  return value !== undefined
}

/** The workflow's run inputs in the ComfyUI form's field rows, for the run form, the editor dock and schedules. */
export function WorkflowInputFields({
  inputDefinitions,
  inputValues,
  fieldIssues,
  onInputValueChange,
  onInputImageChange,
}: {
  inputDefinitions: GraphWorkflowExposedInput[]
  inputValues: Record<string, unknown>
  /** Per-input messages from the last failed run check. */
  fieldIssues?: Record<string, string>
  onInputValueChange: (inputId: string, value: unknown) => void
  onInputImageChange: (inputId: string, image?: SelectedImageDraft) => Promise<void> | void
}) {
  const { t } = useI18n()
  // Kept here so collapsing a field does not merge its rows.
  const [typedRows, setTypedRows] = useState<Record<string, WorkflowTextRows>>({})

  /** Model of the node behind an input, known here only when that node's model is exposed as well. */
  const getExposedNodeModel = (nodeId: string) => {
    const modelInput = inputDefinitions.find((definition) => definition.node_id === nodeId && definition.port_key === 'model')
    if (!modelInput) return undefined
    const model = hasMeaningfulValue(inputValues[modelInput.id]) ? inputValues[modelInput.id] : modelInput.default_value
    return typeof model === 'string' ? model : undefined
  }

  const renderInputControl = (inputDefinition: GraphWorkflowExposedInput, rawValue: unknown, isSelect: boolean, state: { invalid: boolean; errorMessageId: string }) => {
    const onChange = (value: unknown) => onInputValueChange(inputDefinition.id, value)

    if (isNaiCharacterPromptPort(inputDefinition.port_key, inputDefinition.data_type)) {
      return <NaiCharacterPromptsInput value={rawValue} onChange={onChange} />
    }

    if (isNaiVibePort(inputDefinition.port_key, inputDefinition.data_type)) {
      return <NaiReusableAssetInput kind="vibes" value={rawValue} onChange={onChange} model={getExposedNodeModel(inputDefinition.node_id)} />
    }

    if (isNaiCharacterReferencePort(inputDefinition.port_key, inputDefinition.data_type)) {
      return <NaiReusableAssetInput kind="character_refs" value={rawValue} onChange={onChange} model={getExposedNodeModel(inputDefinition.node_id)} />
    }

    const dataType = inputDefinition.data_type
    if (inputDefinition.options_source) {
      return (
        <OptionSourceFieldInput
          source={inputDefinition.options_source}
          value={rawValue}
          onChange={onChange}
          numeric={dataType === 'number'}
          required={inputDefinition.required}
          defaultValue={inputDefinition.default_value}
          {...state}
        />
      )
    }

    if (isGroupPathUiField(inputDefinition)) {
      return (
        <GroupPathInput
          variant="field"
          ariaLabel={formatWorkflowInputLabel(inputDefinition.label)}
          value={rawValue}
          onChange={onChange}
          placeholder={inputDefinition.placeholder || inputDefinition.label}
          {...state}
        />
      )
    }

    if (!isSelect && (dataType === 'text' || dataType === 'prompt')) {
      return (
        <WorkflowTextInput
          value={rawValue}
          typedRows={typedRows[inputDefinition.id]}
          placeholder={inputDefinition.placeholder || inputDefinition.label}
          {...state}
          onChange={(next) => {
            setTypedRows((current) => ({ ...current, [inputDefinition.id]: next }))
            onChange(next.text)
          }}
        />
      )
    }

    const kind = isSelect
      ? 'select'
      : dataType === 'json' || dataType === 'number'
        ? dataType
        : dataType === 'image' || dataType === 'mask' ? 'image' : dataType === 'video' || dataType === 'audio' ? dataType : 'text'

    return (
      <TypedFieldInput
        kind={kind}
        value={rawValue}
        onChange={onChange}
        placeholder={inputDefinition.placeholder || inputDefinition.label}
        rows={dataType === 'json' ? 6 : undefined}
        min={inputDefinition.min}
        max={inputDefinition.max}
        step={inputDefinition.step}
        options={inputDefinition.options}
        emptyOption="placeholder"
        emptyLabel={hasDefaultValue(inputDefinition.default_value) ? formatModuleGraphDefaultOptionLabel(t, inputDefinition.default_value, inputDefinition.options) : undefined}
        allowEmpty={!inputDefinition.required}
        imageModalTitle={inputDefinition.label}
        imageRemovable
        {...state}
        onImageChange={(image) => onInputImageChange(inputDefinition.id, image)}
      />
    )
  }

  const renderInputField = (inputDefinition: GraphWorkflowExposedInput) => {
    const rawValue = inputValues[inputDefinition.id]
    const isSelect = inputDefinition.ui_data_type === 'select' && Array.isArray(inputDefinition.options) && inputDefinition.options.length > 0
      && !isNaiCharacterPromptPort(inputDefinition.port_key, inputDefinition.data_type)
      && !isNaiVibePort(inputDefinition.port_key, inputDefinition.data_type)
      && !isNaiCharacterReferencePort(inputDefinition.port_key, inputDefinition.data_type)

    if (inputDefinition.data_type === 'boolean' && !isSelect) {
      // On/off always has a value (unset: its default, else off): no fold, no required dot, the switch ends its label line.
      const value = hasMeaningfulValue(rawValue) ? rawValue : inputDefinition.default_value
      return (
        <SwitchLine
          key={inputDefinition.id}
          label={<Tip content={normalizeModulePortDescription(inputDefinition.description) || null}><span className="truncate pl-6 font-medium">{formatWorkflowInputLabel(inputDefinition.label)}</span></Tip>}
          checked={value === true || value === 'true'}
          onCheckedChange={(checked) => onInputValueChange(inputDefinition.id, checked)}
        />
      )
    }

    return (
      <WorkflowFieldDisclosure
        key={inputDefinition.id}
        fieldId={inputDefinition.id}
        label={formatWorkflowInputLabel(inputDefinition.label)}
        required={inputDefinition.required}
        description={normalizeModulePortDescription(inputDefinition.description)}
        issueMessage={fieldIssues?.[inputDefinition.id]}
      >
        {(state) => renderInputControl(inputDefinition, rawValue, isSelect, state)}
      </WorkflowFieldDisclosure>
    )
  }

  if (inputDefinitions.length === 0) {
    return null
  }

  return <GenerationControllerFieldStack>{inputDefinitions.map((inputDefinition) => renderInputField(inputDefinition))}</GenerationControllerFieldStack>
}

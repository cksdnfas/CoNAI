import { ProviderIcon } from '@/components/common/provider-icons'
import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Eraser, MousePointerClick } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { CodeBlock } from '@/components/ui/code-block'
import { IconButton } from '@/components/ui/icon-button'
import { Input } from '@/components/ui/input'
import { Section } from '@/components/ui/section'
import { Text } from '@/components/ui/text'
import { Tip } from '@/components/ui/tooltip'
import { getNaiFixedNegativeHint, type SelectedImageDraft } from '@/features/image-generation/image-generation-shared'
import { getNaiFixedModelSettings, SNAPREF_SIMPLE_NODE_EDITOR } from '@conai/shared'
import { useI18n, type TranslationInput } from '@/i18n'
import { getLlmPresetOptions, LLM_PRESET_OPTIONS_QUERY_KEY } from '@/lib/api-settings-llm'
import type { ModuleDefinitionRecord, ModuleEngineType, ModulePortDefinition, ModuleUiFieldDefinition } from '@/lib/api-module-graph'
import { ModuleGraphKeyValueListInput } from './module-graph-key-value-list-input'
import { formatModuleGraphDefaultOptionLabel } from './module-graph-simple-value-input'
import { PowerLoraLoaderInput, hasPowerLoraLoaderEntries, isPowerLoraLoaderUiField } from './power-lora-loader-input'
import { NaiCharacterPromptsInput, isNaiCharacterPromptPort } from './nai-character-prompts-input'
import { NaiReusableAssetInput, isNaiCharacterReferencePort, isNaiVibePort } from './nai-reusable-assets-input'
import { MODULE_INPUT_FIELD_ROW_CLASS, TechnicalReferenceHint, hasMeaningfulValue } from './module-graph-field-shared'
import { getWorkflowInputSourcePort } from '../module-graph-workflow-inputs'
import {
  NODE_INSPECTOR_EDGE_SURFACE_CLASS,
  NODE_INSPECTOR_NODE_SURFACE_CLASS,
  EdgeEndpointCard,
  PortHeader,
  findNodeUiField,
  getEditableNodeInputPorts,
  getLlmPresetEntries,
  getNaiNodeModel,
  getLlmPresetTypeOptions,
  getStandaloneNodeUiFields,
  isNodeInputSatisfied,
  normalizeLlmPresetType,
  resolveEdgeEndpoint,
  summarizeLlmPresetContent,
} from './node-inspector-panel-helpers'
import { getModuleBaseDisplayName, getModuleOperationKey, normalizeModulePortDescription, normalizeOptionalString, type ModuleGraphEdge, type ModuleGraphNode } from '../module-graph-shared'
import { EmptyState } from '@/components/ui/empty-state'
import type { PromptWildcardTool } from '@/features/image-generation/components/wildcard-inline-picker-helpers'
import { TypedFieldInput, type TypedFieldKind } from '@/features/shared-fields/typed-field-input'
import { MiniMaxH3DirectorDasiwaInput } from '@/features/image-generation/components/minimax-h3-director-dasiwa-input'
import { SnapRefSimpleInput } from '@/features/image-generation/components/snapref-simple-input'
import { useIsCoarsePointer } from '@/lib/use-is-coarse-pointer'
import { isEditedOnNodeCard, isNodeFieldShown, isSettingEditedOnNodeCard } from '../module-graph-node-field-placement'
import { resolveModuleGraphNodeLayout } from './module-graph-node-card-operation-registry'
import { OptionSourceFieldInput } from './module-graph-node-option-source'
import { resolveNodeOptionSource } from '../module-graph-node-option-values'
import { CharacterSettingIdInput, isCharacterSettingInput } from './module-graph-character-setting-input'
import { GroupPathInput, isGroupPathUiField } from './module-graph-group-path-input'
import { useTypedAnyInput } from './module-graph-node-controls'

const MODULE_ENGINE_LABELS: Record<ModuleEngineType, TranslationInput> = {
  nai: 'NovelAI',
  codex: 'Codex',
  comfyui: 'ComfyUI',
  system: { ko: '기본 노드', en: 'Built-in node' },
  custom_js: { ko: '커스텀 노드', en: 'Custom node' },
}

/** Map a module port data type onto the shared field renderer (non-editable types fall back to text). */
function resolveInspectorFieldKind(dataType: string): TypedFieldKind {
  if (dataType === 'prompt' || dataType === 'json' || dataType === 'number' || dataType === 'boolean') {
    return dataType
  }
  return dataType === 'image' || dataType === 'mask' ? 'image' : 'text'
}

/** The panel's box for a value typed into an "anything" input, read the way the card reads it. */
function TypedAnyValueInput({ ariaLabel, value, onChange, onClear }: { ariaLabel: string; value: unknown; onChange: (value: unknown) => void; onClear: () => void }) {
  return <Input aria-label={ariaLabel} {...useTypedAnyInput(value, onChange, onClear)} />
}

/** Built-in generation nodes that draw with one engine's wildcards. */
const BUILTIN_PROMPT_WILDCARD_TOOLS: Readonly<Record<string, PromptWildcardTool>> = {
  'system.generate_image_nai': 'nai',
  'system.generate_image_codex': 'codex',
}

/** Scope wildcard autocomplete to the engine the node draws with; other built-in and custom nodes use the general set. */
function resolvePromptWildcardTool(module: ModuleDefinitionRecord): PromptWildcardTool {
  const builtinTool = BUILTIN_PROMPT_WILDCARD_TOOLS[getModuleOperationKey(module) ?? '']
  if (builtinTool) return builtinTool
  return module.engine_type === 'nai' || module.engine_type === 'comfyui' || module.engine_type === 'codex' ? module.engine_type : 'general'
}

type NodeInspectorPanelProps = {
  nodes: ModuleGraphNode[]
  selectedNode: ModuleGraphNode | null
  selectedEdge: ModuleGraphEdge | null
  onNodeLabelChange: (nodeId: string, label: string) => void
  onNodeValueChange: (nodeId: string, portKey: string, value: unknown) => void
  onNodeValueClear: (nodeId: string, portKey: string) => void
  onNodeImageChange: (nodeId: string, portKey: string, image?: SelectedImageDraft) => Promise<void> | void
  highlightedPortKey?: string | null
  /** Field a node asked to edit here: scrolled into view and focused when `focusNonce` changes. */
  focusFieldKey?: string | null
  focusNonce?: number | null
  showHeader?: boolean
}

/** Render editable node input overrides and selected edge details. */
export function NodeInspectorPanel({
  nodes,
  selectedNode,
  selectedEdge,
  onNodeLabelChange,
  onNodeValueChange,
  onNodeValueClear,
  onNodeImageChange,
  highlightedPortKey = null,
  focusFieldKey = null,
  focusNonce = null,
  showHeader = true,
}: NodeInspectorPanelProps) {
  const { t } = useI18n()
  // Phones edit everything here: node controls are too small to work with fingers.
  const isCoarsePointer = useIsCoarsePointer()
  const panelRef = useRef<HTMLDivElement | null>(null)
  const selectedNodeOperationKey = selectedNode ? getModuleOperationKey(selectedNode.data.module) : null
  const isSystemLoadLlmPresetNode = selectedNodeOperationKey === 'system.load_llm_preset'
  const llmPresetsQuery = useQuery({
    queryKey: LLM_PRESET_OPTIONS_QUERY_KEY,
    queryFn: () => getLlmPresetOptions(),
    enabled: isSystemLoadLlmPresetNode,
    staleTime: 30_000,
  })
  useEffect(() => {
    if (focusNonce === null || !focusFieldKey) return
    const frameId = window.requestAnimationFrame(() => {
      // "field#part" opens a field and goes to one part of its editor (a Director prompt, say).
      const [fieldKey, partKey] = focusFieldKey.split('#', 2)
      const field = panelRef.current?.querySelector<HTMLElement>(`[data-field-key="${CSS.escape(fieldKey)}"]`)
      const target = (partKey ? field?.querySelector<HTMLElement>(`[data-panel-focus="${CSS.escape(partKey)}"]`) : null) ?? field
      if (!target) return
      target.scrollIntoView({ block: partKey ? 'center' : 'nearest', behavior: 'smooth' })
      target.querySelector<HTMLElement>('textarea, input:not([type="hidden"]), select, [contenteditable="true"]')?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [focusFieldKey, focusNonce])

  const renderPortInput = (node: ModuleGraphNode, port: ModulePortDefinition) => {
    const rawValue = node.data.inputValues?.[port.key]
    const uiField = findNodeUiField(node, port.key)
    const normalizedDescription = normalizeModulePortDescription(port.description)
    const hasExplicitValue = hasMeaningfulValue(rawValue)
    const missingRequired = Boolean(port.required && !isNodeInputSatisfied(node, port))
    const isHighlightedPort = highlightedPortKey === port.key
    const clearPortValue = () => onNodeValueClear(node.id, port.key)
    // A NovelAI model with fixed settings (V5 Full Medium) ignores these inputs; the stored values stay for other models.
    const naiModel = getNaiNodeModel(node)
    const naiFixedSettings = getNaiFixedModelSettings(naiModel)
    const fixedByModelHint = !naiFixedSettings
      ? null
      : port.key === 'negative_prompt'
        ? getNaiFixedNegativeHint(t)
        : port.key === 'steps' || port.key === 'sampler'
          ? t({ ko: '모델 고정 ({steps}스텝 · {sampler})', en: 'Fixed by model ({steps} steps · {sampler})' }, { steps: naiFixedSettings.steps, sampler: naiFixedSettings.sampler })
          : null
    // A thin left accent instead of a tinted card: info for the focused port, warning for a missing required value.
    const cardStyle = isHighlightedPort
      ? ({ boxShadow: 'inset 2px 0 0 var(--info)', paddingLeft: '0.625rem' } as CSSProperties)
      : missingRequired
        ? ({ boxShadow: 'inset 2px 0 0 var(--warning)', paddingLeft: '0.625rem' } as CSSProperties)
        : undefined
    const renderPortCard = (children: ReactNode) => (
      <div key={port.key} data-field-key={port.key} className={MODULE_INPUT_FIELD_ROW_CLASS} style={cardStyle}>
        <PortHeader nodeId={node.id} port={port} hasExplicitValue={hasExplicitValue} missingRequired={missingRequired || isHighlightedPort} onClear={clearPortValue} />
        {children}
        {fixedByModelHint ? <Text as="p" variant="caption">{fixedByModelHint}</Text> : null}
      </div>
    )
    const changePortValue = (value: unknown) => onNodeValueChange(node.id, port.key, value)

    if (isSystemLoadLlmPresetNode && port.key === 'preset_type') {
      const presetType = normalizeLlmPresetType(rawValue)

      return renderPortCard(
        <TypedFieldInput
          kind="select"
          value={presetType}
          onChange={(value) => {
            onNodeValueChange(node.id, 'preset_type', value)
            onNodeValueClear(node.id, 'preset_name')
          }}
          options={getLlmPresetTypeOptions(t)}
          emptyOption="none"
        />,
      )
    }

    if (isSystemLoadLlmPresetNode && port.key === 'preset_name') {
      const presetType = normalizeLlmPresetType(node.data.inputValues?.preset_type)
      const entries = getLlmPresetEntries(llmPresetsQuery.data, presetType)
      const currentPresetName = normalizeOptionalString(rawValue)
      const selectedPreset = currentPresetName
        ? entries.find((preset) => preset.name === currentPresetName) ?? null
        : null

      return renderPortCard(
        <>
          <TypedFieldInput
            kind="select"
            value={currentPresetName ?? ''}
            onChange={changePortValue}
            options={entries.map((preset) => preset.name)}
            emptyLabel={llmPresetsQuery.isLoading ? t({ ko: '불러오는 중', en: 'Loading' }) : t({ ko: '프리셋 선택', en: 'Select preset' })}
          />
          {selectedPreset ? (
            <div className="mt-2">
              <Text as="div" variant="overline" className="mb-1">{t({ ko: '선택 내용', en: 'Selected content' })}</Text>
              <CodeBlock maxHeight="sm">{summarizeLlmPresetContent(selectedPreset.content)}</CodeBlock>
            </div>
          ) : null}
        </>,
      )
    }

    if (isCharacterSettingInput(port.key)) {
      return renderPortCard(<CharacterSettingIdInput value={rawValue} onChange={changePortValue} onClear={clearPortValue} />)
    }

    if (isGroupPathUiField(uiField)) {
      return renderPortCard(
        <GroupPathInput
          variant="field"
          ariaLabel={port.label}
          value={rawValue}
          onChange={changePortValue}
          placeholder={uiField?.placeholder || port.label}
        />,
      )
    }

    if (uiField?.options_source) {
      return renderPortCard(
        <OptionSourceFieldInput
          source={resolveNodeOptionSource(node.data, uiField.options_source)}
          value={rawValue}
          onChange={changePortValue}
          numeric={port.data_type === 'number' || uiField.data_type === 'number'}
          required={port.required}
          defaultValue={port.default_value ?? uiField.default_value}
        />,
      )
    }

    if (isNaiCharacterPromptPort(port.key, port.data_type)) {
      return renderPortCard(<NaiCharacterPromptsInput value={rawValue} onChange={changePortValue} />)
    }

    if (isNaiVibePort(port.key, port.data_type)) {
      return renderPortCard(<NaiReusableAssetInput kind="vibes" value={rawValue} onChange={changePortValue} model={naiModel} />)
    }

    if (isNaiCharacterReferencePort(port.key, port.data_type)) {
      return renderPortCard(<NaiReusableAssetInput kind="character_refs" value={rawValue} onChange={changePortValue} model={naiModel} />)
    }

    const powerLoraLoaderValue = rawValue ?? port.default_value ?? uiField?.default_value

    if (isPowerLoraLoaderUiField(uiField) || hasPowerLoraLoaderEntries(powerLoraLoaderValue)) {
      return renderPortCard(<PowerLoraLoaderInput field={uiField} value={powerLoraLoaderValue} onChange={changePortValue} />)
    }

    const selectOptions = uiField?.data_type === 'select' && Array.isArray(uiField.options) ? uiField.options : []

    if (selectOptions.length > 0) {
      const defaultSelectValue = port.default_value ?? uiField?.default_value
      // A list that spells out its own empty choice (e.g. "기본") names the empty option with it.
      const explicitEmpty = selectOptions.find((option) => typeof option !== 'string' && option.value === '')

      return renderPortCard(
        <TypedFieldInput
          kind="select"
          value={rawValue ?? defaultSelectValue ?? ''}
          onChange={changePortValue}
          options={selectOptions.filter((option) => (typeof option === 'string' ? option : option.value) !== '')}
          emptyLabel={explicitEmpty && typeof explicitEmpty !== 'string'
            ? explicitEmpty.label
            : hasMeaningfulValue(defaultSelectValue) ? formatModuleGraphDefaultOptionLabel(t, defaultSelectValue, selectOptions) : undefined}
          emptyOption={explicitEmpty ? 'selectable' : 'auto'}
        />,
      )
    }

    if (uiField?.ui_hint === 'key_value_entries') {
      return renderPortCard(<ModuleGraphKeyValueListInput value={rawValue ?? uiField.default_value ?? port.default_value} onChange={changePortValue} />)
    }

    if (port.data_type === 'any') {
      return renderPortCard(<TypedAnyValueInput ariaLabel={port.label} value={rawValue} onChange={changePortValue} onClear={clearPortValue} />)
    }

    // Only a value node keeps a video or sound itself; other video and audio ports take a link or a typed file name.
    const kind = getWorkflowInputSourcePort(node)?.key === port.key && (port.data_type === 'video' || port.data_type === 'audio') ? port.data_type : resolveInspectorFieldKind(port.data_type)

    return renderPortCard(
      <TypedFieldInput
        kind={kind}
        value={kind === 'boolean' ? (rawValue ?? port.default_value ?? uiField?.default_value) : rawValue}
        onChange={changePortValue}
        ariaLabel={port.label}
        placeholder={kind === 'number' ? (uiField?.placeholder || port.label) : (uiField?.placeholder || normalizedDescription || port.label)}
        rows={kind === 'json' ? 6 : kind === 'prompt' ? 4 : kind === 'text' && uiField?.ui_hint !== 'inline' ? 3 : undefined}
        promptTool={resolvePromptWildcardTool(node.data.module)}
        min={uiField?.min}
        max={uiField?.max}
        step={uiField?.step}
        imageModalTitle={port.label}
        onImageChange={(image) => onNodeImageChange(node.id, port.key, image)}
      />,
    )
  }

  const renderStandaloneUiField = (node: ModuleGraphNode, field: ModuleUiFieldDefinition) => {
    const rawValue = node.data.inputValues?.[field.key]
    const normalizedDescription = normalizeModulePortDescription(field.description)
    const hasExplicitValue = hasMeaningfulValue(rawValue)
    const clearFieldValue = () => onNodeValueClear(node.id, field.key)

    const renderFieldInput = () => {
      if (field.node_editor === 'minimax_h3_director_dasiwa') {
        const directorValue = rawValue ?? field.default_value
        return (
          <MiniMaxH3DirectorDasiwaInput
            value={directorValue && typeof directorValue === 'object' && !Array.isArray(directorValue) ? directorValue as Record<string, unknown> : {}}
            visibleFields={field.node_visible_fields}
            hiddenControls={field.node_hidden_controls}
            numericBounds={field.node_numeric_bounds}
            onChange={(value) => onNodeValueChange(node.id, field.key, value)}
          />
        )
      }

      if (field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR) {
        const snapRefValue = rawValue ?? field.default_value
        return (
          <SnapRefSimpleInput
            value={snapRefValue && typeof snapRefValue === 'object' && !Array.isArray(snapRefValue) ? snapRefValue as Record<string, unknown> : {}}
            onChange={(value) => onNodeValueChange(node.id, field.key, value)}
          />
        )
      }

      if (field.options_source) {
        return (
          <OptionSourceFieldInput
            source={resolveNodeOptionSource(node.data, field.options_source)}
            value={rawValue}
            onChange={(value) => onNodeValueChange(node.id, field.key, value)}
            numeric={field.data_type === 'number'}
            defaultValue={field.default_value}
          />
        )
      }

      if (isGroupPathUiField(field)) {
        return (
          <GroupPathInput
            variant="field"
            ariaLabel={field.label}
            value={rawValue}
            onChange={(value) => onNodeValueChange(node.id, field.key, value)}
            placeholder={field.placeholder || field.label}
          />
        )
      }

      const powerLoraLoaderValue = rawValue ?? field.default_value
      const isSelect = field.data_type === 'select' && Array.isArray(field.options) && field.options.length > 0

      if (!isSelect && field.data_type !== 'number' && field.data_type !== 'boolean'
        && (isPowerLoraLoaderUiField(field) || hasPowerLoraLoaderEntries(powerLoraLoaderValue))) {
        return <PowerLoraLoaderInput field={field} value={powerLoraLoaderValue} onChange={(value) => onNodeValueChange(node.id, field.key, value)} />
      }

      const requiresConcreteSelection = isSelect && selectedNodeOperationKey === 'system.logic_if_branch' && (field.key === 'mode' || field.key === 'expected_type')
      const kind = isSelect ? 'select' : resolveInspectorFieldKind(field.data_type)

      return (
        <TypedFieldInput
          kind={kind === 'image' ? 'text' : kind}
          value={requiresConcreteSelection || kind === 'boolean' ? (rawValue ?? field.default_value) : rawValue}
          ariaLabel={field.label}
          onChange={(value) => onNodeValueChange(node.id, field.key, value)}
          placeholder={kind === 'number' ? (field.placeholder || field.label) : (field.placeholder || normalizedDescription || field.label)}
          rows={field.data_type === 'json' ? 6 : field.data_type === 'prompt' || field.data_type === 'text' ? 2 : undefined}
          promptTool={resolvePromptWildcardTool(node.data.module)}
          options={field.options}
          emptyLabel={isSelect && hasMeaningfulValue(field.default_value) ? formatModuleGraphDefaultOptionLabel(t, field.default_value, field.options) : undefined}
          emptyOption={requiresConcreteSelection ? 'none' : undefined}
          min={field.min}
          max={field.max}
          step={field.step}
        />
      )
    }

    return (
      <div key={field.key} data-field-key={field.key} className={MODULE_INPUT_FIELD_ROW_CLASS}>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-1">
              <Tip content={normalizedDescription}>
                <div className="text-sm font-medium text-foreground">{field.label}</div>
              </Tip>
              <TechnicalReferenceHint title={`field ${field.key}`} label={t({ ko: '필드 내부 키 보기', en: 'Show internal field key' })} />
            </div>
          </div>
          <IconButton size="icon-sm" variant="ghost" onClick={clearFieldValue} disabled={!hasExplicitValue} label={t({ ko: '값 지우기', en: 'Clear value' })}>
            <Eraser />
          </IconButton>
        </div>
        {renderFieldInput()}
      </div>
    )
  }

  const sourceEndpoint = selectedEdge
    ? resolveEdgeEndpoint(nodes, selectedEdge.source, selectedEdge.sourceHandle, 'out')
    : null
  const targetEndpoint = selectedEdge
    ? resolveEdgeEndpoint(nodes, selectedEdge.target, selectedEdge.targetHandle, 'in')
    : null
  const selectedEdgeType = sourceEndpoint?.port?.data_type ?? targetEndpoint?.port?.data_type ?? null
  // Values the node card edits itself stay off the panel (phones keep everything here).
  const selectedNodeHasLayout = selectedNode ? resolveModuleGraphNodeLayout(selectedNode.data.module) !== 'default' : false
  const selectedNodeConnectedInputKeys = new Set(selectedNode?.data.connectedInputKeys ?? [])
  const isPanelPort = (node: ModuleGraphNode, port: ModulePortDefinition) => {
    // A linked input takes its value from the link (the card names the source); an `any` port takes only links unless it takes a typed value.
    if (selectedNodeConnectedInputKeys.has(port.key) || (port.data_type === 'any' && findNodeUiField(node, port.key)?.ui_hint !== 'inline')) return false
    // Ports that stand for a part of a composite editor (MiniMax Director) are edited through that editor.
    if (port.node_binding?.node_editor) return false
    if (isCoarsePointer) return true
    const uiField = findNodeUiField(node, port.key)
    if (uiField?.ui_hint === 'key_value_entries' && selectedNodeHasLayout) return false
    return !isEditedOnNodeCard(node, port, uiField)
  }
  const selectedNodeAllInputPorts = selectedNode ? getEditableNodeInputPorts(selectedNode) : []
  const selectedNodeInputPorts = selectedNode ? selectedNodeAllInputPorts.filter((port) => isPanelPort(selectedNode, port) && isNodeFieldShown(selectedNode.data, port.key)) : []
  const missingRequiredInputs = selectedNode
    ? selectedNodeAllInputPorts.filter((port) => port.required && !isNodeInputSatisfied(selectedNode, port))
    : []
  const selectedNodeWorkflowInputPort = selectedNode ? getWorkflowInputSourcePort(selectedNode) : null
  const selectedNodeStandaloneUiFields = selectedNode
    ? getStandaloneNodeUiFields(selectedNode).filter((field) => (isCoarsePointer || !isSettingEditedOnNodeCard(selectedNode, field)) && isNodeFieldShown(selectedNode.data, field.key))
    : []
  // A value node's card previews long text and edits numbers, switches, images, videos and sounds itself; long values open here.
  const showWorkflowInputValue = Boolean(selectedNodeWorkflowInputPort && (
    isCoarsePointer || ['text', 'prompt', 'json'].includes(selectedNodeWorkflowInputPort.data_type)
  ))
  const sortedSelectedNodeInputs = selectedNode && !selectedNodeWorkflowInputPort
    ? [...selectedNodeInputPorts].sort((left, right) => {
        const leftHighlighted = left.key === highlightedPortKey ? 1 : 0
        const rightHighlighted = right.key === highlightedPortKey ? 1 : 0
        if (leftHighlighted !== rightHighlighted) {
          return rightHighlighted - leftHighlighted
        }

        const leftMissing = left.required && !isNodeInputSatisfied(selectedNode, left) ? 1 : 0
        const rightMissing = right.required && !isNodeInputSatisfied(selectedNode, right) ? 1 : 0
        if (leftMissing !== rightMissing) {
          return rightMissing - leftMissing
        }
        if (Boolean(left.required) !== Boolean(right.required)) {
          return Number(Boolean(right.required)) - Number(Boolean(left.required))
        }
        return left.label.localeCompare(right.label)
      })
    : []

  return (
    <div ref={panelRef} className="contents">
    <Section heading={showHeader ? t({ ko: '노드 인스펙터', en: 'Node Inspector' }) : undefined}>
      {!selectedNode && !selectedEdge ? (
        <EmptyState size="compact" icon={MousePointerClick} title={t({ ko: '노드나 엣지를 선택해', en: 'Select a node or edge' })} />
      ) : null}

      {!selectedNode && selectedEdge && sourceEndpoint && targetEndpoint ? (
        <div className={NODE_INSPECTOR_EDGE_SURFACE_CLASS}>
          <div className="flex items-center gap-2">
            <Text as="div" variant="label">{t({ ko: '선택한 엣지', en: 'Selected edge' })}</Text>
            {selectedEdgeType ? <Badge variant="outline">{selectedEdgeType}</Badge> : null}
            <TechnicalReferenceHint title={`edge ${selectedEdge.id}`} label={t({ ko: '엣지 내부 식별자 보기', en: 'Show internal edge identifier' })} />
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <EdgeEndpointCard heading={t({ ko: '출발', en: 'Source' })} endpoint={sourceEndpoint} role={t({ ko: '출력', en: 'Output' })} />
            <EdgeEndpointCard heading={t({ ko: '도착', en: 'Target' })} endpoint={targetEndpoint} role={t({ ko: '입력', en: 'Input' })} />
          </div>
        </div>
      ) : null}

      {selectedNode ? (
        <>
          <div className={NODE_INSPECTOR_NODE_SURFACE_CLASS}>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={selectedNode.data.label ?? ''}
                onChange={(event) => onNodeLabelChange(selectedNode.id, event.target.value)}
                aria-label={t({ ko: '노드 이름', en: 'Node name' })}
                placeholder={getModuleBaseDisplayName(selectedNode.data.module)}
                className="min-w-40 flex-1"
              />
              <Badge variant="outline"><ProviderIcon provider={selectedNode.data.module.engine_type === 'nai' ? 'novelai' : selectedNode.data.module.engine_type} className="size-3" />{t(MODULE_ENGINE_LABELS[selectedNode.data.module.engine_type] ?? selectedNode.data.module.engine_type)}</Badge>
              <TechnicalReferenceHint title={`node ${selectedNode.id}`} label={t({ ko: '노드 내부 식별자 보기', en: 'Show internal node identifier' })} />
            </div>
          </div>

          {missingRequiredInputs.length > 0 ? (
            <div role="status" className="flex items-start gap-1.5 text-sm text-warning">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              <span className="min-w-0">{t({ ko: '필수 입력 비어 있음: {names}', en: 'Required inputs empty: {names}' }, { names: missingRequiredInputs.map((port) => port.label).join(', ') })}</span>
            </div>
          ) : null}

          {selectedNodeInputPorts.length === 0 || selectedNodeWorkflowInputPort ? (
            showWorkflowInputValue || selectedNodeStandaloneUiFields.length > 0 ? (
              <div className="space-y-4">
                {showWorkflowInputValue && selectedNodeWorkflowInputPort ? renderPortInput(selectedNode, selectedNodeWorkflowInputPort) : null}
                {selectedNodeStandaloneUiFields.map((field) => renderStandaloneUiField(selectedNode, field))}
              </div>
            ) : null
          ) : (
            <div className="space-y-4">
              {sortedSelectedNodeInputs.map((port) => renderPortInput(selectedNode, port))}
              {selectedNodeStandaloneUiFields.map((field) => renderStandaloneUiField(selectedNode, field))}
            </div>
          )}
        </>
      ) : null}
    </Section>
    </div>
  )
}

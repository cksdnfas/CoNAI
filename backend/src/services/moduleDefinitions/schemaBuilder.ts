import type { ModulePortDataType, ModulePortDefinition, ModuleUiFieldDefinition } from '../../types/moduleGraph';
import { inferPortLabel } from './labels';
import { buildMiniMaxDirectorPorts, isMiniMaxDirectorField } from './minimaxDirectorPorts';
import { isHiddenWorkflowField } from '../workflowHiddenFieldPolicy';

function isPowerLoraLoaderEntryValue(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const record = value as Record<string, unknown>;
  return typeof record.lora === 'string'
    && typeof record.on === 'boolean'
    && typeof record.strength === 'number';
}

function hasPowerLoraLoaderEntries(value: unknown) {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.values(value).some(isPowerLoraLoaderEntryValue);
}

function isCompositeNodeEditorField(field: any) {
  return field?.node_editor === 'power_lora_loader_rgthree'
    || field?.node_editor === 'minimax_h3_director_dasiwa'
    || field?.node_editor === 'snapref_simple'
    || hasPowerLoraLoaderEntries(field?.default_value);
}

export function getConfigOnlyFieldKeys(uiSchema: any[], exposedInputs: any[]) {
  return new Set([
    ...uiSchema.filter(isCompositeNodeEditorField).map((field) => field.key),
    ...exposedInputs.filter((port) => hasPowerLoraLoaderEntries(port.default_value)).map((port) => port.key),
  ]);
}

function mapComfyFieldTypeToPortType(type: unknown): ModulePortDataType {
  if (type === 'image') return 'image';
  if (type === 'number') return 'number';
  if (type === 'textarea') return 'prompt';
  // An audio/video field takes a media link or a file reference object (uploaded input or library hash).
  if (type === 'audio' || type === 'video') return type;
  if (type === 'node') return 'json';
  return 'text';
}

function mapComfyFieldTypeToUiType(type: unknown): ModuleUiFieldDefinition['data_type'] {
  if (type === 'select') return 'select';
  return mapComfyFieldTypeToPortType(type);
}

export function createDefaultOutputPorts(
  engineType: 'nai' | 'codex' | 'comfyui' | 'system',
  markedFields: any[] = [],
): ModulePortDefinition[] {
  if (engineType === 'system') {
    return [
      {
        key: 'text',
        label: 'System Text',
        direction: 'output',
        data_type: 'text',
        required: true,
        multiple: false,
      },
      {
        key: 'metadata',
        label: 'Metadata',
        direction: 'output',
        data_type: 'json',
        required: false,
        multiple: false,
      },
    ];
  }

  const isMiniMaxDirectorWorkflow = engineType === 'comfyui' && markedFields.some(isMiniMaxDirectorField);

  return [
    {
      key: isMiniMaxDirectorWorkflow ? 'media' : 'image',
      label: isMiniMaxDirectorWorkflow ? 'Workflow Media' : engineType === 'comfyui' ? 'Workflow Image' : 'Generated Image',
      direction: 'output',
      data_type: isMiniMaxDirectorWorkflow ? 'any' : 'image',
      required: true,
      multiple: false,
    },
    {
      key: 'metadata',
      label: 'Metadata',
      direction: 'output',
      data_type: 'json',
      required: false,
      multiple: false,
    },
  ];
}

export function splitFixedValues(snapshot: Record<string, unknown>, exposedPorts: ModulePortDefinition[]) {
  const exposedKeys = new Set(exposedPorts.map((port) => port.key));
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => !exposedKeys.has(key)));
}

/** Hidden fields are fixed values: they get no port and keep their default as an internal fixed value. */
export function convertMarkedFieldsToPorts(markedFields: any[], exposedFieldIds?: string[]): ModulePortDefinition[] {
  const allowedIds = exposedFieldIds && exposedFieldIds.length > 0 ? new Set(exposedFieldIds) : null;

  return markedFields
    .filter((field) => (!allowedIds || allowedIds.has(field.id)) && !isHiddenWorkflowField(field))
    .flatMap((field): ModulePortDefinition[] => {
      if (isMiniMaxDirectorField(field)) {
        return buildMiniMaxDirectorPorts(field);
      }
      if (isCompositeNodeEditorField(field)) {
        return [];
      }
      return [{
        key: field.id,
        label: field.label || inferPortLabel(field.id),
        direction: 'input' as const,
        data_type: mapComfyFieldTypeToPortType(field.type),
        description: field.description,
        required: field.required ?? false,
        multiple: false,
        default_value: field.default_value ?? null,
        ui_hint: field.dropdown_list_name || field.placeholder,
        source_path: field.jsonPath || field.id,
      }];
    });
}

/** Preserve ComfyUI select fields in module UI schema so graph nodes can render dropdowns. */
export function buildUiSchemaFromMarkedFields(markedFields: any[], exposedFieldIds?: string[]): ModuleUiFieldDefinition[] {
  const allowedIds = exposedFieldIds && exposedFieldIds.length > 0 ? new Set(exposedFieldIds) : null;

  return markedFields
    .filter((field) => (!allowedIds || allowedIds.has(field.id)) && !isHiddenWorkflowField(field))
    .map((field): ModuleUiFieldDefinition => ({
      key: field.id,
      label: field.label || inferPortLabel(field.id),
      data_type: mapComfyFieldTypeToUiType(field.type),
      description: field.description,
      default_value: field.default_value ?? null,
      options: Array.isArray(field.options) ? field.options : undefined,
      dropdown_list_name: field.dropdown_list_name,
      min: typeof field.min === 'number' ? field.min : undefined,
      max: typeof field.max === 'number' ? field.max : undefined,
      placeholder: field.placeholder,
      ui_hint: field.dropdown_list_name,
      node_editor: field.node_editor,
      node_visible_fields: Array.isArray(field.node_visible_fields) ? field.node_visible_fields : undefined,
      node_hidden_controls: field.node_hidden_controls,
      node_numeric_bounds: field.node_numeric_bounds,
      node_items: Array.isArray(field.node_items) ? field.node_items : undefined,
    }));
}

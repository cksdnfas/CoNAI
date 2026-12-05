import type { BuiltinSystemModuleDefinition } from './userSettingsBuiltinModuleDefinitions';

const input = (key: string, label: string, data_type: string, extra: Record<string, unknown> = {}) => ({ key, label, direction: 'input', data_type, required: false, multiple: false, ...extra });
const output = (key: string, label: string, data_type: string) => ({ key, label, direction: 'output', data_type, required: false, multiple: false });
const workflowInput = input('workflow', '워크플로', 'number', { required: true });
const runValuesInput = input('inputs', '실행 입력', 'json');
const workflowField = { key: 'workflow', label: '워크플로', data_type: 'number', options_source: 'graph_workflows' };
const runValuesField = { key: 'inputs', label: '실행 입력', data_type: 'json', placeholder: '{"입력 이름": "값"}' };

/** Built-in nodes that run another saved workflow inside this run: once, or once per list item. */
export const BUILTIN_WORKFLOW_CALL_NODE_DEFINITIONS: BuiltinSystemModuleDefinition[] = [
  {
    name: '워크플로 호출',
    description: '저장된 워크플로를 돌리고 그 최종 결과를 받아. 값은 첫 실행 입력으로 들어가.',
    category: 'logic',
    exposedInputs: [workflowInput, input('value', '값', 'any'), runValuesInput],
    outputPorts: [output('result', '결과', 'any'), output('results', '결과 목록', 'json'), output('execution_id', '실행 번호', 'number')],
    internalFixedValues: { operation_key: 'system.workflow_call' },
    uiSchema: [workflowField, runValuesField],
    color: '#5c6bc0',
  },
  {
    name: '반복',
    description: '목록의 항목마다 저장된 워크플로를 차례로 돌리고, 실행마다 첫 최종 결과를 순서대로 모아.',
    category: 'logic',
    exposedInputs: [
      workflowInput,
      input('items', '항목', 'json', { required: true }),
      input('input_key', '항목 입력', 'text'),
      runValuesInput,
    ],
    outputPorts: [output('results', '결과 목록', 'json'), output('count', '개수', 'number')],
    internalFixedValues: { operation_key: 'system.workflow_loop' },
    uiSchema: [
      workflowField,
      { key: 'items', label: '항목', data_type: 'json', placeholder: '["a", "b"]' },
      { key: 'input_key', label: '항목 입력', data_type: 'text', placeholder: '비우면 첫 실행 입력' },
      runValuesField,
    ],
    color: '#5c6bc0',
  },
];

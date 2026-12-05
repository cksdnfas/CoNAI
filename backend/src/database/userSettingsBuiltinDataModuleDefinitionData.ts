import type { BuiltinSystemModuleDefinition } from './userSettingsBuiltinModuleDefinitions';

const input = (key: string, label: string, data_type: string, extra: Record<string, unknown> = {}) => ({ key, label, direction: 'input', data_type, required: false, multiple: false, ...extra });
const output = (key: string, label: string, data_type: string, required = false) => ({ key, label, direction: 'output', data_type, required, multiple: false });
const valueRows = { default_value: [], description: '이름/값 목록이야. 행마다 값을 쓰거나 노드를 연결해.' };

/** Built-in nodes that shape data: text templates, JSON objects, arithmetic, a many-way switch and a merge. */
export const BUILTIN_DATA_NODE_DEFINITIONS: BuiltinSystemModuleDefinition[] = [
  {
    name: '문자열 템플릿',
    description: '템플릿의 {{이름}} 자리를 같은 이름의 값으로 바꿔서 텍스트로 내보내. 없는 이름은 빈칸이 돼.',
    category: 'utility',
    exposedInputs: [
      input('template', '템플릿', 'text', { description: '{{이름}} 자리를 넣은 텍스트야.' }),
      input('values', '값', 'json', valueRows),
    ],
    outputPorts: [output('text', '텍스트', 'text', true)],
    internalFixedValues: { operation_key: 'system.text_template' },
    uiSchema: [
      { key: 'template', label: '템플릿', data_type: 'text', placeholder: '예: {{name}}의 {{style}} 그림' },
      { key: 'values', label: '값', data_type: 'json', default_value: [], ui_hint: 'key_value_entries' },
    ],
    color: '#4db6ac',
  },
  {
    name: 'JSON 조립',
    description: '이름/값 목록을 JSON 객체 하나로 묶어. 이름에 점을 쓰면(a.b) 안쪽 객체로 들어가.',
    category: 'utility',
    exposedInputs: [input('values', '값', 'json', valueRows)],
    outputPorts: [output('json', 'JSON', 'json', true)],
    internalFixedValues: { operation_key: 'system.json_build' },
    uiSchema: [{ key: 'values', label: '값', data_type: 'json', default_value: [], ui_hint: 'key_value_entries' }],
    color: '#26a69a',
  },
  {
    name: '수학',
    description: 'A와 B를 고른 연산으로 계산해. 반올림·내림·올림·절댓값은 A만 써.',
    category: 'utility',
    exposedInputs: [input('a', 'A', 'number', { required: true }), input('b', 'B', 'number')],
    outputPorts: [output('number', '결과', 'number', true)],
    internalFixedValues: { operation_key: 'system.math' },
    uiSchema: [
      {
        key: 'operator',
        label: '연산',
        data_type: 'select',
        default_value: '+',
        options: [
          { value: '+', label: 'A + B' },
          { value: '-', label: 'A - B' },
          { value: '*', label: 'A × B' },
          { value: '/', label: 'A ÷ B' },
          { value: '%', label: 'A ÷ B 나머지' },
          { value: 'min', label: '작은 값' },
          { value: 'max', label: '큰 값' },
          { value: 'pow', label: 'A의 B제곱' },
          { value: 'round', label: 'A 반올림' },
          { value: 'floor', label: 'A 내림' },
          { value: 'ceil', label: 'A 올림' },
          { value: 'abs', label: 'A 절댓값' },
        ],
      },
    ],
    color: '#42a5f5',
  },
  {
    name: 'Switch',
    description: '입력값과 같은 갈래로만 값을 넘기고, 맞는 갈래가 없으면 기본으로 넘겨. 안 고른 갈래 뒤 노드는 건너뛰어.',
    category: 'logic',
    exposedInputs: [input('value', '입력값', 'any', { description: '갈래 값과 비교하고 고른 갈래로 그대로 넘길 값이야.' })],
    outputPorts: [1, 2, 3, 4, 5].map((n) => output(`case_${n}`, `갈래 ${n}`, 'any')).concat(output('default', '기본', 'any')),
    internalFixedValues: { operation_key: 'system.logic_switch' },
    uiSchema: [1, 2, 3, 4, 5].map((n) => ({ key: `case_${n}`, label: `갈래 ${n} 값`, data_type: 'text', ui_hint: 'inline' })),
    color: '#7e57c2',
  },
  {
    name: '합류',
    description: '1번부터 처음으로 값이 들어온 입력 하나를 그대로 넘겨. IF 두 갈래를 다시 합칠 때 써.',
    category: 'logic',
    exposedInputs: [1, 2, 3, 4].map((n) => input(`value_${n}`, `값 ${n}`, 'any')),
    outputPorts: [output('value', '값', 'any', true)],
    internalFixedValues: { operation_key: 'system.coalesce' },
    uiSchema: [],
    color: '#7e57c2',
  },
];

import type { BuiltinSystemModuleDefinition } from './userSettingsBuiltinModuleDefinitions';

const input = (key: string, label: string, data_type: string, required = false, default_value?: unknown) =>
  ({ key, label, direction: 'input', data_type, required, multiple: false, ...(default_value === undefined ? {} : { default_value }) });
const output = (key: string, label: string, data_type: string) => ({ key, label, direction: 'output', data_type, required: false, multiple: false });

/** Built-in nodes that order and edit sounds the way the audio studio does. */
export const BUILTIN_AUDIO_NODE_DEFINITIONS: BuiltinSystemModuleDefinition[] = [
  {
    name: '오디오 생성',
    description: '오디오 스튜디오처럼 ComfyUI로 소리를 만들어. 결과는 오디오 스튜디오의 생성 탭 프로젝트에 들어가.',
    category: 'generation',
    exposedInputs: [
      input('prompt', '프롬프트', 'prompt', true),
      input('seconds', '길이(초)', 'number', false, 3),
      input('count', '생성 수', 'number', false, 1),
      input('seed', '시드', 'number'),
      input('workflow_id', '워크플로', 'number'),
    ],
    outputPorts: [
      output('audio', '오디오', 'audio'),
      output('audios', '오디오 목록', 'json'),
    ],
    internalFixedValues: { operation_key: 'system.audio_order' },
    uiSchema: [
      { key: 'seconds', label: '길이(초)', data_type: 'number', default_value: 3, min: 0.1, step: 0.1 },
      { key: 'count', label: '생성 수', data_type: 'number', default_value: 1, min: 1, max: 50 },
      { key: 'seed', label: '시드', data_type: 'number', placeholder: '비워두면 랜덤' },
      { key: 'workflow_id', label: '워크플로', data_type: 'number', options_source: 'audio_workflows' },
    ],
    color: '#7e57c2',
  },
  {
    name: '오디오 편집',
    description: '오디오 스튜디오 편집처럼 소리를 자르고 음량·피치·속도·페이드를 바꿔 새 후보로 저장해.',
    category: 'utility',
    exposedInputs: [
      input('audio', '오디오', 'audio', true),
      input('start', '시작', 'number', false, 0),
      input('end', '끝', 'number'),
      input('gain_db', '음량', 'number', false, 0),
      input('pitch_semitones', '피치', 'number', false, 0),
      input('speed', '속도', 'number', false, 1),
      input('fade_in', '페이드 인', 'number', false, 0.005),
      input('fade_out', '페이드 아웃', 'number', false, 0.01),
    ],
    outputPorts: [output('audio', '오디오', 'audio')],
    internalFixedValues: { operation_key: 'system.audio_edit' },
    uiSchema: [
      { key: 'start', label: '시작', data_type: 'number', default_value: 0, min: 0, step: 0.001 },
      { key: 'end', label: '끝', data_type: 'number', min: 0, step: 0.001, placeholder: '비워두면 끝까지' },
      { key: 'gain_db', label: '음량', data_type: 'number', default_value: 0, min: -60, max: 24, step: 0.5 },
      { key: 'pitch_semitones', label: '피치', data_type: 'number', default_value: 0, min: -24, max: 24, step: 0.5 },
      { key: 'speed', label: '속도', data_type: 'number', default_value: 1, min: 0.25, max: 4, step: 0.05 },
      { key: 'fade_in', label: '페이드 인', data_type: 'number', default_value: 0.005, min: 0, max: 5, step: 0.005 },
      { key: 'fade_out', label: '페이드 아웃', data_type: 'number', default_value: 0.01, min: 0, max: 5, step: 0.005 },
    ],
    color: '#7e57c2',
  },
];

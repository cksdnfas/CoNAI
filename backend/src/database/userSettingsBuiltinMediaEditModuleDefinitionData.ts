import type { BuiltinSystemModuleDefinition } from './userSettingsBuiltinModuleDefinitions';

const input = (key: string, label: string, data_type: string, extra: Record<string, unknown> = {}) => ({ key, label, direction: 'input', data_type, required: false, multiple: false, ...extra });
const output = (key: string, label: string, data_type: string) => ({ key, label, direction: 'output', data_type, required: true, multiple: false });

/** Built-in nodes that edit media on the server; each result is a new library item. */
export const BUILTIN_MEDIA_EDIT_NODE_DEFINITIONS: BuiltinSystemModuleDefinition[] = [
  {
    name: '영상 프레임',
    description: '영상에서 프레임 한 장을 꺼내 새 이미지로 저장해.',
    category: 'utility',
    exposedInputs: [input('video', '영상', 'video', { required: true }), input('seconds', '초', 'number')],
    outputPorts: [output('image', '이미지', 'image')],
    internalFixedValues: { operation_key: 'system.video_frame' },
    uiSchema: [
      {
        key: 'position',
        label: '위치',
        data_type: 'select',
        default_value: 'first',
        options: [
          { value: 'first', label: '처음' },
          { value: 'middle', label: '중간' },
          { value: 'last', label: '끝' },
          { value: 'seconds', label: '초 지정' },
        ],
      },
    ],
    color: '#5c6bc0',
  },
  {
    name: '이미지 크기·형식',
    description: '이미지를 자르고 크기와 형식을 바꿔 새 이미지로 저장해.',
    category: 'utility',
    exposedInputs: [
      input('image', '이미지', 'image', { required: true }),
      input('width', '가로', 'number'),
      input('height', '세로', 'number'),
      input('scale', '배율', 'number'),
      input('quality', '품질', 'number', { default_value: 90 }),
      input('crop_x', '자르기 X', 'number'),
      input('crop_y', '자르기 Y', 'number'),
      input('crop_width', '자르기 가로', 'number'),
      input('crop_height', '자르기 세로', 'number'),
    ],
    outputPorts: [output('image', '이미지', 'image')],
    internalFixedValues: { operation_key: 'system.image_resize' },
    uiSchema: [
      {
        key: 'fit',
        label: '맞춤',
        data_type: 'select',
        default_value: 'contain',
        options: [
          { value: 'contain', label: '안에 맞추기' },
          { value: 'cover', label: '채우고 자르기' },
          { value: 'fill', label: '늘리기' },
        ],
      },
      {
        key: 'format',
        label: '형식',
        data_type: 'select',
        default_value: 'png',
        options: [
          { value: 'png', label: 'PNG' },
          { value: 'jpeg', label: 'JPEG' },
          { value: 'webp', label: 'WebP' },
        ],
      },
    ],
    color: '#29b6f6',
  },
  {
    name: '영상 자르기',
    description: '영상의 시작 초부터 끝 초까지를 새 영상으로 저장해.',
    category: 'utility',
    exposedInputs: [input('video', '영상', 'video', { required: true }), input('start', '시작 초', 'number', { default_value: 0 }), input('end', '끝 초', 'number')],
    outputPorts: [output('video', '영상', 'video')],
    internalFixedValues: { operation_key: 'system.video_trim' },
    uiSchema: [],
    color: '#5c6bc0',
  },
  {
    name: '영상 잇기',
    description: '연결한 순서대로 영상을 이어 새 영상으로 저장해.',
    category: 'utility',
    exposedInputs: [input('videos', '영상', 'video', { required: true, multiple: true })],
    outputPorts: [output('video', '영상', 'video')],
    internalFixedValues: { operation_key: 'system.video_concat' },
    uiSchema: [],
    color: '#5c6bc0',
  },
  {
    name: 'AI 지우개',
    description: '마스크의 흰 부분을 주변에 맞춰 채워서 새 이미지로 저장해.',
    category: 'utility',
    exposedInputs: [input('image', '이미지', 'image', { required: true }), input('mask', '마스크', 'mask', { required: true })],
    outputPorts: [output('image', '이미지', 'image')],
    internalFixedValues: { operation_key: 'system.ai_erase' },
    uiSchema: [],
    color: '#29b6f6',
  },
];

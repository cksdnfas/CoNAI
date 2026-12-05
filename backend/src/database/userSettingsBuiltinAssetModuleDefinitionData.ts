import type { BuiltinSystemModuleDefinition } from './userSettingsBuiltinModuleDefinitions';

const output = (key: string, label: string, data_type: string) => ({ key, label, direction: 'output', data_type, required: false, multiple: false });

/** Built-in nodes that load a saved character look or art style from their libraries. */
export const BUILTIN_ASSET_NODE_DEFINITIONS: BuiltinSystemModuleDefinition[] = [
  {
    name: '캐릭터 외형 불러오기',
    description: '캐릭터 라이브러리에서 외형 태그, 의상 태그, 기준 이미지, 표정을 불러와.',
    category: 'get',
    exposedInputs: [
      { key: 'character_setting_id', label: '캐릭터', direction: 'input', data_type: 'number', required: true, multiple: false },
      { key: 'outfit', label: '의상', direction: 'input', data_type: 'text', required: false, multiple: false },
    ],
    outputPorts: [
      output('appearance', '외형', 'prompt'),
      output('outfit_tags', '의상 태그', 'prompt'),
      output('reference_image', '기준 이미지', 'image'),
      output('avatar', '아바타', 'image'),
      output('references', '참고 이미지 목록', 'json'),
      output('expressions', '표정', 'json'),
      output('metadata', '정보', 'json'),
    ],
    internalFixedValues: { operation_key: 'system.load_character_setting' },
    uiSchema: [
      { key: 'character_setting_id', label: '캐릭터', data_type: 'number', options_source: 'character_settings' },
      { key: 'outfit', label: '의상', data_type: 'text', placeholder: '비우면 기본 의상' },
    ],
    color: '#ec407a',
  },
  {
    name: '스타일 불러오기',
    description: '스타일 라이브러리에서 긍정·부정 프롬프트와 참조 이미지를 불러와.',
    category: 'get',
    exposedInputs: [
      { key: 'style_id', label: '스타일', direction: 'input', data_type: 'number', required: true, multiple: false },
    ],
    outputPorts: [
      output('positive', '긍정', 'prompt'),
      output('negative', '부정', 'prompt'),
      output('image', '참조 이미지', 'image'),
      output('images', '참조 이미지 목록', 'json'),
      output('metadata', '정보', 'json'),
    ],
    internalFixedValues: { operation_key: 'system.load_art_style' },
    uiSchema: [
      { key: 'style_id', label: '스타일', data_type: 'number', options_source: 'art_styles' },
    ],
    color: '#ab47bc',
  },
];

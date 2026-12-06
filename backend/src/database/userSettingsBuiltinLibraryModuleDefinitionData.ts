import type { BuiltinSystemModuleDefinition } from './userSettingsBuiltinModuleDefinitions';

const input = (key: string, label: string, data_type: string, extra: Record<string, unknown> = {}) => ({ key, label, direction: 'input', data_type, required: false, multiple: false, ...extra });
const output = (key: string, label: string, data_type: string) => ({ key, label, direction: 'output', data_type, required: false, multiple: false });
const groupField = { key: 'library_group_id', label: '그룹', data_type: 'number', options_source: 'library_groups' };
const ratingField = { key: 'max_rating', label: '최대 등급', data_type: 'number', options_source: 'rating_tiers' };
const limitField = { key: 'limit', label: '개수', data_type: 'number', default_value: 20 };
const listOutputs = (itemKey: string, itemLabel: string) => [output('images', '목록', 'json'), output(itemKey, itemLabel, 'any'), output('count', '개수', 'number')];

/** The group, tag and rating filter of the random library image and video nodes; empty picks from the whole library. */
export const LIBRARY_FILTER_INPUTS = [input('library_group_id', '그룹', 'number'), input('search_tags', '태그', 'text'), input('max_rating', '최대 등급', 'number')];
export const LIBRARY_FILTER_FIELDS = [groupField, { key: 'search_tags', label: '태그', data_type: 'text', placeholder: '쉼표로 구분' }, ratingField];

/** Built-in nodes that search the library, read a group, and put items into a group. */
export const BUILTIN_LIBRARY_NODE_DEFINITIONS: BuiltinSystemModuleDefinition[] = [
  {
    name: '라이브러리 검색',
    description: '자동 태그와 검색 조건으로 라이브러리를 찾아서 목록과 첫 항목을 내보내.',
    category: 'get',
    exposedInputs: [
      input('search_tags', '태그', 'text'),
      input('search_filter', '검색 조건', 'json', { description: '라이브러리 검색 필터(and_group·or_group·exclude_group)나 그룹 자동수집 규칙 목록이야.' }),
      input('max_rating', '최대 등급', 'number'),
      input('limit', '개수', 'number', { default_value: 20 }),
    ],
    outputPorts: listOutputs('first', '첫 항목'),
    internalFixedValues: { operation_key: 'system.library_search' },
    uiSchema: [
      { key: 'search_tags', label: '태그', data_type: 'text', placeholder: '쉼표로 구분, 모두 맞아야 해' },
      {
        key: 'media_kind',
        label: '종류',
        data_type: 'select',
        default_value: 'image',
        options: [
          { value: 'image', label: '이미지' },
          { value: 'video', label: '영상' },
          { value: 'all', label: '전체' },
        ],
      },
      ratingField,
      limitField,
      {
        key: 'sort',
        label: '정렬',
        data_type: 'select',
        default_value: 'newest',
        options: [
          { value: 'newest', label: '최신순' },
          { value: 'random', label: '무작위' },
        ],
      },
    ],
    color: '#7e57c2',
  },
  {
    name: '그룹 이미지',
    description: '라이브러리 그룹의 이미지·영상을 최신순 목록이나 랜덤 1개로 꺼내와.',
    category: 'get',
    exposedInputs: [input('library_group_id', '그룹', 'number', { required: true }), input('limit', '개수', 'number', { default_value: 20 })],
    outputPorts: listOutputs('image', '이미지'),
    internalFixedValues: { operation_key: 'system.group_images' },
    uiSchema: [
      groupField,
      {
        key: 'mode',
        label: '방식',
        data_type: 'select',
        default_value: 'all',
        options: [
          { value: 'all', label: '목록' },
          { value: 'random', label: '랜덤 1개' },
        ],
      },
      limitField,
    ],
    color: '#7e57c2',
  },
  {
    name: '그룹에 넣기',
    description: '라이브러리 이미지·영상이나 그 목록을 라이브러리 그룹에 넣어. 이미 있으면 그대로 두고, 그룹 경로를 비우면 실행 기본 그룹을 써.',
    category: 'output',
    exposedInputs: [
      input('image', '이미지', 'any', { required: true }),
      input('group_path', '그룹 경로', 'text', { description: '이미지를 넣을 그룹 경로(예: 프로젝트/이펙트). 없는 그룹은 만들고, 비우면 실행 기본 그룹을 써.' }),
    ],
    outputPorts: [output('images', '넣은 목록', 'json'), output('count', '새로 넣은 수', 'number')],
    internalFixedValues: { operation_key: 'system.add_to_group' },
    uiSchema: [{ key: 'group_path', label: '그룹 경로', data_type: 'text', ui_hint: 'group_path', placeholder: '프로젝트/이펙트 (비우면 실행 기본 그룹)' }],
    color: '#ffa726',
  },
];

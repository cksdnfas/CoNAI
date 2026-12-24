import { CHAT_PAGE_LIMITS, HEADER_NAVIGATION_PAGE_KEYS, HEADER_NAVIGATION_TOOL_KEYS, MAX_RECYCLE_BIN_RETENTION_DAYS, POSTS_SAFETY_LIMITS, SETTINGS_ROW_BY_ID } from '@conai/shared'
import type {
  AiRuntimeSettings,
  AppearanceSettings,
  EmbeddingSettings,
  ChatPageField,
  ChatPageValue,
  GeneralSettings,
  GenerationThrottleSettings,
  HeaderNavigationItemKey,
  ImageSaveSettings,
  KaloscopeSettings,
  MetadataExtractionSettings,
  PostsSettings,
  TaggerSettings,
  ThumbnailSettings,
  VideoOptimizationSettings,
} from '@conai/shared'
import type { TranslationDictionary, useI18n } from '@/i18n'
import type { RatingWeightsRecord } from '@/lib/api-settings'
import { APPEARANCE_PRESETS, DENSITY_PRESETS, FONT_PRESETS, GLASS_PRESETS, RADIUS_PRESETS, SHADOW_PRESETS, SURFACE_PRESETS } from '@/lib/appearance-presets'
import { DEFAULT_HEADER_NAVIGATION_SETTINGS } from '@/lib/settings-defaults'
import type { RatingTierRecord } from '@/features/search/search-types'
import type { SettingsTab } from './settings-tabs'
import type { PluginPageLink } from '@/features/plugins/use-plugin-pages'
import { VIDEO_OPTIMIZATION_PRESETS } from './video-optimization-presets'

/**
 * The settings drafts a connected chat reads and fills. Field ids are `<section>.<path>` (general fields keep their
 * bare path); a fill only changes the draft, and the page save bar still saves it.
 */
export type SettingsChatSources = {
  general: GeneralSettings | null
  appearance: AppearanceSettings | null
  metadata: MetadataExtractionSettings | null
  imageSave: ImageSaveSettings | null
  thumbnail: ThumbnailSettings | null
  videoOptimization: VideoOptimizationSettings | null
  generationThrottle: GenerationThrottleSettings | null
  aiRuntime: AiRuntimeSettings | null
  tagger: TaggerSettings | null
  kaloscope: KaloscopeSettings | null
  embedding: EmbeddingSettings | null
  ratingWeights: RatingWeightsRecord | null
  posts: PostsSettings | null
  ratingTiers: RatingTierRecord[] | null
  taggerModels: string[]
  pluginPages?: PluginPageLink[]
}

type ObjectSection = Exclude<keyof SettingsChatSources, 'ratingTiers' | 'taggerModels' | 'pluginPages'>

export type SettingsChatSetters = { [K in ObjectSection]: (next: NonNullable<SettingsChatSources[K]>) => void } & {
  ratingTier: (tierId: number, patch: Partial<Pick<RatingTierRecord, 'tier_name' | 'min_score' | 'color' | 'feed_visibility'>>) => void
}

type Translate = ReturnType<typeof useI18n>['t']
type FieldSpec = Omit<ChatPageField, 'id' | 'value' | 'label'> & { path: string; label: TranslationDictionary; fallback?: ChatPageValue; group?: TranslationDictionary }

const toggle = (path: string, label: TranslationDictionary): FieldSpec => ({ path, label, type: 'boolean', fallback: false })
const count = (path: string, label: TranslationDictionary, min: number, max?: number): FieldSpec => ({ path, label, type: 'number', integer: true, min, ...(max === undefined ? {} : { max }) })
const choice = (path: string, label: TranslationDictionary, options: readonly string[]): FieldSpec => ({ path, label, type: 'select', options: [...options] })
const color = (path: string, label: TranslationDictionary): FieldSpec => ({ path, label: { ko: `${label.ko} (#rrggbb)`, en: `${label.en} (#rrggbb)` }, type: 'text', fallback: '' })

function grouped(group: TranslationDictionary, specs: FieldSpec[]): FieldSpec[] {
  return specs.map((spec) => ({ ...spec, group }))
}

/**
 * Model-only notes for inputs whose label does not say enough (English, never shown on screen). Every connected
 * request carries them, so they stay a short line each, and only where the label falls short.
 */
const FIELD_HINTS: Record<string, string> = {
  'metadata.enableSecondaryExtraction': 'Reads NovelAI prompts hidden in PNG pixels; slower scans',
  'aiRuntime.torchBackend': 'Takes effect only after settings.ai_runtime install',
  'tagger.model': 'haruka: default 2026-11 tagger (CPU+GPU, 98.8k tags); pixai-v1: 2026-05, CUDA GPU only; vit/swinv2/convnext: 2024-03 WD v3',
  'kaloscope.styleVectors': 'Needed for 화풍 유사 (similar style) on the image detail',
  'embedding.lorebook': 'Lore entries fire when the topic matches, without the keyword',
  'embedding.imageSearch': 'Library 설명 search and 내용 유사; ~0.7 s per image on CPU, more RAM',
}

const PINNED_PAGES_GROUP: TranslationDictionary = { ko: '상단 고정 페이지', en: 'Pinned pages' }

const HEADER_NAVIGATION_LABELS: Record<HeaderNavigationItemKey, TranslationDictionary> = {
  access: { ko: '이용 가능 페이지', en: 'Available pages' },
  home: { ko: '갤러리', en: 'Gallery' },
  groups: { ko: '그룹', en: 'Groups' },
  prompts: { ko: '프롬프트', en: 'Prompts' },
  characters: { ko: '캐릭터', en: 'Characters' },
  generation: { ko: '생성', en: 'Generation' },
  audio: { ko: '오디오', en: 'Audio' },
  posts: { ko: '게시판', en: 'Posts' },
  sprite: { ko: '스프라이트', en: 'Sprites' },
  chat: { ko: '채팅', en: 'Chat' },
  upload: { ko: '업로드', en: 'Upload' },
  files: { ko: '파일함', en: 'Files' },
  wallpaper: { ko: '월페이퍼', en: 'Wallpaper' },
  settings: { ko: '설정', en: 'Settings' },
  search: { ko: '검색', en: 'Search' },
  queue: { ko: '대기열', en: 'Queue' },
  account: { ko: '사용자', en: 'User' },
}

const GENERAL_BASIC: FieldSpec[] = [
  choice('language', { ko: '언어', en: 'Language' }, ['ko', 'en']),
  toggle('promptForDownloadLocation', { ko: '다운로드할 때 파일명과 위치 확인', en: 'Ask for file name and save location' }),
  { ...toggle('enableGallery', { ko: '갤러리 기능 사용', en: 'Enable gallery features' }), fallback: true },
  { ...toggle('showRatingBadges', { ko: '등급 배지 표시', en: 'Show rating badges' }), fallback: true },
  // A page's flag pins it to the top bar (the rest sit in the grouped menus); a tool's flag shows it on the right.
  ...HEADER_NAVIGATION_PAGE_KEYS.map((key): FieldSpec => ({ ...toggle(`headerNavigation.${key}`, HEADER_NAVIGATION_LABELS[key]), fallback: DEFAULT_HEADER_NAVIGATION_SETTINGS[key], group: PINNED_PAGES_GROUP })),
  ...HEADER_NAVIGATION_TOOL_KEYS.map((key): FieldSpec => ({ ...toggle(`headerNavigation.${key}`, HEADER_NAVIGATION_LABELS[key]), fallback: DEFAULT_HEADER_NAVIGATION_SETTINGS[key], group: { ko: '오른쪽 고정 메뉴', en: 'Fixed right-side menu' } })),
]

const APPEARANCE: FieldSpec[] = grouped({ ko: '테마', en: 'Theme' }, [
  choice('themeMode', { ko: '모드', en: 'Mode' }, ['light', 'dark', 'system']),
  choice('accentPreset', { ko: '강조색', en: 'Accent' }, [...Object.keys(APPEARANCE_PRESETS), 'custom']),
  color('customPrimaryColor', { ko: '기본 강조색 (강조색 custom일 때)', en: 'Primary accent (custom accent)' }),
  color('customSecondaryColor', { ko: '보조 강조색 (강조색 custom일 때)', en: 'Secondary accent (custom accent)' }),
  choice('surfacePreset', { ko: '표면', en: 'Surfaces' }, [...Object.keys(SURFACE_PRESETS), 'custom']),
  color('customSurfaceBackgroundColor', { ko: '배경 (표면 custom일 때)', en: 'Background (custom surfaces)' }),
  color('customSurfaceLowestColor', { ko: '사이드바 바탕 (표면 custom일 때, 비우면 자동)', en: 'Sidebar background (custom surfaces, empty = auto)' }),
  color('customSurfaceContainerColor', { ko: '컨테이너 1 (표면 custom일 때)', en: 'Container 1 (custom surfaces)' }),
  color('customSurfaceLowColor', { ko: '컨테이너 2 (표면 custom일 때, 비우면 자동)', en: 'Container 2 (custom surfaces, empty = auto)' }),
  color('customSurfaceHighColor', { ko: '호버 / 활성 (표면 custom일 때)', en: 'Hover / active (custom surfaces)' }),
  choice('density', { ko: '밀도', en: 'Density' }, Object.keys(DENSITY_PRESETS)),
  choice('fontPreset', { ko: '폰트', en: 'Font' }, Object.keys(FONT_PRESETS)),
  count('fontScalePercent', { ko: 'UI 배율 (%)', en: 'UI scale (%)' }, 85, 200),
  count('textScalePercent', { ko: '글자 크기 (%)', en: 'Text size (%)' }, 85, 200),
  choice('bodyFontWeightPreset', { ko: '본문 굵기', en: 'Body weight' }, ['regular', 'medium']),
  choice('emphasisFontWeightPreset', { ko: '강조 굵기', en: 'Emphasis weight' }, ['standard', 'bold']),
  count('desktopPageColumnsMinWidth', { ko: '데스크톱 본문 2칼럼 전환폭 (px)', en: 'Desktop content two-column breakpoint (px)' }, 768, 1800),
  choice('radiusPreset', { ko: '모서리', en: 'Corners' }, Object.keys(RADIUS_PRESETS)),
  choice('glassPreset', { ko: '유리감', en: 'Glass effect' }, Object.keys(GLASS_PRESETS)),
  choice('shadowPreset', { ko: '그림자', en: 'Shadow' }, Object.keys(SHADOW_PRESETS)),
  count('selectionOutlineWidth', { ko: '선택 테두리 두께 (px)', en: 'Selection border width (px)' }, 1, 8),
  choice('groupExplorerCardStyle', { ko: '그룹 카드 스타일', en: 'Group card style' }, ['compact-row', 'media-tile']),
  count('detailRelatedImageMobileColumns', { ko: '유사 이미지 한 줄 카드 수 (모바일)', en: 'Similar images per row (mobile)' }, 1, 6),
  count('detailRelatedImageColumns', { ko: '유사 이미지 한 줄 카드 수 (데스크톱)', en: 'Similar images per row (desktop)' }, 1, 6),
  choice('detailRelatedImageAspectRatio', { ko: '유사 이미지 카드 비율', en: 'Similar image card ratio' }, ['original', 'square', 'portrait', 'landscape']),
  count('imageListGap', { ko: '이미지 간격 (px, 홈 갤러리 기준 — 다른 목록은 같은 비율)', en: 'Image gap (px, home gallery; other lists scale by the same ratio)' }, 0, 40),
  choice('imageTileRadius', { ko: '썸네일 모서리 (theme 테마 따름)', en: 'Thumbnail corners (theme = follow theme)' }, ['theme', 'none', 'small', 'medium', 'large']),
  choice('imageHoverEffect', { ko: '썸네일 호버 효과', en: 'Thumbnail hover effect' }, ['dim', 'zoom', 'none']),
  count('sensitiveBlurPx', { ko: '가림 블러 강도 (px)', en: 'Hidden preview blur (px)' }, 8, 64),
  toggle('reduceMotion', { ko: '애니메이션 줄이기', en: 'Reduce motion' }),
  color('positiveBadgeColor', { ko: '포지티브 배지', en: 'Positive badge' }),
  color('negativeBadgeColor', { ko: '네거티브 배지', en: 'Negative badge' }),
  color('autoBadgeColor', { ko: '오토 배지', en: 'Auto badge' }),
  color('ratingBadgeColor', { ko: '평가 배지', en: 'Rating badge' }),
])

/** Optional theme colours the editor stores as missing when emptied. */
const OPTIONAL_APPEARANCE_COLORS = new Set(['customSurfaceLowestColor', 'customSurfaceLowColor'])

const GENERAL_LIBRARY: FieldSpec[] = [
  { ...choice('imageSimilarityCheckMode', { ko: '유사/중복 검사 (manual 수동 · always 상세 열 때 자동)', en: 'Similar/duplicate check (manual · always on detail open)' }, ['manual', 'always']), fallback: 'always' },
]

const METADATA: FieldSpec[] = grouped({ ko: '메타데이터', en: 'Metadata' }, [
  toggle('enableSecondaryExtraction', { ko: 'PNG 숨은 생성 정보 찾기', en: 'Look for hidden generation info in PNGs' }),
  choice('stealthScanMode', { ko: '숨은 정보 탐색 방식 (fast 빠르게 · full 전체 · skip 찾지 않음)', en: 'Hidden info scan (fast · full · skip)' }, ['fast', 'full', 'skip']),
  { path: 'stealthMaxFileSizeMB', label: { ko: '숨은 정보 탐색 최대 파일 크기 (MB)', en: 'Hidden info scan max file size (MB)' }, type: 'number', min: 1 },
  { path: 'stealthMaxResolutionMP', label: { ko: '숨은 정보 탐색 최대 해상도 (MP)', en: 'Hidden info scan max resolution (MP)' }, type: 'number', min: 1 },
  toggle('skipStealthForComfyUI', { ko: 'ComfyUI 이미지로 확인되면 숨은 정보 찾기 생략', en: 'Skip the hidden info scan for images identified as ComfyUI' }),
  toggle('skipStealthForWebUI', { ko: 'WebUI 이미지로 확인되면 숨은 정보 찾기 생략', en: 'Skip the hidden info scan for images identified as WebUI' }),
])

const IMAGE_SAVE: FieldSpec[] = grouped({ ko: '이미지 저장', en: 'Image saving' }, [
  choice('defaultFormat', { ko: '기본 포맷', en: 'Default format' }, ['original', 'png', 'jpeg', 'webp']),
  count('quality', { ko: '품질', en: 'Quality' }, 1, 100),
  toggle('resizeEnabled', { ko: '저장 전에 크기 조정', en: 'Resize before saving' }),
  count('maxPixels', { ko: '최대 화소 수 (가로×세로 픽셀, 4K = 8294400)', en: 'Max pixel count (width × height, 4K = 8294400)' }, 100_000, 268_000_000),
  toggle('alwaysShowDialog', { ko: '매번 팝업으로 확인 (끄면 설정값 자동 적용)', en: 'Confirm with a dialog every time (off = apply automatically)' }),
  toggle('applyToGenerationAttachments', { ko: '생성 첨부에 적용', en: 'Apply to generation attachments' }),
  toggle('applyToEditorSave', { ko: '생성 입력 편집에 적용', en: 'Apply to generation input edits' }),
  toggle('applyToCanvasSave', { ko: '라이브러리 편집본에 적용', en: 'Apply to library edits' }),
  toggle('applyToUpload', { ko: '업로드에 적용', en: 'Apply to uploads' }),
  toggle('applyToWorkflowOutputs', { ko: '워크플로 출력에 적용', en: 'Apply to workflow outputs' }),
])

const THUMBNAIL: FieldSpec[] = grouped({ ko: '썸네일', en: 'Thumbnail' }, [
  choice('size', { ko: '썸네일 크기', en: 'Thumbnail size' }, ['original', '2048', '1080', '720', '512']),
  count('quality', { ko: '썸네일 품질', en: 'Thumbnail quality' }, 60, 100),
])

const VIDEO_OPTIMIZATION: FieldSpec[] = grouped({ ko: '영상 저장', en: 'Video saving' }, [
  toggle('enabled', { ko: '비디오 최적화 사용', en: 'Enable video optimization' }),
  choice('preset', { ko: '프리셋 (고르면 화질·오디오도 그 값으로)', en: 'Preset (also sets quality and audio)' }, VIDEO_OPTIMIZATION_PRESETS.map((preset) => preset.value)),
  count('audioBitrateKbps', { ko: '오디오 비트레이트(kbps)', en: 'Audio bitrate (kbps)' }, 32, 320),
  count('crf', { ko: '화질 (CRF)', en: 'Quality (CRF)' }, 18, 40),
  toggle('applyToUpload', { ko: '업로드 비디오에 적용', en: 'Apply to uploaded videos' }),
  toggle('applyToGeneratedOutputs', { ko: '생성 결과 비디오에 적용', en: 'Apply to generated output videos' }),
  toggle('applyToBackupImports', { ko: '백업 유입 비디오에 적용', en: 'Apply to backup-imported videos' }),
])

function pacingSpecs(service: 'novelai' | 'codex' | 'imageApi', group: TranslationDictionary): FieldSpec[] {
  return grouped(group, [
    count(`${service}.maxConcurrentJobs`, { ko: '동시 실행 수', en: 'Concurrent jobs' }, 1, 8),
    count(`${service}.scheduleWindowMinutes`, { ko: '기간(분)', en: 'Window (minutes)' }, 1, 1440),
    count(`${service}.scheduleJobCount`, { ko: '생성횟수', en: 'Job count' }, 1, 10000),
    choice(`${service}.scheduleMode`, { ko: '분배 (even 균등 · random 비균등)', en: 'Distribution (even · random)' }, ['even', 'random']),
    count(`${service}.minStartIntervalSeconds`, { ko: '최소 간격(초)', en: 'Min gap (seconds)' }, 0, 3600),
  ])
}

const GENERATION_THROTTLE: FieldSpec[] = [
  ...grouped({ ko: '예약 작업', en: 'Reservations' }, [
    count('reservations.maxConcurrentJobs', { ko: '예약 동시 실행 수', en: 'Reservation concurrency' }, 1, 12),
    choice('reservations.userQueuePolicy', { ko: '사용자 대기열이 있을 때 (continue_limited 예약은 1개만 계속 · hold_until_empty 새 예약 시작 보류)', en: 'When a user queue exists (continue_limited · hold_until_empty)' }, ['continue_limited', 'hold_until_empty']),
  ]),
  ...pacingSpecs('novelai', { ko: 'NovelAI 생성 텀', en: 'NovelAI pacing' }),
  ...pacingSpecs('codex', { ko: 'Codex 생성 텀', en: 'Codex pacing' }),
  ...pacingSpecs('imageApi', { ko: '이미지 API 생성 텀', en: 'Image API pacing' }),
]

const DEVICES = ['auto', 'cpu', 'cuda']
const AI_RUNTIME: FieldSpec[] = grouped({ ko: 'AI 런타임', en: 'AI runtime' }, [
  choice('torchBackend', { ko: '빌드 (auto 추천, 바꾸면 설치해야 적용)', en: 'Build (auto recommended; applies after installing)' }, ['auto', 'cpu', 'cu126', 'cu130', 'cu132']),
  choice('pythonSource', { ko: 'Python (auto = 앱이 설치한 환경)', en: 'Python (auto = app-installed environment)' }, ['auto', 'custom']),
  // The server runs this executable, so a chat may read it but never fill it.
  { path: 'customPythonPath', label: { ko: '직접 지정 Python 경로', en: 'Custom Python path' }, type: 'text', editable: false, fallback: '' },
  count('cpuThreads', { ko: 'CPU 스레드 (0 = 코어 절반, 최대 8)', en: 'CPU threads (0 = half the cores, at most 8)' }, 0, 256),
])

const TAGGER: FieldSpec[] = grouped({ ko: '태거', en: 'Tagger' }, [
  toggle('enabled', { ko: '태거 활성화', en: 'Enable tagger' }),
  toggle('autoTagOnUpload', { ko: '업로드 시 자동 태깅', en: 'Auto tag on upload' }),
  choice('model', { ko: '모델 (기본 haruka, pixai-v1은 GPU 전용)', en: 'Model (default haruka; pixai-v1 needs a GPU)' }, ['haruka', 'pixai-v1', 'vit', 'swinv2', 'convnext']),
  choice('device', { ko: '실행 장치', en: 'Device' }, DEVICES),
  { path: 'generalThreshold', label: { ko: '일반 태그 기준값', en: 'General tag threshold' }, type: 'number', min: 0, max: 1 },
  { path: 'characterThreshold', label: { ko: '캐릭터 기준값', en: 'Character threshold' }, type: 'number', min: 0, max: 1 },
  toggle('keepModelLoaded', { ko: '모델 메모리 유지', en: 'Keep model in memory' }),
  count('autoUnloadMinutes', { ko: '자동 언로드(분)', en: 'Auto unload (minutes)' }, 1),
])

const KALOSCOPE: FieldSpec[] = grouped({ ko: 'Kaloscope', en: 'Kaloscope' }, [
  toggle('enabled', { ko: 'Kaloscope 활성화', en: 'Enable Kaloscope' }),
  toggle('autoTagOnUpload', { ko: '새 이미지 자동 처리', en: 'Process new images automatically' }),
  choice('device', { ko: '실행 장치', en: 'Device' }, DEVICES),
  count('topK', { ko: '작가 후보 수', en: 'Artist candidates' }, 1, 200),
  { ...toggle('styleVectors', { ko: '화풍 벡터 저장', en: 'Keep style vectors' }), fallback: true },
  toggle('keepModelLoaded', { ko: '모델 메모리 유지', en: 'Keep model in memory' }),
  count('autoUnloadMinutes', { ko: '자동 언로드(분)', en: 'Auto unload (minutes)' }, 1),
  { path: 'artistLinkUrlTemplate', label: { ko: 'Artist 링크 URL', en: 'Artist link URL' }, type: 'text', fallback: '' },
])

const EMBEDDING: FieldSpec[] = grouped({ ko: '임베딩', en: 'Embeddings' }, [
  toggle('enabled', { ko: '임베딩 사용', en: 'Use embeddings' }),
  toggle('chatRecall', { ko: '채팅 기억 회상', en: 'Chat memory recall' }),
  toggle('lorebook', { ko: '로어북 의미 발동', en: 'Lorebook by meaning' }),
  toggle('chatHistory', { ko: '채팅 기록 검색', en: 'Chat history search' }),
  toggle('fileSearch', { ko: '파일·회의록 검색', en: 'File and minutes search' }),
  { ...toggle('postSearch', { ko: '게시판 지식 의미 검색', en: 'Knowledge document search by meaning' }), fallback: false },
  toggle('imageSearch', { ko: '이미지 임베딩 (CPU로 라이브러리 색인)', en: 'Image embeddings (indexes the library on the CPU)' }),
  toggle('keepModelLoaded', { ko: '모델 메모리 유지', en: 'Keep model in memory' }),
  count('autoUnloadMinutes', { ko: '자동 언로드(분)', en: 'Auto unload (minutes)' }, 1, 1440),
])

const RATING_WEIGHTS: FieldSpec[] = (['general', 'sensitive', 'questionable', 'explicit'] as const).map((key): FieldSpec => ({
  path: `${key}_weight`,
  label: { ko: `${key[0].toUpperCase()}${key.slice(1)} 가중치`, en: `${key[0].toUpperCase()}${key.slice(1)} weight` },
  type: 'number',
  min: 0,
  group: { ko: '평가 가중치', en: 'Rating weights' },
}))

const SAFETY: FieldSpec[] = grouped({ ko: '안전 및 정리', en: 'Safety and cleanup' }, [
  toggle('deleteProtection.enabled', { ko: '삭제할 때 휴지통으로 보호', en: 'Protect deleted files with the recycle bin' }),
  count('deleteProtection.recycleBinRetentionDays', { ko: '휴지통 보관 기간 (일, 0이면 자동 비우기 끔)', en: 'Keep in recycle bin (days, 0 = never empty automatically)' }, 0, MAX_RECYCLE_BIN_RETENTION_DAYS),
  { ...count('generationHistoryMaxItems', { ko: '생성 히스토리 최대 항목 수', en: 'Generation history maximum items' }, 1, 1_000_000), fallback: 10_000 },
  toggle('autoCleanupCanvasOnShutdown', { ko: '종료 시 캔버스 임시 데이터 자동 정리', en: 'Clean up temporary canvas data on exit' }),
  toggle('applyRatingSafetyToGenerationHistory', { ko: '생성 히스토리에도 등급 표시 규칙 적용', en: 'Apply rating visibility rules to generation history' }),
])

const POSTS_LIMIT_LABELS: Record<keyof typeof POSTS_SAFETY_LIMITS, TranslationDictionary> = {
  chainDepth: { ko: '봇이 봇을 부르는 단계', en: 'Bot-to-bot call depth' },
  botsPerComment: { ko: '댓글 하나에 부를 봇 수', en: 'Bots per comment' },
  repliesPerPostPerHour: { ko: '글 하나의 시간당 봇 답글', en: 'Bot replies per post per hour' },
  callsPerProfilePerDay: { ko: '봇 하나의 하루 호출', en: 'Calls per bot per day' },
  summonsPerAccountPerHour: { ko: '계정 하나의 시간당 호출', en: 'Calls per account per hour' },
}

const POSTS: FieldSpec[] = [
  ...grouped({ ko: '게시판', en: 'Posts' }, [
    choice('layout', { ko: '기본 목록 모양', en: 'Default list layout' }, ['feed', 'cards', 'sns']),
    choice('botPostStatus', { ko: '봇이 쓴 글 (published 바로 발행 · draft 초안으로 두기)', en: 'Posts written by bots (published · draft)' }, ['published', 'draft']),
  ]),
  ...grouped({ ko: '댓글로 봇 부르기', en: 'Calling bots from comments' }, [
    toggle('safety.summonEnabled', { ko: '봇 부르기', en: 'Bot calls' }),
    ...(Object.keys(POSTS_LIMIT_LABELS) as Array<keyof typeof POSTS_SAFETY_LIMITS>).map((key) => count(`safety.${key}`, POSTS_LIMIT_LABELS[key], POSTS_SAFETY_LIMITS[key].min, POSTS_SAFETY_LIMITS[key].max)),
  ]),
  ...grouped({ ko: '주제 관련도', en: 'Topic relevance' }, [
    toggle('topicEvaluation.autoEnabled', { ko: '새 글 발행 후 자동 평가', en: 'Evaluate newly published posts' }),
    toggle('topicEvaluation.reevaluateOnEdit', { ko: '제목·본문 수정 후 재평가', en: 'Re-evaluate title or body edits' }),
    count('topicEvaluation.minimumScore', { ko: '목록 최소 관련도 (%)', en: 'Minimum list score (%)' }, 0, 100),
    count('topicEvaluation.maximumTopics', { ko: '목록 주제 수', en: 'Maximum topics in lists' }, 1, 20),
    count('topicEvaluation.dailyCallLimit', { ko: '계정당 하루 관련도 호출 한도', en: 'Daily topic calls per account' }, 0, 10000),
    count('topicEvaluation.dailyTokenLimit', { ko: '계정당 하루 관련도 토큰 한도', en: 'Daily topic tokens per account' }, 0, 100000000),
    count('topicEvaluation.maxInputCharacters', { ko: '관련도 평가 입력 글자 수', en: 'Topic evaluation input characters' }, 1000, 200000),
    count('topicEvaluation.maxRetries', { ko: '관련도 평가 재시도', en: 'Topic evaluation retries' }, 0, 10),
  ]),
]

const SECTION_SPECS: Record<ObjectSection, FieldSpec[]> = {
  general: [...GENERAL_BASIC, ...GENERAL_LIBRARY, ...SAFETY],
  appearance: APPEARANCE,
  metadata: METADATA,
  imageSave: IMAGE_SAVE,
  thumbnail: THUMBNAIL,
  videoOptimization: VIDEO_OPTIMIZATION,
  generationThrottle: GENERATION_THROTTLE,
  aiRuntime: AI_RUNTIME,
  tagger: TAGGER,
  kaloscope: KALOSCOPE,
  embedding: EMBEDDING,
  ratingWeights: RATING_WEIGHTS,
  posts: POSTS,
}

/** What each settings tab shows, by section and (for general settings) by the fields that tab renders. */
const TAB_SECTIONS: Partial<Record<SettingsTab, Array<[ObjectSection, FieldSpec[]]>>> = {
  general: [['general', GENERAL_BASIC], ['appearance', APPEARANCE]],
  library: [['general', GENERAL_LIBRARY], ['metadata', METADATA]],
  media: [['imageSave', IMAGE_SAVE], ['thumbnail', THUMBNAIL], ['videoOptimization', VIDEO_OPTIMIZATION]],
  auto: [['aiRuntime', AI_RUNTIME], ['kaloscope', KALOSCOPE], ['tagger', TAGGER], ['embedding', EMBEDDING], ['ratingWeights', RATING_WEIGHTS]],
  generation: [['generationThrottle', GENERATION_THROTTLE]],
  posts: [['posts', POSTS]],
  system: [['general', SAFETY]],
}

const TIER_FIELDS = ['tier_name', 'min_score', 'color', 'feed_visibility'] as const

function fieldId(section: ObjectSection | 'ratingTiers', path: string) {
  return section === 'general' ? path : `${section}.${path}`
}

function readPath(source: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined), source)
}

function writePath<T>(source: T, path: string, value: unknown): T {
  const [head, ...rest] = path.split('.')
  const base = (source && typeof source === 'object' ? source : {}) as Record<string, unknown>
  return { ...base, [head]: rest.length > 0 ? writePath(base[head], rest.join('.'), value) : value } as T
}

function buildField(section: ObjectSection, source: object, spec: FieldSpec, t: Translate): ChatPageField {
  const { path, label, fallback, group, ...rest } = spec
  const current = readPath(source, path)
  const id = fieldId(section, path)
  const row = SETTINGS_ROW_BY_ID[id]
  const description = row ? t(row.description) : ''
  return { ...rest, id, label: row ? t(row.label) : group ? `${t(group)} · ${t(label)}` : t(label), value: (current ?? fallback ?? '') as ChatPageValue, ...(description ? { hint: description } : {}), ...(FIELD_HINTS[id] ? { hint: FIELD_HINTS[id] } : {}) }
}

/** The registered inputs for one settings tab; sections whose draft has not loaded yet are left out. */
export function settingsChatFields(tab: SettingsTab, sources: SettingsChatSources, t: Translate): ChatPageField[] {
  const fields: ChatPageField[] = []
  for (const [section, specs] of TAB_SECTIONS[tab] ?? []) {
    const source = sources[section]
    if (!source) continue
    for (const spec of specs) {
      const field = buildField(section, source, spec, t)
      fields.push(section === 'tagger' && spec.path === 'model' && sources.taggerModels.length > 0 ? { ...field, options: sources.taggerModels } : field)
    }
  }
  if (tab === 'general' && sources.general) {
    const room = Math.max(0, CHAT_PAGE_LIMITS.fields - fields.length)
    for (const page of (sources.pluginPages ?? []).slice(0, room)) {
      fields.push({
        id: `headerNavigation.${page.id}`,
        label: `${t(PINNED_PAGES_GROUP)} · ${page.title} · ${page.pluginName}`.slice(0, 160),
        type: 'boolean',
        // Plugin pages start unpinned, in 확장.
        value: sources.general.headerNavigation[page.id] === true,
      })
    }
  }
  if (tab === 'auto' && sources.ratingTiers) {
    // Tiers are a list; four inputs each, as many as the snapshot has room for.
    const room = Math.max(0, Math.floor((CHAT_PAGE_LIMITS.fields - fields.length) / TIER_FIELDS.length))
    sources.ratingTiers.slice(0, room).forEach((tier, index) => {
      const group = `${t({ ko: '평가 등급', en: 'Rating tier' })} ${index + 1}${tier.tier_name ? ` (${tier.tier_name})` : ''}`
      fields.push(
        { id: `ratingTiers.${tier.id}.tier_name`, label: `${group} · ${t({ ko: '등급 이름', en: 'Tier name' })}`, type: 'text', value: tier.tier_name },
        { id: `ratingTiers.${tier.id}.min_score`, label: `${group} · ${t({ ko: '최소 점수 (앞 등급의 최대 점수도 이 값으로)', en: 'Minimum score (also the previous tier maximum)' })}`, type: 'number', min: 0, value: tier.min_score },
        { id: `ratingTiers.${tier.id}.color`, label: `${group} · ${t({ ko: '색상 (#rrggbb)', en: 'Color (#rrggbb)' })}`, type: 'text', value: tier.color ?? '' },
        { id: `ratingTiers.${tier.id}.feed_visibility`, label: `${group} · ${t({ ko: '피드 표시 (show · blur · hide)', en: 'Feed visibility (show · blur · hide)' })}`, type: 'select', options: ['show', 'blur', 'hide'], value: tier.feed_visibility ?? 'show' },
      )
    })
  }
  return fields
}

/** Resolve a field id back to its section and path, or null for an id no settings tab lets a chat fill. */
function locate(id: string): { section: ObjectSection; path: string } | null {
  const dot = id.indexOf('.')
  const head = dot > 0 ? id.slice(0, dot) : ''
  const [section, path] = head && head !== 'general' && head in SECTION_SPECS ? [head as ObjectSection, id.slice(dot + 1)] : ['general' as const, id]
  return SECTION_SPECS[section].some((spec) => spec.path === path && spec.editable !== false) ? { section, path } : null
}

/** Fill the drafts once per section, so several inputs of one section in one patch all land. */
export function applySettingsChatPatch(patch: Record<string, ChatPageValue>, sources: SettingsChatSources, setters: SettingsChatSetters) {
  const next = new Map<ObjectSection, object>()
  const tiers = new Map<number, Record<string, unknown>>()
  for (const [id, value] of Object.entries(patch)) {
    const tier = /^ratingTiers\.(\d+)\.(\w+)$/.exec(id)
    if (tier && (TIER_FIELDS as readonly string[]).includes(tier[2])) {
      const tierId = Number(tier[1])
      tiers.set(tierId, { ...tiers.get(tierId), [tier[2]]: value })
      continue
    }
    const pluginPage = sources.pluginPages?.find((page) => id === `headerNavigation.${page.id}`)
    const target = pluginPage && typeof value === 'boolean' ? { section: 'general' as const, path: id } : locate(id)
    if (!target) continue
    let base = next.get(target.section) ?? sources[target.section]
    if (!base) continue
    if (target.section === 'general' && target.path.startsWith('headerNavigation.')) {
      // Older saved settings may miss newer keys; the editor reads a missing key as its default (plugin pages unpinned).
      base = writePath(base, 'headerNavigation', { ...DEFAULT_HEADER_NAVIGATION_SETTINGS, ...(base as GeneralSettings).headerNavigation })
    }
    const stored = target.section === 'appearance' && OPTIONAL_APPEARANCE_COLORS.has(target.path) && value === '' ? undefined : value
    let updated = writePath(base, target.path, stored)
    if (target.section === 'videoOptimization' && target.path === 'preset') {
      const preset = VIDEO_OPTIMIZATION_PRESETS.find((item) => item.value === value)
      if (preset) {
        updated = { ...updated, ...('videoOptimization.crf' in patch ? {} : { crf: preset.crf }), ...('videoOptimization.audioBitrateKbps' in patch ? {} : { audioBitrateKbps: preset.audioBitrateKbps }) }
      }
    }
    next.set(target.section, updated)
  }
  for (const [section, value] of next) (setters[section] as (draft: object) => void)(value)
  for (const [tierId, tierPatch] of tiers) setters.ratingTier(tierId, tierPatch)
}

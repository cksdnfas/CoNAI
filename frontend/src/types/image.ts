import type { MediaTaggingState } from '@conai/shared'

export interface ImageAiPromptMetadata {
  prompt?: string | null
  negative_prompt?: string | null
  character_prompt_text?: string | null
  characters?: string[] | null
}

export interface ImageAiRawNaiCharacterCaption {
  char_caption?: string | null
  centers?: Array<{ x?: number | null; y?: number | null }> | null
}

export interface ImageAiRawNaiPromptCaption {
  base_caption?: string | null
  char_captions?: ImageAiRawNaiCharacterCaption[] | null
}

export interface ImageAiRawNaiPromptPayload {
  caption?: ImageAiRawNaiPromptCaption | null
  use_coords?: boolean | null
}

export interface ImageAiRawNaiParameters {
  prompt?: string | null
  uc?: string | null
  v4_prompt?: ImageAiRawNaiPromptPayload | null
  v4_negative_prompt?: ImageAiRawNaiPromptPayload | null
  width?: number | null
  height?: number | null
  steps?: number | null
  scale?: number | null
  seed?: number | null
  sampler?: string | null
  noise_schedule?: string | null
  variety_plus?: boolean | null
  skip_cfg_above_sigma?: number | null
}

export interface ImageAiGenerationParams {
  steps?: number | null
  cfg_scale?: number | null
  sampler?: string | null
  seed?: number | null
  scheduler?: string | null
  denoise_strength?: number | null
  generation_time?: number | null
  batch_size?: number | null
  batch_index?: number | null
}

export interface ImageAiMetadata {
  ai_tool?: string | null
  model_name?: string | null
  lora_models?: string[] | null
  generation_params?: ImageAiGenerationParams | null
  prompts?: ImageAiPromptMetadata | null
  raw_nai_parameters?: ImageAiRawNaiParameters | null
}

export interface ImageAutoTaggerPayload {
  model?: string | null
  caption?: string | null
  taglist?: string | null
  rating?: Record<string, number> | null
  general?: Record<string, number> | null
  character?: Record<string, number> | null
}

export interface ImageAutoKaloscopePayload {
  model?: string | null
  topk?: number | null
  taglist?: string | null
  artists?: Record<string, number> | null
  artist?: Record<string, number> | null
}

export interface ImageAutoTags {
  version?: number | null
  tagger?: ImageAutoTaggerPayload | null
  kaloscope?: ImageAutoKaloscopePayload | null
  rating?: Record<string, number> | null
  general?: Record<string, number> | null
  character?: Record<string, number> | null
}

export interface ImageGroupMembership {
  id: number
  name: string
  color?: string | null
  collection_type?: 'manual' | 'auto'
}

export type ImagePreviewStatus = 'ready' | 'processing' | 'failed' | 'unavailable' | 'empty'

export interface ImageRecord {
  id: number | string
  file_id?: number | null
  composite_hash?: string | null
  /** Set on a 파일함 file shown in the viewer; such a record has no composite_hash and its path is the file-box path. */
  stored_file_id?: string | null
  /** The visible library copy of a stored file, when one is known. */
  library_hash?: string | null
  original_file_path?: string | null
  thumbnail_url?: string | null
  image_url?: string | null
  detail_url?: string | null
  detail_scope_key?: string | null
  /** Null on a library detail: no generation record this account may open. Library lists leave it out. */
  generation_history_id?: number | null
  /** Module-graph run behind a generation history result: its request is a graph run, not a provider form to load. */
  graph_execution_id?: number | null
  /** Library images an image API result was made from; only the ones the server still lets this viewer see. */
  reference_hashes?: string[] | null
  /** Sidecar layered SVG download URL saved beside a Gemini Nano Banana 3 `svg_layering` PNG preview. */
  svg_url?: string | null
  svg_file_name?: string | null
  /** Google Search grounding queries and citation links returned with a Gemini image API result. */
  grounding?: {
    queries: string[]
    sources: Array<{ title?: string; url: string }>
  } | null
  width?: number | null
  height?: number | null
  mime_type?: string | null
  file_type?: string | null
  file_status?: 'active' | 'missing' | 'deleted' | null
  file_size?: number | null
  first_seen_date?: string | null
  rating_score?: number | null
  postprocess_status?: string | null
  is_processing?: boolean
  preview_status?: ImagePreviewStatus
  ai_metadata?: ImageAiMetadata | null
  auto_tags?: ImageAutoTags | null
  tagging?: MediaTaggingState | null
  groups?: ImageGroupMembership[] | null
  /** Sounds of the run behind this tile (generation history): instead of a picture when there is none, else beside it. */
  audio?: ImageRecordAudio[] | null
  /** Generation history run that saved a RefMod bundle instead of a picture: the bundle's name. */
  refmod_name?: string | null
  /** Library search ordered by a description: how well this image matches it (cosine × 100). */
  meaning_score?: number
}

export interface ImageRecordAudio {
  /** Audio candidate id (player key). */
  id: string
  name: string
  fileHash: string
  duration: number | null
  groupId: string
  /** Owner-scoped stream URL. */
  src: string
}

export interface ImageListPayload {
  images: ImageRecord[]
  total: number
  page: number
  limit: number
  totalPages: number
  hasMore: boolean
  totalKnown?: boolean
  nextCursorDate?: string | null
  nextCursorHash?: string | null
  nextCursorValue?: string | number | null
}

export interface ApiResponse<T> {
  success: boolean
  data: T
  error?: string
}

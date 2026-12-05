import { buildApiUrl } from './api-url'

/** A library image used as a value (workflow node inputs, run inputs): only its id is stored. `grant`: the viewer's own upload, shown without reading the library. */
export type LibraryImageRef = { composite_hash: string; grant?: string }

const MEDIA_HASH = /^(?:[a-f0-9]{48}|[a-f0-9]{32})$/

/** A sound of the audio library used as a value (audio nodes, run inputs). */
export type LibraryAudioRef = { audio_candidate_id: string; grant?: string }

export function isLibraryAudioRef(value: unknown): value is LibraryAudioRef {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value) && typeof (value as { audio_candidate_id?: unknown }).audio_candidate_id === 'string'
}

export function isLibraryImageRef(value: unknown): value is LibraryImageRef {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const hash = (value as { composite_hash?: unknown }).composite_hash
  return typeof hash === 'string' && MEDIA_HASH.test(hash)
}

/** What an image element can show for an image value: a data or web URL as is, a library ref as its file URL. */
export function getImageValueSrc(value: unknown): string | null {
  if (isLibraryImageRef(value) && value.grant) return buildApiUrl(`/api/graph-workflows/input-images/${encodeURIComponent(value.composite_hash)}?grant=${value.grant}`)
  if (isLibraryImageRef(value)) return buildApiUrl(`/api/images/${encodeURIComponent(value.composite_hash)}/file`)
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.startsWith('data:') || /^https?:\/\//i.test(trimmed) || trimmed.startsWith('/') ? trimmed : null
}

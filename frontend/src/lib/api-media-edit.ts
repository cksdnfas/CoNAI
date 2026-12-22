import { requestApiData } from '@/lib/api-request'
import type { RuntimeJobRecord } from '@/types/runtime-job'

/** POST /api/images/media-edit — save a video's frame, trim it or join videos (a runtime job). */

/** A source is a library hash, or `file:<id>` for a 파일함 file. */
export type MediaEditInput =
  | { operation: 'save_video_frame'; source: string; seconds: number }
  | { operation: 'clip_video'; source: string; startSeconds: number; endSeconds: number; format?: 'mp4' }
  | { operation: 'join_videos'; sources: string[] }

export interface MediaEditResult {
  /** null when the result went into the 파일함 (`files`). */
  groupId: number | null
  saved: Array<{ compositeHash: string }>
  files?: Array<{ fileId: string; name: string }>
  failed: Array<{ error: string }>
}

/** `saveTo`: the 파일함 folder of the result (null: the top level); without it the result is a new library item in a group. */
export function startMediaEdit(input: MediaEditInput, saveTo?: { parentId: string | null }) {
  return requestApiData<RuntimeJobRecord<MediaEditResult>>('/api/images/media-edit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, saveTo }),
  })
}

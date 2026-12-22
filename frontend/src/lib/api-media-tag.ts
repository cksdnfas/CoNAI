import { requestApiData } from '@/lib/api-request'
import type { RuntimeJobRecord } from '@/types/runtime-job'

/** Tag extraction over a selection (1-500), as a `media-batch-tag` runtime job. */

export type MediaTagTarget = { compositeHashes: string[] } | { fileIds: string[] }

/** About library items only: the ratings saved by the job, and how many of them the gallery hides. */
export interface MediaTagJobResult {
  ratings: Record<string, number | null>
  hidden: number
}

export function startMediaTagJob(target: MediaTagTarget) {
  const [path, body] = 'fileIds' in target
    ? ['/api/files/tag', { ids: target.fileIds }] as const
    : ['/api/images/batch-tag', { image_ids: target.compositeHashes }] as const
  return requestApiData<RuntimeJobRecord<MediaTagJobResult>>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel';
import { ImageSafetyService } from '../imageSafetyService';
import { MediaPostprocessVisibilityService } from '../mediaPostprocessVisibilityService';

/**
 * The library images an image API result was made from (`image_api_references` in its history metadata), as composite
 * hashes only: each must still exist, be post-processed and not be hidden by its rating. Labels and byte hashes never
 * leave the server (another account's file names).
 */
export function listVisibleImageApiReferenceHashes(metadataJson: string | null | undefined): string[] {
  let references: unknown;
  try {
    references = (JSON.parse(metadataJson ?? 'null') as { image_api_references?: unknown } | null)?.image_api_references;
  } catch {
    return [];
  }
  if (!Array.isArray(references)) return [];

  const hashes = new Set<string>();
  for (const reference of references) {
    const hash = reference && typeof reference === 'object' ? (reference as { source_composite_hash?: unknown }).source_composite_hash : null;
    if (typeof hash !== 'string' || hashes.has(hash)) continue;
    const metadata = MediaMetadataModel.findByHash(hash);
    if (MediaPostprocessVisibilityService.isReadyRecord(metadata) && !ImageSafetyService.isHidden(metadata?.rating_score)) {
      hashes.add(hash);
    }
  }
  return [...hashes];
}

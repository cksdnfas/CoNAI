import type { NextFunction, Response } from 'express';
import type { StoredFileEntry } from '@conai/shared';
import { filePreviewMime } from '../services/fileStorePreview';
import { FileStoreError } from '../services/fileStoreService';

/** Safe inline media and inert text; sendFile handles single byte ranges (206/416) and HEAD. The caller checks who may read it. */
export async function sendStoredFileView(res: Response, next: NextFunction, { entry, filePath }: { entry: StoredFileEntry; filePath: string }) {
  const mime = await filePreviewMime(entry, filePath);
  if (!mime) throw new FileStoreError('미리 볼 수 없는 형식이야.', 415);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(entry.name)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox');
  // Revalidated (ETag/304) instead of no-store, so reopening a video or image does not download it again.
  res.setHeader('Cache-Control', 'private, no-cache');
  res.sendFile(filePath, { dotfiles: 'allow' }, (error) => {
    if (!error || res.headersSent) return;
    if ((error as { status?: number }).status === 416) {
      res.setHeader('Content-Range', `bytes */${entry.size}`);
      res.status(416).end();
    } else next(error);
  });
}

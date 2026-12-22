import fs from 'fs';
import type { StoredFileEntry } from '@conai/shared';
import { WINDOWS_RESERVED_NAME } from '../../utils/pathResolver';
import { storeFile } from '../fileLibraryTransfer';
import { AudioServiceError, audioCandidateFile } from './audioService';
import { audioBlobPath } from './audioStore';

/** The take's name as its download gives it, made to fit the file store's own rules (normalizeName). */
function storedFileName(name: string, ext: string): string {
  let stem = name.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '_');
  if (WINDOWS_RESERVED_NAME.test(stem)) stem = `_${stem}`;
  while (Buffer.byteLength(`${stem}.${ext}`, 'utf8') > 240) stem = Array.from(stem).slice(0, -1).join('');
  return `${stem}.${ext}`;
}

/** Copy one take's original file into a shared folder; a taken name gets a number. The reverse of importAudioFromFileStore. */
export async function saveAudioCandidateToFiles(owner: string, candidateId: string, parentId: string | null): Promise<StoredFileEntry> {
  const { candidate, file } = audioCandidateFile(candidateId);
  if (candidate.deleted_at) throw new AudioServiceError('삭제된 후보야.', 404);
  const source = audioBlobPath(file.hash, file.ext);
  if (!fs.existsSync(source)) throw new AudioServiceError('오디오 파일을 찾을 수 없어.', 404);
  // Every extension the audio store holds is open to all uploaders.
  return storeFile({ owner, parentId, name: storedFileName(candidate.name, file.ext), mimeType: candidate.file.mime_type, source, allowAnyType: false, onTaken: 'rename' });
}

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { runtimePaths } from '../config/runtimePaths';
import { audioCandidateFile } from './audio/audioService';
import { audioBlobPath } from './audio/audioStore';
import { filePreviewMime } from './fileStorePreview';
import { FileStoreError, FileStoreService } from './fileStoreService';
import { readableMedia } from './mediaEdit/mediaEditService';
import { storeWorkflowInputAssetFile, type WorkflowInputAssetRef } from './workflowInputAssetStore';

export const MAX_WORKFLOW_INPUT_ASSET_BYTES = 500 * 1024 * 1024;

/** The file behind a library hash, a shared stored file or an audio take. */
async function resolveSource(source: unknown, id: string, owner: string): Promise<{ filePath: string; name: string; mimeType: string | null }> {
  if (source === 'library') {
    return readableMedia(id, null).catch(() => { throw new FileStoreError('라이브러리에서 쓸 수 있는 파일을 찾지 못했어.', 404); });
  }
  if (source === 'files') {
    const { entry, filePath } = FileStoreService.resolveFile(owner, id);
    // ComfyUI reads more formats (MKV, AVI) than the browser view names; those keep the uploader's type, as an upload does.
    return { filePath, name: entry.name, mimeType: await filePreviewMime(entry, filePath) ?? entry.mimeType };
  }
  if (source === 'audio') {
    const { candidate, file } = audioCandidateFile(id);
    return { filePath: audioBlobPath(file.hash, file.ext), name: `${candidate.name}.${file.ext}`, mimeType: candidate.file.mime_type };
  }
  throw new FileStoreError('source는 library, files, audio 중 하나여야 해.');
}

/** Copy media the app already holds into the workflow input store; the original stays where it is. */
export async function importWorkflowInputAsset(source: unknown, id: unknown, owner: string): Promise<WorkflowInputAssetRef> {
  if (typeof id !== 'string') throw new FileStoreError('가져올 파일의 id가 필요해.');
  const { filePath, name, mimeType } = await resolveSource(source, id, owner);
  if (!mimeType || !/^(image|video|audio)\//.test(mimeType)) throw new FileStoreError('이미지, 영상, 소리 파일만 넣을 수 있어.', 415);
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat) throw new FileStoreError('원본 파일을 찾을 수 없어.', 404);
  if (stat.size > MAX_WORKFLOW_INPUT_ASSET_BYTES) throw new FileStoreError('500MB까지 넣을 수 있어.', 413);

  // The store takes its file by renaming it, so it gets a staged copy, never the original.
  await fs.promises.mkdir(runtimePaths.tempDir, { recursive: true });
  const staged = path.join(runtimePaths.tempDir, `workflow-input-${crypto.randomUUID()}`);
  try {
    await fs.promises.copyFile(filePath, staged);
    return storeWorkflowInputAssetFile(staged, { fileName: name, mimeType, bytes: stat.size });
  } catch (error) {
    await fs.promises.rm(staged, { force: true });
    throw error;
  }
}

import type { FileStoreDeleteResult, FileStoreListOrder, FileStoreListing, FileStoreSortDirection, FileStoreTrashBatchResult, FileStoreTrashListing, FileToLibraryResult, FileWriteSource, LibraryToFileResult, StoredAudioListing, StoredAudioMount, StoredAudioTrackSortKey, StoredFileEntry, StoredFileRevision, StoredFileSearchResult, StoredFileText } from '@conai/shared'
import { isViewerMediaName } from '@conai/shared'
import type { ImageRecord } from '@/types/image'
import { requestApiData } from './api-request'
import { buildApiUrl } from './api-url'
import { UPLOAD_LIMITS } from './upload-limits'

export const FILES_QUERY_KEY = ['file-store'] as const
/** A file's version list, per viewing account (the browser's chat context and the versions panel share it). */
export const storedFileRevisionsQueryKey = (accountKey: string | number, fileId: string | undefined, updatedAt: string | undefined) =>
  [...FILES_QUERY_KEY, accountKey, 'revisions', fileId, updatedAt] as const
const headers = { 'Content-Type': 'application/json' }

/** `&sort=&direction=` of a listing order; empty for the default (name, ascending). */
export const listOrderQuery = ({ sort, direction }: FileStoreListOrder) => `${sort ? `&sort=${sort}` : ''}${direction ? `&direction=${direction}` : ''}`
/** One page of a folder, folders first; `order` defaults to name, ascending. */
export const listStoredFiles = (parentId: string | null, offset = 0, signal?: AbortSignal, order: FileStoreListOrder = {}) => requestApiData<FileStoreListing>(`/api/files?parentId=${parentId ?? ''}&offset=${offset}${listOrderQuery(order)}`, { signal })
/**
 * Files and folders whose name or text contains every word of `query` (a "quoted phrase" is one term). `limit` 1~200
 * (server default 50); `folderId`: only that folder and everything under it.
 */
export const searchStoredFiles = (query: string, signal?: AbortSignal, { limit, folderId }: { limit?: number; folderId?: string | null } = {}) =>
  requestApiData<StoredFileSearchResult>(`/api/files/search?q=${encodeURIComponent(query)}${limit ? `&limit=${limit}` : ''}${folderId ? `&folderId=${encodeURIComponent(folderId)}` : ''}`, { signal })
export const listStoredFolders = (signal?: AbortSignal) => requestApiData<StoredFileEntry[]>(`/api/files/folders`, { signal })
/** A file by its id, or its entry where it may be a private chat attachment: /api/files answers 404 for those, even to their owner. */
export type StoredFileRef = string | Pick<StoredFileEntry, 'id' | 'chatAttachment'>
export const storedFileBase = (file: StoredFileRef) => typeof file !== 'string' && file.chatAttachment
  ? `/api/codex-chat/attachments/${encodeURIComponent(file.id)}`
  : `/api/files/${encodeURIComponent(typeof file === 'string' ? file : file.id)}`
export const storedFileDownloadUrl = (file: StoredFileRef) => buildApiUrl(`${storedFileBase(file)}/download`)
export const storedFileViewUrl = (file: StoredFileRef) => buildApiUrl(`${storedFileBase(file)}/view`)
/**
 * The files before and after `entry` in its folder listed in `order` (pass the listing's order; default name, ascending),
 * among the files of the same window: viewer pictures and videos, or everything else.
 */
export const getStoredFileNeighbors = ({ id, name }: Pick<StoredFileEntry, 'id' | 'name'>, order: FileStoreListOrder = {}) => requestApiData<{ previous: StoredFileEntry | null; next: StoredFileEntry | null }>(`/api/files/${encodeURIComponent(id)}/neighbors?kind=${isViewerMediaName(name) ? 'viewer' : 'document'}${listOrderQuery(order)}`)
/** Extract the tags of a stored picture or video; answers when the run ends (the first one may download a model). */
export const tagStoredFile = (file: StoredFileRef) => requestApiData<ImageRecord>(`${storedFileBase(file)}/tag`, { method: 'POST', headers, body: JSON.stringify({ mode: 'missing' }) }, { timeoutMs: 300_000 })
/** Small WebP preview of image and video files. */
export const storedFileThumbnailUrl = (id: string) => buildApiUrl(`/api/files/${encodeURIComponent(id)}/thumbnail`)
export const readStoredFileText = (file: StoredFileRef, offset = 0, revision?: string, signal?: AbortSignal) => requestApiData<StoredFileText>(`${storedFileBase(file)}/text?offset=${offset}${revision ? `&revision=${encodeURIComponent(revision)}` : ''}`, { signal })
export const createStoredFolder = (parentId: string | null, name: string) => requestApiData<StoredFileEntry>(`/api/files/folders`, { method: 'POST', headers, body: JSON.stringify({ parentId, name }) })
export const renameStoredFile = (id: string, name: string) => requestApiData<StoredFileEntry>(`/api/files/${encodeURIComponent(id)}`, { method: 'PATCH', headers, body: JSON.stringify({ name }) })
export const moveStoredFiles = (ids: string[], parentId: string | null) => requestApiData<void>(`/api/files/move`, { method: 'POST', headers, body: JSON.stringify({ ids, parentId }) })
/** Files the server stores and serves as UTF-8 text (fileStoreService TEXT_EXTENSIONS); the editor opens these. */
export const TEXT_FILE_PATTERN = /\.(txt|md|markdown|json|jsonl|csv|tsv|ya?ml|xml|html?|svg|css|m?js|cjs|jsx|tsx?|py|sh|sql|log|ini|toml|srt|vtt)$/i
/** Mirrors the server's MAX_TEXT_DOCUMENT_BYTES. */
export const MAX_TEXT_DOCUMENT_BYTES = 2 * 1024 * 1024
export const createStoredTextFile = (parentId: string | null, name: string, text: string) => requestApiData<StoredFileEntry>(`/api/files/text`, { method: 'POST', headers, body: JSON.stringify({ parentId, name, text }) })
export const readStoredFileForEdit = (id: string) => requestApiData<{ text: string; revision: string }>(`/api/files/${encodeURIComponent(id)}/edit`)
export const saveStoredFileText = (id: string, text: string, expectedRevision: string | null) => requestApiData<StoredFileEntry>(`/api/files/${encodeURIComponent(id)}/text`, { method: 'PUT', headers, body: JSON.stringify({ text, expectedRevision }) })
/** The whole file as text, for editing; refuses what is not UTF-8 text so a save cannot mangle it. */
export async function readWholeStoredFileText(id: string) {
  const response = await fetch(storedFileViewUrl(id), { credentials: 'include', cache: 'no-store' })
  if (!response.ok) throw new Error('파일을 열지 못했어. / Could not open the file.')
  const bytes = new Uint8Array(await response.arrayBuffer())
  if (bytes.includes(0)) throw new Error('바이너리 파일은 편집할 수 없어. / Binary files cannot be edited.')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('UTF-8 텍스트 파일만 편집할 수 있어. / Only UTF-8 text files can be edited.')
  }
}
/** A text file's earlier versions (newest first) and who wrote its current text. */
export type StoredFileRevisions = { current: { writtenAt: string; writtenBy: FileWriteSource | null }; revisions: StoredFileRevision[] }
export const listStoredFileRevisions = (id: string) => requestApiData<StoredFileRevisions>(`/api/files/${encodeURIComponent(id)}/revisions`)
export const readStoredFileRevision = (id: string, revisionId: string) => requestApiData<{ revision: StoredFileRevision; text: string }>(`/api/files/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}`)
/** Put an earlier version back; the current text is kept as a version too. */
export const restoreStoredFileRevision = (id: string, revisionId: string) => requestApiData<StoredFileEntry>(`/api/files/${encodeURIComponent(id)}/revisions/${encodeURIComponent(revisionId)}/restore`, { method: 'POST', headers, body: '{}' })
export const getStoredFile = (id: string) => requestApiData<StoredFileEntry>(`/api/files/${encodeURIComponent(id)}`)
/** Save the picture or video to the library, or find the copy it holds; answers when done (a tag run on the file is waited for). */
export const saveStoredFileToLibrary = (id: string) => requestApiData<FileToLibraryResult>(`/api/files/${encodeURIComponent(id)}/to-library`, { method: 'POST' }, { timeoutMs: 300_000 })
/** Copy a library item into a folder under a free name, or find the copy the folder holds. */
export const saveLibraryImageToFiles = (compositeHash: string, parentId: string | null) => requestApiData<LibraryToFileResult>(`/api/files/from-library`, { method: 'POST', headers, body: JSON.stringify({ compositeHash, parentId }) }, { timeoutMs: 300_000 })
/** Copy the account's own chat attachment into a folder of the shared file box (null: the top level); a taken name gets a number. */
export const storeChatAttachment = (id: string, parentId: string | null) => requestApiData<StoredFileEntry>(`${storedFileBase({ id, chatAttachment: true })}/store`, { method: 'POST', headers, body: JSON.stringify({ parentId }) }, { timeoutMs: 300_000 })
export const deleteStoredFiles = (ids: string[]) => requestApiData<FileStoreDeleteResult>(`/api/files/delete`, { method: 'POST', headers, body: JSON.stringify({ ids }) })

export const FILE_TRASH_PAGE_SIZE = 100
export const listStoredFileTrash = (offset = 0, limit = FILE_TRASH_PAGE_SIZE, signal?: AbortSignal) =>
  requestApiData<FileStoreTrashListing>(`/api/files/trash?offset=${offset}&limit=${limit}`, { signal })
export const restoreStoredFileTrash = (ids: string[], conflict: 'fail' | 'rename' = 'fail') =>
  requestApiData<FileStoreTrashBatchResult>(`/api/files/trash/restore`, { method: 'POST', headers, body: JSON.stringify({ ids, conflict }) })
export const deleteStoredFileTrash = (ids: string[]) =>
  requestApiData<{ deleted: number; failed: Array<{ id: string; error: string }> }>(`/api/files/trash/delete`, { method: 'POST', headers, body: JSON.stringify({ ids }) })
export const emptyStoredFileTrash = () =>
  requestApiData<{ deletedRoots: number; deletedEntries: number }>(`/api/files/trash/empty`, { method: 'POST', headers, body: '{}' })
export const storedFileTrashViewUrl = (id: string) => buildApiUrl(`/api/files/trash/${encodeURIComponent(id)}/view`)
export const storedFileTrashThumbnailUrl = (id: string) => buildApiUrl(`/api/files/trash/${encodeURIComponent(id)}/thumbnail`)
export const storedFileTrashDownloadUrl = (id: string) => buildApiUrl(`/api/files/trash/${encodeURIComponent(id)}/download`)

/** Mirrors the server's default upload policy so a restricted pick fails before the bytes leave the browser. */
export const DEFAULT_UPLOAD_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'json', 'jsonl', 'csv', 'tsv', 'yaml', 'yml', 'xml', 'html', 'htm', 'svg', 'css', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'sh', 'sql', 'log', 'ini', 'toml', 'srt', 'vtt',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'tif', 'tiff', 'heic', 'heif', 'ico', 'psd',
  'mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'wmv', 'ogv',
  'mp3', 'wav', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'weba',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'hwp', 'hwpx', 'odt', 'ods', 'odp', 'rtf', 'epub',
])
export function isRestrictedFileName(name: string) {
  const extension = /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase()
  return !extension || !DEFAULT_UPLOAD_EXTENSIONS.has(extension)
}

/**
 * `relativePaths` (a folder upload): one `a/b/name.ext` per file, in the same order, relative to `parentId` (what
 * `File.webkitRelativePath` holds); the server creates the missing folders. Larger trees go in 20-file batches.
 */
export async function uploadStoredFiles(parentId: string | null, files: File[], options: { allowAnyType?: boolean; chatThreadId?: number; relativePaths?: string[]; onConflict?: 'fail' | 'skip' | 'rename' } = {}) {
  if (files.length === 0 || files.length > UPLOAD_LIMITS.maxFilesPerRequest) throw new Error('한 번에 1~20개 파일을 업로드할 수 있어. / Upload 1–20 files at a time.')
  if (options.relativePaths && options.relativePaths.length !== files.length) throw new Error('파일마다 경로가 하나씩 필요해. / Each file needs one relative path.')
  if (options.relativePaths && options.chatThreadId !== undefined) throw new Error('채팅 첨부로는 폴더를 올릴 수 없어. / Folders cannot be chat attachments.')
  if (files.some((file) => file.size > UPLOAD_LIMITS.maxFileBytes) || files.reduce((sum, file) => sum + file.size, 0) > UPLOAD_LIMITS.maxRequestBytes) {
    throw new Error('파일당 500MB, 한 번에 총 1GB까지 가능해. / Limit: 500 MB per file, 1 GB total.')
  }
  // Only a caller that knows the user is not an administrator pre-checks; otherwise the server decides.
  const restricted = options.allowAnyType === false ? files.find((file) => isRestrictedFileName(file.name)) : null
  if (restricted) throw new Error(`이 형식은 올릴 수 없어: ${restricted.name}. 텍스트·이미지·영상·오디오·문서만 가능해. / Restricted file type: ${restricted.name}.`)
  const body = new FormData()
  if (options.relativePaths) body.append('paths', JSON.stringify(options.relativePaths))
  for (const file of files) body.append('files', file)
  // `skip`: files whose name is taken by a file are left out; the result lists only the created ones. `rename`: they get a free name.
  return requestApiData<StoredFileEntry[]>(options.chatThreadId !== undefined ? `/api/codex-chat/attachments/upload?threadId=${options.chatThreadId}` : `/api/files/upload?parentId=${parentId ?? ''}${options.onConflict ? `&onConflict=${options.onConflict}` : ''}`, { method: 'POST', body })
}

/** Which folder-upload `paths` (as `relativePaths`, at most 1,000) already hold a file below `parentId`, and which cannot be uploaded; indexes into `paths`. */
export const checkExistingStoredPaths = (parentId: string | null, paths: string[], signal?: AbortSignal) =>
  requestApiData<{ existing: number[]; invalid: number[] }>(`/api/files/upload/check-existing`, { method: 'POST', headers, body: JSON.stringify({ parentId, paths }), signal })

/** Shared folders pinned as audio libraries, with their audio and not-yet-probed counts. */
export const listAudioMounts = (signal?: AbortSignal) => requestApiData<StoredAudioMount[]>(`/api/files/audio/mounts`, { signal })
/** Pin a shared folder as an audio library (idempotent); resolves the mounts. */
export const addAudioMount = (folderId: string) => requestApiData<StoredAudioMount[]>(`/api/files/audio/mounts`, { method: 'POST', headers, body: JSON.stringify({ folderId }) })
/** Unpin a folder; its files stay. */
export const removeAudioMount = (folderId: string) => requestApiData<StoredAudioMount[]>(`/api/files/audio/mounts/${encodeURIComponent(folderId)}`, { method: 'DELETE' })
export type AudioTrackQuery = { folderId: string; recursive?: boolean; q?: string; ext?: string; sort?: StoredAudioTrackSortKey; direction?: FileStoreSortDirection; offset?: number; limit?: number }
/** One page of audio files below a folder; `total`, `pendingCount` and `subfolders` come only with offset 0. */
export const listAudioTracks = ({ folderId, recursive = true, q = '', ext = '', sort = 'name', direction = 'asc', offset = 0, limit = 100 }: AudioTrackQuery, signal?: AbortSignal) => {
  const params = new URLSearchParams({ folderId, recursive: String(recursive), sort, direction, offset: String(offset), limit: String(limit) })
  if (q) params.set('q', q)
  if (ext) params.set('ext', ext)
  return requestApiData<StoredAudioListing>(`/api/files/audio/tracks?${params}`, { signal })
}
/** Probe failed audio files again (below `folderId`, or everywhere). */
export const reindexAudioFiles = (folderId?: string) => requestApiData<{ cleared: number }>(`/api/files/audio/reindex`, { method: 'POST', headers, body: JSON.stringify(folderId ? { folderId } : {}) })

/** Retry derived content extraction without modifying the original file. */
export const retryStoredFileIndex = (id: string) => requestApiData<{ fileId: string }>(`/api/files/${id}/reindex`, { method: 'POST' })

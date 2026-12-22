/** Shared instance file storage, independent of the image library. IDs survive moves and renames. */
export interface StoredFileEntry {
  id: string;
  /** Account-private chat upload, never a shared file-store entry. */
  chatAttachment?: true;
  parentId: string | null;
  name: string;
  kind: 'file' | 'folder';
  mimeType: string | null;
  size: number;
  createdAt: string;
  updatedAt: string;
  /** Opaque current text revision, returned after text writes. */
  revision?: string;
}

/** Stored pictures and videos that open in the image viewer; every other file keeps the document preview. */
export const VIEWER_MEDIA_EXTENSIONS: readonly string[] = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'mp4', 'm4v', 'mov', 'webm', 'ogv'];

export function isViewerMediaName(name: string): boolean {
  return VIEWER_MEDIA_EXTENSIONS.includes(/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '');
}

/** Stored pictures and videos the library takes; AVIF, BMP, SVG, OGV and MKV it refuses. */
const LIBRARY_MEDIA_EXTENSIONS: readonly string[] = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'tif', 'tiff', 'mp4', 'm4v', 'mov', 'webm', 'avi'];

export function isLibraryMediaName(name: string): boolean {
  return LIBRARY_MEDIA_EXTENSIONS.includes(/\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? '');
}

/** `exists`: the library already held it and nothing was copied. `hidden`: its rating keeps it out of the gallery. */
export type FileToLibraryResult = { status: 'saved' | 'exists'; compositeHash: string; groupId: number | null; hidden: boolean };
export type LibraryToFileResult = { status: 'saved' | 'exists'; file: StoredFileEntry };

/** Which files previous / next step through: the viewer's pictures and videos, or everything else. */
export type StoredFileNeighborKind = 'viewer' | 'document';

/** Tag extraction of one library item or stored file: running now, or how its last run failed. */
export type MediaTaggingState =
  | { status: 'running'; phase: 'queued' | 'downloading' | 'loading' | 'tagging'; startedAt: string }
  | { status: 'failed'; error: string; failedAt: string };

/** Probed tags and stream facts of a shared audio file (`error`: ffprobe could not read it; every field is then null). */
export interface StoredFileAudioMeta {
  status: 'ready' | 'error';
  duration: number | null;
  codec: string | null;
  sampleRate: number | null;
  channels: number | null;
  bitrate: number | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  albumArtist: string | null;
  genre: string | null;
  trackNumber: number | null;
  year: number | null;
  /** An embedded cover picture; GET /api/files/:id/thumbnail serves it as WebP. */
  hasCover: boolean;
}

/** A shared folder pinned as an audio library root. `pendingCount`: audio files below it not probed yet. */
export interface StoredAudioMount {
  folderId: string;
  name: string;
  /** Folder path from the store root, e.g. `/음악/앨범`. */
  path: string;
  audioCount: number;
  pendingCount: number;
  createdAt: string;
}

/** A direct child folder of an audio listing with its recursive audio file count. */
export interface StoredAudioSubfolder {
  id: string;
  name: string;
  audioCount: number;
}

/** Track order; name and ID settle ties. `duration`, `artist` and `album` put unknown values last. */
export type StoredAudioTrackSortKey = 'name' | 'path' | 'duration' | 'artist' | 'album' | 'modified' | 'size';

export interface StoredAudioTrack {
  id: string;
  parentId: string | null;
  /** Folder path below the listed folder (`''` directly in it, `a/b` deeper). */
  folderPath: string;
  name: string;
  ext: string;
  size: number;
  createdAt: string;
  updatedAt: string;
  /** null: not probed yet. */
  audio: StoredFileAudioMeta | null;
}

/** `total`, `pendingCount` and `subfolders` are filled only for the first page (`offset` 0). */
export interface StoredAudioListing {
  folder: StoredFileEntry;
  breadcrumbs: StoredFileEntry[];
  subfolders: StoredAudioSubfolder[];
  tracks: StoredAudioTrack[];
  total: number | null;
  pendingCount: number | null;
  offset: number;
  limit: number;
}

export interface FileStoreListing {
  entries: StoredFileEntry[];
  breadcrumbs: StoredFileEntry[];
  total: number;
  offset: number;
  limit: number;
}

/** One top-level item in the shared file-store trash (a file or a deleted folder with its whole subtree). */
export interface StoredFileTrashEntry {
  id: string;
  name: string;
  kind: 'file' | 'folder';
  mimeType: string | null;
  /** Byte size of the file, or total bytes of all files inside a trashed folder. */
  size: number;
  /** Number of entries inside a trashed folder (0 for a file or empty folder). */
  itemCount: number;
  originalParentId: string | null;
  /** Folder path from the store root before deletion, e.g. `/프로젝트` (`/` at the top). */
  originalPath: string;
  deletedAt: string;
}

export interface FileStoreTrashListing {
  entries: StoredFileTrashEntry[];
  total: number;
  offset: number;
  limit: number;
}

export interface FileStoreDeleteResult {
  /** Total entries removed or moved to trash (including descendants inside folders). */
  deleted: number;
  /** True when items moved to the file-store trash instead of permanent deletion. */
  trashed: boolean;
  /** Top-level trashed IDs (for restore or permanent deletion). */
  trashedIds: string[];
}

export type FileStoreTrashFailureCode = 'conflict' | 'not-found' | 'depth-limit';

export interface FileStoreTrashBatchResult {
  done: Array<{ id: string; name: string; parentId: string | null; restoredToRoot?: boolean }>;
  failed: Array<{ id: string; error: string; code?: FileStoreTrashFailureCode }>;
}

/**
 * Order of a folder listing (`GET /api/files?sort=&direction=`). Folders always come first; the name and then the ID
 * settle ties, so offset pages stay stable. Default `name`, `asc`. `modified` is `updatedAt`.
 */
export type FileStoreSortKey = 'name' | 'modified' | 'size';
export type FileStoreSortDirection = 'asc' | 'desc';
export interface FileStoreListOrder {
  sort?: FileStoreSortKey;
  direction?: FileStoreSortDirection;
}

export interface StoredFileText {
  text: string;
  offset: number;
  nextOffset: number | null;
  size: number;
  /** PDF/XLSX offsets address the extracted UTF-8 text, not the binary file. */
  extracted?: boolean;
  extractionState?: string;
  note?: string | null;
  revision?: string;
}

/** Pass these fields to read_file_text/linked_read to open the matching passage safely. */
export interface FileSearchReference {
  source: 'extracted';
  offset: number;
  limit: number;
  revision: string;
}

/**
 * Who wrote a text file's content: a person in the editor (or a restore), a chat character's tool (with its chat,
 * profile and reply), the MCP file tools, or the app itself.
 */
export interface FileWriteSource {
  via: 'editor' | 'restore' | 'chat' | 'mcp' | 'app';
  accountId?: number | null;
  threadId?: number;
  profileId?: number;
  /** The chat reply whose tool wrote it. */
  replyId?: string;
  /** Filled in when listed: the chat character's name. */
  profileName?: string;
}

/** An earlier text of a text file, kept when the file was replaced in place. */
export interface StoredFileRevision {
  id: string;
  fileId: string;
  size: number;
  /** When this text was written, and by whom (null: not known). */
  writtenAt: string;
  writtenBy: FileWriteSource | null;
  /** When it was replaced, and by whom. */
  replacedAt: string;
  replacedBy: FileWriteSource | null;
}

/** One search hit: a file or folder whose name or UTF-8 text contains every search term. */
export interface StoredFileSearchHit {
  entry: StoredFileEntry;
  /** Folder path from the store root, e.g. `/설정 문서` (`/` at the top). */
  path: string;
  /** A short excerpt around the first term found in the text, or null when only the name matched. */
  snippet: string | null;
  location?: string | null;
  extractionState?: string;
  extractionNote?: string | null;
  read?: FileSearchReference;
}

export interface FileSearchStatus {
  mode: 'keyword' | 'hybrid';
  semantic: 'not_requested' | 'disabled' | 'unavailable' | 'not_indexed' | 'partial' | 'ready';
  indexedFiles: number;
  searchableFiles: number;
  partialDocuments: number;
  failedDocuments: number;
  unsupportedFiles: number;
  pendingDocuments: number;
  keywordTermsLimited?: boolean;
}

export interface StoredFileSearchResult {
  /** The parsed terms, lowercased; a quoted phrase is one term. */
  terms: string[];
  hits: StoredFileSearchHit[];
  /** More hits exist than were returned. */
  truncated: boolean;
  search?: FileSearchStatus;
}

/** Server folders administrators can browse next to the file store. Only the RecycleBin can be changed. */
export type SystemFolderRootId = 'recycle-bin' | 'uploads' | 'save' | 'temp' | 'logs';

export interface SystemFolderRoot {
  id: SystemFolderRootId;
  mode: 'recycle' | 'read-only';
  /** False when the folder does not exist on this server yet. */
  available: boolean;
}

/** Where a RecycleBin file came from. `originalPath` is null for files deleted before origins were recorded. */
export interface SystemFolderRecycleInfo {
  originalName: string;
  originalPath: string | null;
  deletedAt: string | null;
  source: string | null;
  restorable: boolean;
}

export interface SystemFolderEntry {
  name: string;
  /** Path inside the root, `/`-separated, without a leading slash. */
  path: string;
  kind: 'file' | 'folder';
  size: number;
  modifiedAt: string;
  mimeType: string | null;
  recycle?: SystemFolderRecycleInfo;
}

export interface SystemFolderListing {
  root: SystemFolderRootId;
  path: string;
  breadcrumbs: Array<{ name: string; path: string }>;
  entries: SystemFolderEntry[];
  total: number;
  offset: number;
  limit: number;
}

/** Why one RecycleBin item failed: the original spot is taken, or no origin was recorded. */
export type SystemFolderFailureCode = 'conflict' | 'no-origin';

export interface SystemFolderBatchResult {
  done: Array<{ name: string; restoredTo?: string; /** File restored, but library reattachment failed. */ warning?: string }>;
  failed: Array<{ name: string; error: string; code?: SystemFolderFailureCode }>;
}

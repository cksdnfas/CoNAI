import type { useI18n } from '@/i18n'
import { checkExistingStoredPaths, isRestrictedFileName, uploadStoredFiles } from '@/lib/api-files'
import { getErrorMessage } from '@/lib/error-message'
import { formatFileSize } from '@/lib/format-size'
import { UPLOAD_LIMITS } from '@/lib/upload-limits'
import { createSessionStore } from './session-store'

/** One file to upload with its path below the target folder (`a/b/name.ext`; just the name for a plain file). */
export type UploadEntry = { file: File; path: string }

/**
 * The folder upload in progress: files sent so far, files left out because the destination already held them, files
 * in all (null while the dropped folders are still being read) and whether Stop was pressed. Kept outside the browser, which the files page remounts per folder: the progress
 * and Stop stay usable there and a second upload cannot start meanwhile.
 */
export type TreeUploadProgress = { done: number; skipped: number; total: number | null; stopping: boolean }
const treeUpload = createSessionStore<TreeUploadProgress | null>(null)
export const useTreeUploadProgress = treeUpload.useValue
export const treeUploadRunning = () => treeUpload.get() !== null
export const treeUploadStopping = () => treeUpload.get()?.stopping === true
export const startTreeUpload = () => treeUpload.set({ done: 0, skipped: 0, total: null, stopping: false })
export const advanceTreeUpload = (done: number, skipped: number, total: number) => {
  const current = treeUpload.get()
  if (current) treeUpload.set({ ...current, done, skipped, total })
}
export const stopTreeUpload = () => {
  const current = treeUpload.get()
  if (current) treeUpload.set({ ...current, stopping: true })
}
export const finishTreeUpload = () => treeUpload.set(null)

/** A directory reader hands out its entries in chunks (Chromium: 100); read until it is empty. */
async function readAllEntries(reader: FileSystemDirectoryReader) {
  const entries: FileSystemEntry[] = []
  for (;;) {
    const chunk = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
    if (chunk.length === 0) return entries
    entries.push(...chunk)
  }
}

async function walkEntry(entry: FileSystemEntry, prefix: string, out: UploadEntry[]) {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject))
    out.push({ file, path: `${prefix}${entry.name}` })
  } else if (entry.isDirectory) {
    for (const child of await readAllEntries((entry as FileSystemDirectoryEntry).createReader())) {
      await walkEntry(child, `${prefix}${entry.name}/`, out)
    }
  }
}

/**
 * Everything a drop carries, folders walked into (empty folders add nothing). The drag data is only readable while the
 * drop event runs, so the entries are taken first and walked after.
 */
export async function collectDroppedEntries(transfer: DataTransfer): Promise<UploadEntry[]> {
  const roots = Array.from(transfer.items).filter((item) => item.kind === 'file').map((item) => ({ entry: item.webkitGetAsEntry(), file: item.getAsFile() }))
  const out: UploadEntry[] = []
  for (const { entry, file } of roots) {
    if (entry) await walkEntry(entry, '', out)
    else if (file) out.push({ file, path: file.name })
  }
  return out
}

/** The files of a folder picked with `<input webkitdirectory>`: `webkitRelativePath` starts with the folder's name. */
export function entriesFromPickedFolder(files: File[]): UploadEntry[] {
  return files.map((file) => ({ file, path: file.webkitRelativePath || file.name }))
}

/** Batches within one request's limits: at most `maxFiles` files and `maxBytes` bytes. */
export function uploadBatches(entries: UploadEntry[], maxFiles: number, maxBytes: number) {
  const batches: UploadEntry[][] = []
  let bytes = 0
  for (const entry of entries) {
    const last = batches.at(-1)
    if (last && last.length < maxFiles && bytes + entry.file.size <= maxBytes) {
      last.push(entry)
      bytes += entry.file.size
    } else {
      batches.push([entry])
      bytes = entry.file.size
    }
  }
  return batches
}

/** Paths per check-existing request (the server's limit). */
const EXISTING_CHECK_CHUNK = 1000

/**
 * Files and folders from the computer (dropped or picked) into `target`: batched requests, in order, stoppable between
 * batches; a folder upload resumes (files the destination already holds are left out before their bytes are sent).
 * The caller calls `startTreeUpload()` first (so a second upload cannot start meanwhile); this ends it. A failure
 * refreshes the list and rejects with what was and was not sent; `notify` tells the rest.
 */
export async function runTreeUpload(source: Promise<UploadEntry[]> | UploadEntry[], target: string | null, { allowAnyType, t, notify, refresh }: {
  allowAnyType: boolean
  t: ReturnType<typeof useI18n>['t']
  notify: (message: string) => void
  refresh: () => Promise<unknown>
}) {
  try {
    const entries = await source
    if (entries.length === 0) {
      notify(t({ ko: '올릴 파일이 없어.', en: 'No files to upload.' }))
      return
    }
    const restricted = allowAnyType ? undefined : entries.find((entry) => isRestrictedFileName(entry.file.name))
    if (restricted) throw new Error(t({ ko: '이 형식은 올릴 수 없어: {name}', en: 'Restricted file type: {name}' }, { name: restricted.file.name }))
    const oversized = entries.find((entry) => entry.file.size > UPLOAD_LIMITS.maxFileBytes)
    if (oversized) throw new Error(t({ ko: '파일 하나는 {limit}까지 올릴 수 있어: {name}', en: 'A file can be up to {limit}: {name}' }, { limit: formatFileSize(UPLOAD_LIMITS.maxFileBytes), name: oversized.file.name }))
    const folders = entries.some((entry) => entry.path.includes('/'))
    let done = 0
    let skipped = 0
    try {
      const existing = new Set<number>()
      for (let start = 0; folders && start < entries.length && !treeUploadStopping(); start += EXISTING_CHECK_CHUNK) {
        const found = await checkExistingStoredPaths(target, entries.slice(start, start + EXISTING_CHECK_CHUNK).map((entry) => entry.path))
        for (const index of found.existing) existing.add(start + index)
        advanceTreeUpload(0, existing.size, entries.length)
      }
      skipped = existing.size
      const pending = existing.size ? entries.filter((_, index) => !existing.has(index)) : entries
      for (const batch of uploadBatches(pending, UPLOAD_LIMITS.maxFilesPerRequest, UPLOAD_LIMITS.maxRequestBytes)) {
        if (treeUploadStopping()) break
        advanceTreeUpload(done, skipped, entries.length)
        const created = await uploadStoredFiles(target, batch.map((entry) => entry.file), folders ? { allowAnyType, relativePaths: batch.map((entry) => entry.path), onConflict: 'skip' } : { allowAnyType })
        done += created.length
        skipped += batch.length - created.length
      }
    } catch (error) {
      await refresh()
      throw new Error(`${t({ ko: '{done}개 올리고 {rest}개는 올리지 못했어.', en: 'Uploaded {done}; {rest} were not uploaded.' }, { done, rest: entries.length - done - skipped })} ${getErrorMessage(error, '')}`.trim(), { cause: error })
    }
    if (done + skipped < entries.length) notify(t({ ko: '업로드를 멈췄어. {done}개 올리고 {rest}개는 올리지 않았어.', en: 'Upload stopped. Uploaded {done}; {rest} were not uploaded.' }, { done, rest: entries.length - done - skipped }))
    else if (skipped > 0) notify(t({ ko: '{done}개 올리고 이미 있는 {skipped}개는 건너뛰었어.', en: 'Uploaded {done}; skipped {skipped} already there.' }, { done, skipped }))
  } finally {
    finishTreeUpload()
  }
}

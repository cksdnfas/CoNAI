import { WINDOWS_RESERVED_NAME } from '../../utils/pathResolver'
import { statRevision } from '../../utils/fileHash'
import fs from 'fs'
import path from 'path'
import { createHash } from 'crypto'
import type Database from 'better-sqlite3'
import { LOREBOOK_ROOT_FOLDER, loreKeyLanguageLabel, type StoredFileEntry } from '@conai/shared'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { ensureFileStoreSchema } from '../../database/fileStoreSchema'
import { FileStoreError, FileStoreService, TEXT_EXTENSIONS, fileOwnerKey, type FileStoreChange } from '../fileStoreService'
import { storedFilePath } from '../fileStorePaths'
import { afterFileStoreCommit, withFileStoreWrites } from '../fileStoreWriteTransaction'
import { settingsService } from '../settingsService'
import { notifySemanticChange } from '../embeddings/semanticSignal'
import {
  LOREBOOK_NAME_MAX_LENGTH,
  PROFILE_MAX_LOREBOOKS,
  isSafeLoreFilePath,
  linkedProfiles,
  lorebookSummaryColumns,
  loreEntryTitle,
  normalizeLorebook,
  normalizeLorebookIds,
  sortLorebookKeys,
  toLorebook,
  toLorebookSummary,
  type ChatLoreEntry,
  type ChatLorebook,
  type ChatLorebookSummary,
  type LoreFileText,
  type LorebookRow,
  type LorebookSummaryRow,
} from './chatLorebook'
import { loadChatSettings } from './chatSettings'
import { ChatRevisionConflict } from './chatProfileError'
import { stampLoreEntryIds } from './chatLorebookIds'

/**
 * Account and chat lorebooks as folders of the owner's file store:
 *
 *   로어북/<book>/lorebook.json      the book (source of truth; chat_lorebooks.entries caches it)
 *   로어북/<book>/lorebook.md        the same, for people to read (rewritten on every save)
 *   로어북/<book>/자료/...            files entries point at (`file`, relative to the book folder)
 *   로어북/채팅/<chat>/...            a chat's own book, same shape
 *
 * The app writes lorebook.json and then the cache. A change made through the file store (the file page, the file
 * tools) reaches the cache through the store's change hook; startup re-reads every book once. When the file and the
 * cache disagree, the file wins.
 */

export { LOREBOOK_ROOT_FOLDER }
export const CHAT_LOREBOOK_FOLDER = '채팅'
export const LORE_FILES_FOLDER = '자료'
export const LOREBOOK_JSON = 'lorebook.json'
export const LOREBOOK_MARKDOWN = 'lorebook.md'
const LOREBOOK_JSON_MAX_BYTES = 8 * 1024 * 1024
const CHAT_FOLDER_NAME_MAX_LENGTH = 60

export class LorebookError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

/** An account or chat book as its owner sees it. */
export type OwnedLorebook = ChatLorebook & { threadId: number | null; folderId: string | null }
export type OwnedLorebookSummary = ChatLorebookSummary & { threadId: number | null; folderId: string | null }

type OwnedKind = 'account' | 'chat'

/** The account book's "connect chats" switch from a request: undefined leaves it as it is. */
function connectsChatsOf(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new LorebookError('connectsChats는 true 또는 false로 보내줘.')
  return value
}

// ---- Names and paths ------------------------------------------------------------------------------------------

/** A name the file store accepts as a folder name ('' when nothing usable is left). */
function folderName(value: unknown, maxLength = LOREBOOK_NAME_MAX_LENGTH) {
  const cleaned = (typeof value === 'string' ? value : '').normalize('NFC')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, maxLength).replace(/[. ]+$/, '')
  return WINDOWS_RESERVED_NAME.test(cleaned) ? '' : cleaned
}

export function isTextPath(file: string) {
  return TEXT_EXTENSIONS.has(path.posix.extname(file).toLowerCase())
}

/** An entry title as compared for "the same title": NFC, whitespace collapsed, case-insensitive. */
export function foldLoreTitle(value: string) {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/** `name`, else `stem (2).ext`, `stem (3).ext`, … — the first name nothing under `parentId` uses. */
export function freeChildName(owner: string, parentId: string, name: string, taken: (name: string) => boolean = () => false) {
  const extension = path.posix.extname(name)
  const stem = extension ? name.slice(0, -extension.length) : name
  let candidate = name
  for (let n = 2; FileStoreService.findChild(owner, parentId, candidate) || taken(candidate.toLowerCase()); n++) {
    if (n > 999) throw new LorebookError(`같은 이름이 너무 많아: ${name}`, 409)
    candidate = `${stem} (${n})${extension}`
  }
  return candidate
}

/** Entries from a person or a model: a `file` must stay inside the book folder and be a text file. */
function assertEntryFiles(entries: ChatLoreEntry[]) {
  for (const entry of entries) {
    if (!entry.file) continue
    if (!isSafeLoreFilePath(entry.file)) throw new LorebookError(`로어북 폴더 밖 파일은 연결할 수 없어: ${entry.file}`)
    if (!isTextPath(entry.file)) throw new LorebookError(`자료 파일은 텍스트(md·txt·json 같은 것)만 연결할 수 있어: ${entry.file}`)
  }
}

/** Entries read from a file a person may have edited: unsafe or non-text links are dropped, not refused. */
function withSafeFiles(entries: ChatLoreEntry[], where: string) {
  return entries.map((entry) => {
    if (!entry.file || (isSafeLoreFilePath(entry.file) && isTextPath(entry.file))) return entry
    console.warn(`[lorebook] ${where}: dropped the file link "${entry.file}" of entry ${entry.id} (outside the book or not text)`)
    return { ...entry, file: null, fileId: null }
  })
}

/**
 * Point every entry's `file` at where its `fileId` is now (moved or renamed inside the book); an id that left the
 * book, or became a non-text file, is let go and the path is kept. An entry with a path and no id takes the id of
 * the file found there.
 */
function relink(owner: string, folderId: string, entries: ChatLoreEntry[]) {
  let changed = false
  const next = entries.map((entry) => {
    let { file, fileId } = entry
    if (fileId) {
      const at = FileStoreService.relativePath(owner, folderId, fileId)
      if (at && isTextPath(at) && FileStoreService.resolvePath(owner, folderId, at)?.kind === 'file') file = at
      else fileId = null
    }
    if (!fileId && file && isSafeLoreFilePath(file)) {
      const found = FileStoreService.resolvePath(owner, folderId, file)
      if (found?.kind === 'file') {
        fileId = found.id
        file = FileStoreService.relativePath(owner, folderId, found.id) ?? file
      }
    }
    if (file === entry.file && fileId === entry.fileId) return entry
    changed = true
    return { ...entry, file, fileId }
  })
  return { entries: next, changed }
}

// ---- lorebook.json / lorebook.md ------------------------------------------------------------------------------

function stampOf(owner: string, file: StoredFileEntry) {
  let revision = file.revision
  if (!revision) {
    try { revision = statRevision(fs.statSync(storedFilePath(owner, file.id), { bigint: true })) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      revision = 'missing'
    }
  }
  return `${file.id}:${file.updatedAt}:${file.size}:${revision}`
}

/** This app's `{ name, entries }`, a bare entry list, or world info (entries keyed by uid). Null: not a lorebook. */
function parseLorebookJson(value: unknown): unknown[] | null {
  if (Array.isArray(value)) return value
  if (value && typeof value === 'object') {
    const entries = (value as { entries?: unknown }).entries
    if (Array.isArray(entries)) return entries
    if (entries && typeof entries === 'object') return Object.values(entries)
  }
  return null
}

/** The book's lorebook.json: null when there is none; `entries` null when it cannot be read as a lorebook. */
function readLorebookJson(owner: string, folderId: string, existing: ChatLoreEntry[], readOnly = false): { stamp: string; entries: ChatLoreEntry[] | null } | null {
  const file = FileStoreService.findChild(owner, folderId, LOREBOOK_JSON)
  if (!file || file.kind !== 'file') return null
  let revision: string
  try { revision = statRevision(fs.statSync(storedFilePath(owner, file.id), { bigint: true })) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return { stamp: stampOf(owner, file), entries: null }
  }
  let stamp = stampOf(owner, { ...file, revision })
  if (file.size > LOREBOOK_JSON_MAX_BYTES) return { stamp, entries: null }
  let value: unknown
  let text: string
  try {
    text = fs.readFileSync(storedFilePath(owner, file.id), 'utf8').replace(/^﻿/, '')
    value = JSON.parse(text) as unknown
  } catch {
    return { stamp, entries: null }
  }
  const raw = parseLorebookJson(value)
  if (!raw) return { stamp, entries: null }
  let nextId = 0
  const seed = readOnly ? createHash('sha256').update(file.id).update('\0').update(text).digest() : null
  const previewId = () => {
    const hex = createHash('sha256').update(seed!).update(String(nextId++)).digest('hex')
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
  }
  if (stampLoreEntryIds(raw, existing, readOnly ? previewId : undefined) && !readOnly) {
    // Preserve the source format and unknown fields. Never replace a newer file while assigning identities.
    const written = FileStoreService.writeText(owner, folderId, LOREBOOK_JSON, `${JSON.stringify(value, null, 2)}\n`, {
      silent: true, history: false, replaceId: file.id, expectedRevision: revision,
    })
    stamp = stampOf(owner, written)
  }
  return { stamp, entries: normalizeLorebook(raw) }
}

function renderJson(name: string, entries: ChatLoreEntry[]) {
  return `${JSON.stringify({ name, entries }, null, 2)}\n`
}

/** For people to read in the file page; the app never reads it back. */
function renderMarkdown(name: string, entries: ChatLoreEntry[]) {
  const keyLanguage = loadChatSettings().loreKeyLanguage
  const language = keyLanguage ? loreKeyLanguageLabel(keyLanguage) : '추가 언어'
  const lines = [`# ${name}`, '', '<!-- lorebook.json이 원본이야. 이 파일은 저장할 때마다 다시 써. -->', '']
  for (const entry of entries) {
    lines.push(`## ${loreEntryTitle(entry) || entry.id}`, '')
    const facts = [
      entry.keys.length ? `키워드: ${entry.keys.join(', ')}` : '',
      entry.localKeys.length ? `키워드(${language}): ${entry.localKeys.join(', ')}` : '',
      entry.secondaryKeys.length ? `보조 키워드: ${entry.secondaryKeys.join(', ')}` : '',
      entry.localSecondaryKeys.length ? `보조 키워드(${language}): ${entry.localSecondaryKeys.join(', ')}` : '',
      entry.constant ? '상시' : '',
      entry.enabled ? '' : '꺼짐',
      entry.file ? `자료: ${entry.file}` : '',
    ].filter(Boolean)
    if (facts.length) lines.push(...facts.map((fact) => `- ${fact}`), '')
    if (entry.content) lines.push(entry.content, '')
    if (entry.translation) lines.push(`### 번역 (${entry.translation.language})`, '', entry.translation.title, '', `키워드: ${entry.translation.keys.join(', ')}`, '', entry.translation.content, '')
  }
  return lines.join('\n')
}

// ---- Rows -----------------------------------------------------------------------------------------------------

function rowById(id: number) {
  return getUserSettingsDb().prepare('SELECT * FROM chat_lorebooks WHERE id = ?').get(id) as LorebookRow | undefined
}

function toOwned(row: LorebookRow, profiles = linkedProfiles()): OwnedLorebook {
  return { ...toLorebook(row, profiles), threadId: row.thread_id, folderId: row.folder_id }
}

/** Write the book's files, then its cache. */
function writeBook(row: LorebookRow, value: ChatLoreEntry[]) {
  const owner = row.owner_key as string
  const folderId = row.folder_id as string
  const entries = sortLorebookKeys(value)
  // Regenerated from the book on every change, which keeps its own undo: no versions of these two.
  withFileStoreWrites(() => {
    const json = FileStoreService.writeText(owner, folderId, LOREBOOK_JSON, renderJson(row.name, entries), { silent: true, history: false })
    FileStoreService.writeText(owner, folderId, LOREBOOK_MARKDOWN, renderMarkdown(row.name, entries), { silent: true, history: false })
    getUserSettingsDb().prepare('UPDATE chat_lorebooks SET entries = ?, source_stamp = ?, updated_date = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(entries), stampOf(owner, json), row.id)
    afterFileStoreCommit(() => notifySemanticChange('lore'))
  })
}

/**
 * Bring the cache in line with lorebook.json (the file wins) and file links in line with where their files are.
 * No lorebook.json keeps the cache (the next save writes it again); one that does not parse is left alone too.
 */
function refreshBook(row: LorebookRow): LorebookRow {
  if (row.kind === 'global' || !row.owner_key || !row.folder_id) return row
  const existing = normalizeLorebook(row.entries)
  const read = readLorebookJson(row.owner_key, row.folder_id, existing)
  if (!read) {
    if (row.source_stamp === null) return row
    getUserSettingsDb().prepare('UPDATE chat_lorebooks SET source_stamp = NULL WHERE id = ?').run(row.id)
    return rowById(row.id) ?? row
  }
  if (read.entries === null) console.warn(`[lorebook] Book ${row.id}: lorebook.json is not a readable lorebook; keeping the cached entries`)
  const base = read.entries === null ? existing : withSafeFiles(read.entries, `Book ${row.id}`)
  const { entries, changed } = relink(row.owner_key, row.folder_id, base)
  if (changed && read.entries !== null) {
    writeBook(row, entries)
  } else {
    const cached = JSON.stringify(entries)
    if (cached !== row.entries) {
      console.warn(`[lorebook] Book ${row.id}: the cache differed from lorebook.json; took the file`)
      getUserSettingsDb().prepare('UPDATE chat_lorebooks SET entries = ?, source_stamp = ?, updated_date = CURRENT_TIMESTAMP WHERE id = ?').run(cached, read.stamp, row.id)
      afterFileStoreCommit(() => notifySemanticChange('lore'))
    } else if (read.stamp !== row.source_stamp) {
      getUserSettingsDb().prepare('UPDATE chat_lorebooks SET source_stamp = ? WHERE id = ?').run(read.stamp, row.id)
    }
  }
  return rowById(row.id) ?? row
}

function sourceChanged(row: Pick<LorebookRow, 'kind' | 'owner_key' | 'folder_id' | 'source_stamp'>) {
  if (row.kind === 'global' || !row.owner_key || !row.folder_id) return false
  const file = FileStoreService.findChild(row.owner_key, row.folder_id, LOREBOOK_JSON)
  return file ? stampOf(row.owner_key, file) !== row.source_stamp : row.source_stamp !== null
}

/** Re-read lorebook.json only when it is not the file the cache came from. */
function refreshIfStale(row: LorebookRow): LorebookRow {
  return sourceChanged(row) ? refreshBook(row) : row
}

/** A preview reads the current file and relinks entries without rewriting either file or cache. */
function readOnlyBook(row: LorebookRow): OwnedLorebook {
  const book = toOwned(row)
  if (!row.owner_key || !row.folder_id || !sourceChanged(row)) return book
  const read = readLorebookJson(row.owner_key, row.folder_id, book.entries, true)
  const entries = read?.entries === null || !read ? book.entries : withSafeFiles(read.entries, `Book ${row.id}`)
  return { ...book, entries: relink(row.owner_key, row.folder_id, entries).entries }
}

/** Drop a book row and every link to it (profiles, chats). Its folder is the caller's business. */
function removeBookRow(bookId: number) {
  const db = getUserSettingsDb()
  db.transaction(() => {
    const unlinkProfile = db.prepare('UPDATE llm_chat_profiles SET lorebook_ids = ? WHERE id = ?')
    for (const profile of linkedProfiles()) {
      if (profile.lorebookIds.includes(bookId)) unlinkProfile.run(JSON.stringify(profile.lorebookIds.filter((id) => id !== bookId)), profile.id)
    }
    const threads = db.prepare("SELECT id, lorebook_ids FROM codex_chat_threads WHERE lorebook_ids IS NOT NULL AND lorebook_ids != '[]'").all() as Array<{ id: number; lorebook_ids: string }>
    const unlinkThread = db.prepare('UPDATE codex_chat_threads SET lorebook_ids = ? WHERE id = ?')
    for (const thread of threads) {
      const ids = normalizeLorebookIds(thread.lorebook_ids)
      if (ids.includes(bookId)) {
        const rest = ids.filter((id) => id !== bookId)
        unlinkThread.run(rest.length ? JSON.stringify(rest) : null, thread.id)
      }
    }
    db.prepare('UPDATE codex_chat_threads SET lore_record_book_id = NULL WHERE lore_record_book_id = ?').run(bookId)
    db.prepare('DELETE FROM chat_lorebooks WHERE id = ?').run(bookId)
  })()
}

function lorebookRoot(owner: string) {
  return FileStoreService.ensureFolder(owner, null, LOREBOOK_ROOT_FOLDER)
}

function existingRoots(owner: string) {
  const root = FileStoreService.findChild(owner, null, LOREBOOK_ROOT_FOLDER)
  const usable = root?.kind === 'folder' ? root : null
  const chat = usable ? FileStoreService.findChild(owner, usable.id, CHAT_LOREBOOK_FOLDER) : null
  return { root: usable, chat: chat?.kind === 'folder' ? chat : null }
}

/** A folder holding a lorebook.json that the app has no row for becomes an account book. */
function adoptFolder(owner: string, folder: { id: string; name: string }) {
  const result = getUserSettingsDb().prepare("INSERT INTO chat_lorebooks (name, entries, kind, owner_key, folder_id) VALUES (?, '[]', 'account', ?, ?)")
    .run(folder.name.slice(0, LOREBOOK_NAME_MAX_LENGTH), owner, folder.id)
  console.log(`[lorebook] Found a new book folder "${folder.name}" (${owner})`)
  return rowById(Number(result.lastInsertRowid)) as LorebookRow
}

/** The book whose folder is `folderId` or holds it, if any. */
function enclosingBook(owner: string, folderId: string | null, byFolder: Map<string, LorebookRow>) {
  const parentOf = getUserSettingsDb().prepare('SELECT parent_id FROM stored_file_entries WHERE id = ?')
  let current = folderId
  for (let depth = 0; current !== null && depth < 64; depth++) {
    const book = byFolder.get(current)
    if (book) return book
    current = ((parentOf.get(current) as { parent_id: string | null } | undefined)?.parent_id) ?? null
  }
  return null
}

// ---- File store hook ------------------------------------------------------------------------------------------

/**
 * A write, rename, move or delete in someone's file store: books whose folder holds (or held) the entry re-read
 * lorebook.json and re-point their file links; a renamed book folder renames the book, a deleted one ends it; a
 * lorebook.json put into a new folder under 로어북/ makes that folder a book.
 */
export function handleFileStoreChange(change: FileStoreChange) {
  const db = getUserSettingsDb()
  const books = db.prepare('SELECT * FROM chat_lorebooks WHERE folder_id IS NOT NULL').all() as LorebookRow[]
  const byFolder = new Map(books.map((book) => [book.folder_id as string, book]))
  const touched = new Map<number, LorebookRow>()
  let roots: ReturnType<typeof existingRoots> | null = null
  for (const entry of change.entries) {
    const own = entry.kind === 'folder' ? byFolder.get(entry.id) : undefined
    if (own) {
      if (change.action === 'delete') {
        removeBookRow(own.id)
        byFolder.delete(entry.id)
        touched.delete(own.id)
      } else if (change.action === 'rename' && own.name !== entry.name.slice(0, LOREBOOK_NAME_MAX_LENGTH)) {
        db.prepare('UPDATE chat_lorebooks SET name = ?, updated_date = CURRENT_TIMESTAMP WHERE id = ?').run(entry.name.slice(0, LOREBOOK_NAME_MAX_LENGTH), own.id)
      }
      continue
    }
    for (const parentId of new Set([entry.parentId, entry.previousParentId])) {
      if (parentId === undefined) continue
      const book = enclosingBook(change.owner, parentId, byFolder)
      if (book) touched.set(book.id, book)
    }
    if (entry.kind === 'file' && change.action !== 'delete' && entry.name.toLowerCase() === LOREBOOK_JSON && entry.parentId && !byFolder.has(entry.parentId)) {
      roots ??= existingRoots(change.owner)
      const parent = db.prepare("SELECT id, name, parent_id FROM stored_file_entries WHERE id = ? AND kind = 'folder' AND deleted_at IS NULL").get(entry.parentId) as { id: string; name: string; parent_id: string | null } | undefined
      if (parent && roots.root && parent.parent_id === roots.root.id && parent.id !== roots.chat?.id) {
        const adopted = adoptFolder(change.owner, parent)
        byFolder.set(parent.id, adopted)
        touched.set(adopted.id, adopted)
      }
    }
  }
  // Books that follow a changed file by id, wherever it went.
  const changedIds = new Set(change.entries.map((entry) => entry.id))
  for (const book of byFolder.values()) {
    if (!touched.has(book.id) && normalizeLorebook(book.entries).some((entry) => entry.fileId && changedIds.has(entry.fileId))) touched.set(book.id, book)
  }
  for (const book of touched.values()) {
    try {
      const current = rowById(book.id)
      if (current) refreshBook(current)
    } catch (error) {
      console.warn(`[lorebook] Book ${book.id} could not follow a file change:`, error instanceof Error ? error.message : error)
    }
  }
}

let unsubscribeHook: (() => void) | null = null
/** Idempotent; done on load, so any process that can write a book also follows the file store. */
export function registerLorebookFileHooks() {
  unsubscribeHook ??= FileStoreService.onChange(handleFileStoreChange)
}
registerLorebookFileHooks()

/**
 * Startup pass: shared 로어북/ roots once. A folder directly under it with a lorebook.json and no row
 * becomes an account book; every book re-reads its lorebook.json (the file wins); a book whose folder is gone ends.
 */
export function reconcileLorebookFolders() {
  const db = getUserSettingsDb()
  const result = { created: 0, refreshed: 0, removed: 0 }
  const known = new Set((db.prepare('SELECT folder_id FROM chat_lorebooks WHERE folder_id IS NOT NULL').all() as Array<{ folder_id: string }>).map((row) => row.folder_id))
  const roots = db.prepare("SELECT id, owner_key FROM stored_file_entries WHERE parent_id IS NULL AND kind = 'folder' AND name_key = ? AND deleted_at IS NULL")
    .all(LOREBOOK_ROOT_FOLDER.toLowerCase()) as Array<{ id: string; owner_key: string }>
  for (const root of roots) {
    const folders = db.prepare("SELECT id, name, name_key, owner_key FROM stored_file_entries WHERE parent_id = ? AND kind = 'folder' AND deleted_at IS NULL")
      .all(root.id) as Array<{ id: string; name: string; name_key: string; owner_key: string }>
    for (const folder of folders) {
      if (known.has(folder.id) || folder.name_key === CHAT_LOREBOOK_FOLDER.toLowerCase()) continue
      if (FileStoreService.findChild(root.owner_key, folder.id, LOREBOOK_JSON)?.kind !== 'file') continue
      adoptFolder(folder.owner_key, folder)
      result.created++
    }
  }
  const books = db.prepare("SELECT * FROM chat_lorebooks WHERE kind IN ('account', 'chat') AND folder_id IS NOT NULL").all() as LorebookRow[]
  const live = db.prepare("SELECT 1 FROM stored_file_entries WHERE id = ? AND kind = 'folder' AND deleted_at IS NULL")
  for (const book of books) {
    try {
      if (!live.get(book.folder_id)) {
        console.warn(`[lorebook] Book ${book.id} "${book.name}": its folder is gone; the book ends`)
        removeBookRow(book.id)
        result.removed++
        continue
      }
      const before = book.entries
      if (refreshBook(book).entries !== before) result.refreshed++
    } catch (error) {
      console.warn(`[lorebook] Book ${book.id} could not be reconciled:`, error instanceof Error ? error.message : error)
    }
  }
  return result
}

// ---- Store ----------------------------------------------------------------------------------------------------

/** Account books live in the shared file store, so every account may use them; a chat book stays with its chat's owner. */
function requireOwnRow(bookId: number, owner: string): LorebookRow {
  const row = rowById(bookId)
  if (!row || row.kind === 'global' || (row.kind === 'chat' && row.owner_key !== owner) || !row.folder_id) throw new LorebookError('로어북을 찾을 수 없어.', 404)
  return row
}

function requireOwn(bookId: number, owner: string): LorebookRow {
  return refreshIfStale(requireOwnRow(bookId, owner))
}

/** Choose the same keep name in read-only validation and in the eventual move. */
function keepBookName(threadId: number, row: LorebookRow, rootId: string | null) {
  const owner = row.owner_key as string
  const folderId = row.folder_id as string
  const parentId = (getUserSettingsDb().prepare('SELECT parent_id FROM stored_file_entries WHERE id = ?').get(folderId) as { parent_id: string | null } | undefined)?.parent_id ?? null
  const base = folderName(row.name) || `채팅 ${threadId}`
  const taken = (name: string) => [rootId, parentId].some((parent) => {
    const other = parent ? FileStoreService.findChild(owner, parent, name) : null
    return other !== null && other.id !== folderId
  }) || name.toLowerCase() === CHAT_LOREBOOK_FOLDER.toLowerCase()
  let name = base
  for (let n = 2; taken(name); n++) {
    if (n > 100) throw new LorebookError('보관할 폴더 이름을 정하지 못했어.', 409)
    name = `${base.slice(0, LOREBOOK_NAME_MAX_LENGTH - 6)} (${n})`
  }
  return name
}

/** A folder name under `parentId` that nothing else uses: the name, else with the chat id, else counted. */
function freeFolderName(owner: string, parentId: string, base: string, threadId: number) {
  const candidates = [base, `${base} (${threadId})`]
  for (let n = 2; n < 100; n++) candidates.push(`${base} (${threadId}-${n})`)
  const name = candidates.find((candidate) => !FileStoreService.findChild(owner, parentId, candidate))
  if (!name) throw new LorebookError('채팅 로어북 폴더 이름을 정하지 못했어.', 409)
  return name
}

function accountBookName(value: unknown) {
  const name = folderName(value)
  if (!name) throw new LorebookError('로어북 이름을 입력해줘.')
  if (name.toLowerCase() === CHAT_LOREBOOK_FOLDER.toLowerCase()) throw new LorebookError(`"${CHAT_LOREBOOK_FOLDER}"는 채팅 로어북 자리라 이름으로 쓸 수 없어.`)
  return name
}

/** Entries as saved by a person or a model: validated links, then ids resolved inside the book folder. */
function preparedEntries(row: LorebookRow, value: unknown) {
  const entries = normalizeLorebook(value, normalizeLorebook(row.entries))
  assertEntryFiles(entries)
  return relink(row.owner_key as string, row.folder_id as string, entries).entries
}

function createChatBook(threadId: number, entries: ChatLoreEntry[]) {
  const db = getUserSettingsDb()
  const thread = db.prepare('SELECT id, account_id, title FROM codex_chat_threads WHERE id = ?').get(threadId) as { id: number; account_id: number | null; title: string } | undefined
  if (!thread) throw new LorebookError('채팅을 찾을 수 없어.', 404)
  const owner = fileOwnerKey(thread.account_id)
  return db.transaction(() => {
    const chatRoot = FileStoreService.ensureFolder(owner, lorebookRoot(owner).id, CHAT_LOREBOOK_FOLDER)
    const name = freeFolderName(owner, chatRoot.id, folderName(thread.title, CHAT_FOLDER_NAME_MAX_LENGTH) || `채팅 ${thread.id}`, thread.id)
    const folder = FileStoreService.createFolder(owner, chatRoot.id, name)
    FileStoreService.createFolder(owner, folder.id, LORE_FILES_FOLDER)
    const result = db.prepare("INSERT INTO chat_lorebooks (name, entries, kind, owner_key, folder_id, thread_id) VALUES (?, '[]', 'chat', ?, ?, ?)").run(name, owner, folder.id, thread.id)
    const row = rowById(Number(result.lastInsertRowid)) as LorebookRow
    writeBook(row, preparedEntries(row, entries))
    return rowById(row.id) as LorebookRow
  }).immediate()
}

/** The file store owner of a chat's books, or null when the chat is gone. */
function threadOwner(threadId: number) {
  const thread = getUserSettingsDb().prepare('SELECT account_id FROM codex_chat_threads WHERE id = ?').get(threadId) as { account_id: number | null } | undefined
  return thread ? fileOwnerKey(thread.account_id) : null
}

function chatBookRow(threadId: number) {
  return getUserSettingsDb().prepare("SELECT * FROM chat_lorebooks WHERE kind = 'chat' AND thread_id = ?").get(threadId) as LorebookRow | undefined
}

/** A chat book left with no entries and no files of its own goes away (folder included): no entries, no folder. */
function isDisposable(row: LorebookRow) {
  const owner = row.owner_key as string
  const children = FileStoreService.list(owner, row.folder_id, 0, 200).entries
  return children.every((child) => (child.kind === 'file' && [LOREBOOK_JSON, LOREBOOK_MARKDOWN].includes(child.name.toLowerCase()))
    || (child.kind === 'folder' && child.name === LORE_FILES_FOLDER && FileStoreService.list(owner, child.id, 0, 1).total === 0))
}

export const OwnedLorebookStore = {
  /** Books of these kinds, by name (every account book, the owner's chat books); caches refreshed first where lorebook.json changed. */
  list(owner: string, kinds: OwnedKind[] = ['account'], profiles?: ReturnType<typeof linkedProfiles>): OwnedLorebook[] {
    if (kinds.length === 0) return []
    const rows = getUserSettingsDb().prepare(`SELECT * FROM chat_lorebooks WHERE (kind = 'account' OR owner_key = ?) AND kind IN (${kinds.map(() => '?').join(', ')}) AND folder_id IS NOT NULL ORDER BY name COLLATE NOCASE ASC, id ASC`)
      .all(owner, ...kinds) as LorebookRow[]
    const links = profiles ?? linkedProfiles()
    return rows.map((row) => toOwned(refreshIfStale(row), links))
  },

  /** Do not fetch or normalize entry bodies unless the source file has changed. */
  listSummary(owner: string, kinds: OwnedKind[] = ['account'], profiles?: ReturnType<typeof linkedProfiles>): OwnedLorebookSummary[] {
    if (kinds.length === 0) return []
    const db = getUserSettingsDb()
    const rows = db.prepare(`SELECT ${lorebookSummaryColumns} FROM chat_lorebooks WHERE (kind = 'account' OR owner_key = ?) AND kind IN (${kinds.map(() => '?').join(', ')}) AND folder_id IS NOT NULL ORDER BY name COLLATE NOCASE ASC, id ASC`)
      .all(owner, ...kinds) as LorebookSummaryRow[]
    const links = profiles ?? linkedProfiles()
    return rows.map((row) => {
      if (sourceChanged(row)) {
        const full = rowById(row.id)
        if (full) {
          refreshBook(full)
          row = db.prepare(`SELECT ${lorebookSummaryColumns} FROM chat_lorebooks WHERE id = ?`).get(row.id) as LorebookSummaryRow
        }
      }
      return { ...toLorebookSummary(row, links), threadId: row.thread_id, folderId: row.folder_id }
    })
  },

  /** The request-book union without hydrating entries or resolving profile display links. */
  threadSummary(threadId: number, profileBookIds: number[]) {
    const profileIds = new Set(profileBookIds)
    const ids = [...new Set([...OwnedLorebookStore.threadLinks(threadId), ...profileIds])]
    const db = getUserSettingsDb()
    const rows = db.prepare(`SELECT id, kind, owner_key, folder_id, thread_id, source_stamp FROM chat_lorebooks
      WHERE (kind = 'chat' AND thread_id = ?)${ids.length ? ` OR id IN (${ids.map(() => '?').join(', ')})` : ''}`)
      .all(threadId, ...ids) as Array<Pick<LorebookRow, 'id' | 'kind' | 'owner_key' | 'folder_id' | 'thread_id' | 'source_stamp'>>
    const selected: number[] = []
    for (const row of rows) {
      const chat = row.kind === 'chat' && row.thread_id === threadId
      const account = row.kind === 'account' && Boolean(row.folder_id)
      const global = (row.kind ?? 'global') === 'global' && profileIds.has(row.id)
      if (!chat && !account && !global) continue
      try {
        if (!global && sourceChanged(row)) {
          const full = rowById(row.id)
          if (full) refreshBook(full)
        }
      } catch (error) {
        // Match booksForRequest: an unreadable linked account book is omitted; the chat book surfaces its error.
        if (chat) throw error
        continue
      }
      selected.push(row.id)
    }
    if (selected.length === 0) return { bookCount: 0, entryCount: 0 }
    const summaries = db.prepare(`SELECT ${lorebookSummaryColumns} FROM chat_lorebooks WHERE id IN (${selected.map(() => '?').join(', ')})`)
      .all(...selected) as LorebookSummaryRow[]
    return { bookCount: summaries.length, entryCount: summaries.reduce((total, row) => total + row.entry_count, 0) }
  },

  requireOwn(bookId: number, owner: string): OwnedLorebook {
    return toOwned(requireOwn(bookId, owner))
  },

  find(bookId: number, owner: string): OwnedLorebook | null {
    try { return this.requireOwn(bookId, owner) } catch { return null }
  },

  findReadOnly(bookId: number, owner: string): OwnedLorebook | null {
    try { return readOnlyBook(requireOwnRow(bookId, owner)) } catch { return null }
  },

  /** A new account book: `로어북/<name>/` with lorebook.json, lorebook.md and an empty 자료/. */
  create(owner: string, input: { name?: unknown; entries?: unknown; connectsChats?: unknown }): OwnedLorebook {
    const name = accountBookName(input.name)
    const connects = connectsChatsOf(input.connectsChats) ?? true
    const db = getUserSettingsDb()
    const row = withFileStoreWrites(() => {
      const root = lorebookRoot(owner)
      if (FileStoreService.findChild(owner, root.id, name)) throw new LorebookError(`같은 이름의 로어북이 있어: ${name}`, 409)
      const folder = FileStoreService.createFolder(owner, root.id, name)
      FileStoreService.createFolder(owner, folder.id, LORE_FILES_FOLDER)
      const result = db.prepare("INSERT INTO chat_lorebooks (name, entries, kind, owner_key, folder_id, connects_chats) VALUES (?, '[]', 'account', ?, ?, ?)").run(name, owner, folder.id, connects ? 1 : 0)
      const created = rowById(Number(result.lastInsertRowid)) as LorebookRow
      writeBook(created, preparedEntries(created, input.entries ?? []))
      return rowById(created.id) as LorebookRow
    })
    return toOwned(row)
  },

  /**
   * Rename (the folder follows) and/or replace the entries: lorebook.json is written first, then the cache. A chat
   * book left empty is removed (null).
   */
  update(bookId: number, owner: string, patch: { name?: unknown; entries?: unknown; connectsChats?: unknown }, revision?: string): OwnedLorebook | null {
    const db = getUserSettingsDb()
    const connects = connectsChatsOf(patch.connectsChats)
    // Refresh may rewrite files; complete it before a later conflict or validation error can roll back the cache.
    requireOwn(bookId, owner)
    const result = withFileStoreWrites(() => {
      let row = requireOwnRow(bookId, owner)
      if (revision !== undefined) {
        // A file writer can win between refresh and the transaction. Re-read it after releasing the lock.
        if (sourceChanged(row)) return undefined
        const current = toOwned(row)
        if (current.revision !== revision) throw new ChatRevisionConflict(current)
      }
      if (connects !== undefined && (row.connects_chats !== 0) !== connects) {
        if (row.kind !== 'account') throw new LorebookError('대화 기록 연결은 계정 로어북에서만 정할 수 있어.')
        db.prepare('UPDATE chat_lorebooks SET connects_chats = ? WHERE id = ?').run(connects ? 1 : 0, row.id)
        row = rowById(row.id) as LorebookRow
      }
      if (patch.name !== undefined) {
        const name = row.kind === 'account' ? accountBookName(patch.name) : folderName(patch.name, CHAT_FOLDER_NAME_MAX_LENGTH)
        if (!name) throw new LorebookError('로어북 이름을 입력해줘.')
        if (name !== row.name) {
          FileStoreService.rename(owner, row.folder_id as string, name)
          db.prepare('UPDATE chat_lorebooks SET name = ? WHERE id = ?').run(name, row.id)
          row = rowById(row.id) as LorebookRow
        }
      }
      const entries = patch.entries === undefined ? normalizeLorebook(row.entries) : preparedEntries(row, patch.entries)
      if (row.kind === 'chat' && entries.length === 0 && isDisposable(row)) {
        FileStoreService.deleteTree(owner, row.folder_id as string, { silent: true })
        removeBookRow(row.id)
        return null
      }
      writeBook(row, entries)
      return toOwned(rowById(row.id) as LorebookRow)
    })
    if (result === undefined) throw new ChatRevisionConflict(toOwned(requireOwn(bookId, owner)))
    return result
  },

  /** The book, its folder (files included; into the file-store trash while delete protection is on) and every link to it. */
  delete(bookId: number, owner: string) {
    return withFileStoreWrites(() => {
      const row = requireOwn(bookId, owner)
      try {
        FileStoreService.deleteTree(owner, row.folder_id as string, { silent: true, trash: settingsService.loadSettings().general.deleteProtection.enabled })
      } catch (error) {
        if (!(error instanceof FileStoreError && error.status === 404)) throw error
      }
      removeBookRow(row.id)
      return true
    })
  },

  /** Link an account book to a profile; account books are shared like the file store they live in. */
  linkProfile(profileId: number, bookId: number, owner: string) {
    const row = requireOwn(bookId, owner)
    if (row.kind !== 'account') throw new LorebookError('계정 로어북만 프로필에 연결할 수 있어.')
    const db = getUserSettingsDb()
    const profile = db.prepare('SELECT lorebook_ids FROM llm_chat_profiles WHERE id = ?').get(profileId) as { lorebook_ids: string | null } | undefined
    if (!profile) throw new LorebookError('프로필을 찾을 수 없어.', 404)
    const ids = normalizeLorebookIds(profile.lorebook_ids)
    if (ids.includes(bookId)) return ids
    if (ids.length >= PROFILE_MAX_LOREBOOKS) throw new LorebookError(`프로필에는 로어북을 ${PROFILE_MAX_LOREBOOKS}개까지 연결할 수 있어.`)
    const next = [...ids, bookId]
    db.prepare('UPDATE llm_chat_profiles SET lorebook_ids = ? WHERE id = ?').run(JSON.stringify(next), profileId)
    return next
  },

  unlinkProfile(profileId: number, bookId: number, owner: string) {
    requireOwn(bookId, owner)
    const db = getUserSettingsDb()
    const profile = db.prepare('SELECT lorebook_ids FROM llm_chat_profiles WHERE id = ?').get(profileId) as { lorebook_ids: string | null } | undefined
    if (!profile) throw new LorebookError('프로필을 찾을 수 없어.', 404)
    const next = normalizeLorebookIds(profile.lorebook_ids).filter((id) => id !== bookId)
    db.prepare('UPDATE llm_chat_profiles SET lorebook_ids = ? WHERE id = ?').run(JSON.stringify(next), profileId)
    return next
  },

  /** Account books linked to this chat only. */
  threadLinks(threadId: number) {
    const row = getUserSettingsDb().prepare('SELECT lorebook_ids FROM codex_chat_threads WHERE id = ?').get(threadId) as { lorebook_ids: string | null } | undefined
    return normalizeLorebookIds(row?.lorebook_ids ?? null)
  },

  /** Replace the chat's linked account books (any account's: they are shared). */
  setThreadLinks(threadId: number, value: unknown) {
    const db = getUserSettingsDb()
    if (!db.prepare('SELECT 1 FROM codex_chat_threads WHERE id = ?').get(threadId)) throw new LorebookError('채팅을 찾을 수 없어.', 404)
    const ids = normalizeLorebookIds(value)
    if (ids.length > 0) {
      const found = db.prepare(`SELECT id FROM chat_lorebooks WHERE kind = 'account' AND id IN (${ids.map(() => '?').join(', ')})`).all(...ids)
      if (found.length !== ids.length) throw new LorebookError('이 채팅에는 계정 로어북만 연결할 수 있어.')
    }
    // An unlinked record book stops being one: save_lore goes back to the chat's own book.
    db.prepare('UPDATE codex_chat_threads SET lorebook_ids = ?, lore_record_book_id = CASE WHEN lore_record_book_id IN (SELECT value FROM json_each(?)) THEN lore_record_book_id END WHERE id = ?')
      .run(ids.length ? JSON.stringify(ids) : null, JSON.stringify(ids), threadId)
    return ids
  },

  /**
   * The linked account book save_lore writes to in this chat, or null for the chat's own book. A choice no longer
   * linked counts as null.
   */
  recordBookId(threadId: number): number | null {
    const row = getUserSettingsDb().prepare('SELECT lorebook_ids, lore_record_book_id FROM codex_chat_threads WHERE id = ?').get(threadId) as { lorebook_ids: string | null; lore_record_book_id: number | null } | undefined
    const id = row?.lore_record_book_id ?? null
    return id !== null && normalizeLorebookIds(row?.lorebook_ids ?? null).includes(id) ? id : null
  },

  /** Choose the record book: one of the account books linked to this chat, or null for the chat's own book. */
  setRecordBook(threadId: number, value: unknown): number | null {
    const id = value === null ? null : Number(value)
    if (id !== null && !OwnedLorebookStore.threadLinks(threadId).includes(id)) throw new LorebookError('이 채팅에 연결한 계정 로어북만 기록할 곳으로 정할 수 있어.')
    getUserSettingsDb().prepare('UPDATE codex_chat_threads SET lore_record_book_id = ? WHERE id = ?').run(id, threadId)
    return id
  },

  /** The book save_lore writes to: the chosen account book, else the chat's own book (null until its first entry). */
  recordBook(threadId: number): OwnedLorebook | null {
    const id = OwnedLorebookStore.recordBookId(threadId)
    if (id === null) return OwnedLorebookStore.chatBookOf(threadId)
    const owner = threadOwner(threadId)
    return owner ? OwnedLorebookStore.find(id, owner) : null
  },

  /** Replace the record book's entries (the chat's own book comes into being with its first entry). */
  saveRecordBook(threadId: number, value: unknown): OwnedLorebook | null {
    const id = OwnedLorebookStore.recordBookId(threadId)
    const owner = id === null ? null : threadOwner(threadId)
    return id !== null && owner ? OwnedLorebookStore.update(id, owner, { entries: value }) : OwnedLorebookStore.saveChatBook(threadId, value)
  },

  /** A new empty account book, linked to this chat and made its record book. */
  createForThread(threadId: number, name: unknown): OwnedLorebook {
    return withFileStoreWrites(() => {
      const owner = threadOwner(threadId)
      if (!owner) throw new LorebookError('채팅을 찾을 수 없어.', 404)
      const links = OwnedLorebookStore.threadLinks(threadId)
      if (links.length >= PROFILE_MAX_LOREBOOKS) throw new LorebookError(`채팅에는 로어북을 ${PROFILE_MAX_LOREBOOKS}개까지 연결할 수 있어.`)
      const book = OwnedLorebookStore.create(owner, { name })
      OwnedLorebookStore.setThreadLinks(threadId, [...links, book.id])
      OwnedLorebookStore.setRecordBook(threadId, book.id)
      return book
    })
  },

  /** The chat's own book, or null while it has had no entries. */
  chatBookOf(threadId: number): OwnedLorebook | null {
    const row = chatBookRow(threadId)
    return row ? toOwned(refreshIfStale(row)) : null
  },

  chatBookReadOnly(threadId: number): OwnedLorebook | null {
    const row = chatBookRow(threadId)
    return row ? readOnlyBook(row) : null
  },

  /** Replace the chat book's entries; the book (and its folder) comes into being with its first entry. */
  saveChatBook(threadId: number, value: unknown, revision?: string): OwnedLorebook | null {
    // Refresh file sources before the checked transaction, as for account-book saves.
    OwnedLorebookStore.chatBookOf(threadId)
    const result = withFileStoreWrites(() => {
      const row = chatBookRow(threadId)
      if (row && sourceChanged(row)) return undefined
      const current = row ? toOwned(row) : null
      if (revision !== undefined && revision !== (current?.revision ?? 'absent')) throw new ChatRevisionConflict(current)
      if (row) return OwnedLorebookStore.update(row.id, row.owner_key as string, { entries: value }, revision)
      const entries = normalizeLorebook(value)
      if (entries.length === 0) return null
      assertEntryFiles(entries)
      return toOwned(createChatBook(threadId, entries))
    })
    if (result === undefined) throw new ChatRevisionConflict(OwnedLorebookStore.chatBookOf(threadId))
    return result
  },

  /** Copy a branch's entries and linked files into its own book folder. */
  copyChatBookEntries(source: OwnedLorebook, threadId: number, entries: ChatLoreEntry[]): OwnedLorebook {
    if (entries.every(entry => !entry.file && !entry.fileId)) return OwnedLorebookStore.saveChatBook(threadId, entries)!
    const owner = (getUserSettingsDb().prepare('SELECT owner_key FROM chat_lorebooks WHERE id = ?').get(source.id) as { owner_key: string }).owner_key
    const target = OwnedLorebookStore.saveChatBook(threadId, entries.map((entry) => ({ ...entry, file: null, fileId: null })))!
    const links = new Map<string, { file: string; fileId: string }>()
    const next = entries.map((entry) => {
      if (!entry.file) return entry
      const existing = links.get(entry.file)
      if (existing) return { ...entry, ...existing }
      const file = loreEntryFile({ owner, folderId: source.folderId }, entry)
      if (!file) return { ...entry, fileId: null }
      const parts = entry.file.split('/')
      let folderId = target.folderId
      for (const part of parts.slice(0, -1)) folderId = FileStoreService.ensureFolder(owner, folderId, part).id
      const copied = FileStoreService.copyFile(owner, file.id, folderId, file.name, { silent: true })
      const link = { file: entry.file, fileId: copied.id }
      links.set(entry.file, link)
      return { ...entry, ...link }
    })
    return OwnedLorebookStore.saveChatBook(threadId, next)!
  },

  /** Append entries to the chat book (created when missing); entries whose id the book already has are skipped. */
  addChatBookEntries(threadId: number, value: unknown): OwnedLorebook | null {
    const added = normalizeLorebook(value)
    const current = OwnedLorebookStore.chatBookOf(threadId)
    const have = new Set(current?.entries.map((entry) => entry.id) ?? [])
    const fresh = added.filter((entry) => !have.has(entry.id))
    if (fresh.length === 0) return current
    return OwnedLorebookStore.saveChatBook(threadId, [...(current?.entries ?? []), ...fresh])
  },

  /**
   * Keep a chat's book as an account book: its folder moves from 로어북/채팅/ to 로어북/ (a name taken in either place
   * gets a ` (2)`-style suffix) and the book stops belonging to the chat. `link`: the chat keeps using it, as an
   * account book linked to this chat (refused before anything moves when the chat already links the most it can).
   */
  previewKeepChatBook(threadId: number) {
    const row = chatBookRow(threadId)
    if (!row) throw new LorebookError('이 채팅에는 로어북이 없어.', 404)
    const root = FileStoreService.findChild(row.owner_key as string, null, LOREBOOK_ROOT_FOLDER)
    if (root && root.kind !== 'folder') throw new FileStoreError(`같은 이름의 항목이 있어: ${LOREBOOK_ROOT_FOLDER}`, 409)
    return keepBookName(threadId, row, root?.id ?? null)
  },

  keepChatBook(threadId: number, options: { link?: boolean } = {}): OwnedLorebook {
    const found = chatBookRow(threadId)
    if (!found) throw new LorebookError('이 채팅에는 로어북이 없어.', 404)
    const links = OwnedLorebookStore.threadLinks(threadId)
    if (options.link && links.length >= PROFILE_MAX_LOREBOOKS) throw new LorebookError(`채팅에는 로어북을 ${PROFILE_MAX_LOREBOOKS}개까지 연결할 수 있어.`)
    const row = refreshIfStale(found)
    const owner = row.owner_key as string
    const folderId = row.folder_id as string
    const db = getUserSettingsDb()
    return withFileStoreWrites(() => {
      const root = lorebookRoot(owner)
      const name = keepBookName(threadId, row, root.id)
      if (name !== row.name) FileStoreService.rename(owner, folderId, name)
      FileStoreService.move(owner, [folderId], root.id)
      db.prepare("UPDATE chat_lorebooks SET kind = 'account', thread_id = NULL, name = ?, updated_date = CURRENT_TIMESTAMP WHERE id = ?").run(name, row.id)
      if (options.link) {
        // The chat's own book was where save_lore wrote; the kept book takes that over.
        const recorded = OwnedLorebookStore.recordBookId(threadId) === null
        OwnedLorebookStore.setThreadLinks(threadId, [...links, row.id])
        if (recorded) OwnedLorebookStore.setRecordBook(threadId, row.id)
      }
      return toOwned(rowById(row.id) as LorebookRow)
    })
  },

  /**
   * A chat was deleted: its book goes too (folder and files, into the file-store trash while delete protection is on).
   * Run after the chat's messages are gone, since a file a message attaches cannot be deleted. A folder that still
   * cannot be deleted (a file another chat attaches) stays in the file store; the book row goes either way, so no book
   * is left pointing at a deleted chat.
   */
  threadDeleted(threadId: number) {
    const row = chatBookRow(threadId)
    if (!row) return false
    try {
      FileStoreService.deleteTree(row.owner_key as string, row.folder_id as string, { silent: true, trash: settingsService.loadSettings().general.deleteProtection.enabled })
    } catch (error) {
      if (!(error instanceof FileStoreError) || (error.status !== 404 && error.status !== 409)) throw error
      if (error.status === 409) {
        console.warn(`[lorebook] Chat ${threadId}: the folder of its book stays in the file store:`, error instanceof Error ? error.message : error)
      }
    }
    removeBookRow(row.id)
    return true
  },
}

// ---- Linked files ---------------------------------------------------------------------------------------------

/** Where a book's files are: the owner's file store and the book folder. */
export type LoreFileBook = { owner: string | null; folderId: string | null }

/** The live text file an entry links, inside its book folder; null when it has none, or it is gone or not text. */
export function loreEntryFile(book: LoreFileBook, entry: Pick<ChatLoreEntry, 'file'>): StoredFileEntry | null {
  if (!book.owner || !book.folderId || !entry.file || !isSafeLoreFilePath(entry.file) || !isTextPath(entry.file)) return null
  const found = FileStoreService.resolvePath(book.owner, book.folderId, entry.file)
  return found?.kind === 'file' && isTextPath(found.name) ? found : null
}

/**
 * The start of an entry's linked file as UTF-8 text, at most `maxBytes` (cut on a whole character; `truncated` when
 * there is more). Null when the entry links none, or the file is gone, binary or not UTF-8.
 */
export function readEntryFileText(book: LoreFileBook, entry: Pick<ChatLoreEntry, 'file'>, maxBytes: number): LoreFileText | null {
  const file = loreEntryFile(book, entry)
  if (!file) return null
  try {
    const handle = fs.openSync(storedFilePath(book.owner as string, file.id), 'r')
    let data: Buffer
    let truncated: boolean
    try {
      const size = fs.fstatSync(handle).size
      const buffer = Buffer.alloc(Math.min(size, Math.max(0, maxBytes)))
      const read = fs.readSync(handle, buffer, 0, buffer.length, 0)
      truncated = read < size
      let length = read
      if (truncated) {
        // Back off to the start of a character that did not fit whole.
        let start = read - 1
        while (start >= 0 && (buffer[start] & 0xc0) === 0x80) start--
        if (start >= 0) {
          const byte = buffer[start]
          const width = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4
          if (start + width > read) length = start
        }
      }
      data = buffer.subarray(0, length)
    } finally {
      fs.closeSync(handle)
    }
    if (data.includes(0)) return null
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data).replace(/^﻿/, '')
    return { name: path.posix.basename(entry.file as string), text, truncated }
  } catch {
    return null
  }
}

// ---- Migration ------------------------------------------------------------------------------------------------

type PinnedMemory = { id: string; text: string }

/** The old pinned memories (a JSON list of `{ id, text }`, from the chat row or an old export); blanks dropped. */
export function parsePinnedMemories(value: string | null | undefined, mode: 'import' | 'migration' = 'import'): PinnedMemory[] {
  let parsed: unknown
  try { parsed = JSON.parse(value ?? '[]') } catch { parsed = null }
  const list = Array.isArray(parsed) ? parsed : []
  const items = list.flatMap((item) => (item && typeof item.id === 'string' && typeof item.text === 'string' && item.text.trim()
    ? [{ id: item.id as string, text: item.text as string }] : []))
  if (mode === 'migration' && (!Array.isArray(parsed) || items.length !== list.length)) throw new Error('Unrecognized pinned memory data; original retained')
  return items
}

/** Pinned memories as "always on" chat book entries: the title is the first 20 characters, the id keeps the memory's. */
export function pinnedMemoryEntries(items: PinnedMemory[]) {
  return items.map((item, index) => ({
    id: `memory-${item.id}`.slice(0, 80),
    title: item.text.trim().slice(0, 20),
    keys: [],
    content: item.text,
    constant: true,
    enabled: true,
    order: index,
  }))
}

/**
 * Pinned memories (codex_chat_threads.memories) become "always on" entries of each chat's book, then the column is
 * cleared for that chat. Per chat and idempotent: a chat whose memories are NULL is done, and an entry already moved
 * (same id) is not added twice if a start was cut short between the two steps.
 */
export function migratePinnedMemoriesToChatBooks(db: Database.Database) {
  let live: Database.Database
  try { live = getUserSettingsDb() } catch { return }
  // Only the live database: the file store and the cache must be the same database.
  if (live !== db) return
  ensureFileStoreSchema(db)
  const rows = db.prepare('SELECT id FROM codex_chat_threads WHERE memories IS NOT NULL').all() as Array<{ id: number }>
  const current = db.prepare('SELECT memories FROM codex_chat_threads WHERE id = ?').pluck()
  let moved = 0
  for (const row of rows) {
    try {
      moved += withFileStoreWrites(() => {
        const raw = current.get(row.id) as string | null | undefined
        if (raw == null) return 0
        const items = parsePinnedMemories(raw, 'migration')
        if (items.length) {
          const entries = pinnedMemoryEntries(items)
          const book = OwnedLorebookStore.addChatBookEntries(row.id, entries)
          const saved = new Map(book?.entries.map(entry => [entry.id, entry.content]))
          if (entries.some(entry => saved.get(entry.id) !== entry.content.trim())) throw new Error('Pinned memory contents differ; original retained')
        }
        db.prepare('UPDATE codex_chat_threads SET memories = NULL WHERE id = ?').run(row.id)
        return items.length
      })
    } catch (error) {
      console.warn(`[lorebook] Pinned memories of chat ${row.id} stay for the next start:`, error instanceof Error ? error.message : error)
    }
  }
  if (moved > 0) console.log(`  ✅ Moved ${moved} pinned memories into chat lorebooks`)
}

import { DOCUMENT_EXTENSIONS } from '../fileDocumentExtraction'
import path from 'path'
import { LINKABLE_IMAGE_EXTENSIONS, type FileWriteSource, type StoredFileEntry } from '@conai/shared'
import { getUserSettingsDb } from '../../database/userSettingsDb'
import { retryFileSearchIndex, searchStoredFiles } from '../fileStoreSearch'
import { FileStoreError, FileStoreService, MAX_TEXT_DOCUMENT_BYTES, TEXT_EXTENSIONS, applyTextEdits, fileOwnerKey, type TextEdit } from '../fileStoreService'
import { LOREBOOK_ROOT_FOLDER } from './chatLorebookFiles'
import { BoardCallRooms } from '../posts/boardCallRooms'

/**
 * Linked files: shared folders and files (text, PDF, XLSX, images) that a chat (`codex_chat_threads.linked_files`)
 * or a profile (`llm_chat_profiles.linked_files`) hands its characters. A request carries only a short index of them
 * (names and counts, never contents) beside the lore index; the characters search, open, look at images and — where
 * the link allows writing — write and edit them with the linked_* tools, which never leave the linked places. Lorebook
 * folders cannot be linked: writing there would skip the lore proposal flow.
 */

export type LinkedFileLink = { id: string; write: boolean }

/** One linked folder or file as a request sees it: the name the index and the tools use, and where it is. */
export type LinkedPlace = { label: string; entry: StoredFileEntry; write: boolean; via: 'thread' | 'profile'; owner: string }

export const MAX_LINKED_FILES = 20
/** Folders and files one index line names; the rest are counted. */
const INDEX_NAMES = 8
const fileNames = new Intl.Collator(undefined, { numeric: true })
/** The whole index; over it, the longest lines fall back to their item count. */
export const LINKED_INDEX_MAX_TOKENS = 800
const READ_CHUNK_BYTES = 16_000

export const LINKED_TOOLS = {
  list: 'linked_list',
  search: 'linked_search',
  read: 'linked_read',
  view: 'linked_view',
  write: 'linked_write',
  edit: 'linked_edit',
} as const
export const LINKED_TOOL_NAMES: readonly string[] = Object.values(LINKED_TOOLS)

export class LinkedFileError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

export function normalizeLinkedFiles(value: unknown): LinkedFileLink[] {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return [] }
  }
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const links: LinkedFileLink[] = []
  for (const item of value) {
    const record = item && typeof item === 'object' ? item as { id?: unknown; write?: unknown } : null
    const id = typeof item === 'string' ? item : record?.id
    if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || seen.has(id)) continue
    seen.add(id)
    links.push({ id, write: record?.write === true })
  }
  return links.slice(0, MAX_LINKED_FILES)
}

function entryOf(owner: string, id: string): StoredFileEntry | null {
  try { return FileStoreService.get(owner, id) } catch { return null }
}

const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(LINKABLE_IMAGE_EXTENSIONS)

function isImageName(name: string) {
  return IMAGE_EXTENSIONS.has(path.extname(name).toLowerCase())
}

/** The files a link may name: text, PDF/XLSX documents and images. Folders are always linkable. */
function isLinkableName(name: string) {
  const extension = path.extname(name).toLowerCase()
  return TEXT_EXTENSIONS.has(extension) || DOCUMENT_EXTENSIONS.has(extension) || IMAGE_EXTENSIONS.has(extension)
}

/** Whether the entry is the owner's lorebook folder or inside it. */
export function isInsideLorebooks(owner: string, id: string) {
  const root = FileStoreService.findChild(owner, null, LOREBOOK_ROOT_FOLDER)
  if (root?.kind === 'folder' && (id === root.id || FileStoreService.relativePath(owner, root.id, id) !== null)) return true
  // Legacy roots may have been renamed on shared-store migration. Registered book IDs remain authoritative.
  return Boolean(getUserSettingsDb().prepare(`WITH RECURSIVE parents(id,parent_id,depth) AS (
    SELECT id,parent_id,0 FROM stored_file_entries WHERE id=? AND deleted_at IS NULL
    UNION ALL SELECT e.id,e.parent_id,p.depth+1 FROM stored_file_entries e JOIN parents p ON e.id=p.parent_id WHERE p.depth<64
  ) SELECT 1 FROM parents JOIN chat_lorebooks b ON b.folder_id=parents.id LIMIT 1`).get(id))
}

/**
 * Links the owner may save: live shared folders and text files, none in the lorebooks. `kept` (the links saved
 * before) pass as they are, so editing other profile settings preserves saved links.
 */
export function assertLinkedFiles(owner: string, links: LinkedFileLink[], kept: LinkedFileLink[] = []) {
  for (const link of links) {
    if (kept.some((item) => item.id === link.id)) continue
    const entry = entryOf(owner, link.id)
    if (!entry) throw new LinkedFileError('연결할 파일이나 폴더를 찾을 수 없어.', 404)
    if (entry.kind === 'file' && !isLinkableName(entry.name)) throw new LinkedFileError(`텍스트·이미지·PDF·XLSX 파일만 연결할 수 있어: ${entry.name}`)
    if (isInsideLorebooks(owner, entry.id)) throw new LinkedFileError('로어북 폴더는 연결할 수 없어. 로어북은 로어북 칸에서 연결해줘.')
  }
  return links
}

type ThreadRef = { id: number; account_id: number | null }

function threadRow(threadId: number) {
  return getUserSettingsDb().prepare('SELECT id, account_id, linked_files FROM codex_chat_threads WHERE id = ?').get(threadId) as (ThreadRef & { linked_files: string | null }) | undefined
}

export const LinkedFileStore = {
  /** The folders and files linked to this chat. */
  threadLinks(threadId: number): LinkedFileLink[] {
    return normalizeLinkedFiles(threadRow(threadId)?.linked_files ?? null)
  },

  /** Replace the chat's links; each must be a folder or text file of the chat owner (links kept as they were pass). */
  setThreadLinks(threadId: number, value: unknown): LinkedFileLink[] {
    const row = threadRow(threadId)
    if (!row) throw new LinkedFileError('채팅을 찾을 수 없어.', 404)
    const links = assertLinkedFiles(fileOwnerKey(row.account_id), normalizeLinkedFiles(value), normalizeLinkedFiles(row.linked_files))
    getUserSettingsDb().prepare('UPDATE codex_chat_threads SET linked_files = ? WHERE id = ?').run(links.length ? JSON.stringify(links) : null, threadId)
    return links
  },
}

function fold(value: string) {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
}

/**
 * The places one request may use, in index order: the chat's links, then the profile's (a room: the room's, then the
 * speaking member's). Shared files are available through explicit links; a link that is gone or has moved into
 * the lorebooks is skipped. Names that collide get a ` (2)` suffix.
 */
export function placesForRequest({ thread, profile }: { thread: ThreadRef | null; profile: { linkedFiles?: LinkedFileLink[] } | null }): LinkedPlace[] {
  if (!thread) return []
  const owner = fileOwnerKey(thread.account_id ?? null)
  // A board call reads other people's text, so it opens only what its profile designates, not links its room has.
  const links = [
    ...(BoardCallRooms.active(thread.id) ? [] : LinkedFileStore.threadLinks(thread.id)).map((link) => ({ ...link, via: 'thread' as const })),
    ...(profile?.linkedFiles ?? []).map((link) => ({ ...link, via: 'profile' as const })),
  ]
  const places: LinkedPlace[] = []
  const taken = new Set<string>()
  for (const link of links) {
    if (places.some((place) => place.entry.id === link.id)) continue
    const entry = entryOf(owner, link.id)
    if (!entry || (entry.kind === 'file' && !isLinkableName(entry.name)) || isInsideLorebooks(owner, entry.id)) continue
    // Brackets and slashes would break `[label]/path`.
    const base = entry.name.replace(/[[\]/]/g, ' ').replace(/\s+/g, ' ').trim() || entry.id.slice(0, 8)
    let label = base
    for (let n = 2; taken.has(fold(label)); n++) label = `${base} (${n})`
    taken.add(fold(label))
    places.push({ label, entry, write: link.write, via: link.via, owner })
  }
  return places
}

/** Folders first, then files; files by name from the end, so dated notes show their newest first. */
function childrenOf(place: LinkedPlace) {
  const folders: Pick<StoredFileEntry, 'id' | 'name' | 'kind'>[] = []
  const files: string[] = []
  let total = 0
  for (const child of FileStoreService.childNames(place.owner, place.entry.id)) {
    total++
    if (child.kind === 'folder') {
      if (folders.length < INDEX_NAMES) folders.push(child)
      continue
    }
    // Numeric order differs from the store's name order. Keep only the highest names seen so far.
    let at = files.length
    while (at > 0 && fileNames.compare(child.name, files[at - 1]) > 0) at--
    if (at < INDEX_NAMES) {
      files.splice(at, 0, child.name)
      if (files.length > INDEX_NAMES) files.pop()
    }
  }
  return { folders, files, total }
}

function mode(place: LinkedPlace) {
  return place.write ? 'write' : 'read'
}

/**
 * `## Linked files`: one line per place (`[label] write · sub/(12) · newest.md · … · +N more`, a file as `[label] read · file`),
 * then how to open them. Names only, so it changes when files come or go, not when one is edited. Over
 * LINKED_INDEX_MAX_TOKENS the longest lines fall back to their item count. '' without places.
 */
export function buildLinkedIndex(places: LinkedPlace[], estimate: (text: string) => number) {
  if (places.length === 0) return ''
  const contents = places.map((place) => place.entry.kind === 'folder' ? childrenOf(place) : null)
  const counts = FileStoreService.childCounts(contents.flatMap((children) => children?.folders ?? []))
  const lines = places.map((place, index) => {
    const children = contents[index]
    if (!children) {
      const line = `[${place.label}] ${mode(place)} · file`
      return { full: line, short: line }
    }
    const { folders, files, total } = children
    if (total === 0) {
      const line = `[${place.label}] ${mode(place)} · empty`
      return { full: line, short: line }
    }
    const names = [
      ...folders.map((folder) => `${folder.name}/(${counts.get(folder.id)})`),
      ...files,
    ]
    const more = total - names.length
    return {
      full: `[${place.label}] ${mode(place)} · ${names.join(' · ')}${more > 0 ? ` · +${more} more` : ''}`,
      short: `[${place.label}] ${mode(place)} · ${total} items`,
    }
  })
  const writable = places.some((place) => place.write)
  const footer = `(Names only, not contents. Find and open them with ${LINKED_TOOLS.search}, ${LINKED_TOOLS.list} and ${LINKED_TOOLS.read}; look at images with ${LINKED_TOOLS.view}. Paths are [name]/sub/path.${writable ? ` In places marked write, write and edit with ${LINKED_TOOLS.write} and ${LINKED_TOOLS.edit}.` : ''})`
  const shown = lines.map((line) => line.full)
  const text = () => ['## Linked files', ...shown, footer].join('\n')
  const order = lines.map((_, index) => index).filter((index) => lines[index].full !== lines[index].short)
    .sort((a, b) => lines[b].full.length - lines[a].full.length)
  for (const index of order) {
    if (estimate(text()) <= LINKED_INDEX_MAX_TOKENS) break
    shown[index] = lines[index].short
  }
  return text()
}

// ---- Paths --------------------------------------------------------------------------------------------------

type ResolvedPath = { place: LinkedPlace; segments: string[]; display: string }

/** `[label]/sub/file.md` (brackets optional) as its place and the path inside it. Never above the place. */
export function splitLinkedPath(places: LinkedPlace[], value: string): ResolvedPath {
  const text = value.normalize('NFC').trim().replace(/\\/g, '/')
  const bracket = /^\[([^\]]+)\]\/?(.*)$/s.exec(text)
  const slash = text.indexOf('/')
  const label = bracket ? bracket[1] : slash < 0 ? text : text.slice(0, slash)
  const rest = bracket ? bracket[2] : slash < 0 ? '' : text.slice(slash + 1)
  const place = places.find((item) => fold(item.label) === fold(label)) ?? places.find((item) => fold(item.entry.name) === fold(label))
  if (!place) throw new LinkedFileError(`Linked place not found: "${label}". Linked: ${places.map((item) => `[${item.label}]`).join(', ') || '(none)'}. Paths start with the name in brackets, e.g. [${places[0]?.label ?? '이름'}]/file.md.`, 404)
  const segments = rest.split('/').map((segment) => segment.trim()).filter(Boolean)
  if (segments.some((segment) => segment === '.' || segment === '..')) throw new LinkedFileError('Paths cannot go above a linked place (no "." or "..").')
  if (place.entry.kind === 'file' && segments.length > 0) throw new LinkedFileError(`[${place.label}] is a single linked file; use the path [${place.label}] alone.`)
  return { place, segments, display: [`[${place.label}]`, ...segments].join('/') }
}

function resolveEntry(resolved: ResolvedPath): StoredFileEntry | null {
  const { place, segments } = resolved
  if (segments.length === 0) return entryOf(place.owner, place.entry.id)
  return FileStoreService.resolvePath(place.owner, place.entry.id, segments.join('/'))
}

/** The display path of an entry inside a place, or null when it is not inside it. */
function pathInPlace(place: LinkedPlace, entry: StoredFileEntry) {
  if (entry.id === place.entry.id) return `[${place.label}]`
  const relative = place.entry.kind === 'folder' ? FileStoreService.relativePath(place.owner, place.entry.id, entry.id) : null
  return relative === null ? null : `[${place.label}]/${relative}`
}

function sizeLabel(bytes: number) {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function requireWritable(place: LinkedPlace) {
  if (!place.write) throw new LinkedFileError(`[${place.label}] is linked read-only. Ask the user to allow writing there, or write somewhere marked write.`, 403)
  if (isInsideLorebooks(place.owner, place.entry.id)) throw new LinkedFileError('Lorebook folders are not written through linked files; use save_lore.', 403)
}

// ---- Tool operations ---------------------------------------------------------------------------------------

/** No path: every place. A folder path: its folders (with item counts) and files (size, last change). */
export function listLinked(places: LinkedPlace[], value?: string) {
  if (!value?.trim()) {
    if (places.length === 0) return '(No linked files.)'
    const counts = FileStoreService.childCounts(places.map((place) => place.entry))
    return places.map((place) => {
      if (place.entry.kind === 'file') return `[${place.label}] ${mode(place)} · file · ${sizeLabel(place.entry.size)}`
      return `[${place.label}] ${mode(place)} · folder · ${counts.get(place.entry.id)} items`
    }).join('\n')
  }
  const resolved = splitLinkedPath(places, value)
  const entry = resolveEntry(resolved)
  if (!entry) throw new LinkedFileError(`Not found: ${resolved.display}`, 404)
  if (entry.kind === 'file') return `${resolved.display} · file · ${sizeLabel(entry.size)} · ${entry.updatedAt.slice(0, 16).replace('T', ' ')}`
  const listing = FileStoreService.list(resolved.place.owner, entry.id, 0, 200)
  if (listing.total === 0) return `${resolved.display}/ (empty)`
  const counts = FileStoreService.childCounts(listing.entries)
  const lines = listing.entries.map((child) => child.kind === 'folder'
    ? `${child.name}/ (${counts.get(child.id)})`
    : `${child.name} · ${sizeLabel(child.size)} · ${child.updatedAt.slice(0, 16).replace('T', ' ')}`)
  return [`${resolved.display}/`, ...lines, ...(listing.total > listing.entries.length ? [`(+${listing.total - listing.entries.length} more)`] : [])].join('\n')
}

/** Files and folders inside the linked places whose name or text holds every word (see searchStoredFiles). */
export async function searchLinked(places: LinkedPlace[], query: string, limit = 20, signal?: AbortSignal) {
  if (places.length === 0) return '(No linked files.)'
  const owner = places[0].owner
  // Searched inside the links only: a store-wide top list would push hits in the linked places out of it.
  const result = await searchStoredFiles(owner, query, 200, places.map((place) => place.entry.id), { semantic: true, signal })
  const hits = result.hits.flatMap((hit) => {
    for (const place of places) {
      const at = pathInPlace(place, hit.entry)
      if (at) return [{ at, hit }]
    }
    return []
  }).slice(0, limit)
  const status = `Search status: ${JSON.stringify(result.search)}\n`
  if (hits.length === 0) return status + `(Nothing matching "${query}" in the linked places.)`
  return status + hits.map(({ at, hit }) => `${at}${hit.entry.kind === 'folder' ? '/' : ''}${hit.location ? ` [${hit.location}]` : ''}${hit.read ? `\n  linked_read: ${JSON.stringify({ target: at, ...hit.read })}` : ''}${hit.extractionNote ? ` (${hit.extractionNote})` : ''}${hit.snippet ? `\n  …${hit.snippet.replace(/\s+/g, ' ').trim()}…` : ''}`).join('\n')
}

/** A UTF-8 text chunk of a linked file, as data; `nextOffset` continues. */
export async function readLinked(places: LinkedPlace[], value: string, offset = 0, options: { source?: 'original' | 'extracted'; revision?: string; limit?: number; retry?: boolean; outputLimit?: number } = {}) {
  const resolved = splitLinkedPath(places, value)
  const entry = resolveEntry(resolved)
  if (!entry) throw new LinkedFileError(`Not found: ${resolved.display}`, 404)
  if (entry.kind !== 'file') throw new LinkedFileError(`${resolved.display} is a folder; list it with ${LINKED_TOOLS.list}.`)
  if (isImageName(entry.name)) throw new LinkedFileError(`${resolved.display} is an image; look at it with ${LINKED_TOOLS.view}.`)
  if (options.retry) await retryFileSearchIndex(resolved.place.owner, entry.id)
  const read = await FileStoreService.readText(resolved.place.owner, entry.id, offset, options.limit ?? READ_CHUNK_BYTES, options)
  const asData = (text: string) => text.replace(/^﻿/, '').replace(/\[\/파일\]/g, '[/ 파일]')
  const body = asData(read.text)
  const full = [
    ...(read.extracted ? [`Extracted document (${read.extractionState}); offsets count bytes of the extracted UTF-8 text.`, ...(read.note ? [read.note] : [])] : []),
    `[파일 ${resolved.display}]`,
    body,
    '[/파일]',
    ...(read.nextOffset !== null ? [`(Read up to byte ${read.nextOffset} of ${read.size}. To continue: ${LINKED_TOOLS.read}(target=${JSON.stringify(resolved.display)}, offset=${read.nextOffset}, source=${read.extracted ? 'extracted' : 'original'}${read.revision ? `, revision=${JSON.stringify(read.revision)}` : ''}))`] : []),
  ].join('\n')
  if (options.outputLimit === undefined || full.length <= options.outputLimit) return full
  // A long path may fill a small profile's budget by itself. Keep the source and revision for a safe continuation.
  const source = read.extracted ? 'extracted' : 'original'
  const compact = (text: string, next: number | null) => `[파일 ${read.extractionState ?? source}]\n${text}\n[/파일]`
    + (next === null ? '' : `\n(Same target, offset=${next}, source=${source}, revision=${JSON.stringify(read.revision)})`)
  const short = compact(body, read.nextOffset)
  if (short.length <= options.outputLimit) return short
  // Extracted revisions include the filename. Count only retained file bytes, before escaping data delimiters.
  let end = read.text.length - (short.length - options.outputLimit)
  if (end < 2) throw new LinkedFileError('The file metadata exceeds the chat tool output limit.')
  if (/[\uD800-\uDBFF]/.test(read.text[end - 1])) end--
  const next = (read.nextOffset ?? read.size) - Buffer.byteLength(read.text.slice(end))
  return compact(asData(read.text.slice(0, end)), next)
}

export type LinkedImage = { display: string; id: string; filePath: string } | { display: string; error: string }

/** The image files the paths name inside the linked places, each ready to show (linked_view) or the reason it cannot be. */
export function linkedImages(places: LinkedPlace[], values: string[]): LinkedImage[] {
  return values.map((value) => {
    try {
      const resolved = splitLinkedPath(places, value)
      const entry = resolveEntry(resolved)
      if (!entry) throw new LinkedFileError(`Not found: ${resolved.display}`, 404)
      if (entry.kind !== 'file') throw new LinkedFileError(`${resolved.display} is a folder; list it with ${LINKED_TOOLS.list}.`)
      if (!isImageName(entry.name)) throw new LinkedFileError(`${resolved.display} is not an image (${LINKABLE_IMAGE_EXTENSIONS.join(' ')}); open text and documents with ${LINKED_TOOLS.read}.`)
      return { display: resolved.display, id: entry.id, filePath: FileStoreService.resolveFile(resolved.place.owner, entry.id).filePath }
    } catch (error) {
      return { display: value, error: error instanceof Error ? error.message : 'unavailable' }
    }
  })
}

/** A new text document (folders on the way are made), or a whole file replaced with `overwrite`. */
export function writeLinked(places: LinkedPlace[], value: string, text: string, overwrite = false, source: FileWriteSource | null = null) {
  const resolved = splitLinkedPath(places, value)
  const { place, segments } = resolved
  requireWritable(place)
  if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_DOCUMENT_BYTES) throw new LinkedFileError('A document can be 2 MB at most.', 413)
  if (place.entry.kind === 'file') {
    if (!overwrite) throw new LinkedFileError(`[${place.label}] already exists; set overwrite to replace it, or change part of it with ${LINKED_TOOLS.edit}.`, 409)
    const saved = FileStoreService.updateText(place.owner, place.entry.id, text, { source })
    return `Wrote ${resolved.display} (${sizeLabel(saved.size)}).`
  }
  if (segments.length === 0) throw new LinkedFileError(`Give a file name inside [${place.label}], e.g. [${place.label}]/notes.md.`)
  let parentId = place.entry.id
  for (const folder of segments.slice(0, -1)) parentId = FileStoreService.ensureFolder(place.owner, parentId, folder).id
  try {
    const saved = FileStoreService.writeText(place.owner, parentId, segments[segments.length - 1], text, { create: !overwrite, source })
    return `Wrote ${resolved.display} (${sizeLabel(saved.size)}).`
  } catch (error) {
    if (error instanceof FileStoreError && error.status === 409 && !overwrite) {
      throw new LinkedFileError(`${resolved.display} already exists; set overwrite to replace it, or change part of it with ${LINKED_TOOLS.edit}.`, 409)
    }
    throw error
  }
}

/** Add to the end of a linked text file, or replace exact text in it (nothing is saved when one edit fails). */
export function editLinked(places: LinkedPlace[], value: string, change: { append?: string; edits?: TextEdit[] }, source: FileWriteSource | null = null) {
  if ((change.append === undefined) === (change.edits === undefined)) throw new LinkedFileError('Give either append or edits.')
  const resolved = splitLinkedPath(places, value)
  requireWritable(resolved.place)
  const entry = resolveEntry(resolved)
  if (!entry) throw new LinkedFileError(`Not found: ${resolved.display}. Make it with ${LINKED_TOOLS.write}.`, 404)
  if (entry.kind !== 'file') throw new LinkedFileError(`${resolved.display} is a folder.`)
  let replaced = 0
  const saved = FileStoreService.editText(resolved.place.owner, entry.id, (text) => {
    if (change.append !== undefined) return text + change.append
    const edited = applyTextEdits(text, change.edits!)
    replaced = edited.replaced
    return edited.text
  }, { source })
  return `Edited ${resolved.display} (${sizeLabel(saved.size)}${change.edits ? `, ${replaced} replacement(s)` : ''}).`
}

// ---- The context tab ---------------------------------------------------------------------------------------

export type LinkedFileView = {
  id: string
  name: string
  kind: 'folder' | 'file' | null
  write: boolean
  via: 'thread' | 'profile'
  /** The folder it sits in, from the store root (`/` at the top), and that folder's id (null: the top). */
  path: string | null
  parentId: string | null
  /** Folders: items directly inside; files: bytes. */
  count: number | null
  size: number | null
  /** The profiles (a room: its members) whose links bring it; empty for one linked to the chat only. */
  profiles: Array<{ id: number; name: string }>
  /** Gone from the store, in the lorebooks, or unavailable: the request skips it. */
  missing: boolean
}

function folderPath(owner: string, parentId: string | null) {
  try { return FileStoreService.folderPath(owner, parentId) } catch { return null }
}

/** Describe links for the owner's screens: names, where they are, sizes, and whether a request can use them. */
export function describeLinkedFiles(owner: string, links: LinkedFileLink[], via: 'thread' | 'profile' = 'thread'): LinkedFileView[] {
  const entries = links.map((link) => entryOf(owner, link.id))
  const counts = FileStoreService.childCounts(entries)
  return links.map((link, index) => {
    const entry = entries[index]
    const usable = entry !== null && !(entry.kind === 'file' && !isLinkableName(entry.name)) && !isInsideLorebooks(owner, entry.id)
    return {
      id: link.id,
      name: entry?.name ?? link.id.slice(0, 8),
      kind: entry?.kind ?? null,
      write: link.write,
      via,
      path: entry ? folderPath(owner, entry.parentId) : null,
      parentId: entry?.parentId ?? null,
      count: counts.get(link.id) ?? null,
      size: entry?.kind === 'file' ? entry.size : null,
      profiles: [],
      missing: !usable,
    }
  })
}

/** The context tab: the chat's own links, then the profiles' (each once, naming the profiles that bring it). */
export function threadLinkedFiles(thread: ThreadRef, profiles: Array<{ id: number; name: string; linkedFiles?: LinkedFileLink[] }>) {
  const owner = fileOwnerKey(thread.account_id ?? null)
  const own = describeLinkedFiles(owner, LinkedFileStore.threadLinks(thread.id))
  const fromProfiles = new Map<string, LinkedFileView>()
  for (const profile of profiles) {
    for (const view of describeLinkedFiles(owner, profile.linkedFiles ?? [], 'profile')) {
      // Shared profile links remain usable; omit missing and duplicate links.
      if (view.missing || own.some((item) => item.id === view.id)) continue
      const seen = fromProfiles.get(view.id) ?? view
      seen.profiles.push({ id: profile.id, name: profile.name })
      fromProfiles.set(view.id, seen)
    }
  }
  return [...own, ...fromProfiles.values()]
}

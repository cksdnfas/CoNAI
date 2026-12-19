import type { AudioWorkFilter, AudioWorkSort } from '@/lib/api-audio-workspace'

type Account = number | null | undefined
export interface WorkView {
  filter: AudioWorkFilter
  sort: AudioWorkSort
  search: string
  folderId?: string | null
}
export interface SavedWorkView extends WorkView { name: string; page?: number }
export const initialWorkView: WorkView = { filter: 'all', sort: 'recent', search: '' }
export const workFilters: AudioWorkFilter[] = ['all', 'pending', 'empty', 'selected', 'unselected', 'pending_comments']
export const workSorts: AudioWorkSort[] = ['recent', 'name', 'pending', 'count']

function prefix(account: Account) {
  return `conai:audio:workspace:${account ?? 'bootstrap'}`
}

function read(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}

function readStoredList(key: string): unknown[] {
  try {
    const items = JSON.parse(read(key) ?? '[]')
    return Array.isArray(items) ? items : []
  } catch { return [] }
}

export function writeStored(key: string, value: string) {
  try { localStorage.setItem(key, value); return true } catch { return false }
}

export function readAudioProject(account: Account) {
  return read(`${prefix(account)}:project`) || read('conai:audio:project')
}

export function rememberAudioProject(account: Account, projectId: string) {
  writeStored(`${prefix(account)}:project`, projectId)
}

export function workKeys(account: Account, projectId: string | null) {
  const root = `${prefix(account)}:${projectId}`
  return { recent: `${root}:recent`, views: `${root}:views` }
}

export function readViews(key: string) {
  return readStoredList(key).filter((item): item is SavedWorkView => {
    if (!item || typeof item !== 'object') return false
    const view = item as SavedWorkView
    return typeof view.name === 'string' && typeof view.search === 'string' && view.search.length <= 200
      && (view.page === undefined || (Number.isSafeInteger(view.page) && view.page >= 0))
      && workFilters.includes(view.filter)
      && workSorts.includes(view.sort) && (view.folderId == null || typeof view.folderId === 'string')
  })
}

interface ListeningPosition { groupId: string; candidateId: string | null; seconds: number }
function recent(key: string) {
  return readStoredList(key).filter((item): item is ListeningPosition => {
    if (!item || typeof item !== 'object') return false
    const row = item as ListeningPosition
    return typeof row.groupId === 'string' && (typeof row.candidateId === 'string' || row.candidateId === null)
      && Number.isFinite(row.seconds) && row.seconds >= 0
  }).slice(0, 100)
}

export function lastAudioPosition(key: string, groupId?: string) {
  return recent(key).find((row) => !groupId || row.groupId === groupId)
}

/** One recent take per task. Playback ticks never write storage. */
export function rememberAudioPosition(key: string, position: ListeningPosition) {
  const others = recent(key).filter((row) => row.groupId !== position.groupId)
  writeStored(key, JSON.stringify([position, ...others.slice(0, 99)]))
}

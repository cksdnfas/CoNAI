import type { InfiniteData, Query, QueryClient } from '@tanstack/react-query'
import type { ImageRecord } from '@/types/image'

/** Home feed pages carry `total`; group pages carry `pagination.total`. Both list `images`. */
interface ImageListCachePage {
  images?: ImageRecord[]
  total?: number
  pagination?: { total?: number }
}

/** Gallery lists whose cached pages should drop deleted images in place instead of refetching every page. */
const GALLERY_LIST_QUERY_KEYS = [['home-images'], ['group-images']] as const
const DEPENDENT_ROOTS = new Set([
  'home-images-total', 'groups-hierarchy-all', 'group-detail', 'group-file-counts', 'group-cover-images',
  'prompt-search', 'prompt-statistics', 'prompt-groups', 'prompt-group-statistics', 'prompt-top', 'chat-prompt-item',
])
const isFilterTotal = (query: Query) => query.queryKey[0] === 'group-images' && query.queryKey[3] === 'filter-total'
const isGallery = (query: Query) => GALLERY_LIST_QUERY_KEYS.some(([root]) => query.queryKey[0] === root)

async function refreshDependentQueries(client: QueryClient, restored: boolean) {
  const matches = (query: Query) => DEPENDENT_ROOTS.has(String(query.queryKey[0])) || isFilterTotal(query)
    || (restored && (isGallery(query) || query.queryKey[0] === 'image-detail'))
  // An initial fetch has no data yet: ordinary invalidation would reuse its pre-mutation response.
  await client.cancelQueries({ predicate: query => query.state.fetchStatus !== 'idle' && matches(query) })
  await client.invalidateQueries({ predicate: matches })
}

function withDecrementedTotal<T extends ImageListCachePage>(page: T, removedCount: number): T {
  const next = { ...page }
  if (typeof next.total === 'number') {
    next.total = Math.max(0, next.total - removedCount)
  }
  if (next.pagination && typeof next.pagination.total === 'number') {
    next.pagination = { ...next.pagination, total: Math.max(0, next.pagination.total - removedCount) }
  }
  return next
}

/** Deletion and moving visible items into hidden groups both change the first page's total. */
export function removeImagesFromPages<T extends ImageListCachePage>(data: InfiniteData<T> | undefined, hashes: ReadonlySet<string>) {
  if (!data?.pages) return data
  let removed = 0
  const pages = data.pages.map(page => {
    if (!Array.isArray(page?.images)) return page
    const images = page.images.filter(image => !(typeof image.composite_hash === 'string' && hashes.has(image.composite_hash)))
    if (images.length === page.images.length) return page
    removed += page.images.length - images.length
    return { ...page, images }
  })
  if (!removed) return data
  pages[0] = withDecrementedTotal(pages[0], removed)
  return { ...data, pages }
}

/**
 * Remove deleted images from every cached Home/Group page so open lists (and the viewer
 * sequence they feed) update at once without reloading the whole infinite list, then refresh
 * the counts that depend on them.
 */
async function removeDeletedImagesFromListCaches(queryClient: QueryClient, deletedHashes: ReadonlySet<string>) {
  if (!deletedHashes.size) return

  const inFlight = queryClient.getQueryCache().findAll({ predicate: query =>
    query.state.fetchStatus !== 'idle' && isGallery(query) && !isFilterTotal(query),
  })
  const initial = new Set(inFlight.filter(query => query.state.data === undefined))
  // A page fetched before the delete can otherwise put it back. Restart empty active lists, not every loaded page.
  if (inFlight.length) {
    const pending = new Set(inFlight)
    await queryClient.cancelQueries({ predicate: query => pending.has(query) })
  }

  for (const queryKey of GALLERY_LIST_QUERY_KEYS) {
    queryClient.setQueriesData<InfiniteData<ImageListCachePage>>({ queryKey }, data => removeImagesFromPages(data, deletedHashes))
  }

  await Promise.all([
    ...(initial.size ? [queryClient.refetchQueries({ type: 'active', predicate: query => initial.has(query) })] : []),
    refreshDependentQueries(queryClient, false),
    // A failed detail refetch keeps its old data. Reset all scopes for the removed hashes, not the rest of the library.
    queryClient.resetQueries({ predicate: query =>
      query.queryKey[0] === 'image-detail' && typeof query.queryKey[1] === 'string' && deletedHashes.has(query.queryKey[1]),
    }),
  ])
}

/** Put new ratings (by hash) on the cached Home/Group tiles, so their blur or hiding follows without reloading the lists. */
export async function refreshRatedImageListCaches(queryClient: QueryClient, ratings: Readonly<Record<string, number | null | undefined>>) {
  if (!Object.keys(ratings).length) return
  const isOld = (image: ImageRecord) => typeof image.composite_hash === 'string' && image.composite_hash in ratings && image.rating_score !== ratings[image.composite_hash]
  for (const queryKey of GALLERY_LIST_QUERY_KEYS) {
    queryClient.setQueriesData<InfiniteData<ImageListCachePage>>({ queryKey }, data => data?.pages?.some(page => page?.images?.some(isOld))
      ? { ...data, pages: data.pages.map(page => page?.images?.some(isOld) ? { ...page, images: page.images.map(image => isOld(image) ? { ...image, rating_score: ratings[image.composite_hash as string] } : image) } : page) }
      : data)
  }
  await refreshDependentQueries(queryClient, false)
}

/** The same address as the server's `playbackUrl`, keeping its other parameters (a plugin window's). */
function withPlaybackCopy(image: ImageRecord, hashes: ReadonlySet<string>): ImageRecord {
  if (!image?.composite_hash || !hashes.has(image.composite_hash)) return image
  const [address, query] = image.image_url?.split('?') ?? []
  if (address !== `/api/images/${image.composite_hash}/file` || new URLSearchParams(query).has('variant')) return image
  return { ...image, image_url: `${image.image_url}${query === undefined ? '?' : '&'}variant=optimized` }
}

/** `items.map(update)` that copies the array only once an item really changes. */
function mapChanged<T>(items: T[], update: (item: T) => T): T[] {
  let next: T[] | undefined
  items.forEach((item, index) => {
    const updated = update(item)
    if (updated !== item) (next ??= [...items])[index] = updated
  })
  return next ?? items
}

function swapPlaybackCopies(query: Query, hashes: ReadonlySet<string>) {
  const data = query.state.data as ImageRecord | ImageRecord[] | InfiniteData<ImageListCachePage> | undefined
  const swapImage = (image: ImageRecord) => withPlaybackCopy(image, hashes)
  let next = data
  if (Array.isArray(data)) {
    next = mapChanged(data, swapImage)
  } else if (data && 'pages' in data) {
    const pages = mapChanged(data.pages, page => {
      if (!Array.isArray(page?.images)) return page
      const images = mapChanged(page.images, swapImage)
      return images === page.images ? page : { ...page, images }
    })
    if (pages !== data.pages) next = { ...data, pages }
  } else if (data && query.queryKey[0] === 'image-detail') {
    next = swapImage(data as ImageRecord)
  }
  // setQueryData would clear a stale mark and renew the read time; this changes the data alone.
  if (next !== data) query.setState({ data: next })
}

/** Addresses one unfinished read may owe before its list is simply read again. */
const MAX_PENDING_PLAYBACK_COPIES = 500

/**
 * Points the loaded Home/Group tiles, covers and details at finished playback copies without reading any list again.
 * A read already under way may answer with (or fall back to) the old address: one cache subscription, held only while
 * such reads exist, swaps their collected hashes once when each settles.
 */
export function createPlaybackCopyUpdater(queryClient: QueryClient) {
  const cache = queryClient.getQueryCache()
  /** null: too many hashes to keep, so the list is read again after the current read. */
  const reading = new Map<Query, Set<string> | null>()
  let unsubscribe: (() => void) | undefined

  const clear = () => {
    reading.clear()
    unsubscribe?.()
    unsubscribe = undefined
  }

  const settle = (query: Query, removed: boolean) => {
    const hashes = reading.get(query)
    if (hashes === undefined || (!removed && query.state.fetchStatus !== 'idle')) return
    reading.delete(query)
    if (!reading.size) clear()
    if (removed) return
    if (hashes) swapPlaybackCopies(query, hashes)
    // Wait for the finishing read to leave the query before starting another on it.
    else queueMicrotask(() => { void queryClient.invalidateQueries({ predicate: candidate => candidate === query }) })
  }

  const applyPlaybackCopies = (hashes: ReadonlySet<string>) => {
    for (const query of cache.findAll({ predicate: query => (isGallery(query) && !isFilterTotal(query)) || query.queryKey[0] === 'group-cover-images'
      || (query.queryKey[0] === 'image-detail' && hashes.has(String(query.queryKey[1]))) })) {
      swapPlaybackCopies(query, hashes)
      if (query.state.fetchStatus === 'idle') continue
      const pending = reading.get(query)
      if (pending === null) continue
      const merged = pending ?? new Set<string>()
      hashes.forEach(hash => merged.add(hash))
      reading.set(query, merged.size > MAX_PENDING_PLAYBACK_COPIES ? null : merged)
    }
    if (reading.size) unsubscribe ??= cache.subscribe(({ type, query }) => settle(query, type === 'removed'))
  }

  return { applyPlaybackCopies, clear }
}

/** Keep failed items selected and visible. An older server with a partial result cannot identify them reliably. */
export async function removeBulkDeletedImagesFromListCaches(queryClient: QueryClient, hashes: readonly string[], result: {
  failed: number; failedHashes?: readonly string[]; recycleBinEntries: readonly string[]
}) {
  const failed = new Set(result.failedHashes)
  const unknown = result.failed > 0 && !result.failedHashes
  const deleted = new Set(unknown ? [] : hashes.filter(hash => !failed.has(hash)))
  await Promise.all([
    unknown ? refreshRestoredImageListCaches(queryClient) : removeDeletedImagesFromListCaches(queryClient, deleted),
    ...(result.recycleBinEntries.length ? [queryClient.invalidateQueries({ queryKey: ['system-folders', 'list', 'recycle-bin'] })] : []),
  ])
  return deleted
}

/** Restoration changes ordering and can reintroduce filtered items; refresh active lists and their dependent counts. */
export async function refreshRestoredImageListCaches(queryClient: QueryClient) {
  await refreshDependentQueries(queryClient, true)
}

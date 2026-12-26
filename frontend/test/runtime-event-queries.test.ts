import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { InfiniteQueryObserver, QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { AUTH_STATUS_QUERY_KEY, replaceAuthSession } from '../src/features/auth/use-auth-status-query'
import { RuntimeEventStreamProvider } from '../src/features/runtime-events/runtime-event-stream-provider'
import { useRuntimeEventQueryBridge } from '../src/features/runtime-events/use-runtime-event-query-bridge'
import { useRuntimeEventStream } from '../src/features/runtime-events/use-runtime-event-stream'
import { AUTOMATION_SWITCH_QUERY_KEY, useAutomationSwitch } from '../src/lib/api-chat-routines'
import type { RuntimeEventEnvelope } from '../src/lib/runtime-events-types'

test('hello plus reset resyncs once per connection while reset still clears the cursor', async () => {
  const { createRuntimeEventStream } = await import('../src/lib/runtime-event-stream')
  class Source {
    static instances: Source[] = []
    listeners = new Map<string, (event: { data: string }) => void>()
    onerror: (() => void) | null = null
    url: string
    constructor(url: string) { this.url = url; Source.instances.push(this) }
    addEventListener(name: string, listener: (event: { data: string }) => void) { this.listeners.set(name, listener) }
    close() {}
    emit(name: string, payload: unknown = {}) { this.listeners.get(name)?.({ data: JSON.stringify(payload) }) }
  }
  const previous = ['window', 'EventSource'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { EventSource: Source } })
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Source })
  const reasons: string[] = []
  const dispose = createRuntimeEventStream({
    onEnvelope: () => {}, onStatusChange: () => {}, onSessionExpired: () => {},
    onResync: reason => reasons.push(reason),
  })
  try {
    const first = Source.instances[0]
    first.emit('hello', { server_boot_id: 'a' })
    assert.deepEqual(reasons, [])
    first.emit('reset')
    first.emit('reset')
    assert.deepEqual(reasons, ['reset'])
    first.emit('chat.task.updated', { id: 42 })
    first.onerror!()
    await new Promise(resolve => setTimeout(resolve, 1600))
    const second = Source.instances[1]
    assert.ok(second.url.includes('cursor=42'))
    second.emit('hello', { server_boot_id: 'b' })
    second.emit('reset')
    assert.deepEqual(reasons, ['reset', 'reconnected'])
    second.onerror!()
    await new Promise(resolve => setTimeout(resolve, 1600))
    const third = Source.instances[2]
    assert.ok(!third.url.includes('cursor='))
    third.emit('hello', { server_boot_id: 'b' })
    assert.deepEqual(reasons, ['reset', 'reconnected', 'reconnected'])
  } finally {
    dispose()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('task events replace pre-update requests, reconnect refreshes tasks, and paired history events coalesce', async (t) => {
  const dom = new JSDOM('<div id="root"></div>')
  const globals = { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  const root = createRoot(document.getElementById('root')!)
  let bridge!: ReturnType<typeof useRuntimeEventQueryBridge>
  const setBridge = (value: typeof bridge) => { bridge = value }
  // Hand the bridge out from an effect: assigning an outer variable during render is a side effect.
  function Bridge() { const value = useRuntimeEventQueryBridge(); useEffect(() => setBridge(value), [value]); return null }
  const unsubscribes: Array<() => void> = []
  const event = (name: string, payload: unknown) => bridge.applyEnvelope({ name, payload } as RuntimeEventEnvelope)
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  try {
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(Bridge))))
    for (const initial of [undefined, { status: 'running' }, null]) {
      client.removeQueries({ queryKey: ['codex-chat-task'] })
      let calls = 0
      let release!: (value: unknown) => void
      const observer = new QueryObserver(client, {
        queryKey: ['codex-chat-task', 1], initialData: initial,
        queryFn: () => ++calls === 1 ? new Promise(resolve => { release = resolve }) : Promise.resolve({ status: 'done' }),
      })
      const unsubscribe = observer.subscribe(() => {})
      if (initial !== undefined) void observer.refetch()
      await settle()
      event('chat.task.updated', { threadId: 1 })
      await settle()
      release({ status: 'running' })
      await settle()
      assert.equal(calls, 2)
      assert.deepEqual(client.getQueryData(['codex-chat-task', 1]), { status: 'done' })
      bridge.resyncAll()
      await settle()
      assert.equal(calls, 3)
      unsubscribe()
    }
    // Reconnect replaces an observed initial read, but does not reject an imperative inactive read.
    let activeCalls = 0
    let releaseActive!: (value: unknown) => void
    const active = new QueryObserver(client, {
      queryKey: ['codex-chat-task', 90],
      queryFn: () => ++activeCalls === 1 ? new Promise(resolve => { releaseActive = resolve }) : Promise.resolve('current'),
    })
    unsubscribes.push(active.subscribe(() => {}))
    let inactiveCalls = 0
    let releaseInactive!: (value: string) => void
    const inactive = client.fetchQuery({
      queryKey: ['codex-chat-thread', 91],
      queryFn: () => { inactiveCalls++; return new Promise<string>(resolve => { releaseInactive = resolve }) },
    })
    // Attach a rejection handler before resync so any regression is an assertion, not an unhandled rejection.
    const inactiveResult = inactive.then(value => ({ value }), error => ({ error }))
    const overlapCounts = new Map<string, number>()
    const overlapKeys = Array.from({ length: 12 }, (_, i) => ['codex-chat-thread', 100 + Math.floor(i / 2), ...(i % 2 ? ['attachments'] : [])])
    for (const queryKey of overlapKeys) {
      client.setQueryData(queryKey, 'cached')
      unsubscribes.push(new QueryObserver(client, { queryKey, queryFn: async () => {
        const key = JSON.stringify(queryKey)
        overlapCounts.set(key, (overlapCounts.get(key) ?? 0) + 1)
        return 'updated'
      } }).subscribe(() => {}))
    }
    client.setQueryData(['unrelated', 1], 'unchanged')
    const drafts = [['plugin-drafts'], ['plugin-draft', 'a'.repeat(32)]]
    for (const key of drafts) client.setQueryData(key, 'before disconnect')
    const scans = t.mock.method(client.getQueryCache(), 'findAll')
    await bridge.resyncAll()
    assert.ok(scans.mock.callCount() <= 3, 'bulk cancellation, invalidation and refetch need at most three cache scans regardless of matched key count')
    scans.mock.restore()
    assert.equal(activeCalls, 2)
    releaseActive('old')
    await settle()
    assert.equal(client.getQueryData(['codex-chat-task', 90]), 'current')
    assert.equal(inactiveCalls, 1)
    assert.equal(client.getQueryState(['codex-chat-thread', 91])?.fetchStatus, 'fetching')
    assert.equal(client.getQueryState(['codex-chat-thread', 91])?.isInvalidated, true)
    releaseInactive('quote attachment')
    assert.deepEqual(await inactiveResult, { value: 'quote attachment' })
    assert.deepEqual(overlapKeys.map(key => overlapCounts.get(JSON.stringify(key))), Array(12).fill(1))
    assert.equal(client.getQueryState(['unrelated', 1])?.isInvalidated, false)
    for (const key of drafts) assert.equal(client.getQueryState(key)?.isInvalidated, true)

    // The stop-everything switch: whatever order reads answer in, the one started last wins.
    const switchReads: Array<(paused: boolean) => void> = []
    const fetching = t.mock.method(globalThis, 'fetch', () => new Promise<Response>(resolve => {
      switchReads.push(paused => resolve(Response.json({ success: true, data: { paused } })))
    }))
    const paused = () => client.getQueryData<{ paused: boolean }>(AUTOMATION_SWITCH_QUERY_KEY)?.paused
    const SwitchReader = ({ isLive }: { isLive: boolean }) => { useAutomationSwitch(isLive); return null }
    const switchRoot = createRoot(document.createElement('div'))
    const showSwitch = (isLive: boolean) => act(async () => {
      switchRoot.render(createElement(QueryClientProvider, { client }, createElement(SwitchReader, { isLive })))
      await settle()
    })
    const flip = () => act(async () => { event('automation.switch.changed', {}); await settle() })
    const answer = (index: number, value: boolean) => act(async () => { switchReads[index](value); await settle() })
    await showSwitch(false)
    await showSwitch(true)
    assert.equal(switchReads.length, 2, 'the first connection replaces a read that may predate it')
    await flip()
    assert.equal(switchReads.length, 3)
    await answer(2, true)
    await answer(0, false)
    await answer(1, false)
    assert.equal(paused(), true)
    await flip()
    await flip()
    await answer(4, false)
    await answer(3, true)
    assert.equal(paused(), false)
    await act(async () => { await Promise.all([bridge.resyncAll(), settle().then(() => switchReads[5](true))]) })
    assert.equal(paused(), true)
    await flip()
    await act(async () => switchRoot.unmount())
    await flip()
    await answer(6, false)
    assert.equal(paused(), true, 'a read left behind by a closed screen is dropped')
    assert.equal(client.getQueryState(AUTOMATION_SWITCH_QUERY_KEY)?.isInvalidated, true)
    assert.equal(switchReads.length, 7)
    fetching.mock.restore()

    const counts = new Map<string, number>()
    const keys = [
      ['codex-chat-thread', 2], ['codex-chat-media', 2],
      ['image-generation-history', 'codex-chat-job', 3], ['codex-chat-history', 4],
      ['codex-chat-history', 5],
      ['image-detail', 'hash'],
    ]
    for (const queryKey of keys) {
      client.setQueryData(queryKey, {})
      const observer = new QueryObserver(client, { queryKey, queryFn: async () => {
        const key = JSON.stringify(queryKey)
        counts.set(key, (counts.get(key) ?? 0) + 1)
        return {}
      } })
      unsubscribes.push(observer.subscribe(() => {}))
    }
    for (let i = 0; i < 10; i++) {
      event('history.record.created', { history_id: 4, queue_job_id: 3, composite_hash: 'hash' })
      event('history.record.status', { history_id: 4, queue_job_id: 3, composite_hash: 'hash' })
      event('chat.generation.updated', { threadId: 2, jobId: 3, historyId: 4, compositeHash: 'hash' })
      event('chat.generation.finished', { chat: { threadId: 2 }, jobId: 3, thumbnailHistoryId: 4 })
    }
    event('history.record.status', { history_id: 5, queue_job_id: null })
    assert.equal(counts.size, 0)
    await new Promise(resolve => setTimeout(resolve, 260))
    assert.deepEqual(keys.map(key => counts.get(JSON.stringify(key))), [1, 1, 1, 1, 1, 1])
    // 100 distinct notifications in one window share the cache scans, whatever their order or duplicates.
    const bulk = Array.from({ length: 100 }, (_, i) => ({ threadId: 1000 + i, jobId: 2000 + i, historyId: 3000 + i, compositeHash: `bulk-${i}` }))
    const bulkActive = bulk.flatMap(({ threadId, jobId, historyId, compositeHash }) => [
      ['codex-chat-thread', threadId], ['codex-chat-thread', threadId, 'attachments'],
      ['image-generation-history', 'codex-chat-job', jobId], ['codex-chat-history', historyId], ['image-detail', compositeHash],
    ])
    const bulkInactive = bulk.map(({ threadId }) => ['codex-chat-media', threadId])
    const bystanders = [['codex-chat-thread', 100], ['codex-chat-thread', '1000'], ['codex-chat-history', 1000], ['image-detail', 'bulk'], ['codex-chat-thread']]
    const bulkCounts = new Map<string, number>()
    for (const queryKey of [...bulkActive, ...bystanders]) {
      client.setQueryData(queryKey, 'cached')
      unsubscribes.push(new QueryObserver(client, { queryKey, queryFn: async () => {
        const key = JSON.stringify(queryKey)
        bulkCounts.set(key, (bulkCounts.get(key) ?? 0) + 1)
        return 'updated'
      } }).subscribe(() => {}))
    }
    for (const queryKey of bulkInactive) client.setQueryData(queryKey, 'cached')
    let firstReadCalls = 0
    let releaseFirstRead!: (value: string) => void
    unsubscribes.push(new QueryObserver(client, {
      queryKey: ['codex-chat-thread', 5000],
      queryFn: () => ++firstReadCalls === 1 ? new Promise<string>(resolve => { releaseFirstRead = resolve }) : Promise.resolve('current'),
    }).subscribe(() => {}))
    const bulkScans = t.mock.method(client.getQueryCache(), 'findAll')
    for (const entry of [...bulk, { threadId: 5000 }, ...[...bulk].reverse()]) event('chat.generation.updated', entry)
    assert.equal(bulkCounts.size, 0)
    await new Promise(resolve => setTimeout(resolve, 260))
    const bulkScanCount = bulkScans.mock.callCount()
    bulkScans.mock.restore()
    releaseFirstRead('old')
    await settle()
    assert.deepEqual(bulkActive.map(key => bulkCounts.get(JSON.stringify(key))), Array(bulkActive.length).fill(1))
    assert.ok(bulkActive.every(key => client.getQueryData(key) === 'updated'))
    assert.ok(bulkInactive.every(key => client.getQueryState(key)?.isInvalidated && client.getQueryData(key) === 'cached'))
    for (const key of bystanders) {
      assert.equal(bulkCounts.get(JSON.stringify(key)), undefined)
      assert.equal(client.getQueryState(key)?.isInvalidated, false)
    }
    assert.equal(firstReadCalls, 2)
    assert.equal(client.getQueryData(['codex-chat-thread', 5000]), 'current')
    t.diagnostic(`cache scans for 100 distinct notifications: ${bulkScanCount}`)
    assert.ok(bulkScanCount <= 3, `one batch needs at most cancel, invalidate and refetch scans, got ${bulkScanCount}`)

    // A finished playback copy only swaps that video's address; every real or unknown list change still refetches.
    const video = 'a1'.repeat(24)
    const other = 'b2'.repeat(24)
    const original = `/api/images/${video}/file`
    const optimized = `${original}?variant=optimized`
    const record = (hash: string, image_url: string) => ({ composite_hash: hash, image_url })
    const pagesWith = (address: string) => [
      { images: [record(video, address)], next: 1 },
      { images: [record(other, `/api/images/${other}/file`)], next: 2 },
      { images: [record(video, address)], next: undefined },
    ]
    let served = original
    const mediaReads = new Map<string, number>()
    const readOnce = (queryKey: readonly unknown[]) => { const key = JSON.stringify(queryKey); mediaReads.set(key, (mediaReads.get(key) ?? 0) + 1) }
    const galleries = [['home-images', 'all', 'none'], ['group-images', 'custom', 1, 'all'], ['group-images', 'custom', 2, 'all']]
    for (const queryKey of galleries) {
      client.setQueryData(queryKey, { pages: pagesWith(original), pageParams: [0, 1, 2] })
      unsubscribes.push(new InfiniteQueryObserver(client, {
        queryKey, initialPageParam: 0, getNextPageParam: (last: { next?: number }) => last.next,
        queryFn: async ({ pageParam }) => { readOnce(queryKey); return pagesWith(served)[pageParam] },
      }).subscribe(() => {}))
    }
    const covers = ['group-cover-images', 'custom', 1]
    const dependents = [covers, ['group-detail', 'custom', 1], ['group-file-counts', 'custom', 1], ['home-images-total', 'all'], ['groups-hierarchy-all', 'custom']]
    const videoDetail = ['image-detail', video]
    for (const queryKey of [...dependents, videoDetail]) {
      const read = () => queryKey === videoDetail ? record(video, served) : [record(video, served)]
      client.setQueryData(queryKey, read())
      unsubscribes.push(new QueryObserver<unknown>(client, { queryKey, queryFn: async () => { readOnce(queryKey); return read() } }).subscribe(() => {}))
    }
    // A plugin window's picker left the screen, already marked stale: its window query and stale mark must survive.
    const picker = ['home-images', 'media-library', '', '', 'DESC']
    client.setQueryData(picker, { pages: pagesWith(`${original}?conaiPluginInstance=w1`), pageParams: [{}, {}, {}] })
    await client.invalidateQueries({ queryKey: picker, refetchType: 'none' })
    const pickerUpdatedAt = client.getQueryState(picker)?.dataUpdatedAt
    // This list's first read started before the copy was ready and answers afterwards.
    const late = ['group-images', 'custom', 3, 'all']
    let releaseLate!: (page: unknown) => void
    unsubscribes.push(new InfiniteQueryObserver(client, {
      queryKey: late, initialPageParam: 0, getNextPageParam: () => undefined,
      queryFn: () => { readOnce(late); return new Promise<unknown>(resolve => { releaseLate = resolve }) },
    }).subscribe(() => {}))
    await settle()
    mediaReads.clear()
    const addresses = (queryKey: readonly unknown[]) => client.getQueryData<{ pages: ReturnType<typeof pagesWith> }>(queryKey)?.pages
      .flatMap(page => page.images.filter(image => image.composite_hash === video).map(image => image.image_url))
    const playbackEvent = { hashes: [video], listChanged: true, playbackOnly: true }
    const flushMedia = () => new Promise(resolve => setTimeout(resolve, 460))
    const countReads = () => ({
      pages: galleries.map(key => mediaReads.get(JSON.stringify(key)) ?? 0),
      dependents: dependents.map(key => mediaReads.get(JSON.stringify(key)) ?? 0),
      detail: mediaReads.get(JSON.stringify(videoDetail)) ?? 0,
    })
    served = optimized
    event('media.changed', playbackEvent)
    event('media.changed', playbackEvent)
    await flushMedia()
    t.diagnostic(`reads after a finished playback copy: ${JSON.stringify(countReads())}`)
    assert.deepEqual(countReads(), { pages: [0, 0, 0], dependents: [0, 0, 0, 0, 0], detail: 1 })
    for (const key of galleries) {
      assert.deepEqual(addresses(key), [optimized, optimized])
      assert.deepEqual(client.getQueryData<{ pageParams: unknown[] }>(key)?.pageParams, [0, 1, 2])
    }
    assert.deepEqual(client.getQueryData(covers), [record(video, optimized)])
    assert.deepEqual(addresses(picker), Array(2).fill(`${original}?conaiPluginInstance=w1&variant=optimized`))
    assert.equal(client.getQueryState(picker)?.isInvalidated, true)
    assert.equal(client.getQueryState(picker)?.dataUpdatedAt, pickerUpdatedAt)
    assert.equal(client.getQueryState(late)?.fetchStatus, 'fetching')
    // More copies finish while that read is still open: they join it and reach the list in one update.
    const cache = client.getQueryCache()
    event('media.changed', { ...playbackEvent, hashes: [other] })
    await flushMedia()
    event('media.changed', playbackEvent)
    await flushMedia()
    let lateSwaps = 0
    const stopCounting = cache.subscribe(change => {
      if (change.type === 'updated' && change.action.type === 'setState' && change.query.queryKey[2] === 3) lateSwaps++
    })
    releaseLate({ images: [record(video, original), record(other, `/api/images/${other}/file`)] })
    await settle()
    stopCounting()
    assert.deepEqual(client.getQueryData(late), { pages: [{ images: [record(video, optimized), record(other, `/api/images/${other}/file?variant=optimized`)] }], pageParams: [0] })
    assert.equal(lateSwaps, 1)
    assert.equal(mediaReads.get(JSON.stringify(late)), undefined)
    assert.equal(cache.hasListeners(), false, 'no subscription outlives the reads it waits for')
    // Too many copies for one open read: it is read once more instead of keeping every hash.
    void client.refetchQueries({ queryKey: late })
    event('media.changed', { ...playbackEvent, hashes: Array.from({ length: 501 }, (_, i) => `many-${i}`) })
    await flushMedia()
    assert.equal(mediaReads.get(JSON.stringify(late)), 1)
    releaseLate({ images: [record(video, original)] })
    await settle()
    assert.equal(mediaReads.get(JSON.stringify(late)), 2)
    releaseLate({ images: [record(video, optimized)] })
    await settle()
    assert.deepEqual(addresses(late), [optimized])
    assert.equal(cache.hasListeners(), false)
    for (const [name, payloads] of Object.entries({
      'mixed with a real change': [playbackEvent, { hashes: [other], listChanged: true }],
      'older server': [{ hashes: [video], listChanged: true }],
      'unknown range': [{ hashes: [], listChanged: true }],
    })) {
      mediaReads.clear()
      for (const payload of payloads) event('media.changed', payload)
      await flushMedia()
      t.diagnostic(`reads after a list change (${name}): ${JSON.stringify(countReads())}`)
      assert.deepEqual(countReads(), { pages: [3, 3, 3], dependents: [1, 1, 1, 1, 1], detail: 1 }, name)
    }

    // The list changes above left the slow list reading; unmounting drops the wait for it.
    event('media.changed', playbackEvent)
    await flushMedia()
    assert.equal(client.getQueryState(late)?.fetchStatus, 'fetching')
    assert.equal(cache.hasListeners(), true)
    event('chat.generation.updated', { threadId: 2, jobId: 3, historyId: 4 })
    await act(async () => root.unmount())
    assert.equal(cache.hasListeners(), false)
    await new Promise(resolve => setTimeout(resolve, 260))
    // The open detail's second read is the unknown-range change above; the unmounted bridge adds none.
    assert.deepEqual(keys.map(key => counts.get(JSON.stringify(key))), [1, 1, 1, 1, 1, 2])
  } finally {
    unsubscribes.forEach(unsubscribe => unsubscribe())
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

test('sign-in and sign-out reach mounted subscribers and leave no other cache', async (t) => {
  class Source {
    static instances: Source[] = []
    listeners = new Map<string, (event: { data: string }) => void>()
    closed = false
    constructor() { Source.instances.push(this) }
    addEventListener(name: string, listener: (event: { data: string }) => void) { this.listeners.set(name, listener) }
    close() { this.closed = true }
  }
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window, 'EventSource', { value: Source })
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, MutationObserver: dom.window.MutationObserver,
    CustomEvent: dom.window.CustomEvent, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), EventSource: Source, IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = createRoot(document.getElementById('root')!)
  const anonymous = { hasCredentials: true, authenticated: false, username: null, accountId: null, accountType: null, isAdmin: false, groupKeys: ['anonymous'], permissionKeys: [] }
  const signedIn = { ...anonymous, authenticated: true, username: 'user', accountId: 1, accountType: 'guest' as const, groupKeys: ['guest'] }
  let streamStatus = ''
  const setStreamStatus = (value: string) => { streamStatus = value }
  const { I18nProvider, useI18n } = await import('../src/i18n')
  const { ThemeProvider } = await import('../src/app/theme-provider')
  const { DEFAULT_APPEARANCE_SETTINGS } = await import('../src/lib/appearance')
  let i18n: ReturnType<typeof useI18n> | undefined
  const setI18n = (value: ReturnType<typeof useI18n>) => { i18n = value }
  function Subscriber() {
    const { status } = useRuntimeEventStream()
    const context = useI18n()
    useEffect(() => setStreamStatus(status), [status])
    useEffect(() => setI18n(context), [context])
    return null
  }
  let logoutRequests = 0
  let logoutStatus = 500
  let shared = { language: 'ko', themeMode: 'dark' }
  let sharedReads = 0
  let sharedGate: Promise<void> | null = null
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    const path = String(url)
    if (path.endsWith('/api/auth/logout')) {
      logoutRequests++
      return Response.json(logoutStatus === 200 ? { success: true, data: {} } : { success: false, error: 'failed' }, { status: logoutStatus })
    }
    if (path.endsWith('/api/auth/status')) return Response.json({ success: true, data: anonymous })
    const { language, themeMode } = shared
    sharedReads++
    if (sharedGate) await sharedGate
    return Response.json({ success: true, data: path.endsWith('/api/settings/appearance-public') ? { ...DEFAULT_APPEARANCE_SETTINGS, themeMode } : { general: { language } } })
  })
  const sharedKeys = [['runtime-language-settings'], ['global-appearance-settings']]
  const settle = () => new Promise(resolve => setTimeout(resolve, 20))
  const switchTo = async (status: typeof anonymous | typeof signedIn, nextShared: typeof shared) => {
    client.setQueryData(['home-images'], 'previous account')
    client.getMutationCache().build(client, { mutationKey: ['previous account'] })
    const releases: Array<() => void> = []
    for (const queryKey of [['codex-chat-thread', 1], AUTH_STATUS_QUERY_KEY]) {
      const stale = client.getQueryData(queryKey) ?? 'previous account'
      void client.fetchQuery({ queryKey, staleTime: 0, queryFn: () => new Promise<unknown>(resolve => { releases.push(() => resolve(stale)) }) }).catch(() => {})
    }
    assert.equal(releases.length, 2)
    // Shared settings reads that began before the switch answer after it, with the old values.
    let openGate = () => {}
    sharedGate = new Promise(resolve => { openGate = resolve })
    releases.push(openGate)
    await act(async () => { for (const queryKey of sharedKeys) void client.refetchQueries({ queryKey }); await settle() })
    sharedGate = null
    shared = nextShared
    sharedReads = 0
    await act(async () => {
      await replaceAuthSession(client, status)
      releases.forEach(release => release())
      await settle()
    })
    assert.deepEqual(client.getQueryCache().getAll().map(query => query.queryHash).sort(), [AUTH_STATUS_QUERY_KEY, ...sharedKeys].map(queryKey => JSON.stringify(queryKey)).sort())
    assert.equal(sharedReads, 2, 'each shared setting is read once more')
    assert.equal(i18n?.defaultLanguage, nextShared.language)
    assert.equal(document.documentElement.classList.contains('light'), nextShared.themeMode === 'light')
    assert.equal(client.getMutationCache().getAll().length, 0)
    assert.deepEqual(client.getQueryData(AUTH_STATUS_QUERY_KEY), status)
  }
  try {
    client.setQueryData(AUTH_STATUS_QUERY_KEY, anonymous)
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(RuntimeEventStreamProvider, null, createElement(I18nProvider, null, createElement(ThemeProvider, null, createElement(Subscriber)))))))
    assert.equal(streamStatus, 'unsupported')
    await switchTo(signedIn, { language: 'en', themeMode: 'light' })
    assert.equal(i18n?.language, 'en')
    assert.equal(Source.instances.length, 1, 'the mounted stream provider connects without a reload')
    await act(async () => Source.instances[0].listeners.get('hello')!({ data: JSON.stringify({ server_boot_id: 'b' }) }))
    assert.equal(streamStatus, 'live')
    await act(async () => i18n!.setLanguageOverride('en'))
    await switchTo(anonymous, { language: 'ko', themeMode: 'dark' })
    assert.equal(i18n?.language, 'en', 'the per-browser choice wins over the new server default')
    await act(async () => i18n!.setLanguageOverride(null))
    assert.equal(i18n?.language, 'ko')
    shared = { language: 'en', themeMode: 'dark' }
    assert.equal(Source.instances[0].closed, true)
    assert.equal(streamStatus, 'unsupported')

    // Signing out over an unsaved draft asks once, before the request, and passes only its own move to /login.
    const { createMemoryRouter, Outlet, RouterProvider, useLocation } = await import('react-router-dom')
    const { ConfirmProvider } = await import('../src/components/ui/confirm-dialog')
    const { SnackbarContext } = await import('../src/components/ui/snackbar-context')
    const { TooltipProvider } = await import('../src/components/ui/tooltip')
    const { HomeSearchProvider } = await import('../src/features/home/home-search-context')
    const { HeaderAccountMenu } = await import('../src/features/auth/header-account-menu')
    const { UnsavedSettingsGuardProvider, useUnsavedSettingsGuard } = await import('../src/features/settings/use-unsaved-settings-guard')
    function Page() {
      const { pathname } = useLocation()
      useUnsavedSettingsGuard(pathname === '/settings', 'draft will be lost')
      return createElement('input', { id: 'draft' })
    }
    const router = createMemoryRouter([
      { path: '/login', element: createElement('p', { id: 'login' }) },
      { path: '/', element: createElement(HomeSearchProvider, null, createElement(UnsavedSettingsGuardProvider, null, createElement(HeaderAccountMenu), createElement(Outlet))), children: [{ path: '*', element: createElement(Page) }] },
    ], { initialEntries: ['/settings'] })
    client.setQueryData(AUTH_STATUS_QUERY_KEY, signedIn)
    client.setQueryData(['runtime-language-settings'], { general: { language: 'en' } })
    await act(async () => root.render(createElement(QueryClientProvider, { client }, createElement(I18nProvider, null,
      createElement(SnackbarContext.Provider, { value: { showSnackbar() {}, closeSnackbar() {} } },
        createElement(TooltipProvider, null, createElement(ConfirmProvider, null, createElement(RouterProvider, { router }))))))))
    const dialogs = () => document.querySelectorAll('[data-slot="confirm-dialog"]').length
    const press = (find: () => Element | null | undefined) => act(async () => { (find() as HTMLElement).click(); await settle() })
    const answer = (label: string) => press(() => [...document.querySelectorAll('[data-slot="confirm-dialog"] button')].find(node => node.textContent === label))
    const openMenu = () => press(() => document.querySelector('button[aria-haspopup="menu"]'))
    const signOut = () => press(() => document.querySelector('.lucide-log-out')?.closest('button'))
    const draft = document.querySelector<HTMLInputElement>('#draft')!
    draft.value = 'typed'
    await openMenu()
    await signOut()
    assert.equal(dialogs(), 1)
    await answer('Stay')
    assert.equal(logoutRequests, 0)
    assert.deepEqual(client.getQueryData(AUTH_STATUS_QUERY_KEY), signedIn)
    await signOut()
    await answer('Leave')
    assert.equal(logoutRequests, 1)
    assert.equal(dialogs(), 0)
    assert.equal(router.state.location.pathname, '/settings', 'a failed sign-out stays on the page')
    await act(async () => { await router.navigate('/login'); await settle() })
    assert.equal(dialogs(), 1, 'a failed sign-out leaves the guard in place')
    await answer('Stay')
    assert.equal(document.querySelector('#draft'), draft)
    assert.equal(draft.value, 'typed')
    logoutStatus = 200
    await signOut()
    assert.equal(dialogs(), 1)
    await answer('Leave')
    assert.equal(logoutRequests, 2)
    assert.equal(dialogs(), 0)
    assert.equal(router.state.location.pathname, '/login')
    assert.ok(document.querySelector('#login'))
    client.setQueryData(AUTH_STATUS_QUERY_KEY, signedIn)
    await act(async () => { await router.navigate('/clean'); await settle() })
    await openMenu()
    await signOut()
    assert.equal(logoutRequests, 3, 'nothing unsaved, nothing asked')
    assert.equal(dialogs(), 0)
    assert.equal(router.state.location.pathname, '/login')
  } finally {
    await act(async () => root.unmount())
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})

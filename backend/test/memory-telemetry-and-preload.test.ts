import './support/scratchRuntime'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import sharp from 'sharp'
import { stripJemallocPreload } from '../docker-node-preload.cjs'
import { collectMemoryTelemetrySnapshot, startMemoryTelemetry, stopMemoryTelemetry } from '../src/config/memoryTelemetry'
import { configureSharpRuntime } from '../src/config/sharpRuntime'
import { logger } from '../src/utils/logger'

test('preload removes only jemalloc entries, including paths and versioned names', () => {
  const only = { LD_PRELOAD: 'libjemalloc.so.2' }
  stripJemallocPreload(only)
  assert.deepEqual(only, {})

  const mixed = { LD_PRELOAD: '/a.so:/usr/lib/libjemalloc.so.2 libjemalloc_debug.so  /b.so' }
  stripJemallocPreload(mixed)
  assert.equal(mixed.LD_PRELOAD, '/a.so:/b.so')

  const unset = {}
  stripJemallocPreload(unset)
  assert.deepEqual(unset, {})
})

test('Node preload clears LD_PRELOAD before application code and grandchild startup', () => {
  const preload = require.resolve('../docker-node-preload.cjs')
  const check = "require('node:assert/strict').equal(process.env.LD_PRELOAD, undefined)"
  execFileSync(process.execPath, ['--require', preload, '-e', `
    ${check}
    require('node:child_process').execFileSync(process.execPath, ['-e', ${JSON.stringify(check)}], { windowsHide: true })
  `], { env: { ...process.env, LD_PRELOAD: 'libjemalloc.so.2' }, windowsHide: true })
})

test('memory snapshot reports MiB, sharp statistics and queue state without changing sharp settings', () => {
  configureSharpRuntime()
  const cache = sharp.cache()
  const snapshot = collectMemoryTelemetrySnapshot()
  for (const key of ['rssMb', 'heapUsedMb', 'heapTotalMb', 'externalMb', 'arrayBuffersMb'] as const) {
    assert.ok(Number.isFinite(snapshot[key]) && snapshot[key] >= 0, key)
  }
  assert.ok(snapshot.rssMb > 0 && snapshot.heapTotalMb >= snapshot.heapUsedMb)
  for (const value of [snapshot.rssAnonMb, snapshot.vmSwapMb]) {
    if (process.platform !== 'linux') assert.equal(value, null)
    else assert.ok(value === null || (Number.isFinite(value) && value >= 0))
  }
  assert.deepEqual(snapshot.sharpCache, cache)
  assert.deepEqual(snapshot.sharpCounters, sharp.counters())
  assert.deepEqual(snapshot.backgroundQueue, { queueLength: 0, activeCount: 0, processing: false })
  assert.deepEqual(sharp.cache(), cache)
  assert.equal(sharp.concurrency(), 2)
})

test('telemetry uses one interval, respects overrides and can stop twice and restart', (t) => {
  const previous = process.env.CONAI_MEMORY_TELEMETRY_INTERVAL_MS
  t.after(() => {
    stopMemoryTelemetry()
    if (previous === undefined) delete process.env.CONAI_MEMORY_TELEMETRY_INTERVAL_MS
    else process.env.CONAI_MEMORY_TELEMETRY_INTERVAL_MS = previous
  })
  t.mock.timers.enable({ apis: ['setInterval'] })
  const log = t.mock.method(logger, 'info', (message: string) => {
    assert.match(message, /^\[MemoryTelemetry\] \{.*\}$/)
  })
  delete process.env.CONAI_MEMORY_TELEMETRY_INTERVAL_MS
  startMemoryTelemetry()
  startMemoryTelemetry()
  t.mock.timers.tick(59_999)
  assert.equal(log.mock.callCount(), 0)
  t.mock.timers.tick(1)
  assert.equal(log.mock.callCount(), 1)
  stopMemoryTelemetry()
  stopMemoryTelemetry()

  for (const disabled of ['0', '-1', 'invalid', '2147483648']) {
    process.env.CONAI_MEMORY_TELEMETRY_INTERVAL_MS = disabled
    startMemoryTelemetry()
  }
  t.mock.timers.tick(60_000)
  assert.equal(log.mock.callCount(), 1)

  process.env.CONAI_MEMORY_TELEMETRY_INTERVAL_MS = '500'
  startMemoryTelemetry()
  t.mock.timers.tick(500)
  assert.equal(log.mock.callCount(), 2)
  stopMemoryTelemetry()
  startMemoryTelemetry({ intervalMs: 100 })
  t.mock.timers.tick(100)
  assert.equal(log.mock.callCount(), 3)
})

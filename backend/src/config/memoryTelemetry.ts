import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { BackgroundQueueService } from '../services/backgroundQueue';
import { logger } from '../utils/logger';

let timer: NodeJS.Timeout | undefined;

function toMiB(bytes: number): number {
  return Math.round(bytes / (1024 * 1024) * 100) / 100;
}

function readLinuxMemory() {
  const unavailable = { rssAnonMb: null, vmSwapMb: null };
  if (process.platform !== 'linux') return unavailable;

  try {
    const status = readFileSync('/proc/self/status', 'utf8');
    const anon = /^RssAnon:\s+(\d+)\s+kB/m.exec(status);
    const swap = /^VmSwap:\s+(\d+)\s+kB/m.exec(status);
    return {
      rssAnonMb: anon ? toMiB(Number(anon[1]) * 1024) : null,
      vmSwapMb: swap ? toMiB(Number(swap[1]) * 1024) : null,
    };
  } catch {
    return unavailable;
  }
}

export function collectMemoryTelemetrySnapshot() {
  const usage = process.memoryUsage();
  return {
    rssMb: toMiB(usage.rss),
    heapUsedMb: toMiB(usage.heapUsed),
    heapTotalMb: toMiB(usage.heapTotal),
    externalMb: toMiB(usage.external),
    arrayBuffersMb: toMiB(usage.arrayBuffers),
    ...readLinuxMemory(),
    sharpCache: sharp.cache(),
    sharpCounters: sharp.counters(),
    backgroundQueue: BackgroundQueueService.getQueueStatus(),
  };
}

export function startMemoryTelemetry(options?: { intervalMs?: number }): void {
  if (timer) return;
  const intervalMs = options?.intervalMs ?? Number(process.env.CONAI_MEMORY_TELEMETRY_INTERVAL_MS ?? 60_000);
  // Node otherwise turns an overflowing delay into a 1 ms interval.
  if (!Number.isInteger(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647) return;

  timer = setInterval(() => {
    logger.info(`[MemoryTelemetry] ${JSON.stringify(collectMemoryTelemetrySnapshot())}`);
  }, intervalMs);
  timer.unref();
}

export function stopMemoryTelemetry(): void {
  if (!timer) return;
  clearInterval(timer);
  timer = undefined;
}

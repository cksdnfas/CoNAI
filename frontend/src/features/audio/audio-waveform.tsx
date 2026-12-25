import { useEffect, useRef, useState } from 'react'
import { audioCandidateFileUrl, audioCandidatePeaksUrl } from '@/lib/api-audio'
import { cn } from '@/lib/utils'
import { useInView } from '@/lib/use-in-view'
import { useI18n } from '@/i18n'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'

/**
 * Waveforms are decoded in the browser from the take's own file; a large or long one gets its peaks from the server
 * (`remote`). Peaks are computed once per file hash, cached for the session, and at most two files decode at a time.
 */
const PEAK_COUNT = 800
type AudioWaveform = { peaks: Float32Array; editorPeaks: Float32Array; duration: number }
type WaveformLoad = { promise: Promise<AudioWaveform>; controller: AbortController; users: number; settled: boolean }
const peakCache = new Map<string, WaveformLoad>()
const MAX_CACHE = 400
let active = 0
const waiting: Array<() => void> = []
let sharedContext: AudioContext | null = null

function context(): AudioContext {
  if (!sharedContext) sharedContext = new AudioContext()
  return sharedContext
}

async function slot<T>(work: () => Promise<T>): Promise<T> {
  if (active >= 2) await new Promise<void>((resolve) => waiting.push(resolve))
  else active += 1
  try {
    return await work()
  } finally {
    const next = waiting.shift()
    if (next) next()
    else active -= 1
  }
}

/** Peak amplitude per bucket (0..1), max over channels. */
export function computePeaks(buffer: AudioBuffer, count = PEAK_COUNT): Float32Array {
  const peaks = new Float32Array(count)
  const length = buffer.length
  for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
    const data = buffer.getChannelData(channel)
    for (let bucket = 0; bucket < count; bucket += 1) {
      const from = Math.floor((bucket * length) / count)
      const to = Math.max(from + 1, Math.floor(((bucket + 1) * length) / count))
      let peak = 0
      for (let index = from; index < to && index < length; index += 1) {
        const value = Math.abs(data[index])
        if (value > peak) peak = value
      }
      if (peak > peaks[bucket]) peaks[bucket] = peak
    }
  }
  return peaks
}

/** Lists and the editor share one decode; only peaks and duration stay cached, scoped to the account and source URL. */
export function loadAudioWaveform(candidateId: string, fileHash: string, options: { scope: string; src?: string; remote?: boolean; signal?: AbortSignal }): Promise<AudioWaveform> {
  const signal = options.signal
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  const url = options.src ?? (options.remote ? audioCandidatePeaksUrl(candidateId) : audioCandidateFileUrl(candidateId))
  const key = JSON.stringify([options.scope, fileHash, url])
  let entry = peakCache.get(key)
  if (!entry) {
    const controller = new AbortController()
    const created: WaveformLoad = { controller, users: 0, settled: false, promise: null! }
    created.promise = slot(async () => {
      controller.signal.throwIfAborted()
      const response = await fetch(url, { credentials: 'include', signal: controller.signal })
      if (!response.ok) throw new Error(`waveform ${response.status}`)
      if (options.remote) {
        const { data } = await response.json() as { data: { peaks: number[]; duration: number } }
        const peaks = Float32Array.from(data.peaks, (peak) => peak / 255)
        return { peaks, editorPeaks: peaks, duration: data.duration }
      }
      const buffer = await context().decodeAudioData(await response.arrayBuffer())
      controller.signal.throwIfAborted()
      return { peaks: computePeaks(buffer), editorPeaks: computePeaks(buffer, 1600), duration: buffer.duration }
    }).then((result) => { created.settled = true; return result }, (error: unknown) => {
      created.settled = true
      if (peakCache.get(key) === created) peakCache.delete(key)
      throw error
    })
    peakCache.set(key, created)
    if (peakCache.size > MAX_CACHE) peakCache.delete(peakCache.keys().next().value as string)
    entry = created
  }
  const shared = entry
  shared.users += 1
  return new Promise((resolve, reject) => {
    let released = false
    const release = () => {
      if (released) return false
      released = true
      signal?.removeEventListener('abort', onAbort)
      shared.users -= 1
      if (!shared.users && !shared.settled) {
        shared.controller.abort()
        if (peakCache.get(key) === shared) peakCache.delete(key)
      }
      return true
    }
    const onAbort = () => { if (release()) reject(new DOMException('Aborted', 'AbortError')) }
    signal?.addEventListener('abort', onAbort, { once: true })
    shared.promise.then((result) => { if (release()) resolve(result) }, (error: unknown) => { if (release()) reject(error) })
  })
}

export function drawPeaks(canvas: HTMLCanvasElement, peaks: Float32Array | null, options: { progress?: number; ghost?: boolean; bar?: number; gap?: number; /** Scale quiet sounds up to the full height; near silence stays flat. */ fit?: boolean }) {
  const ratio = window.devicePixelRatio || 1
  const width = canvas.clientWidth
  const height = canvas.clientHeight
  if (width === 0 || height === 0) return
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio)
    canvas.height = Math.round(height * ratio)
  }
  const draw = canvas.getContext('2d')
  if (!draw) return
  draw.setTransform(ratio, 0, 0, ratio, 0, 0)
  draw.clearRect(0, 0, width, height)
  // Colours come from the canvas' own classes, resolved by the browser: `text-*` = bars, `border-*` = played part.
  const style = getComputedStyle(canvas)
  const base = style.color || 'rgba(128,128,128,0.45)'
  const played = style.borderTopColor || '#f95e14'
  const bar = options.bar ?? 2
  const step = bar + (options.gap ?? 1)
  const bars = Math.max(1, Math.floor(width / step))
  const loudest = options.fit && peaks ? peaks.reduce((max, peak) => Math.max(max, peak), 0) : 1
  const scale = loudest > 0.02 ? 1 / loudest : 1
  for (let index = 0; index < bars; index += 1) {
    const t = index / bars
    let amplitude = 0.04
    if (peaks && !options.ghost) {
      const from = Math.floor(t * peaks.length)
      const to = Math.max(from + 1, Math.floor(((index + 1) / bars) * peaks.length))
      for (let peak = from; peak < to; peak += 1) amplitude = Math.max(amplitude, peaks[peak] * scale)
    }
    const barHeight = Math.max(1, Math.min(1, amplitude) * (height - 2))
    draw.fillStyle = !options.ghost && options.progress !== undefined && t < options.progress ? played : base
    draw.beginPath()
    draw.roundRect(index * step, (height - barHeight) / 2, bar, barHeight, 1)
    draw.fill()
  }
}

/** Take the keyboard off the pressed control, so the page's shortcuts keep working after a pointer press. */
export function releaseFocus() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
}

/** Small waveform for list rows and chat cards; decodes when it scrolls into view. */
export function WaveformThumb({ candidateId, fileHash, src, remote, progress, ghost = false, className, duration: givenDuration = 0, onSeek, onToggle, grabFocus = true }: { candidateId: string; fileHash: string; src?: string; /** Peaks from the server, for a file too large to decode here. */ remote?: boolean; progress?: number; ghost?: boolean; className?: string; duration?: number; onSeek?: (seconds: number) => void; onToggle?: () => void; /** Off where the page's own shortcuts must keep working after a press on the waveform. */ grabFocus?: boolean }) {
  const { t } = useI18n()
  const auth = useAuthStatusQuery()
  const scope = JSON.stringify([auth.data?.accountId, auth.data?.hasCredentials, auth.data?.permissionKeys])
  const [canvasRef, view] = useInView<HTMLCanvasElement>('200px', { once: true })
  const visible = view.seen
  const [peaks, setPeaks] = useState<Float32Array | null>(null)
  // The decoded length stands in until the caller knows one (a file that has not played yet).
  const [decodedDuration, setDecodedDuration] = useState(0)
  /** Where a finger landed: it seeks on a tap or a sideways drag, never while it scrolls the list. */
  const touchStart = useRef<number | null>(null)
  const duration = givenDuration > 0 ? givenDuration : decodedDuration

  useEffect(() => {
    if (!visible || ghost) return
    const controller = new AbortController()
    setPeaks(null)
    setDecodedDuration(0)
    loadAudioWaveform(candidateId, fileHash, { src, remote, scope, signal: controller.signal }).then((value) => { if (!controller.signal.aborted) { setPeaks(value.peaks); setDecodedDuration(value.duration) } }).catch(() => undefined)
    return () => controller.abort()
  }, [visible, ghost, candidateId, fileHash, src, remote, scope])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const render = () => drawPeaks(canvas, peaks, { progress, ghost, fit: true })
    render()
    const observer = new ResizeObserver(render)
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [canvasRef, peaks, progress, ghost, className])

  // With seeking the wrapper takes the caller's size and the canvas fills it.
  const seekable = !!onSeek && !ghost
  const canvas = <canvas ref={canvasRef} aria-hidden className={cn('block w-full border-0 border-primary text-foreground/35', seekable ? 'h-full' : 'h-7', !seekable && className)} />
  if (!onSeek || ghost) return canvas
  const position = Math.max(0, Math.min(duration, (progress ?? 0) * duration))
  const seekAt = (clientX: number, target: HTMLDivElement) => {
    const rect = target.getBoundingClientRect()
    if (duration > 0 && rect.width > 0) onSeek(Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * duration)
  }
  return <div
    role="slider"
    tabIndex={duration > 0 ? 0 : -1}
    aria-label={t({ ko: '오디오 재생 위치', en: 'Audio playback position' })}
    aria-valuemin={0}
    aria-valuemax={duration}
    aria-valuenow={position}
    aria-valuetext={`${position.toFixed(2)} / ${duration.toFixed(2)}s`}
    aria-disabled={duration <= 0}
    title={t({ ko: '클릭·드래그로 재생 위치 이동 · ← → 1초 (Shift: 5초) · Space 재생/정지', en: 'Click or drag to seek · ← → 1 s (Shift: 5 s) · Space play/pause' })}
    data-no-select-drag="true"
    className={cn('relative h-7 touch-pan-y cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring', className)}
    onClick={(event) => event.stopPropagation()}
    onMouseDown={(event) => event.stopPropagation()}
    onPointerDown={(event) => {
      event.stopPropagation()
      if (event.button !== 0 || !event.isPrimary || duration <= 0) return
      event.preventDefault()
      if (grabFocus) event.currentTarget.focus()
      else releaseFocus()
      event.currentTarget.setPointerCapture(event.pointerId)
      if (event.pointerType === 'touch') touchStart.current = event.clientX
      else seekAt(event.clientX, event.currentTarget)
    }}
    onPointerMove={(event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
      if (touchStart.current !== null && Math.abs(event.clientX - touchStart.current) < 8) return
      touchStart.current = null
      seekAt(event.clientX, event.currentTarget)
    }}
    onPointerUp={(event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
      if (touchStart.current !== null) seekAt(event.clientX, event.currentTarget)
      touchStart.current = null
      event.currentTarget.releasePointerCapture(event.pointerId)
    }}
    onPointerCancel={() => { touchStart.current = null }}
    onDragStart={(event) => { event.preventDefault(); event.stopPropagation() }}
    onKeyDown={(event) => {
      if (event.altKey || event.ctrlKey || event.metaKey || duration <= 0) return
      if ((event.key === ' ' || event.key === 'Enter') && onToggle) { event.preventDefault(); event.stopPropagation(); if (!event.repeat) onToggle(); return }
      const step = event.shiftKey ? 5 : 1
      const next = event.key === 'ArrowLeft' || event.key === 'ArrowDown' ? position - step : event.key === 'ArrowRight' || event.key === 'ArrowUp' ? position + step : event.key === 'Home' ? 0 : event.key === 'End' ? duration : null
      if (next === null) return
      event.preventDefault()
      event.stopPropagation()
      onSeek(Math.max(0, Math.min(duration, next)))
    }}
  >
    {canvas}
    {progress ? <span aria-hidden className="pointer-events-none absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground" style={{ left: `${Math.min(1, progress) * 100}%` }} /> : null}
  </div>
}

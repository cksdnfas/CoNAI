import { t } from './lang.mjs'
import { drawOrder } from './timeline.mjs'

const font = size => `700 ${size}px "Noto Sans KR", "Noto Sans CJK KR", "Malgun Gothic", sans-serif`
const ramp = (elapsed, duration) => duration ? Math.max(0, Math.min(1, elapsed / duration)) : 1

function fit(clip, media, canvas) {
  const main = clip.track === 'video'
  const scale = main ? 1 : clip.scale
  const w = media?.videoWidth || media?.naturalWidth || canvas.width
  const h = media?.videoHeight || media?.naturalHeight || canvas.height
  const cover = main && clip.fit === 'cover'
  const ratio = scale * (cover ? Math.max : Math.min)(canvas.width / w, canvas.height / h)
  const width = w * ratio / canvas.width, height = h * ratio / canvas.height
  if (cover) return { x: (1 - width) * clip.x, y: (1 - height) * clip.y, width, height }
  return { x: (main ? 0.5 : clip.x) - width / 2, y: (main ? 0.5 : clip.y) - height / 2, width, height }
}

/** Timeline seconds own the transport. Decoders follow their clip's source seconds. */
export function createMonitor(canvas, { onTime, onPlaying, onWaiting, onError, urlFor }) {
  const ctx = canvas.getContext('2d', { alpha: false })
  const pool = new Map()
  let plan, active = [], boundary = 0, audio, muted = false
  let time = 0, playing = false, clock = null, raf = 0, destroyed = false

  function caption(clip, draw) {
    const { width: w, height: h } = canvas
    const size = Math.max(1, Math.round(clip.size * h / 1080)), stroke = Math.round(clip.stroke * h / 1080)
    const lines = clip.text.split(/\r\n?|\n/), step = size * 1.2
    const x = Math.round(w * clip.x)
    ctx.font = font(size)
    if (draw) {
      ctx.textAlign = clip.align
      ctx.textBaseline = 'middle'
      ctx.fillStyle = clip.color
      ctx.strokeStyle = '#000'
      ctx.lineWidth = stroke * 2
      ctx.lineJoin = 'round'
      lines.forEach((line, i) => {
        const y = Math.round(h * clip.y + (i - (lines.length - 1) / 2) * step)
        if (stroke) ctx.strokeText(line, x, y)
        ctx.fillText(line, x, y)
      })
      return
    }
    const width = lines.reduce((max, line) => Math.max(max, ctx.measureText(line).width), 0)
    const offset = clip.align === 'left' ? 0 : clip.align === 'center' ? width / 2 : width
    const height = step * lines.length + 2 * stroke
    return { x: (x - offset - stroke) / w, y: clip.y - height / (2 * h), width: (width + 2 * stroke) / w, height: height / h }
  }

  function getBounds(clip) {
    if (clip.track === 'audio') return null
    if (clip.track === 'text') return caption(clip, false)
    if (clip.track === 'video') return { x: 0, y: 0, width: 1, height: 1 }
    return fit(clip, pool.get(clip.id)?.media, canvas)
  }

  function draw(now, incoming) {
    const { width: w, height: h } = canvas
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, w, h)
    for (const clip of active) {
      if (clip.track === 'audio') continue
      ctx.save()
      if (clip.track === 'video') {
        // Add weighted images on black so letterboxing dissolves along with the picture.
        if (incoming) {
          const mix = ramp(now - incoming.at, incoming.transition)
          ctx.globalCompositeOperation = 'lighter'
          ctx.globalAlpha = clip === incoming ? mix : 1 - mix
        }
      } else ctx.globalAlpha = clip.opacity
      if (clip.track === 'text') caption(clip, true)
      else {
        const item = pool.get(clip.id)
        const { x, y, width, height } = fit(clip, item?.media, canvas)
        if (item?.ready) ctx.drawImage(item.media, x * w, y * h, width * w, height * h)
        else if (!playing && (!item || item.failed)) {
          ctx.fillStyle = '#1c1c1c'
          ctx.fillRect(x * w, y * h, width * w, height * h)
          ctx.fillStyle = '#d6d3d1'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          ctx.font = font(Math.min(h * 0.038, height * h * 0.2))
          ctx.fillText(`${clip.name} · ${clip.pendingLabel ?? t({ ko: '미리보기 불가', en: 'No preview' })}`, (x + width / 2) * w, (y + height / 2) * h, width * w * 0.9)
        }
      }
      ctx.restore()
    }
  }

  function schedule() {
    if (!destroyed && !raf) raf = requestAnimationFrame(tick)
  }

  function release(item) {
    const { media } = item
    pool.delete(item.clip.id)
    clearTimeout(item.timeout)
    media.onerror = media.onload = media.onloadedmetadata = media.onloadeddata = media.oncanplay = media.onseeked = null
    item.source?.disconnect()
    item.gain?.disconnect()
    media.pause?.()
    media.removeAttribute('src')
    media.load?.()
  }

  function load(clip, url, type) {
    const media = document.createElement(type)
    const item = { clip, url, type, media }
    pool.set(clip.id, item)
    if (type === 'img') media.onload = schedule
    else {
      media.preload = 'auto'
      media.playsInline = true
      media.muted = true
      media.onloadedmetadata = media.onloadeddata = media.oncanplay = media.onseeked = schedule
      // The picture can come after its event, and a canvas drawn in between stays black: draw again with every frame that arrives.
      const arrived = () => { schedule(); media.requestVideoFrameCallback?.(arrived) }
      arrived()
    }
    media.onerror = () => { item.failed = true; schedule() }
    media.src = url
  }

  // Rebuild only at clip boundaries or edits. Retain one upcoming decoder per playing track.
  function select(t, retry) {
    active = []
    boundary = Infinity
    const ahead = new Map(), needed = new Set()
    for (const clip of plan.clips) {
      const end = clip.at + clip.duration
      if (end <= t + 1e-7) continue
      if (clip.at <= t + 1e-7) {
        active.push(clip)
        boundary = Math.min(boundary, end)
      } else {
        boundary = Math.min(boundary, clip.at)
        if (playing && clip.ref && (clip.track !== 'audio' || clip.volume) && clip.at < (ahead.get(clip.track)?.at ?? Infinity)) ahead.set(clip.track, clip)
      }
    }
    for (const clip of [...active, ...ahead.values()]) {
      if (clip.track === 'text' || !clip.ref) continue
      if (clip.track === 'audio' && (!clip.volume || !playing)) continue
      const url = urlFor(clip)
      if (!url) continue
      const type = clip.track === 'audio' ? 'audio' : clip.kind === 'image' ? 'img' : 'video'
      const item = pool.get(clip.id)
      if (item && (item.url !== url || item.type !== type || (retry && item.failed))) release(item)
      if (!pool.has(clip.id)) load(clip, url, type)
      else pool.get(clip.id).clip = clip
      needed.add(clip.id)
    }
    for (const item of pool.values()) if (!needed.has(item.clip.id)) release(item)
  }

  function prepare(item, t) {
    const { clip, media } = item
    if (item.type === 'img') return media.complete && media.naturalWidth > 0
    if (!media.readyState || media.seeking) return false
    const desired = clip.in + Math.max(0, t - clip.at) * clip.speed
    const end = Math.min(clip.out, media.duration)
    const target = Math.min(desired, Math.max(0, end - 0.001))
    item.exhausted = desired >= end || (media.ended && target >= end - 0.1 * clip.speed)
    const tolerance = clock === null || t < clip.at ? 0.001 : 0.1 * clip.speed
    if (Math.abs(media.currentTime - target) > tolerance && item.target !== target) {
      item.target = target
      media.currentTime = target
      return false
    }
    return media.readyState >= (playing && desired + clip.speed / plan.fps < end ? 3 : 2)
  }

  function start(item, now, incoming) {
    const { media, clip } = item
    media.muted = muted || !clip.volume
    if (clip.volume) {
      const elapsed = Math.max(0, now - clip.at), remaining = clip.duration - elapsed
      let level = clip.volume * ramp(elapsed, clip.fadeIn) * ramp(remaining, clip.fadeOut)
      if (clip.track === 'video' && incoming) {
        const mix = ramp(now - incoming.at, incoming.transition)
        level *= clip === incoming ? mix : 1 - mix
      }
      if (audio && !item.gain) {
        item.source = audio.createMediaElementSource(media)
        item.gain = audio.createGain()
        item.source.connect(item.gain).connect(audio.destination)
      }
      if (!item.gain) media.volume = Math.min(1, level)
      else if (media.paused) {
        item.gain.gain.cancelScheduledValues(0)
        item.gain.gain.value = level
      } else if (level !== item.level) item.gain.gain.setTargetAtTime(level, audio.currentTime, 0.005)
      item.level = level
    }
    if (media.playbackRate !== clip.speed) media.playbackRate = clip.speed
    if (!media.paused) return
    item.target = null
    const request = item.request = media.play()
    request.catch(error => {
      if (item.request !== request || pool.get(clip.id) !== item || error.name === 'AbortError') return
      if (error.name === 'NotAllowedError') {
        pause()
        onError(t({ ko: '브라우저가 재생을 막았어. 재생을 눌러줘.', en: 'The browser blocked playback. Press Play.' }))
      } else { item.failed = true; schedule() }
    })
  }

  function stop(item) {
    item.request = null
    item.media.pause?.()
  }

  function render(now, retry = false) {
    const frame = Math.min(Math.floor(time * plan.fps + 1e-7), Math.round(plan.duration * plan.fps) - 1)
    const at = Math.max(0, frame / plan.fps)
    if (at + 1e-7 >= boundary) select(at, retry)
    const incoming = active.find(c => c.track === 'video' && at < c.at + c.transition - 1e-7)
    let ready = true
    for (const item of pool.values()) {
      const upcoming = item.clip.at > at + 1e-7
      item.ready = !item.failed && prepare(item, playing ? time : at)
      if (upcoming) continue
      if (playing && !item.ready && !item.failed) {
        ready = false
        item.timeout ??= setTimeout(() => { item.failed = true; schedule() }, 15000)
      } else if (item.timeout) {
        clearTimeout(item.timeout)
        item.timeout = null
      }
      if (item.failed && !item.reported) {
        item.reported = true
        onError(t({ ko: `${item.clip.name} 미리보기를 불러오지 못했어.`, en: `Could not load the preview of ${item.clip.name}.` }))
      }
    }
    for (const item of pool.values()) {
      if (item.type === 'img') continue
      if (playing && ready && item.ready && !item.exhausted && item.clip.at <= at + 1e-7) start(item, time, incoming)
      else stop(item)
    }
    clock = playing && ready ? now : null
    draw(at, incoming)
    onWaiting([...pool.values()].some(item => item.type !== 'audio' && item.clip.at <= at + 1e-7 && !item.ready && !item.failed))
    if (playing && ready) schedule()
    onTime(time)
  }

  function tick() {
    raf = 0
    const now = performance.now()
    if (clock !== null) {
      const next = Math.min(plan.duration, time + (now - clock) / 1000)
      if (next >= plan.duration) { time = next; pause(); return }
      if (Math.floor(next * plan.fps) === Math.floor(time * plan.fps)) { schedule(); return }
      time = next
    }
    render(now)
  }

  function seek(seconds, retry = false) {
    if (destroyed || !plan) return
    time = Math.max(0, Math.min(plan.duration, Number(seconds) || 0))
    if (playing && time >= plan.duration) { pause(); return }
    clock = null
    boundary = 0
    for (const item of pool.values()) {
      stop(item)
      clearTimeout(item.timeout)
      item.timeout = null
    }
    render(performance.now(), retry)
  }

  function enableAudio() {
    if (!window.AudioContext || !plan.clips.some(c => c.ref && c.volume && (c.kind === 'audio' || c.kind === 'video'))) return
    audio ??= new AudioContext()
    if (audio.state === 'suspended') audio.resume().catch(() => { if (!destroyed) onError(t({ ko: '소리를 재생하지 못했어.', en: 'Could not play the audio.' })) })
  }

  function setPlan(next) {
    if (destroyed) return
    plan = { ...next, clips: drawOrder(next.clips) }
    if (canvas.width !== plan.width) canvas.width = plan.width
    if (canvas.height !== plan.height) canvas.height = plan.height
    if (playing && !audio) enableAudio()
    seek(time, true)
  }

  function play() {
    if (destroyed || playing || !plan?.duration) return
    enableAudio()
    playing = true
    onPlaying(true)
    seek(time >= plan.duration ? 0 : time, true)
  }

  function pause() {
    if (!playing) return
    playing = false
    clock = null
    boundary = 0
    onPlaying(false)
    render(performance.now())
  }

  function visibility() { if (document.hidden) pause() }
  document.addEventListener('visibilitychange', visibility)

  function destroy() {
    destroyed = true
    playing = false
    document.removeEventListener('visibilitychange', visibility)
    cancelAnimationFrame(raf)
    for (const item of pool.values()) release(item)
    audio?.close()
    plan = null
    active = []
  }

  return { setPlan, seek, play, pause, destroy, getBounds, setMuted(value) { muted = value; schedule() }, get time() { return time }, get playing() { return playing } }
}

import { icon, iconButton, esc, clamp, patch, sourceUrl } from './util.mjs'

const NODE = 'application/x-conai-node'
const TRACKS = {
  video: ['영상', 'video'], overlay: ['겹치기', 'layers'], audio: ['오디오', 'music'], text: ['자막', 'type'],
}
const pad = n => String(n).padStart(2, '0')
function clock(seconds, precise = true) {
  const ticks = Math.round(seconds * 100)
  return `${pad(Math.floor(ticks / 6000))}:${pad(Math.floor(ticks / 100) % 60)}${precise ? '.' + pad(ticks % 100) : ''}`
}

function stack(clips) {
  const rows = []
  for (const clip of clips.sort((a, b) => a.at - b.at)) {
    const row = rows.find(list => list.at(-1).at + list.at(-1).duration <= clip.at + 1e-7)
    if (row) row.push(clip)
    else rows.push([clip])
  }
  return rows
}

function waveform(canvas, clip, values) {
  if (!canvas.isConnected || !values?.length) return
  const width = canvas.width = Math.min(4096, canvas.clientWidth)
  const height = canvas.height = canvas.clientHeight
  const context = canvas.getContext('2d')
  context.fillStyle = window.getComputedStyle(canvas).color
  const start = values.length * clip.in / clip.sourceDuration
  const range = values.length * (clip.out - clip.in) / clip.sourceDuration
  for (let x = 0; x < width; x += 3) {
    const end = Math.min(values.length, Math.ceil(start + range * (x + 3) / width))
    let peak = 0
    for (let i = Math.floor(start + range * x / width); i < end; i++) peak = Math.max(peak, values[i])
    const t = clip.duration * x / width
    const gain = clip.volume * (clip.fadeIn ? Math.min(1, t / clip.fadeIn) : 1)
      * (clip.fadeOut ? Math.min(1, (clip.duration - t) / clip.fadeOut) : 1)
    const h = height * Math.min(1, peak * gain)
    context.fillRect(x, (height - h) / 2, 2, h)
  }
}

// Sample only visible clips, with one muted decoder. The library poster stays visible until the strip is ready.
function sampleStrip(clip, count, signal) {
  return new Promise(resolve => {
    const video = document.createElement('video'), strip = document.createElement('canvas')
    const width = 128, height = 72, ctx = strip.getContext('2d')
    strip.width = count * width
    strip.height = height
    const timeout = setTimeout(cancel, 8000)
    let index = 0
    function finish(result) {
      clearTimeout(timeout)
      signal.removeEventListener('abort', cancel)
      video.onseeked = video.onloadedmetadata = video.onerror = null
      video.removeAttribute('src')
      video.load()
      resolve(result)
    }
    function cancel() { finish(null) }
    function next() {
      video.currentTime = Math.min(video.duration, clip.in + (clip.out - clip.in) * (index + .5) / count)
    }
    signal.addEventListener('abort', cancel, { once: true })
    video.onerror = cancel
    video.muted = true
    video.preload = 'metadata'
    video.onloadedmetadata = next
    video.onseeked = () => {
      if (!video.videoWidth || !video.videoHeight) return cancel()
      const factor = Math.min(video.videoWidth / width, video.videoHeight / height)
      const w = width * factor, h = height * factor
      ctx.drawImage(video, (video.videoWidth-w)/2, (video.videoHeight-h)/2, w,h, index*width,0,width,height)
      if (++index === count) finish(strip)
      else next()
    }
    video.src = sourceUrl(clip.ref)
  })
}

export function createTracks(root, { seek, select, edit, dropAsset, notice, thumb, peaks, onZoom, transition }) {
  root.innerHTML = `<div class="vc-track-space">
    <div class="vc-track-row vc-track-top"><div class="vc-track-label"><time></time></div>
      <div class="vc-track-ruler" role="slider" tabindex="0" aria-label="재생 위치" aria-valuemin="0">
        <div class="vc-track-labels"></div><i></i>
      </div>
    </div>
    <div class="vc-track-lanes"></div><div class="vc-track-playhead"></div><div class="vc-track-marker" hidden></div>
  </div>`
  const space = root.firstElementChild, ruler = root.querySelector('.vc-track-ruler'), time = root.querySelector('time')
  const lanes = root.querySelector('.vc-track-lanes'), labels = ruler.firstElementChild, marker = root.querySelector('.vc-track-marker')
  const controller = new window.AbortController(), locked = new Set()
  const on = (name, fn) => root.addEventListener(name, fn, { signal: controller.signal })
  let plan, selected, clips, videos, drag, scale = 1, pixels = 1, now = 0, snap = true
  const grid = sec => Math.round(sec * plan.fps) / plan.fps
  const pointer = e => (e.clientX - ruler.getBoundingClientRect().left) / pixels
  const visible = () => root.clientWidth - ruler.offsetLeft
  const report = error => notice(error.message ?? String(error))

  const strips = new Map()
  let decoding = Promise.resolve()
  async function film(poster, clip) {
    const tile = Math.max(1, poster.clientHeight * 16 / 9)
    const cells = Math.max(1, Math.round(poster.clientWidth / tile))
    if (poster.clientWidth < 50 || !sourceUrl(clip.ref)) return
    const count = Math.min(10, cells)
    const key = [clip.id, clip.fingerprint, clip.takeId, clip.in, clip.out, count].join(':')
    if (poster.dataset.strip === key) return
    poster.dataset.strip = key
    let entry = strips.get(key)
    if (!entry) {
      entry = {}
      if (strips.size >= 32) strips.delete(strips.keys().next().value)
      entry.promise = decoding.then(() => {
        const target = entry.poster
        if (!target?.isConnected || controller.signal.aborted || strips.get(key) !== entry) return null
        const view = root.getBoundingClientRect(), rect = target.getBoundingClientRect()
        if (rect.right < view.left - 150 || rect.left > view.right + 150) {
          strips.delete(key)
          delete target.dataset.strip
          observer.observe(target.closest('button'))
          return null
        }
        return sampleStrip(clip, count, controller.signal)
      }).catch(() => null)
      strips.set(key, entry)
      decoding = entry.promise
    }
    entry.poster = poster
    const strip = await entry.promise
    entry.poster = null
    if (!strip || !poster.isConnected || poster.dataset.strip !== key) return
    const canvas = document.createElement('canvas')
    canvas.width = Math.min(2048, cells * 128)
    canvas.height = 72
    const ctx = canvas.getContext('2d')
    for (let i = 0; i < cells; i++) {
      const x = Math.floor(i * canvas.width / cells), end = Math.floor((i+1) * canvas.width / cells)
      ctx.drawImage(strip, Math.floor(i * count / cells)*128,0,128,72, x,0,end-x,72)
    }
    poster.replaceChildren(canvas)
  }

  function drawMedia(button) {
    const clip = clips.get(button.dataset.trackClip)
    const canvas = button.querySelector(':scope > canvas')
    if (canvas) peaks(clip).then(data => waveform(canvas, clip, data)).catch(() => { canvas.hidden = true })
    else {
      const url = thumb(clip)
      const poster = button.querySelector('.vc-track-poster')
      if (url) poster.style.backgroundImage = 'url(' + JSON.stringify(url) + ')'
      if (clip.kind === 'video') void film(poster, clip)
    }
  }

  const observer = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) if (isIntersecting && lanes.contains(target)) {
      observer.unobserve(target)
      drawMedia(target)
    }
  }, { root, rootMargin: '0px 150px' })

  function clipButton(clip, index, original, previous) {
    const { id, name, track, duration, at, volume, transition } = clip
    const sound = original || track === 'audio', poster = !sound && track !== 'text'
    const level = volume ? Math.round(20 * Math.log10(volume)) + ' dB' : '음소거'
    const label = original ? '원본 오디오' : track === 'text' ? clip.text : name
    const title = `${label} · ${clock(at)} – ${clock(at + duration)}${sound ? ' · ' + level : ''}${transition ? ' · 디졸브 ' + transition.toFixed(2) + '초' : ''}`
    const state = clip.pendingLabel || (sound ? level : clip.speed !== 1 ? clip.speed + '×' : '')
    const version = [clip.takeId, clip.fingerprint, clip.in, clip.out, clip.fadeIn, clip.fadeOut, clip.sourceDuration, volume].join(':')
    const media = sound ? '<canvas aria-hidden="true"></canvas>' : poster ? '<span class="vc-track-poster"></span>' : ''
    const continuous = original && previous && previous.volume === volume && !!previous.ref === !!clip.ref && previous.at + previous.duration >= at - 1e-7
    return `<button type="button" class="vc-track-clip" data-track-clip="${esc(id)}" ${original ? 'data-original' : ''}
      ${media && clip.ref ? 'data-media="' + esc(version) + '"' : ''} style="--at:${at};--duration:${duration}" title="${esc(title)}" aria-label="${esc(title)}">
      <span class="vc-track-name">${continuous ? '' : (track === 'video' && !original ? pad(index + 1) + '　' : '') + esc(label) + (state ? ' · ' + esc(state) : '')}</span>
      ${media}${original ? '' : '<i data-trim="in" title="시작 조절"></i><i data-trim="out" title="끝 조절"></i>'}
    </button>`
  }

  function lane(track, list, original = false) {
    const [label, glyph] = TRACKS[track], key = original ? 'video' : track
    const overlaps = track === 'video' ? list.filter(c => c.transition).map(c =>
      `<button class="vc-track-dissolve" data-transition="${esc(c.id)}" style="--at:${c.at};--duration:${c.transition}" title="디졸브 ${c.transition.toFixed(2)}초 조절" aria-label="${esc(c.name)} 디졸브 ${c.transition.toFixed(2)}초 조절"></button>`).join('') : ''
    const lock = original ? '' : iconButton(locked.has(key) ? 'lock' : 'unlock', label + ' 드래그 잠금',
      `data-track-lock="${key}" aria-pressed="${locked.has(key)}"`, 'sm')
    return `<div class="vc-track-row" data-lane="${track}" ${locked.has(key) ? 'data-locked' : ''}>
      <div class="vc-track-label">${icon(glyph, 14)}<span>${original ? '원본 소리' : label}</span>${lock}</div>
      <div class="vc-track-bed" data-track="${track}">${list.map((clip, i) => clipButton(clip, i, original, list[i - 1])).join('')}${overlaps}
        ${track === 'video' ? '<div class="vc-track-overlay-drop" data-track="overlay">오버레이</div>' : ''}
      </div></div>`
  }

  function render(next, selectedId) {
    const reveal = selected !== selectedId
    plan = next
    selected = selectedId
    clips = new Map(plan.clips.map(clip => [clip.id, clip]))
    videos = plan.clips.filter(clip => clip.track === 'video')
    const originals = videos.filter(clip => clip.kind === 'video')
    const rows = [lane('video', videos)]
    for (const track of ['overlay', 'audio', 'text']) {
      if (track === 'audio' && originals.length) rows.push(lane('audio', originals, true))
      const layers = stack(plan.clips.filter(clip => clip.track === track))
      if (!layers.length && (track === 'text' || track === 'audio' && !originals.length)) layers.push([])
      for (const layer of layers) rows.push(lane(track, layer))
    }
    const changed = patch(lanes, rows.join(''), { neighbour: true })
    for (const item of lanes.querySelectorAll('[data-track-clip]')) item.setAttribute('aria-pressed', String(item.dataset.trackClip === selected))
    ruler.setAttribute('aria-valuemax', plan.duration)
    resize(changed)
    if (reveal && selectedId) {
      const current = lanes.querySelector('[aria-pressed=true]:not([data-original],[data-track-lock])')
      if (current) {
        const { top, bottom, left, right } = current.getBoundingClientRect(), view = root.getBoundingClientRect()
        const start = view.top + ruler.offsetHeight, end = view.top + root.clientHeight
        if (bottom > end) root.scrollTop += bottom - end + 3
        else if (top < start) root.scrollTop += top - start - 3
        if (right < view.left + ruler.offsetLeft || left > view.right) root.scrollLeft += left - view.left - ruler.offsetLeft
      }
    }
  }

  function ticks() {
    const step = [.1, .25, .5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600]
      .find(s => pixels * s >= (s < 1 ? 74 : 55)) ?? Math.ceil(55 / pixels / 3600) * 3600
    const start = Math.floor(root.scrollLeft / pixels / step)
    const end = Math.ceil((root.scrollLeft + visible()) / pixels / step)
    const html = []
    for (let i = start; i <= end && i * step * pixels < (plan.duration || 10) * pixels - 26; i++) html.push(`<span style="left:${i * step * pixels}px">${clock(i * step, step < 1)}</span>`)
    labels.style.setProperty('--tick', step * pixels + 'px')
    patch(labels, html.join(''))
  }

  function resize(refresh = false) {
    if (!plan || !root.clientWidth) return
    const width = Math.max(1, visible() - Math.min(48, root.clientWidth * .035)) * scale
    const next = width / (plan.duration || 10)
    if (refresh || next !== pixels || !space.style.getPropertyValue('--span')) {
      pixels = next
      space.style.setProperty('--px', pixels + 'px')
      space.style.setProperty('--span', width + 'px')
      observer.disconnect()
      for (const button of lanes.querySelectorAll('[data-media]')) observer.observe(button)
    }
    ticks()
    position(now)
  }

  function position(seconds, playing = false) {
    if (!plan) return
    now = clamp(seconds, 0, plan.duration)
    const x = now * pixels
    space.style.setProperty('--head', x + 'px')
    time.textContent = clock(now)
    ruler.setAttribute('aria-valuenow', now)
    ruler.setAttribute('aria-valuetext', time.textContent)
    if (playing && (x < root.scrollLeft || x > root.scrollLeft + visible() - 5)) root.scrollLeft = x - visible() * .15
  }

  function zoom(factor) {
    const anchor = now * pixels - root.scrollLeft
    scale = clamp(scale * factor, 1, 64)
    resize()
    root.scrollLeft = now * pixels - (anchor >= 0 && anchor <= visible() ? anchor : visible() / 2)
    onZoom(scale)
  }

  function magnet(at, except, duration = 0) {
    let offset = 0, threshold = 7 / pixels
    if (snap) {
      const test = value => {
        for (const diff of [value - at, value - at - duration]) {
          if (Math.abs(diff) < threshold) { threshold = Math.abs(diff); offset = diff }
        }
      }
      test(now)
      for (const clip of plan.clips) if (clip.id !== except) {
        test(clip.at)
        test(clip.at + clip.duration)
      }
    }
    return grid(at + offset)
  }

  function insertion(at, except) {
    const rest = videos.filter(c => c.id !== except)
    const index = rest.filter(c => c.at + c.duration / 2 < at).length
    return { index, at: rest[index]?.at ?? (rest.length ? rest.at(-1).at + rest.at(-1).duration : 0) }
  }

  function mark(at) {
    marker.hidden = false
    marker.style.setProperty('--mark', at * pixels + 'px')
    marker.textContent = clock(at)
  }

  function trim(clip, edge, delta) {
    const { id, at, duration, speed, sourceDuration } = clip
    const start = edge === 'in', end = at + duration, frame = 1 / plan.fps
    const still = clip.kind === 'image' || clip.kind === 'text'
    const time = magnet((start ? at : end) + delta, id)
    const earliest = still ? -Infinity : at - clip.in / speed
    const left = start ? clamp(time, clip.track === 'video' ? earliest : Math.max(0, earliest), end - frame) : at
    const right = start ? end : clamp(time, at + frame, still ? Infinity : at + (sourceDuration - clip.in) / speed)
    const fields = still ? { in: 0, out: (right - left) * speed } : start
      ? { in: Math.max(0, clip.in + (left - at) * speed) }
      : { out: Math.min(sourceDuration, clip.in + (right - at) * speed) }
    if (clip.track !== 'video' && start) fields.at = grid(left)
    mark(start ? Math.max(0, left) : right)
    drag.button.style.setProperty('--at', Math.max(0, left))
    drag.button.style.setProperty('--duration', right - left)
    return { op: 'set', id, fields }
  }

  function move(e) {
    if (!drag || drag.pointerId !== e.pointerId) return
    const rect = root.getBoundingClientRect()
    if (e.clientX < rect.left + ruler.offsetLeft) root.scrollLeft -= 12
    if (e.clientX > rect.right - 8) root.scrollLeft += 12
    const cursor = pointer(e)
    if (!drag.clip) return seek(clamp(grid(cursor), 0, plan.duration))
    const { clip, button, edge, origin } = drag
    const delta = cursor - origin
    if (!drag.action && Math.abs(delta * pixels) < 3) return
    button.classList.add('vc-track-moving')
    if (edge) drag.action = trim(clip, edge, delta)
    else if (clip.track === 'video') {
      const { index, at } = insertion(cursor, clip.id)
      mark(at)
      button.style.setProperty('--at', Math.max(0, clip.at + delta))
      drag.action = { op: 'move', id: clip.id, index }
    } else {
      const at = Math.max(0, magnet(clip.at + delta, clip.id, clip.duration))
      mark(at)
      button.style.setProperty('--at', at)
      drag.action = { op: 'move', id: clip.id, at }
    }
  }

  function finish(save) {
    if (!drag) return
    const { button, clip, action, pointerId, origin } = drag
    drag = null
    if (root.hasPointerCapture(pointerId)) root.releasePointerCapture(pointerId)
    marker.hidden = true
    if (!clip) return
    button.classList.remove('vc-track-moving')
    button.style.setProperty('--at', clip.at)
    button.style.setProperty('--duration', clip.duration)
    if (!save) return
    select(clip.id)
    if (!action) seek(clamp(grid(origin), clip.at, clip.at + clip.duration - 1 / plan.fps))
    else if (action.index === undefined || action.index !== videos.indexOf(clip)) Promise.resolve(edit([action])).catch(report)
  }

  on('pointerdown', e => {
    if (drag || e.button !== 0 || e.target.closest('[data-transition]') || !e.target.closest('.vc-track-bed,.vc-track-ruler')) return
    const button = e.target.closest('[data-track-clip]')
    const clip = button && clips.get(button.dataset.trackClip)
    if (button && (button.hasAttribute('data-original') || locked.has(clip.track))) return
    drag = { button, clip, pointerId: e.pointerId, origin: pointer(e), edge: e.target.dataset.trim }
    root.setPointerCapture(e.pointerId)
    if (!clip) move(e)
  })
  on('pointermove', move)
  on('pointerup', e => { if (drag?.pointerId === e.pointerId) finish(true) })
  on('lostpointercapture', e => { if (e.target === root && drag?.pointerId === e.pointerId) finish(false) })
  on('click', e => {
    if (e.target.dataset.transition) return transition(e.target.dataset.transition)
    const key = e.target.closest('[data-track-lock]')?.dataset.trackLock
    if (key) {
      if (locked.has(key)) locked.delete(key)
      else locked.add(key)
      render(plan, selected)
      return
    }
    const button = e.target.closest('[data-track-clip]')
    if (button) {
      const clip = clips.get(button.dataset.trackClip)
      select(clip.id)
      seek(e.detail ? clamp(grid(pointer(e)), clip.at, clip.at + clip.duration - 1 / plan.fps) : clip.at)
    }
  })
  on('keydown', e => {
    if (e.key === 'Escape' && drag) { finish(false); e.stopPropagation(); return }
    if (e.target !== ruler) return
    const step = e.shiftKey ? 1 : 1 / plan.fps
    const target = { Home: 0, End: plan.duration, ArrowLeft: now - step, ArrowRight: now + step }[e.key]
    if (target !== undefined) {
      e.preventDefault()
      e.stopPropagation()
      seek(clamp(grid(target), 0, plan.duration))
    }
  })
  on('wheel', e => {
    if (!e.ctrlKey) return
    e.preventDefault()
    zoom(Math.exp(-e.deltaY / 300))
  })

  function dragTarget(e) {
    const bed = e.target.closest('[data-track]')
    if (!bed || locked.has(bed.dataset.track)) return
    const track = bed.dataset.track
    const node = e.dataTransfer.types.includes(NODE)
    if (track === 'text' ? node || !e.dataTransfer.types.includes('text/plain') : !node) return
    const at = Math.max(0, magnet(pointer(e)))
    return { bed, track, ...(track === 'video' ? insertion(at) : { at }) }
  }

  function clearDrop() {
    root.classList.remove('vc-track-importing')
    lanes.querySelector('.vc-track-over')?.classList.remove('vc-track-over')
    marker.hidden = true
  }

  on('dragover', e => {
    clearDrop()
    root.classList.toggle('vc-track-importing', e.dataTransfer.types.includes(NODE) && !locked.has('overlay'))
    const target = dragTarget(e)
    if (!target) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    target.bed.classList.add('vc-track-over')
    mark(target.at)
  })
  on('dragleave', e => { if (!root.contains(e.relatedTarget)) clearDrop() })
  on('drop', async e => {
    const target = dragTarget(e)
    clearDrop()
    e.preventDefault()
    if (!target) return
    const { track, at, index } = target
    try {
      if (track === 'text') await edit([{ op: 'add', track, at, text: e.dataTransfer.getData('text/plain') }])
      else await dropAsset(e.dataTransfer.getData(NODE), track, at, index)
    } catch (error) { report(error) }
  })

  on('scroll', () => { if (plan) ticks() })
  const resizer = new ResizeObserver(() => resize())
  resizer.observe(root)
  return {
    render, position, zoom, get scale() { return scale }, fit: () => zoom(1 / scale), toggleSnap: () => (snap = !snap),
    destroy() {
      finish(false)
      controller.abort()
      resizer.disconnect()
      observer.disconnect()
      root.replaceChildren()
    },
  }
}

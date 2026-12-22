// Live preview: the composition runs in the browser with the HyperFrames runtime, so edits show at once without
// rendering. The host serves it at one address per window; each redraw loads a fresh frame under the visible one
// and swaps when its media is ready, keeping the playhead and play state.
import { t } from './lang.mjs'

const RUNTIME = 'vendor/hyperframe.runtime.iife.js', PACKAGE = [RUNTIME, 'vendor/gsap.min.js']
// Steady edits (typing a caption, dragging a slider) show as they go: this long after the first one, then one frame after another.
const STEADY = 50
// A frame that is not ready by then (a script error never reports ready) gives way to a newer edit.
const PATIENCE = 1500

export function previewDocument(html) {
  const tag = `<script src="${RUNTIME}"></script>`, end = html.lastIndexOf('</body>')
  return end < 0 ? html + tag : html.slice(0, end) + tag + html.slice(end)
}

/** The runtime and GSAP from this package, and every project asset at its own path; one lost original would fail them all. */
export function previewFiles(assets, missing = new Set()) {
  const files = Object.fromEntries(PACKAGE.map(path => [path, { source: 'package', path }]))
  for (const asset of assets) if (asset.path && !missing.has(asset.id)) files[asset.path] = asset.reference
  return files
}

/**
 * `onStatus` tells what the stage should say over the picture: 'loading' until the first frame, 'updating' while a redraw
 * takes long, 'ready', 'silent' (the html never started the runtime: a script error) or 'failed' with the error.
 */
export function livePreview(api, stage, { onState = () => {}, onStatus = () => {} } = {}) {
  const state = { time: 0, duration: 0, playing: false, muted: false }
  let url = null, shown = null, incoming = null, key = '', wanted = null, running = false, urgent = false, loadedAt = 0, delay = null, swapTimer = null, slowTimer = null, turnTimer = null
  const control = (frame, action, extra = {}) => frame?.contentWindow?.postMessage({ source: 'hf-parent', type: 'control', action, ...extra }, '*')
  function fit() {
    for (const frame of stage.querySelectorAll('iframe')) {
      const scale = Math.min(stage.clientWidth / frame.width, stage.clientHeight / frame.height) || 0
      frame.style.transform = `translate(-50%, -50%) scale(${scale})`
    }
  }
  new ResizeObserver(fit).observe(stage)
  /**
   * Chromium loses track of the focus when the first sandboxed frame appears in a focused page: the next key press would move
   * the focus to the app and the ones after it would be lost. Handing the focus over and back settles it.
   */
  function keepFocus() {
    if (!document.hasFocus()) return
    const held = document.activeElement
    window.parent.focus(); window.focus(); held?.focus({ preventScroll: true })
  }
  function swap(frame, status = 'ready') {
    if (frame !== incoming) return
    clearTimeout(swapTimer); clearTimeout(slowTimer); clearTimeout(turnTimer); incoming = null
    if (!shown) keepFocus()
    shown?.remove(); shown = frame; frame.classList.remove('incoming')
    // The length arrives while the frame is still under the old one, so it is applied here.
    if (wanted?.key === key) state.duration = Number(frame.dataset.duration)
    onStatus(status); onState(state)
    void run()
  }
  function load({ width, height, duration }) {
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts'); frame.allow = 'autoplay'; frame.referrerPolicy = 'no-referrer'
    frame.title = t({ ko: '미리보기', en: 'Preview' }); frame.tabIndex = -1; frame.width = width; frame.height = height; frame.className = 'incoming'
    frame.dataset.duration = duration
    incoming?.remove(); incoming = frame
    frame.src = url
    stage.append(frame); fit(); loadedAt = performance.now()
    // A composition that never reports ready (a script error) is still shown, so the page never sticks on the old one.
    clearTimeout(swapTimer); swapTimer = setTimeout(() => swap(frame, 'silent'), 8000)
    clearTimeout(turnTimer); turnTimer = setTimeout(() => { void run() }, PATIENCE)
  }
  const due = () => wanted && wanted.key !== key && (urgent || !incoming || performance.now() - loadedAt >= PATIENCE)
  async function run() {
    if (running || !due()) return
    running = true
    clearTimeout(slowTimer); slowTimer = setTimeout(() => onStatus(shown ? 'updating' : 'loading'), shown ? 600 : 0)
    try {
      while (due()) {
        urgent = false
        const next = wanted, content = { html: previewDocument(next.html), files: next.files }
        try { url = (url ? await api.preview.update(url, content) : await api.preview.open(content)).url }
        catch (e) {
          // An expired address (the window idled past its lease) gets a new one; other failures surface.
          if (!url) throw e
          url = null
          url = (await api.preview.open(content)).url
        }
        key = next.key
        load(next)
      }
    } catch (e) { clearTimeout(slowTimer); key = ''; wanted = null; onStatus('failed', e) } finally { running = false }
  }
  window.addEventListener('message', event => {
    const data = event.data
    if (data?.source !== 'hf-preview') return
    const frame = event.source === incoming?.contentWindow ? incoming : event.source === shown?.contentWindow ? shown : null
    if (!frame) return
    if (data.type === 'timeline' && Number.isFinite(data.durationSeconds)) {
      frame.dataset.duration = data.durationSeconds
      if (frame === shown && !incoming && wanted?.key === key) { state.duration = data.durationSeconds; onState(state) }
    }
    if (frame === incoming) {
      if (data.type === 'ready') {
        control(frame, 'set-muted', { muted: state.muted })
        control(frame, 'seek', { timeSeconds: state.time })
        if (state.playing) control(frame, 'play')
        clearTimeout(swapTimer); swapTimer = setTimeout(() => swap(frame), 400)
      }
      if (data.type === 'assets-ready') swap(frame)
    } else if (data.type === 'state') {
      state.time = data.currentTime ?? state.time; state.playing = !!data.isPlaying && !data.ended
      if (typeof data.muted === 'boolean') state.muted = data.muted
      onState(state)
    }
  })
  return {
    state,
    /**
     * Redraws; identical contents are skipped (false). `duration` holds until the frame reports its own. A wait of your own
     * starts over with every call and does not stand behind a frame that is still loading.
     */
    show({ html, files, width, height, duration }, wait = STEADY) {
      const next = { html, files, width, height, duration, key: JSON.stringify([html, files, width, height]) }
      if (next.key === (wanted?.key ?? key)) return false
      wanted = next
      state.duration = next.key === key && !incoming ? Number(shown.dataset.duration) : duration; onState(state)
      if (wait !== STEADY || !delay) { clearTimeout(delay); delay = setTimeout(() => { delay = null; urgent ||= wait !== STEADY; void run() }, wait) }
      return true
    },
    play() { if (state.duration && state.time >= state.duration - 0.05) control(shown, 'seek', { timeSeconds: 0 }); control(shown, 'play') },
    pause() { state.playing = false; control(shown, 'pause'); onState(state) },
    toggle() { if (state.playing) this.pause(); else this.play() },
    seek(seconds) { state.time = Math.max(0, Math.min(seconds, state.duration || seconds)); control(shown, 'seek', { timeSeconds: state.time }); onState(state) },
    mute(muted) { state.muted = muted; control(shown, 'set-muted', { muted }); onState(state) },
  }
}

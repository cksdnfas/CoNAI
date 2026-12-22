/** CoNAI web extension SDK v1 for administrator-trusted app extensions. */

/**
 * A new result (a generation, an extracted frame, a joined video) is listed before the library has made its picture, so
 * the first request for it can fail. A library picture that failed is asked for again for about a minute instead of
 * staying broken until the page is reloaded; it is hidden meanwhile.
 */
/** The plugin window's id once connected; `appUrl` adds it so a shared page's declared routes serve media to every viewer. */
let instanceId = ''
/**
 * A native media address for `<img>`, `<video>`, `<audio>` or a download link (`/api/images/<hash>/thumbnail`, …). It names
 * this plugin window, so on a page an administrator shared, the routes the package declares in `appRoutes` answer viewers
 * without that permission. Before the page connects (or on an older host) it returns the path unchanged.
 */
export function appUrl(path) {
  if (!instanceId || typeof path !== 'string' || !path.startsWith('/api/')) return path
  return `${path}${path.includes('?') ? '&' : '?'}conaiPluginInstance=${encodeURIComponent(instanceId)}`
}

/** Shown for a library picture that never came: its original is gone, or the library could not make a preview of it. */
const NO_PICTURE = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" fill="none" stroke="#8b8b93" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M36 36h22a4 4 0 0 1 4 4v18M60 62H38a4 4 0 0 1-4-4V38M34 56l8-8 14 14M34 34l28 28"/></svg>')}`
if (typeof document !== 'undefined') {
  document.addEventListener('error', event => {
    const img = event.target, source = img.tagName === 'IMG' ? img.getAttribute('src') ?? '' : ''
    const tries = Number(img.dataset?.conaiRetry ?? 0)
    if (!source.startsWith('/api/images/')) return
    if (tries >= 20) { img.dataset.conaiMissing = ''; img.src = NO_PICTURE; return }
    img.dataset.conaiRetry = tries + 1
    img.style.visibility = 'hidden'
    // Keeps the address's other parameters (the window id appUrl added) and only changes the retry counter.
    const retried = () => { const url = new URL(source, location.href); url.searchParams.set('retry', String(tries + 1)); return `${url.pathname}${url.search}` }
    setTimeout(() => { if (img.isConnected && img.getAttribute('src') === source) img.src = retried() }, 3000)
  }, true)
  document.addEventListener('load', event => { if (event.target.tagName === 'IMG' && event.target.dataset.conaiRetry) event.target.style.visibility = '' }, true)
}

/** The app's language ('ko' or 'en'). Read from the app's own document at load, so texts a module builds before connecting are right too. */
let language = 'ko'
if (typeof document !== 'undefined') {
  try { language = window.parent.document.documentElement.lang || 'ko' } catch { language = document.documentElement.lang || 'ko' }
  document.documentElement.lang = language
  // Texts written in the HTML: `data-en` holds the English text of an element (its icons stay), `data-en-<attribute>` that of an attribute.
  if (!language.startsWith('ko')) for (const root of [document, ...[...document.querySelectorAll('template')].map(template => template.content)]) for (const element of root.querySelectorAll('*')) {
    for (const { name, value } of [...element.attributes]) {
      // A button named by its tooltip says it once: `data-en-title` also replaces an equal aria-label.
      if (name === 'data-en-title' && element.getAttribute('aria-label') === element.title) element.setAttribute('aria-label', value)
      if (name.startsWith('data-en-')) element.setAttribute(name.slice(8), value)
      else if (name === 'data-en') {
        const text = [...element.childNodes].find(node => node.nodeType === 3 && node.data.trim())
        if (text) text.data = value
        else element.append(value)
      }
    }
  }
}
/** One text in the app's language: `t({ ko: '저장', en: 'Save' })`. */
export const t = ({ ko, en }) => language.startsWith('ko') ? ko : en ?? ko
/** A v4 UUID. crypto.randomUUID exists only on secure origins; a LAN address over HTTP has getRandomValues alone. */
export const uuid = () => typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, digit => (digit ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> digit / 4).toString(16))

const DENIED = { ko: '이 작업을 할 권한이 없어.', en: 'You are not allowed to do this.' }
/** What to show a person for a failed request: the server's own sentence, or one for its status. Never JSON or raw English in a Korean app. */
export function errorText(error, fallback = t({ ko: '문제가 생겼어. 잠시 뒤 다시 해줘.', en: 'Something went wrong. Try again in a moment.' })) {
  let text = typeof error === 'string' ? error : String(error?.message ?? '')
  // A native route's body can arrive whole: {"error":"…"} or {"error":{"message":"…"}}; a tool's as [{"type":"text","text":"Error: …"}].
  for (let depth = 0; depth < 4 && /^\s*[[{]/.test(text); depth++) {
    try {
      const parsed = JSON.parse(text), body = Array.isArray(parsed) ? parsed.find(part => part?.type === 'text') : parsed, inner = body?.error ?? body?.message ?? body?.text
      text = typeof inner === 'string' ? inner : typeof inner?.message === 'string' ? inner.message : ''
    } catch { break }
  }
  // The app names a missing right in English ("Permission required: content.read"), also inside a plugin's own sentence.
  text = text.replace(/^(?:\w*Error:\s*)+/, '').replace(/\bPermission required\b[^\n]*?(?= \/ |\n|$)|^Forbidden$/gi, t(DENIED))
  if (/^(failed to fetch|networkerror.*|load failed)$/i.test(text)) return t({ ko: '서버에 연결하지 못했어. 네트워크를 확인해줘.', en: 'Could not reach the server. Check the network.' })
  if (text && (/[가-힣]/.test(text) || !language.startsWith('ko'))) return text
  if (error?.name === 'TimeoutError') return t({ ko: '응답이 너무 늦어. 잠시 뒤 다시 해줘.', en: 'The answer took too long. Try again in a moment.' })
  const known = {
    401: { ko: '로그인이 끝났어. 다시 로그인해줘.', en: 'You are signed out. Sign in again.' },
    403: DENIED,
    404: { ko: '찾을 수 없어. 이미 지워졌을 수 있어.', en: 'Not found. It may already be deleted.' },
    409: { ko: '다른 곳에서 먼저 바뀌었어. 새로 읽고 다시 해줘.', en: 'It changed somewhere else first. Reload and try again.' },
    413: { ko: '파일이 너무 커.', en: 'The file is too large.' },
    429: { ko: '요청이 너무 많아. 잠시 뒤 다시 해줘.', en: 'Too many requests. Try again in a moment.' },
  }[error?.status]
  return known ? t(known) : error?.status >= 500 ? t({ ko: '서버에서 문제가 생겼어. 잠시 뒤 다시 해줘.', en: 'The server had a problem. Try again in a moment.' }) : fallback
}

/** Runs the work of a pressed button: it shows a spinner and takes no further press until the work ends. A failure goes to the caller. */
export async function busy(button, run) {
  if (button.getAttribute('aria-busy') === 'true') return
  button.setAttribute('aria-busy', 'true')
  try { return await run() } finally { button.removeAttribute('aria-busy') }
}

const rendered = new WeakMap()
/** The value each field was drawn with, to tell what the person changed from what only has the focus. */
const drawn = new WeakMap()
const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'
/**
 * Sets el's content only when the markup changed. The focused control (found again by its data-* attributes), its typed text,
 * caret and scroll, and open `details[data-keep]` sections survive the redraw, so a background refresh never costs the person
 * their place; a field they did not change takes its new value. With `neighbour`, a focused control the new content no longer has hands the focus to the one now in its place.
 * Escape anything a person or the server wrote before it goes into `html`.
 */
export function patch(el, html, { neighbour = false } = {}) {
  if (rendered.get(el) === html) return false
  rendered.set(el, html)
  const active = document.activeElement
  const field = active && active !== el && el.contains(active) ? active : null
  // A tooltip moved its title to data-tip, which the new markup does not have.
  const selector = field && field.tagName.toLowerCase() + [...field.attributes].filter(attr => attr.name.startsWith('data-') && attr.name !== 'data-tip').map(attr => `[${attr.name}="${CSS.escape(attr.value)}"]`).join('')
  const snap = field && {
    // Which one of several controls with the same attributes it was.
    nth: [...el.querySelectorAll(selector)].indexOf(field),
    value: field.value, changed: field.value !== drawn.get(field), start: field.selectionStart, end: field.selectionEnd, scroll: field.scrollTop,
    index: neighbour ? [...el.querySelectorAll(FOCUSABLE)].indexOf(field) : -1,
  }
  const open = new Set([...el.querySelectorAll('details[open][data-keep]')].map(item => item.dataset.keep))
  el.innerHTML = html
  for (const input of el.querySelectorAll('input, select, textarea')) drawn.set(input, input.value)
  el.querySelectorAll('details[data-keep]').forEach(item => { if (open.has(item.dataset.keep)) item.open = true })
  const same = snap ? el.querySelectorAll(selector) : [], next = same[snap?.nth] ?? same[0] ?? null
  if (snap && !next && snap.index >= 0) {
    const all = [...el.querySelectorAll(FOCUSABLE)]
    all[Math.min(snap.index, all.length - 1)]?.focus({ preventScroll: true })
  } else if (next) {
    if (snap.changed && next.value !== snap.value) {
      // Text typed while an earlier edit was saving is kept, and saved on leaving the field even if nothing more is typed.
      next.value = snap.value
      let saved = false
      next.addEventListener('change', () => { saved = true }, { once: true })
      next.addEventListener('blur', () => { if (!saved && next.isConnected) next.dispatchEvent(new Event('change', { bubbles: true })) }, { once: true })
    }
    next.focus({ preventScroll: true })
    try { if (snap.start !== null && snap.start !== undefined) next.setSelectionRange(snap.start, snap.end) } catch { /* not a text field */ }
    if (snap.scroll) next.scrollTop = snap.scroll
  }
  return true
}

/** The connected page's notices, for errors of a menu item; null before connecting. */
let ui = null
const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>'
const topLayerHost = el => el?.closest?.('dialog[open]') ?? document.body
let closedMenu = { anchor: null, at: 0 }
/**
 * Opens a menu under its button (or at a point: `{ x, y }`), a bottom sheet on phones. Items: `{ label, run, icon, hint, tone,
 * danger, disabled, checked }`, `{ heading }` or `'-'`; empty entries are skipped. `icon` is your own SVG markup, `tone` ('ok', 'warn'
 * or 'destructive') colours the hint. Arrow keys, Home, End and Escape work, focus goes back to the button, and pressing the
 * button again closes it. Returns a function that closes it.
 */
export function openMenu(anchor, items, { label } = {}) {
  // The press that just closed this button's menu must not open it again.
  if (closedMenu.anchor === anchor && performance.now() - closedMenu.at < 300) { closedMenu = { anchor: null, at: 0 }; return () => {} }
  const button = anchor instanceof Element ? anchor : null
  const menu = document.createElement('div')
  menu.className = 'conai-menu'; menu.popover = 'auto'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', label ?? button?.getAttribute('aria-label') ?? button?.textContent.trim() ?? t({ ko: '메뉴', en: 'Menu' }))
  const choice = items.some(item => item?.checked !== undefined)
  const close = () => { if (menu.isConnected) menu.hidePopover() }
  for (const item of items) {
    if (!item) continue
    if (item === '-') { menu.append(document.createElement('hr')); continue }
    if (item.heading) { const head = document.createElement('div'); head.className = 'conai-overline'; head.textContent = item.heading; menu.append(head); continue }
    const row = document.createElement('button')
    row.type = 'button'; row.tabIndex = -1; row.disabled = !!item.disabled
    row.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemradio')
    if (item.danger) row.className = 'destructive'
    if (item.checked !== undefined) row.setAttribute('aria-checked', String(!!item.checked))
    if (choice) { const mark = document.createElement('span'); mark.style.cssText = 'display:flex;flex:none;width:16px;height:16px'; if (item.checked) mark.innerHTML = CHECK; row.append(mark) }
    if (item.icon) row.insertAdjacentHTML('beforeend', item.icon)
    const text = document.createElement('span'); text.className = 'conai-menu-label'; text.textContent = item.label; row.append(text)
    if (item.hint) { const hint = document.createElement('span'); hint.className = `conai-menu-hint ${item.tone ?? ''}`; hint.textContent = item.hint; row.append(hint) }
    row.addEventListener('click', () => { close(); /* the item may open the next menu here */ closedMenu = { anchor: null, at: 0 }; Promise.resolve().then(() => item.run?.()).catch(error => { if (error?.name !== 'AbortError') ui?.notify(errorText(error), { tone: 'error' }) }) })
    menu.append(row)
  }
  const sheet = matchMedia('(max-width: 599px)').matches
  menu.classList.toggle('sheet', sheet)
  topLayerHost(button).append(menu)
  menu.addEventListener('beforetoggle', event => {
    if (event.newState !== 'closed') return
    closedMenu = { anchor, at: performance.now() }
    if (button?.hasAttribute('aria-expanded')) button.setAttribute('aria-expanded', 'false')
  })
  menu.addEventListener('toggle', event => { if (event.newState === 'closed') { window.removeEventListener('blur', close); menu.remove() } })
  menu.addEventListener('keydown', event => {
    if (event.key === 'Tab') { event.preventDefault(); close(); return }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault(); event.stopPropagation()
    const rows = [...menu.querySelectorAll('button:not(:disabled)')], at = rows.indexOf(document.activeElement)
    rows[event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : (at + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus()
  })
  menu.showPopover()
  if (!sheet) {
    const at = button ? button.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y }
    const { offsetWidth: width, offsetHeight: height } = menu
    // From the button's left edge, or its right edge when that would leave the screen; above it when there is no room below.
    const left = at.left + width <= innerWidth - 8 ? at.left : at.right - width
    const top = at.bottom + 4 + height <= innerHeight - 8 ? at.bottom + 4 : at.top - 4 - height
    menu.style.left = `${Math.max(8, Math.min(left, innerWidth - width - 8))}px`
    menu.style.top = `${Math.max(8, Math.min(top, innerHeight - height - 8))}px`
  }
  if (button?.hasAttribute('aria-haspopup')) button.setAttribute('aria-expanded', 'true')
  menu.querySelector('button[aria-checked=true], button:not(:disabled)')?.focus({ preventScroll: true })
  // A press on the app around the frame does not reach this document.
  window.addEventListener('blur', close)
  return close
}

/** The tooltip of icon buttons (their `title`, or `data-tip` on anything): hover, keyboard focus, and a long press on touch. */
function installTips() {
  let tip = null, owner = null, pressed = '', timer, resized
  const target = node => node?.closest?.('.conai-icon-button[title], [data-tip]')
  const text = el => el.title || el.dataset.tip
  const hide = () => { clearTimeout(timer); resized?.disconnect(); owner = null; tip?.remove(); tip = null }
  const claim = el => {
    hide(); owner = el
    // The browser's own bubble would show too; the text moves to data-tip and stays the accessible name.
    if (el.title) { if (!el.hasAttribute('aria-label')) el.setAttribute('aria-label', el.title); el.dataset.tip = el.title; el.removeAttribute('title') }
  }
  const show = el => {
    if (!el.isConnected || owner !== el || !el.dataset.tip) return
    tip = document.createElement('div'); tip.className = 'conai-tip'; tip.popover = 'manual'; tip.setAttribute('aria-hidden', 'true'); tip.textContent = el.dataset.tip
    const host = topLayerHost(el)
    host.append(tip); tip.showPopover()
    const place = () => {
      const at = el.getBoundingClientRect(), { offsetWidth: width, offsetHeight: height } = tip
      tip.style.left = `${Math.max(4, Math.min(at.left + at.width / 2 - width / 2, innerWidth - width - 4))}px`
      tip.style.top = `${at.bottom + 6 + height <= innerHeight ? at.bottom + 6 : Math.max(4, at.top - 6 - height)}px`
    }
    place()
    // A centred dialog that fills after opening moves its buttons.
    if (host !== document.body) { resized = new ResizeObserver(() => { if (tip) place() }); resized.observe(host) }
  }
  document.addEventListener('pointerover', event => {
    const el = event.pointerType === 'touch' ? null : target(event.target)
    if (!el) pressed = ''
    if (el && el !== owner && text(el) !== pressed) { claim(el); timer = setTimeout(show, 400, el) } else if (!el && owner) hide()
  })
  // A pressed button (or the one redrawn in its place) shows no tooltip over what it opened until the pointer has left it.
  document.addEventListener('pointerdown', event => { const el = target(event.target); pressed = el ? text(el) : ''; hide() }, true)
  document.addEventListener('pointerout', event => { if (!event.relatedTarget) hide() })
  document.addEventListener('focusin', event => { const el = event.target.matches?.(':focus-visible') ? target(event.target) : null; if (el && el !== owner) { claim(el); /* not inside the closing of a menu that hands the focus back */ timer = setTimeout(show, 0, el) } })
  document.addEventListener('contextmenu', event => { const el = event.pointerType === 'touch' ? target(event.target) : null; if (el) { event.preventDefault(); claim(el); show(el); timer = setTimeout(hide, 1800) } })
  for (const name of ['focusout', 'keydown']) document.addEventListener(name, () => { if (owner) hide() }, true)
  document.addEventListener('scroll', () => { if (tip) hide() }, true)
  window.addEventListener('blur', hide)
}
/** Arrow keys, Home and End inside .conai-tabs and .conai-segmented; a `role="tab"` opens as it takes the focus. */
function installTabKeys() {
  document.addEventListener('keydown', event => {
    const list = event.target.closest?.('.conai-tabs, .conai-segmented')
    if (!list || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    const buttons = [...list.querySelectorAll(':scope > button:not(:disabled)')].filter(button => getComputedStyle(button).display !== 'none'), at = buttons.indexOf(event.target)
    if (at < 0) return
    event.preventDefault()
    const next = buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (at + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length]
    next.focus(); if (next.getAttribute('role') === 'tab') next.click()
  })
}
if (typeof document !== 'undefined') { installTips(); installTabKeys() }

/** Notices drawn in the page itself, for a host without ui.notify. */
function drawToast(message, { tone, action, key, durationMs }) {
  let host = document.querySelector('.conai-toasts')
  if (!host) { host = document.createElement('div'); host.className = 'conai-toasts'; document.body.append(host) }
  if (key) host.querySelector(`[data-key="${CSS.escape(key)}"]`)?.remove()
  if (!message) return
  const card = document.createElement('div')
  card.className = `conai-toast${tone === 'error' ? ' error' : ''}`; card.setAttribute('role', tone === 'error' ? 'alert' : 'status')
  if (key) card.dataset.key = key
  const text = document.createElement('span'); text.textContent = message; card.append(text)
  if (action) { const run = document.createElement('button'); run.className = 'ghost'; run.textContent = action.label; run.addEventListener('click', () => { card.remove(); action.run() }); card.append(run) }
  const close = document.createElement('button'); close.className = 'conai-icon-button sm'; close.title = t({ ko: '닫기', en: 'Close' }); close.setAttribute('aria-label', close.title)
  close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>'
  close.addEventListener('click', () => card.remove()); card.append(close); host.append(card)
  while (host.children.length > 3) host.firstChild.remove()
  setTimeout(() => card.remove(), durationMs ?? (action ? 10_000 : tone === 'error' ? 8000 : 2800))
}
/** A yes-or-no dialog drawn in the page itself, for a host without ui.confirm. */
function drawConfirm({ title, description, confirmLabel, cancelLabel, danger }) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog'), heading = document.createElement('h2'), foot = document.createElement('div')
    heading.textContent = title; foot.className = 'conai-dialog-foot'; dialog.append(heading)
    if (description) { const text = document.createElement('p'); text.className = 'muted'; text.textContent = description; dialog.append(text) }
    for (const [text, answer, look] of [[cancelLabel ?? t({ ko: '취소', en: 'Cancel' }), false, 'ghost'], [confirmLabel ?? t({ ko: '확인', en: 'OK' }), true, danger ? 'destructive' : 'primary']]) {
      const button = document.createElement('button'); button.type = 'button'; button.className = look; button.textContent = text
      button.addEventListener('click', () => { dialog.returnValue = String(answer); dialog.close(String(answer)) }); foot.append(button)
    }
    dialog.append(foot); document.body.append(dialog)
    dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue === 'true') })
    dialog.showModal()
  })
}

/** The app's current colours and fonts as `--conai-*` variables for conai-plugin.css. Without a theme (older host) its dark defaults stay. */
const fontFaces = new Set()
function applyTheme(theme) {
  if (!theme || typeof theme !== 'object') return
  const root = document.documentElement
  // The app's own font files; without them letters and numbers change shape at the frame edge.
  for (const { family, src, weight, style, unicodeRange } of Array.isArray(theme.fonts) ? theme.fonts.slice(0, 40) : []) {
    const key = `${family}|${src}|${unicodeRange}`
    if (fontFaces.has(key)) continue
    fontFaces.add(key)
    try { document.fonts.add(new FontFace(family, src, { weight, style, unicodeRange, display: 'swap' })) } catch { /* the fallback fonts stay */ }
  }
  if (theme.vars && typeof theme.vars === 'object') {
    for (const [key, value] of Object.entries(theme.vars)) {
      if (/^[a-z][a-z-]{0,39}$/.test(key) && typeof value === 'string' && value.length <= 200 && !/[;{}<>]/.test(value)) root.style.setProperty(`--conai-${key}`, value)
    }
  }
  if (theme.scheme === 'dark' || theme.scheme === 'light') { root.style.colorScheme = theme.scheme; root.dataset.theme = theme.scheme }
}

const closedError = () => new Error(t({ ko: '화면 연결이 끊겼어. 다시 열어줘.', en: 'Plugin connection closed' }))
export function connectPlugin(handlers = {}) {
  return new Promise((resolve, reject) => {
    const connectionTimeout = setTimeout(() => { window.removeEventListener('message', connect); reject(new Error(t({ ko: '앱과 연결하지 못했어. 다시 열어줘.', en: 'Plugin host did not connect' }))) }, 30000)
    function connect(event) {
      if (event.source !== window.parent || event.data?.type !== 'conai-plugin-connect' || event.data.version !== 1 || event.ports.length !== 1) return
      window.removeEventListener('message', connect)
      clearTimeout(connectionTimeout)
      applyTheme(event.data.theme)
      if (typeof event.data.instance === 'string' && /^[a-f0-9]{48}$/.test(event.data.instance)) instanceId = event.data.instance
      if (typeof event.data.language === 'string') document.documentElement.lang = language = event.data.language
      if (event.data.layout === 'app') document.documentElement.dataset.layout = 'app'
      const notices = new Map(), bars = new Set()
      let barSizes = null
      const port = event.ports[0], pending = new Map(), saved = new Set(), listeners = new Map(), actions = new Map()
      let closed = false
      // Snapshots follow typing: the first goes at once, then the newest one every 100 ms at most.
      let queued = null, timer = null
      const flush = () => {
        timer = null
        if (!queued || closed) return
        const next = queued; queued = null
        port.postMessage({ type: 'snapshot', snapshot: typeof next === 'function' ? next() : next })
        timer = setTimeout(flush, 100)
      }
      const api = {
        files: event.data.files, workspace: event.data.workspace, language: event.data.language,
        host: { features: event.data.features || [], nativeApiRoots: event.data.nativeApiRoots || [] },
        supports(feature) { return api.host.features.includes(feature) },
        request(method, args, options = {}) {
          if (closed) return Promise.reject(closedError())
          if (options.signal?.aborted) return Promise.reject(options.signal.reason || new DOMException('Cancelled', 'AbortError'))
          return new Promise((resolve, reject) => {
            const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
            const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.min(2_147_483_647, options.timeoutMs) : 0
            const cleanup = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', abort); pending.delete(id) }
            const cancel = reason => { port.postMessage({ type: 'cancel', id }); cleanup(); reject(reason) }
            const abort = () => cancel(options.signal.reason || new DOMException('Cancelled', 'AbortError'))
            const timer = timeoutMs ? setTimeout(() => cancel(new DOMException(t({ ko: '응답이 너무 늦어. 이미 처리됐을 수 있으니 확인하고 다시 해줘.', en: 'Host request timed out; check job status before retrying a change' }), 'TimeoutError')), timeoutMs) : undefined
            pending.set(id, { resolve, reject, cleanup })
            options.signal?.addEventListener('abort', abort, { once: true })
            try { port.postMessage({ type: 'request', id, method, args, timeoutMs }) }
            catch (error) { cleanup(); reject(error) }
          })
        },
        /** The page's state for the app and a connected chat: an object, or a function building it when it is sent. Call it on every change. */
        publish(snapshot) { if (closed) return; queued = snapshot; if (!timer) flush() },
        onSaved(listener) { saved.add(listener); return () => saved.delete(listener) },
      }
      api.ui = ui = {
        /**
         * A short notice in the app's own place. `tone: 'error'` stays longer; `action: { label, run }` adds one button (undo,
         * retry); a notice with the same `key` is replaced instead of stacked, and an empty message with its `key` takes it away.
         */
        notify(message, { tone = 'info', action, key, durationMs } = {}) {
          if (!message && !key) return
          const text = String(message ?? '').slice(0, 500), options = { tone, action, key, durationMs }
          if (!api.supports('ui.notify')) { drawToast(text, options); return }
          const id = action ? uuid() : undefined
          if (action) { notices.set(id, action.run); if (notices.size > 20) notices.delete(notices.keys().next().value) }
          void api.request('ui.notify', { message: text, tone, key, durationMs, id, actionLabel: action?.label }).catch(() => drawToast(text, options))
        },
        /** The app's yes-or-no dialog; resolves true only for the confirm button. `danger` is for deleting and overwriting. */
        confirm: ({ title, description, confirmLabel, cancelLabel, danger = false }) => api.supports('ui.confirm')
          ? api.request('ui.confirm', { title, description, confirmLabel, cancelLabel, danger })
          : drawConfirm({ title, description, confirmLabel, cancelLabel, danger }),
        /** Call it once the first screen is drawn: an "app" page stays under the app's loading cover until then. */
        ready() { port.postMessage({ type: 'ready' }) },
        /** The app's notices stay above this bar at the bottom of the page (its main button, an input) for as long as it shows. */
        keepClear(bar) {
          bars.add(bar)
          barSizes ??= new ResizeObserver(() => port.postMessage({ type: 'bar', height: Math.max(0, ...[...bars].map(item => !item.offsetHeight ? 0
            : item.tagName !== 'DIALOG' ? innerHeight - item.getBoundingClientRect().top : matchMedia('(max-width: 599px)').matches ? item.offsetHeight : 0)) }))
          barSizes.observe(bar)
        },
        /** Opens the page again from the start; the app asks first when the last snapshot was `dirty`. */
        // An older host drops a frame that loads twice, so there the app itself is loaded again.
        reopen: () => api.supports('ui.reopen') ? api.request('ui.reopen', {}) : window.parent.location.reload(),
      }
      // On phones a dialog is a sheet at the bottom: a notice moves above it instead of covering its title.
      if (typeof document !== 'undefined') for (const dialog of document.querySelectorAll('dialog')) api.ui.keepClear(dialog)
      api.app = {
        /** See appUrl: a native media address that names this window. */
        url: appUrl,
        tools: (query = {}, options) => api.request('app.tools', query, options),
        call: (tool, args = {}, requestId = uuid(), options) => api.request('app.call', { tool, arguments: args, requestId }, options),
        run: (action, args = {}, requestId = uuid(), options) => api.request('app.action', { action, arguments: args, requestId }, options),
        getRequest: (requestId, options) => api.request('app.getRequest', { requestId }, options),
        cancel: (requestId, options) => api.request('app.cancel', { requestId }, options),
        /** Native JSON, multipart and streaming responses; exactly the native route's permission/revision rules. Never automatically retries. */
        async fetch(path, options = {}) {
          if (!api.supports('app.fetch')) throw new Error('This host does not support app.fetch; update CoNAI')
          const { body, headers, method, signal, timeoutMs } = options
          const input = { path, method, headers: Object.fromEntries(new Headers(headers)) }
          if (body instanceof FormData) input.form = [...body].map(([name, value]) => ({ name, value, ...(value instanceof Blob ? { filename: value.name || 'upload' } : {}) }))
          else if (body !== undefined) input.body = body
          const result = await api.request('app.fetch', input, { signal, timeoutMs })
          let stream = result.body
          if (stream && signal) {
            const reader = stream.getReader()
            let target, ended = false
            const abort = () => { if (ended) return; ended = true; void reader.cancel(signal.reason).catch(() => {}); target?.error(signal.reason || new DOMException('Cancelled', 'AbortError')); signal.removeEventListener('abort', abort) }
            stream = new ReadableStream({
              start(controller) { target = controller; signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort() },
              async pull(controller) { try { const next = await reader.read(); if (ended) return; if (next.done) { ended = true; signal.removeEventListener('abort', abort); controller.close() } else controller.enqueue(next.value) } catch (error) { if (!ended) { ended = true; signal.removeEventListener('abort', abort); controller.error(error) } } },
              async cancel(reason) { ended = true; signal.removeEventListener('abort', abort); await reader.cancel(reason) },
            })
          }
          return new Response(stream, { status: result.status, statusText: result.statusText, headers: result.headers })
        },
        download: (path, filename) => api.request('app.download', { path, filename }),
      }
      const pause = (ms, signal) => new Promise((resolve, reject) => {
        const done = () => { signal?.removeEventListener('abort', abort); resolve() }
        const timer = setTimeout(done, ms)
        const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal.reason || new DOMException('Cancelled', 'AbortError')) }
        signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
      })
      const wait = async (get, id, options = {}) => {
        const deadline = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Date.now() + options.timeoutMs : null
        while (true) {
          const state = await get(id, { ...options, timeoutMs: deadline === null ? 0 : Math.max(1, deadline - Date.now()) })
          if (['pending', 'completed', 'failed', 'cancelled'].includes(state.status)) return state
          if (deadline !== null && Date.now() >= deadline) throw new DOMException(t({ ko: '아직 끝나지 않았어. 잠시 뒤 다시 확인해줘.', en: 'Wait timed out; query the same job again' }), 'TimeoutError')
          await pause(1000, options.signal)
        }
      }
      api.app.wait = (id, options) => wait(api.app.getRequest, id, options)
      api.storage = {
        get: key => api.request('storage.get', { key }),
        set: (key, value, revision = null) => api.request('storage.set', { key, value, revision }),
        delete: (key, revision) => api.request('storage.delete', { key, revision }),
      }
      api.media = { open: (artifactId, options) => api.request('media.open', { artifactId }, options) }
      /** Host library modal; selection returns references, never media access grants. Cancel returns []. */
      api.pickMedia = (input = {}, options) => api.request('pickMedia', input, options)
      /** A live HTML document to frame inside this page: `files` maps relative paths to media references or this package's files. update() keeps the address. */
      api.preview = {
        open: ({ html, files = {} }, options) => api.request('preview.open', { html, files }, options),
        update: (url, { html, files = {} }, options) => api.request('preview.update', { url, html, files }, options),
      }
      api.navigation = { open: path => api.request('navigation.open', { path }), openChat: threadId => api.request('navigation.openChat', { threadId }) }
      api.events = { on(name, listener) {
        if (typeof listener !== 'function') throw new TypeError('events.on(name, listener)')
        if (!listeners.size) void api.request('events.subscribe', { enabled: true }).catch(error => listener({ name: 'error', message: error.message }))
        const group = listeners.get(name) || new Set(); group.add(listener); listeners.set(name, group)
        return () => { group.delete(listener); if (!group.size) listeners.delete(name); if (!listeners.size) void api.request('events.subscribe', { enabled: false }).catch(() => {}) }
      } }
      /** Plugins with a server module: send `body` to its `conai.onRequest` handler and get its answer. */
      api.server = (body, options) => api.request('server.request', { body }, options)
      /** Where the page is shown: null on its own page, `{ kind: 'generation-block', surface }` inside a generation layout. */
      api.context = event.data.context || null
      /** What opened the page besides files: `{ image: { compositeHash } }` from an image's detail view (`opensImages` pages), `{ video: { compositeHash } }` from a video's (`opensVideos` pages), else null. */
      api.launch = event.data.launch || null
      /** Inside a layout block: the screen's form (`{ title, fields }`, or null) and filling some of its inputs by field id. */
      api.page = {
        form: options => api.request('page.form.get', {}, options),
        fill: (values, options) => api.request('page.form.fill', { values }, options),
      }
      /** Profile replies using the current account; no server module required. Reuse requestId only for the same turn. */
      api.llm = {
        profiles: options => api.request('llm.profiles', {}, options),
        profile: (input, options) => api.request('llm.profile', input, options),
        measure: (input, options) => api.request('llm.measure', input, options),
        decide: (input, options) => api.request('llm.decide', input, options),
        judgeTurn: (input, options) => api.request('llm.judgeTurn', input, options),
        asset: (input, options) => api.request('llm.asset', input, options),
        start: (input, options) => api.request('llm.start', input, options),
        room: (input, options) => api.request('llm.room', input, options),
        forgetRooms: (input, options) => api.request('llm.forgetRooms', input, options),
        discard: (input, options) => api.request('llm.discard', input, options),
        get: (jobId, options) => api.request('llm.get', { jobId }, options),
        cancel: (jobId, options) => api.request('llm.cancel', { jobId }, options),
      }
      api.llm.wait = (id, options) => wait(api.llm.get, id, options)
      port.onmessage = async ({ data }) => {
        if (data?.type === 'response') {
          const request = pending.get(data.id)
          if (!request) return
          request.cleanup()
          if (data.error) request.reject(Object.assign(new Error(data.error), data.errorInfo || {}))
          else request.resolve(data.result)
        } else if (data?.type === 'closed') {
          closed = true; clearTimeout(timer); queued = null
          for (const request of pending.values()) { request.cleanup(); request.reject(closedError()) }
          for (const controller of actions.values()) controller.abort()
          actions.clear()
          listeners.clear()
        } else if (data?.type === 'event') {
          for (const listener of new Set([...(listeners.get(data.event?.name) || []), ...(listeners.get('*') || [])])) {
            try { listener(data.event) } catch (error) { console.error(error) }
          }
        } else if (data?.type === 'action-cancel') {
          actions.get(data.id)?.abort()
          actions.delete(data.id)
        } else if (data?.type === 'action') {
          const controller = new AbortController()
          actions.set(data.id, controller)
          try {
            const handler = handlers[data.actionId]
            if (typeof handler !== 'function') throw new Error('Unknown extension action')
            await handler(data.args, { signal: controller.signal })
            controller.signal.throwIfAborted()
            port.postMessage({ type: 'action-result', id: data.id })
          } catch (error) { port.postMessage({ type: 'action-result', id: data.id, error: error instanceof Error ? error.message : String(error) }) }
          finally { actions.delete(data.id) }
        } else if (data?.type === 'saved') {
          for (const listener of saved) listener(data)
        } else if (data?.type === 'theme') {
          applyTheme(data.theme)
        } else if (data?.type === 'notice-action') {
          const run = notices.get(data.id)
          notices.delete(data.id)
          Promise.resolve().then(() => run?.()).catch(error => ui.notify(errorText(error), { tone: 'error' }))
        }
      }
      port.start(); resolve(api)
    }
    window.addEventListener('message', connect)
  })
}

import { appUrl } from './conai-plugin.js'
import { t, count } from './lang.mjs'
export const $ = id => document.getElementById(id)
export const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
export const names = {
  image: t({ ko: '이미지', en: 'Image' }), video: t({ ko: '영상', en: 'Video' }), audio: t({ ko: '소리', en: 'Audio' }), bundle: t({ ko: '레퍼런스 번들', en: 'Reference bundle' }),
  cut: t({ ko: '영상 컷', en: 'Cut' }), frame: t({ ko: '프레임', en: 'Frame' }), gen: t({ ko: '생성 노드', en: 'Generation node' }),
}
export const ports = {
  start: t({ ko: '시작 프레임', en: 'Start frame' }), end: t({ ko: '끝 프레임', en: 'End frame' }), ref_image: t({ ko: '참조 이미지', en: 'Reference image' }), ref_video: t({ ko: '참조 영상', en: 'Reference video' }),
  ref_audio: t({ ko: '참조 소리', en: 'Reference audio' }), refmod: t({ ko: '번들', en: 'Bundle' }), image: t({ ko: '입력 이미지', en: 'Input image' }),
}
/** What a generation node makes (a profile's output kind). */
export const outputNames = { video: names.video, image: names.image, audio: names.audio }
export const reviewNames = { pending: t({ ko: '대기', en: 'Pending' }), pass: t({ ko: '통과', en: 'Pass' }), redo: t({ ko: '다시', en: 'Redo' }) }
export const statusNames = {
  preparing: t({ ko: '준비 중', en: 'Preparing' }), submitting: t({ ko: '제출 중', en: 'Submitting' }), starting: t({ ko: '시작 중', en: 'Starting' }), pending: t({ ko: '대기', en: 'Queued' }),
  queued: t({ ko: '대기', en: 'Queued' }), running: t({ ko: '진행 중', en: 'Running' }), processing: t({ ko: '처리 중', en: 'Processing' }), completed: t({ ko: '완료', en: 'Completed' }),
  failed: t({ ko: '실패', en: 'Failed' }), cancelled: t({ ko: '취소됨', en: 'Cancelled' }), proposed: t({ ko: '제안', en: 'Proposed' }), discarded: t({ ko: '폐기됨', en: 'Discarded' }),
}
export const assetStates = {
  ready: [t({ ko: '확인됨', en: 'Verified' }), 'ok'], changed: [t({ ko: '변경됨', en: 'Changed' }), 'warn'], 'no-permission': [t({ ko: '권한 없음', en: 'No access' }), 'destructive'],
  missing: [t({ ko: '없음', en: 'Missing' }), 'destructive'], unverified: [t({ ko: '확인 실패', en: 'Not verified' }), 'warn'],
}
export const badge = (label, cls = '') => `<span class="badge ${cls}">${esc(label)}</span>`
export const statusBadge = status => badge(statusNames[status] ?? status, status === 'completed' ? 'ok' : status === 'failed' ? 'destructive' : '')
export const assetBadge = check => check ? badge(...(assetStates[check.status] ?? [check.status])) : ''
export const progressText = progress => progress?.total ? `${progress.processed}/${progress.total}` : ''
export const seconds = value => `${Number(Number(value).toFixed(1))}${t({ ko: '초', en: 's' })}`
export const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
export const isTerminal = status => ['completed', 'failed', 'cancelled'].includes(status)
/** 0..1 from a progress that may be a ratio, a percentage or { processed, total }; null while unknown. */
export const fraction = progress => typeof progress === 'number' ? (progress > 1 ? progress / 100 : progress) : progress?.total ? progress.processed / progress.total : null
// 16px line icons (24-box paths, currentColor) for the icon buttons; a text glyph is never used as an icon.
const ICONS = {
  split: '<path d="M8 9l12 12M8 15l12-12M9 6a3 3 0 1 1-6 0 3 3 0 1 1 6 0M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0"/>',
  trim: '<path d="M5 4v16M19 4v16M2 7h6M16 17h6M9 12h6"/>',
  undo: '<path d="M4 10h10a6 6 0 0 1 0 12h-1M9 4 3 10l6 6"/>',
  redo: '<path d="M20 10H10a6 6 0 0 0 0 12h1m4-18 6 6-6 6"/>',
  prev: '<path d="M5 5v14M19 5l-11 7 11 7z" fill="currentColor"/>',
  next: '<path d="M19 5v14M5 5l11 7L5 19z" fill="currentColor"/>',
  unlock: '<path d="M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0"/>',
  lock: '<path d="M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3"/>',
  snap: '<path d="M5 4v9a7 7 0 0 0 14 0V4h-5v9a2 2 0 0 1-4 0V4zM5 8h5m4 0h5"/>',
  video: '<path d="M3 5h13v14H3zM16 10l5-3v10l-5-3"/>',
  type: '<path d="M5 7V4h14v3m-7-3v16m-4 0h8"/>',
  center: '<path d="M3 5h18M6 10h12M3 15h18M6 20h12"/>',
  play: '<path d="M7 4.5l12 7.5-12 7.5z" fill="currentColor"/>',
  pause: '<path d="M7 4h3.5v16H7zM13.5 4H17v16h-3.5z" fill="currentColor" stroke="none"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor"/>',
  volume: '<path d="M11 5L6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 010 7M18.5 5.5a9 9 0 010 13"/>',
  mute: '<path d="M11 5L6 9H2v6h4l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/>',
  repeat: '<path d="M17 2l4 4-4 4"/><path d="M3 11V9a3 3 0 013-3h15"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v2a3 3 0 01-3 3H3"/>',
  down: '<path d="M6 9l6 6 6-6"/>', up: '<path d="M6 15l6-6 6 6"/>', left: '<path d="M15 6l-6 6 6 6"/>', right: '<path d="M9 6l6 6-6 6"/>',
  maximize: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  x: '<path d="M18 6L6 18M6 6l12 12"/>',
  more: '<circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/>',
  link: '<path d="M10 13a5 5 0 007.5.5l3-3a5 5 0 00-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 00-7.5-.5l-3 3a5 5 0 007 7l1.7-1.7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>',
  fit: '<path d="M8 3H5a2 2 0 00-2 2v3M21 8V5a2 2 0 00-2-2h-3M3 16v3a2 2 0 002 2h3M16 21h3a2 2 0 002-2v-3"/>',
  arrange: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  edges: '<circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M8.3 10.9l7.4-3.8M8.3 13.1l7.4 3.8"/>',
  star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
  panel: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
  trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
  check: '<path d="M5 12l5 5 9-10"/>',
  checks: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.5"/>',
  alert: '<path d="M12 4L2.5 20h19zM12 10v4.5M12 17.3v.2"/>',
  tracks: '<path d="M3 6h11M8 12h13M3 18h8"/>',
  export: '<path d="M12 15V4M7.5 8.5L12 4l4.5 4.5M5 14v5h14v-5"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v11h14V9M10 13h4"/>',
  dice: '<rect x="3.5" y="3.5" width="17" height="17" rx="3"/><circle cx="8.5" cy="8.5" r="1.3" fill="currentColor" stroke="none"/><circle cx="15.5" cy="15.5" r="1.3" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h4M12 17h8"/><circle cx="16" cy="7" r="2"/><circle cx="10" cy="17" r="2"/>',
  refresh: '<path d="M20 12a8 8 0 11-2.3-5.7L20 8.6"/><path d="M20 3.5v5.1h-5.1"/>',
  open: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 01-1 1H5a1 1 0 01-1-1V7a1 1 0 011-1h5"/>',
  upscale: '<rect x="3" y="11" width="10" height="10" rx="1.5"/><path d="M13 3h8v8M21 3l-8.5 8.5"/>',
  frame: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-9 8"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  move: '<path d="M4 12h14M13 6l6 6-6 6"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
}
/** A square icon-only button: the label is its name for assistive technology and its tooltip. */
export const iconButton = (name, label, attrs = '', cls = '') => `<button type="button" class="conai-icon-button${cls ? ` ${cls}` : ''}" ${attrs} aria-label="${esc(label)}" title="${esc(label)}">${icon(name)}</button>`
export const icon = (name, size = 16) => `<svg class="vc-icon" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`
/** Fills every `[data-icon]` control of the static page with its icon. */
export function fillIcons() { document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon) }) }
// appUrl names this window, so a shared page serves media to viewers without the library permission.
export const fileUrl = hash => appUrl(`/api/images/${encodeURIComponent(hash)}/file`)
export const thumbUrl = hash => appUrl(`/api/images/${encodeURIComponent(hash)}/thumbnail`)
export const audioUrl = id => appUrl(`/api/audio/candidates/${encodeURIComponent(id)}/file`)
export const sourceUrl = ref => ref?.source === 'library' ? fileUrl(ref.compositeHash) : ref?.source === 'audio' ? audioUrl(ref.candidateId)
  : ref?.source === 'files' ? appUrl(`/api/files/${encodeURIComponent(ref.fileId)}/download`) : ''
export function ago(value) {
  // SQLite timestamps are UTC without a zone marker.
  const time = new Date(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? `${value.replace(' ', 'T')}Z` : value).getTime()
  if (!Number.isFinite(time)) return ''
  const diff = Math.max(0, Date.now() - time) / 1000
  if (diff < 60) return t({ ko: '방금 전', en: 'just now' })
  if (diff < 3600) return t({ ko: `${Math.floor(diff / 60)}분 전`, en: `${Math.floor(diff / 60)} min ago` })
  if (diff < 86400) return t({ ko: `${Math.floor(diff / 3600)}시간 전`, en: `${Math.floor(diff / 3600)} hr ago` })
  if (diff < 86400 * 30) return t({ ko: `${Math.floor(diff / 86400)}일 전`, en: `${count(Math.floor(diff / 86400), 'day')} ago` })
  return new Date(time).toLocaleDateString(document.documentElement.lang)
}
/** "3.4초", "1분 20초": a length in words. */
export const lengthText = value => {
  const minutes = Math.floor(Math.round(value) / 60), rest = Math.round(value) % 60
  return value < 60 ? seconds(value) : t({ ko: `${minutes}분 ${rest}초`, en: `${minutes}m ${rest}s` })
}
export const phone = () => window.innerWidth < 600

// ---- the browser's back button closes what is open (a sheet, the viewer, the project) before it leaves the page ----
const held = new Map()
let depth = 0, spare = null
/** Holds one step of history under `name` while `open`; going back calls `close`. Closing it by hand gives the step back. */
export function holdBack(name, open, close) {
  if (Boolean(open) === held.has(name)) return
  if (open) {
    // What opens as another layer closes takes over its step: going back lands later and would close the new one.
    if (spare !== null) { held.set(name, { depth: spare, close }); spare = null; return }
    held.set(name, { depth: ++depth, close }); history.pushState({ vc: depth }, '')
    return
  }
  const step = held.get(name)
  held.delete(name)
  if (history.state?.vc !== step.depth) return
  spare = step.depth
  setTimeout(() => { if (spare !== null) { spare = null; history.back() } })
}
window.addEventListener('popstate', () => {
  depth = history.state?.vc ?? 0
  for (const [name, step] of [...held].reverse()) if (step.depth > depth) { held.delete(name); step.close() }
})
/** A sheet follows a finger that pulls its head down and closes when it was pulled far enough. */
export function pullToClose(head, sheet, close) {
  let start = null
  const settle = () => { start = null; sheet.style.transform = '' }
  head.addEventListener('pointerdown', event => { if (event.pointerType === 'touch' && sheet.classList.contains('conai-sheet')) start = { id: event.pointerId, y: event.clientY } })
  window.addEventListener('pointermove', event => { if (start && start.id === event.pointerId) sheet.style.transform = `translateY(${Math.max(0, event.clientY - start.y)}px)` })
  window.addEventListener('pointerup', event => { if (!start || start.id !== event.pointerId) return; const far = event.clientY - start.y > 70; settle(); if (far) close() })
  window.addEventListener('pointercancel', settle)
}

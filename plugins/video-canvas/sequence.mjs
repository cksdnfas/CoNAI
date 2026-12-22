import { patch, openMenu } from './conai-plugin.js'
import { t, count } from './lang.mjs'
import { $, esc, clamp, statusNames, isTerminal, fileUrl, thumbUrl, progressText, fraction, icon, iconButton } from './util.mjs'
import { s, ctx, nodeById, repTake, cutOrder, profileOf, cutDefault, activeChain, stepOf, cutState, runningWord, allLinks, activeContinuation, DOCK_H } from './state.mjs'
import { toast } from './toast.mjs'
import { announceChain, request, ui, edit, reload, reloadQueued, saveView } from './session.mjs'
import { confirmDialog } from './dialogs.mjs'
import { continueFromPrevious, repull, removeEdge } from './actions.mjs'

const secs = value => `${Number(Number(value).toFixed(2))}${t({ ko: '초', en: 's' })}`
// ---- lengths: real clip lengths come from the loaded video metadata; the cut's nominal duration only stands in until a result is known ----
const durations = new Map(), probing = new Set()
function probe(hash) {
  if (durations.has(hash) || probing.has(hash)) return
  probing.add(hash)
  const video = document.createElement('video'), done = () => { video.removeAttribute('src'); video.load?.() }
  video.preload = 'metadata'
  video.onloadedmetadata = () => { if (Number.isFinite(video.duration) && !durations.has(hash)) { durations.set(hash, video.duration); renderSequence() } done() }
  video.onerror = done
  video.src = fileUrl(hash)
}
const nominal = cut => Number(cut.data.duration) || 0
/** Length of the cut's representing clip; `real` is false while only the nominal value is known. */
function lengthOf(cut) {
  const take = repTake(cut), real = take ? durations.get(take.resultHash) : undefined
  return real === undefined ? { value: nominal(cut), real: false } : { value: real, real: true }
}
// Reserve the header and gaps, then fit five 16:9 cuts and an export at the default height.
const MIN_H = 118
const dockOffset = () => clamp(Math.floor(($('canvas').clientWidth - 120) * 9 / (16 * 6)) + 66 - DOCK_H, -88, 0)
const maxHeight = () => { const height = $('workspace').clientHeight; return height ? Math.max(MIN_H, height - 240) : Infinity }
const dockHeight = height => clamp(Math.round(height + dockOffset()), MIN_H, maxHeight())
/** Shows the chosen height, clamped to what the workspace allows now; the chosen height itself stays as it is. */
function showDockHeight() {
  $('sequence').style.setProperty('--vc-dock-h', `${dockHeight(s.seqH)}px`)
  ctx.hooks.layoutChanged?.()
}
/** Sets (and with `persist` remembers) the dock height; every change goes through the layout-changed path. */
export function setDockHeight(height, persist = true) {
  s.seqH = height == null ? DOCK_H : clamp(Math.round(height), MIN_H, maxHeight()) - dockOffset()
  showDockHeight()
  if (persist) { ctx.view.seqH = s.seqH; saveView() }
}
// ---- the one state vocabulary on a card (the canvas card says the same words) ----
function cardState(cut) {
  const state = cutState(cut), percent = state.ratio === null ? '' : ` ${Math.round(state.ratio * 100)}%`
  if (state.step?.status === 'skipped') return [stepNames.skipped, '']
  if (state.key === 'waiting' || state.key === 'queued') return [stepNames.pending, '']
  const working = `${state.take ? runningWord(state.take) : stepNames.generating}${percent}`
  if (state.key === 'current') return state.step.status === 'extracting' ? [stepNames.extracting, ''] : [working, 'warn']
  if (state.key === 'generating') return [working, 'warn']
  if (state.key === 'proposed') return [t({ ko: '승인 대기', en: 'Needs approval' }), 'warn']
  if (state.key === 'failed') return [state.word, 'destructive']
  return null
}
const stepNames = {
  pending: t({ ko: '대기', en: 'Waiting' }), skipped: t({ ko: '건너뜀', en: 'Skipped' }), extracting: t({ ko: '프레임 뽑는 중', en: 'Extracting frame' }),
  generating: t({ ko: '생성 중', en: 'Generating' }), completed: t({ ko: '완료', en: 'Done' }), failed: t({ ko: '실패', en: 'Failed' }), cancelled: t({ ko: '취소됨', en: 'Cancelled' }),
}
// ---- strip: one row of cards, a joint between neighbours, the last export in its own column at the right ----
const sameList = (a, b) => a.length === b.length && a.every((id, index) => id === b[index])
function jointHtml(cut, link) {
  const linked = t({ ko: '앞 컷에서 이어진 프레임', en: 'Continues from the previous cut' }), offer = t({ ko: '앞 컷에서 잇기', en: 'Continue from the previous cut' })
  return link
    ? `<button class="vc-seq-join chained${link.stale ? ' stale' : ''}" data-join="${esc(cut.id)}" data-edge="${esc(link.edge.id)}" title="${link.stale ? `${linked} · ${t({ ko: '앞 컷이 다시 만들어졌어', en: 'That cut was generated again' })}` : linked}" aria-label="${link.stale ? `${linked}, ${t({ ko: '이전 결과', en: 'outdated' })}` : linked}" aria-haspopup="menu">${icon('link', 12)}</button>`
    : `<button class="vc-seq-join" data-join="${esc(cut.id)}" title="${offer}" aria-label="${offer}">${icon('plus', 12)}</button>`
}
function itemHtml(cut, index, order, links, length) {
  const take = repTake(cut), badge = cardState(cut), step = stepOf(cut), chain = activeChain()
  const before = order[index - 1]?.id, back = links.find(link => link.target.id === cut.id && link.edge.port === 'start' && link.source.id !== before)
  const lengthTitle = step?.error ?? (length.real ? t({ ko: '실제 길이', en: 'Actual length' }) : t({ ko: '예상 길이(결과가 아직 없어)', en: 'Expected length (no result yet)' }))
  return `<button class="conai-media-card vc-seq-item" draggable="true" data-seq="${esc(cut.id)}" ${chain?.current === cut.id ? 'data-current' : ''} title="${esc(`${cut.data.name}${step?.error ? ` · ${step.error}` : ''}`)}" aria-label="${esc(cut.data.name)}"><span class="conai-media">${take ? `<img src="${thumbUrl(take.resultHash)}" alt="" loading="lazy">` : `<span class="vc-seq-none">${t({ ko: '생성 전', en: 'Not generated' })}</span>`}<span class="conai-overlay-badge tl">${index + 1}</span><span class="conai-overlay-badge xs tr" title="${esc(lengthTitle)}">${length.real ? '' : '~'}${secs(length.value)}</span>${badge ? `<span class="conai-overlay-badge br ${badge[1]}">${esc(badge[0])}</span>` : ''}${back ? `<span class="conai-overlay-badge xs bl" title="${t({ ko: '시작 프레임', en: 'Start frame' })}: ${esc(back.source.data.name)}">↩ ${order.findIndex(item => item.id === back.source.id) + 1}</span>` : ''}<i class="vc-seq-progress"></i></span></button>`
}
const warned = t({ ko: '경고', en: 'Warning' })
// Warnings the server gave the export (upscaled and not upscaled cuts mixed): a mark on the card, the text as its tooltip.
const warnHtml = item => item.warnings?.length ? `<span class="conai-overlay-badge xs br warn" role="img" title="${esc(item.warnings.join('\n'))}" aria-label="${esc(item.warnings.join(' '))}">${icon('alert', 12)}</span>` : ''
const joined = t({ ko: '합본', en: 'Joined' })
function exportHtml(order, chain) {
  const item = s.project?.exports?.findLast(item => !item.timeline)
  if (!item) return ''
  const ready = order.map(repTake).filter(Boolean).map(take => take.id), stale = Boolean(chain) || !sameList(item.takeIds ?? [], ready)
  const name = stale ? t({ ko: '이전 합본', en: 'Outdated' }) : joined
  if (item.resultHash) probe(item.resultHash)
  const length = durations.get(item.resultHash) ?? (Number(item.duration) || 0)
  if (!isTerminal(item.status)) {
    const value = fraction(item.progress), text = `${t({ ko: '합본 만드는 중', en: 'Joining' })}${value === null ? '' : ` ${Math.round(value * 100)}%`}`
    return `<div class="vc-seq-export" data-export-card><span class="conai-media vc-export-media"><span class="vc-export-text" title="${esc(statusNames[item.status] ?? item.status)} ${esc(progressText(item.progress))}">${esc(text)}</span>${warnHtml(item)}<i class="vc-seq-progress" style="width:${Math.round((value ?? 0) * 100)}%"></i></span>${iconButton('x', t({ ko: '취소', en: 'Cancel' }), `data-action="export-cancel" data-export="${esc(item.id)}"`, 'sm overlay vc-export-open')}</div>`
  }
  if (item.status === 'completed' && item.resultHash) {
    const play = t({ ko: '합본 재생', en: 'Play the joined video' }), detail = t({ ko: '상세에서 열기', en: 'Open details' })
    return `<div class="vc-seq-export" data-export-card ${stale ? 'data-stale' : ''}><button class="conai-media-card" data-action="export-play" data-export="${esc(item.id)}" title="${play}" aria-label="${esc(`${play}${item.warnings?.length ? ` · ${warned}: ${item.warnings.join(' ')}` : ''}`)}"><span class="conai-media vc-export-media"><img src="${thumbUrl(item.resultHash)}" alt="" loading="lazy"><span class="conai-overlay-badge xs bl">${name}${length && !item.warnings?.length ? ` · ${secs(length)}` : ''}</span>${warnHtml(item)}</span></button><button class="conai-icon-button sm overlay vc-export-open" data-action="open-detail" data-hash="${esc(item.resultHash)}" aria-label="${detail}" title="${detail}">${icon('maximize', 14)}</button></div>`
  }
  return `<div class="vc-seq-export" data-export-card ${stale ? 'data-stale' : ''}><span class="conai-media vc-export-media"><span class="vc-export-text error" title="${esc(item.error ?? '')}">${esc(statusNames[item.status] ?? item.status)}${item.error ? ` · ${esc(item.error)}` : ''}</span><span class="conai-overlay-badge xs bl">${name}</span>${warnHtml(item)}</span></div>`
}
const scrubHtml = (order, lengths) => order.map((cut, index) => `<button class="vc-scrub-seg" data-scrub="${esc(cut.id)}" style="flex-grow:${lengths[index].value || 1}" title="${esc(cut.data.name)}" ${repTake(cut) ? '' : 'disabled'}><i></i></button>`).join('')
// The running chain takes the place of the 이어 생성 button: finished steps out of all, the cut being worked on and its step, cancel.
function chainHtml(chain) {
  if (!chain) return ''
  const done = chain.steps.filter(step => ['completed', 'skipped'].includes(step.status)).length, cut = nodeById(chain.current)?.data.name
  const step = chain.steps.find(item => item.cutId === chain.current), where = cut ? ` · ${cut}${step ? ` ${stepNames[step.status] ?? step.status}` : ''}` : ''
  const label = `${t({ ko: '이어 생성', en: 'Chain' })} ${done}/${chain.steps.length}${chain.cancelRequested ? ` · ${t({ ko: '취소 중', en: 'Cancelling' })}` : ''}${where}`
  return `<span class="vc-chain-label" title="${esc(label)}">${esc(label)}</span><button class="sm" data-chain-cancel="${esc(chain.id)}" ${chain.cancelRequested ? 'disabled' : ''}>${t({ ko: '취소', en: 'Cancel' })}</button>`
}
let followedGen = null
export function renderSequence() {
  const order = cutOrder().map(nodeById), chain = activeChain(), collapsed = !s.seqOpen || !order.length
  const dock = $('sequence')
  dock.classList.toggle('collapsed', collapsed)
  dock.style.setProperty('--vc-dock-h', `${dockHeight(s.seqH)}px`)
  patch($('seq-collapse'), icon(collapsed ? 'up' : 'down'))
  $('seq-collapse').setAttribute('aria-expanded', String(!collapsed))
  $('seq-collapse').title = collapsed ? t({ ko: '생성 순서 펼치기', en: 'Show the cut order' }) : t({ ko: '생성 순서 접기', en: 'Hide the cut order' })
  $('seq-collapse').setAttribute('aria-label', $('seq-collapse').title)
  for (const cut of order) { const take = repTake(cut); if (take) probe(take.resultHash) }
  const lengths = order.map(lengthOf), links = allLinks(true)
  $('seq-total').textContent = order.length ? `${t({ ko: `${order.length}컷`, en: count(order.length, 'cut') })} · ${lengths.every(length => length.real) ? '' : '~'}${secs(lengths.reduce((sum, length) => sum + length.value, 0))}` : ''
  patch($('seq-scrub'), scrubHtml(order, lengths))
  patch($('seq-list'), order.map((cut, index) => (index ? jointHtml(cut, links.find(link => link.target.id === cut.id && (link.edge.port === 'end' || activeContinuation(link.edge)) && link.source.id === order[index - 1].id)) : '') + itemHtml(cut, index, order, links, lengths[index])).join(''))
  patch($('seq-export'), exportHtml(order, chain))
  patch($('seq-chain-state'), chainHtml(chain))
  $('seq-chain-state').hidden = !chain
  $('seq-chain').hidden = Boolean(chain)
  lockExport(); lockChain()
  markPlayhead(); markSeqSelection()
  // The card being generated scrolls into view once, so a long strip shows what is happening.
  const busy = order.find(cut => ['generating', 'current'].includes(cutState(cut).key)), key = busy && `${busy.id}:${cutState(busy).take?.id ?? chain?.id}`
  if (key && key !== followedGen) $('seq-list').querySelector(`[data-seq="${CSS.escape(busy.id)}"]`)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  followedGen = key ?? null
}
/** The ring on a card means "selected on the canvas", both ways. */
export function markSeqSelection() {
  for (const item of $('seq-list').querySelectorAll('[data-seq]')) item.setAttribute('aria-selected', String(s.sel.includes(item.dataset.seq)))
}
const needTwo = t({ ko: '합본은 컷이 2개 이상 있어야 만들 수 있어.', en: 'Joining needs at least two cuts.' })
let exportStarting = false
const exportRunning = () => (s.project?.exports ?? []).some(item => !isTerminal(item.status))
/** The export control stays locked while a start request, a running export or a running chain exists; a join needs at least two cuts. */
function lockExport() {
  const button = $('seq-export-btn'), order = cutOrder(), chain = activeChain()
  button.disabled = exportStarting || exportRunning() || Boolean(chain) || order.length < 2
  button.title = order.length < 2 ? needTwo : chain ? t({ ko: '이어 생성이 끝나면 만들 수 있어.', en: 'You can join them when the chain is done.' }) : exportRunning() ? t({ ko: '내보내기가 진행 중이야.', en: 'An export is running.' }) : t({ ko: '편집 전 대표 테이크를 순서대로 붙이기', en: 'Join the main takes in order, without the timeline edits' })
}
// ---- reorder (drag in the strip) ----
let dragged = null
function bindStrip() {
  const list = $('seq-list')
  list.addEventListener('dragstart', event => { dragged = event.target.closest('[data-seq]')?.dataset.seq; event.dataTransfer?.setData('text/plain', dragged ?? '') })
  list.addEventListener('dragover', event => { if (dragged && event.target.closest('[data-seq]')) { event.preventDefault(); markDrop(event) } })
  list.addEventListener('dragend', () => { dragged = null; markDrop() })
  list.addEventListener('drop', event => {
    const over = event.target.closest('[data-seq]')
    if (!dragged || !over) return
    event.preventDefault()
    const after = isAfter(event, over), order = cutOrder().filter(id => id !== dragged)
    order.splice(order.indexOf(over.dataset.seq) + (after ? 1 : 0), 0, dragged)
    dragged = null; markDrop()
    reorder(order)
  })
  list.addEventListener('click', event => {
    const join = event.target.closest('[data-join]')
    if (join) return joint(join)
    const id = event.target.closest('[data-seq]')?.dataset.seq
    if (id) ctx.hooks.focusNode(id)
  })
  list.addEventListener('dblclick', event => { const id = event.target.closest('[data-seq]')?.dataset.seq; if (id) startSequencePlayback(id) })
  // The strip scrolls sideways, so the plain wheel does too.
  list.addEventListener('wheel', event => {
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || list.scrollWidth <= list.clientWidth) return
    event.preventDefault(); list.scrollLeft += event.deltaY
  }, { passive: false })
}
/** The joint between two cards: a linked one offers 다시 뽑기 / 연결 끊기, an unlinked one continues from the cut before. */
function joint(button) {
  const edge = button.dataset.edge
  if (!edge) return void continueFromPrevious(button.dataset.join)
  openMenu(button, [{ label: t({ ko: '다시 뽑기', en: 'Update frame' }), run: () => repull(edge) }, { label: t({ ko: '연결 끊기', en: 'Disconnect' }), danger: true, run: () => removeEdge(edge) }])
}
const isAfter = (event, item) => { const rect = item.getBoundingClientRect(); return event.clientX > rect.x + rect.width / 2 }
function markDrop(event) {
  $('seq-list').querySelectorAll('.drop-before, .drop-after').forEach(item => item.classList.remove('drop-before', 'drop-after'))
  const over = event?.target.closest('[data-seq]')
  if (over && over.dataset.seq !== dragged) over.classList.add(isAfter(event, over) ? 'drop-after' : 'drop-before')
}
export function reorder(order) {
  if (JSON.stringify(order) === JSON.stringify(cutOrder())) return
  s.project.sequence = order; renderSequence()
  return ui(() => edit([{ op: 'sequence', order }]))
}
// ---- continuous playback: two videos, the next clip preloads while the current one plays ----
let player = null
const videos = () => [$('seq-a'), $('seq-b')]
function loadClip(video, clip) {
  if (!clip) { video.removeAttribute('src'); video.load?.(); return }
  video.preload = 'auto'; video.src = fileUrl(clip.hash); video.load?.()
}
function front() { return videos()[player.front] }
const showPlayer = on => { $('seq-player').hidden = !on }
let followed = null
/** Transport, scrubber and the playing card follow the video: the play button, time, segment fills and the 3px bar on the card. */
export function markPlayhead() {
  const list = $('seq-list'), segments = [...$('seq-scrub').querySelectorAll('[data-scrub]')]
  list.querySelectorAll('[data-playing]').forEach(item => { item.removeAttribute('data-playing'); item.querySelector('.vc-seq-progress').style.width = '0' })
  const video = player && front(), playing = Boolean(player) && !video.paused
  patch($('seq-play'), icon(playing ? 'pause' : 'play'))
  $('seq-play').title = playing ? t({ ko: '일시정지', en: 'Pause' }) : t({ ko: '전체 재생', en: 'Play all' })
  $('seq-play').setAttribute('aria-label', $('seq-play').title)
  $('seq-play').disabled = !cutOrder().map(nodeById).some(repTake) && !player
  $('seq-halt').disabled = !player
  const total = player ? player.total : cutOrder().map(nodeById).reduce((sum, cut) => sum + lengthOf(cut).value, 0)
  const clip = player?.clips[player.index], elapsed = player ? player.starts[player.index] + (video.currentTime || 0) : 0
  $('seq-time').textContent = total ? `${Number(elapsed.toFixed(1))} / ${secs(total)}` : ''
  if (!player) { followed = null }
  const index = clip?.cutId ? segments.findIndex(segment => segment.dataset.scrub === clip.cutId) : -1, ratio = clip ? clamp((video.currentTime || 0) / (clip.duration || 1), 0, 1) : 0
  segments.forEach((segment, i) => { segment.querySelector('i').style.width = index < 0 ? '0' : `${i < index ? 100 : i === index ? ratio * 100 : 0}%`; segment.toggleAttribute('data-playing', i === index) })
  const item = clip?.cutId && list.querySelector(`[data-seq="${CSS.escape(clip.cutId)}"]`)
  if (item) {
    item.setAttribute('data-playing', ''); item.querySelector('.vc-seq-progress').style.width = `${ratio * 100}%`
    // The playing cut is scrolled into view once, when it starts, so the user can still scroll the strip while it plays.
    if (followed !== clip.cutId) { followed = clip.cutId; item.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }) }
  }
}
export function stopPlayback() {
  if (!player) return
  player = null
  for (const video of videos()) { video.pause(); loadClip(video, null) }
  showPlayer(false)
  markPlayhead()
}
export function playClips(clips) {
  stopPlayback()
  player = { clips, index: 0, front: 0, total: clips.reduce((sum, clip) => sum + clip.duration, 0), starts: clips.map((_, i) => clips.slice(0, i).reduce((sum, clip) => sum + clip.duration, 0)) }
  showPlayer(true)
  const [a, b] = videos()
  a.classList.add('front'); b.classList.remove('front')
  loadClip(a, clips[0]); loadClip(b, clips[1])
  void a.play?.()
  markPlayhead()
}
function advance() {
  if (!player) return
  if (player.index + 1 >= player.clips.length) return stopPlayback()
  const old = front()
  player.index++; player.front = 1 - player.front
  const next = front()
  next.classList.add('front'); old.classList.remove('front')
  void next.play?.()
  loadClip(old, player.clips[player.index + 1])
  markPlayhead()
}
/** Plays the cuts that have a result, from the start or (given a cut) from that cut on. */
export function startSequencePlayback(fromCutId) {
  const order = cutOrder().map(nodeById), ready = order.filter(repTake), from = typeof fromCutId === 'string' ? order.findIndex(cut => cut.id === fromCutId) : 0
  if (!ready.length) return toast(t({ ko: '재생할 결과가 아직 없어. 먼저 생성해줘.', en: 'Nothing to play yet. Generate a cut first.' }), { error: true })
  if (!from && ready.length < order.length) toast(t({ ko: `결과가 없는 컷 ${order.length - ready.length}개는 건너뛰고 재생해.`, en: `Skipping ${count(order.length - ready.length, 'cut')} with no result.` }))
  const clips = ready.filter(cut => order.indexOf(cut) >= from)
  if (!clips.length) return toast(t({ ko: '이 컷부터는 재생할 결과가 없어.', en: 'Nothing to play from this cut on.' }), { error: true })
  s.seqOpen = true; renderSequence()
  playClips(clips.map(cut => ({ cutId: cut.id, name: cut.data.name, hash: repTake(cut).resultHash, duration: lengthOf(cut).value || 1 })))
}
// ---- export ----
const exportWatches = new Map()
const chainWatches = new Map()
/** Stops following exports and chains (leaving a project). */
export function abortExportWatches() {
  for (const controller of [...exportWatches.values(), ...chainWatches.values()]) controller.abort()
  exportWatches.clear(); chainWatches.clear()
}
function watchExport(id) {
  if (exportWatches.has(id)) return
  const controller = new AbortController(), projectId = s.project.id
  exportWatches.set(id, controller)
  void (async () => {
    try {
      while (!controller.signal.aborted) {
        const result = await request('export_sequence', { project_id: projectId, export_id: id, wait_seconds: s.project?.exports.find(item => item.id === id)?.timeline ? 2 : 30 }, { signal: controller.signal })
        if (controller.signal.aborted || s.project?.id !== projectId) return
        if (isTerminal(result.status)) await reloadQueued()
        else { s.project.exports = s.project.exports.map(item => item.id === id ? result : item); ctx.hooks.render?.() }
        if (isTerminal(result.status)) break
      }
    } catch (error) { if (!controller.signal.aborted) toast(error.message, { error: true }) }
    finally { exportWatches.delete(id) }
  })()
}
/** Called after every project read: an export still running (also one started elsewhere) keeps being followed. */
export function watchExports() {
  for (const item of s.project?.exports ?? []) if (!isTerminal(item.status)) watchExport(item.id)
}
export async function startExport() {
  const order = cutOrder().map(nodeById), ready = order.filter(repTake), missing = order.filter(cut => !repTake(cut))
  if (exportStarting || exportRunning() || activeChain()) return
  if (order.length < 2) return toast(needTwo, { error: true })
  if (ready.length < 2) return toast(t({ ko: '결과가 있는 컷이 2개 이상 있어야 합본을 만들 수 있어. 먼저 생성해줘.', en: 'Joining needs at least two cuts with a result. Generate them first.' }), { error: true })
  const left = missing.map(cut => cut.data.name).join(', ')
  if (missing.length && !await confirmDialog(t({ ko: `결과가 있는 컷 ${ready.length}개로 합본을 만들까?`, en: `Join the ${ready.length} cuts that have a result?` }), t({ ko: `결과가 없어서 빠지는 컷: ${left}`, en: `Left out, no result yet: ${left}` }), t({ ko: '만들기', en: 'Join' }), false)) return
  exportStarting = true; lockExport()
  try {
    await ui(async () => {
      const result = await request('export_sequence', { expected_revision: s.project.revision, timeline: false, ...(missing.length ? { cut_ids: ready.map(cut => cut.id) } : {}) })
      await reload()
      watchExport(result.id)
      toast(t({ ko: '합본을 만들고 있어.', en: 'Joining the cuts.' }))
      for (const warning of result.warnings ?? []) toast(warning, { error: true })
    }, $('seq-export-btn'))
  } finally { exportStarting = false; lockExport() }
}
export function cancelExport(id) {
  return ui(async () => {
    exportWatches.get(id)?.abort(); exportWatches.delete(id)
    await request('export_sequence', { export_id: id, cancel: true })
    await reload()
  })
}
// ---- chain: 이어 생성 runs on the server; the page starts it and follows it like an export ----
let chainStarting = false
function lockChain() {
  // A cut with no setting gets the default one when the chain runs; without a default each of them needs its own.
  const button = $('seq-chain'), order = cutOrder().map(nodeById), unprofiled = cutDefault() ? [] : order.filter(cut => !profileOf(cut))
  button.disabled = chainStarting || !order.length || unprofiled.length > 0
  const bare = unprofiled.map(cut => cut.data.name).join(', ')
  button.title = bare ? t({ ko: `${bare}에 컷 설정이 없어. 먼저 골라줘.`, en: `Choose cut settings first: ${bare}` }) : t({ ko: '앞 컷의 마지막 프레임으로 이어서 차례로 생성', en: 'Generate the cuts one by one, each from the last frame of the one before' })
}
function watchChain(id) {
  if (chainWatches.has(id)) return
  const controller = new AbortController(), projectId = s.project.id
  const completed = chain => chain?.steps.filter(step => step.status === 'completed').length ?? 0
  let finished = completed(s.project.chains?.find(chain => chain.id === id))
  chainWatches.set(id, controller)
  void (async () => {
    try {
      while (!controller.signal.aborted) {
        // A short wait keeps the step state fresh; the finished chain is read back through the queue.
        const result = await request('run_chain', { project_id: projectId, chain_id: id, wait_seconds: 8 }, { signal: controller.signal })
        if (isTerminal(result.status)) { await reloadQueued(); break }
        if (s.project?.id !== projectId || controller.signal.aborted) continue
        s.project.chains = (s.project.chains ?? []).map(chain => chain.id === id ? result : chain); ctx.hooks.render?.()
        // A cut that just finished has a result: its node and thumbnail show it now, not when the whole chain ends.
        if (completed(result) > finished) { finished = completed(result); await reloadQueued() }
      }
    } catch (error) { if (!controller.signal.aborted) toast(error.message, { error: true }) }
    finally { if (chainWatches.get(id) === controller) chainWatches.delete(id) }
  })()
}
/** Called after every project read: a chain still running (also one the assistant started) keeps being followed. */
export function watchChains() {
  for (const chain of s.project?.chains ?? []) if (!isTerminal(chain.status)) watchChain(chain.id)
}
async function startChain(regenerate) {
  if (chainStarting || activeChain()) return
  chainStarting = true; lockChain()
  try {
    await ui(async () => {
      const chain = await request('run_chain', { expected_revision: s.project.revision, regenerate })
      await reload()
      // Refused at its first cut, a chain has ended before this read.
      const now = s.project?.chains?.find(item => item.id === chain.id)
      if (now && isTerminal(now.status)) return announceChain(now)
      watchChain(chain.id)
      toast(t({ ko: '이어 생성을 시작했어.', en: 'The chain has started.' }))
    }, $('seq-chain'))
  } finally { chainStarting = false; lockChain() }
}
/** Asks what to generate when some cuts already have a result; making those again is confirmed, because it runs every cut. */
export function chooseChain(event) {
  const order = cutOrder().map(nodeById), empty = order.filter(cut => !repTake(cut)).length
  if (empty === order.length) return void startChain(false)
  openMenu(event.currentTarget, [
    { label: t({ ko: '결과 없는 컷만', en: 'Only cuts with no result' }), hint: t({ ko: `${empty}개`, en: `${empty}` }), disabled: !empty, run: () => startChain(false) },
    { label: t({ ko: '전부 다시 생성', en: 'Generate all again' }), hint: t({ ko: `${order.length}개`, en: `${order.length}` }), run: async () => {
      if (await confirmDialog(t({ ko: `컷 ${order.length}개를 전부 다시 생성할까?`, en: `Generate all ${order.length} cuts again?` }), t({ ko: '지금 결과는 이력에 남아.', en: 'The current results stay in the history.' }), t({ ko: '다시 생성', en: 'Generate again' }), false)) void startChain(true)
    } },
  ], { label: t({ ko: '이어 생성', en: 'Generate chain' }) })
}
export function cancelChain(id) {
  return ui(async () => {
    chainWatches.get(id)?.abort(); chainWatches.delete(id)
    await request('run_chain', { chain_id: id, cancel: true })
    await reload()
  })
}
export function playExport(id) {
  const item = s.project.exports?.find(item => item.id === id)
  if (!item?.resultHash) return
  s.seqOpen = true; renderSequence()
  playClips([{ cutId: null, name: joined, hash: item.resultHash, duration: durations.get(item.resultHash) ?? (Number(item.duration) || 1) }])
}
export function bindSequence() {
  bindStrip()
  const toggle = () => { s.seqOpen = !s.seqOpen; ctx.view.seq = s.seqOpen; saveView(); renderSequence(); ctx.hooks.layoutChanged?.() }
  $('seq-collapse').onclick = toggle
  $('seq-chain').onclick = chooseChain
  $('seq-export-btn').onclick = () => void startExport()
  $('seq-chain-state').onclick = event => { const id = event.target.closest('[data-chain-cancel]')?.dataset.chainCancel; if (id) void cancelChain(id) }
  $('seq-scrub').onclick = event => { const id = event.target.closest('[data-scrub]')?.dataset.scrub; if (id) startSequencePlayback(id) }
  $('seq-play').onclick = () => {
    if (!player) return startSequencePlayback()
    const video = front()
    if (video.paused) void video.play?.(); else video.pause()
    markPlayhead()
  }
  $('seq-halt').onclick = stopPlayback
  $('seq-stop').onclick = stopPlayback
  for (const video of videos()) {
    video.addEventListener('ended', advance)
    for (const type of ['play', 'pause']) video.addEventListener(type, () => { if (player && video === front()) markPlayhead() })
    video.addEventListener('timeupdate', () => { if (player && video === front()) markPlayhead() })
    video.addEventListener('loadedmetadata', () => {
      // The real length replaces the cut's nominal duration so the position indicator stays true.
      const index = player?.clips.findIndex(clip => fileUrl(clip.hash) === new URL(video.src, window.location.href).pathname)
      if (index >= 0 && Number.isFinite(video.duration)) { if (!durations.has(player.clips[index].hash)) { durations.set(player.clips[index].hash, video.duration); renderSequence() } player.clips[index].duration = video.duration; player.total = player.clips.reduce((sum, clip) => sum + clip.duration, 0); player.starts = player.clips.map((_, i) => player.clips.slice(0, i).reduce((sum, clip) => sum + clip.duration, 0)) }
    })
  }
  $('seq-big').onclick = () => $('seq-big').setAttribute('aria-pressed', String($('seq-player').classList.toggle('big')))
  $('seq-player').addEventListener('dblclick', () => { if (player) void ctx.hooks.openDetail(player.clips[player.index].hash) })
  bindDockResize($('seq-resize'), () => dockHeight(s.seqH), setDockHeight)
  new ResizeObserver(() => { if (!$('workspace').hidden) showDockHeight() }).observe($('workspace').querySelector('.vc-main'))
}

export function bindDockResize(handle, height, update) {
  let drag
  handle.onpointerdown = event => {
    if (event.button !== 0) return
    event.preventDefault()
    handle.setPointerCapture(event.pointerId)
    drag = { y:event.clientY, height:height() }
  }
  handle.onpointermove = event => { if (drag) update(drag.height + drag.y - event.clientY, false) }
  handle.onlostpointercapture = () => { if (drag) { drag = null; update(height()) } }
  handle.ondblclick = () => update(null)
  handle.title = t({ ko: '끌어서 높이 조절 · 더블클릭으로 되돌리기', en: 'Drag to resize · Double-click to reset' })
  handle.onkeydown = event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    update(height() + (event.key === 'ArrowUp' ? 16 : -16))
  }
}

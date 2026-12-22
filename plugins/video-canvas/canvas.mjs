import { patch, openMenu } from './conai-plugin.js'
import { PORTS, activePorts } from './domain.mjs'
import { toast } from './toast.mjs'
import { $, names, ports } from './util.mjs'
import { s, ctx, nodeById, repTake, frameRole, outputKind, takeOutput, cutRunning, upscaleRetry, SLOT_KINDS } from './state.mjs'
import { ui, edit, task, request, openDetail, showInspector } from './session.mjs'
import { transform, zoomAt, toStage, fit, reveal } from './viewport.mjs'
import { nodeEl } from './nodes.mjs'
import { drawEdges, center, curve, inStage } from './links.mjs'
import { picker } from './dialogs.mjs'
import { t } from './lang.mjs'
import { applySelection, addCut, genMenu, duplicateCuts, announceChanges, removeNodes, removeEdge, pickTake, takeAction, runFor, chooseSetting, extractFrom, continueFromPrevious, connectCutResult, disconnectOps, linkMenu, foldFrame, arrangeOps } from './actions.mjs'

// ---- connecting: drag from an output port, live line, snap, drop ----
const RESULT_PORTS = ['ref_video', 'start', 'end', 'ref_image']
let link = null
// The cards that take connections: cuts and generation nodes.
const TARGETS = '.vc-node[data-kind=cut], .vc-node[data-kind=gen]'
/** A cut's result goes into a video reference as a clip, or into a frame slot as an extracted frame; anything else into the slots of its kind; never into itself. */
const fits = (source, port, to) => source.id !== to && (source.kind === 'cut' ? RESULT_PORTS.includes(port) : SLOT_KINDS[port] === outputKind(source))
const slotOf = el => ({ el, cut: el.closest('[data-id]').dataset.id, port: el.dataset.port, position: Number(el.dataset.position), edgeId: el.dataset.edge })
function startLink(event, from, reroute) {
  // A generation node's result is the kind its profile makes; with no profile nothing fits yet.
  const source = nodeById(from), kind = outputKind(source)
  link = { from, kind, reroute, slots: [], snap: null, bodyCut: null, start: center(nodeEl(from).querySelector('.vc-output')) }
  const compatibleCuts = new Set()
  for (const el of $('nodes').querySelectorAll('.vc-slot')) {
    const slot = slotOf(el), compatible = fits(source, slot.port, slot.cut)
    el.classList.add(compatible ? 'can' : 'cant')
    if (!compatible) continue
    compatibleCuts.add(slot.cut)
    link.slots.push({ ...slot, own: Boolean(reroute) && slot.edgeId === reroute.id })
  }
  // Marking them shows the slots a cut opens only for a drag, so their places are read after that.
  for (const slot of link.slots) slot.pos = center(slot.el.querySelector('.vc-input'))
  for (const el of $('nodes').querySelectorAll(TARGETS)) el.classList.toggle('cant', !compatibleCuts.has(el.dataset.id))
  nodeEl(from).classList.remove('cant')
  $('canvas').classList.add('linking'); $('link-line').dataset.kind = kind
  $('canvas').setPointerCapture?.(event.pointerId)
  event.preventDefault()
  s.ghostEdge = reroute?.id ?? null
  drawEdges()
  updateLink(event)
}
function updateLink(event) {
  const stage = $('stage').getBoundingClientRect(), pointer = { x: event.clientX, y: event.clientY }
  const hit = document.elementFromPoint?.(pointer.x, pointer.y)
  const row = hit?.closest('.vc-slot') && link.slots.find(slot => slot.el === hit.closest('.vc-slot'))
  let near = null, nearest = 40
  for (const slot of link.slots) { const distance = Math.hypot(slot.pos.x - pointer.x, slot.pos.y - pointer.y); if (distance < nearest) { near = slot; nearest = distance } }
  const snap = row || near
  if (link.snap !== snap) { link.snap?.el.classList.remove('snap'); snap?.el.classList.add('snap'); link.snap = snap }
  const cutEl = hit?.closest(TARGETS), cutId = !snap && cutEl && link.slots.some(slot => slot.cut === cutEl.dataset.id && !slot.edgeId) ? cutEl.dataset.id : null
  if (cutId !== link.bodyCut) { $('nodes').querySelectorAll('.vc-node.drop').forEach(el => el.classList.remove('drop')); if (cutId) cutEl.classList.add('drop'); link.bodyCut = cutId }
  $('link-line').style.display = 'block'
  $('link-line').setAttribute('d', curve(inStage(link.start, stage), inStage(snap ? snap.pos : pointer, stage)))
}
function endLink() {
  if (!link) return
  document.querySelectorAll('.vc-slot.can, .vc-slot.cant, .vc-slot.snap').forEach(el => el.classList.remove('can', 'cant', 'snap'))
  document.querySelectorAll('.vc-node.cant, .vc-node.drop').forEach(el => el.classList.remove('cant', 'drop'))
  $('canvas').classList.remove('linking'); $('link-line').style.display = 'none'
  link = null
  s.ghostEdge = null
  drawEdges()
}
/** Says why a card did not take what was dropped on it, and offers the mode that has a place for it. */
function refuse(from, node, kind, full) {
  if (!kind) return toast(t({ ko: '생성 설정을 먼저 골라줘.', en: 'Choose generation settings first.' }))
  if (full) return toast(t({ ko: '자리가 다 찼어. 바꿀 칸 위에 놓아줘.', en: 'All slots are taken. Drop it on the one to replace.' }))
  if (node.kind === 'gen') return toast(t({ ko: `이 생성 설정에는 ${names[kind]} 자리가 없어.`, en: `These generation settings have no ${names[kind].toLowerCase()} slot.` }))
  const port = activePorts('REF2VA').find(key => PORTS[key] === kind)
  toast(t({ ko: `${node.data.mode} 컷에는 ${names[kind]} 자리가 없어.`, en: `A ${node.data.mode} cut has no ${names[kind].toLowerCase()} slot.` }), port && { key: 'link', action: { label: t({ ko: 'REF2VA로 바꿔서 연결', en: 'Connect as REF2VA' }), run: () => ui(async () => announceChanges(await edit([{ op: 'set', id: node.id, fields: { mode: 'REF2VA' } }, { op: 'connect', from, to: node.id, port }]))) } })
}
function releaseLink(event) {
  updateLink(event)
  const { from, kind, reroute, snap, bodyCut, slots } = link, over = nodeById(document.elementFromPoint?.(event.clientX, event.clientY)?.closest(TARGETS)?.dataset.id)
  const free = slots.filter(slot => slot.cut === bodyCut && !slot.edgeId)
  const target = snap ?? (bodyCut ? free.find(slot => !slot.el.classList.contains('unused')) ?? free[0] : null)
  endLink()
  if (!target && !reroute && over && over.id !== from) return refuse(from, over, kind, slots.some(slot => slot.cut === over.id))
  if (target) connectTo(from, target, reroute)
  else if (reroute) void removeEdge(reroute.id)
}
/** Connects a node to a slot, whether it was dropped there or chosen from a menu. */
function connectTo(from, target, reroute) {
  if (nodeById(from)?.kind === 'cut') return void connectCutResult(from, target)
  if (target.own) return
  // A frame dropped on the start/end slot it already fills changes nothing (also when it is the edge being dragged).
  if (single(target.port) && s.project.edges.some(edge => edge.id === target.edgeId && edge.from === from)) return
  // A single slot (start/end) that is already filled is replaced (an extracted frame it held goes with its link); a list slot inserts before the connection it was dropped on.
  const replace = target.edgeId && single(target.port) && target.edgeId !== reroute?.id ? disconnectOps(target.edgeId) : []
  let position = target.edgeId && !replace.length ? target.position : undefined
  // Taking the connection out of the same slot list shifts the later positions up by one.
  if (position !== undefined && reroute?.to === target.cut && reroute.port === target.port && reroute.position < position) position--
  void ui(async () => announceChanges(await edit([...(reroute ? [{ op: 'disconnect', id: reroute.id }] : []), ...replace, { op: 'connect', from, to: target.cut, port: target.port, ...(position === undefined ? {} : { position }), ...(reroute ? { props: reroute.props } : {}) }])))
}
const single = port => ['start', 'end'].includes(port)
/** A connection point pressed with the keyboard: a menu of the slots its result fits, or of the nodes that fit its slot. */
function linkMenuOf(button) {
  const sourceIn = edgeId => nodeById(s.project.edges.find(edge => edge.id === edgeId)?.from), items = []
  const from = button.matches('.vc-output') && nodeById(button.closest('[data-id]').dataset.id)
  if (from) {
    let card
    for (const slot of [...$('nodes').querySelectorAll('.vc-slot')].map(slotOf)) {
      const filled = sourceIn(slot.edgeId)
      if (!fits(from, slot.port, slot.cut) || filled && (!single(slot.port) || filled === from)) continue
      if (card !== slot.cut) items.push({ heading: nodeById(card = slot.cut).data.name })
      items.push({ label: ports[slot.port], hint: filled?.data.name, run: () => connectTo(from.id, slot) })
    }
  } else {
    const slot = slotOf(button.closest('.vc-slot')), filled = sourceIn(slot.edgeId)
    for (const node of s.project.nodes) if (nodeEl(node.id) && node !== filled && fits(node, slot.port, slot.cut)) items.push({ label: node.data.name, hint: names[node.kind], run: () => connectTo(node.id, slot) })
  }
  if (items.length) return openMenu(button, items, { label: button.getAttribute('aria-label') })
  toast(from && !outputKind(from) ? t({ ko: '생성 설정을 먼저 골라줘.', en: 'Choose generation settings first.' }) : t({ ko: '연결할 수 있는 게 없어.', en: 'Nothing to connect it to.' }))
}

// ---- selection bar: only for several nodes (one node has its ⋯ menu and the context menu) ----
const fbtn = (action, label, cls = '') => `<button class="${cls}" data-action="${action}">${label}</button>`
export function renderFloat() {
  const float = $('float'), nodes = s.sel.map(nodeById).filter(Boolean)
  if (!s.project || nodes.length < 2) { float.hidden = true; return }
  patch(float, `<span class="vc-float-count">${t({ ko: `${nodes.length}개 선택`, en: `${nodes.length} selected` })}</span>${nodes.some(node => node.kind === 'cut' || node.kind === 'gen') ? fbtn('duplicate-selected', t({ ko: '복제', en: 'Duplicate' })) : ''}${fbtn('remove-selected', t({ ko: '삭제', en: 'Delete' }), 'destructive')}`)
  float.hidden = false
}

// ---- menus ----
const SOURCES = ['image', 'video', 'audio', 'bundle']
export const sourceItems = at => SOURCES.map(kind => ({ label: t({ ko: `${names[kind]} 가져오기…`, en: `Import ${names[kind].toLowerCase()}…` }), run: () => picker(kind, at) }))
/** What can be put on the canvas: `at` is the stage position it goes to, `anchor` where the choice of generation settings opens. */
export const addItems = (anchor, at) => [{ label: t({ ko: '컷 추가', en: 'Add cut' }), run: () => addCut(at) }, { label: t({ ko: '생성 추가…', en: 'Add generation…' }), run: () => genMenu(anchor, at) }, '-', ...sourceItems(at)]
export function nodeMenu(node) {
  const ids = s.sel.includes(node.id) ? s.sel : [node.id], hash = node.data.ref?.source === 'library' ? node.data.ref.compositeHash : null
  const cut = node.kind === 'cut', runs = cut || node.kind === 'gen', rep = runs ? repTake(node) : null
  // A sound's result is an audio candidate, not a library item, so it has no detail page.
  const openable = rep && takeOutput(rep) !== 'audio'
  return [
    runs && { label: t({ ko: '생성', en: 'Generate' }), run: () => runFor(node.id) },
    s.open.includes(node.id) && { label: t({ ko: '접기', en: 'Fold' }), run: () => foldFrame(node.id) },
    { label: t({ ko: '설정·상세 열기', en: 'Open details' }), run: () => showInspector(true) },
    runs && { label: cut ? t({ ko: '컷 설정 바꾸기', en: 'Change cut settings' }) : t({ ko: '생성 설정 바꾸기', en: 'Change generation settings' }), run: () => chooseSetting(node.id) },
    cut && { label: t({ ko: '앞 컷에서 이어가기', en: 'Continue from previous cut' }), run: () => continueFromPrevious(node.id) },
    runs && { label: ids.length > 1 ? t({ ko: '복제 (선택 전체)', en: 'Duplicate selection' }) : t({ ko: '복제', en: 'Duplicate' }), run: () => duplicateCuts(ids) },
    openable && { label: t({ ko: '결과 상세에서 열기', en: 'Open result in Library' }), run: () => openDetail(rep.resultHash) },
    rep && cut && { label: t({ ko: '결과 프레임 추출', en: 'Extract frame from result' }), run: () => extractFrom({ takeId: rep.id }) },
    hash && { label: t({ ko: '상세에서 열기', en: 'Open in Library' }), run: () => openDetail(hash) },
    hash && node.kind === 'video' && { label: t({ ko: '프레임 추출', en: 'Extract frame' }), run: () => extractFrom({ nodeId: node.id }) },
    '-',
    { label: ids.length > 1 ? t({ ko: `삭제 (${ids.length}개)`, en: `Delete (${ids.length})` }) : t({ ko: '삭제', en: 'Delete' }), danger: true, run: () => removeNodes(ids) },
  ]
}
function takeMenu(cut, take) {
  return [
    take.resultHash && { label: t({ ko: '대표로 지정', en: 'Make main' }), run: () => pickTake(cut.id, take.id) },
    take.resultHash && takeOutput(take) !== 'audio' && { label: t({ ko: '상세에서 열기', en: 'Open in Library' }), run: () => openDetail(take.resultHash) },
    take.resultHash && cut.kind === 'cut' && { label: t({ ko: '프레임 추출', en: 'Extract frame' }), run: () => extractFrom({ takeId: take.id }) },
    '-',
    // An upscale that is still running on the cut is not started again. One that ended with no result runs again with its own setting, as its card button does.
    ...(take.upscaleOf ? [{ label: t({ ko: '다시 업스케일', en: 'Upscale again' }), disabled: s.runBusy || cutRunning(cut), run: () => takeAction(upscaleRetry(take) ? 'upscale-again' : 'upscale', take.id) }] : [
      cut.kind === 'cut' && take.resultHash && { label: t({ ko: '업스케일', en: 'Upscale' }), disabled: s.runBusy || cutRunning(cut), run: () => takeAction('upscale', take.id) },
      { label: t({ ko: '같은 시드로 다시 생성', en: 'Generate again, same seed' }), disabled: s.runBusy, run: () => takeAction('rerun-canvas', take.id) },
      { label: t({ ko: '새 시드로 다시 생성', en: 'Generate again, new seed' }), disabled: s.runBusy, run: () => takeAction('rerun-new', take.id) },
    ]),
  ]
}
function onContextMenu(event) {
  if (!s.project || event.target.closest('input, textarea, select, .vc-add, #toggle-inspector, .vc-float, .vc-seq-player, .vc-controls, .vc-tray-wrap')) return
  event.preventDefault()
  const chip = event.target.closest('.vc-link-chip'), point = { x: event.clientX, y: event.clientY }
  if (chip) return chip.dataset.edge ? openMenu(point, linkMenu(chip.dataset.edge)) : undefined
  const nodeElement = event.target.closest('.vc-node'), media = event.target.closest('.vc-media[data-take]'), slot = event.target.closest('.vc-slot[data-edge]'), edgeEl = event.target.closest('.vc-edge')
  const edgeId = edgeEl?.dataset.edge || slot?.dataset.edge
  const node = nodeById(nodeElement?.dataset.id)
  if (node && !s.sel.includes(node.id)) { applySelection([node.id]); void task(() => request('read_node', { id: node.id })) }
  if (media && (node?.kind === 'cut' || node?.kind === 'gen')) {
    const take = s.project.takes.find(item => item.id === media.dataset.take)
    if (take) return openMenu(point, takeMenu(node, take))
  }
  if (edgeId) {
    const edge = s.project.edges.find(item => item.id === edgeId), from = nodeById(edge?.from)
    return openMenu(point, from && frameRole(from) === 'link' ? linkMenu(edgeId) : [{ label: t({ ko: '연결 끊기', en: 'Disconnect' }), danger: true, run: () => removeEdge(edgeId) }])
  }
  if (node) return openMenu(point, nodeMenu(node))
  if (s.sel.length || s.edgeSel) applySelection([])
  openMenu(point, addItems(point, toStage(event.clientX, event.clientY)))
}

// ---- pointer: select, move, pan, connect ----
let drag = null, pinch = null
const fingers = new Map()
/** Where two fingers are: their middle on the canvas and the distance between them. */
function grip() {
  const [a, b] = [...fingers.values()], rect = $('canvas').getBoundingClientRect()
  return { x: (a.x + b.x) / 2 - rect.x, y: (a.y + b.y) / 2 - rect.y, span: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) }
}
/** A second finger ends what the first one was dragging: the nodes go back and both fingers move the view. */
function fingerDown(event) {
  if (event.pointerType !== 'touch') return
  fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  if (fingers.size !== 2) return
  for (const item of drag?.items ?? []) { item.el.style.left = `${item.ox}px`; item.el.style.top = `${item.oy}px` }
  if (drag) drawEdges()
  if (link) endLink()
  drag = null; pinch = grip()
}
function fingerMove(event) {
  if (!fingers.has(event.pointerId)) return
  fingers.set(event.pointerId, { x: event.clientX, y: event.clientY })
  if (!pinch) return
  const next = grip()
  s.x += next.x - pinch.x; s.y += next.y - pinch.y
  zoomAt(next.span / pinch.span, next.x, next.y)
  pinch = next
}
function fingerUp(event) { fingers.delete(event.pointerId); if (fingers.size < 2) pinch = null }
const formControl = 'button, input, select, textarea, audio, summary'
function onPointerDown(event) {
  if (!s.project || pinch || event.button !== 0 || event.target.closest('.vc-controls, .vc-add, #toggle-inspector, .vc-float, .vc-seq-player, .vc-link-chip, .vc-tray-wrap, .vc-empty-canvas')) return
  const target = event.target
  const out = target.closest('.vc-output')
  if (out) return startLink(event, out.closest('[data-id]').dataset.id, null)
  const input = target.closest('.vc-input')
  if (input) {
    // A frame folded into a link has no card to drag from: replace it by dropping something else on the slot.
    const edge = s.project.edges.find(item => item.id === input.closest('.vc-slot').dataset.edge)
    return edge && nodeEl(edge.from) ? startLink(event, edge.from, edge) : undefined
  }
  const edgeEl = target.closest('.vc-edge'), nodeElement = target.closest('.vc-node')
  if (document.activeElement?.closest?.('.vc-node') && document.activeElement !== nodeElement) document.activeElement.blur()
  if (edgeEl) {
    applySelection([]); s.edgeSel = edgeEl.dataset.edge
    drawEdges(); ctx.hooks.afterSelection?.()
    return
  }
  if (!nodeElement) {
    if (!event.shiftKey && (s.sel.length || s.edgeSel)) applySelection([])
    drag = { kind: 'pan', x: event.clientX, y: event.clientY, ox: s.x, oy: s.y, moved: false }
    return
  }
  const id = nodeElement.dataset.id, additive = event.shiftKey || event.ctrlKey || event.metaKey
  let collapse = null, changed = false
  if (additive) changed = applySelection(s.sel.includes(id) ? s.sel.filter(item => item !== id) : [...s.sel, id])
  else if (!s.sel.includes(id)) changed = applySelection([id])
  else if (s.sel.length > 1) collapse = id
  if (changed && s.selection) void task(() => request('read_node', { id: s.selection }))
  if (target.closest(formControl)) return
  drag = { kind: 'nodes', x: event.clientX, y: event.clientY, moved: false, collapse, items: s.sel.map(item => ({ id: item, node: nodeById(item), el: nodeEl(item) })).filter(item => item.node && item.el).map(item => ({ ...item, ox: item.node.x, oy: item.node.y })) }
}
function onPointerMove(event) {
  if (pinch) return
  if (link) return updateLink(event)
  if (!drag) return
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y
  if (!drag.moved) {
    if (Math.abs(dx) + Math.abs(dy) <= 4) return
    drag.moved = true
    $('canvas').setPointerCapture?.(event.pointerId)
  }
  if (drag.kind === 'pan') { s.x = drag.ox + dx; s.y = drag.oy + dy; return transform() }
  for (const item of drag.items) { item.el.style.left = `${item.ox + dx / s.zoom}px`; item.el.style.top = `${item.oy + dy / s.zoom}px` }
  drawEdges()
}
function onPointerUp(event) {
  if (link) return releaseLink(event)
  if (!drag) return
  const done = drag; drag = null
  if (done.kind !== 'nodes') return
  if (!done.moved) {
    if (done.collapse) { applySelection([done.collapse]); void task(() => request('read_node', { id: done.collapse })) }
    return
  }
  const dx = (event.clientX - done.x) / s.zoom, dy = (event.clientY - done.y) / s.zoom
  // Optimistic: the nodes stay where they were dropped while the edit saves.
  const ops = done.items.map(item => { item.node.x = Math.round(item.ox + dx); item.node.y = Math.round(item.oy + dy); return { op: 'move', id: item.id, x: item.node.x, y: item.node.y } })
  void ui(() => edit(ops))
}
function onKeyDown(event) {
  // The detail panel and the menus own their keys: Escape there is no "clear the selection", Delete on a focused button no "delete the node".
  if (!s.project || s.timelineView || document.querySelector('dialog[open]') || event.target.closest?.('#inspector, .conai-menu')) return
  if (event.key === 'Escape') {
    if (link) endLink()
    else if (s.sel.length || s.edgeSel) applySelection([])
    return
  }
  if (event.target.closest?.('input, textarea, select, [contenteditable]')) return
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault()
    if (s.edgeSel) void removeEdge(s.edgeSel)
    else if (s.sel.length) void removeNodes([...s.sel])
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'd') {
    event.preventDefault()
    void duplicateCuts([...s.sel])
  } else if ((event.key === 'Enter' || event.key === ' ') && event.target.classList?.contains('vc-node')) {
    event.preventDefault()
    applySelection([event.target.dataset.id])
  }
}
export function bindCanvas() {
  const canvas = $('canvas')
  canvas.addEventListener('pointerdown', fingerDown, true)
  canvas.addEventListener('pointermove', fingerMove, true)
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, fingerUp, true)
  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', () => { if (link) endLink(); drag = null })
  canvas.addEventListener('contextmenu', onContextMenu)
  document.addEventListener('keydown', onKeyDown)
  canvas.addEventListener('click', event => { const point = event.detail === 0 && event.target.closest('.vc-output, .vc-input'); if (point) linkMenuOf(point) })
  // The canvas pans instead of scrolling: Tab onto a control outside the view brings its node in.
  canvas.addEventListener('focusin', event => {
    const node = event.target.closest('.vc-node'), box = event.target.getBoundingClientRect(), view = canvas.getBoundingClientRect(), x = box.x + box.width / 2, y = box.y + box.height / 2
    if (node && (x < view.left || x > view.right || y < view.top || y > view.bottom)) reveal(node.dataset.id)
  })
  canvas.addEventListener('dblclick', event => {
    if (event.target.closest(formControl)) return
    const hash = event.target.closest('[data-hash]')?.dataset.hash
    if (hash) void openDetail(hash)
  })
  canvas.addEventListener('wheel', event => {
    if (!s.project || link || event.target.closest('.vc-seq-player, .vc-tray') || (event.target.closest('textarea') && document.activeElement === event.target)) return
    event.preventDefault()
    const rect = canvas.getBoundingClientRect()
    zoomAt(Math.exp(-event.deltaY * 0.0015), event.clientX - rect.x, event.clientY - rect.y)
  }, { passive: false })
  const middle = () => [canvas.clientWidth / 2, canvas.clientHeight / 2]
  $('zoom-in').onclick = () => zoomAt(1.2, ...middle())
  $('zoom-out').onclick = () => zoomAt(1 / 1.2, ...middle())
  $('zoom').onclick = () => zoomAt(1 / s.zoom, ...middle())
  $('fit').onclick = () => fit()
  $('arrange').onclick = event => void ui(async () => { if (s.project.nodes.length) { await edit(arrangeOps()); ctx.hooks.offerUndo(t({ ko: '노드를 정렬했어.', en: 'Nodes arranged.' })) } }, event.currentTarget)
  // 소재 선 on: every source line; off: only the lines of what is selected. Links and order rails always draw.
  $('edges-toggle').onclick = () => {
    s.edges = s.edges === 'all' ? 'selected' : 'all'
    $('edges-toggle').setAttribute('aria-pressed', String(s.edges === 'all'))
    drawEdges()
  }
}

import { patch, openMenu } from './conai-plugin.js'
import { t, count } from './lang.mjs'
import { $, esc, icon, thumbUrl, sourceUrl, fileUrl, clamp, names, phone, holdBack, pullToClose } from './util.mjs'
import { s, ctx, assistant, nodeById, takesOf, repTake, cutState, profileOf, frameRole, continuationOf, allLinks, cuts, outputKind } from './state.mjs'
import { sameValue, resultRef } from './domain.mjs'
import { timelinePlan, drawOrder } from './timeline.mjs'
import { timelinePage } from './assistant-state.mjs'
import { createMonitor } from './monitor.mjs'
import { createTracks } from './tracks.mjs'
import { propertyPanel } from './clip-panel.mjs'
import { ui, request, saveField, reload, publish, saveView, showInspector, doCheck } from './session.mjs'
import { addCut, focusNode, runFor, pickTake, repull, removeNodes, applySelection } from './actions.mjs'
import { modal, picker, promptDialog } from './dialogs.mjs'
import { placeFirst, reveal } from './viewport.mjs'
import { stopPlayback, chooseChain, bindDockResize } from './sequence.mjs'
import { openSettings } from './settings.mjs'
import { toast, notice, tell } from './toast.mjs'
import { renderExport, pressExport, openViewer } from './export.mjs'

let monitor, tracks, plan, currentId, previewId, originalProject, tab, playingTime = 0, muted = false
let bin = 'media', expanded = 0, dragging, viewTimer, waveController
// True once the person cleared the selection: nothing is chosen for them until they choose again.
let cleared = phone()
const waveCache = new Map()
const WORDS = {
  play: t({ ko: '재생', en: 'Play' }), pause: t({ ko: '일시정지', en: 'Pause' }), more: t({ ko: '더 보기', en: 'Show more' }), bring: t({ ko: '가져오기', en: 'Import' }),
  asset: t({ ko: '소재', en: 'Assets' }), caption: t({ ko: '자막', en: 'Caption' }), audio: t({ ko: '소리', en: 'Audio' }), overlay: t({ ko: '겹치기', en: 'Overlay' }), addCaption: t({ ko: '자막 추가', en: 'Add caption' }),
  split: t({ ko: '분할', en: 'Split' }), duplicate: t({ ko: '복제', en: 'Duplicate' }), remove: t({ ko: '삭제', en: 'Delete' }), range: t({ ko: '구간 삭제', en: 'Delete range' }), detach: t({ ko: '소리 분리', en: 'Detach audio' }),
  undo: t({ ko: '실행 취소', en: 'Undo' }), redo: t({ ko: '다시 실행', en: 'Redo' }), chain: t({ ko: '이어 생성', en: 'Generate chain' }), empty: t({ ko: '생성 전', en: 'Not generated' }), format: t({ ko: '영상 설정', en: 'Video settings' }),
}
const selectedClip = () => plan?.clips.find(c => c.id === currentId)
const at = (clip, time) => clip.at <= time && time < clip.at + clip.duration
const playhead = () => monitor?.time ?? playingTime
const viewingId = clip => clip && (previewId ?? clip.takeId)
const viewingTake = clip => clip && s.project.takes.find(take => take.id === viewingId(clip) && take.cutId === clip.nodeId && take.resultHash)
const videoClip = () => plan.clips.findLast(c => c.track === 'video' && at(c, Math.max(0, Math.min(plan.duration - 1/plan.fps, playhead()))))
const round = value => Math.round(value * 1000000) / 1000000
const label = value => String(value).padStart(2, '0')
function timecode(seconds) {
  const ticks = Math.round(seconds * 100)
  return `${label(Math.floor(ticks / 6000))}:${label(Math.floor(ticks / 100) % 60)}.${label(ticks % 100)}`
}
const thumb = clip => clip.ref?.source === 'library' ? thumbUrl(clip.ref.compositeHash) : clip.kind === 'image' ? sourceUrl(clip.ref) : ''
const error = message => notice(message, true)

// At most two waveform requests at a time, only for track rows that entered the viewport.
let waveSlots = [Promise.resolve(), Promise.resolve()], slot = 0
function peaks(clip) {
  if (!clip.ref) return Promise.resolve(null)
  const key = JSON.stringify([clip.ref, clip.fingerprint])
  if (waveCache.has(key)) return waveCache.get(key)
  const signal = waveController.signal, lane = slot++ % waveSlots.length, projectId = s.project.id
  const next = waveSlots[lane].then(async () => {
    if (signal.aborted) return null
    return request('clip_waveform', { id: clip.id, project_id: projectId }, { signal })
  }).catch(() => null)
  waveSlots[lane] = next
  if (waveCache.size >= 128) waveCache.delete(waveCache.keys().next().value)
  waveCache.set(key, next)
  return next
}

function resetMonitor() {
  clearTimeout(viewTimer)
  playingTime = playhead()
  previewId = null
  $('studio-previewing').hidden = true
  monitor?.destroy(); monitor = null
  tracks?.destroy(); tracks = null
  waveController?.abort()
  waveSlots = [Promise.resolve(), Promise.resolve()]
  waveCache.clear()
  dragging = null
  s.editorDirty = false
  toggleDrawer('',false)
  $('studio').classList.remove('cinema')
  $('studio-big').setAttribute('aria-pressed','false')
}
export function leaveEditor() {
  resetMonitor()
  originalProject = plan = currentId = tab = null
  playingTime = expanded = 0
  bin = 'media'; muted = false; cleared = phone()
  $('bin-query').value = ''
  $('studio-volume').innerHTML = icon('volume')
  $('studio-volume').setAttribute('aria-pressed','false')
  $('studio-zoom').value = 0
  $('studio-snap').setAttribute('aria-pressed','true')
}
function ensureMonitor() {
  if (monitor) return
  waveController = new AbortController()
  tracks = createTracks($('studio-tracks'), {
    seek, select: id => selectClip(id, false), clear: clearSelection, edit: moveClip, dropAsset, notice: error, peaks, thumb, locked: s.locks, onLock: () => { saveView(); drawTouch() }, menu: clipMenu,
    transition(id) {
      selectClip(id, true, 'clip')
      toggleDrawer('props',true)
      $('prop-body').querySelector('[data-prop-edit=transition]')?.select()
    },
    onZoom: value => { $('studio-zoom').value = Math.log2(value) },
  })
  monitor = createMonitor($('studio-player'), {
    onTime: updateTime, onError: error, urlFor: clip => sourceUrl(clip.ref),
    onWaiting: waiting => { $('studio-loading').hidden = !waiting },
    onPlaying(playing) {
      $('studio-play').innerHTML = icon(playing ? 'pause' : 'play')
      const word = playing ? WORDS.pause : WORDS.play
      $('studio-play').setAttribute('aria-label', word)
      $('studio-play').title = `${word} (Space)`
      if (!playing) syncTime()
    },
  })
  monitor.setMuted(muted)
  $('studio-play').innerHTML = icon('play')
  $('studio-play').setAttribute('aria-label', WORDS.play)
}

export function editorContext() {
  if (!s.project) return {}
  const data = { view: s.timelineView ? 'timeline' : 'nodes' }
  if (plan && originalProject === s.project) {
    const clip = s.timelineView || selectedClip()?.nodeId === s.selection ? selectedClip() : plan.clips.find(c => c.nodeId === s.selection)
    data.clipId = clip?.id ?? null
    data.clipTakeId = clip?.takeId ?? null
    if (clip) data.clipRange = { track: clip.track, at: round(clip.at), end: round(clip.end) }
    if (s.timelineView) Object.assign(data, { playhead: round(playhead()), playingClipId: videoClip()?.id ?? null,
      viewedTakeId: viewingTake(clip)?.id ?? null, previewing: Boolean(previewId) })
  }
  return data
}
function syncTime() {
  clearTimeout(viewTimer)
  viewTimer = setTimeout(() => { if (s.timelineView && s.project) publish() }, 120)
}
function splitTarget(time) {
  const clip = selectedClip()
  const target = clip && at(clip,time) ? clip : videoClip()
  if (!target || time - target.at < .5 / plan.fps || target.at + target.duration - time <= .5 / plan.fps) return
  return target
}
function updateTime(time) {
  playingTime = time
  if (document.activeElement !== $('studio-time')) $('studio-time').value = timecode(time)
  tracks.position(time, monitor.playing)
  const clip = selectedClip()
  const split = $('studio-touch').querySelector('[data-touch=split]')
  $('studio-split').disabled = !splitTarget(time)
  if (split) split.disabled = $('studio-split').disabled
  const box = $('studio-box')
  if (!dragging) {
    box.hidden = !clip || !['text','overlay'].includes(clip.track) || monitor.playing || !at(clip,time)
    if (!box.hidden) {
      const b = monitor.getBounds(clip)
      Object.assign(box.style, { left: b.x*100+'%', top: b.y*100+'%', width: b.width*100+'%', height: b.height*100+'%' })
    }
  }
}
function seek(time) {
  monitor.pause()
  monitor.seek(Math.round(time * plan.fps) / plan.fps)
  syncTime()
}
function playPause() {
  if (!monitor || !plan.duration) return
  if (monitor.playing) monitor.pause()
  else monitor.play()
}
function setSelected(clip) {
  currentId = clip?.id ?? null
  if (clip) cleared = false
  s.selection = clip?.nodeId ?? null
  s.sel = s.selection ? [s.selection] : []
  s.edgeSel = null
  if (s.nodeDetail?.node.id !== s.selection) s.nodeDetail = null
}
function drawProperties() {
  const clip = selectedClip(), node = nodeById(clip?.nodeId)
  const { nav, body } = propertyPanel(plan, clip, tab, viewingTake(clip))
  const target = $('prop-body'), key = `${currentId}|${tab}`
  if (target.dataset.for !== key) {
    if (target.contains(document.activeElement)) document.activeElement.blur()
    target.scrollTop = 0
    target.dataset.for = key
  }
  target.dataset.id = node?.id ?? ''
  target.dataset.clip = clip?.id ?? ''
  patch($('prop-tabs'), nav)
  patch(target, body, { neighbour: true })
}
function selectClip(id, jump = true, nextTab) {
  const clip = plan.clips.find(item => item.id === id)
  if (!clip) throw new Error(t({ ko: '클립을 찾을 수 없어. 타임라인을 다시 읽어줘.', en: 'This clip is not on the timeline anymore. Read the timeline again.' }))
  if (currentId !== id) {
    resetPreview()
    tab = !clip.ref && nodeById(clip.nodeId)?.kind === 'cut' ? 'generate' : 'clip'
  }
  if (nextTab) tab = nextTab
  if (tab !== 'review' && tab !== 'generate') resetPreview()
  setSelected(clip)
  if (jump && monitor) seek(clip.at)
  if (tracks) { tracks.render(plan, currentId); drawProperties(); drawTools(); updateTime(playhead()) }
  publish()
}
function clearSelection() {
  if (!currentId) return
  resetPreview()
  cleared = true; tab = 'clip'
  setSelected(null)
  tracks.render(plan, null); drawProperties(); drawTools(); updateTime(playhead())
  publish()
}
export function selectEditor(args) {
  if (args.view === 'timeline' && args.id && !plan?.clips.some(c => c.nodeId === args.id)) throw new Error(t({ ko: '이 노드는 편집본에 없어. 생성 노드 보기에서 선택해줘.', en: 'This node is not on the timeline. Select it in the Nodes view.' }))
  if (args.view) changeView(args.view === 'timeline')
  if (args.clip_id || args.time !== undefined) {
    if (!s.timelineView) changeView(true)
    if (args.clip_id) selectClip(args.clip_id)
    if (args.time !== undefined) {
      if (!Number.isFinite(args.time) || args.time < 0 || args.time > plan.duration) throw new Error(t({ ko: '재생 위치가 타임라인 범위를 벗어났어.', en: 'That time is outside the timeline.' }))
      seek(args.time)
    }
  }
  if (args.take_id) {
    const take = takesOf(s.selection).find(item => item.id === args.take_id && item.resultHash)
    if (!take) throw new Error(t({ ko: '선택한 노드의 완료된 테이크를 골라줘.', en: 'Choose a finished take of the selected node.' }))
    if (s.timelineView) { tab = 'generate'; preview(take); drawProperties(); toggleDrawer('props',true) }
    else { s.viewTake[s.selection] = take.id; ctx.hooks.render() }
  }
  publish()
}
export function changeView(timeline) {
  if (s.timelineView === timeline) return
  if (timeline) {
    stopPlayback()
    $('nodes').querySelectorAll('video,audio').forEach(m => m.pause())
    const found = plan?.clips.find(c => c.nodeId === s.selection && c.id === currentId) ?? plan?.clips.find(c => c.nodeId === s.selection)
    if (found && currentId !== found.id) { currentId = found.id; playingTime = found.at; tab = 'clip' }
  } else {
    resetMonitor()
    if (!s.project?.nodes.length) s.selection = null
  }
  s.timelineView = timeline
  ctx.hooks.render()
  if (!timeline) requestAnimationFrame(() => { if (s.placed && s.selection) reveal(s.selection); else placeFirst() })
  saveView()
}
/** Opens 소재 or 속성 where it is not a column of its own: a drawer, a column beside the preview, or a sheet on a phone. */
function toggleDrawer(name, show = !$('studio').classList.contains(name + '-open')) {
  const focused = document.activeElement
  for (const key of ['bin','props']) {
    const panel = $('studio-' + key), opener = $(key === 'bin' ? 'studio-assets' : 'studio-properties'), open = key === name && show
    $('studio').classList.toggle(key + '-open', open)
    opener.setAttribute('aria-expanded', String(open))
    // The focus follows the button into the panel it opened, and goes back when the panel closes.
    if (open && (focused === opener || focused?.closest('#studio-touch'))) panel.querySelector('button')?.focus({ preventScroll:true })
    else if (!open && panel.contains(focused)) (opener.offsetParent ? opener : $('studio-touch').querySelector('button'))?.focus({ preventScroll:true })
  }
  holdBack('panel', Boolean(name) && show && phone(), () => toggleDrawer('',false))
}


// Inputs reach this function through the same page queue for mouse, keyboard and assistant edits.
export async function editTimeline(actions, revision, origin = 'human') {
  if (!s.project) throw new Error(t({ ko: '먼저 프로젝트를 골라줘.', en: 'Open a project first.' }))
  const projectId = s.project.id
  monitor?.pause()
  const result = await request('edit_timeline', { actions, origin, expected_revision: revision })
  if (s.project?.id !== projectId) return
  resetPreview()
  const previous = currentId
  if (result.selection) currentId = result.selection
  else if (actions.some(a => a.op === 'remove' && a.id === currentId)) cleared = true
  if (previous !== currentId) tab = 'clip'
  await reload()
  if (origin === 'assistant' && !s.timelineView && result.selection) {
    const changed = selectedClip()
    if (changed) { setSelected(changed); playingTime = changed.at }
    changeView(true)
  }
  const active = selectedClip()
  if (active && monitor) {
    if (actions.some(a => a.op === 'add' || a.op === 'move' || a.op === 'duplicate') || !at(active, playhead())) seek(active.at)
    drawProperties()
  }
  if (origin === 'assistant') toast(t({ ko: `AI가 ${actions.length}건을 바꿨어.`, en: `AI made ${count(actions.length, 'change')}.` }), { action: { label: t({ ko: '확인', en: 'View' }), run: () => { changeView(true); tab = 'assistant'; drawProperties(); toggleDrawer('props',true) } } })
  publish()
  return result
}
/** The track that keeps a clip from being edited because it is locked, or null. */
const lockedTrack = id => { const track = plan.clips.find(c => c.id === id)?.track; return s.locks.includes(track) ? track : null }
function change(actions, control) {
  const projectId = s.project.id, track = actions.map(a => lockedTrack(a.id)).find(Boolean)
  if (track) {
    toast(t({ ko: '잠근 트랙이야.', en: 'This track is locked.' }), { key: 'locked', action: { label: t({ ko: '잠금 풀기', en: 'Unlock' }), run: () => tracks.unlock(track) } })
    return Promise.resolve()
  }
  return ui(async () => {
    if (s.project?.id !== projectId) throw new Error(t({ ko: '프로젝트가 변경됐어. 다시 선택해줘.', en: 'Another project is open now. Select the clip again.' }))
    const send = () => editTimeline(actions, s.project.revision), [{ op, id, fields }] = actions
    if (op !== 'set') return send()
    return saveField(() => { const clip = plan.clips.find(c => c.id === id); return Object.keys(fields).map(key => clip?.[key]) }, send)
  },control)
}
/** A clip trimmed or moved on the tracks; a finger slips easily, so what it did can be taken back at once. */
async function moveClip(actions, touch) {
  const result = await change(actions)
  if (result && touch) offerUndo(actions[0].op === 'move' ? t({ ko: '클립을 옮겼어.', en: 'Clip moved.' }) : t({ ko: '클립 길이를 바꿨어.', en: 'Clip length changed.' }))
  return result
}
const setFields = (fields, id = currentId) => change([{ op: 'set', id, fields }])
const operations = (ids, track, time, index) => ids.map((nodeId, i) => ({
  op: 'add', track, nodeId, ...(track !== 'video' ? { at: time } : index == null ? {} : { index: index + i }),
}))
export function useImports(ids, track) {
  toggleDrawer('',false)
  return editTimeline(operations(ids, track, playhead()), s.project.revision)
}
function dropAsset(id, track, time = playhead(), index) {
  toggleDrawer('',false)
  if (!nodeById(id)) return error(t({ ko: '이 프로젝트의 소재를 골라줘.', en: 'Choose an asset of this project.' }))
  return change(operations([id],track,time,index))
}
function nodeMode(id) {
  if (id) { s.selection = id; s.sel = [id] }
  changeView(false)
  showInspector(true)
  if (id) focusNode(id)
}
function mediaMenu(button, track) {
  const items = (track === 'audio' ? ['audio'] : ['video','image']).map(kind => ({
    label: t({ ko: `${names[kind]} 가져오기`, en: `Import ${names[kind].toLowerCase()}` }), run: () => picker(kind,undefined,track),
  }))
  const nodes = s.project.nodes.filter(n => frameRole(n) === 'card' && (track === 'audio' ? outputKind(n) === 'audio' : ['image','video'].includes(outputKind(n))))
  if (track && nodes.length) {
    items.push('-')
    for (const n of nodes.slice(0,12)) items.push({ label: n.data.name, run: () => dropAsset(n.id,track) })
    if (nodes.length > 12) items.push({ label: WORDS.more, run:()=>{ showBin(track === 'audio' ? 'audio':'media'); toggleDrawer('bin',true) } })
  }
  openMenu(button,items)
}
function drawBin() {
  for (const button of $('bin-tabs').querySelectorAll('[data-bin]')) {
    button.classList.toggle('active', button.dataset.bin === bin)
    button.setAttribute('aria-pressed',String(button.dataset.bin === bin))
  }
  const add = $('bin-add')
  add.textContent = { media: WORDS.bring, cut: t({ ko: '컷 추가', en: 'Add cut' }), audio: WORDS.bring, text: WORDS.addCaption }[bin]
  if (bin !== 'media') add.removeAttribute('aria-haspopup')
  else add.setAttribute('aria-haspopup','menu')
  const key = $('bin-query').value.trim().toLowerCase()
  const match = text => text.toLowerCase().includes(key)
  const grid = $('bin-items')
  grid.classList.toggle('studio-list',bin === 'text' || bin === 'audio')
  if (bin === 'text') {
    const texts = plan.clips.filter(c => c.track === 'text' && match(c.text)).sort((a,b)=>a.at-b.at)
    patch(grid,texts.map(c => `<button class="conai-list-row" data-caption="${esc(c.id)}"><span class="muted studio-fig">${timecode(c.at)}</span><span class="conai-row-title">${esc(c.text)}</span></button>`).join('') || `<div class="conai-empty">${t({ ko: '자막이 없어.', en: 'No captions.' })}</div>`)
    return
  }
  const list = s.project.nodes.filter(n => {
    if (!match(n.data.name ?? '')) return false
    if (bin === 'cut') return n.kind === 'cut' || n.kind === 'gen'
    if (bin === 'audio') return outputKind(n) === 'audio'
    return ['image','video'].includes(outputKind(n)) && frameRole(n) === 'card'
  })
  const shown = list.slice(0,48 + expanded)
  const items = shown.map(node => {
    const generator = node.kind === 'cut' || node.kind === 'gen', take = generator ? repTake(node) : null
    const ref = take ? resultRef(take) : node.data.ref, kind = outputKind(node)
    const pic = ref && thumb({kind,ref}), duration = take?.resultDuration ?? node.data.duration
    const word = generator && (cutState(node).word || (ref ? '' : WORDS.empty))
    const badge = word || (duration ? Number(duration).toFixed(2) + t({ ko: '초', en: 's' }) : names[kind])
    const title = esc(node.data.name)
    return `<button class="conai-media-card studio-source" type="button" aria-label="${t({ ko: `${title} 소재 메뉴`, en: `${title}, asset menu` })}" data-source="${esc(node.id)}" title="${title}" draggable="true" aria-haspopup="menu">
      <span class="conai-media">${pic ? `<img loading="lazy" src="${pic}" alt="" draggable="false">` : icon(kind === 'audio' ? 'music' : 'film',22)}
      ${bin==='audio' ? '' : `<span class="conai-overlay-badge xs br">${esc(badge)}</span>`}</span>
      <span class="conai-media-body"><span class="conai-media-title">${title}</span></span></button>`
  }).join('')
  const more = list.length > shown.length ? buttonMore : ''
  const chain = bin === 'cut' && !key && cuts().length > 1 ? `<button data-studio="chain" class="studio-chain" aria-haspopup="menu">${icon('link')}${WORDS.chain}</button>` : ''
  patch(grid,chain + items + more || `<p class="conai-empty">${key ? t({ ko: '찾는 소재가 없어.', en: 'No matching assets.' }) : bin === 'cut' ? t({ ko: '컷이 없어.', en: 'No cuts.' }) : bin === 'audio' ? t({ ko: '소리가 없어.', en: 'No audio.' }) : t({ ko: '소재가 없어.', en: 'No assets.' })}</p>`)
}
const buttonMore = `<button class="ghost" data-studio="bin-more">${WORDS.more}</button>`
function showBin(key) {
  bin = key; expanded = 0
  $('bin-query').value = ''
  drawBin()
}
function sourceMenu(button) {
  const node = nodeById(button.dataset.source), kind = outputKind(node), visual = ['image','video'].includes(kind)
  const linked = plan.clips.find(c => c.nodeId === node.id)
  const ref = ['cut','gen'].includes(node.kind) ? repTake(node) && resultRef(repTake(node)) : node.data.ref
  const clip = () => { selectClip(linked.id,true,'generate'); toggleDrawer('',false) }
  openMenu(button,[
    visual && ref?.source === 'library' && {label:t({ ko: '크게 보기', en: 'View larger' }),run:()=>openViewer({hash:ref.compositeHash,title:node.data.name,kind:kind === 'image' ? 'image' : 'video'})},
    linked && {label:t({ ko: '사용한 클립으로 이동', en: 'Go to its clip' }),run:()=>{selectClip(linked.id);toggleDrawer('',false)}},
    linked && ['cut','gen'].includes(node.kind) && {label:t({ ko: '생성 설정 열기', en: 'Open generation settings' }),run:clip},
    visual && {label:t({ ko: '영상 트랙에 추가', en: 'Add to the video track' }),run:()=>dropAsset(node.id,'video')},
    visual && {label:t({ ko: '현재 위치에 겹치기', en: 'Overlay at the playhead' }),run:()=>dropAsset(node.id,'overlay')},
    ['video','audio'].includes(kind) && {label:t({ ko: '소리로 추가', en: 'Add as audio' }),run:()=>dropAsset(node.id,'audio')},
    '-',{label:t({ ko: '노드에서 열기', en: 'Open in Nodes' }),run:()=>nodeMode(node.id)},
    {label:t({ ko: '프로젝트에서 빼기', en: 'Remove from project' }),danger:true,run:()=>removeNodes([node.id])},
  ])
}
/** The menu of a clip on the tracks, for a right click. */
function clipMenu(id, point) {
  selectClip(id,false)
  const clip = selectedClip()
  openMenu(point,[
    {label:WORDS.split,hint:'S',disabled:$('studio-split').disabled,run:()=>operation('split')},
    {label:WORDS.duplicate,hint:'Ctrl+D',run:()=>operation('duplicate')},
    {label:`${WORDS.range}…`,run:cutDialog},
    clip.kind === 'video' && clip.track !== 'audio' && {label:WORDS.detach,run:()=>detach(clip)},
    '-',{label:WORDS.remove,hint:'Delete',danger:true,run:()=>operation('remove')},
  ],{label:t({ ko: '클립', en: 'Clip' })})
}

function resetPreview() {
  if (!previewId) return
  previewId = null
  monitor?.setPlan(plan)
  $('studio-previewing').hidden = true
}
function preview(take) {
  const clip = selectedClip()
  if (!clip || !monitor || !take) return
  if (take.id === clip.takeId) return resetPreview()
  previewId = take.id
  const duration = take.resultDuration ?? clip.sourceDuration
  const start = Math.min(clip.in, Math.max(0,duration - 1/plan.fps))
  const swapped = { ...clip, ref:resultRef(take), takeId:take.id, in:start, out:Math.min(duration,clip.out) }
  $('studio-previewing').hidden = false
  monitor.setPlan({ ...plan, clips:plan.clips.map(c=>c===clip ? swapped : c) })
  if (!at(clip,playhead())) seek(clip.at)
}
function compare(clip) {
  const list = takesOf(clip.nodeId).filter(take => take.resultHash)
  const shown = viewingTake(clip) ?? list.at(-1), other = list.find(take => take.id === clip.takeId && take !== shown) ?? list.findLast(take => take !== shown)
  if (!other || !shown) return
  monitor.pause()
  const tile = take => `<div><video playsinline preload="metadata" controls src="${fileUrl(take.resultHash)}" poster="${thumbUrl(take.resultHash)}"></video>
    <button data-compare="${esc(take.id)}" ${take.id===clip.takeId?'disabled':''}>${t({ ko: '테이크', en: 'Take' })} ${list.indexOf(take)+1} · ${take.id===clip.takeId ? t({ ko: '사용 중', en: 'In use' }) : t({ ko: '클립에 적용', en: 'Use in this clip' })}</button></div>`
  modal(t({ ko: '테이크 비교', en: 'Compare takes' }), `<div class="studio-compare">${tile(other)}${tile(shown)}</div>`, { close: t({ ko: '닫기', en: 'Close' }), extra: `<button id="play-pair" class="start">${t({ ko: '같이 재생', en: 'Play both' })}</button>` })
  const videos = [...$('modal').querySelectorAll('video')]
  videos[0].muted = true
  $('play-pair').onclick = () => {
    for (const v of videos) { v.currentTime = 0; v.play().catch(()=>error(t({ ko: '영상을 재생할 수 없어.', en: 'Could not play the video.' }))) }
  }
  for (const el of $('modal').querySelectorAll('[data-compare]')) el.onclick = () => { $('modal').close(); void setFields({takeId:el.dataset.compare},clip.id) }
}


/** What acts on the selected clip: the timeline's own buttons and, on a phone, the bar at the bottom. */
function drawTools() {
  const clip = selectedClip()
  $('studio-excise').disabled = $('studio-delete').disabled = $('studio-copy').disabled = !clip
  drawTouch()
}
function drawTouch() {
  const tool = (act, name, label, off = false) => `<button class="ghost" data-touch="${act}" ${off ? 'disabled' : ''}>${icon(name,20)}<span>${label}</span></button>`
  patch($('studio-touch'), (selectedClip()
    ? tool('split','split',WORDS.split,$('studio-split').disabled) + tool('props','sliders',t({ ko: '속성', en: 'Edit' })) + tool('copy','copy',WORDS.duplicate) + tool('delete','trash',WORDS.remove)
    : tool('assets','frame',WORDS.asset) + tool('caption','type',WORDS.caption) + tool('audio','music',WORDS.audio) + tool('overlay','layers',WORDS.overlay))
    + tool('undo','undo',WORDS.undo,!canUndo()) + tool('redo','redo',WORDS.redo,!canRedo()))
}
export const canUndo = () => Boolean(s.project?.editor?.canUndo || s.project?.editor?.assistant?.canUndo)
export const canRedo = () => Boolean(s.project?.editor?.canRedo)
/** One step back or forward in what the server keeps, from either view: the assistant's last batch while nothing came after it, else the timeline's own steps. */
export function step(op) {
  if (!(op === 'undo' ? canUndo() : canRedo())) return
  if (op === 'undo' && s.project.editor.assistant?.canUndo) return ui(async () => { await request('undo', { expected_revision: s.project.revision }); await reload() })
  return change([{ op }])
}
/** The two tools a phone keeps in the header's menu. */
export const trackItems = () => tracks ? [{ label: t({ ko: '자석 맞춤', en: 'Snap' }), icon: icon(tracks.snap ? 'check' : 'snap'), run: () => $('studio-snap').click() }, { label: t({ ko: '전체 맞춤', en: 'Fit all' }), icon: icon('fit'), run: () => tracks.fit() }] : []
function updateStudio() {
  $('studio-empty').hidden = Boolean(plan.clips.length)
  $('studio-player').hidden = !plan.clips.length
  $('studio-play').disabled = $('studio-next').disabled = $('studio-prev').disabled = !plan.duration
  $('studio').style.setProperty('--ratio', plan.width/plan.height)
  $('studio-total').textContent = timecode(plan.duration)
  drawBin(); drawProperties(); drawTools()
}
/** The parts of the header that belong to the timeline: shown in either view. */
export function renderTimelineHeader() {
  $('studio-format').textContent = `${plan.aspect} · ${plan.resolution}p`
  renderExport(plan)
}
export function renderStudio() {
  $('mode-timeline').setAttribute('aria-pressed', String(s.timelineView))
  $('mode-nodes').setAttribute('aria-pressed', String(!s.timelineView))
  const changed = s.project !== originalProject
  let needPlan = false
  if (changed) {
    const next = timelinePlan(s.project)
    for (const clip of next.clips) if (clip.nodeId) {
      const node = nodeById(clip.nodeId), state = ['cut','gen'].includes(node?.kind) ? cutState(node) : null
      if (state?.key === 'failed') clip.state = 'failed'
      else if (['waiting','queued','generating','current'].includes(state?.key)) clip.state = 'running'
      if (!clip.ref || clip.state) clip.pendingLabel = clip.unfit ? t({ ko: '트랙과 안 맞음', en: 'Does not fit' }) : state?.word || WORDS.empty
    }
    needPlan = !sameValue(plan,next)
    plan = next
    originalProject = s.project
    const state = s.project.editor
    assistant.keep('timeline', { ...timelinePage(plan), ...state, revision:s.project.revision }, { duration:plan.duration, clips:plan.clips.length, revision:s.project.revision })
    const links = allLinks(true).filter(l=>l.stale).map(l=>({ edgeId:l.edge.id, sourceId:l.source.id, targetId:l.target.id, frameId:l.frame.id }))
    assistant.keep('staleFrames',links,{count:links.length})
  }
  if (!s.timelineView) return
  if (!monitor) needPlan = true
  ensureMonitor()
  const active = cleared ? null : selectedClip() ?? plan.clips.find(c=>c.nodeId===s.selection) ?? plan.clips[0]
  if (currentId !== active?.id && tab !== 'check') tab = !active?.ref && active?.nodeId ? 'generate' : 'clip'
  setSelected(active)
  tracks.render(plan,currentId)
  if (needPlan) {
    previewId = null
    $('studio-previewing').hidden = true
    const restore = playingTime
    monitor.setPlan(plan)
    if (restore > 0 && !monitor.playing) monitor.seek(restore)
  }
  updateStudio()
  updateTime(playhead())
}
/** Opens the check list in the right panel of the view that is showing. */
function showCheck() {
  if (!s.timelineView) { s.tab = 'checks'; showInspector(true, false); return }
  tab = 'check'; drawProperties(); toggleDrawer('props',true)
}
const clipOf = id => plan?.clips.find(clip => clip.nodeId === id)
/** Goes to what a check row is about, with the list still open: the clip and its time, or the node on the canvas. */
function showProblem(id) {
  if (s.timelineView && clipOf(id)) return selectClip(clipOf(id).id, true, 'check')
  if (s.timelineView) changeView(false)
  applySelection([id]); s.tab = 'checks'
  showInspector(true, false)
  reveal(id)
}
/** Opens the settings of a node: its clip's 생성 tab, or the panel of the canvas. */
function openNode(id) {
  if (!s.timelineView || !clipOf(id)) return nodeMode(id)
  selectClip(clipOf(id).id, true, 'generate'); toggleDrawer('props',true)
}
export function followNode(id, takeId) {
  if (!s.timelineView || !plan || !id) return
  const clip = plan.clips.find(c => c.nodeId === id)
  if (clip) {
    selectClip(clip.id, true, takeId || !clip.ref ? 'generate' : 'clip')
    if (takeId) selectEditor({take_id: takeId})
    if (!clip.ref) toggleDrawer('props', true)
  } else changeView(false)
}
export function formatDialog() {
  const options = (id,label,values,selected,unit) => `<label class="conai-field-row"><span>${label}</span><select id="${id}">${values.map(value=>`<option value="${value}" ${value===selected?'selected':''}>${value}${unit ?? ''}</option>`).join('')}</select></label>`
  modal(WORDS.format, options('format-aspect', t({ ko: '화면 비율', en: 'Aspect ratio' }), ['16:9','9:16','1:1'], plan.aspect) + options('format-size', t({ ko: '해상도', en: 'Resolution' }), [720,1080], plan.resolution, 'p') + options('format-fps', t({ ko: '프레임', en: 'Frame rate' }), [24,30,60], plan.fps, ' fps'), { primary: t({ ko: '적용', en: 'Apply' }) })
  $('dialog-primary').onclick = () => {
    const aspect = $('format-aspect').value, fps = Number($('format-fps').value), resolution = Number($('format-size').value)
    $('modal').close()
    if (plan.aspect !== aspect || plan.fps !== fps || plan.resolution !== resolution) void change([{ op:'format',aspect,fps,resolution }])
  }
}
function cutDialog() {
  const clip = selectedClip()
  if (!clip) return
  if (lockedTrack(clip.id)) return change([{ id: clip.id }])
  monitor.pause()
  const begin = clip.at, end = begin+clip.duration
  const from = at(clip,playhead()) ? playhead() : begin
  const last = Math.min(end,from+Math.min(1,clip.duration/2))
  modal(WORDS.range, `<dl class="conai-kv"><dt>${t({ ko: '클립', en: 'Clip' })}</dt><dd>${esc(clip.name || clip.text)}</dd><dt>${t({ ko: '구간', en: 'Range' })}</dt><dd>${timecode(begin)} – ${timecode(end)}</dd></dl>
    <label class="conai-field-row"><span>${t({ ko: '시작(초)', en: 'Start (s)' })}</span><input id="cut-from" type="number" step="any" value="${Number(from.toFixed(2))}"></label>
    <label class="conai-field-row"><span>${t({ ko: '끝(초)', en: 'End (s)' })}</span><input id="cut-to" type="number" step="any" value="${Number(last.toFixed(2))}"></label>`,
    { primary: WORDS.range, danger: true })
  $('dialog-primary').onclick = async () => {
    const op = {op:'cut',id:clip.id,from:$('cut-from').valueAsNumber,to:$('cut-to').valueAsNumber}
    const result = await change([op],$('dialog-primary'))
    if (result) { $('modal').close(); seek(op.from) }
  }
}
async function addCaption() {
  monitor.pause()
  const start = playhead(), text = await promptDialog(WORDS.addCaption, t({ ko: '자막 내용', en: 'Caption text' }), '', t({ ko: '추가', en: 'Add' }), t({ ko: '자막 내용을 써줘.', en: 'Enter the caption text.' }))
  if (!text) return
  const end = plan.duration > start ? Math.min(plan.duration, start + 3) : start + 3
  await change([{op:'add',track:'text',text,at:start,end}])
  if (!phone()) toggleDrawer('props',true)
}


function readField(el, clip) {
  const key = el.dataset.propEdit
  if (el.type !== 'number') return { [key]:el.value }
  if (!el.checkValidity() || !Number.isFinite(el.valueAsNumber)) throw new Error(el.max ? t({ ko: `${el.min}부터 ${el.max} 사이로 써줘.`, en: `Enter ${el.min} to ${el.max}.` }) : t({ ko: `${el.min} 이상으로 써줘.`, en: `Enter ${el.min} or more.` }))
  let value = el.valueAsNumber
  if ('percent' in el.dataset) value /= 100
  if (key === 'length') return { out: clip.in + value * clip.speed }
  if (key === 'at') return { at:value }
  return { [key]:value }
}
/** What is wrong with a value stands under its row until it is put right; the value itself stays as typed. */
function fieldNote(el, message) {
  const row = el.closest('.conai-field-row')
  if (!row) return message && error(message)
  row.querySelector('.conai-field-note')?.remove()
  el.setAttribute('aria-invalid',String(Boolean(message)))
  if (message) row.insertAdjacentHTML('beforeend',`<p class="conai-field-note destructive" role="alert">${esc(message)}</p>`)
}
function editField(el) {
  const clip = selectedClip()
  if (!clip || el.closest('[data-clip]')?.dataset.clip !== clip.id) return
  fieldNote(el,'')
  if (el.value === el.defaultValue) return
  let fields
  try { fields = readField(el,clip) } catch (e) { fieldNote(el,e.message); return }
  // Text that could not be saved stays in its field; the header offers to send it again.
  void setFields(fields,clip.id).then(result=>{
    if (!result && el.isConnected && el.type === 'number') el.value = el.defaultValue
    if (!result && monitor) monitor.setPlan(plan)
  })
}
function dragBox(event) {
  const clip = selectedClip()
  if (event.button !== 0 || !clip || dragging) return
  event.preventDefault()
  const rect = $('studio-frame').getBoundingClientRect(), box = $('studio-box')
  dragging = { clip, id:event.pointerId, resize:event.target.tagName === 'BUTTON', x:event.clientX, y:event.clientY, rect, width:box.clientWidth, height:box.clientHeight }
  box.setPointerCapture(event.pointerId)
}
function moveBox(event) {
  const drag = dragging
  if (!drag || event.pointerId !== drag.id) return
  const { clip, rect } = drag
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y
  const ratio = Math.max(.01,1+2*(Math.abs(dx)>Math.abs(dy) ? dx/Math.max(drag.width,1) : dy/Math.max(drag.height,1)))
  drag.fields = !drag.resize ? { x:clamp(clip.x+dx/rect.width,0,1), y:clamp(clip.y+dy/rect.height,0,1) }
    : clip.track==='text' ? { size:clamp(Math.round(clip.size*ratio),1,1080) } : { scale:clamp(clip.scale*ratio,.05,1) }
  const moved = { ...clip,...drag.fields }
  monitor.setPlan({ ...plan,clips:plan.clips.map(c=>c.id===clip.id?moved:c) })
  const b = monitor.getBounds(moved)
  Object.assign($('studio-box').style,{ left:b.x*100+'%',top:b.y*100+'%',width:b.width*100+'%',height:b.height*100+'%' })
}
function finishBox(commit) {
  if (!dragging) return
  const {clip,fields} = dragging
  dragging = null
  monitor.setPlan(plan)
  if (fields && commit) void setFields(fields,clip.id)
}
function pickOnScreen(event) {
  if (monitor.playing) return playPause()
  const rect = $('studio-frame').getBoundingClientRect()
  const x = (event.clientX-rect.left)/rect.width, y = (event.clientY-rect.top)/rect.height
  const hit = drawOrder(plan.clips).findLast(clip=>{
    if (!['overlay','text'].includes(clip.track) || !at(clip,playhead())) return false
    const b = monitor.getBounds(clip)
    return x>=b.x && x<=b.x+b.width && y>=b.y && y<=b.y+b.height
  })
  if (hit) { selectClip(hit.id,false,'clip'); if (!phone()) toggleDrawer('props',true) }
  else playPause()
}
function detach(clip) {
  if (!clip.volume) return error(t({ ko: '소리가 꺼진 클립이야.', en: 'This clip is muted.' }))
  const {nodeId,takeId,speed,volume,fadeIn,fadeOut,at} = clip
  return change([{op:'add',track:'audio',nodeId,...(takeId ? {takeId}:{}),in:clip.in,out:clip.out,speed,volume,fadeIn,fadeOut,at},
    {op:'set',id:clip.id,fields:{volume:0}}])
}
async function studioAction(button) {
  const clip = selectedClip(), node = nodeById(clip?.nodeId), take = viewingTake(clip)
  const action = button.dataset.studio
  if (action==='bin-more') { expanded += 48; return drawBin() }
  if (action==='chain') return chooseChain({currentTarget:button})
  if (action==='format') return formatDialog()
  if (!clip) return
  if (action==='node') return nodeMode(node.id)
  if (action==='settings') return openSettings(node.kind)
  if (action==='compare') return compare(clip)
  if (action==='repull') return repull(continuationOf(node).edge.id)
  if (action==='representative') return pickTake(clip.nodeId,take.id)
  if (action==='revert-take') { resetPreview(); drawProperties(); publish(); return }
  if (action==='use-take') return setFields({takeId:take.id})
  if (action==='mute-clip') return setFields({volume:clip.volume ? 0 : 1})
  if (action==='cut') return cutDialog()
  if (action==='detach') return detach(clip)
  if (action==='generate') {
    if (!profileOf(node)) return openSettings(node.kind)
    monitor.pause()
    if (clip.takeId && !s.project.timeline?.clips.find(c=>c.id===clip.id)?.takeId) {
      if (!await setFields({takeId:clip.takeId},clip.id)) return
    }
    return runFor(node.id)
  }
}
function studioClick(e) {
  const b = e.target.closest('button')
  if (!b || b.disabled) return
  const d = b.dataset
  if ('panelClose' in d) return toggleDrawer('',false)
  if (d.bin) return showBin(d.bin)
  if (d.source) return sourceMenu(b)
  if (d.caption) { selectClip(d.caption); toggleDrawer('',false); return }
  if (d.studio) { void studioAction(b).catch(tell); return }
  if (d.studioTab) {
    if (d.studioTab !== 'generate' && d.studioTab !== 'review') resetPreview()
    tab = d.studioTab; drawProperties(); publish()
  }
  if (d.align && selectedClip()?.align !== d.align) void setFields({align:d.align})
  if (d.fit && selectedClip()?.fit !== d.fit) void setFields({fit:d.fit})
  if (d.shift) void change([{op:'move',id:currentId,index:plan.clips.findIndex(c=>c.id===currentId)+Number(d.shift)}])
  if (d.previewTake) {
    const clip = selectedClip()
    const take = takesOf(clip.nodeId).find(item => item.id === d.previewTake)
    preview(take); drawProperties(); publish()
  }
}
async function operation(op) {
  const clip = op === 'split' ? splitTarget(playhead()) : selectedClip()
  if (!clip) return
  const result = await change([{op,id:clip.id,...(op==='split'?{time:playhead()}:{})}])
  if (result && op === 'remove') offerUndo(t({ ko: '클립을 지웠어.', en: 'Clip deleted.' }))
  return result
}
/** The notice outlives the edit it is about, so it takes back nothing once something else was changed. */
function offerUndo(message) {
  const { id, revision } = s.project
  toast(message, { key: 'undo', action: { label: WORDS.undo, run: () => { if (s.project?.id === id && s.project.revision === revision) return step('undo') } } })
}
const touchActions = {
  split: () => operation('split'), props: () => toggleDrawer('props',true), copy: () => operation('duplicate'), delete: () => operation('remove'),
  assets: () => toggleDrawer('bin',true), caption: addCaption, audio: button => mediaMenu(button,'audio'), overlay: button => mediaMenu(button,'overlay'),
  undo: () => step('undo'), redo: () => step('redo'),
}
function keydown(e) {
  if (!s.project || e.isComposing || e.defaultPrevented || document.querySelector('dialog[open],.conai-menu')) return
  if (e.target.closest?.('input:not([type=range]),textarea,select,[contenteditable]')) return
  const key = e.key.toLowerCase(), command = e.ctrlKey || e.metaKey
  if (command && (key==='z' || key==='y')) { e.preventDefault(); void step(e.shiftKey || key==='y' ? 'redo' : 'undo'); return }
  if (!s.timelineView) return
  if (command && key==='d') void operation('duplicate')
  else if (command && key==='b') void operation('split')
  else if (command || e.altKey) return
  else if (key==='escape') {
    if (dragging) finishBox(false)
    else if ($('studio').classList.contains('cinema')) $('studio-big').click()
    else if (window.innerWidth < 1100 && $('studio').matches('.bin-open,.props-open')) toggleDrawer('',false)
    else clearSelection()
  } else if (key===' ' && (!e.target.closest('button') || e.target.closest('.vc-track-clip'))) playPause()
  else if (key==='s') void operation('split')
  else if (key==='delete' || key==='backspace') { if (!e.repeat) void operation('remove') }
  else if (key==='arrowleft' || key==='arrowright') seek(playhead()+(key==='arrowright'?1:-1)*(e.shiftKey ? 1 : 1/plan.fps))
  else if (key==='home' || key==='end') seek(key==='end'?plan.duration:0)
  else return
  e.preventDefault()
}

export function bindStudio() {
  Object.assign(ctx.hooks,{ editorContext, leaveEditor, useImports, followNode, formatDialog, showCheck, openNode, showProblem, offerUndo, toggleAssets: () => toggleDrawer('bin'), pause: () => monitor?.pause(),
    playTimeline() { if (monitor) { resetPreview(); seek(0); monitor.play() } },
  })
  const resize = $('studio-resize'), dock = resize.parentElement
  bindDockResize(resize, () => dock.offsetHeight, height => {
    dock.style.height = height == null ? '' : clamp(height, 132, Math.max(132, $('studio').clientHeight - 200)) + 'px'
  })
  for (const name of ['bin','props']) pullToClose($(`studio-${name}`).firstElementChild, $(`studio-${name}`), () => toggleDrawer('',false))
  $('mode-timeline').onclick = () => changeView(true)
  $('mode-nodes').onclick = () => changeView(false)
  $('studio-properties').onclick = () => toggleDrawer('props')
  $('studio-format').onclick = formatDialog
  $('studio-check').onclick = e => { showCheck(); void ui(()=>doCheck(),e.currentTarget) }
  $('studio-export').onclick = () => pressExport(plan)
  $('studio-touch').onclick = e => { const button = e.target.closest('[data-touch]'); if (button) void touchActions[button.dataset.touch](button) }
  $('empty-video').onclick = () => void picker('video',undefined,'video')
  $('empty-cut').onclick = () => void addCut()
  $('bin-add').onclick = e => {
    if (bin==='cut') return void addCut()
    if (bin==='text') return void addCaption()
    if (bin==='audio') return void picker('audio',undefined,'audio')
    mediaMenu(e.currentTarget)
  }
  $('bin-query').oninput = () => { expanded = 0; drawBin() }
  $('bin-items').ondragstart = e => {
    const item = e.target.closest('[data-source]')
    if (!item) return
    e.dataTransfer.setData('application/x-conai-node',item.dataset.source)
    e.dataTransfer.effectAllowed = 'copy'
  }
  $('studio').addEventListener('click',studioClick)
  $('studio').addEventListener('pointerdown', e => {
    // Only the drawer over the preview closes on a press beside it; a column or a sheet stays until it is closed.
    if (window.innerWidth >= 900 && $('studio').classList.contains('bin-open') && !e.target.closest('#studio-bin')) toggleDrawer('',false)
  })
  $('prop-body').oninput = () => {
    if (!s.editorDirty) { s.editorDirty = true; publish() }
  }
  $('prop-body').onchange = e => {
    s.editorDirty = false
    if (e.target.dataset.propEdit) editField(e.target)
    syncTime()
  }
  $('prop-body').onfocusout = () => {
    if (s.editorDirty) { s.editorDirty = false; syncTime() }
  }
  $('studio-time').onchange = e => {
    const value = e.target.value.trim(), parts = value.split(':').map(Number)
    if (!/^(?:\d+:)?\d+(?:\.\d+)?$/.test(value)) error(t({ ko: '분:초나 초로 써줘.', en: 'Enter a time as min:sec or seconds.' }))
    else seek(parts.length===2 ? parts[0]*60+parts[1] : parts[0])
    e.target.value = timecode(playhead())
  }
  $('studio-time').onkeydown = e => { if (e.key==='Enter') e.target.blur() }
  $('studio-play').onclick = playPause
  $('studio-player').onclick = pickOnScreen
  $('studio-prev').onclick = () => seek(playhead()-1/plan.fps)
  $('studio-next').onclick = () => seek(playhead()+1/plan.fps)
  $('studio-volume').onclick = e => {
    muted = !muted; monitor.setMuted(muted)
    e.currentTarget.innerHTML = icon(muted?'mute':'volume')
    e.currentTarget.setAttribute('aria-pressed',String(muted))
  }
  $('studio-big').onclick = e => e.currentTarget.setAttribute('aria-pressed',String($('studio').classList.toggle('cinema')))
  const box = $('studio-box')
  box.onpointerdown = dragBox; box.onpointermove = moveBox
  box.onpointerup = () => finishBox(true)
  box.onlostpointercapture = () => finishBox(false)
  $('studio-in').onclick = () => tracks.zoom(1.5)
  $('studio-out').onclick = () => tracks.zoom(1/1.5)
  $('studio-fit').onclick = () => tracks.fit()
  $('studio-zoom').oninput = e => tracks.zoom(2**Number(e.target.value)/tracks.scale)
  $('studio-snap').onclick = e => e.currentTarget.setAttribute('aria-pressed',String(tracks.toggleSnap()))
  for (const [id,op] of Object.entries({split:'split',copy:'duplicate',delete:'remove'})) $('studio-'+id).onclick = () => void operation(op)
  $('studio-undo').onclick = () => void step('undo')
  $('studio-redo').onclick = () => void step('redo')
  $('studio-excise').onclick = cutDialog
  $('studio-caption').onclick = addCaption
  $('studio-audio').onclick = e => mediaMenu(e.currentTarget,'audio')
  $('studio-overlay').onclick = e => mediaMenu(e.currentTarget,'overlay')
  // A tool pressed with the mouse gives the focus back, also when the dialog or menu it opened returns it, so Space plays next; one reached with the keyboard keeps its own Space.
  let pressed = null
  $('studio').addEventListener('click', e => { pressed = e.detail ? e.target.closest('.studio-bar button,.studio-transport button') : null; if (pressed && pressed === document.activeElement) pressed.blur() })
  $('studio').addEventListener('focusin', e => { if (e.target === pressed) pressed.blur() })
  document.addEventListener('keydown', e => { if (e.key === 'Tab') pressed = null }, true)
  document.addEventListener('keydown',keydown)
  window.addEventListener('pagehide',leaveEditor)
}

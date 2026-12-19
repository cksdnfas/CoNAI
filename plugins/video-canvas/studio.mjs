import { $, esc, icon, thumbUrl, sourceUrl, fileUrl, patch, uuid, clamp, fraction, isTerminal, names } from './util.mjs'
import { s, ctx, assistant, nodeById, takesOf, repTake, cutState, profileOf, frameRole, continuationOf, allLinks, activeChain, cuts, outputKind } from './state.mjs'
import { sameValue, resultRef } from './domain.mjs'
import { timelinePlan } from './timeline.mjs'
import { timelinePage } from './assistant-state.mjs'
import { createMonitor } from './monitor.mjs'
import { createTracks } from './tracks.mjs'
import { propertyPanel } from './clip-panel.mjs'
import { ui, request, reload, publish, saveView, showInspector, doCheck, openDetail } from './session.mjs'
import { addCut, focusNode, runFor, pickTake, repull } from './actions.mjs'
import { modal, picker, promptDialog } from './dialogs.mjs'
import { fit, reveal } from './viewport.mjs'
import { stopPlayback, chooseChain, cancelChain, cancelExport, bindDockResize } from './sequence.mjs'
import { openSettings } from './settings.mjs'
import { toast, notice } from './toast.mjs'
import { menuAt } from './menu.mjs'

let monitor, tracks, plan, currentId, previewId, originalProject, tab, playingTime = 0, muted = false
let bin = 'media', expanded = 0, dragging, viewTimer, waveController, exportBusy = false
const waveCache = new Map()
const selectedClip = () => plan?.clips.find(c => c.id === currentId)
const at = (clip, time) => clip.at <= time && time < clip.at + clip.duration
const playhead = () => monitor?.time ?? playingTime
const viewingId = clip => clip && (previewId ?? clip.takeId)
const viewingTake = clip => clip && s.project.takes.find(t => t.id === viewingId(clip) && t.cutId === clip.nodeId && t.resultHash)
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
  $('studio').classList.remove('bin-open','props-open','cinema')
  $('studio-big').setAttribute('aria-pressed','false')
}
export function leaveEditor() {
  resetMonitor()
  originalProject = plan = currentId = tab = null
  playingTime = expanded = 0
  bin = 'media'; muted = false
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
    seek, select: id => selectClip(id, false), edit: change, dropAsset, notice: error, peaks, thumb,
    transition(id) {
      selectClip(id, true, 'clip')
      toggleDrawer('props',true)
      $('prop-body').querySelector('[data-prop-edit=transition]')?.select()
    },
    onZoom: value => { $('studio-zoom').value = Math.log2(value) },
  })
  monitor = createMonitor($('studio-player'), {
    onTime: updateTime, onError: error, urlFor: clip => sourceUrl(clip.ref),
    onPlaying(playing) {
      $('studio-play').innerHTML = icon(playing ? 'pause' : 'play')
      $('studio-play').setAttribute('aria-label', playing ? '일시정지' : '재생')
      $('studio-play').title = playing ? '일시정지 (Space)' : '재생 (Space)'
      if (!playing) syncTime()
    },
  })
  monitor.setMuted(muted)
  $('studio-play').innerHTML = icon('play')
  $('studio-play').setAttribute('aria-label', '재생')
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
  $('studio-split').disabled = !splitTarget(time)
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
  if (!clip) throw new Error('클립을 찾을 수 없어. 타임라인을 다시 읽어줘.')
  if (currentId !== id) {
    resetPreview()
    tab = !clip.ref && nodeById(clip.nodeId)?.kind === 'cut' ? 'generate' : 'clip'
  }
  if (nextTab) tab = nextTab
  if (tab !== 'review' && tab !== 'generate') resetPreview()
  setSelected(clip)
  if (jump && monitor) seek(clip.at)
  if (tracks) { tracks.render(plan, currentId); drawProperties(); updateTime(playhead()) }
  publish()
}
export function selectEditor(args) {
  if (args.view === 'timeline' && args.id && !plan?.clips.some(c => c.nodeId === args.id)) throw new Error('이 노드는 편집본에 없어. 생성 노드 보기에서 선택해줘.')
  if (args.view) changeView(args.view === 'timeline')
  if (args.clip_id || args.time !== undefined) {
    if (!s.timelineView) changeView(true)
    if (args.clip_id) selectClip(args.clip_id)
    if (args.time !== undefined) {
      if (!Number.isFinite(args.time) || args.time < 0 || args.time > plan.duration) throw new Error('재생 위치가 타임라인 범위를 벗어났어.')
      seek(args.time)
    }
  }
  if (args.take_id) {
    const take = takesOf(s.selection).find(t => t.id === args.take_id && t.resultHash)
    if (!take) throw new Error('선택한 노드의 완료된 테이크를 골라줘.')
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
  if (!timeline) requestAnimationFrame(() => { if (s.selection) reveal(s.selection); else fit() })
  saveView()
}
function toggleDrawer(name, show = !$('studio').classList.contains(name + '-open')) {
  for (const key of ['bin','props']) {
    $('studio').classList.toggle(key + '-open', key === name && show)
    $(key === 'bin' ? 'studio-assets' : 'studio-properties').setAttribute('aria-expanded', String(key === name && show))
  }
}


// Inputs reach this function through the same page queue for mouse, keyboard and assistant edits.
export async function editTimeline(actions, revision, origin = 'human') {
  if (!s.project) throw new Error('먼저 프로젝트를 골라줘.')
  const projectId = s.project.id
  monitor?.pause()
  let result
  try {
    result = await request('edit_timeline', { actions, origin, expected_revision: revision })
  } catch (e) {
    if (e.status === 409 && s.project?.id === projectId) await reload().catch(() => {})
    throw e
  }
  if (s.project?.id !== projectId) return
  resetPreview()
  const previous = currentId
  if (result.selection) currentId = result.selection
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
  if (origin === 'assistant') toast(`AI가 타임라인 ${actions.length}건을 편집했어.`, { action: { label: '확인', run: () => { changeView(true); tab = 'assistant'; drawProperties(); toggleDrawer('props',true) } } })
  publish()
  return result
}
function change(actions, control) {
  const projectId = s.project.id
  return ui(async () => {
    if (s.project?.id !== projectId) throw new Error('프로젝트가 변경됐어. 다시 선택해줘.')
    return editTimeline(actions, s.project.revision)
  },control)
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
  if (!nodeById(id)) return error('이 프로젝트의 소재를 골라줘.')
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
    label: names[kind] + ' 가져오기', run: () => picker(kind,undefined,track),
  }))
  const nodes = s.project.nodes.filter(n => frameRole(n) === 'card' && (track === 'audio' ? outputKind(n) === 'audio' : ['image','video'].includes(outputKind(n))))
  if (track && nodes.length) {
    items.push({sep:true})
    for (const n of nodes.slice(0,12)) items.push({ label: n.data.name, run: () => dropAsset(n.id,track) })
    if (nodes.length > 12) items.push({ label:'소재에서 더 보기', run:()=>{ showBin(track === 'audio' ? 'audio':'media'); toggleDrawer('bin',true) } })
  }
  menuAt(button,items)
}
function drawBin() {
  for (const button of $('bin-tabs').querySelectorAll('[data-bin]')) {
    button.classList.toggle('active', button.dataset.bin === bin)
    button.setAttribute('aria-pressed',String(button.dataset.bin === bin))
  }
  const add = $('bin-add')
  add.textContent = ({media:'가져오기',cut:'컷 추가',audio:'오디오 추가',text:'자막 추가'})[bin]
  if (bin !== 'media') add.removeAttribute('aria-haspopup')
  else add.setAttribute('aria-haspopup','menu')
  const key = $('bin-query').value.trim().toLowerCase()
  const match = text => text.toLowerCase().includes(key)
  const grid = $('bin-items')
  grid.classList.toggle('studio-list',bin === 'text' || bin === 'audio')
  if (bin === 'text') {
    const texts = plan.clips.filter(c => c.track === 'text' && match(c.text)).sort((a,b)=>a.at-b.at)
    $('bin-status').textContent = `자막 ${texts.length}개`
    patch(grid,texts.map(c => `<button class="conai-list-row" data-caption="${esc(c.id)}"><span class="muted studio-fig">${timecode(c.at)}</span><span class="conai-row-title">${esc(c.text)}</span></button>`).join('') || '<div class="conai-empty">자막이 없어.</div>')
    return
  }
  const list = s.project.nodes.filter(n => {
    if (!match(n.data.name ?? '')) return false
    if (bin === 'cut') return n.kind === 'cut' || n.kind === 'gen'
    if (bin === 'audio') return outputKind(n) === 'audio'
    return ['image','video'].includes(outputKind(n)) && frameRole(n) === 'card'
  })
  const shown = list.slice(0,48 + expanded)
  patch($('bin-status'),`<b>${bin === 'cut'?'생성 결과':bin === 'audio'?'오디오':'프로젝트 소재'}</b><span class="muted">${list.length}개</span><span class="conai-spacer"></span>${bin==='cut' && cuts().length ? '<button class="sm" data-studio="chain">이어 생성</button>':''}`)
  const items = shown.map(node => {
    const generator = node.kind === 'cut' || node.kind === 'gen', take = generator ? repTake(node) : null
    const ref = take ? resultRef(take) : node.data.ref, kind = outputKind(node)
    const pic = ref && thumb({kind,ref}), duration = take?.resultDuration ?? node.data.duration
    const badge = !ref && generator ? cutState(node).word || '생성 전' : duration ? Number(duration).toFixed(2)+'초' : names[kind]
    const title = esc(node.data.name)
    return `<button class="conai-media-card studio-source" type="button" aria-label="${title} 소재 메뉴" data-source="${esc(node.id)}" title="${title}" draggable="true" aria-haspopup="menu">
      <span class="conai-media">${pic ? `<img loading="lazy" src="${pic}" alt="" draggable="false">` : icon(kind === 'audio' ? 'music' : 'film',22)}
      ${bin==='audio' ? '' : `<span class="conai-overlay-badge xs br">${esc(badge)}</span>`}</span>
      <span class="conai-media-body"><span class="conai-media-title">${title}</span></span></button>`
  }).join('')
  const more = list.length > shown.length ? buttonMore : ''
  const create = bin === 'media' && !key ? `<button data-studio="add-cut" class="conai-media-card studio-source"><span class="conai-media studio-add">${icon('plus',20)}</span><span class="conai-media-body"><span class="conai-media-title">새 컷 만들기</span></span></button>` : ''
  patch(grid,items + create + more || '<p class="conai-empty">표시할 소재가 없어.</p>')
}
const buttonMore = '<button class="ghost" data-studio="bin-more">더 보기</button>'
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
  menuAt(button,[
    visual && ref?.source === 'library' && {label:'원본 미리보기',run:()=>openDetail(ref.compositeHash)},
    linked && {label:'사용한 클립으로 이동',run:()=>{selectClip(linked.id);toggleDrawer('',false)}},
    linked && ['cut','gen'].includes(node.kind) && {label:'생성 설정 열기',run:clip},
    visual && {label:'영상 트랙에 추가',run:()=>dropAsset(node.id,'video')},
    visual && {label:'현재 위치에 겹치기',run:()=>dropAsset(node.id,'overlay')},
    ['video','audio'].includes(kind) && {label:'오디오로 추가',run:()=>dropAsset(node.id,'audio')},
    {sep:true},{label:'노드에서 열기',run:()=>nodeMode(node.id)},
  ])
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
  const list = takesOf(clip.nodeId).filter(t => t.resultHash)
  const shown = viewingTake(clip) ?? list.at(-1), other = list.find(t => t.id === clip.takeId && t !== shown) ?? list.findLast(t=>t!==shown)
  if (!other || !shown) return
  monitor.pause()
  const tile = take => `<div><video playsinline preload="metadata" controls src="${fileUrl(take.resultHash)}" poster="${thumbUrl(take.resultHash)}"></video>
    <button data-compare="${esc(take.id)}" ${take.id===clip.takeId?'disabled':''}>테이크 ${list.indexOf(take)+1} · ${take.id===clip.takeId?'사용 중':'클립에 적용'}</button></div>`
  modal('테이크 비교', `<div class="studio-compare">${tile(other)}${tile(shown)}</div>`, {close:'닫기',extra:'<button id="play-pair">같이 재생</button>'})
  const videos = [...$('modal').querySelectorAll('video')]
  videos[0].muted = true
  $('play-pair').onclick = () => {
    for (const v of videos) { v.currentTime = 0; v.play().catch(()=>error('영상을 재생할 수 없어.')) }
  }
  for (const el of $('modal').querySelectorAll('[data-compare]')) el.onclick = () => { $('modal').close(); void setFields({takeId:el.dataset.compare},clip.id) }
}


function drawJobs() {
  const chain = activeChain(), latest = s.project.exports?.findLast(item=>item.timeline)
  const working = latest && !isTerminal(latest.status)
  $('studio-export').disabled = Boolean(working || chain || exportBusy || !plan.clips.some(c=>c.track==='video'))
  let body = ''
  if (chain) {
    const n = chain.steps.filter(step=>['completed','skipped'].includes(step.status)).length
    body = `<span>이어 생성 ${n}/${chain.steps.length}</span><button data-studio="cancel-chain" class="sm">취소</button>`
  } else if (working) {
    body = `<span>내보내기 ${Math.round((fraction(latest.progress) ?? 0)*100)}%</span><button data-studio="cancel-export" class="sm">취소</button>`
  } else if (latest?.resultHash) {
    body = `<button data-studio="open-export" class="ghost sm">${latest.revision===s.project.revision?'완성본':'이전 결과'}</button>`
  } else if (latest?.status==='failed') body = `<button class="ghost error sm" data-studio="export-error" title="${esc(latest.error)}">내보내기 실패</button>`
  if (!chain && !working && cuts().length>1) body += '<button data-studio="chain" class="sm">이어 생성</button>'
  patch($('studio-jobs'),body)
}
function updateStudio() {
  $('studio-empty').hidden = Boolean(plan.clips.length)
  $('studio-player').hidden = !plan.clips.length
  $('studio-play').disabled = $('studio-next').disabled = $('studio-prev').disabled = !plan.duration
  $('studio-frame').style.setProperty('--ratio', plan.width/plan.height)
  $('studio-aspect').textContent = plan.aspect
  $('studio-format').textContent = `${plan.aspect} · ${plan.resolution}p · ${plan.fps} fps`
  $('studio-total').textContent = '/ ' + timecode(plan.duration)
  $('studio-undo').disabled = !s.project.editor?.canUndo
  $('studio-redo').disabled = !s.project.editor?.canRedo
  $('studio-excise').disabled = $('studio-delete').disabled = $('studio-copy').disabled = !selectedClip()
  const stale = allLinks(true).filter(link => link.stale)
  $('studio-check').textContent = stale.length ? `연결 확인 ${stale.length}` : '전체 체크'
  $('studio-check').classList.toggle('warning', !!stale.length)
  drawJobs(); drawBin(); drawProperties()
}
export function renderStudio() {
  $('mode-timeline').setAttribute('aria-pressed', String(s.timelineView))
  $('mode-nodes').setAttribute('aria-pressed', String(!s.timelineView))
  const changed = s.project !== originalProject
  let needPlan = false
  if (changed) {
    const next = timelinePlan(s.project)
    for (const clip of next.clips) {
      if (!clip.ref && clip.nodeId) clip.pendingLabel = cutState(nodeById(clip.nodeId)).word || '생성 전'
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
  const active = selectedClip() ?? plan.clips.find(c=>c.nodeId===s.selection) ?? plan.clips[0]
  if (currentId !== active?.id) tab = !active?.ref && active?.nodeId ? 'generate' : 'clip'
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
export function followNode(id, takeId) {
  if (!s.timelineView || !plan || !id) return
  const clip = plan.clips.find(c => c.nodeId === id)
  if (clip) {
    selectClip(clip.id, true, takeId || !clip.ref ? 'generate' : 'clip')
    if (takeId) selectEditor({take_id: takeId})
    if (!clip.ref) toggleDrawer('props', true)
  } else changeView(false)
}
function formatDialog() {
  const options = (id,label,values,selected) => `<label>${label}<select id="${id}">${values.map(value=>`<option ${value===selected?'selected':''}>${value}</option>`).join('')}</select></label>`
  modal('영상 설정', options('format-aspect','화면 비율',['16:9','9:16','1:1'],plan.aspect) + options('format-size','해상도(p)',[720,1080],plan.resolution) + options('format-fps','프레임 속도(fps)',[24,30,60],plan.fps), {primary:'적용'})
  $('dialog-primary').onclick = () => {
    const aspect = $('format-aspect').value, fps = Number($('format-fps').value), resolution = Number($('format-size').value)
    $('modal').close()
    if (plan.aspect !== aspect || plan.fps !== fps || plan.resolution !== resolution) void change([{ op:'format',aspect,fps,resolution }])
  }
}
function exportDialog() {
  if (exportBusy) return
  monitor.pause()
  if (previewId) { resetPreview(); drawProperties(); publish() }
  const version = s.project.revision, source = s.project.id
  const missing = plan.clips.filter(clip=>!clip.ref && clip.track!=='text')
  const warning = allLinks(true).filter(link=>link.stale && plan.clips.some(c=>c.nodeId===link.target.id))
  modal('MP4 내보내기', `<h3>${esc(s.project.name)}</h3><p>${plan.width} × ${plan.height} · ${plan.fps} fps · ${timecode(plan.duration)}</p>
    <p class="muted">H.264 · AAC　 /　라이브러리 › Video Canvas › 완성</p>
    ${warning.length?`<p class="warning">이전 프레임을 사용한 컷 · ${warning.map(l=>esc(l.target.data.name)).join(', ')}</p>`:''}
    ${missing.length?`<p class="error">생성 결과가 없는 클립 · ${missing.map(c=>esc(c.name)).join(', ')}</p>`:''}`,
    { primary:missing.length ? null : '내보내기',extra:'<button id="studio-settings-open">영상 설정</button>' })
  $('studio-settings-open').onclick = formatDialog
  if (missing.length) return
  $('dialog-primary').onclick = async () => {
    if (exportBusy) return
    exportBusy = true
    try {
      await ui(async () => {
        if (s.project?.id !== source) throw new Error('프로젝트가 바뀌었어. 다시 열어줘.')
        const job = await request('export_sequence', {timeline:true,expected_revision:version,request_id:uuid()})
        $('modal').close()
        await reload()
        toast('영상 내보내기를 시작했어.')
        for (const warning of job.warnings ?? []) notice(warning)
      },$('dialog-primary'))
    } finally { exportBusy = false; if (s.project) drawJobs() }
  }
}
function cutDialog() {
  const clip = selectedClip()
  if (!clip) return
  monitor.pause()
  const begin = clip.at, end = begin+clip.duration
  const from = at(clip,playhead()) ? playhead() : begin
  const last = Math.min(end,from+Math.min(1,clip.duration/2))
  modal('구간 삭제', `<b>${esc(clip.name)}</b> <span class="muted">${timecode(begin)} – ${timecode(end)}</span>
    <div class="studio-row"><label>시작(초)<input id="cut-from" type="number" step="any" value="${round(from)}"></label>
    <label>종료(초)<input id="cut-to" type="number" step="any" value="${round(last)}"></label></div>
    <p class="muted">${clip.track==='video'?'빈틈을 닫고 뒤에서 시작하는 오디오·자막·겹친 화면도 함께 당겨.':'선택한 클립의 구간만 삭제해.'} 원본은 유지돼.</p>`,
    {primary:'구간 삭제',danger:true})
  $('dialog-primary').onclick = async () => {
    const op = {op:'cut',id:clip.id,from:$('cut-from').valueAsNumber,to:$('cut-to').valueAsNumber}
    const result = await change([op],$('dialog-primary'))
    if (result) { $('modal').close(); seek(op.from) }
  }
}
async function addCaption() {
  monitor.pause()
  const start = playhead(), text = await promptDialog('자막 추가','자막 내용','','추가')
  if (!text) return
  const end = plan.duration > start ? Math.min(plan.duration, start + 3) : start + 3
  await change([{op:'add',track:'text',text,at:start,end}])
  toggleDrawer('props',true)
}


function readField(el, clip) {
  const key = el.dataset.propEdit
  if (el.type !== 'number') return { [key]:el.value }
  if (!el.checkValidity() || !Number.isFinite(el.valueAsNumber)) throw new Error('숫자와 허용 범위를 확인해줘.')
  let value = el.valueAsNumber
  if (el.closest('.studio-pct')) value /= 100
  if (key === 'length') return { out: clip.in + value * clip.speed }
  if (key === 'at') return { at:value }
  return { [key]:value }
}
function editField(el) {
  const clip = selectedClip()
  if (!clip || el.closest('[data-clip]')?.dataset.clip !== clip.id) return
  let fields
  try { fields = readField(el,clip) } catch (e) { el.value = el.defaultValue; error(e.message); return }
  if (Object.entries(fields).every(([key,value])=>value === clip[key])) return
  void setFields(fields,clip.id).then(result=>{
    if (!result && el.isConnected) el.value = el.defaultValue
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
  const hit = plan.clips.findLast(clip=>{
    if (!['overlay','text'].includes(clip.track) || !at(clip,playhead())) return false
    const b = monitor.getBounds(clip)
    return x>=b.x && x<=b.x+b.width && y>=b.y && y<=b.y+b.height
  })
  if (hit) { selectClip(hit.id,false,'clip'); toggleDrawer('props',true) }
  else playPause()
}
async function studioAction(button) {
  const clip = selectedClip(), node = nodeById(clip?.nodeId), take = viewingTake(clip)
  const action = button.dataset.studio
  if (action==='add-cut') { toggleDrawer('',false); return addCut() }
  if (action==='bin-more') { expanded += 48; return drawBin() }
  if (action==='chain') return chooseChain({currentTarget:button})
  if (action==='cancel-chain') return cancelChain(activeChain().id)
  if (action==='cancel-export') return cancelExport(s.project.exports.findLast(item=>item.timeline).id)
  if (action==='open-export') return openDetail(s.project.exports.findLast(item=>item.timeline).resultHash)
  if (action==='export-error') return error(s.project.exports.findLast(item=>item.timeline).error)
  if (action==='format') return formatDialog()
  if (action==='import') return mediaMenu(button)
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
  if (action==='detach') {
    if (!clip.volume) return error('소리가 꺼진 클립이야.')
    const {nodeId,takeId,speed,volume,fadeIn,fadeOut,at} = clip
    return change([{op:'add',track:'audio',nodeId,...(takeId ? {takeId}:{}),in:clip.in,out:clip.out,speed,volume,fadeIn,fadeOut,at},
      {op:'set',id:clip.id,fields:{volume:0}}])
  }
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
  if (d.bin) return showBin(d.bin)
  if (d.source) return sourceMenu(b)
  if (d.caption) { selectClip(d.caption); toggleDrawer('',false); return }
  if (d.studio) { void studioAction(b).catch(e=>error(e.message)); return }
  if (d.studioTab) {
    if (d.studioTab !== 'generate' && d.studioTab !== 'review') resetPreview()
    tab = d.studioTab; drawProperties(); publish()
  }
  if (d.align && selectedClip()?.align !== d.align) void setFields({align:d.align})
  if (d.fit && selectedClip()?.fit !== d.fit) void setFields({fit:d.fit})
  if (d.shift) void change([{op:'move',id:currentId,index:plan.clips.findIndex(c=>c.id===currentId)+Number(d.shift)}])
  if (d.previewTake) {
    const clip = selectedClip()
    const take = takesOf(clip.nodeId).find(t=>t.id===d.previewTake)
    preview(take); drawProperties(); publish()
  }
}
function operation(op) {
  const history = op==='undo'||op==='redo'
  if (history) { if ($('studio-'+op).disabled) return }
  const clip = op === 'split' ? splitTarget(playhead()) : selectedClip()
  if (!history && !clip) return
  return change([history ? {op} : {op,id:clip.id,...(op==='split'?{time:playhead()}:{})}])
}
function zoom(scale) {
  if (scale) tracks.zoom(scale)
  else tracks.fit()
}
function keydown(e) {
  if (!s.timelineView || !s.project || e.isComposing || e.defaultPrevented || $('modal').open || !$('menu').hidden) return
  if (e.target.closest?.('input,textarea,select,[contenteditable]')) return
  const key = e.key.toLowerCase(), command = e.ctrlKey || e.metaKey
  if (command && key==='z') void operation(e.shiftKey?'redo':'undo')
  else if (command && key==='y') void operation('redo')
  else if (command && key==='d') void operation('duplicate')
  else if (command && key==='b') void operation('split')
  else if (command || e.altKey) return
  else if (key==='escape') {
    if (dragging) finishBox(false)
    else if ($('studio').classList.contains('cinema')) $('studio-big').click()
    else toggleDrawer('',false)
  } else if (key===' ' && (!e.target.closest('button') || e.target.closest('.vc-track-clip,.studio-bar,.studio-transport'))) playPause()
  else if (key==='s') void operation('split')
  else if (key==='delete' || key==='backspace') void operation('remove')
  else if (key==='arrowleft' || key==='arrowright') seek(playhead()+(key==='arrowright'?1:-1)*(e.shiftKey ? 1 : 1/plan.fps))
  else if (key==='home' || key==='end') seek(key==='end'?plan.duration:0)
  else return
  e.preventDefault()
}

export function bindStudio() {
  Object.assign(ctx.hooks,{ editorContext, leaveEditor, useImports, followNode,
    playTimeline() { if (monitor) { resetPreview(); seek(0); monitor.play() } },
  })
  const resize = $('studio-resize'), dock = resize.parentElement
  bindDockResize(resize, () => dock.offsetHeight, height => {
    dock.style.height = height == null ? '' : clamp(height, 132, Math.max(132, $('studio').clientHeight - 190)) + 'px'
  })
  $('mode-timeline').onclick = () => changeView(true)
  $('mode-nodes').onclick = () => changeView(false)
  $('studio-properties').onclick = () => toggleDrawer('props')
  $('studio-assets').onclick = () => toggleDrawer('bin')
  $('studio-format').onclick = $('studio-aspect').onclick = formatDialog
  $('studio-check').onclick = () => { changeView(false); void ui(()=>doCheck()) }
  $('studio-export').onclick = exportDialog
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
    if (e.target.closest('.studio-bin,#studio-props,#studio-box')) return
    if ($('studio').classList.contains('props-open') && window.innerWidth >= 560) return
    toggleDrawer('',false)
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
    if (!/^(?:\d+:)?\d+(?:\.\d+)?$/.test(value)) error('분:초 또는 초 단위로 입력해줘.')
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
  $('studio-in').onclick = () => zoom(1.5)
  $('studio-out').onclick = () => zoom(1/1.5)
  $('studio-fit').onclick = () => zoom(0)
  $('studio-zoom').oninput = e => zoom(2**Number(e.target.value)/tracks.scale)
  $('studio-snap').onclick = e => e.currentTarget.setAttribute('aria-pressed',String(tracks.toggleSnap()))
  for (const [id,op] of Object.entries({undo:'undo',redo:'redo',split:'split',copy:'duplicate',delete:'remove'})) $('studio-'+id).onclick = () => void operation(op)
  $('studio-excise').onclick = cutDialog
  $('studio-caption').onclick = addCaption
  $('studio-audio').onclick = e => mediaMenu(e.currentTarget,'audio')
  $('studio-overlay').onclick = e => mediaMenu(e.currentTarget,'overlay')
  document.addEventListener('keydown',keydown)
  window.addEventListener('pagehide',leaveEditor)
}

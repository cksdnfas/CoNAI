import { busy, connectPlugin, errorText, openMenu, uuid } from './conai-plugin.js'
import { count, t } from './lang.mjs'
import { starter, validateProject, defaultScenes, scenesDuration, applyControls, assetName, kindLabel, DEFAULT_TITLES, MOTIONS, CAPTION_POSITIONS } from './project.mjs'
import { draftRecovery } from './draft.mjs'
import { thumbnails } from './thumbs.js'
import { queueBridge } from './bridge.js'
import { masonry } from './masonry.js'
import { livePreview, previewFiles } from './live.js'
import { summarize, aiMessage, usageOf, defaultLabel, titleFrom, builtHtml, clock } from './changes.js'

const $ = id => document.getElementById(id), LANGUAGE = document.documentElement.lang, OPEN_KEY = 'conai.hyperframes.open'
const MAX_ITEMS = 24, MAX_SECONDS = 120
let api, thumbs, grid, libraryMore, projectMore, project = blankProject(), saved = null, changed = 0, savedChange = 0, serial = 0, queryGeneration = 0, opened = 0
let renderJob = null, jobRunning = false, jobPercent = 0, pollDelay = 2000, resultHash = null, loadedHash = null, outputState = '', pending = new Map(), saveRunning = false, saveState = '', saveTimer = null, timer = null, lastMediaRefresh = 0
let recovery, recoverable = null, draftTimer = null, recoveryReady = false, projectOffset = 0, projectNext = null, projectList = [], outputHistory = [], listGeneration = 0, historyGeneration = 0, saveRetry = null, opening = false
let live = null, liveStatus = 'loading', liveError = null, viewMode = 'live', panel = 'adjust', starting = true, scrubbing = false, noteKey = '', selectedKey = '', draftNote = ''
let search = { kind: 'library', media: 'all', query: '', page: 1, total: 0 }, activeScene = null, replacing = null, renderer = null, rendererTimer = null, shownSize = [1280, 720], trackTouched = 0
// Undo and redo: snapshots of the whole draft, one per edit (typing and dragging in one field coalesce); lastSnap is the draft now.
let undoStack = [], redoStack = [], lastSnap = '', savedSnap = '', lastGroup = '', lastGroupAt = 0, batch = null
// Instructing the AI: the conversation of this project, the scope of the next instruction and the marks on an output (page memory only).
let chat = [], scope = { kind: 'all' }, markers = [], markerSel = new Set(), markerSeq = 0, markTime = 0, aiJob = null, aiBusy = false, aiStopping = false
let controlsKey = '', addQueue = Promise.resolve(), dragged = null
const adding = new Set(), missing = new Set(), lengths = new Map(), reasons = new Map(), settledJobs = new Set()
const stages = { draft: t({ ko: '제작 중', en: 'In progress' }), completed: t({ ko: '완료', en: 'Done' }), archived: t({ ko: '보관', en: 'Archived' }) }
const UNDO_LIMIT = 50
const wide = matchMedia('(min-width: 1200px)'), twoColumns = matchMedia('(min-width: 900px)')
const date = value => new Date(value).toLocaleString(LANGUAGE, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const dirty = () => changed !== savedChange
const icon = name => `<svg aria-hidden="true"><use href="#i-${name}"/></svg>`
const svg = name => { const holder = document.createElement('span'); holder.innerHTML = icon(name); return holder.firstChild }
const el = (tag, className, text) => { const element = document.createElement(tag); if (className) element.className = className; if (text !== undefined) element.textContent = text; return element }
const refKey = reference => reference.source === 'library' ? `library:${reference.compositeHash}` : reference.source === 'files' ? `files:${reference.fileId}` : `${reference.source}:${reference.candidateId}`
const isVisual = asset => /^(image|video)\//.test(asset?.mimeType ?? '')
const isAudio = asset => asset?.mimeType?.startsWith('audio/')
const isVideo = asset => asset?.mimeType?.startsWith('video/')
const assetOf = id => project.assets.find(asset => asset.id === id)
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const press = (node, on) => node.setAttribute('aria-pressed', String(on))
/** A project with one empty scene: it holds its place in the timeline until the first source fills it. */
function blankProject() {
  const value = starter()
  value.scenes[0].caption = ''; value.html = builtHtml(value, value.scenes)
  return value
}

// ---------- Tools and messages ----------
/** The sentence inside a failed tool answer: the host passes its content on as JSON text with an "Error: " prefix. */
function failure(response, fallback) {
  let text = response.error || response.result?.content?.map(part => part.text).join('\n') || fallback
  if (/^\s*\[/.test(text)) try { text = JSON.parse(text).map(part => part.text).join('\n') } catch { /* plain text */ }
  return new Error(text.replace(/^Error:\s*/, ''))
}
function unpack(value) {
  if (typeof value === 'string') value = JSON.parse(value)
  if (value?.isError) throw failure({ result: value }, t({ ko: '작업에 실패했어.', en: 'The request failed.' }))
  if (Array.isArray(value?.content)) return unpack(value.content.find(x => x.type === 'text')?.text ?? 'null')
  return value
}
async function tool(name, args = {}) {
  const response = await api.app.call(name, args)
  if (response.status !== 'completed') throw failure(response, t({ ko: '불러오지 못했어.', en: 'Could not load.' }))
  return unpack(response.result)
}
// A tool that changes something runs as a host job: the call needs a request id and may return while the job still runs.
async function act(name, args = {}) {
  const response = await api.app.call(name, args, uuid())
  const done = ['completed', 'failed', 'cancelled'].includes(response.status) ? response : await api.app.wait(response.id)
  if (done.status !== 'completed') throw failure(done, t({ ko: '작업이 끝나지 않았어.', en: 'The request did not finish.' }))
  return unpack(done.result)
}
const report = (text, options) => api.ui.notify(text, options)
/** A reason in the words on screen: an asset id, or its path in the html, becomes the asset's name. */
const named = text => text.replace(/'?(?:assets\/)?(media_[a-z0-9]+)(?:\.[a-z0-9]+)?'?/g, (match, id) => `‘${assetOf(id) ? assetName(project.assets, assetOf(id)) : t({ ko: '지운 소재', en: 'removed asset' })}’`)
const reason = e => named(errorText(e))
const error = e => api.ui.notify(reason(e), { tone: 'error', key: 'error' })
const run = action => Promise.resolve().then(action).catch(error)
function button(label, action, className = '') { const b = el('button', className, label); b.type = 'button'; b.onclick = () => run(action); return b }
function iconButton(name, label, action, className = '') { const b = button('', action, `conai-icon-button ${className}`.trim()); b.title = label; b.setAttribute('aria-label', label); b.append(svg(name)); return b }
const on = (id, action) => { $(id).onclick = () => run(action) }
/** A button that starts work: it spins until the work ends and ignores further presses. */
const onWork = (id, action) => on(id, () => busy($(id), action))
/** A question with more than two answers; null when it was closed. */
function choose(title, options) {
  const dialog = $('choice-dialog')
  $('choice-title').textContent = title; dialog.returnValue = ''
  $('choice-foot').replaceChildren(...options.map(([value, label, look]) => button(label, () => dialog.close(value), look)))
  return new Promise(resolve => { dialog.onclose = () => resolve(dialog.returnValue || null); dialog.showModal() })
}
/** Makes the children of box match items. A node is kept by its key, so pictures, focus and typed text survive a redraw. */
function sync(box, items, keyOf, create, update) {
  const keys = items.map(keyOf), old = new Map()
  for (const node of [...box.children]) if (keys.includes(node.dataset.key)) old.set(node.dataset.key, node); else node.remove()
  let at = box.firstElementChild
  items.forEach((item, index) => {
    let node = old.get(keys[index])
    if (!node) { node = create(item, index); node.dataset.key = keys[index] }
    update(node, item, index)
    if (node === at) at = at.nextElementSibling; else box.insertBefore(node, at)
  })
}
/** Drag to reorder inside one row: the mark and the drop follow the half of the item under the pointer. */
function sortable(node, move) {
  const box = () => node.parentElement, index = () => [...box().children].indexOf(node)
  const behind = event => { const rect = node.getBoundingClientRect(); return event.clientX > rect.left + rect.width / 2 }
  const clear = () => node.classList.remove('drop-before', 'drop-after')
  node.draggable = true
  node.ondragstart = event => { dragged = { box: box(), from: index() }; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', ''); node.classList.add('dragging') }
  node.ondragend = () => { dragged = null; node.classList.remove('dragging') }
  node.ondragover = event => { if (dragged?.box !== box()) return; event.preventDefault(); node.classList.toggle('drop-after', behind(event)); node.classList.toggle('drop-before', !behind(event)) }
  node.ondragleave = clear
  node.ondrop = event => {
    if (dragged?.box !== box()) return
    event.preventDefault(); clear()
    const { from } = dragged, slot = index() + (behind(event) ? 1 : 0), to = slot > from ? slot - 1 : slot
    if (to !== from) move(from, to)
  }
}

// ---------- Draft ----------
const size = () => $('size').value.split('x').map(Number)
function ensureSizeOption(width, height) {
  if ($('size').querySelector(`option[value="${width}x${height}"]`)) return
  const option = document.createElement('option'); option.value = `${width}x${height}`; option.textContent = `${width}×${height}`; $('size').append(option)
}
function currentProject() {
  const [width, height] = size()
  return { ...project, title: $('title').value, stage: $('stage').value, width, height, fps: Number($('fps').value), duration: Number($('duration').value), html: $('html').value }
}
/** The draft as it can be saved. The limits people meet most are told one by one, with their value. */
function form() {
  const value = currentProject()
  if (!value.title.trim()) { $('title').focus(); throw new Error(t({ ko: '제목을 적어줘.', en: 'Enter a title.' })) }
  if (value.duration > MAX_SECONDS) throw new Error(t({ ko: `영상이 ${value.duration}초야. ${MAX_SECONDS}초까지 저장할 수 있어.`, en: `The video is ${value.duration} seconds long. Up to ${MAX_SECONDS} seconds can be saved.` }))
  const note = htmlProblem(value.html)
  if (note) { openPanel('html'); throw new Error(note) }
  return validateProject(value)
}
function htmlProblem(html) {
  if (!html.trim()) return t({ ko: 'HTML이 비어 있어.', en: 'The HTML is empty.' })
  if (html.length > 50000) return t({ ko: `HTML이 ${html.length.toLocaleString(LANGUAGE)}자야. 50,000자까지 쓸 수 있어.`, en: `The HTML has ${html.length.toLocaleString(LANGUAGE)} characters. The limit is 50,000.` })
  if (!html.includes('data-composition-id')) return t({ ko: '영상 HTML이 아니야. data-composition-id가 없어.', en: 'This is not video HTML. data-composition-id is missing.' })
  return html.includes('data-duration') ? '' : t({ ko: '영상 길이(data-duration)가 없어.', en: 'The video length (data-duration) is missing.' })
}
function drawSaveState() {
  const node = $('save-state'), [text, tone, tip] = saveState === 'failed' ? [t({ ko: '저장 못 했어', en: 'Not saved' }), 'destructive', t({ ko: '다시 저장', en: 'Save again' })] : saveState === 'saving' ? [t({ ko: '저장 중', en: 'Saving' }), '', ''] : dirty() && !starting ? [t({ ko: '저장 안 됨', en: 'Unsaved' }), 'warn', draftNote || t({ ko: '저장', en: 'Save' })] : []
  node.hidden = !text; node.textContent = text ?? ''; node.className = `badge dot ${tone ?? ''}`; node.dataset.tip = tip ?? ''
  $('save').dataset.state = saveState === 'failed' ? 'failed' : dirty() ? 'dirty' : ''
}
function publish() {
  drawSaveState(); drawUndo()
  const [width, height] = size()
  api?.publish({ revision: String(++serial), dirty: dirty(), data: {
    project: { fileId: saved?.fileId ?? null, revision: saved?.revision ?? null, title: $('title').value, stage: $('stage').value, width, height, fps: Number($('fps').value),
      duration: Number($('duration').value), assets: project.assets.map(asset => ({ ...asset, name: assetName(project.assets, asset) })), scenes: project.scenes ?? null, style: project.style ?? null, controls: project.controls ?? null, html: $('html').value },
    selectedScene: activeScene === null ? null : activeScene + 1, canUndo: undoStack.length > 0, view: viewMode,
    search: { query: search.query, kind: search.kind === 'library' ? search.media : search.kind, page: search.page }, renderJob, resultHash,
    renderer: renderer ? { ready: renderer.ready, browser: renderer.browser?.ok ?? false, install: renderer.install?.status ?? 'idle' } : null,
    projects: { items: projectList, query: $('project-query').value, stage: projectStage(), offset: projectOffset }, outputHistory, recoveryAvailable: !!recoverable,
  } })
}
function storeDraft() {
  clearTimeout(draftTimer)
  if (!recoveryReady || recoverable) return Promise.resolve(false)
  return dirty() ? recovery.save({ saved, project: currentProject(), updatedAt: Date.now() }) : recovery.clear()
}
const snapshot = () => JSON.stringify(currentProject())
const pushUndo = (text = lastSnap) => { undoStack.push(text); if (undoStack.length > UNDO_LIMIT) undoStack.shift(); redoStack = [] }
function drawUndo() { $('undo').disabled = !undoStack.length; $('redo').disabled = !redoStack.length }
/** Makes the draft now the base for undo: a loaded project starts a new history, a run of the AI keeps the one before it. */
function rebase(keepUndo = false) {
  if (keepUndo) pushUndo(); else { undoStack = []; redoStack = [] }
  lastSnap = snapshot(); lastGroup = ''; drawUndo()
}
/** A change landed: count it, publish it, keep a recovery copy and show it in the preview. */
function touch(group = '') {
  changed++; if (saveState === 'failed') saveState = ''
  publish(); clearTimeout(draftTimer); draftTimer = setTimeout(() => { void storeDraft() }, 800)
  // Half-typed html would only flash broken pictures, so that field waits for a pause.
  if (showLive(group === 'html' ? 300 : undefined) && viewMode === 'output') setMode('live')
}
/** group joins consecutive edits of one field (typing, dragging a slider) into one undo step. */
function edit(group = '') {
  const text = snapshot(), now = Date.now()
  const joined = batch ? batch.pushed : group && group === lastGroup && now - lastGroupAt < 1500
  if (text !== lastSnap && !joined) { pushUndo(); if (batch) batch.pushed = true }
  lastSnap = text; lastGroup = batch ? '' : group; lastGroupAt = now
  touch(group)
}
/** Edits made by the action share one undo step: the first one that changes the draft pushes it, the rest join it. */
function oneStep(action) {
  if (batch) return action()
  batch = { pushed: false }
  try { action() } finally { batch = null; lastGroup = '' }
}
/** Back at the saved text nothing is left to save, so the change that touch() counts next is the saved one. */
function restoreSnapshot(text) { project = JSON.parse(text); updateForm(true); lastSnap = text; lastGroup = ''; if (text === savedSnap) savedChange = changed + 1; touch() }
function noRecovery() { if (recoverable) throw new Error(t({ ko: '임시 초안을 먼저 처리해줘.', en: 'Continue or discard the unsaved draft first.' })) }
function undo() {
  noRecovery()
  if (!undoStack.length) return
  redoStack.push(lastSnap); restoreSnapshot(undoStack.pop())
}
function redo() {
  if (recoverable || !redoStack.length) return
  undoStack.push(lastSnap); restoreSnapshot(redoStack.pop())
}

// ---------- Form ----------
function drawAspect() {
  const [width, height] = size()
  $('stage').style.setProperty('--ar', String(width / height))
  for (const choice of document.querySelectorAll('.aspect button')) press(choice, choice.dataset.size === `${width}x${height}`)
}
function updateForm(keepScene = false) {
  const keep = keepScene ? activeScene : null
  $('title').value = project.title; $('duration').value = project.duration; $('html').value = project.html
  ensureSizeOption(project.width, project.height); $('size').value = `${project.width}x${project.height}`
  $('stage').value = project.stage ?? 'draft'; $('fps').value = String(project.fps ?? 30)
  shownSize = size(); replacing = null; activeScene = keep !== null && keep < scenes().length ? keep : null
  drawAspect(); redraw(); publish(); showLive(0)
}
function redraw() { drawSources(); drawScenes(); drawAdjust(); drawScope(); drawPicking(); markSelected(); drawHtmlNote(); drawNote(); if (starting) drawStart() }
function ensureIdle() {
  if (saveRunning || pending.size || aiBusy) throw new Error(t({ ko: '저장이나 AI 작업이 끝난 뒤에 해줘.', en: 'Wait until saving or the AI run has finished.' }))
  if (recoverable) throw new Error(t({ ko: '임시 초안을 먼저 처리해줘.', en: 'Continue or discard the unsaved draft first.' }))
}
/** Starting something else drops the kept draft of the last visit, so it asks first. */
async function settleRecovery() {
  if (!recoverable) return true
  if (!await api.ui.confirm({ title: t({ ko: '저장 안 한 지난 편집을 버릴까?', en: 'Discard the unsaved edits from last time?' }), description: recoverable.project?.title, confirmLabel: t({ ko: '버리기', en: 'Discard' }), danger: true })) return false
  await dropRecovery()
  return true
}
async function dropRecovery() {
  if (!await recovery.clear()) throw new Error(t({ ko: '임시 초안을 지우지 못했어. 다른 창에서 편집 중인지 확인해줘.', en: 'Could not discard the draft. Check if it is open in another window.' }))
  recoverable = null; $('recovery').hidden = true; publish()
}
async function leaveDraft() {
  if (!await settleRecovery()) return false
  ensureIdle()
  if (!dirty()) return true
  const choice = await choose(t({ ko: '저장 안 한 편집이 있어', en: 'You have unsaved edits' }), [['', t({ ko: '계속 편집', en: 'Keep editing' }), 'ghost'], ['discard', t({ ko: '버리기', en: 'Discard' }), 'destructive'], ['save', t({ ko: '저장하고 계속', en: 'Save and continue' }), 'primary']])
  return choice === 'save' ? await save() && !dirty() : choice === 'discard'
}
/** Another project takes the screen: nothing of the last one stays or plays on. */
function resetVideo(keepChat = false) { opened++; missing.clear(); resetOutput(keepChat); live?.pause(); live?.seek(0) }
/** keepChat: the conversation goes on, as in a copy of the project. */
function resetOutput(keepChat = false) {
  clearTimeout(timer); renderJob = null; jobRunning = false; jobPercent = 0; resultHash = null; loadedHash = null; outputState = ''; outputHistory = []; historyGeneration++
  markers = []; markerSel = new Set(); scope = { kind: 'all' }
  if (!keepChat) { chat = []; $('brief').value = ''; delete document.body.dataset.ai; report('', { key: 'ai' }) }
  $('output').pause(); $('output').removeAttribute('src'); $('output').load(); setMode('live')
  drawJob(); drawHistory(); drawChat(); drawMarkers(); drawScope()
}
/** Opens a read project as the draft; an AI run keeps its output history and the undo history before it. */
function applyLoaded(loaded, keepOutput = false, keepChat = false) {
  if (!keepOutput) resetVideo(keepChat)
  const known = projectList.find(item => item.fileId === loaded.fileId)
  saved = { fileId: loaded.fileId, revision: loaded.revision, at: known?.updatedAt }; project = loaded.project; changed++; savedChange = changed; saveRetry = null; saveState = ''
  updateForm(); rebase(keepOutput); savedSnap = lastSnap; drawIdentity()
}
async function newProject() {
  if (!await leaveDraft()) return
  resetVideo(); project = blankProject(); saved = null; changed++; savedChange = changed; saveRetry = null; saveState = ''; $('start-brief').value = ''
  startScreen(); updateForm(); rebase(); savedSnap = lastSnap; await storeDraft(); closeProjects(); await loadRecent()
}

// ---------- Screens and panels ----------
/** Where the person is: body[data-screen] start | edit | result, body[data-panel] sources | adjust | ai | html. CSS does the rest. */
function drawScreen() {
  rememberOpen()
  document.body.dataset.screen = starting ? 'start' : viewMode === 'output' ? 'result' : 'edit'
  document.body.dataset.panel = panel
  $('start').hidden = !starting; $('workspace').hidden = starting
  $('app-name').hidden = !starting; $('view-mode').hidden = starting
  for (const id of ['title', 'undo', 'redo', 'save', 'export', 'current']) $(id).hidden = starting
  for (const tab of document.querySelectorAll('[data-view]')) tab.setAttribute('aria-selected', String(tab.dataset.view === viewMode))
  for (const tab of document.querySelectorAll('[role=tab][data-panel]')) tab.setAttribute('aria-selected', String(tab.dataset.panel === panel && (viewMode === 'live' || !tab.closest('#phone-tabs'))))
  press($('html-open'), panel === 'html')
  if (panel === 'ai' && document.body.dataset.ai === 'done') delete document.body.dataset.ai
  drawSaveState(); drawJob(); drawRendererBadge()
}
/** The project on screen, kept for this browser tab: a reload opens it again. The start screen keeps none. */
function rememberOpen() {
  try { if (starting || !saved) sessionStorage.removeItem(OPEN_KEY); else sessionStorage.setItem(OPEN_KEY, saved.fileId) } catch { /* private window */ }
}
function openPanel(name) {
  panel = name === 'sources' && wide.matches ? 'adjust' : name
  tall(false); drawScreen()
}
/** On phones the player shrinks to a row beside the sources and the AI; this opens it again without leaving them. */
function tall(on) { document.body.classList.toggle('tall', on); $('expand').setAttribute('aria-expanded', String(on)); $('expand').title = on ? t({ ko: '작게 보기', en: 'Shrink player' }) : t({ ko: '크게 보기', en: 'Expand player' }); $('expand').setAttribute('aria-label', $('expand').title); delete $('expand').dataset.tip }
const aiInUse = () => panel === 'ai' && (!!$('brief').value.trim() || document.activeElement === $('brief'))
/** One library list serves the wide start screen and the narrow column; the tile at the top stays at the top. */
function placeLibrary() {
  const home = $(starting ? 'start-library' : 'assets'), library = $('library')
  if (library.parentElement === home) return
  const scroller = () => { let node = $('library-scroll'); while (node && !(node.scrollHeight > node.clientHeight + 1 && getComputedStyle(node).overflowY !== 'visible')) node = node.parentElement; return node ?? $('library-scroll') }
  const old = scroller(), top = old.getBoundingClientRect().top
  const first = old.scrollTop > 0 ? [...$('search-results').querySelectorAll('.tile')].find(tile => tile.getBoundingClientRect().top >= top) : null
  home.append(library); grid?.layout()
  $('library-scroll').scrollTop = 0; first?.scrollIntoView({ block: 'start' })
  libraryMore?.rearm()
}
function startScreen() { starting = true; showDraftForm(false); drawScreen(); placeLibrary(); drawStart() }
function endStart() {
  if (!starting) return
  starting = false; showDraftForm(false); drawScreen(); placeLibrary(); redraw(); showLive(0)
}

// ---------- Scenes ----------
const scenes = () => project.scenes ?? (project.scenes = defaultScenes('', project.assets).filter(scene => scene.asset !== null))
const build = (list = scenes(), [width, height] = size()) => builtHtml({ width, height, assets: project.assets, style: project.style, controls: project.controls }, list)
/** Whether the html is still exactly what the storyboard produced, so storyboard edits may rebuild it; hand- or AI-written html is never rebuilt without the note and its confirm. */
const composed = sizes => $('html').value === build(scenes(), sizes)
const secondsFor = asset => { const length = isVideo(asset) ? lengths.get(refKey(asset.reference)) : 0; return length ? Math.min(60, Math.max(0.5, Math.round(length * 10) / 10)) : 4 }
function changeScenes(change, automatic = composed(), group = '') {
  change()
  if (automatic) compose()
  redraw(); edit(group)
}
/** Style (caption size and colour, music volume) applies to html built from scenes; hand-written html keeps it for the next rebuild. */
function changeStyle(change, group = '') {
  const automatic = composed(), style = { ...(project.style ?? {}) }
  change(style)
  if (Object.keys(style).length) project.style = style; else delete project.style
  if (automatic) compose()
  redraw(); edit(group)
}
function compose() {
  const list = scenes()
  // A video needs at least one scene; an empty one joins the storyboard, so composed() recognises what was built.
  if (!list.length) list.push({ asset: null, seconds: 4, caption: '' })
  $('html').value = build(list); $('duration').value = scenesDuration(list)
}
async function recompose() {
  if (!await api.ui.confirm({ title: t({ ko: '장면으로 다시 만들까?', en: 'Rebuild from scenes?' }), description: t({ ko: 'HTML로 넣은 효과는 사라져. 실행 취소로 되돌릴 수 있어.', en: 'Effects written in the HTML are lost. You can undo this.' }), confirmLabel: t({ ko: '다시 만들기', en: 'Rebuild' }), danger: true })) return
  compose(); redraw(); edit()
}
/** Moves the playhead just past the entrance of a scene's caption, so the frame shows what the panel is changing. */
function showScene(index) {
  const list = scenes()
  if (viewMode === 'live') live?.seek(list.slice(0, index).reduce((start, scene) => start + scene.seconds, 0) + Math.min(0.8, list[index].seconds / 2))
}
function selectScene(index) {
  const scene = scenes()[index]
  activeScene = scene ? index : null
  // The next pick fills an empty scene.
  replacing = scene && scene.asset === null && composed() && project.assets.length ? index : null
  // Picking a scene aims the next instruction at it, but never replaces marks the user chose on an output.
  if (scope.kind !== 'markers') scope = scene ? { kind: 'scene' } : { kind: 'all' }
  redraw(); publish()
  if (scene) $('clips').children[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  if (scene) showScene(index)
  if (!aiInUse()) openPanel('adjust')
}
function createClip() {
  const card = el('button', 'clip conai-media-card'), media = el('div', 'conai-media')
  card.type = 'button'
  media.append(el('span', 'conai-overlay-badge xs tl'), el('span', 'conai-overlay-badge xs tr'), el('span', 'conai-overlay-caption'))
  card.append(media); sortable(card, moveScene)
  card.onclick = () => selectScene([...$('clips').children].indexOf(card))
  return card
}
function drawScenes() {
  const list = scenes(), built = composed(), counts = new Map()
  const key = scene => { const n = (counts.get(scene.asset) ?? 0) + 1; counts.set(scene.asset, n); return `${scene.asset}#${n}` }
  sync($('clips'), list, key, createClip, (card, scene, index) => {
    const asset = assetOf(scene.asset), media = card.firstChild, [number, length, caption] = media.querySelectorAll('span')
    card.classList.toggle('active', activeScene === index); card.draggable = built; card.style.flexGrow = String(scene.seconds)
    card.setAttribute('aria-label', t({ ko: `장면 ${index + 1}, ${scene.seconds}초${scene.caption ? `, ${scene.caption}` : ''}`, en: `Scene ${index + 1}, ${count(scene.seconds, 'second')}${scene.caption ? `, ${scene.caption}` : ''}` })); card.setAttribute('aria-current', String(activeScene === index))
    card.dataset.tip = scene.caption || (asset ? assetName(project.assets, asset) : t({ ko: '빈 장면', en: 'Empty scene' }))
    if (isVisual(asset)) thumbs?.into(media, refKey(asset.reference)); else media.querySelector('img')?.remove()
    number.textContent = missing.has(scene.asset) ? t({ ko: `${index + 1} · 원본 없음`, en: `${index + 1} · Missing` }) : String(index + 1); number.classList.toggle('destructive', missing.has(scene.asset))
    length.textContent = t({ ko: `${scene.seconds}초`, en: `${scene.seconds}s` }); caption.textContent = scene.caption; caption.hidden = !scene.caption
  })
  const full = list.length >= MAX_ITEMS
  $('add-scene').hidden = !built; $('add-scene').disabled = full; $('add-scene').title = full ? t({ ko: `장면은 ${MAX_ITEMS}개까지야`, en: `Up to ${MAX_ITEMS} scenes` }) : t({ ko: '빈 장면 추가', en: 'Add empty scene' })
  sync($('music'), project.assets.filter(isAudio), asset => asset.id, asset => {
    const row = el('div', 'music'); row.append(svg('music'), el('span'), iconButton('x', t({ ko: '음악 빼기', en: 'Remove music' }), () => removeAsset(asset.id), 'sm')); return row
  }, (row, asset) => { row.children[1].textContent = assetName(project.assets, asset) })
  const total = built ? scenesDuration(list) : Number($('duration').value), over = total > MAX_SECONDS
  $('board-summary').textContent = t({ ko: `${built ? `장면 ${list.length}개 · ` : ''}${total}초${over ? ` / 최대 ${MAX_SECONDS}초` : ''}`, en: `${built ? `${count(list.length, 'scene')} · ` : ''}${total}s${over ? ` / max ${MAX_SECONDS}s` : ''}` }); $('board-summary').classList.toggle('over', over)
  press($('whole'), activeScene === null)
  drawPlayhead()
}
function drawPlayhead() {
  const head = $('playhead'), track = $('scenes'), list = scenes(), clips = $('clips').children, { time, playing } = playerState()
  let index = 0, start = 0
  while (index < list.length - 1 && time >= start + list[index].seconds) start += list[index++].seconds
  head.hidden = !clips[index]
  if (head.hidden) return
  const left = clips[index].offsetLeft + Math.min(1, Math.max(0, (time - start) / list[index].seconds)) * clips[index].offsetWidth
  head.style.left = `${left}px`
  // Playback keeps its place in view, unless the person has just moved the strip.
  if (playing && Date.now() - trackTouched > 3000 && (left < track.scrollLeft || left > track.scrollLeft + track.clientWidth - 12)) track.scrollLeft = left - 24
}
function moveScene(from, to) {
  changeScenes(() => { const list = scenes(), [scene] = list.splice(from, 1); list.splice(to, 0, scene); activeScene = to; replacing = null })
}
function addScene(asset = null) {
  if (scenes().length >= MAX_ITEMS) throw new Error(t({ ko: `장면은 ${MAX_ITEMS}개까지야.`, en: `A video can have up to ${MAX_ITEMS} scenes.` }))
  changeScenes(() => { scenes().push({ asset: asset?.id ?? null, seconds: secondsFor(asset), caption: '' }) })
  selectScene(scenes().length - 1)
}
/** Puts a source into one scene; its length, caption and place stay. */
function fillScene(index, id) {
  changeScenes(() => { scenes()[index].asset = id; replacing = null })
  if (!wide.matches) openPanel('adjust')
}
function removeAsset(id) {
  changeScenes(() => {
    project.assets = project.assets.filter(asset => asset.id !== id)
    project.scenes = scenes().filter(scene => scene.asset !== id)
    activeScene = null; replacing = null
  })
}
/** Removing a source by hand: its scenes go with it, so the notice can bring them back; html that shows it needs a yes first. */
async function dropAsset(asset) {
  if (!starting && !composed() && $('html').value.includes(asset.path) && !await api.ui.confirm({ title: t({ ko: '영상에 쓰는 소재야. 뺄까?', en: 'This asset is used in the video. Remove it?' }), description: t({ ko: 'HTML은 그대로라서 그 자리가 비어 보여.', en: 'The HTML stays as it is, so its place will look empty.' }), confirmLabel: t({ ko: '빼기', en: 'Remove' }), danger: true })) return
  const used = scenes().filter(scene => scene.asset === asset.id).length
  removeAsset(asset.id)
  const after = lastSnap
  if (!starting && used) report(t({ ko: `소재와 장면 ${used}개를 뺐어`, en: `Removed the asset and ${count(used, 'scene')}` }), { key: 'removed', action: { label: t({ ko: '되돌리기', en: 'Undo' }), run: () => { if (lastSnap === after) undo() } } })
}
/** The start screen's strip is the order of the video. */
function moveAsset(from, to) {
  changeScenes(() => {
    const [asset] = project.assets.splice(from, 1); project.assets.splice(to, 0, asset)
    const order = new Map(project.assets.map((other, index) => [other.id, index]))
    scenes().sort((a, b) => (order.get(a.asset) ?? 99) - (order.get(b.asset) ?? 99))
  })
}

// ---------- Sources of this video ----------
function cover(box, asset) {
  if (isVisual(asset)) thumbs?.into(box, refKey(asset.reference)); else box.querySelector('img')?.remove()
  const mark = isAudio(asset) ? 'music' : 'image', old = box.querySelector('svg')
  if (old?.dataset.mark !== mark) { old?.remove(); const node = svg(mark); node.dataset.mark = mark; box.append(node) }
}
function drawSources() {
  const assets = project.assets, usage = usageOf(assets, scenes()), built = composed()
  for (const node of document.querySelectorAll('.source-count')) node.textContent = assets.length || ''
  $('source-list').dataset.empty = assets.length ? '' : t({ ko: '고른 소재 없음', en: 'No assets yet' })
  sync($('source-list'), assets, asset => asset.id, asset => {
    const id = asset.id, row = el('div', 'conai-list-row sm src'), face = button('', () => useSource(id), 'cover'), main = el('span', 'conai-row-main'), name = el('input', 'src-name')
    name.maxLength = 40; name.setAttribute('aria-label', t({ ko: '소재 이름', en: 'Asset name' }))
    name.onchange = () => run(() => { try { renameSource(id, name.value) } catch (e) { name.value = assetName(project.assets, assetOf(id)); throw e } })
    name.onkeydown = event => { if (event.key === 'Enter') name.blur() }
    main.append(name, el('small', 'conai-row-meta'))
    row.append(face, main, iconButton('plus', t({ ko: '장면 추가', en: 'Add scene' }), () => addScene(assetOf(id)), 'sm'), iconButton('x', t({ ko: '소재 빼기', en: 'Remove asset' }), () => dropAsset(assetOf(id)), 'sm'))
    return row
  }, (row, asset) => {
    const [face, main, add] = row.children, name = assetName(assets, asset), lost = missing.has(asset.id)
    cover(face, asset); face.dataset.tip = replacing === null ? t({ ko: '장면 보기', en: 'Show scene' }) : t({ ko: '이 소재 넣기', en: 'Use this asset' }); face.setAttribute('aria-label', `${name}, ${face.dataset.tip}`); face.disabled = isAudio(asset)
    setValue(main.firstChild, name)
    main.lastChild.textContent = lost ? t({ ko: '원본이 없어', en: 'Original missing' }) : `${kindLabel(asset)} · ${usage.get(asset.id)}`; main.lastChild.classList.toggle('destructive', lost)
    add.hidden = !built || !isVisual(asset)
  })
  drawStrip($('source-strip'), false)
}
/** Small pictures of the picked sources in one row: a press opens what can be done with one. */
function drawStrip(box, ordered) {
  sync(box, project.assets, asset => asset.id, asset => {
    const id = asset.id, node = el('div', 'thumb'), face = button('', () => sourceMenu(face, id, ordered), 'conai-media')
    node.setAttribute('role', 'listitem'); face.setAttribute('aria-haspopup', 'menu')
    node.append(face, iconButton('x', t({ ko: '소재 빼기', en: 'Remove asset' }), () => dropAsset(assetOf(id)), 'overlay'))
    if (ordered) sortable(node, moveAsset)
    return node
  }, (node, asset) => { const face = node.firstChild, name = assetName(project.assets, asset); cover(face, asset); face.dataset.tip = name; face.setAttribute('aria-label', name) })
}
function sourceMenu(anchor, id, ordered) {
  const asset = assetOf(id), index = project.assets.indexOf(asset), last = project.assets.length - 1
  openMenu(anchor, [
    { heading: assetName(project.assets, asset) },
    replacing !== null && isVisual(asset) && { label: t({ ko: '이 장면에 넣기', en: 'Use in this scene' }), run: () => fillScene(replacing, id) },
    ordered && { label: t({ ko: '앞으로 옮기기', en: 'Move earlier' }), disabled: index === 0, run: () => moveAsset(index, index - 1) },
    ordered && { label: t({ ko: '뒤로 옮기기', en: 'Move later' }), disabled: index === last, run: () => moveAsset(index, index + 1) },
    !ordered && isVisual(asset) && composed() && { label: t({ ko: '장면 추가', en: 'Add scene' }), run: () => addScene(asset) },
    { label: t({ ko: '이름 바꾸기', en: 'Rename' }), run: () => renameDialog(asset) },
    asset.reference.source === 'library' && api.supports('navigation.images') && { label: t({ ko: '라이브러리에서 열기', en: 'Open in Library' }), run: () => api.navigation.open(`/images/${asset.reference.compositeHash}`) },
    '-', { label: t({ ko: '빼기', en: 'Remove' }), danger: true, run: () => dropAsset(asset) },
  ])
}
function renameDialog(asset) {
  const dialog = $('rename-dialog'), input = $('rename-name')
  input.value = assetName(project.assets, asset)
  $('rename-form').onsubmit = event => { event.preventDefault(); run(() => { renameSource(asset.id, input.value); dialog.close() }) }
  dialog.showModal(); input.select()
}
/** The picture of a source row: fills the waiting scene, else shows the first scene that uses the source. */
function useSource(id) {
  if (replacing !== null) { fillScene(replacing, id); return }
  const index = scenes().findIndex(scene => scene.asset === id)
  if (index >= 0) selectScene(index)
}
function renameSource(id, text) {
  const asset = assetOf(id), label = String(text ?? '').trim()
  if (!asset) throw new Error(t({ ko: '그런 소재가 없어.', en: 'There is no such asset.' }))
  if (label.length > 40) throw new Error(t({ ko: '소재 이름은 40자까지 쓸 수 있어.', en: 'An asset name can have up to 40 characters.' }))
  if (label === assetName(project.assets, asset)) return
  if (label && project.assets.some(other => other.id !== id && assetName(project.assets, other) === label)) throw new Error(t({ ko: '같은 이름의 소재가 있어.', en: 'Another asset already has this name.' }))
  if (label) asset.label = label; else delete asset.label
  redraw(); drawChat(); edit(`label:${id}`)
}
function startReplace() {
  // A second press cancels only beside the open list; an empty scene waits for its source without being asked.
  if (replacing !== null && scenes()[replacing]?.asset && wide.matches && document.body.dataset.assets === 'open') { replacing = null; drawPicking(); return }
  replacing = activeScene; document.body.dataset.assets = 'open'
  if (!wide.matches) openPanel('sources')
  drawPicking()
}
function drawPicking() {
  $('picking').hidden = replacing === null
  if (replacing !== null) $('picking-title').textContent = t({ ko: `장면 ${replacing + 1}에 넣을 소재 고르기`, en: `Choose an asset for scene ${replacing + 1}` })
  press($('scene-replace'), replacing !== null)
}

// ---------- Edit panel ----------
/** Writes only a value that differs, so the caret of the field being typed in stays. */
function setValue(input, value) { if (input.value !== String(value)) input.value = String(value) }
function drawAdjust() {
  const list = scenes(), scene = list[activeScene], built = composed(), style = project.style ?? {}
  $('adjust-note').hidden = built
  $('scene-group').hidden = !built || !scene; $('video-group').hidden = built && !!scene
  if (scene) {
    const asset = assetOf(scene.asset), first = activeScene === 0, length = isVideo(asset) ? lengths.get(refKey(asset.reference)) : 0, name = asset ? assetName(project.assets, asset) : t({ ko: '소재 없음', en: 'No asset' })
    $('scene-title').textContent = t({ ko: `장면 ${activeScene + 1}`, en: `Scene ${activeScene + 1}` }); $('scene-meta').textContent = asset ? kindLabel(asset) : t({ ko: '빈 장면', en: 'Empty scene' })
    cover($('scene-cover'), asset); $('scene-source').textContent = name; $('scene-source').title = name; $('scene-replace').textContent = asset ? t({ ko: '바꾸기', en: 'Replace' }) : t({ ko: '고르기', en: 'Choose' })
    $('scene-seconds').max = String(Math.max(20, scene.seconds)); setValue($('scene-seconds'), scene.seconds); setValue($('scene-seconds-text'), scene.seconds)
    const over = !!length && scene.seconds > Math.round(length * 10) / 10
    $('scene-seconds-note').hidden = !over; $('scene-seconds-note').textContent = over ? t({ ko: `원본은 ${Math.round(length * 10) / 10}초야`, en: `The original is ${Math.round(length * 10) / 10}s long` }) : ''
    $('position-field').hidden = !scene.caption; $('motion-field').hidden = !asset?.mimeType.startsWith('image/'); $('transition-field').hidden = first
    setValue($('scene-motion'), scene.motion ?? MOTIONS[0]); setValue($('scene-transition'), scene.transition ?? 0)
    $('scene-transition-out').textContent = scene.transition ? t({ ko: `${scene.transition}초`, en: `${scene.transition}s` }) : t({ ko: '없음', en: 'None' })
    setValue($('scene-caption'), scene.caption)
    for (const choice of $('scene-position').children) press(choice, choice.dataset.pos === (scene.captionPosition ?? CAPTION_POSITIONS[0]))
    $('scene-left').disabled = first; $('scene-right').disabled = activeScene === list.length - 1
  }
  $('duration-field').hidden = built
  for (const field of document.querySelectorAll('.style-field')) field.hidden = !built
  setValue($('style-caption-size'), style.captionSize ?? 10); $('style-caption-size-out').textContent = `${style.captionSize ?? 10}%`
  setValue($('style-accent'), style.accent ?? '#ffffff'); $('style-accent-reset').hidden = !style.accent
  $('volume-field').hidden = !built || !project.assets.some(isAudio)
  setValue($('style-volume'), style.musicVolume ?? 0.8); $('style-volume-out').textContent = `${Math.round((style.musicVolume ?? 0.8) * 100)}%`
  drawControls()
}
function drawControls() {
  const controls = project.controls ?? [], box = $('controls')
  $('controls-group').hidden = !controls.length
  const key = JSON.stringify(controls.map(c => [c.id, c.type, c.label, c.min, c.max, c.step, c.unit]))
  if (key !== controlsKey) { controlsKey = key; box.replaceChildren(...controls.map(controlField)) }
  for (const control of controls) syncControl(control)
}
/** One row per control the html exposes: a slider, a switch or a colour; changing it rewrites its custom property in the html. */
function controlField(control) {
  const row = el('div', 'conai-field-row'), id = control.id, input = el('input'), name = el('span', '', control.label)
  row.dataset.control = id; name.title = control.label; input.setAttribute('aria-label', control.label)
  if (control.type === 'range') {
    const wrap = el('div', 'slider')
    input.type = 'range'; input.min = control.min; input.max = control.max; input.step = control.step
    input.oninput = () => run(() => setControl(id, Number(input.value), `control:${id}`))
    wrap.append(input, el('output')); row.append(name, wrap)
  } else {
    const toggle = control.type === 'toggle'
    input.type = toggle ? 'checkbox' : 'color'; if (toggle) input.className = 'conai-switch'
    input.oninput = () => run(() => setControl(id, toggle ? input.checked : input.value, toggle ? '' : `control:${id}`))
    row.append(name, input)
  }
  return row
}
function syncControl(control) {
  const input = $('controls').querySelector(`[data-control="${control.id}"] input`)
  if (control.type === 'toggle') input.checked = control.value; else setValue(input, control.value)
  if (control.type === 'range') input.nextSibling.textContent = `${control.value}${control.unit ?? ''}`
}
/** Sets one control's value in the draft and in the html. */
function setControl(id, raw, group = '') {
  const control = project.controls?.find(other => other.id === id)
  if (!control) throw new Error('그런 조정 항목이 없어.')
  if (control.type === 'range') {
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`${control.label}에는 숫자를 넣어줘.`)
    control.value = Number(Math.min(control.max, Math.max(control.min, control.min + Math.round((n - control.min) / control.step) * control.step)).toFixed(6))
  } else if (control.type === 'toggle') {
    if (typeof raw !== 'boolean') throw new Error(`${control.label}에는 켬이나 끔(true/false)을 넣어줘.`)
    control.value = raw
  } else {
    if (!/^#[0-9a-f]{6}$/i.test(raw)) throw new Error(`${control.label}에는 #rrggbb 색을 넣어줘.`)
    control.value = raw.toLowerCase()
  }
  $('html').value = applyControls($('html').value, project.controls)
  syncControl(control); edit(group)
}
function drawHtmlNote() {
  const note = htmlProblem($('html').value)
  $('html-note').hidden = !note || !$('html').value.trim(); $('html-note').textContent = note
}
/** Pasted or typed html names its own size and length; the draft follows it. */
function readHtmlSize() {
  const root = new DOMParser().parseFromString($('html').value, 'text/html').querySelector('[data-composition-id]')
  const [width, height, length] = ['width', 'height', 'duration'].map(name => Number(root?.dataset[name]))
  if (length >= 1 && length <= MAX_SECONDS) $('duration').value = length
  if (width >= 64 && height >= 64 && width <= 1920 && height <= 1920) { ensureSizeOption(width, height); $('size').value = `${width}x${height}`; shownSize = size(); drawAspect() }
}

// ---------- Library ----------
/** Which tiles are in the video: the number of the first scene that shows it, or a check. */
function markSelected() {
  const list = scenes(), marks = new Map(project.assets.map(asset => [refKey(asset.reference), String(list.findIndex(scene => scene.asset === asset.id) + 1 || '✓')])), key = JSON.stringify([...marks])
  if (key === selectedKey) return
  selectedKey = key
  for (const tile of $('search-results').querySelectorAll('.tile')) markTile(tile, marks.get(tile.dataset.key))
}
function markTile(tile, mark) {
  const face = tile.firstChild
  tile.classList.toggle('selected', !!mark); press(face, !!mark)
  face.querySelector('.order')?.remove()
  if (mark) face.append(el('span', 'order', mark))
}
const tilesOf = key => $('search-results').querySelectorAll(`.tile[data-key="${key}"]`)
/** Picks wait for each other, so fast presses keep their order; only opening another project drops one. */
function addAsset(reference, name = '') {
  const key = refKey(reference), at = opened
  if (adding.has(key) || project.assets.some(asset => refKey(asset.reference) === key)) return Promise.resolve()
  if (project.assets.length + adding.size >= MAX_ITEMS) throw new Error(t({ ko: `소재는 ${MAX_ITEMS}개까지 고를 수 있어.`, en: `You can pick up to ${MAX_ITEMS} assets.` }))
  adding.add(key); for (const tile of tilesOf(key)) tile.classList.add('busy')
  const inspected = api.server({ op: 'inspect', assets: [{ id: `media_${uuid().slice(0, 8)}`, reference }] })
  inspected.catch(() => {})
  const added = addQueue.then(async () => {
    const asset = (await inspected).assets[0]
    if (at !== opened) return
    const label = defaultLabel(name, project.assets), built = composed(), target = isVisual(asset) ? replacing : null
    if (label) asset.label = label
    changeScenes(() => {
      project.assets.push(asset)
      if (target !== null) { scenes()[target].asset = asset.id; replacing = null; return }
      // Hand-written html shows nothing of the storyboard, so there a pick is only a source for the AI and the html.
      if (!isVisual(asset) || !built) return
      if (scenes().every(scene => scene.asset === null)) scenes().splice(0)
      scenes().push({ asset: asset.id, seconds: secondsFor(asset), caption: '' })
    }, built)
    if (target !== null && !wide.matches) openPanel('adjust')
  }).finally(() => { adding.delete(key); for (const tile of tilesOf(key)) tile.classList.remove('busy') })
  addQueue = added.catch(() => {})
  return added
}
async function pick(item) {
  const found = project.assets.find(asset => refKey(asset.reference) === refKey(item.reference)), audio = item.mime?.startsWith('audio/')
  if (replacing !== null && audio) throw new Error(t({ ko: '장면에는 이미지나 영상을 넣을 수 있어.', en: 'A scene takes an image or a video.' }))
  if (found) return replacing === null ? dropAsset(found) : fillScene(replacing, found.id)
  // A library prompt makes a poor name; only a file brings its own.
  await addAsset(item.reference, item.reference.source === 'files' ? item.label : '')
}
/** What the list says under (or instead of) its tiles: a wait, an empty answer, where a long answer ends, or a failure with a retry. */
function listState(box, kind, text, retry) {
  box.hidden = !kind; box.replaceChildren()
  if (kind === 'wait') box.append(el('span', 'conai-spinner'))
  if (kind === 'end') box.append(el('small', 'muted', text))
  if (kind === 'empty') { const note = el('div', 'conai-empty', text); note.prepend(svg('image')); box.append(note) }
  if (kind === 'failed') { const note = el('div', 'conai-alert destructive'); note.append(svg('alert'), el('span', '', text), button(t({ ko: '다시 시도', en: 'Try again' }), retry)); box.append(note) }
}
function skeletons() {
  grid.clear()
  grid.add([1, .6, 1.4, .56, .75, 1.3, .56, 1, .7, 1.2, .56, 1.4, 1, .6].map(ratio => { const node = el('div', 'conai-skeleton'); node.style.aspectRatio = String(1 / ratio); return [node, ratio] }))
}
/** `from` is the page a new list starts at. The app's file and description searches have one page of 50 at most. */
async function runSearch(append = false, from = 1) {
  const generation = ++queryGeneration, { kind, media, query } = search, page = append ? search.page + 1 : from, box = $('search-results'), state = $('library-state')
  $('more-results').hidden = true
  if (kind !== 'library' && !query) { grid.clear(); box.classList.remove('stale'); listState(state, 'empty', kind === 'files' ? t({ ko: '파일 이름을 적어줘', en: 'Enter a file name' }) : t({ ko: '찾을 장면을 적어줘', en: 'Describe the scene to find' })); publish(); return }
  if (append) listState(state, 'wait'); else { listState(state); if (grid.size) box.classList.add('stale'); else skeletons() }
  let result
  try {
    result = kind === 'files' ? await tool('search_files', { query, limit: 50 }) : kind === 'meaning'
      ? await tool('search_images_by_meaning', { text: query, limit: 50 })
      : await tool('search_images', { ...(query ? { search_text: query } : {}), ...(media !== 'all' ? { media_type: media } : {}), page, limit: 30 })
  } catch (cause) {
    // The app's own words for this one are English and long.
    const e = kind === 'meaning' && /is off/.test(cause.message) ? new Error(t({ ko: '장면 설명 검색이 꺼져 있어. 설정의 이미지 임베딩에서 켤 수 있어', en: 'Image embeddings are off. Turn them on in Settings.' })) : cause
    if (generation === queryGeneration) { if (!append) grid.clear(); box.classList.remove('stale'); listState(state, 'failed', errorText(e), () => runSearch(append, from).catch(() => {})) }
    throw e
  }
  if (generation !== queryGeneration) return
  const found = kind === 'files' ? result.hits.length : result.images.length, entries = kind === 'files'
    ? result.hits.map(hit => hit.entry).filter(entry => /^(image|video|audio)\//.test(entry.mimeType ?? '')).map(entry => ({ reference: { source: 'files', fileId: entry.id }, label: entry.name, mime: entry.mimeType }))
    : result.images.map(image => ({ reference: { source: 'library', compositeHash: image.composite_hash }, mime: image.mime_type ?? (image.media_type === 'video' ? 'video/mp4' : 'image/png'), width: image.width, height: image.height, duration: image.duration }))
  if (kind !== 'library' && page > 1) entries.length = 0
  for (const item of entries) if (item.duration) lengths.set(refKey(item.reference), item.duration)
  box.classList.remove('stale')
  if (!append) { grid.clear(); $('library-scroll').scrollTop = 0 }
  selectedKey = ''; grid.add(entries.map(item => [tile(item), item.width && item.height ? item.height / item.width : item.mime?.startsWith('audio/') ? 2 / 3 : 1]))
  search.page = page; search.total = result.total ?? entries.length
  const none = !append && !entries.length
  const limit = kind === 'library' || found < 50 ? '' : kind === 'meaning' ? t({ ko: '가까운 순서로 50개까지 보여', en: 'Showing the 50 closest' }) : t({ ko: `검색 결과 50개 중 소재 ${entries.length}개`, en: `${count(entries.length, 'media file')} in the first 50 results` })
  listState(state, none ? 'empty' : limit ? 'end' : '', limit && !none ? limit : !query && media === 'all' ? t({ ko: '라이브러리가 비어 있어', en: 'Library is empty' }) : t({ ko: '일치하는 소재가 없어', en: 'No matching assets' }))
  $('more-results').hidden = none || kind !== 'library' || page * 30 >= (result.total ?? 0)
  markSelected(); publish(); libraryMore.rearm()
}
function tile(item) {
  const key = refKey(item.reference), node = el('div', 'tile conai-media-card'), face = button('', () => pick(item), 'conai-media'), video = item.mime?.startsWith('video/'), audio = item.mime?.startsWith('audio/')
  const about = [kindLabel({ mimeType: item.mime }), item.duration ? t({ ko: `${Math.round(item.duration)}초`, en: `${Math.round(item.duration)}s` }) : '', item.width && item.height ? `${item.width}×${item.height}` : ''].filter(Boolean).join(' · ')
  node.dataset.key = key; node.classList.toggle('busy', adding.has(key))
  face.dataset.tip = item.label || about; face.setAttribute('aria-label', item.label ? `${item.label}, ${about}` : about); press(face, false)
  face.style.aspectRatio = item.width && item.height ? `${item.width} / ${item.height}` : audio ? '3 / 2' : '1'
  if (audio) face.append(svg('music')); else thumbs.into(face, key)
  if (video) { const badge = el('span', 'conai-overlay-badge tl', item.duration ? t({ ko: `${Math.max(1, Math.round(item.duration))}초`, en: `${Math.max(1, Math.round(item.duration))}s` }) : t({ ko: '영상', en: 'Video' })); badge.prepend(svg('play')); face.append(badge) }
  if (item.label) face.append(el('span', 'conai-overlay-caption', item.label))
  node.append(face)
  if (item.reference.source === 'library' && api.supports('navigation.images')) node.append(iconButton('external', t({ ko: '라이브러리에서 열기', en: 'Open in Library' }), () => api.navigation.open(`/images/${item.reference.compositeHash}`), 'overlay open'))
  return node
}
function setSearch(next) {
  Object.assign(search, next)
  for (const tab of document.querySelectorAll('[data-kind]')) tab.setAttribute('aria-selected', String(tab.dataset.kind === search.kind))
  for (const chip of document.querySelectorAll('[data-media]')) press(chip, chip.dataset.media === search.media)
  $('media-filter').hidden = search.kind !== 'library'
  $('query').placeholder = { library: t({ ko: '프롬프트로 검색', en: 'Search prompts' }), files: t({ ko: '파일 이름·내용으로 검색', en: 'Search file names and text' }), meaning: t({ ko: '장면을 문장으로 설명', en: 'Describe a scene' }) }[search.kind]
  $('query').value = search.query
}
const browse = () => runSearch().catch(() => {}) // a failure is shown in the list itself

/** Loads the next page while the sentinel near the end of a list is in view; a load that fails hides it and offers a retry. */
function endless(sentinel, load) {
  let running = false
  const observer = typeof IntersectionObserver === 'function' ? new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) void next() }) : null
  function rearm() { if (!observer) return; observer.unobserve(sentinel); if (!sentinel.hidden) observer.observe(sentinel) }
  async function next() {
    if (running || sentinel.hidden) return
    running = true
    try { await load() } catch { /* shown in the list */ } finally { running = false; rearm() }
  }
  return { rearm }
}

// ---------- Start screen ----------
function showDraftForm(on) {
  $('draft').hidden = !on; $('start-draft').setAttribute('aria-expanded', String(on)); $('start-draft').classList.toggle('primary', !on)
  if (on) $('start-brief').focus()
}
function drawStart() {
  const picked = project.assets.length
  drawStrip($('start-sources'), true)
  $('start-count').textContent = picked ? t({ ko: `${picked}개`, en: `${picked} picked` }) : ''
  $('start-edit').hidden = !picked; $('start-blank').hidden = $('start-html').hidden = !!picked
}
async function loadRecent() {
  const { items } = await api.server({ op: 'list', query: '', stage: 'active', offset: 0 }), box = $('start-recent')
  $('recent').hidden = !items.length
  box.replaceChildren(...items.slice(0, 6).map(item => {
    const card = button('', () => openCard(card, item.fileId), 'conai-media-card'), media = el('div', 'conai-media'), body = el('div', 'conai-media-body')
    media.append(svg('film')); if (item.cover) thumbs.into(media, item.cover)
    card.dataset.tip = item.title
    body.append(el('div', 'conai-media-title', item.title), el('div', 'conai-media-meta', `${stages[item.stage]} · ${date(item.updatedAt)}`))
    card.append(media, body); return card
  }))
}
/** Opens a project from a card or a row, which shows the wait; a second press while it loads does nothing. */
async function openCard(node, id) {
  if (opening || !await leaveDraft()) return
  opening = true; node.classList.add('opening')
  try { await openListed(id) } finally { opening = false; node.classList.remove('opening') }
}
/** A project whose file was deleted leaves the lists with a notice; any other failure goes to the caller. */
async function openListed(id) {
  try { await openProject(id, true) }
  catch (e) {
    if (!/찾을 수 없/.test(e.message)) throw e
    report(t({ ko: '파일이 지워진 프로젝트라 목록에서 뺐어', en: 'The project file was deleted, so it was taken off the list' }), { tone: 'error', key: 'error' })
    await Promise.all([loadRecent(), $('project-manager').hidden ? null : projects()])
  }
}
async function startWithAi() {
  if (!$('start-brief').value.trim()) { $('start-brief').focus(); throw new Error(t({ ko: '어떤 영상인지 적어줘.', en: 'Describe the video first.' })) }
  if (await settleRecovery()) await createWithAi($('start-brief'))
}
/** Leaves the start screen without the AI; a description already typed waits in the AI box. */
async function startEditing() {
  if (!await settleRecovery()) return false
  $('brief').value = $('start-brief').value; $('start-brief').value = ''
  panel = 'adjust'; endStart()
  return true
}
async function startHtml() {
  if (!await startEditing()) return
  project.scenes = []; $('html').value = ''
  openPanel('html'); redraw(); $('html').focus()
}

// ---------- Projects ----------
const projectStage = () => document.querySelector('#project-filter [aria-pressed=true]')?.dataset.stage ?? 'active'
function setStage(stage) { for (const chip of document.querySelectorAll('#project-filter [data-stage]')) press(chip, chip.dataset.stage === stage) }
const behindDrawer = () => [document.querySelector('header'), $('start'), $('workspace')]
function openProjects() {
  $('project-manager').hidden = false; $('drawer-backdrop').hidden = false; $('projects').setAttribute('aria-expanded', 'true')
  for (const node of behindDrawer()) node.inert = true
  $(matchMedia('(pointer: coarse)').matches ? 'close-projects' : 'project-query').focus()
  return projects().catch(() => {})
}
function closeProjects() {
  if ($('project-manager').hidden) return
  $('project-manager').hidden = true; $('drawer-backdrop').hidden = true; $('projects').setAttribute('aria-expanded', 'false'); $('legacy-list').hidden = true
  for (const node of behindDrawer()) node.inert = false
  $('projects').focus()
}
async function openProject(id, discard = false) {
  ensureIdle()
  if (dirty() && !discard) throw new Error(t({ ko: '미저장 초안이 있어. 먼저 저장해줘.', en: 'There are unsaved edits. Save them first.' }))
  const epoch = changed, loaded = await api.server({ op: 'read', fileId: id }).catch(e => { throw failure({ error: e.message }) })
  if (epoch !== changed) throw new Error(t({ ko: '불러오는 중 초안이 바뀌었어. 현재 편집을 유지했어.', en: 'The draft changed while loading, so your edits were kept.' }))
  applyLoaded(loaded); panel = 'adjust'; endStart(); drawScreen(); await storeDraft(); closeProjects()
  await loadHistory()
}
function projectRow(open, title, meta, mark, picture) {
  const row = button('', () => open(row), 'conai-list-row prow'), face = el('span', 'cover'), info = el('span', 'conai-row-main')
  face.append(svg(mark)); if (picture) thumbs.into(face, picture)
  info.append(el('span', 'conai-row-title', title), el('small', 'conai-row-meta', meta)); row.append(face, info); row.dataset.tip = title
  return row
}
async function projects(offset = 0, append = offset > 0) {
  const generation = ++listGeneration, list = $('project-list'), state = $('project-state')
  $('project-more').hidden = true; listState(state, append || !list.children.length ? 'wait' : '')
  let result
  try { result = await api.server({ op: 'list', query: $('project-query').value, stage: projectStage(), offset }) }
  catch (e) { if (generation === listGeneration) { if (!append) list.replaceChildren(); listState(state, 'failed', errorText(e), () => projects(offset, append).catch(() => {})) } throw e }
  if (generation !== listGeneration) return
  projectOffset = offset; projectNext = result.nextOffset
  projectList = append ? [...projectList, ...result.items] : result.items
  if (!append) { list.replaceChildren(); $('project-scroll').scrollTop = 0 }
  for (const item of result.items) {
    const row = projectRow(node => openCard(node, item.fileId), item.title, `${stages[item.stage]} · ${date(item.updatedAt)}`, 'film', item.cover)
    if (!starting && saved?.fileId === item.fileId) row.classList.add('selected')
    list.append(row)
  }
  listState(state, projectList.length ? '' : 'empty', t({ ko: '프로젝트가 없어', en: 'No projects' }))
  $('project-page').textContent = t({ ko: `${result.total}개`, en: count(result.total, 'project') }); $('project-more').hidden = result.nextOffset === null
  publish(); projectMore.rearm()
}
/** HyperFrames files the list does not know yet; opening one registers it. */
async function legacyProjects() {
  const result = await tool('search_files', { query: `HyperFrames ${$('project-query').value}`.trim(), limit: 50 }), list = $('legacy-list'), known = new Set(projectList.map(item => item.fileId))
  const hits = result.hits.map(hit => hit.entry).filter(entry => entry.name.toLowerCase().endsWith('.json') && !known.has(entry.id))
  list.hidden = false
  list.replaceChildren(...hits.map(entry => projectRow(node => openCard(node, entry.id), entry.name.replace(/^HyperFrames-[a-f0-9-]{36}-|\.json$/gi, ''), entry.updatedAt ? date(entry.updatedAt) : 'JSON', 'file')))
  if (!hits.length) list.append(el('div', 'conai-empty', t({ ko: '목록에 없는 파일이 없어', en: 'No unlisted files' })))
}
function drawIdentity() {
  rememberOpen()
  $('identity').textContent = !saved ? t({ ko: '저장 전', en: 'Not saved yet' }) : saved.at ? date(saved.at) : t({ ko: '저장됨', en: 'Saved' })
  $('identity').title = saved ? t({ ko: `파일 ${saved.fileId}\n리비전 ${saved.revision}`, en: `File ${saved.fileId}\nRevision ${saved.revision}` }) : ''
  $('discard').disabled = !saved
}

// ---------- Outputs: the versions of the result screen ----------
async function loadHistory() {
  const generation = ++historyGeneration, id = saved?.fileId
  if (!id) { outputHistory = []; drawHistory(); return }
  const result = await api.server({ op: 'history', fileId: id })
  if (generation !== historyGeneration || saved?.fileId !== id) return
  outputHistory = result.items
  for (const item of outputHistory) {
    if (!['queued', 'running'].includes(item.status)) settledJobs.add(item.jobId)
    if (item.error) reasons.set(item.jobId, item.error)
  }
  drawHistory(); publish()
  const latest = result.items[0]
  if (!jobRunning && latest && ['queued', 'running'].includes(latest.status)) { renderJob = latest.jobId; void refreshJob().catch(error) }
  if (viewMode === 'output' && !resultHash) showLatest()
}
const versions = () => outputHistory.some(item => item.jobId === renderJob) || !jobRunning ? outputHistory : [{ jobId: renderJob, status: 'running', createdAt: Date.now() }, ...outputHistory]
const runningItem = item => ['queued', 'running'].includes(item.status) || (jobRunning && item.jobId === renderJob)
const failText = text => text === null ? t({ ko: '출력하지 못했어', en: 'Could not render' }) : named(text || t({ ko: '이유가 남아 있지 않아', en: 'No reason was recorded' }))
function loadReasons() {
  for (const item of outputHistory.filter(other => other.status === 'failed' && !reasons.has(other.jobId)).slice(0, 5)) {
    reasons.set(item.jobId, null)
    void api.server({ op: 'job', jobId: item.jobId }).then(job => { reasons.set(item.jobId, job.error ?? ''); drawHistory() }).catch(() => {})
  }
}
function createVersion(item) {
  const row = el('div', 'conai-list-row version'), main = el('span', 'conai-row-main'), face = el('span', 'cover')
  face.append(svg(item.status === 'failed' ? 'alert' : 'film')); if (item.compositeHash) thumbs.into(face, `library:${item.compositeHash}`)
  main.append(el('span', 'conai-row-title'), el('small', 'conai-row-meta')); row.append(face, main)
  if (runningItem(item)) { main.append(el('progress')); main.lastChild.max = 100; row.append(iconButton('x', t({ ko: '출력 취소', en: 'Cancel render' }), () => cancelRender(item.jobId), 'sm')) }
  else if (item.compositeHash) { const open = button('', () => showOutput(item.compositeHash), 'version-open'); row.append(open) }
  else if (item.status === 'failed') { const again = button(t({ ko: '다시 출력', en: 'Render again' }), () => busy(again, () => render(!!item.preview, true))); row.append(again) }
  return row
}
function drawHistory() {
  const items = versions()
  $('version-count').textContent = items.length || ''
  sync($('versions'), items, item => `${item.jobId}:${runningItem(item) ? 'running' : item.status}:${item.compositeHash ?? ''}`, createVersion, (row, item, index) => {
    const main = row.children[1], running = runningItem(item), failed = item.status === 'failed', name = t({ ko: `${items.length - index}차${item.preview === undefined ? '' : item.preview ? ' · 초안 화질' : ' · 최종 화질'}`, en: `Version ${items.length - index}${item.preview === undefined ? '' : item.preview ? ' · Draft' : ' · Final'}` })
    const shown = !!item.compositeHash && item.compositeHash === resultHash, percent = item.jobId === renderJob ? jobPercent : 0
    main.children[0].textContent = name
    main.children[1].textContent = running ? percent ? t({ ko: `출력 중 ${percent}%`, en: `Rendering ${percent}%` }) : t({ ko: '출력 준비 중', en: 'Preparing render' }) : failed ? failText(reasons.get(item.jobId)) : item.status === 'cancelled' ? t({ ko: '취소했어', en: 'Cancelled' }) : `${date(item.createdAt)}${saved && item.revision !== saved.revision ? t({ ko: ' · 이전 저장본', en: ' · Earlier save' }) : ''}`
    main.children[1].title = failed ? main.children[1].textContent : ''
    row.classList.toggle('failed', failed); row.classList.toggle('selected', shown)
    if (running) { if (percent) main.children[2].value = percent; else main.children[2].removeAttribute('value') }
    const open = row.querySelector('.version-open')
    if (open) { open.setAttribute('aria-label', t({ ko: `${name} 보기`, en: `Show ${name}` })); open.setAttribute('aria-current', String(shown)) }
  })
  $('versions-head').hidden = !items.length
  if (viewMode === 'output') loadReasons()
  drawNote(); drawResultTools()
}
function showLatest() {
  const latest = outputHistory.find(item => item.compositeHash)
  if (latest) void showOutput(latest.compositeHash).catch(error)
}
/** Plays one output. The place and the playing state carry over between versions, so two can be compared. */
async function showOutput(hash) {
  const at = opened, video = $('output'), keep = loadedHash ? { time: video.currentTime, playing: !video.paused } : null
  resultHash = hash; outputState = 'loading'; setMode('output'); drawHistory(); publish()
  try {
    // The library lists a new video a moment after the render ends.
    for (let tries = 0; ; tries++) {
      const downloads = await tool('get_media_download', { composite_hashes: [hash] }), artifact = downloads.items[0]?.artifact
      if (at !== opened || resultHash !== hash) return
      if (artifact) {
        const media = await api.media.open(artifact.artifact_id)
        if (at !== opened || resultHash !== hash) return
        loadedHash = hash; lastMediaRefresh = Date.now(); outputState = ''
        video.src = media.url
        if (keep) { video.currentTime = keep.time; if (keep.playing) void video.play().catch(() => {}) }
        break
      }
      // createdAt is the start and a render takes up to ten minutes; one older than that and still not listed was deleted.
      const item = outputHistory.find(other => other.compositeHash === hash)
      if (tries >= 15 || (item && Date.now() - item.createdAt > 900000)) { loadedHash = null; outputState = 'gone'; break }
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
  } catch (e) { if (resultHash === hash) { loadedHash = null; outputState = 'failed' } throw e } finally { drawNote(); drawResultTools(); drawTransport() }
}
function drawResultTools() {
  for (const id of ['mark', 'result', 'download']) $(id).disabled = !loadedHash
  $('transport').classList.toggle('idle', viewMode === 'output' && !loadedHash)
}

// ---------- Save, render, review ----------
async function completeRequest(id, raw) {
  const request = pending.get(id)
  if (!request) return
  pending.delete(id)
  const result = unpack(raw)
  if (request.kind === 'save' || request.kind === 'copy') {
    if ((saved?.fileId ?? null) !== request.originalFile) return
    saved = { fileId: result.fileId, revision: result.revision, at: Date.now() }; savedChange = request.epoch; savedSnap = ''
    if (request.kind === 'copy') { opened++; resetOutput(true) }
    if (changed === request.epoch) { project = result.project; updateForm(true); savedSnap = lastSnap = snapshot(); lastGroup = '' }
    else publish()
    await storeDraft(); saveRetry = null
    report(request.kind === 'copy' ? t({ ko: '복사본을 저장하고 열었어', en: 'Copy saved and opened' }) : t({ ko: '저장했어', en: 'Saved' }), { key: 'save' })
    drawIdentity(); drawHistory()
    if (!$('project-manager').hidden) await projects(0)
  } else if (request.kind === 'render') {
    renderJob = result.jobId; jobRunning = true; jobPercent = 0; drawJob(); await refreshJob(); await loadHistory(); publish()
  } else if (request.kind === 'cancel') {
    await refreshJob(); await loadHistory()
  }
}
async function mutation(kind, name, args) {
  if (saveRunning || pending.size) throw new Error(t({ ko: '진행 중인 요청이 끝난 뒤에 해줘.', en: 'Wait until the current request has finished.' }))
  saveRunning = true
  const operation = { kind, epoch: changed, originalFile: saved?.fileId ?? null }
  try {
    const response = await api.app.call(name, args, args.requestId ?? uuid())
    pending.set(response.id, operation)
    if (response.status === 'pending') { report(t({ ko: '검토 카드에서 확인하고 적용해줘', en: 'Check the review card and apply it' })); return false }
    const done = ['completed', 'failed', 'cancelled'].includes(response.status) ? response : await api.app.wait(response.id)
    if (done.status !== 'completed') { pending.delete(response.id); saveRetry = null; throw failure(done, t({ ko: '작업이 끝나지 않았어.', en: 'The request did not finish.' })) }
    await completeRequest(response.id, done.result)
    return true
  } finally { saveRunning = false }
}
async function saveProject(copy = false) {
  if (recoverable) throw new Error(t({ ko: '먼저 임시 초안을 복구하거나 버려줘.', en: 'Continue or discard the unsaved draft first.' }))
  const value = form()
  if (copy) { value.title = value.title.slice(0, 94) + t({ ko: ' (복사본)', en: ' (copy)' }); value.stage = 'draft' }
  const document = JSON.stringify(value)
  const input = { document, ...(!copy && saved ? { fileId: saved.fileId, revision: saved.revision } : {}) }, signature = JSON.stringify(input)
  if (!saveRetry || saveRetry.signature !== signature) saveRetry = { signature, requestId: uuid() }
  saveTimer = setTimeout(() => { saveState = 'saving'; drawSaveState() }, 1000)
  try { const done = await mutation(copy ? 'copy' : 'save', 'p_hyperframes_save_project', { ...input, requestId: saveRetry.requestId, language: LANGUAGE }); saveState = ''; return done }
  catch (e) { saveState = 'failed'; throw e } finally { clearTimeout(saveTimer); drawSaveState() }
}
/** Saving from the screen: a file that changed or vanished meanwhile becomes a choice instead of an error. */
async function save() {
  if (saveRunning) return false
  // Saving the same content again would only mark every output as made from an older save.
  if (saved && !dirty()) { report(t({ ko: '바뀐 게 없어', en: 'No changes to save' }), { key: 'save' }); return true }
  try { return await busy($('save'), () => saveProject()) } catch (e) {
    if (saved && /변경됐어|바뀌었어/.test(e.message) && !/소재/.test(e.message)) {
      const choice = await choose(t({ ko: '다른 곳에서 먼저 저장했어', en: 'This project was saved somewhere else first' }), [['', t({ ko: '계속 편집', en: 'Keep editing' }), 'ghost'], ['open', t({ ko: '내 편집 버리기', en: 'Discard my edits' }), 'destructive'], ['copy', t({ ko: '복사본 저장', en: 'Save a copy' }), 'primary']])
      if (choice === 'open') await openProject(saved.fileId, true)
      return choice === 'copy' ? saveProject(true) : false
    }
    if (saved && /찾을 수 없/.test(e.message) && !/소재|미디어/.test(e.message)) {
      if (await choose(t({ ko: '저장한 파일이 지워졌어', en: 'The saved file was deleted' }), [['', t({ ko: '계속 편집', en: 'Keep editing' }), 'ghost'], ['new', t({ ko: '새 파일로 저장', en: 'Save as a new file' }), 'primary']]) !== 'new') return false
      const file = saved
      saved = null
      try { return await saveProject() } catch (cause) { saved ??= file; throw cause }
    }
    report(reason(e), { tone: 'error', key: 'save', action: { label: t({ ko: '다시 시도', en: 'Try again' }), run: save } })
    return false
  }
}
/** fromUi: a blocked attempt opens the renderer dialog and a save problem its choices, instead of raising an error. */
async function render(preview = false, fromUi = false) {
  if (renderer && !renderer.ready) { openRenderer(); if (fromUi) return false; throw new Error(t({ ko: '렌더러를 먼저 설치해줘.', en: 'Install the renderer first.' })) }
  if (dirty() || !saved) { if (!await (fromUi ? save() : saveProject())) return false; if (dirty()) throw new Error(t({ ko: '저장 중 바뀐 편집이 있어. 다시 저장해줘.', en: 'Something changed while saving. Save again.' })) }
  return mutation('render', 'p_hyperframes_render', { fileId: saved.fileId, revision: saved.revision, requestId: uuid(), preview, language: LANGUAGE })
}
const cancelRender = (jobId = renderJob) => mutation('cancel', 'p_hyperframes_cancel_render', { jobId })
function openExport() {
  if (renderer && !renderer.ready) { openRenderer(); return }
  const start = preview => ({ label: preview ? t({ ko: '초안 화질', en: 'Draft quality' }) : t({ ko: '최종 화질', en: 'Final quality' }), hint: preview ? t({ ko: '빨라', en: 'Faster' }) : '', run: () => busy($('export'), () => render(preview, true)) })
  openMenu($('export'), jobRunning
    ? [{ heading: t({ ko: `출력 중 ${jobPercent}%`, en: `Rendering ${jobPercent}%` }) }, viewMode === 'live' && { label: t({ ko: '결과 보기', en: 'View result' }), run: () => switchMode('output') }, { label: t({ ko: '출력 취소', en: 'Cancel render' }), danger: true, run: cancelRender }]
    : [start(true), start(false)], { label: t({ ko: '영상 출력', en: 'Render video' }) })
}
function drawJob() {
  $('job').hidden = !jobRunning || starting || viewMode === 'output'
  $('progress').value = jobPercent; $('job-state').textContent = `${jobPercent}%`; $('phone-job').textContent = jobRunning ? `${jobPercent}%` : ''
}
async function refreshJob() {
  clearTimeout(timer)
  try { await checkJob(); pollDelay = 2000 }
  catch (e) {
    // One lost answer must not end the watch: ask again, more slowly each time.
    if (!jobRunning) throw e
    pollDelay = Math.min(15000, pollDelay * 2)
  }
  if (jobRunning && !document.hidden) timer = setTimeout(() => { void refreshJob().catch(error) }, pollDelay)
}
async function checkJob() {
  for (const id of [...pending.keys()]) {
    const request = await api.app.getRequest(id)
    if (request.status === 'completed') await completeRequest(id, request.result)
    else if (['failed', 'cancelled'].includes(request.status)) { pending.delete(id); saveRetry = null; error(failure(request, t({ ko: '요청이 취소됐어.', en: 'The request was cancelled.' }))) }
  }
  if (!renderJob) return
  const jobId = renderJob, id = saved?.fileId
  const job = await api.server({ op: 'job', jobId })
  if (jobId !== renderJob || saved?.fileId !== id) return
  jobRunning = ['queued', 'running'].includes(job.status); jobPercent = Math.round(job.progress?.percentage ?? 0)
  if (job.error) reasons.set(jobId, job.error)
  // A finished job changes its history entry (status, library result): read it again so the row is complete.
  const entry = outputHistory.find(item => item.jobId === jobId), hash = job.result?.compositeHash
  if (!jobRunning && (entry?.status !== job.status || (hash && entry.compositeHash !== hash))) {
    await loadHistory()
    if (jobId !== renderJob || saved?.fileId !== id) return
  }
  drawJob(); drawHistory(); publish()
  if (jobRunning || settledJobs.has(jobId + ':told')) return
  settledJobs.add(jobId + ':told')
  if (hash && job.result.projectFileId === id) {
    // Someone editing stays where they are; only the result screen takes the new video in, unless the history just did.
    if (viewMode !== 'output') { resultHash = hash; publish(); report(t({ ko: '영상이 나왔어', en: 'Your video is ready' }), { key: 'render', action: { label: t({ ko: '결과 보기', en: 'View result' }), run: () => showOutput(hash) } }) }
    else if (resultHash !== hash) await showOutput(hash)
  } else if (job.status === 'failed' && viewMode !== 'output') report(t({ ko: '영상을 만들지 못했어', en: 'Could not render the video' }), { tone: 'error', key: 'render', action: { label: t({ ko: '이유 보기', en: 'See why' }), run: () => switchMode('output') } })
}

// ---------- Player: the live preview while editing, the output on the result screen ----------
const outputLength = () => Number.isFinite($('output').duration) && $('output').duration > 0 ? $('output').duration : Number($('duration').value) || 1
function playerState() {
  const video = $('output')
  if (viewMode === 'output') return { time: loadedHash ? video.currentTime : 0, duration: outputLength(), playing: !video.paused && !video.ended, muted: video.muted }
  return { time: live?.state.time ?? 0, duration: live?.state.duration || Number($('duration').value) || 0, playing: live?.state.playing ?? false, muted: live?.state.muted ?? false }
}
function togglePlay() {
  const video = $('output')
  if (viewMode !== 'output') live?.toggle()
  else if (loadedHash) { if (video.paused) void video.play().catch(error); else video.pause() }
}
function seek(time) { if (viewMode === 'output') { if (loadedHash) $('output').currentTime = Math.max(0, Math.min(time, outputLength())) } else live?.seek(time) }
function toggleMute() { if (viewMode === 'output') $('output').muted = !$('output').muted; else live?.mute(!live.state.muted) }
/** Redraws the in-browser preview from the current draft; true when what it shows will change. */
function showLive(wait) {
  if (!live || starting) return false
  const [width, height] = size()
  return live.show({ html: $('html').value, files: previewFiles(project.assets, missing), width, height, duration: Number($('duration').value) }, wait)
}
/** Swaps an icon only when it changes: replacing the one under a pressed pointer would lose the click. */
function setIcon(id, name, label) {
  const node = $(id)
  if (node.dataset.icon === name) return
  node.dataset.icon = name; node.replaceChildren(svg(name)); node.dataset.tip = label; node.removeAttribute('title'); node.setAttribute('aria-label', label)
}
function drawTransport() {
  const { time, duration, playing, muted } = playerState()
  $('scrub').max = String(duration || 1)
  if (!scrubbing) $('scrub').value = String(time)
  const text = `${clock(time)} / ${clock(duration)}`
  if ($('clock').textContent !== text) $('clock').textContent = text
  setIcon('play', playing ? 'pause' : 'play', playing ? t({ ko: '일시정지 (Space)', en: 'Pause (Space)' }) : t({ ko: '재생 (Space)', en: 'Play (Space)' })); setIcon('mute', muted ? 'volume-x' : 'volume', muted ? t({ ko: '소리 켜기', en: 'Unmute' }) : t({ ko: '소리 끄기', en: 'Mute' }))
  if (viewMode === 'live' && !starting) drawPlayhead()
}
function followOutput() { drawTransport(); if (viewMode === 'output' && !$('output').paused) requestAnimationFrame(followOutput) }
function setMode(mode) {
  viewMode = live ? mode : 'output'
  const output = viewMode === 'output'
  if (output) live?.pause(); else $('output').pause()
  $('live').hidden = output; $('mark-form').hidden = true; tall(false)
  drawScreen(); drawResultTools(); drawMarkers(); drawScope(); drawTransport(); drawNote()
}
function switchMode(mode) {
  setMode(mode)
  if (viewMode !== 'output') return
  loadReasons(); drawHistory()
  if (resultHash && resultHash !== loadedHash) void showOutput(resultHash).catch(error); else if (!loadedHash) showLatest()
  void loadHistory().catch(error) // the AI or another window may have rendered since
}
async function previewStatus(status, e) {
  // One lost original fails the whole preview: find it, leave it out and show the rest.
  if (status === 'failed' && project.assets.length > missing.size) {
    const found = missing.size, { lost } = await api.server({ op: 'lost', assets: project.assets.map(({ id, reference }) => ({ id, reference })) }).catch(() => ({ lost: [] }))
    for (const id of lost) missing.add(id)
    if (missing.size > found) { redraw(); showLive(0); return }
  }
  liveStatus = status; liveError = e; drawNote()
}
/** What the player says in place of a picture; null while there is one. */
function playerNote() {
  if (viewMode === 'output') {
    if (!live && !outputHistory.length) return { key: 'old', icon: 'alert', text: t({ ko: '앱을 업데이트하면 미리보기가 나와', en: 'Update the app to see a preview' }) }
    if (loadedHash === resultHash && loadedHash) return null
    if (jobRunning && !loadedHash && outputState !== 'loading') return { key: 'job', progress: true, action: [t({ ko: '출력 취소', en: 'Cancel render' }), cancelRender] }
    if (outputState === 'loading') return { key: 'loading', spinner: true }
    if (outputState === 'gone') return { key: 'gone', icon: 'trash', text: t({ ko: '라이브러리에서 지워진 영상이야', en: 'This video was deleted from Library' }), action: [t({ ko: '다시 출력', en: 'Render again' }), () => render(!!outputHistory.find(item => item.compositeHash === resultHash)?.preview, true)] }
    if (outputState === 'failed') return { key: 'failed', icon: 'alert', text: t({ ko: '영상을 열지 못했어', en: 'Could not open the video' }), action: [t({ ko: '다시 시도', en: 'Try again' }), () => showOutput(resultHash)] }
    return outputHistory[0]?.status === 'failed' ? { key: 'unmade', icon: 'alert', text: t({ ko: '출력하지 못했어', en: 'Could not render' }) } : { key: 'none', icon: 'film', text: t({ ko: '아직 출력이 없어', en: 'Nothing rendered yet' }) }
  }
  if (liveStatus === 'failed') return { key: `fail:${reason(liveError)}`, icon: 'alert', text: t({ ko: `미리보기를 열지 못했어. ${reason(liveError)}`, en: `Could not open the preview. ${reason(liveError)}` }), action: [t({ ko: '다시 시도', en: 'Try again' }), () => { liveStatus = 'loading'; drawNote(); showLive(0) }] }
  if (liveStatus === 'silent') return { key: 'silent', icon: 'alert', text: t({ ko: 'HTML 오류로 재생할 수 없어', en: 'An error in the HTML stops the preview' }), action: [t({ ko: 'HTML 보기', en: 'Show HTML' }), () => openPanel('html')] }
  if (composed() && !project.assets.length && scenes().every(scene => scene.asset === null && !scene.caption)) return { key: 'empty', icon: 'image', text: '', action: [t({ ko: '소재 담기', en: 'Add assets' }), openSources] }
  if (!$('html').value.trim()) return { key: 'blank', icon: 'code', text: t({ ko: 'HTML이 비어 있어', en: 'The HTML is empty' }) }
  return liveStatus === 'loading' ? { key: 'loading', spinner: true } : liveStatus === 'updating' ? { key: 'updating', spinner: true, corner: true } : null
}
function drawNote() {
  const note = starting ? null : playerNote(), box = $('viewer-note')
  $('output').hidden = viewMode !== 'output' || !!note
  if (note?.progress && noteKey === 'job') drawNoteProgress()
  if ((note?.key ?? '') === noteKey) return
  noteKey = note?.key ?? ''; box.hidden = !note; box.replaceChildren()
  if (!note) return
  box.classList.toggle('corner', !!note.corner)
  if (note.spinner) box.append(el('span', 'conai-spinner'))
  if (note.icon) box.append(svg(note.icon))
  if (note.progress) { box.append(el('strong', 'note-percent'), el('progress')); box.lastChild.max = 100; drawNoteProgress() }
  if (note.text) box.append(el('span', '', note.text))
  if (note.action) { const act = button(note.action[0], () => busy(act, async () => note.action[1]())); box.append(act) }
}
function drawNoteProgress() {
  const bar = $('viewer-note').querySelector('progress')
  $('viewer-note').querySelector('strong').textContent = jobPercent ? t({ ko: `출력 중 ${jobPercent}%`, en: `Rendering ${jobPercent}%` }) : t({ ko: '출력 준비 중', en: 'Preparing render' })
  if (jobPercent) bar.value = jobPercent; else bar.removeAttribute('value')
}
function openSources() { document.body.dataset.assets = 'open'; drawRail(); if (wide.matches) $('query').focus(); else openPanel('sources') }

// ---------- Marks on an output ----------
function sceneAt(time) {
  let start = 0
  const list = project.scenes ?? []
  for (let i = 0; i < list.length; i++) { start += list[i].seconds; if (time < start) return i + 1 }
  return list.length || null
}
function drawMarkers() {
  $('markers').hidden = !markers.length; $('marker-count').textContent = markers.length || ''
  sync($('marker-list'), markers, marker => String(marker.id), marker => {
    const row = el('div', 'conai-list-row sm marker'), open = button('', () => seek(marker.time), 'marker-open')
    open.append(el('span', 'pin'), el('span', 'conai-row-main')); open.lastChild.append(el('span', 'conai-row-title', marker.note || t({ ko: '메모 없음', en: 'No note' })), el('small', 'conai-row-meta', `${clock(marker.time)}${marker.scene ? t({ ko: ` · 장면 ${marker.scene}`, en: ` · Scene ${marker.scene}` }) : ''}`))
    row.append(open, iconButton('x', t({ ko: '표시 지우기', en: 'Delete mark' }), () => removeMarker(marker.id), 'sm')); return row
  }, (row, marker, index) => { row.querySelector('.pin').textContent = String(index + 1) })
  sync($('pins'), viewMode === 'output' && loadedHash ? markers : [], marker => String(marker.id), marker => button('', () => seek(marker.time), 'pin'), (pin, marker, index) => {
    pin.textContent = String(index + 1); pin.dataset.tip = `${clock(marker.time)}${marker.note ? ` · ${marker.note}` : ''}`; pin.setAttribute('aria-label', t({ ko: `표시 ${index + 1}, ${pin.dataset.tip}`, en: `Mark ${index + 1}, ${pin.dataset.tip}` })); pin.style.setProperty('--at', String(marker.time / outputLength()))
  })
  $('brief').placeholder = viewMode === 'output' && markers.length ? t({ ko: '표시한 곳 고쳐줘', en: 'Fix the marked moments' }) : t({ ko: '어떻게 고칠까?', en: 'What should change?' })
}
function removeMarker(id) {
  markers = markers.filter(marker => marker.id !== id); markerSel.delete(id)
  if (!markerSel.size && scope.kind === 'markers') scope = { kind: 'all' }
  drawMarkers(); drawScope()
}
function openMark() {
  markTime = $('output').currentTime || 0; $('output').pause()
  $('mark-time').textContent = clock(markTime); $('mark-form').hidden = false; $('mark-note').value = ''; $('mark-note').focus()
}
function addMarker(note) {
  const marker = { id: ++markerSeq, time: Math.round(markTime * 10) / 10, scene: sceneAt(markTime), note: note.trim() }
  markers.push(marker); markers.sort((a, b) => a.time - b.time); markerSel.add(marker.id); scope = { kind: 'markers' }
  $('mark-form').hidden = true; drawMarkers(); drawScope(); $('mark').focus()
}

// ---------- Renderer ----------
async function refreshRenderer() {
  clearTimeout(rendererTimer)
  const before = renderer
  renderer = await api.server({ op: 'status' })
  if (before?.install?.status === 'running' && renderer.install?.status === 'completed') report(t({ ko: '렌더러를 설치했어', en: 'Renderer installed' }))
  drawRenderer(); publish()
  if (renderer.install?.status === 'running' && !document.hidden) rendererTimer = setTimeout(() => refreshRenderer().catch(error), 2000)
}
function check(id, state, note) {
  const node = $(`check-${id}`); node.className = `st ${state}`; node.replaceChildren(...state === 'run' ? [] : [svg(state === 'ok' ? 'check' : 'x')])
  $(`check-${id}-note`).textContent = note; $(`check-${id}-note`).title = note
}
function openRenderer() {
  if (!$('renderer-dialog').open) $('renderer-dialog').showModal()
  if (renderer) drawRenderer()
  void refreshRenderer().catch(error)
}
/** The header speaks of the renderer only when an output would fail. */
function drawRendererBadge() {
  const node = $('renderer')
  node.hidden = !renderer || renderer.ready || starting
  node.textContent = renderer?.install?.status === 'running' ? t({ ko: '렌더러 설치 중', en: 'Installing renderer' }) : t({ ko: '출력 준비 필요', en: 'Renderer needed' })
}
function drawRenderer() {
  drawRendererBadge()
  if (!$('renderer-dialog').open) return
  const r = renderer, install = r.install ?? { status: 'idle', log: [] }, running = install.status === 'running', browser = r.browser ?? { ok: false }, pack = r.package ?? { ok: false }
  $('renderer-title').textContent = r.ready ? t({ ko: '출력 준비 끝', en: 'Ready to render' }) : running ? t({ ko: '렌더러 설치 중', en: 'Installing renderer' }) : t({ ko: '출력 준비', en: 'Renderer setup' })
  check('browser', browser.ok ? 'ok' : 'no', browser.ok ? browser.path : t({ ko: '없음', en: 'Not found' }))
  check('package', pack.ok ? 'ok' : running ? 'run' : 'no', pack.ok ? `HyperFrames ${pack.version}` : running ? t({ ko: '내려받는 중', en: 'Downloading' }) : t({ ko: '없음 · 설치에 몇 분 걸려', en: 'Missing · Installs in a few minutes' }))
  const hint = !browser.ok ? t({ ko: 'Docker라면 CoNAI 이미지를 새로 빌드해줘. 직접 실행 중이면 Chrome이나 Edge를 설치하거나 PUPPETEER_EXECUTABLE_PATH에 경로를 적어줘.', en: 'With Docker, build a new CoNAI image. Otherwise install Chrome or Edge, or set its path in PUPPETEER_EXECUTABLE_PATH.' }) : !r.ready && !r.canInstall ? t({ ko: '렌더러는 관리자만 설치할 수 있어.', en: 'Only an administrator can install the renderer.' }) : ''
  $('renderer-hint').hidden = !hint; $('renderer-hint').textContent = hint
  const log = running ? install.log.join('\n') : ['failed', 'cancelled'].includes(install.status) ? install.error : ''
  $('renderer-log').textContent = log ?? ''; $('renderer-log').hidden = !log
  $('install').hidden = pack.ok || running || !r.canInstall
  $('install-cancel').hidden = !running || !r.canInstall
  $('renderer-recheck').hidden = running
}

// ---------- AI: scope, mentions, the conversation and its changes ----------
function scopeInfo() {
  if (scope.kind === 'scene' && scenes()[activeScene]) return { kind: 'scene', index: activeScene, label: t({ ko: `장면 ${activeScene + 1}만`, en: `Scene ${activeScene + 1} only` }) }
  if (scope.kind === 'markers') {
    const chosen = markers.map((marker, index) => ({ ...marker, n: index + 1 })).filter(marker => markerSel.has(marker.id))
    if (chosen.length) return { kind: 'markers', markers: chosen, label: t({ ko: `표시 ${chosen.map(marker => marker.n).join('·')}`, en: `${chosen.length > 1 ? 'Marks' : 'Mark'} ${chosen.map(marker => marker.n).join(', ')}` }) }
  }
  return { kind: 'all', label: t({ ko: '영상 전체', en: 'Whole video' }) }
}
function drawScope() {
  const info = scopeInfo(), box = $('scope-chips')
  const chips = [{ key: 'all', label: t({ ko: '영상 전체', en: 'Whole video' }), on: info.kind === 'all', run: () => { scope = { kind: 'all' }; markerSel.clear() } }]
  if (scenes()[activeScene]) chips.push({ key: 'scene', label: t({ ko: `장면 ${activeScene + 1}만`, en: `Scene ${activeScene + 1} only` }), on: info.kind === 'scene', run: () => { scope = { kind: 'scene' }; markerSel.clear() } })
  markers.forEach((marker, index) => chips.push({ key: `mark-${marker.id}`, label: t({ ko: `표시 ${index + 1}`, en: `Mark ${index + 1}` }), on: info.kind === 'markers' && markerSel.has(marker.id), run: () => {
    // Choosing a mark while another scope is active starts a new choice; the old marks are not carried along.
    if (scope.kind !== 'markers') markerSel.clear()
    if (markerSel.has(marker.id)) markerSel.delete(marker.id); else markerSel.add(marker.id)
    scope = markerSel.size ? { kind: 'markers' } : { kind: 'all' }
  } }))
  sync(box, chips, chip => chip.key, () => button('', () => {}, 'conai-chip'), (node, chip) => { node.textContent = chip.label; press(node, chip.on); node.onclick = () => { chip.run(); drawScope() } })
}
const MENTION = /[@＠]/
/** A request's ＠names as small source chips. */
function withRefs(text) {
  const names = project.assets.map(asset => assetName(project.assets, asset)).sort((a, b) => b.length - a.length)
  if (!names.length || !MENTION.test(text)) return [document.createTextNode(text)]
  const pattern = new RegExp(`[@＠](${names.map(escapeRegExp).join('|')})`, 'g'), nodes = []
  let last = 0
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) nodes.push(document.createTextNode(text.slice(last, match.index)))
    const asset = project.assets.find(other => assetName(project.assets, other) === match[1]), chip = el('span', 'ref')
    if (isVisual(asset)) thumbs.into(chip, refKey(asset.reference))
    chip.append(document.createTextNode(match[1])); nodes.push(chip); last = match.index + match[0].length
  }
  if (last < text.length) nodes.push(document.createTextNode(text.slice(last)))
  return nodes
}
function openMention() {
  openMenu($('mention'), project.assets.length ? project.assets.map(asset => ({
    label: assetName(project.assets, asset), hint: kindLabel(asset), icon: isVisual(asset) ? `<img class="mention-cover" alt="" src="${thumbs.address(refKey(asset.reference))}">` : icon('music'), run: () => insertMention(assetName(project.assets, asset)),
  })) : [{ heading: t({ ko: '고른 소재 없음', en: 'No assets yet' }) }], { label: t({ ko: '소재 넣기', en: 'Insert asset' }) })
}
function insertMention(name) {
  const box = $('brief'), start = box.selectionStart ?? box.value.length, end = box.selectionEnd ?? start
  box.setRangeText(`@${name} `, start, end, 'end'); box.focus()
}
const elapsed = since => { const seconds = Math.floor((Date.now() - since) / 1000); return seconds < 60 ? t({ ko: `${seconds}초`, en: `${seconds}s` }) : t({ ko: `${Math.floor(seconds / 60)}분 ${seconds % 60}초`, en: `${Math.floor(seconds / 60)}m ${seconds % 60}s` }) }
function drawChat() {
  const box = $('chat'), profileName = $('profile').selectedOptions?.[0]?.textContent || 'AI'
  box.replaceChildren()
  if (!chat.length) { const note = el('div', 'conai-empty', t({ ko: '아직 대화가 없어', en: 'No conversation yet' })); note.prepend(svg('chat')); box.append(note) }
  for (const message of chat) {
    const node = el('div', `msg ${message.who}${message.error ? ' error' : ''}`), text = el('p')
    node.append(el('div', 'who', message.who === 'me' ? message.scope : profileName))
    text.append(...(message.who === 'me' ? withRefs(message.text) : [document.createTextNode(message.text)])); node.append(text)
    if (message.since) { text.prepend(el('span', 'conai-spinner')); text.append(el('span', 'elapsed', ` · ${elapsed(message.since)}`)) }
    if (message.changes?.length) {
      const list = el('ul', 'changes')
      for (const change of message.changes) { const row = el('li'); row.append(el('span', '', change.text)); if (change.note) row.append(el('em', '', change.note)); list.append(row) }
      node.append(list)
    } else if (message.changes) node.append(el('p', 'msg-note', t({ ko: '바뀐 내용이 없어. AI 프로필의 도구 설정에서 HyperFrames 저장이 켜져 있는지 확인해줘.', en: 'Nothing changed. Check that the HyperFrames save tool is on in the AI profile.' })))
    const here = saved?.fileId === message.fileId
    if (message.waiting) node.append(el('p', 'msg-note', here ? t({ ko: '그 사이 네가 고친 게 있어서 아직 안 열었어.', en: 'You made edits in the meantime, so it is not opened yet.' }) : t({ ko: 'AI는 원래 프로젝트에서 작업했어. 지금은 복사본이 열려 있어.', en: 'The AI worked on the original project. A copy is open now.' })))
    const actions = el('div', 'msg-actions')
    if (message.waiting) {
      const open = button(t({ ko: 'AI 결과 열기', en: 'Open AI result' }), () => busy(open, () => openAiResult(message))); actions.append(open)
      if (here) { const copy = button(t({ ko: '내 편집 복사본 저장', en: 'Save a copy' }), () => busy(copy, () => saveProject(true)), 'ghost'); actions.append(copy) }
    }
    if (here && message.changes?.length && message.before) actions.append(message.reverted ? el('span', 'muted', t({ ko: '되돌렸어', en: 'Undone' })) : button(t({ ko: '되돌리기', en: 'Undo' }), () => revertAi(message)))
    if (message.threadId && api.supports('navigation.chat')) actions.append(iconButton('chat', t({ ko: '작업 대화 열기', en: 'Open the chat' }), () => api.navigation.openChat(message.threadId)))
    if (actions.children.length) node.append(actions)
    box.append(node)
  }
  box.scrollTop = box.scrollHeight
}
/** Puts the draft back as it was before the run; the replaced draft stays undoable and the saved project is untouched until the next save. */
async function revertAi(message) {
  noRecovery()
  if (snapshot() !== message.after && !await api.ui.confirm({ title: t({ ko: 'AI가 고치기 전으로 되돌릴까?', en: 'Undo what the AI changed?' }), description: t({ ko: '그 뒤에 네가 고친 것도 함께 되돌아가.', en: 'Edits you made after it are undone too.' }), confirmLabel: t({ ko: '되돌리기', en: 'Undo' }) })) return
  pushUndo(); restoreSnapshot(message.before); message.reverted = true; drawChat()
}
function setAiBusy(on) {
  aiBusy = on; $('ai-cancel').hidden = !on; $('ai-cancel').removeAttribute('aria-busy'); $('ai').hidden = on
  if (on) document.body.dataset.ai = 'running'; else delete document.body.dataset.ai
}
/** Opens what a run saved. A copy saved during the run is another project by now, which is left like any other. */
async function openAiResult(reply) {
  const other = saved?.fileId !== reply.fileId
  if (other && !await leaveDraft()) return
  const epoch = changed, file = saved?.fileId, loaded = await api.server({ op: 'read', fileId: reply.fileId }), before = JSON.parse(reply.before)
  // Edits typed while it was read stay, and the result waits.
  if (epoch !== changed || saved?.fileId !== file) { reply.waiting = true; drawChat(); return }
  // Compared as the AI saved it: opening the project would invent scenes for a save that has none.
  const after = JSON.parse(JSON.stringify(loaded.project))
  applyLoaded(loaded, !other, true); setMode('live'); await storeDraft()
  reply.waiting = false; reply.changes = summarize(before, after); reply.after = snapshot(); drawChat(); report('', { key: 'ai' })
  void loadHistory().catch(error) // the run may have rendered too
}
/** An untitled project takes its name from the brief, with a number when another project has it: "겨울 여행 (2)". */
async function nameFrom(brief) {
  const base = titleFrom(brief)
  if (!base) return
  // shortcut: compares the 20 newest projects of that name; an older one with the same name only shares it in the list
  const taken = new Set((await api.server({ op: 'list', query: base, stage: 'all', offset: 0 })).items.map(item => item.title))
  let title = base
  for (let n = 2; taken.has(title); n++) title = `${base} (${n})`
  $('title').value = title
}
/** Sends the text of a box (the start screen's or the AI panel's) to the chosen profile. The box empties only once the run started. */
async function createWithAi(box = $('brief')) {
  if (aiBusy) throw new Error(t({ ko: 'AI 작업이 진행 중이야.', en: 'The AI is still working.' }))
  const profileId = Number($('profile').value), brief = box.value.trim() || (viewMode === 'output' && scopeInfo().kind === 'markers' ? t({ ko: '표시한 곳을 고쳐줘', en: 'Fix the marked moments' }) : '')
  if (!profileId) throw new Error(t({ ko: 'AI 프로필이 없어. 채팅에서 프로필을 먼저 만들어줘.', en: 'There is no AI profile. Create one in Chat first.' }))
  if (!brief) { box.focus(); return }
  setAiBusy(true); aiStopping = false
  let reply = null
  try {
    const untitled = !saved && DEFAULT_TITLES.includes($('title').value) ? $('title').value : null
    if (untitled) await nameFrom(brief)
    if ((dirty() || !saved) && !await save()) { if (untitled) $('title').value = untitled; return }
    const epoch = changed, { fileId } = saved, before = snapshot(), info = scopeInfo()
    const message = aiMessage({ brief, scope: info, assets: project.assets, scenes: scenes(), fileId, revision: saved.revision })
    aiJob = (await api.llm.start({ requestId: uuid(), profileId, mode: 'profile', message })).jobId
    reply = { who: 'ai', text: t({ ko: '영상을 고치는 중', en: 'Editing the video' }), since: Date.now(), before, fileId }
    chat.push({ who: 'me', scope: info.label, text: brief }, reply); box.value = ''
    if (viewMode === 'output') setMode('live')
    openPanel('ai'); endStart(); drawChat()
    // 멈추기 pressed while the run was still starting had no job to cancel; it stops the run as soon as there is one.
    if (aiStopping) await api.llm.cancel(aiJob)
    // The run has no plugin deadline; one SDK wait ends within ten minutes, so wait again until the job finishes or is cancelled.
    let done = null
    while (!done) done = await api.llm.wait(aiJob).catch(e => { if (e?.name === 'TimeoutError') return null; throw e })
    if (done.status !== 'completed') throw new Error(done.error || t({ ko: 'AI 작업이 끝나지 않았어.', en: 'The AI run did not finish.' }))
    reply.text = done.result?.text || t({ ko: '작업 대화에서 결과를 확인해줘.', en: 'See the chat for the result.' }); reply.threadId = done.result?.profileRun?.threadId ?? null
    if (dirty() || epoch !== changed || saved?.fileId !== fileId) reply.waiting = true
    else await openAiResult(reply)
    if (panel !== 'ai' || viewMode === 'output') report(reply.waiting ? t({ ko: 'AI 결과가 따로 있어', en: 'The AI result is waiting' }) : t({ ko: 'AI가 영상을 고쳤어', en: 'The AI edited the video' }), { key: 'ai', action: { label: t({ ko: '보기', en: 'View' }), run: () => { if (viewMode === 'output') setMode('live'); openPanel('ai') } } })
  } catch (e) {
    if (!reply) throw e
    reply.text = aiStopping ? t({ ko: '멈췄어', en: 'Stopped' }) : reason(e); reply.error = !aiStopping
    if (!box.value.trim()) $('brief').value = brief
  } finally {
    aiJob = null; if (reply) delete reply.since
    setAiBusy(false); if (reply && !(panel === 'ai' && viewMode === 'live')) document.body.dataset.ai = 'done'
    drawChat()
  }
}

// ---------- The page assistant ----------
function editDetails({ title, stage }) {
  noRecovery()
  if (title !== undefined) {
    if (typeof title !== 'string' || !title.trim() || title.length > 100) throw new Error('제목은 1~100자로 입력해줘.')
    $('title').value = title
  }
  if (stage !== undefined) {
    if (!Object.hasOwn(stages, stage)) throw new Error('프로젝트 상태를 확인해줘.')
    $('stage').value = stage
  }
  edit('details')
}
/** The page assistant's scene edit: the same fields and rebuild rules as the edit panel. Scenes are numbered from 1. */
function editScene({ index, seconds, caption, motion, transition, captionPosition }) {
  noRecovery()
  const list = scenes(), scene = list[index - 1]
  if (!scene) throw new Error(list.length ? `장면 ${index}번이 없어. 장면은 1~${list.length}번이야.` : '장면이 없어.')
  if (seconds !== undefined && !(seconds >= 0.5 && seconds <= 60)) throw new Error('장면 길이는 0.5~60초로 정해줘.')
  if (caption !== undefined && (typeof caption !== 'string' || caption.length > 200)) throw new Error('자막은 200자까지 쓸 수 있어.')
  if (motion !== undefined && !MOTIONS.includes(motion)) throw new Error(`움직임은 ${MOTIONS.join(', ')} 중에서 골라줘.`)
  if (transition !== undefined && !(transition >= 0 && transition <= 2)) throw new Error('전환은 0~2초로 정해줘.')
  if (captionPosition !== undefined && !CAPTION_POSITIONS.includes(captionPosition)) throw new Error(`자막 위치는 ${CAPTION_POSITIONS.join(', ')} 중에서 골라줘.`)
  changeScenes(() => {
    if (seconds !== undefined) scene.seconds = Math.round(seconds * 10) / 10
    if (caption !== undefined) scene.caption = caption
    if (motion !== undefined) setOptional(scene, 'motion', motion, MOTIONS[0])
    if (transition !== undefined) setOptional(scene, 'transition', Math.round(transition * 10) / 10, 0)
    if (captionPosition !== undefined) setOptional(scene, 'captionPosition', captionPosition, CAPTION_POSITIONS[0])
    activeScene = index - 1; replacing = null
  })
  showScene(index - 1)
}
function setOptional(scene, key, value, fallback) { if (value === fallback) delete scene[key]; else scene[key] = value }
/** The page assistant's style edit: caption size/colour, music volume, size, frame rate and (for hand-written html) the length. */
function editStyle({ captionSize, accent, musicVolume, size: sizeText, fps, duration }) {
  noRecovery()
  if (captionSize !== undefined && !(captionSize >= 3 && captionSize <= 25)) throw new Error('자막 크기는 3~25 사이로 정해줘.')
  if (accent !== undefined && accent !== '' && !/^#[0-9a-f]{6}$/i.test(accent)) throw new Error('자막 색은 #rrggbb 형식으로 써줘.')
  if (musicVolume !== undefined && !(musicVolume >= 0 && musicVolume <= 1)) throw new Error('음악 볼륨은 0~1 사이로 정해줘.')
  if (fps !== undefined && ![24, 30].includes(fps)) throw new Error('프레임은 24 또는 30이야.')
  if (duration !== undefined && (!(duration >= 1 && duration <= 120) || composed())) throw new Error(composed() ? '장면으로 만든 영상은 장면 길이의 합이 영상 길이야.' : '영상 길이는 1~120초로 정해줘.')
  let sized = null
  if (sizeText !== undefined) {
    const [width, height] = String(sizeText).split('x').map(Number)
    if (!(width >= 64 && height >= 64 && width <= 1920 && height <= 1920 && width % 2 === 0 && height % 2 === 0 && width * height <= 1920 * 1080)) throw new Error('화면 크기는 64~1920 사이 짝수, 1920×1080 이하로 정해줘.')
    ensureSizeOption(width, height); sized = `${width}x${height}`
  }
  // One call is one undo step, however many fields it sets.
  oneStep(() => {
    if (sized) { $('size').value = sized; applySize() }
    if (fps !== undefined) { $('fps').value = String(fps); edit('fps') }
    if (duration !== undefined) { $('duration').value = String(duration); edit('duration') }
    if (captionSize !== undefined || accent !== undefined || musicVolume !== undefined) changeStyle(style => {
      if (captionSize !== undefined) style.captionSize = captionSize
      if (accent !== undefined) { if (accent) style.accent = accent.toLowerCase(); else delete style.accent }
      if (musicVolume !== undefined) style.musicVolume = musicVolume
    })
  })
}
function nameSource({ source, label }) {
  noRecovery()
  const asset = project.assets.find(other => other.id === source || assetName(project.assets, other) === source)
  if (!asset) throw new Error('그런 소재가 없어. 소재 ID나 이름을 확인해줘.')
  renameSource(asset.id, label)
}
async function restoreDraft() {
  if (!recoverable) return
  if (dirty() || saveRunning || pending.size || aiBusy) throw new Error(t({ ko: '현재 작업을 먼저 마쳐줘.', en: 'Finish the current work first.' }))
  const draft = recoverable
  if (!draft.project || draft.project.format !== 'conai.hyperframes.v1' || typeof draft.project.html !== 'string' || !Array.isArray(draft.project.assets)
    || (draft.saved && (!/^[a-f0-9]{32}$/.test(draft.saved.fileId) || !/^[a-f0-9]{64}$/.test(draft.saved.revision)))) throw new Error(t({ ko: '임시 초안 형식을 확인할 수 없어.', en: 'The unsaved draft cannot be read.' }))
  resetVideo(); project = draft.project; saved = draft.saved ?? null; recoverable = null; changed++; savedChange = changed - 1; savedSnap = ''
  $('recovery').hidden = true; endStart(); updateForm(); rebase(); drawIdentity()
  void loadHistory().catch(error)
}
/** An edit asked for from the start screen shows its result in the editor. */
const inEditor = action => args => { noRecovery(); endStart(); return action(args) }
const recoveryFree = action => args => { noRecovery(); return action(args) }

// ---------- Wiring ----------
api = await connectPlugin({
  'hyperframes.search': args => { setSearch({ kind: args.kind === 'files' || args.kind === 'meaning' ? args.kind : 'library', media: ['image', 'video'].includes(args.kind) ? args.kind : 'all', query: args.query ?? '' }); return runSearch(false, args.page) },
  'hyperframes.add_library': recoveryFree(args => addAsset({ source: 'library', compositeHash: args.hash })),
  'hyperframes.add_file': recoveryFree(args => addAsset({ source: 'files', fileId: args.fileId })),
  'hyperframes.open': args => openProject(args.fileId),
  'hyperframes.replace_html': inEditor(({ before, after }) => { if (!before || $('html').value.split(before).length !== 2) throw new Error('문구가 정확히 한 곳에 일치해야 해.'); $('html').value = $('html').value.replace(before, () => after); redraw(); edit() }),
  'hyperframes.save': inEditor(() => saveProject()), 'hyperframes.render': inEditor(args => render(args.preview)), 'hyperframes.refresh': refreshJob,
  // Only the page right after the listed ones joins them; another search or place starts a new list.
  'hyperframes.projects': ({ query = '', stage = 'active', offset = 0 }) => {
    const next = query === $('project-query').value && stage === projectStage() && offset === projectNext
    $('project-query').value = query; setStage(stage)
    return projects(offset, next)
  },
  'hyperframes.details': inEditor(editDetails), 'hyperframes.copy': inEditor(() => saveProject(true)), 'hyperframes.restore_draft': restoreDraft,
  'hyperframes.history': () => loadHistory(),
  'hyperframes.new': () => { if (dirty()) throw new Error('현재 초안을 먼저 저장해줘.'); noRecovery(); return newProject() },
  'hyperframes.scene': inEditor(editScene), 'hyperframes.style': inEditor(editStyle),
  'hyperframes.control': inEditor(({ id, value, enabled, color }) => {
    const type = project.controls?.find(control => control.id === id)?.type
    setControl(id, type === 'toggle' ? enabled : type === 'color' ? color : value)
  }),
  'hyperframes.name_source': nameSource, 'hyperframes.undo': undo,
})
queueBridge(api)
const ask = api.server
api.server = body => ask({ ...body, language: LANGUAGE }) // the server module answers in the page's language
thumbs = thumbnails(api)
grid = masonry($('search-results'), { columnWidth: width => width < 420 ? 130 : 145 })
libraryMore = endless($('more-results'), () => runSearch(true))
projectMore = endless($('project-more'), () => projectNext !== null ? projects(projectNext) : undefined)
if (api.supports('preview')) live = livePreview(api, $('live'), { onState: () => { if (viewMode === 'live') drawTransport() }, onStatus: (status, e) => { void previewStatus(status, e) } })
$('scenes').append(Object.assign(el('div', 'clips'), { id: 'clips' }), Object.assign(iconButton('plus', t({ ko: '빈 장면 추가', en: 'Add empty scene' }), () => addScene(), 'add'), { id: 'add-scene' }), Object.assign(el('div', 'playhead'), { id: 'playhead' }))
$('add-scene').ondragover = event => { if (dragged?.box === $('clips')) event.preventDefault() }
$('add-scene').ondrop = event => { if (dragged?.box === $('clips')) { event.preventDefault(); moveScene(dragged.from, scenes().length - 1) } }
for (const name of ['wheel', 'pointerdown']) $('scenes').addEventListener(name, () => { trackTouched = Date.now() }, { passive: true })
on('whole', () => selectScene(null))
$('viewer').addEventListener('click', event => { if (!event.target.closest('button')) togglePlay() })
on('play', togglePlay); on('mute', toggleMute); on('expand', () => tall(!document.body.classList.contains('tall')))
$('fullscreen').hidden = !document.fullscreenEnabled
on('fullscreen', () => $('output').requestFullscreen()); $('output').addEventListener('fullscreenchange', () => { $('output').controls = document.fullscreenElement === $('output') })
$('scrub').addEventListener('input', () => { scrubbing = true; seek(Number($('scrub').value)) })
$('scrub').addEventListener('change', () => { scrubbing = false })
for (const name of ['play', 'pause', 'ended', 'seeked', 'timeupdate', 'volumechange']) $('output').addEventListener(name, drawTransport)
$('output').addEventListener('play', followOutput)
$('output').addEventListener('loadedmetadata', () => { drawTransport(); drawMarkers() })
$('output').addEventListener('error', () => { if (loadedHash && Date.now() - lastMediaRefresh > 30000) void showOutput(loadedHash).catch(error) })
for (const tab of document.querySelectorAll('[data-view]')) tab.onclick = () => switchMode(tab.dataset.view)
for (const tab of document.querySelectorAll('[role=tab][data-panel]')) tab.onclick = () => { if (viewMode === 'output') setMode('live'); openPanel(tab.dataset.panel); if (tab.dataset.panel === 'ai') $('chat').scrollTop = $('chat').scrollHeight }
on('html-open', () => openPanel(panel === 'html' ? 'adjust' : 'html')); on('html-close', () => openPanel('adjust'))
recovery = draftRecovery(api.storage, (text, isError) => {
  // Routine "kept a copy" notes ride on the save badge; a stopped recovery copy needs a notice.
  if (isError) report(text, { tone: 'error', key: 'recovery' }); draftNote = isError ? t({ ko: '임시 보관이 꺼졌어. 저장해줘.', en: 'Draft recovery is off. Save your work.' }) : text ? t({ ko: '임시 보관됨', en: 'Draft kept' }) : ''; drawSaveState()
})
for (const id of ['title', 'stage']) $(id).addEventListener('input', () => edit(id))
$('title').addEventListener('keydown', event => { if (event.key === 'Enter') $('title').blur() })
$('duration').addEventListener('input', () => { edit('duration'); drawScenes(); drawTransport() })
$('html').addEventListener('input', () => { readHtmlSize(); edit('html'); redraw() })
$('fps').addEventListener('change', () => edit('fps'))
function applySize() { const automatic = composed(shownSize); shownSize = size(); drawAspect(); changeScenes(() => {}, automatic) }
$('size').addEventListener('change', applySize)
for (const choice of document.querySelectorAll('.aspect button')) choice.onclick = () => { $('size').value = choice.dataset.size; applySize() }
// Scene fields. composed() is read before the change so a storyboard that built the html keeps rebuilding it.
const withScene = (group, change) => { const scene = scenes()[activeScene]; if (scene) changeScenes(() => change(scene), composed(), `${group}:${activeScene}`) }
const setSeconds = value => { if (value >= 0.5 && value <= 60) withScene('seconds', scene => { scene.seconds = Math.round(value * 10) / 10 }) }
$('scene-seconds').addEventListener('input', () => setSeconds(Number($('scene-seconds').value)))
$('scene-seconds-text').addEventListener('change', () => { setSeconds(Math.min(60, Math.max(0.5, Number($('scene-seconds-text').value) || 0.5))); drawAdjust() })
$('scene-motion').addEventListener('change', () => withScene('motion', scene => setOptional(scene, 'motion', $('scene-motion').value, MOTIONS[0])))
$('scene-transition').addEventListener('input', () => withScene('transition', scene => setOptional(scene, 'transition', Math.round(Number($('scene-transition').value) * 10) / 10, 0)))
$('scene-caption').addEventListener('input', () => withScene('caption', scene => { scene.caption = $('scene-caption').value }))
for (const choice of $('scene-position').children) choice.onclick = () => withScene('position', scene => setOptional(scene, 'captionPosition', choice.dataset.pos, CAPTION_POSITIONS[0]))
on('scene-replace', startReplace); on('picking-cancel', () => { replacing = null; drawPicking(); if (!wide.matches) openPanel('adjust') })
on('scene-left', () => moveScene(activeScene, activeScene - 1)); on('scene-right', () => moveScene(activeScene, activeScene + 1))
on('scene-remove', () => changeScenes(() => { scenes().splice(activeScene, 1); activeScene = null; replacing = null }))
$('style-caption-size').addEventListener('input', () => changeStyle(style => { style.captionSize = Number($('style-caption-size').value) }, 'style-size'))
$('style-accent').addEventListener('input', () => changeStyle(style => { style.accent = $('style-accent').value }, 'style-accent'))
on('style-accent-reset', () => changeStyle(style => { delete style.accent }))
$('style-volume').addEventListener('input', () => changeStyle(style => { style.musicVolume = Math.round(Number($('style-volume').value) * 100) / 100 }, 'style-volume'))
on('slideshow', recompose)
for (const tab of document.querySelectorAll('[data-kind]')) tab.onclick = () => { setSearch({ kind: tab.dataset.kind }); grid.clear(); void browse() }
for (const chip of document.querySelectorAll('[data-media]')) chip.onclick = () => { setSearch({ media: chip.dataset.media }); void browse() }
let searchTimer = null
const searchNow = () => { clearTimeout(searchTimer); search.query = $('query').value.trim(); void browse() }
$('query').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(searchNow, 400) })
$('query').addEventListener('keydown', event => { if (event.key === 'Enter') searchNow() })
/** The sources column folds to a rail; the choice is remembered on this browser. */
function drawRail() { try { localStorage.setItem('conai.hyperframes.assets', document.body.dataset.assets) } catch { /* private window */ } }
try { document.body.dataset.assets = localStorage.getItem('conai.hyperframes.assets') === 'closed' ? 'closed' : 'open' } catch { document.body.dataset.assets = 'open' }
on('assets-close', () => { document.body.dataset.assets = 'closed'; drawRail(); $('assets-open').focus() })
on('assets-open', () => { document.body.dataset.assets = 'open'; drawRail(); $('assets-close').focus() }); on('assets-add', openSources)
wide.addEventListener('change', () => { openPanel(panel); grid.layout() }); twoColumns.addEventListener('change', drawScreen)
on('save', save); on('save-state', save); onWork('save-copy', () => saveProject(true)); on('undo', undo); on('redo', redo); on('export', openExport)
on('more', () => openMenu($('more'), [
  !starting && !twoColumns.matches && { label: t({ ko: '실행 취소', en: 'Undo' }), icon: icon('undo'), disabled: !undoStack.length, run: undo },
  !starting && !twoColumns.matches && { label: t({ ko: '다시 실행', en: 'Redo' }), icon: icon('redo'), disabled: !redoStack.length, run: redo },
  !starting && !twoColumns.matches && { label: t({ ko: 'HTML 보기', en: 'Show HTML' }), icon: icon('code'), run: () => { if (viewMode === 'output') setMode('live'); openPanel('html') } },
  renderer && !renderer.ready && { label: t({ ko: '출력 준비', en: 'Renderer setup' }), icon: icon('film'), run: openRenderer },
  { label: t({ ko: '다시 열기', en: 'Reopen' }), icon: icon('refresh'), run: () => api.ui.reopen() },
], { label: t({ ko: '더 보기', en: 'More' }) }))
on('projects', () => $('project-manager').hidden ? openProjects() : closeProjects()); on('close-projects', closeProjects); on('recent-all', openProjects)
$('drawer-backdrop').onclick = closeProjects
let projectTimer = null
const findProjects = () => { clearTimeout(projectTimer); void projects().catch(() => {}) }
$('project-query').addEventListener('keydown', event => { if (event.key === 'Enter') findProjects() })
$('project-query').addEventListener('input', () => { clearTimeout(projectTimer); projectTimer = setTimeout(findProjects, 300) })
for (const chip of document.querySelectorAll('#project-filter [data-stage]')) chip.onclick = () => { setStage(chip.dataset.stage); findProjects() }
onWork('legacy-projects', legacyProjects)
onWork('files', async () => {
  const file = saved ? await tool('get_file_info', { file_id: saved.fileId }) : null
  await api.navigation.open(file?.parentId ? `/files?folder=${file.parentId}` : '/files')
})
on('new', newProject)
on('discard', async () => { if (!dirty() || await api.ui.confirm({ title: t({ ko: '저장 안 한 편집을 버리고 다시 열까?', en: 'Discard unsaved edits and reopen?' }), confirmLabel: t({ ko: '버리고 열기', en: 'Discard and reopen' }), danger: true })) await openProject(saved.fileId, true) })
onWork('cancel', cancelRender)
on('restore-draft', async () => {
  if (dirty() && !await api.ui.confirm({ title: t({ ko: '지금 고른 소재를 버리고 이어서 편집할까?', en: 'Drop the picked assets and continue the draft?' }), confirmLabel: t({ ko: '이어서 편집', en: 'Continue editing' }) })) return
  savedChange = changed; await restoreDraft()
})
on('discard-recovery', settleRecovery)
on('start-draft', () => showDraftForm($('draft').hidden)); on('draft-close', () => { showDraftForm(false); $('start-draft').focus() })
$('draft').addEventListener('submit', event => { event.preventDefault(); run(() => busy($('start-ai'), startWithAi)) })
on('start-edit', startEditing); on('start-blank', startEditing); on('start-html', startHtml)
$('composer').addEventListener('submit', event => { event.preventDefault(); run(createWithAi) })
for (const box of [$('brief'), $('start-brief')]) box.addEventListener('keydown', event => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); box.form.requestSubmit() } })
onWork('ai-cancel', () => { aiStopping = true; if (aiJob) return api.llm.cancel(aiJob) }); on('mention', openMention)
setInterval(() => { const reply = chat.at(-1), node = $('chat').querySelector('.elapsed'); if (reply?.since && node) node.textContent = ` · ${elapsed(reply.since)}` }, 1000)
on('mark', openMark); on('mark-cancel', () => { $('mark-form').hidden = true; $('mark').focus() })
$('mark-form').addEventListener('submit', event => { event.preventDefault(); addMarker($('mark-note').value) })
$('result').hidden = !api.supports('navigation.images'); $('files').hidden = !api.supports('navigation.files')
on('result', () => api.navigation.open(`/images/${loadedHash}`))
on('download', () => { const items = versions(); return api.app.download(api.app.url(`/api/images/${loadedHash}/file`), t({ ko: `${$('title').value.trim()}-${items.length - items.findIndex(item => item.compositeHash === loadedHash)}차.mp4`, en: `${$('title').value.trim()}-v${items.length - items.findIndex(item => item.compositeHash === loadedHash)}.mp4` })) })
on('renderer', openRenderer); onWork('renderer-recheck', refreshRenderer); on('rename-cancel', () => $('rename-dialog').close())
onWork('install', async () => { renderer = { ...renderer, install: await act('p_hyperframes_install_renderer', { language: LANGUAGE }) }; drawRenderer(); await refreshRenderer() })
onWork('install-cancel', async () => { await act('p_hyperframes_cancel_renderer_install', { language: LANGUAGE }); await refreshRenderer() })
const typing = target => !!target?.closest?.('textarea, input:not([type=range], [type=checkbox], [type=color])')
document.addEventListener('keydown', event => {
  if (document.querySelector('dialog[open], .conai-menu')) return
  const key = event.key.toLowerCase(), command = event.ctrlKey || event.metaKey
  if (command && key === 's') { event.preventDefault(); if (!starting) run(save) }
  if (command && !typing(event.target) && (key === 'z' || key === 'y')) { event.preventDefault(); run(key === 'y' || event.shiftKey ? redo : undo) }
  if (key === 'escape') {
    if (!$('project-manager').hidden) closeProjects()
    else if (!$('draft').hidden) { showDraftForm(false); $('start-draft').focus() }
    else if (!$('mark-form').hidden) { $('mark-form').hidden = true; $('mark').focus() }
    else if (replacing !== null) { replacing = null; drawPicking() }
    else if (activeScene !== null && !starting && viewMode === 'live' && !typing(event.target)) selectScene(null)
  }
  if (starting || command || event.altKey || event.target.closest?.('input, textarea, select, [role=tablist], .conai-segmented')) return
  if (event.code === 'Space' && !event.target.closest?.('button')) { event.preventDefault(); togglePlay() }
  if (key === 'arrowleft' || key === 'arrowright') { event.preventDefault(); seek(playerState().time + (key === 'arrowleft' ? -1 : 1)) }
})
api.onSaved(({ proposalId, result }) => completeRequest(proposalId, result).catch(error))
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { clearTimeout(timer); clearTimeout(rendererTimer); if (dirty()) void storeDraft() }
  else { void refreshJob().catch(error); if (viewMode === 'output') void loadHistory().catch(error); if (renderer?.install?.status === 'running') void refreshRenderer().catch(error) }
})
window.addEventListener('pagehide', () => { clearTimeout(timer); clearTimeout(draftTimer); clearTimeout(rendererTimer) })
/** The AI profile is one choice for both boxes, remembered on this browser. */
async function loadProfiles() {
  // The AI saves with the account's own rights: a shared page lends its rights to the page, not to a chat.
  const mayEdit = api.supports('account.edit'), profiles = mayEdit ? await api.llm.profiles() : [], boxes = document.querySelectorAll('.profile')
  let last = ''
  try { last = localStorage.getItem('conai.hyperframes.profile') ?? '' } catch { /* private window */ }
  for (const box of boxes) {
    box.replaceChildren(...profiles.map(profile => new Option(profile.name, String(profile.id)))); box.hidden = !profiles.length
    if (profiles.some(profile => String(profile.id) === last)) box.value = last
    box.onchange = () => { for (const other of boxes) other.value = box.value; try { localStorage.setItem('conai.hyperframes.profile', box.value) } catch { /* private window */ } }
  }
  for (const note of document.querySelectorAll('.no-profile')) { note.hidden = !!profiles.length; if (!mayEdit) note.textContent = t({ ko: 'AI 편집 권한이 없어', en: 'No right to edit with AI' }) }
  $('start-ai').disabled = $('ai').disabled = !profiles.length
}
let last = null
try { last = sessionStorage.getItem(OPEN_KEY) } catch { /* private window */ }
setSearch({}); setStage('active'); placeLibrary(); drawResultTools(); setMode('live'); updateForm(); rebase(); drawHistory(); drawChat(); drawIdentity(); drawStart()
void browse(); void loadProfiles().catch(error); void refreshRenderer().catch(error)
try {
  const [kept] = await Promise.all([recovery.load(), loadRecent().catch(() => {})])
  recoverable = kept; recoveryReady = true
  if (recoverable) { $('recovery').hidden = false; $('recovery-title').textContent = t({ ko: `저장 안 한 편집 · ${recoverable.project?.title || '새 영상'} · ${date(recoverable.updatedAt)}`, en: `Unsaved edits · ${recoverable.project?.title || 'New video'} · ${date(recoverable.updatedAt)}` }); publish() }
} catch (e) { error(e) }
if (!recoverable && (api.files[0] || last)) await (api.files[0] ? openProject(api.files[0].id) : openListed(last)).catch(error)
for (const bar of document.querySelectorAll('.start-bar, #composer')) api.ui.keepClear(bar)
api.ui.ready()

// MOSS BBox Studio: draw boxes, write the prompt of each one, and send the layout JSON to a registered ComfyUI workflow.
// No server module: settings and the draft live in api.storage, everything else goes through native /api routes.
import { appUrl, connectPlugin, errorText, openMenu, patch, uuid } from './conai-plugin.js'
import { createCanvas, kindLabel, regionColor, regionName } from './canvas.js'
import { createHistory } from './history.js'
import { icon } from './icons.js'
import { count, t } from './lang.js'
import {
  KINDS, RANDOM_OPTION, SIZE_PRESETS, addRegion, buildLayout, buildPromptData, cloneDraft, compatibleFields, describeDraft, emptyMapping,
  emptySetup, guessFieldMapping, kindId, mappingIssues, mappingProblems, moveRegion, nearestRatio, newDraft, normalizeBox, optionProblem,
  optionValue, parseLayoutPrompt, parseRatio, plannedSize, ratioChoices, removeRegion, rolesFor, selectChoices, setBoxPixels, setOptionValue, sizeConnected,
  sizeFromRatio, splitOptionFields, withDropdownOptions,
} from './layout.js'
import { createResults, knownReason } from './results.js'
import { createStore, fits } from './store.js'

const $ = (id) => document.getElementById(id)
const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const HASH = /^(?:[a-f0-9]{32}|[a-f0-9]{48})$/i
const CONNECTION = t({ ko: '연결 설정', en: 'Connection' }), TRY_AGAIN = t({ ko: '다시 시도', en: 'Try again' })

const state = {
  view: 'editor',
  panel: 'scene',
  resultsOpen: true,
  hovered: null,
  draft: newDraft(),
  sel: -1,
  source: null,
  showImage: true,
  workflows: [],
  /** 'loading' | 'ready' | 'failed' */
  workflowList: 'loading',
  setup: emptySetup(),
  negative: '',
  seed: '',
  jobs: [],
  importing: false,
  submitting: false,
  /** '' | 'saving' (for over a second) | 'failed' | 'conflict' */
  save: '',
  revision: 0,
}
let api, storage, history, canvas, results

// Three arrangements of the same elements: columns, two columns with the canvas on the left, and the canvas over the panel.
const wide = matchMedia('(min-width: 900px)')
const phone = matchMedia('(max-width: 599px)')
const compactHeader = matchMedia('(max-width: 699px)')

// ---- host calls -------------------------------------------------------------------------------------------------

async function call(path, init) {
  const response = await api.app.fetch(path, init)
  const body = await response.json().catch(() => null)
  if (!response.ok || body?.success === false) throw Object.assign(new Error(knownReason(body?.error) || body?.error || body?.message || ''), { status: response.status })
  return body
}

const fail = (error, key) => { if (error?.name !== 'AbortError') api.ui.notify(errorText(error), { tone: 'error', key }) }
const guard = (task, key) => async (...args) => { try { await task(...args) } catch (error) { fail(error, key) } }

// ---- saving -----------------------------------------------------------------------------------------------------

const dirty = { timer: null, since: 0 }

/** The stored draft. A library or result image is reopened by its hash after a reload, an uploaded file by its small copy (saveUpload). */
function draftValue() {
  const value = { draft: state.draft, negative: state.negative, seed: state.seed }
  if (!state.source) return value
  // A source that does not fit is left out rather than losing the draft.
  const full = { ...value, source: { ...state.source, url: undefined }, showImage: state.showImage }
  return fits(full) ? full : value
}

/** An uploaded file is not in the library: a copy small enough for the storage keeps it behind the boxes after a reload. */
async function saveUpload(id, file) {
  const bitmap = await createImageBitmap(file)
  const area = document.createElement('canvas')
  for (const side of [1024, 640, 384]) {
    const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height))
    area.width = Math.round(bitmap.width * scale)
    area.height = Math.round(bitmap.height * scale)
    area.getContext('2d').drawImage(bitmap, 0, 0, area.width, area.height)
    const upload = { id, url: area.toDataURL('image/webp', 0.7) }
    if (fits(upload)) return storage.set('upload', upload, { overwrite: true })
  }
}

function scheduleSave() {
  if (state.save === 'conflict') return
  dirty.since ||= Date.now()
  clearTimeout(dirty.timer)
  // Typing without a pause is saved every two seconds as well.
  dirty.timer = setTimeout(() => void saveDraft(), clamp(dirty.since + 2000 - Date.now(), 0, 600))
}

async function saveDraft({ overwrite = false } = {}) {
  clearTimeout(dirty.timer)
  dirty.since = 0
  const slow = setTimeout(() => setSave('saving'), 1000)
  try {
    await storage.set('draft', draftValue(), { overwrite })
    setSave('')
  } catch (error) { setSave(error.status === 409 ? 'conflict' : 'failed') } finally { clearTimeout(slow) }
}
const flush = () => { if (dirty.since && state.save !== 'conflict') void saveDraft() }

function setSave(value) {
  if (state.save === value) return
  state.save = value
  renderSaveState()
  publish()
}

function saveSetup() {
  for (const id of Object.keys(state.setup.others)) if (!fits(state.setup)) delete state.setup.others[id]
  return storage.set('setup', state.setup, { overwrite: true }).catch((error) => fail(error, 'setup'))
}

/** Every job this window has listed. A stored job that is not among them came from another window; a listed one that is gone was removed here. */
const seenJobs = new Set()
const seeJobs = () => { for (const job of state.jobs) seenJobs.add(job.id) }

/** Only the newest jobs keep their layout text when the list grows; older ones are edited from the image's own prompt. */
function storedJobs() {
  const jobs = state.jobs.map(({ retrying: _retrying, cancelling: _cancelling, ...job }) => job)
  for (let index = jobs.length - 1; index >= 0 && !fits(jobs); index--) jobs[index].layout = ''
  return jobs
}

function saveJobs() {
  seeJobs()
  void storage.set('jobs', storedJobs()).catch(async (error) => {
    if (error.status !== 409) throw error
    const others = ((await storage.get('jobs')) ?? []).filter((job) => !seenJobs.has(job.id))
    state.jobs = [...others, ...state.jobs].sort((one, other) => (other.createdAt ?? 0) - (one.createdAt ?? 0))
    seeJobs()
    results.render(); results.follow(); renderChrome()
    await storage.set('jobs', storedJobs(), { overwrite: true })
  }).catch((error) => fail(error, 'jobs'))
}

async function applyStored(saved) {
  if (!saved?.draft?.items) return
  const source = saved.source?.original?.items ? saved.source : null
  if (source && !source.hash) {
    const upload = await storage.get('upload').catch(() => null)
    source.url = upload && upload.id === source.upload ? upload.url : null
  }
  state.draft = saved.draft
  state.negative = String(saved.negative ?? '')
  state.seed = String(saved.seed ?? '')
  state.source = source && (source.hash || source.url) ? source : null
  state.showImage = saved.showImage !== false
  state.sel = state.draft.items.length ? 0 : -1
}

/** Takes the draft another window stored. */
async function reloadDraft() {
  await applyStored(await storage.get('draft'))
  history.reset()
  state.save = ''
  state.revision += 1
  render(true)
  publish()
}

// ---- derived values ---------------------------------------------------------------------------------------------

const workflow = () => state.workflows.find((item) => item.id === state.setup.workflowId) ?? null
const workflowFields = () => workflow()?.marked_fields ?? []
const ratioField = () => workflowFields().find((field) => field.id === state.setup.mapping.ratio)
const adjustableFields = () => splitOptionFields(workflowFields(), state.setup.mapping).adjustable
const optionField = (id) => adjustableFields().find((field) => field.id === id)
/** What the workflow makes of the canvas: every size and pixel shown or sent comes from here. */
const plan = () => plannedSize(state.draft, { mapping: state.setup.mapping, fields: workflowFields(), options: state.setup.options, graph: workflow()?.graph })
const plannedDraft = () => ({ ...state.draft, size: plan().size })
const hasContent = () => state.draft.items.length > 0 || state.draft.summary.trim() !== ''
const sourceUrl = ({ hash, url }) => (hash ? appUrl(`/api/images/${hash}/thumbnail`) : url)
const sameAsSource = () => JSON.stringify(state.draft) === JSON.stringify(state.source.original)

function setupProblems() {
  if (!workflow()) return [{ role: 'workflow', text: state.setup.workflowId ? t({ ko: '연결했던 워크플로우가 없어. 다시 골라줘', en: 'The connected workflow is gone. Choose another' }) : t({ ko: '워크플로우를 골라줘', en: 'Choose a workflow' }) }]
  return mappingProblems(workflowFields(), state.setup.mapping, state.draft.size)
}
const setupIssues = () => (workflow() ? mappingIssues(workflowFields(), state.setup.mapping, state.draft.size) : setupProblems().map((problem) => problem.text))
/** One problem per field, without the one the editor solves. */
const fieldProblems = () => [...new Map(setupProblems().filter((problem) => !problem.canvas).reverse().map((problem) => [problem.role, problem])).values()].reverse()

let listDenied = false
const listProblem = () => listDenied ? t({ ko: '이 계정은 워크플로우를 볼 권한이 없어', en: 'This account may not see the workflows' }) : t({ ko: '워크플로우 목록을 못 불러왔어', en: 'Could not load the workflows' })

/** Why a request cannot be sent now, and where that is solved; null when it can. */
function blocker() {
  if (state.workflowList === 'loading') return null
  if (state.workflowList === 'failed') return { text: listProblem(), go: 'setup' }
  if (!state.workflows.length) return { text: t({ ko: '등록된 워크플로우가 없어', en: 'No workflows yet' }), go: 'setup' }
  const problem = fieldProblems()[0] ?? setupProblems()[0]
  if (problem) return { text: problem.text, go: problem.canvas ? 'size' : 'setup', role: problem.role }
  return hasContent() ? null : { text: t({ ko: '메인 프롬프트가 비었어', en: 'The main prompt is empty' }), go: 'scene', quiet: true }
}

// ---- editor rendering -------------------------------------------------------------------------------------------

/** The value of a field someone may be typing in is left alone, unless the change came from somewhere else (undo, the assistant). */
function setField(input, value, force) {
  if (input.value !== value && (force || document.activeElement !== input)) input.value = value
}

function renderSize(force) {
  const { size: [width, height], megapixels, limits, exact } = plan()
  const byRatio = state.setup.mapping.sizeMode === 'ratio', unsent = Boolean(workflow()) && !sizeConnected(state.setup.mapping)
  const presets = byRatio ? ratioChoices(ratioField()) : SIZE_PRESETS.map((preset) => ({ value: preset.id, ratio: preset.size[0] / preset.size[1] }))
  const current = byRatio ? nearestRatio(presets, state.draft.size) : presets.find((_, index) => String(SIZE_PRESETS[index].size) === String([width, height]))
  patch($('ratio'), `${current ? '' : `<option value="">${t({ ko: '직접', en: 'Custom' })}</option>`}${presets.map(({ value }) => `<option value="${esc(value)}">${esc(value)}</option>`).join('')}`)
  $('ratio').value = current?.value ?? ''
  const mismatch = setupProblems().some((problem) => problem.canvas)
  $('ratio').setAttribute('aria-invalid', String(mismatch))
  $('megapixels').parentElement.hidden = !byRatio
  $('width').parentElement.hidden = byRatio
  for (const [id, [min, max]] of Object.entries(limits)) Object.assign($(id), { min, max })
  setField($('megapixels'), String(megapixels), force)
  setField($('width'), String(width), force)
  setField($('height'), String(height), force)
  $('output-size').hidden = !byRatio && !unsent
  $('output-size').classList.toggle('warn', unsent)
  $('output-size').textContent = unsent ? t({ ko: '연결 안 됨', en: 'Not connected' }) : `${exact ? '' : '≈ '}${width}×${height}`
  const shape = parseRatio(current?.value) ? current.value.match(/[\d.]+\s*[:x×/]\s*[\d.]+/)[0] : ''
  $('size-chip').textContent = shape || `${megapixels}MP`
  $('size-chip').setAttribute('aria-label', `${t({ ko: '캔버스 크기', en: 'Canvas size' })} ${[shape, `${megapixels}MP`].filter(Boolean).join(' · ')}`)
  const area = $('canvas')
  area.style.setProperty('--ratio', String(width / height))
  area.style.setProperty('--image', state.source && state.showImage ? `url("${sourceUrl(state.source)}")` : 'none')
  area.classList.toggle('has-image', Boolean(state.source && state.showImage))
}

const imageLabel = () => (state.showImage ? t({ ko: '원본 숨기기', en: 'Hide original' }) : t({ ko: '원본 보이기', en: 'Show original' }))
function renderSource() {
  const { source } = state
  $('source').hidden = !source
  if (!source) return
  const url = sourceUrl(source)
  if ($('source-thumb').getAttribute('src') !== url) $('source-thumb').src = url
  $('source-name').textContent = $('source-name').dataset.tip = source.name
  const label = imageLabel(), show = $('source-show')
  patch(show, icon(state.showImage ? 'eye' : 'eyeOff'))
  if (show.getAttribute('aria-label') !== label) { show.setAttribute('aria-label', label); show.dataset.tip = label }
  $('source-reset').disabled = sameAsSource()
}

/** What a list row says about a region: the letters to draw first, then its prompt. */
function regionText(item) {
  const letters = item.label !== 'text' ? '' : item.text.trim() ? `<b>${esc(item.text)}</b> ` : `<span class="warn">${t({ ko: '글자 없음', en: 'No text' })}</span> `
  return letters + (item.caption.trim() ? esc(item.caption) : letters ? '' : `<span class="muted">${t({ ko: '프롬프트 없음', en: 'No prompt' })}</span>`)
}

function renderRegions() {
  const list = $('layers'), { items } = state.draft
  $('region-count').textContent = items.length || ''
  while (list.children.length > items.length) list.lastChild.remove()
  while (list.children.length < items.length) list.append(document.createElement('li'))
  items.forEach((item, index) => {
    const row = list.children[index]
    row.style.setProperty('--c', regionColor(index))
    row.classList.toggle('selected', index === state.sel)
    patch(row, `<button type="button" class="region" data-region="${index}" aria-label="${esc(regionName(item, index))}" aria-pressed="${index === state.sel}"><span class="number">${index + 1}</span><span class="region-text"><span class="region-kind">${kindLabel(item)}</span><span class="region-caption">${regionText(item)}</span></span></button><button type="button" class="conai-icon-button sm" data-remove="${index}" title="${t({ ko: '지우기', en: 'Delete' })}" aria-label="${t({ ko: `영역 ${index + 1} 지우기`, en: `Delete region ${index + 1}` })}">${icon('trash')}</button>`)
  })
}

/** The selected box in canvas pixels from the top-left corner. */
function renderCoords(force) {
  const item = state.draft.items[state.sel]
  if (!item) return
  const [width, height] = plan().size
  const [x0, y0, x1, y1] = item.box
  const values = { x: x0 * width, y: y0 * height, w: (x1 - x0) * width, h: (y1 - y0) * height }
  for (const input of $('geo').querySelectorAll('input')) {
    const value = String(Math.round(values[input.dataset.geo]))
    setField(input, value, force)
    input.defaultValue = value
  }
}

function renderRegion(force) {
  const item = state.draft.items[state.sel]
  $('region-form').hidden = !item
  $('region-empty').hidden = Boolean(item)
  if (!item) return
  $('region-form').style.setProperty('--c', regionColor(state.sel))
  $('region-number').textContent = state.sel + 1
  for (const button of $('kinds').children) button.setAttribute('aria-pressed', String(button.dataset.kind === item.label))
  $('region-up').disabled = state.sel === 0
  $('region-down').disabled = state.sel === state.draft.items.length - 1
  $('text-box').hidden = item.label !== 'text'
  const missing = item.label === 'text' && !item.text.trim()
  $('text-note').hidden = !missing
  $('region-text').setAttribute('aria-invalid', String(missing))
  setField($('region-text'), item.text, force)
  setField($('caption'), item.caption, force)
  renderCoords(force)
}

function renderScene(force) {
  setField($('summary'), state.draft.summary, force)
  setField($('meta'), state.draft.meta.join(', '), force)
  $('negative-box').hidden = !state.setup.mapping.negative
  setField($('negative'), state.negative, force)
}

function renderSeed(force) {
  const connected = Boolean(state.setup.mapping.seed)
  patch($('seed-row'), `<label for="seed">${t({ ko: '시드', en: 'Seed' })}</label>${connected || !workflow()
    ? `<input type="number" id="seed" min="0" step="1" data-doc placeholder="${t({ ko: '무작위', en: 'Random' })}"><button type="button" class="conai-icon-button" id="seed-clear" title="${t({ ko: '비우기', en: 'Clear' })}" aria-label="${t({ ko: '시드 비우기', en: 'Clear seed' })}">${icon('close')}</button>`
    : `<button type="button" class="ghost" id="seed-connect">${t({ ko: '연결 안 됨', en: 'Not connected' })}</button>`}`)
  if (!$('seed')) return
  setField($('seed'), state.seed, force)
  $('seed-clear').disabled = state.seed === ''
}

function renderJson() {
  if (state.panel !== 'json') return
  // One line per box: its four numbers are read together.
  $('json').textContent = JSON.stringify(buildLayout(plannedDraft()), null, 2).replace(/\[\s+(-?\d+),\s+(-?\d+),\s+(-?\d+),\s+(-?\d+)\s+\]/g, '[$1, $2, $3, $4]')
}

function optionControl(field) {
  const value = optionValue(field, state.setup.options)
  const attrs = `data-option="${esc(field.id)}"`
  if (field.type === 'select' && field.options?.length) {
    const current = String(value)
    const choices = selectChoices(field)
    // The control always shows what the workflow will use: a stored default the list lacks, or no value at all, gets its own entry.
    if (current === '') choices.unshift('')
    else if (!choices.includes(current)) choices.unshift(current)
    return `<select ${attrs}>${choices.map((choice) => `<option value="${esc(choice)}"${choice === current ? ' selected' : ''}>${choice === RANDOM_OPTION ? t({ ko: '무작위', en: 'Random' }) : choice === '' ? t({ ko: '워크플로우 값', en: 'Workflow value' }) : esc(choice)}</option>`).join('')}</select>`
  }
  if (field.type === 'number') {
    const bound = (name) => (typeof field[name] === 'number' ? ` ${name}="${field[name]}"` : '')
    return `<input type="number" ${attrs} value="${esc(value)}"${bound('min')}${bound('max')} step="${typeof field.step === 'number' ? field.step : 'any'}">`
  }
  if (field.type === 'textarea') return `<textarea ${attrs}>${esc(value)}</textarea>`
  return `<input ${attrs} value="${esc(value)}">`
}

/** Every workflow field the plugin does not fill itself (checkpoint, steps, CFG…), so the workflow can be tuned here. */
function renderOptions() {
  const fields = adjustableFields(), host = $('panel-options')
  if (state.workflowList === 'loading') { patch(host, '<div class="conai-skeleton option-skeleton"></div>'.repeat(3)); return }
  if (!fields.length) {
    patch(host, workflow() ? `<div class="conai-empty">${t({ ko: '바꿀 옵션이 없어', en: 'No options to change' })}</div>` : `<div class="conai-empty"><span>${t({ ko: '고른 워크플로우가 없어', en: 'No workflow chosen' })}</span><button type="button" data-go-setup>${CONNECTION}</button></div>`)
    return
  }
  const isChanged = (field) => Object.hasOwn(state.setup.options, field.id)
  patch(host, `<div class="options-head"><h2 class="conai-overline">${t({ ko: '워크플로우 옵션', en: 'Workflow options' })}</h2><button type="button" class="ghost" data-options-reset${fields.some(isChanged) ? '' : ' disabled'}>${t({ ko: '기본값으로', en: 'Reset' })}</button></div>
    ${fields.map((field) => `<label>${esc(field.label || field.id)}${optionControl(field)}</label>`).join('')}`)
  // Show what the workflow will use now, also in the focused field: the kept value, or the earlier one when an entry was refused.
  for (const input of host.querySelectorAll('[data-option]')) {
    const value = String(optionValue(optionField(input.dataset.option), state.setup.options))
    if (input.value !== value) input.value = value
  }
}

function render(force = false) {
  renderSize(force); renderSource(); renderRegions(); canvas.render(); renderRegion(force); renderScene(force); renderSeed(force); renderOptions(); renderJson(); renderChrome()
}

// ---- header, tabs and bar ---------------------------------------------------------------------------------------

const TABS = { wide: ['scene', 'region', 'options', 'json'], narrow: ['region', 'scene', 'options', 'results'] }
const tabButtons = Object.fromEntries([...$('tabs').children].map((button) => [button.dataset.panel, button]))
// Kept apart: a tab this width does not use is out of the document.
const resultsCount = $('results-count')

/** Where the results are: a strip above the bar, thumbnails in it, or a tab of their own. */
const resultsMode = () => (!wide.matches ? 'panel' : state.resultsOpen && state.view === 'editor' ? 'strip' : 'thumbs')

function renderTabs() {
  if (wide.matches && state.panel === 'results') state.panel = 'scene'
  const order = [...(wide.matches ? TABS.wide : TABS.narrow)]
  if (!order.includes(state.panel)) order.push(state.panel)
  const buttons = order.map((id) => tabButtons[id])
  if (buttons.length !== $('tabs').children.length || buttons.some((button, index) => $('tabs').children[index] !== button)) {
    const focused = document.activeElement
    $('tabs').replaceChildren(...buttons)
    if (buttons.includes(focused)) focused.focus()
  }
  for (const [id, button] of Object.entries(tabButtons)) {
    const current = id === state.panel
    button.setAttribute('aria-selected', String(current))
    button.tabIndex = current ? 0 : -1
    $(`panel-${id}`).hidden = !current
  }
  document.body.dataset.panel = state.panel
}

function renderResults() {
  const mode = resultsMode(), host = $('results')
  if (mode === 'strip') { if (host.nextElementSibling !== $('bar')) $('bar').before(host) }
  else if (mode === 'thumbs') { if (host.parentElement !== $('bar')) $('results-toggle').after(host) }
  else if (host.parentElement !== $('panel-results')) $('panel-results').append(host)
  results.render()
  const { images, active, all } = results.counts()
  $('results-toggle').hidden = state.view !== 'editor' || !all
  host.hidden = mode !== 'panel' && (state.view !== 'editor' || !all)
  $('results-toggle').setAttribute('aria-expanded', String(state.resultsOpen))
  $('results-label').textContent = t({ ko: `결과 ${images}${active ? ` · 진행 ${active}` : ''}`, en: `Results ${images}${active ? ` · ${active} running` : ''}` })
  resultsCount.textContent = images || ''
}

function renderBar() {
  const current = workflow(), problem = blocker()
  $('workflow-name').textContent = state.workflowList === 'loading' ? t({ ko: '불러오는 중…', en: 'Loading…' }) : current?.name ?? t({ ko: '워크플로우 없음', en: 'No workflow' })
  $('workflow-open').dataset.tip = current ? `${t({ ko: '워크플로우', en: 'Workflow' })} · ${current.name}` : CONNECTION
  $('workflow-open').hidden = state.view !== 'editor'
  // The setup page itself says it when there is no list to choose from.
  const unlisted = state.view === 'setup' && !state.workflows.length
  $('blocked').hidden = !problem || unlisted
  $('blocked').textContent = problem?.text ?? ''
  $('blocked').classList.toggle('quiet', Boolean(problem?.quiet))
  $('generate').disabled = state.workflowList === 'loading' || unlisted
  $('generate').setAttribute('aria-busy', String(state.submitting))
}

function renderSaveState() {
  const badge = $('save-state')
  badge.hidden = !state.save || state.save === 'conflict'
  badge.classList.toggle('destructive', state.save === 'failed')
  badge.disabled = state.save !== 'failed'
  badge.textContent = state.save === 'failed' ? t({ ko: '저장 못 했어', en: 'Not saved' }) : t({ ko: '저장 중', en: 'Saving' })
  if (state.save === 'failed') badge.dataset.tip = TRY_AGAIN
  else delete badge.dataset.tip
  const alert = $('alert')
  alert.hidden = state.save !== 'conflict'
  alert.className = 'conai-alert warn'
  if (!alert.hidden) patch(alert, `${icon('alert')}<span>${t({ ko: '다른 창에서 이 작업을 바꿨어', en: 'This work changed in another window' })}</span><button type="button" class="ghost" data-conflict="overwrite">${t({ ko: '이걸로 덮어쓰기', en: 'Overwrite' })}</button><button type="button" data-conflict="load">${t({ ko: '불러오기', en: 'Load' })}</button>`)
}

function renderChrome() {
  const editor = state.view === 'editor', problems = state.workflowList === 'ready' && state.workflows.length ? fieldProblems().length : 0
  document.body.dataset.view = state.view
  $('editor').hidden = !editor
  $('setup').hidden = editor
  for (const button of $('views').children) { const current = button.dataset.view === state.view; button.setAttribute('aria-selected', String(current)); button.tabIndex = current ? 0 : -1 }
  $('setup-count').hidden = !problems
  $('setup-count').textContent = problems
  $('setup-open').classList.toggle('has-problem', problems > 0)
  $('title').textContent = !editor && compactHeader.matches ? CONNECTION : 'MOSS BBox Studio'
  $('undo').disabled = !history.canUndo()
  $('redo').disabled = !history.canRedo()
  $('import').setAttribute('aria-busy', String(state.importing))
  $('canvas').setAttribute('aria-busy', String(state.importing))
  renderSaveState(); renderTabs(); renderResults(); renderBar()
}

function showView(view) {
  state.view = view
  if (view === 'setup') renderSetup()
  renderChrome()
}

function showPanel(panel) {
  if (state.panel === panel) return
  state.panel = panel
  renderTabs(); renderJson(); renderResults()
  $('panel').scrollTop = 0
  tabButtons[panel].scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

// ---- connection setup -------------------------------------------------------------------------------------------

function renderSetup() {
  const host = $('setup')
  if (state.workflowList === 'loading') { patch(host, '<div class="setup-page"><div class="conai-skeleton setup-skeleton"></div><div class="conai-skeleton setup-skeleton"></div><div class="conai-skeleton setup-skeleton"></div></div>'); return }
  const reload = (look) => `<button type="button" class="${look}" data-reload title="${t({ ko: '새로 읽기', en: 'Refresh' })}" aria-label="${t({ ko: '워크플로우 새로 읽기', en: 'Refresh workflows' })}">${icon('refresh')}</button>`
  if (state.workflowList === 'failed') { patch(host, `<div class="setup-page"><div class="conai-alert destructive" role="alert">${icon('alert')}<span>${listProblem()}</span><button type="button" data-reload>${TRY_AGAIN}</button></div></div>`); return }
  if (!state.workflows.length) { patch(host, `<div class="conai-empty">${icon('workflow')}<span>${t({ ko: '등록된 워크플로우가 없어', en: 'No workflows yet' })}</span><span class="toolbar"><button type="button" class="primary" data-register>${t({ ko: 'ComfyUI에 등록하기', en: 'Add one in ComfyUI' })}</button>${reload('conai-icon-button')}</span></div>`); return }

  const current = workflow(), fields = workflowFields(), { mapping } = state.setup
  const problems = new Map(fieldProblems().map((problem) => [problem.role, problem.text]))
  const name = (field) => field.label || field.id
  // The field id is shown only to tell apart fields that share a label.
  const option = (field, selected, list) => `<option value="${esc(field.id)}"${field.id === selected ? ' selected' : ''}>${esc(name(field))}${list.filter((other) => name(other) === name(field)).length > 1 ? ` (${esc(field.id)})` : ''}</option>`
  const note = (role) => (problems.has(role) ? `<span class="conai-field-note destructive" id="problem-${role}">${esc(problems.get(role))}</span>` : '')
  const invalid = (role) => (problems.has(role) ? ` aria-invalid="true" aria-describedby="problem-${role}"` : '')
  const row = (role) => {
    const list = compatibleFields(fields, role.id)
    // A field the workflow no longer has stays visible as the choice to replace.
    const gone = mapping[role.id] && !list.some((field) => field.id === mapping[role.id])
    return `<label class="conai-field-row"><span>${role.label}${role.required ? `<span class="badge">${t({ ko: '필수', en: 'Required' })}</span>` : ''}</span><select data-role="${role.id}"${invalid(role.id)}><option value="">${t({ ko: '연결 안 함', en: 'Not connected' })}</option>${gone ? `<option value="${esc(mapping[role.id])}" selected>${t({ ko: '없는 칸', en: 'Missing field' })}</option>` : ''}${list.map((field) => option(field, mapping[role.id], list)).join('')}</select>${note(role.id)}</label>`
  }
  const roles = rolesFor(mapping)
  const badge = problems.size ? `<span class="badge dot destructive">${t({ ko: `문제 ${problems.size}`, en: count(problems.size, 'problem') })}</span>` : sizeConnected(mapping) ? `<span class="badge dot ok">${t({ ko: '통과', en: 'Ready' })}</span>` : `<span class="badge dot warn">${t({ ko: '주의', en: 'Check size' })}</span>`
  patch(host, `<div class="setup-page">
    <div class="setup-workflow"><label><span>${t({ ko: '워크플로우', en: 'Workflow' })}</span><select data-role="workflow"${invalid('workflow')}><option value="">${t({ ko: '선택 안 함', en: 'None' })}</option>${state.workflows.map((item) => `<option value="${item.id}"${item.id === state.setup.workflowId ? ' selected' : ''}>${esc(item.name)}</option>`).join('')}</select></label>${reload('conai-icon-button')}${badge}${note('workflow')}</div>
    ${current ? `<section><h2 class="conai-group-head">${t({ ko: '입력 칸', en: 'Input fields' })}</h2>${roles.filter((role) => !role.size).map(row).join('')}</section>
    <section><div class="conai-group-head"><h2>${t({ ko: '크기', en: 'Size' })}</h2><div class="conai-segmented" role="group" aria-label="${t({ ko: '크기 연결 방식', en: 'Size fields' })}">${[['size', t({ ko: '너비·높이', en: 'Width · height' })], ['ratio', t({ ko: '종횡비·메가픽셀', en: 'Ratio · megapixels' })]].map(([id, label]) => `<button type="button" data-size-mode="${id}" aria-pressed="${mapping.sizeMode === id}">${label}</button>`).join('')}</div></div>
      ${roles.filter((role) => role.size).map(row).join('')}
      ${sizeConnected(mapping) ? '' : `<div class="conai-alert warn">${icon('alert')}<span>${t({ ko: '크기를 연결하지 않으면 박스가 어긋날 수 있어', en: 'Boxes can land in the wrong place while the size is not connected' })}</span></div>`}</section>` : ''}</div>`)
}

/** Opens the place where a problem is solved and puts the focus on it. */
function goTo({ go, role }) {
  if (go === 'size') {
    if (state.view !== 'editor') showView('editor')
    if (phone.matches) openSizeSheet()
    $('ratio').focus()
  } else if (go === 'scene') {
    if (state.view !== 'editor') showView('editor')
    showPanel('scene')
    $('summary').focus()
  } else {
    showView('setup')
    const field = $('setup').querySelector(role ? `[data-role="${role}"]` : 'button, select')
    field?.focus()
    field?.scrollIntoView({ block: 'nearest' })
  }
}

// ---- state changes ----------------------------------------------------------------------------------------------

// The host rejects a page snapshot with an array over 512 entries and republishes on every edit, so a long list shows its size; set_option names matching choices when a value is not one of them.
const PUBLISHED_CHOICE_LIMIT = 100

/** What a connected chat sees of the adjustable workflow fields: id, current value and the choices or range it may use. */
const describeOptions = () => adjustableFields().map((field) => {
  const choices = field.type === 'select' && field.options?.length ? selectChoices(field) : null
  return {
    id: field.id,
    label: field.label || field.id,
    type: field.type,
    value: optionValue(field, state.setup.options),
    changed: Object.hasOwn(state.setup.options, field.id),
    ...(choices && choices.length <= PUBLISHED_CHOICE_LIMIT ? { choices } : {}),
    ...(choices && choices.length > PUBLISHED_CHOICE_LIMIT ? { choiceCount: choices.length } : {}),
    ...(field.type === 'number' ? { min: field.min, max: field.max } : {}),
  }
})

const publish = () => api.publish(() => ({
  revision: String(state.revision),
  dirty: state.save !== '',
  data: {
    ...describeDraft(plannedDraft()),
    selectedRegion: state.sel >= 0 ? state.sel + 1 : null,
    imageSource: state.source ? { kind: state.source.kind, name: state.source.name, compositeHash: state.source.hash ?? null } : null,
    workflow: workflow() ? { id: workflow().id, name: workflow().name, issues: setupIssues(), options: describeOptions() } : null,
    jobs: state.jobs.slice(0, 5).map((job) => ({ id: job.id, status: job.status, resultHashes: job.hashes, ...(job.error ? { error: job.error } : {}) })),
  },
}))

/** What undo brings back. The options belong to one workflow, so they are only put back while it is still the chosen one. */
const documentText = () => JSON.stringify({ draft: state.draft, negative: state.negative, seed: state.seed, source: state.source, workflowId: state.setup.workflowId, options: state.setup.options })
function restoreDocument(text, sel) {
  const saved = JSON.parse(text)
  Object.assign(state, { draft: saved.draft, negative: saved.negative, seed: saved.seed, source: saved.source, sel: Math.min(sel, saved.draft.items.length - 1) })
  if (saved.workflowId === state.setup.workflowId) state.setup.options = saved.options
}

/** Call after any edit. `group` joins quick changes of one field into one undo step; `force` also rewrites the focused field. */
function changed({ group = null, force = false } = {}) {
  if (!history.commit(group)) { render(force); return }
  edited(force)
}
function edited(force) {
  state.revision += 1
  scheduleSave()
  render(force)
  publish()
}
function travel(move) {
  const { options } = state.setup
  if (!move()) return
  if (state.setup.options !== options) void saveSetup()
  if (state.view === 'editor' && state.panel === 'region' && state.sel < 0) showPanel('scene')
  edited(true)
}

/** Says what a sweeping change did and offers to take it back. `before` is the history mark from before the change. */
const offerUndo = (text, before) => api.ui.notify(text, { key: 'undo', action: { label: t({ ko: '되돌리기', en: 'Undo' }), run: () => travel(() => { history.undoTo(before); return true }) } })

function regionAt(number) {
  const index = Number(number) - 1
  if (!Number.isInteger(index) || !state.draft.items[index]) throw new Error(`${number}번 영역이 없어.`)
  return index
}

function select(index) {
  if (index !== state.sel) { history.pause(); state.sel = index; history.look(); renderRegion(true) }
  showPanel(index < 0 ? 'scene' : 'region')
  renderRegions(); canvas.render()
  $('layers').children[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  publish()
}

const focusPrompt = () => { if (state.panel === 'region') $('caption').focus({ preventScroll: true }) }

function addAndSelect() {
  state.sel = addRegion(state.draft)
  changed({ force: true })
  showPanel('region')
  $('layers').children[state.sel]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

function removeAt(index) {
  const before = history.mark()
  state.sel = removeRegion(state.draft, index, state.sel)
  changed({ force: true })
  if (state.sel < 0 && state.panel === 'region') showPanel('scene')
  offerUndo(t({ ko: `영역 ${index + 1} 지웠어`, en: `Region ${index + 1} deleted` }), before)
}

function moveSelected(delta) {
  state.sel = moveRegion(state.draft, state.sel, delta)
  changed({ force: true })
}

function setSize(size) {
  state.draft.size = size
  changed({ force: true })
}

/** A ratio and megapixels: the limits depend on the shape, and only what they leave is kept. */
function setShape(ratio, megapixels) {
  state.draft.size = sizeFromRatio(ratio, megapixels, { pixels: plan().pixels, step: 1 })
  setSize(plan().raw)
}

function openDraft(draft, source, text) {
  const before = history.mark()
  Object.assign(state, { draft, source, sel: draft.items.length ? 0 : -1, showImage: true, view: 'editor' })
  changed({ force: true })
  // A phone starts with the regions, a wide screen with the whole scene; an open results tab would hide the canvas.
  showPanel(!wide.matches && state.sel >= 0 ? 'region' : 'scene')
  if (history.mark() !== before) offerUndo(text, before)
}

function applySource({ size, prompt, ...source }) {
  const area = size?.[0] && size?.[1] ? [...size] : [...state.draft.size]
  const parsed = parseLayoutPrompt(prompt, area)
  const words = String(prompt ?? '').trim()
  // An image without a prompt only becomes the background: there is nothing to replace the regions with.
  const draft = parsed?.draft ?? (words ? Object.assign(newDraft(area), { summary: words }) : { ...cloneDraft(state.draft), size: area })
  const text = parsed?.draft.items.length || parsed?.skipped
    ? t({ ko: `영역 ${draft.items.length}개 가져왔어${parsed.skipped ? ` · ${parsed.skipped}개는 못 읽었어` : ''}`, en: `Imported ${count(draft.items.length, 'region')}${parsed.skipped ? ` · ${parsed.skipped} could not be read` : ''}` })
    : words ? t({ ko: '프롬프트만 가져왔어', en: 'Imported the prompt only' }) : t({ ko: '프롬프트가 없어서 그림만 깔았어', en: 'No prompt in it, so only the picture was placed' })
  openDraft(draft, { ...source, original: cloneDraft(draft) }, text)
}

/** Only the last pick counts when a slower earlier one answers after it. */
let importTurn = 0
async function importing(read) {
  const turn = ++importTurn
  state.importing = true
  renderChrome()
  try {
    const source = await read()
    if (turn === importTurn) applySource(source)
  } finally {
    if (turn === importTurn) { state.importing = false; renderChrome() }
  }
}

/** `size` is the one the prompt's boxes were written for, when it is known to differ from the picture's own. */
async function importFromHash(hash, size) {
  if (!HASH.test(hash)) throw new Error(t({ ko: '라이브러리 이미지를 찾을 수 없어.', en: 'The library image was not found.' }))
  await importing(async () => {
    const { data } = await call(`/api/images/${hash}`)
    return { kind: 'library', hash, name: String(data.original_file_path ?? '').split(/[\\/]/).pop() || t({ ko: '이미지', en: 'Image' }), size: size ?? [data.width, data.height], prompt: data.ai_metadata?.prompts?.prompt }
  })
}

async function importFromFile(file) {
  if (!file.type.startsWith('image/')) throw new Error(t({ ko: '이미지 파일만 가져올 수 있어.', en: 'Only image files can be imported.' }))
  await importing(async () => {
    const form = new FormData()
    form.append('image', file, file.name)
    const { data } = await call('/api/images/extract-metadata', { method: 'POST', body: form })
    const upload = uuid()
    void saveUpload(upload, file).catch(() => undefined)
    return { kind: 'file', upload, name: file.name, url: URL.createObjectURL(file), size: [data.width, data.height], prompt: data.ai_metadata?.prompts?.prompt }
  })
}

async function editResult(job, hash) {
  // The layout we sent is exact; without it (an older job) the saved image's own prompt is read like any imported image.
  if (!job.layout) { await importFromHash(hash, job.size); return }
  applySource({ kind: 'result', hash, name: t({ ko: `작업 #${job.id}`, en: `Job #${job.id}` }), size: job.size, prompt: job.layout })
}

const toggleImage = () => { state.showImage = !state.showImage; scheduleSave(); render() }
function resetToSource() {
  const before = history.mark()
  state.draft = cloneDraft(state.source.original)
  state.sel = state.draft.items.length ? 0 : -1
  changed({ force: true })
  offerUndo(t({ ko: '원본으로 되돌렸어', en: 'Reverted to the original' }), before)
}
function detachSource() {
  const before = history.mark()
  state.source = null
  changed()
  offerUndo(t({ ko: '이미지를 뗐어', en: 'Image removed' }), before)
}
function startOver() {
  state.negative = ''
  state.seed = ''
  openDraft(newDraft(state.draft.size), null, t({ ko: '새로 시작했어', en: 'Started over' }))
}

// ---- generation -------------------------------------------------------------------------------------------------

async function generate(seedOverride) {
  if (state.submitting) throw new Error(t({ ko: '이미 요청을 보내는 중이야.', en: 'A request is already on its way.' }))
  const problem = blocker()
  if (problem || state.workflowList !== 'ready') throw new Error(problem ? `${problem.text}.` : t({ ko: '워크플로우 목록을 아직 불러오는 중이야.', en: 'The workflows are still loading.' }))
  state.submitting = true
  renderBar()
  try {
    const current = workflow(), draft = cloneDraft(plannedDraft())
    const id = await results.send({
      service_type: 'comfyui',
      workflow_id: current.id,
      workflow_name: current.name,
      request_summary: `MOSS BBox Studio · ${t({ ko: `영역 ${draft.items.length}개`, en: count(draft.items.length, 'region') })}`,
      request_payload: { prompt_data: buildPromptData(state.setup.mapping, { draft: state.draft, negative: state.negative, seed: seedOverride ?? state.seed, fields: workflowFields(), options: state.setup.options, graph: current.graph }) },
    }, draft)
    api.ui.notify(t({ ko: `작업 #${id} 요청했어`, en: `Job #${id} queued` }), { key: 'sent' })
    return id
  } finally {
    state.submitting = false
    renderBar()
  }
}

// ---- workflows --------------------------------------------------------------------------------------------------

/** The workflow's node graph says how it rounds a size; without it (a failed read, an account that may not see it) the size is an estimate. */
async function loadGraph(item) {
  if (!item || item.graph) return
  try { item.graph = JSON.parse((await call(`/api/workflows/${item.id}`)).data.workflow_json) } catch { /* an estimate */ }
}

async function loadWorkflows() {
  if (state.workflowList === 'failed') state.workflowList = 'loading'
  setupChanged()
  try {
    // A select's choices usually live in a custom dropdown list, not in the field; without them a ratio like "4:3" would be sent where the list says "4:3 (Standard)".
    const [{ data }, { data: lists }] = await Promise.all([call('/api/workflows?active=true&kind=image'), call('/api/custom-dropdown-lists')])
    const workflows = (data ?? []).map((item) => ({ id: item.id, name: item.name, marked_fields: withDropdownOptions(Array.isArray(item.marked_fields) ? item.marked_fields : [], lists) }))
    await loadGraph(workflows.find((item) => item.id === state.setup.workflowId))
    state.workflows = workflows
    state.workflowList = 'ready'
  } catch (error) {
    listDenied = error?.status === 403
    // The list from before still works; the saved connection is never touched by a failed read.
    state.workflowList = state.workflows.length ? 'ready' : 'failed'
    if (state.workflows.length) throw new Error(t({ ko: '워크플로우 목록을 못 불러왔어.', en: 'Could not load the workflows.' }))
  } finally { setupChanged() }
}

/** Redraw everything a connection change touches: the setup page and the editor parts that depend on the workflow. */
function setupChanged() {
  if (state.view === 'setup') renderSetup()
  render()
  publish()
}

/** Set one option from the panel or the assistant; throws why a value cannot be used. */
function applyOption(field, entry) {
  const problem = entry.trim() === '' ? '' : optionProblem(field, entry)
  if (problem) throw new Error(problem)
  state.setup.options = setOptionValue(state.setup.options, field, entry)
  void saveSetup()
  changed()
}

function chooseWorkflow(id) {
  const { workflowId, mapping, options, others } = state.setup
  if (workflowId) others[workflowId] = { mapping, options }
  state.setup = { ...emptySetup(), workflowId: id, others }
  if (id) Object.assign(state.setup, others[id] ?? { mapping: guessFieldMapping(workflowFields()) })
  delete others[id]
  void saveSetup()
  setupChanged()
  void loadGraph(workflow()).then(setupChanged)
}

// ---- events -----------------------------------------------------------------------------------------------------

function openSizeSheet() {
  $('size-sheet-body').append($('size'))
  $('size-sheet').showModal()
}

function bindEditor() {
  $('layers').addEventListener('click', (event) => {
    const remove = event.target.closest('[data-remove]'), row = event.target.closest('[data-region]')
    if (remove) {
      const index = Number(remove.dataset.remove)
      removeAt(index)
      const rows = $('layers').children
      ;(rows[Math.min(index, rows.length - 1)]?.lastElementChild ?? $('add-region')).focus({ preventScroll: true })
    } else if (row) {
      select(Number(row.dataset.region))
      if (event.pointerType === 'mouse') focusPrompt()
    }
  })
  $('layers').addEventListener('pointerover', (event) => {
    if (event.pointerType !== 'mouse') return
    const row = event.target.closest('[data-region]')
    canvas.highlight(row ? Number(row.dataset.region) : null)
  })
  $('layers').addEventListener('pointerleave', () => canvas.highlight(null))
  // A row shows its whole text as a tooltip while the list cuts it.
  const tipRow = (event) => {
    const row = event.target.closest('[data-region]')
    if (!row) return
    const { scrollWidth, clientWidth, textContent } = row.querySelector('.region-caption')
    if (scrollWidth > clientWidth) row.dataset.tip = textContent.length > 200 ? `${textContent.slice(0, 200)}…` : textContent
    else delete row.dataset.tip
  }
  for (const name of ['pointerover', 'focusin']) $('layers').addEventListener(name, tipRow)
  for (const id of ['add-region', 'region-empty-add']) $(id).addEventListener('click', (event) => { addAndSelect(); if (event.pointerType !== 'touch') focusPrompt() })

  $('size').addEventListener('change', (event) => {
    const { id, value } = event.target, { size: [width, height], megapixels, limits } = plan()
    if (!value) { render(true); return }
    if (id === 'ratio' && state.setup.mapping.sizeMode !== 'ratio') { setSize([...SIZE_PRESETS.find((preset) => preset.id === value).size]); return }
    const entered = id === 'ratio' ? megapixels : Number(value)
    if (id === 'ratio') setShape(parseRatio(value), megapixels)
    else if (id === 'megapixels') setShape(state.draft.size[0] / state.draft.size[1], Math.max(entered, limits.megapixels[0]))
    else setSize(id === 'width' ? [clamp(entered, ...limits.width), height] : [width, clamp(entered, ...limits.height)])
    // The field shows what is sent; a value other than the entered one is explained.
    const { value: used, min, max } = $(id === 'ratio' ? 'megapixels' : id)
    if (Number(used) === entered) { api.ui.notify('', { key: 'size' }); return }
    api.ui.notify(id === 'width' || id === 'height'
      ? t({ ko: `${used}${/[036]$/.test(used) ? '으로' : '로'} 맞췄어 (16의 배수, ${min}~${max})`, en: `Set to ${used} (${min}–${max}, multiples of 16)` })
      : t({ ko: `${used}MP로 맞췄어 (${min}~${max})`, en: `Set to ${used} MP (${min}–${max})` }), { key: 'size' })
  })
  $('size-chip').addEventListener('click', openSizeSheet)
  $('size-sheet').addEventListener('close', () => { document.querySelector('.canvas-bar').prepend($('size')) })
  $('size-sheet').addEventListener('click', (event) => { if (event.target === $('size-sheet')) $('size-sheet').close() })

  $('source-show').addEventListener('click', toggleImage)
  $('source-reset').addEventListener('click', resetToSource)
  $('source-detach').addEventListener('click', detachSource)

  const typed = (id, write) => $(id).addEventListener('input', (event) => { write(event.target.value); changed({ group: `${id}:${state.sel}` }) })
  typed('summary', (value) => { state.draft.summary = value })
  typed('meta', (value) => { state.draft.meta = value.split(',').map((tag) => tag.trim()).filter(Boolean) })
  typed('negative', (value) => { state.negative = value })
  typed('caption', (value) => { state.draft.items[state.sel].caption = value })
  typed('region-text', (value) => { state.draft.items[state.sel].text = value })
  $('seed-row').addEventListener('input', (event) => { state.seed = event.target.value; changed({ group: 'seed' }) })
  $('seed-row').addEventListener('change', (event) => {
    // The queue takes whole numbers from 0 up; anything else would be dropped without a word.
    const value = event.target.value === '' ? '' : String(Math.max(0, Math.trunc(Number(event.target.value))))
    if (value !== state.seed) { state.seed = value; changed({ group: 'seed', force: true }) }
  })
  $('seed-row').addEventListener('click', (event) => {
    const id = event.target.closest('button')?.id
    if (id === 'seed-clear') { state.seed = ''; changed({ force: true }); $('seed').focus() }
    if (id === 'seed-connect') goTo({ go: 'setup', role: 'seed' })
  })

  $('kinds').innerHTML = KINDS.map((kind) => `<button type="button" data-kind="${kind.id}">${kind.label}</button>`).join('')
  $('kinds').addEventListener('click', (event) => {
    const kind = event.target.closest('[data-kind]')?.dataset.kind
    if (kind) { state.draft.items[state.sel].label = kindId(kind); changed() }
  })
  $('region-up').addEventListener('click', () => moveSelected(-1))
  $('region-down').addEventListener('click', () => moveSelected(1))
  $('region-remove').addEventListener('click', () => removeAt(state.sel))
  $('geo').addEventListener('change', (event) => {
    const item = state.draft.items[state.sel], { value, dataset } = event.target
    if (value !== '') item.box = setBoxPixels(item.box, plan().size, dataset.geo, Number(value))
    changed({ force: true })
  })

  $('panel-options').addEventListener('change', (event) => {
    const field = optionField(event.target.dataset.option)
    if (!field) return
    try { applyOption(field, event.target.value) } catch (error) { renderOptions(); fail(error, 'option') }
  })
  $('panel-options').addEventListener('click', (event) => {
    if (event.target.closest('[data-go-setup]')) { goTo({ go: 'setup', role: 'workflow' }); return }
    if (!event.target.closest('[data-options-reset]')) return
    const before = history.mark()
    state.setup.options = {}
    void saveSetup()
    changed()
    offerUndo(t({ ko: '옵션을 기본값으로 돌렸어', en: 'Options reset' }), before)
  })
  $('json-copy').addEventListener('click', guard(async () => { await navigator.clipboard.writeText($('json').textContent); api.ui.notify(t({ ko: '복사했어', en: 'Copied' }), { key: 'copy' }) }))

  document.addEventListener('focusout', () => { history.pause(); flush() })
  // An image can be dropped anywhere on the page.
  const holdsFile = (event) => event.dataTransfer?.types.includes('Files')
  document.addEventListener('dragover', (event) => { if (holdsFile(event)) { event.preventDefault(); $('canvas').classList.add('dropping') } })
  document.addEventListener('dragleave', (event) => { if (!event.relatedTarget) $('canvas').classList.remove('dropping') })
  document.addEventListener('drop', guard(async (event) => {
    if (!holdsFile(event)) return
    event.preventDefault()
    $('canvas').classList.remove('dropping')
    const file = event.dataTransfer.files[0]
    if (file) await importFromFile(file)
  }, 'import'))
}

/** Undo and redo from the keyboard, everywhere. Fields written as you type share this history; a number not entered yet is still the browser's. */
function bindUndoKeys() {
  const own = (target) => target.matches?.('[data-doc]') || !target.matches?.('input, textarea') || target.value === target.defaultValue
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || !['KeyZ', 'KeyY'].includes(event.code) || state.view !== 'editor' || !own(event.target)) return
    event.preventDefault()
    travel(event.code === 'KeyY' || event.shiftKey ? history.redo : history.undo)
  })
  document.addEventListener('beforeinput', (event) => {
    if (!event.inputType.startsWith('history') || !own(event.target)) return
    event.preventDefault()
    travel(event.inputType === 'historyRedo' ? history.redo : history.undo)
  })
}

function bindChrome() {
  $('views').addEventListener('click', (event) => { const view = event.target.closest('[data-view]')?.dataset.view; if (view) showView(view) })
  $('back').addEventListener('click', () => { showView('editor'); $('setup-open').focus() })
  $('setup-open').addEventListener('click', () => { showView('setup'); $('back').focus({ preventScroll: true }) })
  $('undo').addEventListener('click', () => travel(history.undo))
  $('redo').addEventListener('click', () => travel(history.redo))
  $('new-draft').addEventListener('click', startOver)
  $('import').addEventListener('click', (event) => openMenu(event.currentTarget, [
    // Older hosts cannot open the library picker; the option stays hidden there rather than asking for a typed hash.
    api.supports('pickMedia') && { label: t({ ko: '라이브러리에서 고르기', en: 'Choose from library' }), icon: icon('library'), run: async () => {
      const [picked] = await api.pickMedia({ kind: 'image', max: 1 })
      if (picked) await importFromHash(picked.compositeHash)
    } },
    { label: t({ ko: '파일 올리기', en: 'Upload a file' }), icon: icon('upload'), run: () => $('file').click() },
  ]))
  $('file').addEventListener('change', guard(async (event) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) await importFromFile(file)
  }, 'import'))
  $('more').addEventListener('click', (event) => {
    const editor = state.view === 'editor'
    openMenu(event.currentTarget, [
      editor && phone.matches && { label: t({ ko: '다시 실행', en: 'Redo' }), icon: icon('redo'), disabled: !history.canRedo(), run: () => travel(history.redo) },
      editor && phone.matches && { label: t({ ko: '새로 시작', en: 'Start over' }), icon: icon('new'), run: startOver },
      editor && !wide.matches && state.source && { label: imageLabel(), icon: icon(state.showImage ? 'eyeOff' : 'eye'), run: toggleImage },
      editor && !wide.matches && state.source && { label: t({ ko: '원본으로 되돌리기', en: 'Revert to original' }), icon: icon('reset'), disabled: sameAsSource(), run: resetToSource },
      editor && !wide.matches && state.source && { label: t({ ko: '이미지 떼기', en: 'Remove image' }), icon: icon('detach'), run: detachSource },
      editor && !wide.matches && { label: t({ ko: '레이아웃 JSON', en: 'Layout JSON' }), icon: icon('code'), run: () => showPanel('json') },
      editor && !wide.matches && '-',
      { label: t({ ko: '다시 열기', en: 'Reopen' }), icon: icon('refresh'), run: async () => { flush(); await api.ui.reopen() } },
    ])
  })
  $('tabs').addEventListener('click', (event) => { const panel = event.target.closest('[data-panel]')?.dataset.panel; if (panel) showPanel(panel) })
  $('results-toggle').addEventListener('click', () => {
    state.resultsOpen = !state.resultsOpen
    renderResults()
    void storage.set('view', { resultsOpen: state.resultsOpen }, { overwrite: true }).catch(() => undefined)
  })
  $('generate').addEventListener('click', guard(async () => {
    const problem = blocker()
    if (problem) goTo(problem)
    else await generate()
  }, 'generate'))
  $('blocked').addEventListener('click', () => { const problem = blocker(); if (problem) goTo(problem) })
  $('workflow-open').addEventListener('click', () => goTo({ go: 'setup', role: 'workflow' }))
  $('save-state').addEventListener('click', () => void saveDraft())
  $('alert').addEventListener('click', guard(async (event) => {
    const choice = event.target.closest('[data-conflict]')?.dataset.conflict
    if (choice === 'load') await reloadDraft()
    if (choice === 'overwrite') await saveDraft({ overwrite: true })
  }, 'save'))

  $('setup').addEventListener('change', (event) => {
    const { role } = event.target.dataset
    if (role === 'workflow') chooseWorkflow(Number(event.target.value) || null)
    else if (role) { state.setup.mapping[role] = event.target.value; void saveSetup(); setupChanged() }
  })
  $('setup').addEventListener('click', guard(async (event) => {
    const button = event.target.closest('button')
    if (!button) return
    if (button.dataset.register !== undefined) { await api.navigation.open('/generation?tab=comfyui'); return }
    if (button.dataset.reload !== undefined) {
      button.setAttribute('aria-busy', 'true')
      try { await loadWorkflows(); if (state.workflowList === 'ready') api.ui.notify(t({ ko: '목록을 새로 읽었어', en: 'Workflows refreshed' }), { key: 'workflows' }) } finally { button.removeAttribute('aria-busy') }
      return
    }
    if (!button.dataset.sizeMode) return
    const { mapping } = state.setup
    mapping.sizeMode = button.dataset.sizeMode
    const guess = guessFieldMapping(workflowFields())
    for (const role of rolesFor(mapping).filter((item) => item.size)) mapping[role.id] ||= guess[role.id]
    void saveSetup()
    setupChanged()
  }, 'setup'))

  for (const query of [wide, phone, compactHeader]) query.addEventListener('change', () => { if ($('size-sheet').open) $('size-sheet').close(); renderChrome() })
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); else void checkOtherWindows() })
  window.addEventListener('blur', flush)
  window.addEventListener('pagehide', flush)
}

/** Coming back to a window: another one may have changed the draft. Nothing unsaved here means its version is simply taken. */
const checkOtherWindows = guard(async () => {
  if (!dirty.since && !state.save && await storage.changedElsewhere('draft')) await reloadDraft()
}, 'save')

// ---- assistant actions ------------------------------------------------------------------------------------------

const actions = {
  'moss-bbox-studio.select_region': ({ number }) => { select(regionAt(number)) },
  'moss-bbox-studio.set_summary': ({ caption }) => { state.draft.summary = String(caption ?? ''); changed({ force: true }) },
  'moss-bbox-studio.set_region': (args) => {
    const corners = [args.x0, args.y0, args.x1, args.y1]
    const given = corners.filter((value) => value !== undefined).length
    if (given !== 0 && given !== 4) throw new Error('박스는 x0, y0, x1, y1 네 값을 함께 줘야 해.')
    const box = given === 4 ? normalizeBox(corners) : null
    if (given === 4 && !box) throw new Error('박스가 너무 작거나 캔버스 밖이야.')
    if (args.number === undefined) {
      state.sel = addRegion(state.draft, { label: args.kind, caption: args.caption, text: args.text, box })
    } else {
      const index = regionAt(args.number), item = state.draft.items[index]
      if (args.kind !== undefined) item.label = kindId(args.kind)
      if (args.caption !== undefined) item.caption = String(args.caption)
      if (args.text !== undefined) item.text = String(args.text)
      if (box) item.box = box
      state.sel = index
    }
    changed({ force: true })
    showPanel('region')
  },
  'moss-bbox-studio.remove_region': ({ number }) => { removeAt(regionAt(number)) },
  'moss-bbox-studio.set_size': ({ width, height }) => {
    if (width % 16 || height % 16) throw new Error('너비와 높이는 16의 배수여야 해.')
    setSize([width, height])
  },
  'moss-bbox-studio.set_option': ({ id, value }) => {
    const field = optionField(String(id))
    if (!field) throw new Error(`조정할 수 있는 워크플로우 옵션 "${id}"가 없어. 페이지 데이터의 workflow.options에 있는 id를 써줘.`)
    applyOption(field, String(value ?? ''))
  },
  'moss-bbox-studio.import_image': async ({ compositeHash }) => { await importFromHash(String(compositeHash)) },
  'moss-bbox-studio.generate': async ({ seed } = {}) => { await generate(seed === undefined ? undefined : String(seed)) },
}

// ---- boot -------------------------------------------------------------------------------------------------------

/** Reads what was stored; nothing can be edited (and saved over it) before that worked. */
async function readStored() {
  const [draft, setup, jobs, view] = await Promise.all(['draft', 'setup', 'jobs', 'view'].map((key) => storage.get(key)))
  await applyStored(draft)
  if (setup?.mapping) state.setup = { workflowId: setup.workflowId ?? null, mapping: { ...emptyMapping(), ...setup.mapping }, options: setup.options ?? {}, others: setup.others ?? {} }
  if (Array.isArray(jobs)) state.jobs = jobs.filter((job) => Number.isInteger(job?.id) && Array.isArray(job.hashes) && Array.isArray(job.size))
  seeJobs()
  if (typeof view?.resultsOpen === 'boolean') state.resultsOpen = view.resultsOpen
}

async function boot() {
  try { await readStored() } catch {
    document.body.classList.add('unread')
    patch($('alert'), `${icon('alert')}<span>${t({ ko: '저장한 작업을 못 불러왔어', en: 'Could not load your saved work' })}</span><button type="button" id="read-again">${TRY_AGAIN}</button>`)
    $('alert').className = 'conai-alert destructive'
    $('alert').hidden = false
    $('read-again').addEventListener('click', () => { $('read-again').setAttribute('aria-busy', 'true'); void boot() })
    api.ui.ready()
    return
  }
  document.body.classList.remove('unread')
  history = createHistory({ read: documentText, write: restoreDocument, view: () => state.sel })
  results = createResults({ api, state, call, save: saveJobs, changed: () => { renderResults(); publish() }, edit: editResult, open: api.supports('navigation.images') && (async (hash) => { await saveDraft(); await api.navigation.open(`/images/${hash}`) }), mode: resultsMode })
  canvas = createCanvas({ canvas: $('canvas'), state, size: () => plan().size, select, moved: renderCoords, changed: (group) => changed({ group }), remove: removeAt, hovered: (index) => [...$('layers').children].forEach((row, at) => row.classList.toggle('hover', at === index)), focusPrompt })
  if (!wide.matches && state.sel >= 0) state.panel = 'region'
  bindEditor(); bindUndoKeys(); bindChrome()
  render()

  const workflows = guard(loadWorkflows)()
  // The size row and the options follow the workflow: the cover stays a moment rather than showing them twice.
  await Promise.race([workflows, new Promise((resolve) => setTimeout(resolve, 1200))])
  api.ui.keepClear($('bar'))
  api.ui.ready()
  opened()

  api.events.on('queue.job.status', (event) => {
    const jobId = event?.payload?.job_id ?? event?.job_id
    if (state.jobs.some((job) => job.id === jobId)) void results.poll()
  })
  api.events.on('resync', () => { void results.poll() })
  void results.poll()
  results.follow()

  // Coming back from the image page repeats what opened this one: work on the same image goes on where it was.
  const launched = api.launch?.image?.compositeHash
  if (launched && launched !== state.source?.hash) await workflows.then(guard(() => importFromHash(launched), 'import'))
}

for (const element of document.querySelectorAll('[data-icon]')) element.insertAdjacentHTML('afterbegin', icon(element.dataset.icon))
let opened
const ready = new Promise((resolve) => { opened = resolve })
api = await connectPlugin(Object.fromEntries(Object.entries(actions).map(([id, run]) => [id, async (args) => { await ready; await run(args) }])))
storage = createStore(api)
await boot()

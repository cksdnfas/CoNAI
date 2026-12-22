import { patch, openMenu, errorText } from './conai-plugin.js'
import { $, esc, ago, thumbUrl, icon, iconButton, holdBack, phone } from './util.mjs'
import { s, ctx, assistant } from './state.mjs'
import { toast, tell } from './toast.mjs'
import { t, count } from './lang.mjs'
import { request, ui, reload, setProject, saveView, publish, recordEdit, forgetProject, sendUnsaved } from './session.mjs'
import { transform, placeFirst } from './viewport.mjs'
import { confirmDialog, promptDialog, extractionWatches } from './dialogs.mjs'
import { abortExportWatches, stopPlayback } from './sequence.mjs'

const PAGE = 24
let token = 0
/** One page of the project list from the server (search, sort and the archive filter run there); `reset` starts over. */
export async function loadProjects(reset = true) {
  const home = s.home
  if (!reset && (home.loading || s.nextOffset === null)) return
  const mine = ++token
  home.loading = true; home.error = ''; if (reset && !s.projects.length) home.first = true
  renderHome()
  try {
    const page = await request('list_projects', { offset: reset ? 0 : s.nextOffset, limit: PAGE, query: home.query || undefined, sort: home.sort, archived: home.archived })
    if (mine !== token) return
    s.projects = reset ? page.projects : [...s.projects, ...page.projects]
    s.projectTotal = page.total ?? s.projects.length
    s.nextOffset = page.nextOffset ?? null
    home.first = false
  } catch (error) {
    // The list on screen stays; the alert above it says it is not the newest one.
    if (mine === token) home.error = errorText(error)
    throw error
  } finally { if (mine === token) { home.loading = false; renderHome(); publish() } }
}
/** What a project holds, in words; one without a picture says why. */
const holds = ({ cutCount, nodeCount, clipCount }) => cutCount ? t({ ko: `컷 ${cutCount}개`, en: count(cutCount, 'cut') }) : nodeCount ? t({ ko: `소재 ${nodeCount}개`, en: count(nodeCount, 'asset') })
  : clipCount ? t({ ko: `클립 ${clipCount}개`, en: count(clipCount, 'clip') }) : t({ ko: '비어 있어', en: 'Empty' })
const cardHtml = project => `<article class="vc-card" data-project="${esc(project.id)}"><button class="conai-media-card vc-card-open" data-open="${esc(project.id)}" title="${esc(project.name)}" ${opening === project.id ? 'aria-busy="true"' : ''}><span class="conai-media">${project.cover ? `<img src="${thumbUrl(project.cover)}" alt="" loading="lazy">` : `<span class="vc-cover-empty">${icon('film', 20)}${project.nodeCount ? t({ ko: '생성 전', en: 'Not generated' }) : ''}</span>`}</span><span class="conai-media-body"><span class="conai-media-title">${esc(project.name)}</span><span class="conai-media-meta"><span>${holds(project)}${project.archived ? ` · ${t({ ko: '보관됨', en: 'Archived' })}` : ''}</span><span>${esc(ago(project.updated))}</span></span></span></button>${iconButton('more', t({ ko: `${project.name} 메뉴`, en: `${project.name} menu` }), `data-menu="${esc(project.id)}" aria-haspopup="menu"`, 'vc-card-menu')}</article>`
const waiting = '<div class="vc-card" aria-hidden="true"><div class="conai-skeleton vc-card-pic"></div><div class="conai-skeleton vc-card-line"></div></div>'.repeat(8)
/** The project a press is opening; its card shows it is busy, and a later press takes over. */
let opening = null
function openFromList(id) {
  opening = id; renderHome()
  void ui(() => opening === id && chooseProject(id)).then(() => { if (opening === id) { opening = null; if (!s.project) renderHome() } })
}
export function renderHome() {
  const home = s.home, filtered = home.query || home.archived
  $('home-error').hidden = !home.error
  $('home-error').children[1].textContent = home.error ?? ''
  patch($('home-grid'), s.projects.map(cardHtml).join('') || (home.error ? '' : home.first ? waiting
    : `<div class="conai-empty">${home.query ? t({ ko: '찾는 프로젝트가 없어.', en: 'No matching projects.' }) : home.archived ? t({ ko: '보관한 프로젝트가 없어.', en: 'No archived projects.' }) : t({ ko: '아직 프로젝트가 없어.', en: 'No projects yet.' })}${filtered ? '' : `<button data-new>${icon('plus')}${t({ ko: '새 프로젝트', en: 'New project' })}</button>`}</div>`))
  $('home-count').textContent = s.projects.length ? t({ ko: `${s.projectTotal}개`, en: `${s.projectTotal}` }) : ''
  $('home-more').hidden = s.nextOffset === null
  $('home-more').setAttribute('aria-busy', String(home.loading))
  $('home-archived').setAttribute('aria-pressed', String(home.archived))
  // The assistant can search too; the controls follow what the list shows.
  if (document.activeElement !== $('home-query')) $('home-query').value = home.query
  $('home-sort').value = home.sort
  $('home-grid').setAttribute('aria-busy', String(home.loading))
}
// A choice (opening, creating, leaving) is final: a read that started for an earlier choice drops its result, and the remembered-project
// restore at page start gives up once anything was chosen. Page actions wait on `settled()` so none runs against a half-switched page.
let choices = 0, switching = Promise.resolve()
export const settled = () => switching
export const hasChosen = () => choices > 0
const holdProject = () => holdBack('project', true, () => void ui(() => chooseProject(null)))
/** Sends the edits that did not get through once more before the project is left; what still does not only goes when the person says so. */
async function leaveUnsaved() {
  await sendUnsaved().catch(error => { if (!s.unsaved.length) tell(error) })
  if (!s.unsaved.length || await confirmDialog(t({ ko: '저장하지 못한 편집을 버릴까?', en: 'Discard unsaved edits?' }), t({
    ko: `편집 ${s.unsaved.length}개를 저장하지 못했어. 프로젝트를 나가면 사라져.`, en: `${count(s.unsaved.length, 'edit')} could not be saved and will be lost when you leave the project.`,
  }), t({ ko: '버리고 나가기', en: 'Discard and leave' }))) return
  // The back button already gave its step away.
  holdProject()
  throw Object.assign(new Error(t({ ko: '저장하지 못한 편집이 있어서 프로젝트를 나가지 않았어.', en: 'The project has unsaved edits, so it stayed open.' })), { notice: '' })
}
/** Opens a project (or, with no id, goes back to the project list) and restores the remembered viewport. */
export async function chooseProject(id) {
  // The project that is already open keeps its published sections, playback and watches.
  if (id && s.project?.id === id) return
  if (s.project && s.unsaved.length) await leaveUnsaved()
  const mine = ++choices, run = openProject(id, () => mine === choices)
  switching = run.catch(() => {})
  await run
}
async function openProject(id, current) {
  ctx.hooks.leaveEditor?.()
  s.batch = null
  assistant.clear(); s.nodeDetail = null; s.sel = []; s.selection = null; s.edgeSel = null; s.checks = null; s.viewTake = {}; s.tab = 'detail'
  abortExportWatches(); stopPlayback()
  for (const controller of extractionWatches.values()) controller.abort()
  if (!id) {
    const written = saveView(true, true)
    s.project = null; s.open = []; s.saveState = ''; s.unsaved = []
    holdBack('project', false)
    await written
    ctx.hooks.render()
    return loadProjects().catch(() => {})
  }
  s.project = null; s.saveState = ''; s.unsaved = []
  let project
  try { project = await request('read_canvas', { project_id: id, full: true }) } catch (error) {
    ctx.hooks.render()
    void loadProjects().catch(() => {})
    if (error.status !== 404) error.action = { label: t({ ko: '다시 시도', en: 'Try again' }), run: () => openFromList(id) }
    throw error
  }
  if (!current()) return
  // A place on the canvas remembered on a phone says nothing on a desktop, and the other way round.
  const view = ctx.view.views[id], same = view && Boolean(view.phone) === phone()
  Object.assign(s, { placed: same, x: same ? view.x : 24, y: same ? view.y : 24, zoom: same ? view.zoom : 1, open: view?.open ?? [], locks: view?.locks ?? [] })
  holdProject()
  setProject(project)
  transform()
  if (!same && !s.timelineView) requestAnimationFrame(placeFirst)
}
export async function createProject(name, profile, preset, expectedProfileRevision) {
  const project = await request('create_project', { name, ...(profile ? { profile, ...(expectedProfileRevision === undefined ? {} : { expected_profile_revision: expectedProfileRevision }) } : {}), ...(preset ? { preset } : {}) })
  await chooseProject(project.id)
  // Opening the project clears the published sections; the creation is still the last edit.
  recordEdit('create_project', project)
  void loadProjects().catch(() => {})
  return project
}
const menuFor = project => [
  { label: t({ ko: '이름 바꾸기', en: 'Rename' }), run: () => renameProject(project) },
  { label: t({ ko: '복제', en: 'Duplicate' }), run: () => duplicateProject(project) },
  { label: project.archived ? t({ ko: '보관 해제', en: 'Unarchive' }) : t({ ko: '보관', en: 'Archive' }), run: () => ui(async () => { await request('archive_project', { project_id: project.id, archived: !project.archived }); toast(project.archived ? t({ ko: '보관을 풀었어.', en: 'Moved back to the project list.' }) : t({ ko: '보관함으로 옮겼어.', en: 'Moved to the archive.' })); await loadProjects() }) },
  '-',
  { label: t({ ko: '삭제', en: 'Delete' }), danger: true, run: () => deleteProject(project) },
]
export async function renameProject(project) {
  const name = await promptDialog(t({ ko: '이름 바꾸기', en: 'Rename project' }), t({ ko: '프로젝트 이름', en: 'Project name' }), project.name, t({ ko: '바꾸기', en: 'Rename' }))
  if (name && name !== project.name) await ui(async () => { await request('rename_project', { project_id: project.id, name }); await (s.project?.id === project.id ? reload() : loadProjects()) })
}
function duplicateProject(project) {
  return ui(async () => {
    const copy = await request('duplicate_project', { project_id: project.id })
    await loadProjects()
    toast(t({ ko: `복제했어: ${project.name}`, en: `Duplicated ${project.name}.` }), copy?.id ? { action: { label: t({ ko: '열기', en: 'Open' }), run: () => ui(() => chooseProject(copy.id)) } } : {})
  })
}
async function deleteProject(project) {
  const ok = await confirmDialog(t({ ko: '프로젝트를 지울까?', en: 'Delete this project?' }), t({
    ko: `${project.name}의 타임라인·노드·생성 이력이 지워지고 되돌릴 수 없어. 라이브러리에 있는 원본과 만든 영상은 남아.`,
    en: `The timeline, nodes and generation history of ${project.name} are deleted for good. Sources and finished videos stay in the Library.`,
  }), t({ ko: '지우기', en: 'Delete' }))
  if (ok) await ui(async () => {
    const result = await request('delete_project', { project_id: project.id, name: project.name })
    void forgetProject(project.id)
    const left = result.cleanupErrors?.join(' / ')
    toast(left ? t({ ko: `프로젝트는 지웠는데 정리하지 못한 게 있어: ${left}`, en: `The project is deleted, but some files could not be cleaned up: ${left}` }) : t({ ko: '프로젝트를 지웠어.', en: 'Project deleted.' }), { error: Boolean(left) })
    await loadProjects()
  })
}
export function bindHome() {
  let timer
  const list = () => void loadProjects().catch(() => {})
  const search = () => { clearTimeout(timer); s.home.query = $('home-query').value.trim(); list() }
  const sortBy = value => { s.home.sort = value; list() }
  const archive = () => { s.home.archived = !s.home.archived; s.projects = []; list() }
  $('home-query').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 300) })
  $('home-query').addEventListener('keydown', event => { if (event.key === 'Enter') search() })
  $('home-sort').onchange = () => sortBy($('home-sort').value)
  $('home-archived').onclick = archive
  const more = () => void loadProjects(false).catch(() => {})
  $('home-more').onclick = more
  $('home-retry').onclick = () => void loadProjects().catch(() => {})
  // The next page loads before the person reaches the end; the button stays for a page that failed.
  new IntersectionObserver(([entry]) => { if (entry.isIntersecting && !s.home.error) more() }, { root: $('home'), rootMargin: '400px' }).observe($('home-more'))
  $('home-menu').onclick = event => {
    const wide = window.innerWidth >= 700, sorts = [...$('home-sort').options]
    openMenu(event.currentTarget, [
      ...(wide ? [] : [...sorts.map(option => ({ label: option.text, checked: option.value === s.home.sort, run: () => sortBy(option.value) })), '-', { label: t({ ko: '보관함', en: 'Archive' }), checked: s.home.archived, run: archive }, { label: t({ ko: '생성 설정', en: 'Generation settings' }), run: () => ctx.hooks.settings() }, '-']),
      { label: t({ ko: '다시 열기', en: 'Reopen' }), run: () => ctx.api.ui.reopen() },
    ])
  }
  $('home-grid').addEventListener('click', event => {
    const open = event.target.closest('[data-open]')?.dataset.open, menu = event.target.closest('[data-menu]')
    if (event.target.closest('[data-new]')) void newProjectDialog()
    if (open) openFromList(open)
    if (menu) openMenu(menu, menuFor(s.projects.find(project => project.id === menu.dataset.menu)))
  })
  $('home-grid').addEventListener('contextmenu', event => {
    const card = event.target.closest('[data-project]')
    if (!card) return
    event.preventDefault()
    openMenu({ x: event.clientX, y: event.clientY }, menuFor(s.projects.find(project => project.id === card.dataset.project)))
  })
}
export function newProjectDialog() {
  return promptDialog(t({ ko: '새 프로젝트', en: 'New project' }), t({ ko: '프로젝트 이름', en: 'Project name' }), '', t({ ko: '만들기', en: 'Create' })).then(name => { if (name) return ui(() => createProject(name)) })
}
/** The project title in the header: click to rename in place. */
export function bindTitle() {
  const title = $('project-title'), input = $('project-title-input')
  const open = () => { if (!s.project) return; input.value = s.project.name; title.hidden = true; input.hidden = false; input.focus(); input.select() }
  ctx.hooks.rename = open
  const close = commit => {
    if (input.hidden) return
    const name = input.value.trim()
    input.hidden = true; title.hidden = false
    if (commit && name && name !== s.project?.name) void ui(async () => { await request('rename_project', { project_id: s.project.id, name }); await reload() })
  }
  title.onclick = open
  input.onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) close(true); if (event.key === 'Escape') close(false) }
  input.onblur = () => close(true)
}

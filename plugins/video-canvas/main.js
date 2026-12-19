import { connectPlugin } from './conai-plugin.js'
import { $, esc, names, ports, isTerminal, fillIcons, thumbUrl } from './util.mjs'
import { s, ctx, cuts, assistant, finishing } from './state.mjs'
import { notice, initToasts, dockToasts } from './toast.mjs'
import { initMenu, showMenu } from './menu.mjs'
import { request, accountRequest, recordEdits, queued, assistantTask, ui, edit, reload, publish, lockRunButtons, launchRun, doCheck, refreshQueued, loadView, saveView, openDetail, showInspector, forgetProject } from './session.mjs'
import { reveal } from './viewport.mjs'
import { renderNodes, bindNodes } from './nodes.mjs'
import { libraryName, watchExtraction } from './dialogs.mjs'
import { renderInspector } from './inspector.mjs'
import { renderSequence, bindSequence, startSequencePlayback, playExport, watchExports, watchChains, markSeqSelection } from './sequence.mjs'
import { loadProjects, renderHome, chooseProject, createProject, newProjectDialog, bindHome, bindTitle, settled, hasChosen } from './home.mjs'
import { drawEdges, renderTray, bindLinks } from './links.mjs'
import { renderFloat, bindCanvas, sourceItems } from './canvas.mjs'
import { select, focusNode, focusFrame, addCut, genMenu, announceChanges } from './actions.mjs'
import { openSettings, bindSettings } from './settings.mjs'
import { bindDispatch } from './dispatch.mjs'
import { bindInk } from './ink.mjs'
import { bindStudio, renderStudio, selectEditor, editTimeline } from './studio.mjs'

// Every `task` below belongs to a page action from the assistant (the person's own two launch-bar tasks use `queued`).
const task = assistantTask
// The host's chat bridge answers a page action after ~20s, so no single call waits longer than this; longer work is
// followed by task_wait with the job id, not by calling again.
const waitFor = seconds => Math.min(Math.max(Number(seconds) || 0, 0), 15)
// What is left of an action's wait: its deadline is taken when the action arrives, so starting the work (the queue, the
// server's preparation, reloads) counts against it instead of being added on top.
const left = deadline => Math.max(0, (deadline - Date.now()) / 1000)
// wait_take's id → the server call that waits on it (it takes the id under the same name).
const WAITS = [['take_id', 'get_take'], ['cut_id', 'get_take'], ['chain_id', 'run_chain'], ['export_id', 'export_sequence'], ['extraction_id', 'extract_frame']]
let launchName = null
function renderLaunch() {
  $('launch').hidden = !s.launch
  if (!s.launch) return
  $('launch').innerHTML = `<span class="conai-media launch-thumb"><img src="${thumbUrl(s.launch.compositeHash)}" alt=""></span><b>${esc(launchName ?? names.image)}</b><select id="launch-target" aria-label="이미지 가져올 곳"><option value="">새 이미지 노드</option>${cuts().flatMap(cut => ['start', 'end', 'ref_image'].map(port => `<option value="${esc(`${cut.id}|${port}`)}">${esc(cut.data.name)} · ${ports[port]}</option>`)).join('')}</select><button data-launch="import" class="primary" ${s.project ? '' : 'disabled'}>가져오기</button><button data-launch="dismiss" class="ghost">그만두기</button>${s.project ? '' : '<span class="muted">프로젝트를 먼저 골라줘.</span>'}`
}
function render() {
  const open = Boolean(s.project)
  $('home').hidden = open; $('home-bar').hidden = open; $('project-bar').hidden = !open
  $('workspace').hidden = !open || s.timelineView
  $('studio').hidden = !open || !s.timelineView
  document.body.classList.toggle('timeline-view', open && s.timelineView)
  dockToasts()
  if (open) {
    // The revision is only a tooltip now: the bar has no room for it.
    if ($('project-title-input').hidden) { $('project-title').textContent = s.project.name; $('project-title').title = `눌러서 이름 바꾸기 · rev ${s.project.revision}` }
    renderStudio()
    if (!s.timelineView) {
      renderNodes(); renderInspector(); renderSequence(); renderTray()
      requestAnimationFrame(() => { drawEdges(); renderFloat() })
      $('canvas').classList.toggle('empty', !s.project.nodes.length)
    }
  } else renderHome()
  renderLaunch(); lockRunButtons(); publish()
}
Object.assign(ctx.hooks, {
  render, renderInspector, focusNode, focusFrame, select, openDetail, watchExports, watchChains, reveal, playSequence: () => s.timelineView ? ctx.hooks.playTimeline() : startSequencePlayback(), markSeqSelection,
  layoutChanged() { if (!s.timelineView) drawEdges() },
  nodeRead() { if (s.project && !s.timelineView) { renderInspector(); renderNodes() } },
  showExport: playExport,
  afterSelection() { if (!s.timelineView) { renderInspector(); renderFloat(); drawEdges() } },
})
function bindHeader() {
  $('new-project').onclick = () => void newProjectDialog()
  $('back-home').onclick = () => void ui(() => chooseProject(null))
  $('add-cut').onclick = () => void addCut()
  $('add-gen').onclick = event => { const rect = event.currentTarget.getBoundingClientRect(); genMenu(undefined, rect.left, rect.bottom + 4) }
  $('empty-add').onclick = () => void addCut()
  $('home-settings').onclick = $('project-settings').onclick = () => void openSettings()
  $('add-source').onclick = event => { const rect = event.currentTarget.getBoundingClientRect(); showMenu(rect.left, rect.bottom + 4, sourceItems(undefined)) }
  $('toggle-inspector').onclick = () => showInspector(!s.inspectorOpen)
  $('insp-close').onclick = () => showInspector(false)
  $('launch').onclick = event => {
    const action = event.target.closest('[data-launch]')?.dataset.launch
    if (action === 'dismiss') void queued(async () => { s.launch = null; render(); await ctx.api.navigation.open('/ext/video-canvas/canvas') })
    if (action === 'import') void queued(async () => { const [cut, port] = $('launch-target').value.split('|'); announceChanges(await edit([{ op: 'import_launch', ...(cut ? { target: { cut, port } } : {}) }])) })
  }
  $('modal').onclick = event => { if (event.target.closest('[data-close]')) $('modal').close() }
  $('modal').addEventListener('close', () => {
    $('modal').querySelectorAll('video,audio').forEach(media => { media.pause(); media.removeAttribute('src'); media.load?.() })
  })
  window.addEventListener('pagehide', () => saveView(true))
}
const actions = {
  'video-canvas.read': args => {
    if (args.section) { assistant.page(args.section, args.cursor); publish(); return }
    return request('read_canvas', { ...args, origin: 'assistant' })
  },
  'video-canvas.read_node': args => request('read_node', { ...args, origin: 'assistant' }),
  'video-canvas.select': args => task(async () => {
    if (args.project_id) await chooseProject(args.project_id)
    if (!s.project) throw new Error('먼저 프로젝트를 골라줘.')
    if (args.id && args.clip_id) throw new Error('노드 또는 클립 중 하나를 골라줘.')
    if (args.view === 'nodes' && (args.clip_id || args.time !== undefined)) throw new Error('클립이나 재생 위치는 타임라인 보기에서 선택해줘.')
    if (args.id) {
      if (!s.project.nodes.some(n => n.id === args.id)) throw new Error('노드를 찾을 수 없어.')
      if (args.view === 'nodes') selectEditor({ view:'nodes' })
      await select(args.id)
    }
    selectEditor(args)
  }),
  'video-canvas.read_timeline': args => task(() => request('read_timeline', { ...args, origin: 'assistant' })),
  'video-canvas.edit_timeline': args => task(() => editTimeline(args.actions, args.expected_revision, 'assistant')),
  'video-canvas.list_projects': args => task(async () => {
    Object.assign(s.home, { query: args.query ?? '', sort: args.sort ?? 'updated', archived: args.archived ?? false })
    const page = await request('list_projects', { offset: args.offset ?? 0, limit: args.limit, query: args.query, sort: args.sort, archived: args.archived })
    s.projects = args.offset ? [...s.projects, ...page.projects] : page.projects
    s.projectTotal = page.total ?? s.projects.length; s.nextOffset = page.nextOffset ?? null
    if (!s.project) renderHome()
    publish()
  }),
  'video-canvas.workflow_options': args => task(async () => { s.wf = await request('workflow_options', { ...(args.presets ? { presets: true } : {}), ...(args.skills ? { skills: true } : {}) }); renderInspector() }),
  'video-canvas.rename_project': args => task(async () => { await request('rename_project', { project_id: args.project_id, name: args.name }); if (s.project?.id === args.project_id) await reload(); await loadProjects() }),
  'video-canvas.archive_project': args => task(async () => { await request('archive_project', { project_id: args.project_id, archived: args.archived }); await loadProjects() }),
  'video-canvas.duplicate_project': args => task(async () => { await request('duplicate_project', { project_id: args.project_id, name: args.name }); await loadProjects() }),
  'video-canvas.delete_project': args => task(async () => {
    await request('delete_project', { project_id: args.project_id, name: args.name })
    if (s.project?.id === args.project_id) await chooseProject(null); else await loadProjects()
    // After leaving: forgetting while the project is still open would save its viewport back.
    void forgetProject(args.project_id)
  }),
  // The assistant's revision goes to the server as given (null when it left it out): the page's own revision must never stand in for it.
  'video-canvas.sequence': args => task(() => edit([{ op: 'sequence', order: args.order }], args.expected_revision ?? null, 'assistant')),
  'video-canvas.export_sequence': async (args, context) => {
    const call = extra => request('export_sequence', { ...args, ...extra, origin: 'assistant' }, { signal: context?.signal })
    const projectId = s.project?.id
    // Starting joins the queue like any edit; waiting on a running export must not block it.
    let id = args.export_id
    if (!id) {
      const started = await task(async () => { const result = await call({ wait_seconds: undefined }); await reload(); return result })
      // The assistant reads these in its result; the person who watches the canvas is told as well.
      for (const warning of started.warnings ?? []) notice(warning, true)
      if (!waitFor(args.wait_seconds)) return
      id = started.id
    }
    await call({ project_id: projectId, export_id: id, wait_seconds: left(context.deadline) })
    await task(reload)
  },
  'video-canvas.edit': args => task(async () => {
    if (args.ops && (args.create_name || args.undo || args.profile_json || args.preset_json || args.settings_json)) throw new Error('프로젝트·설정 저장과 노드 편집은 따로 요청해줘. 저장 후 최신 revision으로 ops를 보내줘.')
    // One server operation creates the project with its profile; no revision of another project is involved.
    if (args.create_name) {
      const { profileId } = await createProject(args.create_name, args.profile_json ? JSON.parse(args.profile_json) : undefined, args.preset_json ? JSON.parse(args.preset_json) : undefined, args.expected_profile_revision)
      return { id: s.project.id, revision: s.project.revision, ...(profileId ? { profileId } : {}) }
    }
    if (args.undo) {
      const result = await request('undo', { origin: 'assistant', expected_revision: args.expected_revision })
      await reload()
      return { revision: result.revision }
    }
    // The settings library belongs to the account: these calls name no project and need no revision.
    if (args.profile_json || args.preset_json || args.settings_json) {
      // The calls of one action are one edit: each result is kept and they are published together, also when a later one fails.
      const done = [], call = async (op, extra) => { done.push([op, await accountRequest(op, { origin: 'assistant', record: false, ...extra })]) }
      let failure, published
      try {
        if (args.profile_json) await call('save_profile', { profile: JSON.parse(args.profile_json), ...(args.expected_profile_revision === undefined ? {} : { expected_profile_revision: args.expected_profile_revision }) })
        if (args.preset_json) await call('import_preset', { preset: JSON.parse(args.preset_json) })
        if (args.settings_json) await call('save_settings', { settings: JSON.parse(args.settings_json) })
      } catch (error) { failure = error }
      // A call that went through is saved whatever came after it: it is published and the open canvas shows it (menus and selects read the library).
      if (done.length) { published = recordEdits(done, 'assistant'); if (s.project) await reload() }
      if (failure) throw failure
      return published
    }
    const ops = JSON.parse(args.ops)
    if (!Array.isArray(ops)) throw new Error('ops 배열을 넣어줘.')
    if (ops.some(op => (op?.op ?? op?.type) === 'remove')) throw new Error('삭제는 video-canvas.remove 검토 작업으로 요청해줘.')
    return edit(ops, args.expected_revision ?? null, 'assistant')
  }),
  'video-canvas.check': args => task(() => doCheck({ ...args, origin: 'assistant' })),
  'video-canvas.run_cut': async (args, context) => {
    // The run starts inside the queue and under the run lock without waiting; the wait follows outside both, by take id.
    const { wait_seconds: requested, ...start } = args, projectId = s.project?.id
    const take = await launchRun({ ...start, origin: 'assistant' })
    if (!waitFor(requested) || !take) return
    await request('get_take', { project_id: projectId, take_id: take.takeId ?? take.id, wait_seconds: left(context.deadline) }, { signal: context?.signal })
    await task(reload)
  },
  // The one waiting action: the id it receives says what to wait for, and the answer lands in that thing's own section.
  'video-canvas.wait_take': async (args, context) => {
    const given = WAITS.filter(([key]) => args[key]), projectId = s.project?.id
    if (given.length !== 1) throw new Error(`${WAITS.map(([key]) => key).join(', ')} 중 하나만 줘.`)
    const [[key, op]] = given
    const result = await request(op, { project_id: projectId, [key]: args[key], wait_seconds: left(context.deadline) }, { signal: context?.signal })
    await task(reload)
    if (key === 'extraction_id' && s.project?.id === projectId && !isTerminal(result.status)) watchExtraction(result.id)
  },
  'video-canvas.run_chain': async (args, context) => {
    // Starting joins the queue like any edit; waiting on the chain must not block it.
    const projectId = s.project?.id
    let id = args.chain_id
    if (!id) {
      const started = await task(async () => { const result = await request('run_chain', { ...args, wait_seconds: undefined, origin: 'assistant' }, { signal: context?.signal }); await reload(); return result })
      if (!waitFor(args.wait_seconds)) return
      id = started.id
    }
    await request('run_chain', { project_id: projectId, chain_id: id, cancel: args.cancel, wait_seconds: left(context.deadline) }, { signal: context?.signal })
    await task(reload)
  },
  'video-canvas.propose_run_cut': args => launchRun({ ...args, origin: 'assistant' }, 'propose_run_cut'),
  'video-canvas.remove': args => task(() => edit([{ op: 'remove', id: args.id }], args.expected_revision ?? null, 'assistant')),
  'video-canvas.extract_frame': async (args, context) => {
    // Start (or look up) inside the queue without waiting; a requested wait runs outside it, by extraction id.
    const { wait_seconds: requested, ...start } = args, projectId = s.project?.id
    let result = await task(async () => { const started = await request('extract_frame', { ...start, origin: 'assistant' }, { signal: context?.signal }); await reload(); return started })
    if (args.cancel) return
    if (waitFor(requested) && !isTerminal(result.status)) {
      result = await request('extract_frame', { project_id: projectId, extraction_id: result.id, wait_seconds: left(context.deadline) }, { signal: context?.signal })
      await task(reload)
    }
    if (s.project?.id === projectId && !isTerminal(result.status)) watchExtraction(result.id)
  },
}
// A page action waits for the page start (the remembered-project restore) and for any project switch under way,
// so it never runs against whichever project happens to be loaded at that moment. Its wait deadline is taken before that.
let booted = Promise.resolve()
const gated = Object.fromEntries(Object.entries(actions).map(([id, handler]) => [id, async (args, context) => {
  const deadline = Date.now() + waitFor(args?.wait_seconds) * 1000
  await booted; await settled()
  return handler(args, { ...context, deadline })
}]))
ctx.api = await connectPlugin(gated)
bindStudio()
fillIcons(); initToasts(); initMenu(); bindHeader(); bindNodes(); bindCanvas(); bindLinks(); bindDispatch(); bindInk(); bindSettings(); bindHome(); bindTitle(); bindSequence()
if (ctx.api.supports('launch.image') && ctx.api.launch?.image) {
  s.launch = { compositeHash: ctx.api.launch.image.compositeHash, kind: 'image' }
  libraryName(s.launch.compositeHash).then(name => { launchName = name; ctx.launchName = name; renderLaunch() }, error => notice(error.message, true))
}
// The restore runs in the queue and gives up if anything was chosen meanwhile: a late restore must never replace a project
// the assistant created or the person opened.
booted = (async () => {
  try {
    await loadView()
    void loadProjects().catch(error => notice(error.message, true))
    const last = ctx.view.last
    if (!last) return render()
    await queued(async () => {
      if (hasChosen()) return
      try { await chooseProject(last) } catch { s.project = null; render(); void forgetProject(last) }
    })
  } catch (error) { notice(error.message, true); render() }
})()
await booted
const refresh = event => {
  if (!s.project) return
  const jobId = event?.payload?.job_id
  if (jobId != null && !s.project.takes.some(take => take.jobId === jobId)) return
  void refreshQueued().catch(error => notice(error.message, true))
}
ctx.api.events.on('queue.job.status', refresh)
ctx.api.events.on('history.record.status', refresh)
ctx.api.events.on('resync', refresh)
// A take being finished is read again without an event: history events follow the account's own images.view, so a viewer
// of a shared page never gets them. Ten minutes per take, so one whose result never comes stops being asked about.
const finishingSince = new Map()
setInterval(() => {
  const now = Date.now(), waiting = (s.project?.takes ?? []).filter(finishing)
  for (const id of finishingSince.keys()) if (!waiting.some(take => take.id === id)) finishingSince.delete(id)
  for (const take of waiting) if (!finishingSince.has(take.id)) finishingSince.set(take.id, now)
  if (waiting.some(take => now - finishingSince.get(take.id) < 10 * 60_000)) refresh()
}, 4000)

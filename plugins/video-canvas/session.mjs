import { profilePublication, roleOf } from './domain.mjs'
import { excerpt, rejectedMessage, createRefreshQueue, projectRows, exportStates, chainStates } from './assistant-state.mjs'
import { uuid } from './conai-plugin.js'
import { names, statusNames, isTerminal, phone, holdBack } from './util.mjs'
import { s, ctx, assistant, nodeById, takeTitle, DOCK_H, shownTake } from './state.mjs'
import { toast, notice, tell, withBusy } from './toast.mjs'
import { t, count } from './lang.mjs'

let queue = Promise.resolve()
const api = () => ctx.api
/** Every call names the page's language, so the server answers in it. */
const send = (body, options) => api().server({ ...body, language: document.documentElement.lang }, options)
const SAVES = new Set(['apply_ops', 'edit_timeline', 'undo', 'human_review', 'accept_fingerprint', 'rename_project'])
function saveState(value) {
  if (s.saveState === value) return
  s.saveState = value
  ctx.hooks.header?.(); publish()
}
const OVERWRITES = new Set(['set', 'move', 'reorder', 'sequence', 'review', 'format', 'rename_project', 'accept_fingerprint'])
/** The fields an edit writes, one key each; null for an operation that adds, removes or cuts something, which no other edit replaces. */
const written = sent => (sent.ops ?? sent.actions ?? [sent]).flatMap(op => OVERWRITES.has(op.op)
  ? Object.entries(op.fields ?? op).flatMap(([key, value]) => (key === 'props' ? Object.keys(value) : [key]).map(field => [op.op, op.id ?? op.cut, op.port, field].join(' '))) : [null])
/** Puts what `sent` writes in place of the same fields in the waiting edits, so sending those later never brings an older value back. */
function overwrite(sent) {
  const fields = new Set(written(sent))
  s.unsaved = s.unsaved.filter(item => !written(item).every(field => field && fields.has(field)))
}
const steps = sent => sent.op === 'undo' || sent.actions?.some(action => ['undo', 'redo'].includes(action.op))
/**
 * Sends an edit and keeps the header's save state: "저장 중" once it takes a second, "저장 못 했어" while an edit the server never answered waits
 * in `s.unsaved`. It waits until it is sent again (`again` is that waiting edit), a newer edit writes the same fields or the project is left.
 */
async function saved(sent, options, again) {
  const slow = setTimeout(() => saveState('saving'), 1000)
  try {
    const result = await send(sent, options), refused = result?.ok === false
    // A refused edit told its reason and is over; one that met a newer revision can still be sent on that.
    if (again && !(refused && result.status === 409)) s.unsaved = s.unsaved.filter(item => item !== again)
    if (!refused) {
      if (!again) overwrite(sent)
      if (sent.expected_revision !== undefined) for (const item of s.unsaved) if (item.expected_revision === sent.expected_revision) item.expected_revision = result.revision
    }
    return result
  } catch (error) {
    // Not kept: the assistant's edits, which it repeats itself, and an undo, since the page shows no change for it.
    if (!again && sent.origin !== 'assistant' && !steps(sent) && sent.project_id === s.project?.id && (!error.status || error.status >= 500)) { overwrite(sent); s.unsaved.push(sent) }
    throw error
  } finally { clearTimeout(slow); saveState(s.unsaved.length ? 'failed' : '') }
}
/** Sends the edits that did not get through once more, in their order, until one still does not. Fails with the first reason. */
export async function sendUnsaved() {
  let failure
  for (const item of s.unsaved) {
    try {
      const { rejected = [] } = await request(item.op, { ...item, again: item })
      if (rejected.length) failure ??= new Error(rejected.map(entry => named(entry.reason, entry.op)).join(' / '))
    } catch (error) { failure ??= error; if (s.unsaved.includes(item)) break }
  }
  await reload().catch(() => {})
  // The project moved on and was read again: the next try is about what is there now.
  if (failure?.status === 409) for (const item of s.unsaved) if (item.expected_revision !== undefined) item.expected_revision = s.project.revision
  if (failure) throw failure
}
export const retrySave = () => ui(sendUnsaved)
/** What a request, or one operation of it, is about, by the name the person knows: a take, a clip, a node (a connection's cut), or a project in the list. */
function nameOf(item) {
  const project = s.project, id = item.take_id ?? item.cut_id ?? item.node_id ?? item.id ?? item.to ?? item.cut
  const take = project?.takes.find(entry => entry.id === id), clip = project?.timeline?.clips.find(entry => entry.id === id), edge = project?.edges.find(entry => entry.id === id)
  if (take) return takeTitle(take)
  return clip?.name || clip?.text || nodeById(clip?.nodeId ?? edge?.to ?? id)?.data.name || s.projects.find(entry => entry.id === item.project_id && entry.id !== project?.id)?.name || (item.op.startsWith('import_') || item.op === 'add_node' ? item.name : '')
}
/** A refusal as a person reads it: the server's sentence, after the name of what it is about when the sentence does not say it itself. */
function named(message, item) {
  const text = message.replace(/^409: /, ''), name = nameOf(item)
  return name && !text.includes(name) ? `${name}: ${text}` : text
}
/** True when an edit was refused because the project had moved on. The page has read it again by then, so the next try is about what is there now. */
async function movedOn({ project_id, expected_revision }, status) {
  if (status !== 409 || !s.project || project_id !== s.project.id) return false
  await reload().catch(() => {})
  return expected_revision !== undefined && expected_revision !== s.project?.revision
}
export async function request(op, args = {}, options) {
  // `record: false` leaves the `lastEdit` section to the caller, which publishes several library calls as one edit; `again` is the waiting edit this call sends once more.
  const { record = true, again, ...rest } = args, sent = { project_id: s.project?.id, ...rest, op }
  const result = await (SAVES.has(op) ? saved(sent, options, again) : send(sent, options))
  if (result?.ok === false) {
    assistant.set('lastError', { op, status: result.status, message: result.error })
    if (result.outcome) assistant.set('lastRun', result.outcome, { takeId: result.outcome.takeId, seed: result.outcome.seed, status: result.outcome.status, inputDigest: result.outcome.inputDigest })
    publish()
    const error = Object.assign(new Error(result.error), { status: result.status })
    if (sent.origin !== 'assistant') {
      const list = sent.ops ?? sent.actions, item = list?.length === 1 ? list[0] : sent
      error.notice = named(await movedOn(sent, result.status) ? t({ ko: '다른 곳에서 먼저 바뀌어서 새로 읽었어. 다시 해줘.', en: 'This was changed somewhere else first. It is up to date now, so try again.' }) : result.error, item)
    }
    throw error
  }
  assistant.clearError(op)
  const section = op === 'read_canvas' && !args.full ? 'lastRead' : { read_node: 'lastNode', read_timeline: 'lastTimeline', apply_ops: 'lastEdit', edit_timeline: 'lastEdit', run_cut: 'lastRun', propose_run_cut: 'lastRun', get_take: 'lastRun', check: 'lastCheck', extract_frame: 'lastExtraction', export_sequence: 'lastExport', run_chain: 'lastChain', workflow_options: 'workflowOptions' }[op]
  if (section) {
    const shown = withAutoProfile(section, result)
    const summary = section === 'lastEdit' ? { revision: shown.revision, applied: shown.applied.length, rejected: shown.rejected.length }
      : section === 'lastRun' ? { takeId: shown.takeId ?? shown.id, seed: shown.seed, status: shown.status, jobId: shown.jobId, inputDigest: shown.inputDigest }
        : section === 'lastNode' ? { nodeId: shown.node.id, inputDigest: shown.preview?.inputDigest ?? null }
          : section === 'lastExtraction' || section === 'lastExport' || section === 'lastChain' ? { id: shown.id, status: shown.status, jobId: shown.jobId }
            : section === 'workflowOptions' ? { workflows: shown.workflows.length, servers: shown.servers.length, profiles: shown.profiles.length, ...(shown.presets ? { presets: shown.presets.length } : {}) }
              : section === 'lastCheck' ? { blocked: shown.cuts.some(cut => cut.blocked) } : { nextCursor: shown.nextCursor, nextEdgeCursor: shown.nextEdgeCursor }
    assistant.set(section, shown, shown.autoProfile ? { ...summary, autoProfile: shown.autoProfile } : summary)
    if (op === 'read_node') s.nodeDetail = result
    publish()
  }
  // The server made a cut setting because the library had none; the assistant reads it from the published result, a person is told here.
  if (result?.autoProfile && args.origin !== 'assistant') notice(t({ ko: `컷 설정이 없어서 "${result.autoProfile.label}" 워크플로로 기본 설정을 만들었어.`, en: `There were no cut settings, so default ones were made from the workflow "${result.autoProfile.label}".` }))
  if (record && ['create_project', 'save_profile', 'import_preset', 'duplicate_profile', 'save_settings', 'undo'].includes(op)) recordEdit(op, result, args.origin)
  return result
}
/** A call about the account's settings library (a library read, a setting saved, imported, copied, deleted, a default chosen): it names no project, whichever one is open. */
export const accountRequest = (op, args = {}) => request(op, { project_id: undefined, ...args })
// The server reports `autoProfile` once, on the call that created it. Waiting on the same take or chain republishes it without that
// field, so the section keeps showing it for that take or chain.
const autoSeen = new Map()
function withAutoProfile(section, result) {
  if (section !== 'lastRun' && section !== 'lastChain') return result
  const subject = result.takeId ?? result.id
  if (result.autoProfile) autoSeen.set(section, { subject, profile: result.autoProfile })
  else if (autoSeen.get(section)?.subject === subject) return { ...result, autoProfile: autoSeen.get(section).profile }
  return result
}
/** Publishes the `lastEdit` section for the operations that change the project or the settings library outside apply_ops. */
export const recordEdit = (op, result, origin) => recordEdits([[op, result]], origin)
/**
 * One `lastEdit` for the calls of one action, each as [op, result]. An assistant's call already got its settings in the published form (with
 * their role) from the server; a person's got the stored object, which is published here, so each setting is published exactly once.
 * Returns what the assistant's action reports back: the saved setting's ID and revision and the defaults.
 */
export function recordEdits(entries, origin) {
  const shown = entries.map(([op, result]) => [op, origin !== 'assistant' && result.profile ? { ...result, profile: { ...profilePublication(result.profile), role: roleOf(result.profile) } } : result])
  const last = key => shown.map(([, result]) => result[key]).filter(value => value !== undefined && value !== null).at(-1)
  const found = shown.find(([op]) => op === 'create_project' || op === 'undo')?.[1], profiles = shown.flatMap(([, result]) => result.profile ? [result.profile] : [])
  const done = { ...(last('profileId') ? { profileId: last('profileId') } : {}), ...(last('profileRevision') === undefined ? {} : { profileRevision: last('profileRevision') }), ...(last('settings') ? { settings: last('settings') } : {}) }
  assistant.set('lastEdit', { ...(last('revision') === undefined ? {} : { revision: last('revision') }), ...(found ? { projectId: found.id } : {}), ...done,
    ...(profiles.length ? { profiles } : {}), applied: shown.map(([op]) => ({ op })), rejected: [], tempIds: {} },
  { revision: last('revision'), applied: shown.length, rejected: 0 })
  publish()
  return done
}
function unwrap(result) {
  const out = result.result ?? result
  if (out.isError) throw new Error(out.content?.filter(part => part.type === 'text').map(part => part.text).join('\n'))
  if (!out.content) return out
  const text = out.content.filter(part => part.type === 'text').map(part => part.text).join('\n')
  try { return JSON.parse(text) } catch { return text }
}
export async function native(name, args = {}) { return unwrap(await api().app.call(name, args)) }
export async function http(path) {
  const response = await api().app.fetch(path), body = await response.json()
  if (!response.ok || body.success === false) throw new Error(body.error ?? response.statusText)
  return body
}
/** Serialises page work so an edit never races the revision of the one before it. A person's error stays as an error toast;
 * an assistant action's error already goes back to the assistant, so the person only gets a passing notice. */
export function task(fn, { assistant: fromAssistant = false } = {}) {
  const next = queue.then(fn)
  queue = next.catch(error => { tell(error, !fromAssistant) })
  return next
}
export const queued = task
export const assistantTask = fn => task(fn, { assistant: true })
/** A user action: queued, its control busy while it runs, errors already toasted. */
export const ui = (fn, el) => withBusy(el, () => task(fn)).catch(() => {})
/** A background read (a watch loop) joins the queue, so a slow read never overwrites a newer revision. */
export const reloadQueued = () => task(reload)

/** The open project's row in the list, kept as current as the canvas itself (counts, name, revision and when it last changed). */
function currentRow(row, project) {
  const next = { ...row, name: project.name, revision: project.revision, nodeCount: project.nodes.length, cutCount: project.nodes.filter(node => node.kind === 'cut').length }
  // Rows carry SQLite timestamps (UTC, no zone); every revision bump on the server stamps the project as updated.
  return row.revision === project.revision ? next : { ...next, updated: new Date().toISOString().slice(0, 19).replace('T', ' ') }
}
export function publish() {
  if (!api()) return
  if (s.project) {
    s.projects = s.projects.map(project => project.id === s.project.id ? currentRow(project, s.project) : project)
    assistant.keep('canvas', excerpt(s.project))
  }
  assistant.keep('projects', projectRows(s.projects, s.project?.id), { total: s.projectTotal || s.projects.length, nextOffset: s.nextOffset })
  assistant.keep('pendingExports', exportStates(s.project))
  assistant.keep('pendingChains', chainStates(s.project))
  assistant.keep('pendingExtractions',(s.project?.extractions ?? []).map(({ id, jobId, status, progress, resultHashes, nodeIds, error, rejected }) => ({ id, jobId, status, progress, resultHashes, nodeIds, error, rejected })))
  const node = nodeById(s.selection)
  const viewing = node && ['cut', 'gen'].includes(node.kind) ? shownTake(node)?.id ?? null : null
  const base = { projectId: s.project?.id ?? null, selection: [...s.sel], launch: s.launch, viewedTakeId: viewing }
  if (s.project) Object.assign(base, ctx.hooks.editorContext?.())
  api().publish(assistant.snapshot(base, s.project?.revision ?? 0, s.editorDirty || s.unsaved.length > 0))
}
/** A chain that ended since the last read: success offers to play the sequence, failure names the cut and the reason. */
export function announceChain(chain) {
  if (chain.status === 'completed') return toast(t({ ko: '이어 생성이 끝났어.', en: 'The chain is finished.' }), { action: { label: t({ ko: '보기', en: 'View' }), run: () => ctx.hooks.playSequence?.() } })
  if (chain.status === 'cancelled') return toast(t({ ko: '이어 생성을 취소했어.', en: 'Chain cancelled.' }))
  const step = chain.steps.find(item => item.status === 'failed'), name = nodeById(step?.cutId)?.data.name
  toast(`${t({ ko: '이어 생성이 멈췄어', en: 'The chain stopped' })}${name ? `: ${name}` : ''}${step?.error ?? chain.error ? ` · ${step?.error ?? chain.error}` : ''}`, { error: true })
}
/** Replaces the open project and announces what finished since the last read. */
export function setProject(next) {
  const prev = s.project
  s.project = next
  s.sel = s.sel.filter(id => nodeById(id))
  if (!nodeById(s.selection)) s.selection = s.sel.at(-1) ?? null
  if (s.open.length) s.open = s.open.filter(id => next.nodes.some(node => node.id === id))
  if (prev?.id === next.id && prev.takes && next.takes) {
    const before = new Map(prev.takes.map(take => [take.id, take.status]))
    for (const take of next.takes) if (take.status === 'completed' && before.has(take.id) && before.get(take.id) !== 'completed') {
      const name = nodeById(take.cutId)?.data.name
      toast(t({ ko: `${name ?? '컷'} 생성이 끝났어.`, en: `${name ?? 'The cut'} is generated.` }), { action: { label: t({ ko: '보기', en: 'View' }), run: () => ctx.hooks.focusNode?.(take.cutId, take.id) } })
    }
    const done = new Map((prev.exports ?? []).map(item => [item.id, item.status]))
    for (const item of next.exports ?? []) if (done.has(item.id) && !isTerminal(done.get(item.id)) && isTerminal(item.status)) {
      if (item.resultHash) toast(t({ ko: '내보내기가 끝났어.', en: 'Export finished.' }), { action: { label: t({ ko: '보기', en: 'View' }), run: () => item.timeline ? ctx.hooks.openFinished() : openDetail(item.resultHash) } })
      else if (item.status === 'failed') notice(item.error ?? t({ ko: '영상을 만들지 못했어.', en: 'Could not make the video.' }), true)
    }
    const running = new Set((prev.chains ?? []).filter(chain => !isTerminal(chain.status)).map(chain => chain.id))
    for (const chain of next.chains ?? []) if (isTerminal(chain.status) && running.has(chain.id)) announceChain(chain)
  }
  ctx.hooks.render?.()
  ctx.hooks.watchExports?.()
  ctx.hooks.watchChains?.()
}
/** A read that lands after the project was left (or another one opened) must not bring the old project back. */
async function readOpen(op, args) {
  const id = s.project?.id
  if (!id) return
  const next = await request(op, args)
  if (s.project?.id === id) setProject(next)
}
export async function reload() {
  await readOpen('read_canvas', { full: true })
  if (s.selection && nodeById(s.selection)) await request('read_node', { id: s.selection })
}
export async function edit(ops, revision = s.project.revision, origin = 'human') {
  const launch = ops.some(op => op.op === 'import_launch') ? s.launch : null
  // The server's import_launch is an image; a video that opened the page goes in as an ordinary video import.
  const prepared = ops.map(op => op.op === 'import_launch' ? { ...op, op: launch.kind === 'video' ? 'import_video' : op.op, name: op.name ?? ctx.launchName ?? names[launch.kind], ref: { source: 'library', compositeHash: launch.compositeHash } } : op)
  let result
  try { result = await request('apply_ops', { ops: prepared, expected_revision: revision, origin }) } catch (error) {
    // Optimistic moves and reorders were applied locally first; the server state (positions, order, revision) wins again.
    if (error.status !== 409) await reload().catch(() => {})
    throw error
  }
  if (origin === 'assistant') s.batch = result
  await reload()
  // The server places nodes for everyone (a chain, the assistant); the view follows only what this person's edit created.
  if (origin === 'human') {
    const created = result.applied.filter(item => { const type = item.op.op ?? item.op.type; return type === 'add_node' || type.startsWith('import_') }).at(-1)
    if (created && !s.timelineView) ctx.hooks.reveal?.(created.id)
  }
  if (origin === 'assistant') toast(t({ ko: `AI가 ${result.applied.length}건을 바꿨어.`, en: `AI made ${count(result.applied.length, 'change')}.` }))
  if (launch && result.applied.some(item => item.op.ref?.compositeHash === launch.compositeHash)) {
    s.launch = null
    ctx.hooks.render()
  }
  // The lastEdit pointer in rejectedMessage is for the assistant; a person only needs the reasons.
  if (result.rejected.length) {
    const reasons = result.rejected.map(item => origin === 'assistant' ? item.reason : named(item.reason, item.op)).join(' / ')
    throw origin === 'assistant' ? Object.assign(new Error(rejectedMessage(result)), { notice: reasons }) : new Error(reasons)
  }
  return result
}
/**
 * Saves one field. When the project moved on meanwhile (409; it was read again by then) the value is sent once more, so what a person wrote stays
 * in its field. When that very field had changed too, a notice says so and brings the other version back: by undoing the edit, or through
 * `restore(theirs)` for a field that is not part of the undo history.
 */
export async function saveField(stored, save, restore) {
  const before = JSON.stringify(stored())
  try { return await save() } catch (error) {
    if (error.status !== 409) throw error
    const theirs = stored(), result = await save()
    if (JSON.stringify(theirs) !== before) {
      const message = t({ ko: '다른 곳에서 바꾼 내용을 여기서 쓴 내용으로 덮었어.', en: 'What you entered here replaced a change made somewhere else.' })
      if (restore) toast(message, { key: 'undo', action: { label: t({ ko: '되돌리기', en: 'Undo' }), run: () => ui(() => restore(theirs)) } })
      else ctx.hooks.offerUndo(message)
    }
    return result
  }
}
export async function runCut(args = {}, op = 'run_cut') {
  const take = await request(op, { cut_id: args.cut_id ?? s.selection, ...args })
  delete s.viewTake[take.cutId ?? args.cut_id]
  await reload()
  const status = statusNames[take.status] ?? take.status
  toast(take.upscaleOf ? t({ ko: `업스케일 ${status}`, en: `Upscale ${status.toLowerCase()}` }) : t({ ko: `생성 ${status}`, en: `Generation ${status.toLowerCase()}` }))
  return take
}
export const RUN_ACTIONS = ['run', 'propose', 'approve', 'discard', 'retry', 'cancel', 'rerun-take', 'rerun-canvas', 'rerun-new', 'upscale', 'upscale-again']
export function lockRunButtons() {
  // A button locked because its cut is running stays disabled when the page's own run ends.
  for (const button of document.querySelectorAll('[data-action],[data-studio=generate]')) {
    if (button.dataset.studio === 'generate' || RUN_ACTIONS.includes(button.dataset.action)) button.disabled = s.runBusy || 'locked' in button.dataset
  }
}
export function launchRun(args = {}, op = 'run_cut') {
  if (s.runBusy) {
    if (args.origin === 'assistant') throw new Error('생성 요청을 처리 중이야. lastRun 상태를 먼저 읽어줘.')
    return Promise.resolve()
  }
  const captured = { cut_id: s.selection, requestId: uuid(), ...args }
  s.runBusy = true; lockRunButtons()
  const promise = task(async () => {
    const queued = captured.origin === 'assistant' ? captured : { ...captured, expected_revision: captured.expected_revision ?? s.project.revision }
    if (op === 'run_cut' && queued.mode === 'propose') queued.input_digest = (await request('read_node', { id: queued.cut_id })).preview.inputDigest
    return runCut(queued, op)
  }, { assistant: args.origin === 'assistant' })
  const unlock = () => { s.runBusy = false; lockRunButtons() }
  promise.then(unlock, unlock)
  return promise
}
export async function doCheck(args = {}) {
  s.checks = await request('check', { expected_revision: s.project.revision, ...args })
  ctx.hooks.showCheck()
  await reload(); return s.checks
}
export const refreshQueued = createRefreshQueue(() => task(() => readOpen('refresh')))

// ---- remembered project and viewport ----
let viewTimer, viewRevision = null, viewWrites = Promise.resolve()
// api.storage rejects a write that does not carry the stored revision, so the revision is tracked and writes run one at a time.
const writeView = () => viewWrites = viewWrites.then(async () => {
  try { viewRevision = (await ctx.api.storage.set('view', ctx.view, viewRevision))?.revision ?? null } catch {
    try { viewRevision = (await ctx.api.storage.set('view', ctx.view, (await ctx.api.storage.get('view')).revision ?? null))?.revision ?? null } catch (error) { notice(t({ ko: `화면 위치를 저장하지 못했어: ${error.message}`, en: `Could not save the view position: ${error.message}` }), true) }
  }
})
export async function loadView() {
  const stored = await ctx.api.storage.get('view').catch(() => null)
  viewRevision = stored?.revision ?? null
  if (stored?.value) ctx.view = { last: stored.value.last ?? null, views: stored.value.views ?? {}, inspector: stored.value.inspector ?? false, seq: stored.value.seq ?? true, seqH: stored.value.seqH ?? DOCK_H }
  // On a phone the panel would cover the canvas, so it opens only when asked for.
  s.inspectorOpen = ctx.view.inspector && !phone(); s.seqOpen = ctx.view.seq; s.seqH = ctx.view.seqH
  s.timelineView = stored?.value?.mode !== 'nodes'
}
/** Opens or closes the detail panel; `remember` keeps the choice for the next visit. */
export function showInspector(open, remember = true) {
  s.inspectorOpen = open
  if (remember && !phone()) { ctx.view.inspector = open; saveView() }
  holdBack('inspector', open && phone(), () => showInspector(false))
  ctx.hooks.renderInspector?.()
  // The panel narrows the canvas; the selected node moves out from under it.
  if (open && s.selection && !s.timelineView) ctx.hooks.reveal?.(s.selection)
}
/** Remembers the open project and viewport; `now` writes before a page navigation. `leaving` keeps the viewport but forgets the project as the one to reopen. */
export function saveView(now = false, leaving = false) {
  clearTimeout(viewTimer)
  ctx.view.last = leaving ? null : s.project?.id ?? null
  ctx.view.mode = s.timelineView ? 'timeline' : 'nodes'
  if (s.project) {
    delete ctx.view.views[s.project.id]
    // `open` lists the extracted frames the person pulled out of their links as cards.
    ctx.view.views[s.project.id] = { x: s.x, y: s.y, zoom: s.zoom, ...(phone() ? { phone: true } : {}), ...(s.open.length ? { open: s.open } : {}), ...(s.locks.length ? { locks: s.locks } : {}) }
  }
  if (now) return writeView()
  viewTimer = setTimeout(writeView, 250)
}
/** Pins frames to the canvas as cards (an extraction made with 연결 안 함). */
export function pinFrames(ids) {
  s.open = [...new Set([...s.open, ...ids])]
  saveView()
}
/** A project that no longer exists keeps no remembered viewport. */
export function forgetProject(id) {
  delete ctx.view.views[id]
  if (ctx.view.last === id) ctx.view.last = null
  return saveView(true)
}
// Navigating away reloads the page, so edits still queued must land first. An account without library pages sees the item here.
export const openDetail = async hash => { if (!ctx.api.supports('navigation.images')) return ctx.hooks.viewItem(hash); await task(() => {}); await saveView(true); await ctx.api.navigation.open(`/images/${hash}`) }

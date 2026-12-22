import { createAssistantState } from './assistant-state.mjs'
import { PORTS, GEN_PORTS, outputOf, roleOf, withResults, staleUpstream, isContinuation, activePorts, outdatedFrame } from './domain.mjs'
import { isTerminal, fraction, seconds } from './util.mjs'
import { t } from './lang.mjs'

export const DOCK_H = 212
// `sel` is the multi-selection; `selection` is the primary node the inspector and assistant follow. `open` lists the extracted
// frames the person pulled out as cards (the project's stored view keeps it); `edges` is 'all' sources' lines or only the selection's.
export const s = {
  project: null, projects: [], projectTotal: 0, nextOffset: null, home: { query: '', sort: 'updated', archived: false, loading: false, first: true, error: '' },
  sel: [], selection: null, edgeSel: null, edges: 'all', x: 24, y: 24, zoom: 1, placed: true, open: [], locks: [], ghostEdge: null,
  launch: null, checks: null, tab: 'detail', batch: null, runBusy: false, timelineView: true, editorDirty: false,
  // '' while everything is saved, else 'saving' (told only once it takes a while) or 'failed' while `unsaved` holds edits that did not get through.
  saveState: '', unsaved: [],
  wf: null, viewTake: {}, inspectorOpen: false, seqOpen: true, seqH: DOCK_H,
  // The detail panel's own view state, kept across redraws: expanded rows (`edge:<id>`, `take:<id>`), the prompt tab, textarea height and
  // 안 쓰는 연결 group the person opened or closed of each node, and the caret of the prompt texts (a chip inserts there after the field lost the focus).
  insp: { expanded: new Set(), tab: {}, height: {}, unused: {}, caret: {} },
}
// hooks let lower modules call the renderers without importing them (no import cycles).
export const ctx = { api: null, hooks: {}, launchName: null, view: { last: null, views: {}, inspector: false, seq: true, seqH: DOCK_H } }
// The server's read of the selected node arrives after the selection is drawn; what shows it (the inspector's checks and guide,
// the card's warning badge) redraws when it does.
let nodeDetail = null
Object.defineProperty(s, 'nodeDetail', { enumerable: true, get: () => nodeDetail, set(value) { nodeDetail = value; if (value) ctx.hooks.nodeRead?.() } })
export const assistant = createAssistantState()
export const nodeById = id => s.project?.nodes?.find(node => node.id === id)
export const selected = () => nodeById(s.selection)
export const cuts = () => s.project?.nodes?.filter(node => node.kind === 'cut') ?? []
export const takesOf = cutId => (s.project?.takes ?? []).filter(take => take.cutId === cutId)
/** A take listed outside its own cut is titled by the cut and its ordinal; the workflow name is only secondary text. */
export function takeTitle(take) {
  const cut = s.project?.nodes?.find(node => node.id === take.cutId)
  return cut ? `${cut.data.name} · ${takeName(take)}` : take.label
}
/** "테이크 2": a take by its place among its cut's takes. */
export const takeName = take => `${t({ ko: '테이크', en: 'Take' })} ${takesOf(take.cutId).findIndex(item => item.id === take.id) + 1}`
export const profileOf =cut => s.project?.profiles?.find(profile => profile.id === cut?.data.profileId)
/** The kind each input slot takes: a cut's typed slots and a generation node's image slots. */
export const SLOT_KINDS = { ...PORTS, ...GEN_PORTS }
/** The account's settings library (it rides on every project read) as the settings of one use: `cut` (Director), `upscale` or `gen`. */
export const settingsOf = role => (s.project?.profiles ?? []).filter(profile => roleOf(profile) === role)
/** Generation nodes' settings (workflow or NovelAI). */
export const genProfiles = () => settingsOf('gen')
const DEFAULT_KEYS = { cut: 'cutProfileId', upscale: 'upscaleProfileId' }
/** The account's default setting of a use, while it is still in the library. */
export const defaultOf = role => settingsOf(role).find(profile => profile.id === s.project?.settings?.[DEFAULT_KEYS[role]]) ?? null
/** The setting a new or unset cut gets: the default one, else the library's only cut setting (the server gives it the same). */
export const cutDefault = () => defaultOf('cut') ?? (settingsOf('cut').length === 1 ? settingsOf('cut')[0] : null)
/** The upscale setting a cut's upscale uses: its own, else the default one (a cut that names a deleted setting follows the default too); null when there is none to use. */
export const upscaleSettingOf = cut => settingsOf('upscale').find(profile => profile.id === cut.data.upscaleProfileId) ?? defaultOf('upscale')
/** What a node feeds into a slot: a generation node's result kind (null until it has a profile), a frame is an image, a cut a video. */
export function outputKind(node) {
  if (node.kind === 'gen') { const profile = profileOf(node); return profile ? outputOf(profile) : null }
  return node.kind === 'frame' ? 'image' : node.kind === 'cut' ? 'video' : node.kind
}
/** A take's result kind; cut takes carry none and are videos. */
export const takeOutput = take => take.output ?? 'video'
/** A generation node's image inputs: the connections in slot order and the profile's image fields they fill. */
export function genInputs(node) {
  const edges = (s.project?.edges ?? []).filter(edge => edge.to === node.id).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
  return { edges, fields: profileOf(node)?.imageFieldIds ?? [] }
}
const finishedTakes = () => (s.project?.takes ?? []).filter(take => take.resultHash).length
const stamps = new WeakMap()
/** True while a server read or check is still about the canvas on screen: a take finishing changes no revision, but it can change a check. */
export function current(read) {
  if (!read) return false
  if (!stamps.has(read)) stamps.set(read, { revision: read.revision ?? s.project.revision, finished: finishedTakes() })
  const stamp = stamps.get(read)
  return stamp.revision === s.project.revision && stamp.finished === finishedTakes()
}
/** The server's check { errors, warnings } of a cut or generation node: the read of the open node, else the last full check. Nothing is judged here. */
export function checkOf(node) {
  if (s.nodeDetail?.node.id === node.id && s.nodeDetail.preview?.checks && current(s.nodeDetail)) return s.nodeDetail.preview.checks
  return current(s.checks) ? s.checks.cuts.find(item => item.id === node.id) ?? null : null
}
// The stale-input rule compares the upstream results recorded on a node's representing take (its snapshot) with each generation node's current result (what
// withResults adds): all of it is in the project the page loaded, so it runs here on every load with no check and no server call. The copy is made once per loaded project.
let resultsView = null
function staleOf(node) {
  if (resultsView?.project !== s.project) resultsView = { project: s.project, view: withResults(s.project), warnings: new Map() }
  if (!resultsView.warnings.has(node.id)) resultsView.warnings.set(node.id, staleUpstream(resultsView.view, node))
  return resultsView.warnings.get(node.id)
}
/** The stale-input warnings of a cut or generation node (its result was made from a generation node's older result): the server's own check when it is current, else the same rule run on the loaded project. */
export const staleWarnings = node => checkOf(node)?.warnings.filter(warning => warning.code === 'stale-input' || warning.code === 'stale-frame') ?? staleOf(node)
export const staleWarning = node => staleWarnings(node)[0] ?? null
/** The take that stands for the cut: the one marked on the cut, else the latest with a result (an upscale take is one like any other; the server moves the mark to it). */
export function repTake(cut) {
  const takes = takesOf(cut.id)
  return takes.find(take => take.id === cut.data.pickTakeId && take.resultHash) ?? takes.filter(take => take.resultHash).at(-1) ?? null
}
/** The take a frame for another cut is taken from: an upscale stands for the generated take it came from, so frames keep the native size. */
export function frameTake(cut) {
  const take = repTake(cut)
  return take?.upscaleOf ? takesOf(cut.id).find(item => item.id === take.upscaleOf) : take
}
/** What a running take is doing, in the words of the card: finishing, upscaling or generating. */
export const runningWord = take => finishing(take) ? t({ ko: '마무리 중', en: 'Finishing' }) : take.upscaleOf ? t({ ko: '업스케일 중', en: 'Upscaling' }) : t({ ko: '생성 중', en: 'Generating' })
/** A completed take whose result is not there yet: the server is still finishing it while it has a history row and has not given up on it. */
export const finishing = take => take.status === 'completed' && !take.resultHash && Boolean(take.historyId) && !take.postprocessFailed && !take.error
/** A failed take, or a completed one that will never have a result (no output, or its postprocessing failed). */
export const failedTake = take => take.status === 'failed' || take.status === 'completed' && !take.resultHash && !finishing(take)
const working = take => !isTerminal(take.status) && take.status !== 'proposed' || finishing(take)
/** The take shown on the node: the one picked with the switcher, else a running one, else the representing one. */
export function shownTake(cut) {
  const takes = takesOf(cut.id).filter(take => take.status !== 'discarded')
  return takes.find(take => take.id === s.viewTake[cut.id]) ?? takes.filter(working).at(-1) ?? repTake(cut) ?? takes.at(-1) ?? null
}
/** Cut IDs in sequence order; cuts the sequence does not list yet follow in canvas order. */
export function cutOrder() {
  const all = cuts().map(cut => cut.id), seq = [...new Set(s.project?.sequence ?? [])].filter(id => all.includes(id))
  return [...seq, ...all.filter(id => !seq.includes(id))]
}
export const prevCut = cut => { const order = cutOrder(); return nodeById(order[order.indexOf(cut.id) - 1]) }

// ---- the running 이어 생성 and the one state vocabulary of a cut (the canvas card and the sequence dock both read it) ----
export const activeChain = () => (s.project?.chains ?? []).find(chain => !isTerminal(chain.status))
export const stepOf = cut => activeChain()?.steps.find(step => step.cutId === cut.id)
const WAITING = ['queued', 'pending', 'preparing', 'submitting', 'starting']
/** { key: empty|done|waiting|queued|generating|current|failed|proposed, word, ratio, take, step } */
export function cutState(cut) {
  const takes = takesOf(cut.id).filter(take => take.status !== 'discarded'), chain = activeChain(), step = stepOf(cut)
  const live = takes.filter(working).at(-1), last = takes.at(-1), ratio = live && !finishing(live) ? fraction(live.progress) : null
  const percent = ratio === null ? '' : ` ${Math.round(ratio * 100)}%`
  if (step && chain.current === cut.id && ['extracting', 'generating'].includes(step.status)) return { key: 'current', word: `${t({ ko: '이어 생성', en: 'Chain' })} ${chain.steps.indexOf(step) + 1}/${chain.steps.length}`, ratio, take: live ?? null, step }
  if (live) return WAITING.includes(live.status) ? { key: 'queued', word: live.upscaleOf ? t({ ko: '업스케일 대기 중', en: 'Upscale queued' }) : t({ ko: '대기 중', en: 'Queued' }), ratio, take: live, step } : { key: 'generating', word: `${runningWord(live)}${percent}`, ratio, take: live, step }
  if (step?.status === 'pending') return { key: 'waiting', word: t({ ko: '대기', en: 'Waiting' }), ratio: null, take: null, step }
  if (last?.status === 'proposed') return { key: 'proposed', word: t({ ko: '승인 대기', en: 'Needs approval' }), ratio: null, take: last, step }
  // A cancelled latest take is not a result and not a failure: the cut reads as it did before the run (done by an earlier take, or empty).
  if (last && failedTake(last)) return { key: 'failed', word: last.upscaleOf ? t({ ko: '업스케일 실패', en: 'Upscale failed' }) : t({ ko: '실패', en: 'Failed' }), ratio: null, take: last, step }
  const rep = repTake(cut)
  return rep ? { key: 'done', word: '', ratio: null, take: rep, step } : { key: 'empty', word: '', ratio: null, take: null, step }
}

/** An upscale take that ended with no result (failed, cancelled): its 다시 업스케일 runs it again with its own setting, from its source. */
export const upscaleRetry = take => Boolean(take.upscaleOf) && !take.resultHash && isTerminal(take.status)
/** True while a take of the cut runs or waits (an upscale too) or a chain is generating it: nothing new, an upscale included, starts on it then. */
export const cutRunning = cut => ['queued', 'generating', 'current'].includes(cutState(cut).key)

// ---- extracted frames: a frame taken from another cut's result is a link, not a card ----
/** The cut and take an extracted frame came from, when both are still in this project (a duplicated project's frames point to takes that are not). */
export function frameSource(node) {
  const takeId = node.kind === 'frame' ? node.data.origin?.takeId : null
  const take = takeId && s.project.takes.find(item => item.id === takeId), cut = take && nodeById(take.cutId)
  return cut?.kind === 'cut' ? { cut, take } : null
}
/** card: a node on the canvas · link: folded into an edge between two cuts · tray: extracted and not used anywhere. */
export function frameRole(node) {
  const origin = node.kind === 'frame' ? node.data.origin : null
  if (!origin || s.open.includes(node.id)) return 'card'
  const outgoing = s.project.edges.filter(edge => edge.from === node.id), source = frameSource(node)
  if (source) return !outgoing.length ? 'tray' : outgoing.some(edge => edge.to === source.cut.id) ? 'card' : 'link'
  if (origin.takeId) return 'card'
  return !outgoing.length && nodeById(origin.nodeId) ? 'tray' : 'card'
}
export const trayFrames = () => (s.project?.nodes ?? []).filter(node => frameRole(node) === 'tray')
/**
 * Every edge that comes from a folded frame: { edge, frame, source, take, target, stale }.
 * `withOpen` also counts frames pulled out as cards, which still chain their cuts.
 */
export function allLinks(withOpen = false) {
  const links = []
  for (const edge of s.project?.edges ?? []) {
    const frame = nodeById(edge.from)
    if (frame?.kind !== 'frame') continue
    if (frameRole(frame) !== 'link' && !(withOpen && s.open.includes(frame.id) && frameSource(frame) && frameSource(frame).cut.id !== edge.to)) continue
    const { cut: source, take } = frameSource(frame), target = nodeById(edge.to)
    // An upscale of the cut's result does not make a frame taken from the generated take stale (either side may be the upscale).
    if (target) links.push({ edge, frame, source, take, target, stale: outdatedFrame(s.project, source, take) })
  }
  return links
}
/** True when an edge is its cut's continuation link: a frame of the cut right before it in sequence order on its start slot, or its last frame among the reference images.
 *  Whatever the cut's mode: a new continuation replaces it on either slot. */
export const continues = edge => Boolean(s.project) && isContinuation(s.project, edge)
/** True when an edge shows its cut as continued: a continuation link on a slot the cut's mode uses. One left on a slot the mode ignores is a stray
 *  the cut does not generate from, so the cut still offers to continue (which replaces it). */
export const activeContinuation = edge => continues(edge) && activePorts(nodeById(edge.to)?.data.mode).includes(edge.port)
const FIELD_NAMES = { prompt: t({ ko: '프롬프트', en: 'prompt' }), raw: t({ ko: '원문', en: 'raw prompt' }) }
const INTO = { start: t({ ko: '시작 프레임으로', en: 'the start frame' }), ref_image: t({ ko: '참조 이미지로', en: 'the reference images' }) }
const cutName = id => nodeById(id)?.data.name ?? t({ ko: '컷', en: 'the cut' })
/** The one text change the server makes by itself (a `promptChange`): a replaced continuation frame's @mentions renamed to the new frame, as a toast line. */
export function promptChangeText(change) {
  const cut = cutName(change.cutId), field = FIELD_NAMES[change.field] ?? FIELD_NAMES.prompt
  return t({ ko: `${cut}의 ${field}에서 앞 컷 프레임 이름을 바꿨어: @${change.renamed} → @${change.name}`, en: `Renamed the previous cut's frame in the ${field} of ${cut}: @${change.renamed} → @${change.name}` })
}
/** A continuation link that followed its cut's new mode (a `continuationMove`). */
export const moveText = move => t({ ko: `${cutName(move.cutId)}의 앞 컷 프레임을 ${INTO[move.to] ?? move.to} 옮겼어.`, en: `Moved the previous cut's frame to ${INTO[move.to] ?? move.to} of ${cutName(move.cutId)}.` })
/** The cut's continuation link on a slot its mode uses, as allLinks gives it ({ edge, frame, source, take, target, stale }), or null. */
export const continuationOf = cut => allLinks(true).find(link => link.target.id === cut.id && activeContinuation(link.edge)) ?? null
const POSITIONS = { first: t({ ko: '처음', en: 'first' }), middle: t({ ko: '가운데', en: 'middle' }), last: t({ ko: '마지막', en: 'last' }) }
/** "Cut 1 · 마지막": which cut, and where in it, a frame was taken from. */
export function frameLabel(frame) {
  const origin = frame.data.origin, source = frameSource(frame)?.cut ?? nodeById(origin?.nodeId)
  const where = POSITIONS[origin?.position] ?? (origin?.seconds != null ? seconds(origin.seconds) : origin?.frame_index != null ? t({ ko: `${origin.frame_index}번`, en: `#${origin.frame_index}` }) : '')
  return [source?.data.name, where].filter(Boolean).join(' · ') || frame.data.name
}

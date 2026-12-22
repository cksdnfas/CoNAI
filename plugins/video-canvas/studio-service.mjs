import { randomUUID } from 'node:crypto'
import { t } from './lang.mjs'
import { expected, fail, resultRef, sameValue, staleUpstream } from './domain.mjs'
import { applyTimeline, timelinePlan } from './timeline.mjs'
import { timelinePage } from './assistant-state.mjs'
import { probeDuration, probePeaks, renderTimeline } from './render.mjs'

const ended = status => ['completed', 'failed', 'cancelled'].includes(status)

const INTERRUPTED = { ko: '내보내기가 중단됐어. 다시 시작해줘.', en: 'The export was interrupted. Start it again.' }
const EXPIRED = { ko: '내보내기 기록이 만료됐어. 라이브러리에서 결과를 확인해줘.', en: 'The record of this export has expired. Look for the result in the Library.' }

export function createEditor(conai, store, ownerOf, pause, { startJob, startedIn, textFor }) {
  // Old Director takes have a requested length on the cut, but no measured length on the take.
  async function measure(owner, project, signal, actions = [], limit = Infinity) {
    if (!project.takes.some(t => t.resultHash && t.output !== 'image' && !(t.resultDuration > 0))) return
    const needed = new Set()
    for (const clip of timelinePlan(project).clips) if (clip.takeId) needed.add(clip.takeId)
    for (const action of actions) {
      const id = action?.takeId ?? action?.fields?.takeId
      if (id) needed.add(id)
    }
    const missing = project.takes.filter(t => needed.has(t.id) && t.resultHash && t.output !== 'image' && !(t.resultDuration > 0))
    for (const take of missing.slice(0, limit)) {
      signal?.throwIfAborted()
      try {
        const media = await conai.media.resolve(resultRef(take))
        if (!media.path) continue
        const duration = await probeDuration(media.path, signal)
        store.setTake(owner, project.id, take.id, { resultDuration: duration })
        take.resultDuration = duration
      } catch {
        signal?.throwIfAborted()
        // An inaccessible source must not stop a person from opening the project and removing it.
      }
    }
  }

  async function read(owner, project, args, signal) {
    await measure(owner, project, signal)
    return { projectId: project.id, revision: project.revision, ...store.editorState(project), ...timelinePage(timelinePlan(project), args) }
  }

  async function edit(owner, project, args, actor, signal) {
    expected(project, args.expected_revision)
    const actions = typeof args.actions === 'string' ? JSON.parse(args.actions) : args.actions
    if (!Array.isArray(actions) || !actions.length) fail(t({ ko: '타임라인 편집 목록이 필요해.', en: 'actions must list at least one timeline edit.' }))
    const step = actions.length === 1 && ['undo', 'redo'].includes(actions[0]?.op)
    let next, selection = null, applied
    if (step) {
      if (Object.keys(actions[0]).length !== 1) fail(t({ ko: '되돌리기와 다시 실행에는 op만 넣어줘.', en: 'undo and redo take nothing but op.' }))
      next = store.step(owner, project, actions[0].op === 'redo')
    } else {
      await measure(owner, project, signal, actions)
      const result = applyTimeline(project, actions, randomUUID)
      if (sameValue(project.timeline, result.timeline)) {
        const clip = timelinePlan(project).clips.find(c => c.id === result.selection)
        if (clip?.track === 'text' && actor === 'assistant') fail(t({ ko: `현재 자막 구간은 ${clip.at}~${clip.end}초야. 같은 자막의 id로 set을 쓰고 fields.end에 종료 시각을 넣어줘. 자막을 지울 필요는 없어.`,
          en: `This caption runs from ${clip.at}s to ${clip.end}s. Use set with its id and give the new end in fields.end. There is no need to remove it.` }))
        fail(clip ? t({ ko: `클립에서 바뀐 게 없어: ${clip.name}`, en: `Nothing changed in the clip: ${clip.name}` }) : t({ ko: '타임라인에서 바뀐 게 없어.', en: 'Nothing changed in the timeline.' }))
      }
      selection = result.selection
      signal?.throwIfAborted()
      applied = result.applied
      next = store.saveTimeline(owner, project, result.timeline, actor === 'assistant' ? { actor, ops: applied } : null)
    }
    const plan = timelinePlan(next), clip = plan.clips.find(c => c.id === selection)
    return { projectId: project.id, revision: next.revision, selection, duration: plan.duration, count: plan.clips.length,
      ...(clip && { clipRange: { track: clip.track, at: clip.at, end: clip.end } }),
      // The history is one for the timeline and the canvas, so a step may have changed cuts, sources or links.
      ...(step && { canvas: ['nodes', 'edges'].some(key => !sameValue(project[key], next[key])) }),
      applied: actions.map((op, i) => ({ ...applied?.[i], op })), rejected: [], ...store.editorState(next) }
  }

  const plans = new Map()
  async function start(owner, project, args, signal) {
    expected(project, args.expected_revision)
    if (args.cut_ids !== undefined) fail(t({ ko: '타임라인 전체를 내보낼 때는 cut_ids를 빼줘.', en: 'Leave out cut_ids to export the whole timeline.' }))
    const key = args.request_id
    if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(key))) fail(t({ ko: '내보내기 요청 ID가 올바르지 않아.', en: 'The export request ID is not valid.' }))
    await measure(owner, project, signal)
    const plan = timelinePlan(project), main = plan.clips.filter(clip => clip.track === 'video')
    if (!main.length) fail(t({ ko: '주 영상 트랙에 영상이나 이미지를 넣어줘.', en: 'Add a video or an image to the main video track first.' }))
    const pending = plan.clips.find(clip => clip.kind !== 'text' && !clip.ref)
    if (pending?.unfit) fail(t({ ko: `‘${pending.name}’의 결과가 타임라인 트랙과 안 맞아. 생성 설정을 바꾸거나 클립을 빼줘.`, en: `The result of “${pending.name}” does not fit its timeline track. Change its settings or remove the clip.` }))
    if (pending) fail(t({ ko: `‘${pending.name}’의 생성 결과가 없어. 생성한 뒤 다시 시도하거나 클립을 빼줘.`, en: `“${pending.name}” has no result yet. Generate it or remove the clip, then try again.` }))
    const now = store.get(owner, project.id)
    expected(now, project.revision)
    const previous = now.exports.find(e => e.timeline && key && e.requestId === key)
    if (previous && previous.revision !== project.revision) fail(t({ ko: '다른 편집에 사용한 내보내기 요청 ID야.', en: 'This export request ID was already used for another edit.' }), 409)
    if (previous) return previous
    const active = now.exports.find(e => e.timeline && !ended(e.status))
    if (active) {
      if (active.revision === project.revision) return active
      fail(t({ ko: '이전 편집본을 내보내는 중이야. 완료하거나 취소한 뒤 다시 시도해줘.', en: 'An earlier version is still being exported. Wait for it to finish or cancel it, then try again.' }), 409)
    }
    signal?.throwIfAborted()
    const id = randomUUID()
    const sources = new Set(main.map(c => c.nodeId))
    const warnings = project.nodes.filter(n => n.kind === 'cut' && sources.has(n.id)).flatMap(n => staleUpstream(project, n).filter(w => w.code === 'stale-frame').map(w => n.data.name + ' · ' + w.message))
    store.addExport(owner, project.id, { id, timeline: true, requestId: key, revision: project.revision,
      status: 'starting', jobId: null, resultHash: null, duration: plan.duration, cutIds: [...sources], takeIds: main.map(c => c.takeId ?? null), warnings, ...startedIn() })
    // The job uses exactly the selected sources even if the editor keeps working during the render.
    plans.set(id, plan)
    try {
      const job = await startJob('video-canvas-render:' + id, { project_id: project.id, export_id: id })
      return store.setExport(owner, project.id, id, { jobId: job.jobId })
    } catch (error) {
      plans.delete(id)
      store.removeExport(owner, project.id, id)
      throw error
    }
  }

  async function run({ project_id: projectId, export_id: id }, context) {
    const owner = ownerOf(context.account), plan = plans.get(id)
    plans.delete(id)
    if (!plan) fail(t(INTERRUPTED))
    store.setExport(owner, projectId, id, { jobId: context.jobId, status: 'running' })
    try {
      const result = await renderTimeline(conai, plan, context)
      store.setExport(owner, projectId, id, { ...result, status: 'completed', progress: { percentage: 100, processed: 100, total: 100 } })
      return { id, ...result }
    } catch (error) {
      const cancelled = context.signal.aborted
      store.setExport(owner, projectId, id, { status: cancelled ? 'cancelled' : 'failed', error: cancelled ? null : error.message })
      throw error
    }
  }

  async function wait(owner, projectId, id, seconds, signal, cancel) {
    const deadline = Date.now() + seconds * 1000
    for (;;) {
      const item = store.exportJob(owner, projectId, id)
      if (ended(item.status)) return item
      let job
      if (!item.jobId) {
        if (plans.has(id)) return item
        job = { status: 'failed', error: textFor(item, INTERRUPTED) }
      } else {
        try { job = await (cancel ? conai.jobs.cancel(item.jobId) : conai.jobs.get(item.jobId)) }
        catch (error) {
          if (![404, 410].includes(error.status)) throw error
          job = { status: 'failed', error: textFor(item, EXPIRED) }
        }
      }
      const latest = store.exportJob(owner, projectId, id)
      if (ended(latest.status)) return latest
      const changed = { status: job.status, progress: job.progress, error: job.error, ...(job.result?.resultHash ? { resultHash: job.result.resultHash } : {}) }
      if (ended(job.status)) plans.delete(id)
      if (ended(job.status) || cancel || Date.now() >= deadline) return store.setExport(owner, projectId, id, changed)
      await pause(Math.min(1000, deadline - Date.now()), signal)
    }
  }

  async function waveform(project, id, signal) {
    const clip = timelinePlan(project).clips.find(c => c.id === id)
    if (!clip?.ref || !['audio', 'video'].includes(clip.kind)) return []
    const media = await conai.media.resolve(clip.ref)
    if (clip.fingerprint && media.fingerprint !== clip.fingerprint) fail(t({ ko: `소재가 변경됐어: ${clip.name}. 체크에서 확인해줘.`, en: `The file of “${clip.name}” changed after it was imported. Run a check.` }), 409)
    return probePeaks(media.path, signal)
  }
  return { read, edit, measure, start, wait, run, waveform }
}

import { randomUUID } from 'node:crypto'
import { expected, fail, resultRef, sameValue, staleUpstream } from './domain.mjs'
import { applyTimeline, timelinePlan } from './timeline.mjs'
import { timelinePage } from './assistant-state.mjs'
import { probeDuration, probePeaks, renderTimeline } from './render.mjs'

const ended = status => ['completed', 'failed', 'cancelled'].includes(status)

export function createEditor(conai, store, ownerOf, pause) {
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
    if (!Array.isArray(actions) || !actions.length) fail('타임라인 편집 목록이 필요해.')
    const step = actions.length === 1 && ['undo', 'redo'].includes(actions[0]?.op)
    let next, selection = null, applied
    if (step) {
      if (Object.keys(actions[0]).length !== 1) fail('되돌리기와 다시 실행에는 op만 넣어줘.')
      next = store.stepTimeline(owner, project, actions[0].op === 'redo')
    } else {
      await measure(owner, project, signal, actions)
      const result = applyTimeline(project, actions, randomUUID)
      if (sameValue(project.timeline, result.timeline)) {
        const clip = timelinePlan(project).clips.find(c => c.id === result.selection)
        if (clip?.track === 'text') fail(`현재 자막 구간은 ${clip.at}~${clip.end}초야. 같은 자막의 id로 set을 쓰고 fields.end에 종료 시각을 넣어줘. 자막을 지울 필요는 없어.`)
        fail('바뀐 클립이 없어.')
      }
      selection = result.selection
      signal?.throwIfAborted()
      applied = result.applied
      next = store.saveTimeline(owner, project, result.timeline, actor === 'assistant' ? { actor, ops: applied } : null)
    }
    const plan = timelinePlan(next), clip = plan.clips.find(c => c.id === selection)
    return { projectId: project.id, revision: next.revision, selection, duration: plan.duration, count: plan.clips.length,
      ...(clip && { clipRange: { track: clip.track, at: clip.at, end: clip.end } }),
      applied: actions.map((op, i) => ({ ...applied?.[i], op })), rejected: [], ...store.editorState(next) }
  }

  const plans = new Map()
  async function start(owner, project, args, signal) {
    expected(project, args.expected_revision)
    if (args.cut_ids !== undefined) fail('타임라인 전체를 내보낼 때는 cut_ids를 빼줘.')
    const key = args.request_id
    if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,100}$/.test(key))) fail('내보내기 요청 ID가 올바르지 않아.')
    await measure(owner, project, signal)
    const plan = timelinePlan(project), main = plan.clips.filter(clip => clip.track === 'video')
    if (!main.length) fail('주 영상 트랙에 영상이나 이미지를 넣어줘.')
    const pending = plan.clips.find(clip => clip.kind !== 'text' && !clip.ref)
    if (pending) fail(`‘${pending.name}’의 생성 결과가 없어. 생성한 뒤 다시 시도하거나 클립을 빼줘.`)
    const now = store.get(owner, project.id)
    expected(now, project.revision)
    const previous = now.exports.find(e => e.timeline && key && e.requestId === key)
    if (previous && previous.revision !== project.revision) fail('다른 편집에 사용한 내보내기 요청 ID야.', 409)
    if (previous) return previous
    const active = now.exports.find(e => e.timeline && !ended(e.status))
    if (active) {
      if (active.revision === project.revision) return active
      fail('이전 편집본을 내보내는 중이야. 완료하거나 취소한 뒤 다시 시도해줘.', 409)
    }
    signal?.throwIfAborted()
    const id = randomUUID()
    const sources = new Set(main.map(c => c.nodeId))
    const warnings = project.nodes.filter(n => n.kind === 'cut' && sources.has(n.id)).flatMap(n => staleUpstream(project, n).filter(w => w.code === 'stale-frame').map(w => n.data.name + ' · ' + w.message))
    store.addExport(owner, project.id, { id, timeline: true, requestId: key, revision: project.revision,
      status: 'starting', jobId: null, resultHash: null, duration: plan.duration, cutIds: [...sources], takeIds: main.map(c => c.takeId ?? null), warnings })
    // The job uses exactly the selected sources even if the editor keeps working during the render.
    plans.set(id, plan)
    try {
      const job = await conai.jobs.start({ requestId: 'video-canvas-render:' + id, data: { project_id: project.id, export_id: id } })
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
    if (!plan) fail('내보내기가 중단됐어. 다시 시작해줘.')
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
        job = { status: 'failed', error: '내보내기가 중단됐어. 다시 시작해줘.' }
      } else {
        try { job = await (cancel ? conai.jobs.cancel(item.jobId) : conai.jobs.get(item.jobId)) }
        catch (error) {
          if (![404, 410].includes(error.status)) throw error
          job = { status: 'failed', error: '내보내기 기록이 만료됐어. 라이브러리에서 결과를 확인해줘.' }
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
    if (clip.fingerprint && media.fingerprint !== clip.fingerprint) fail('소재가 변경됐어. 체크에서 확인해줘.', 409)
    return probePeaks(media.path, signal)
  }
  return { read, edit, measure, start, wait, run, waveform }
}

// Sent jobs and their images: the strip or thumbnails on a wide screen, the results tab on a narrow one, and the preview.
import { appUrl, errorText, patch } from './conai-plugin.js'
import { icon } from './icons.js'
import { t } from './lang.js'
import { stringifyLayout } from './layout.js'

const $ = (id) => document.getElementById(id)
const esc = (value) => String(value ?? '').replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char])
const TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const STATUS_LABEL = {
  queued: t({ ko: '대기 중', en: 'Queued' }), dispatching: t({ ko: '보내는 중', en: 'Sending' }), running: t({ ko: '생성 중', en: 'Generating' }),
  completed: t({ ko: '마무리 중', en: 'Finishing' }), failed: t({ ko: '실패', en: 'Failed' }), cancelled: t({ ko: '취소됨', en: 'Cancelled' }),
}
const CANCEL = t({ ko: '취소', en: 'Cancel' }), FORGET = t({ ko: '목록에서 지우기', en: 'Remove from list' })
/** Stored as the reason of a job the queue no longer has. */
const GONE = '큐에서 이 작업을 찾을 수 없어.'
const MAX_JOBS = 50
const HOUR = 3_600_000

const jsonInit = (method, payload) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
const isActive = (job) => !TERMINAL.has(job.status)
const isFailed = (job) => job.status === 'failed' || (Boolean(job.error) && !isActive(job))

/** The common reasons in the app's language; '' for any other. */
export function knownReason(reason) {
  if (reason === GONE) return t({ ko: GONE, en: 'This job is no longer in the queue.' })
  if (/no active linked comfyui|no .*comfyui server/i.test(reason)) return t({ ko: '연결된 ComfyUI 서버가 없어.', en: 'No ComfyUI server is connected.' })
  if (/fetch failed|econnrefused|enotfound|etimedout/i.test(reason)) return t({ ko: 'ComfyUI 서버에 연결하지 못했어.', en: 'Could not reach the ComfyUI server.' })
  return ''
}
/** Any other reason is shown as it came: it says more than a general sentence. */
const reasonOf = (job) => knownReason(job.error) || String(job.error ?? '').trim() || t({ ko: '이유를 알려 주지 않았어.', en: 'No reason was given.' })
const jobName = (job) => t({ ko: `작업 #${job.id}`, en: `Job #${job.id}` })
/** The size of the picture that was made, for its frame. The boxes of `job.layout` belong to `job.size`, which a workflow may have scaled. */
const madeSize = (job) => job.made ?? job.size

/**
 * `save(jobs)` stores the list, `changed()` tells the page the list or a count is new, `edit(job, hash)` opens a result in the editor
 * and `open(hash)` its detail page (false for an account that has none). `mode()` is 'strip', 'thumbs' or 'panel'.
 */
export function createResults({ api, state, call, save, changed, edit, open, mode }) {
  const host = $('results'), preview = $('preview'), form = $('preview-form')
  let shown = null

  /** One entry per result image, or one for a job without an image. */
  const entries = () => state.jobs.flatMap((job) => (job.hashes.length ? job.hashes.map((hash) => ({ key: `${job.id}:${hash}`, job, hash })) : [{ key: String(job.id), job, hash: null }]))
  const entry = (key) => entries().find((item) => item.key === key)

  // ---- drawing --------------------------------------------------------------------------------------------------

  const statusOf = (job) => {
    if (isFailed(job)) return { label: STATUS_LABEL.failed, tone: 'destructive' }
    if (job.status === 'cancelled') return { label: STATUS_LABEL.cancelled, tone: '' }
    if (job.cancelRequested) return { label: t({ ko: '취소 중', en: 'Cancelling' }), tone: 'warn', busy: true }
    if (job.status === 'completed' && !jobNeedsWork(job)) return { label: t({ ko: '이미지 없음', en: 'No image' }), tone: '' }
    return { label: job.status === 'queued' && job.position > 0 ? t({ ko: `대기 ${job.position}번째`, en: `No. ${job.position} in queue` }) : STATUS_LABEL[job.status] ?? t({ ko: '진행 중', en: 'In progress' }), tone: 'warn', busy: true }
  }
  const retryButton = (job, look) => `<button type="button" class="${look}" data-retry="${job.id}"${job.retrying ? ' aria-busy="true"' : ''}>${t({ ko: '다시 시도', en: 'Try again' })}</button>`
  const canRetry = (job) => isFailed(job) || job.status === 'cancelled'

  function tileHtml({ key, job, hash }, look) {
    const name = jobName(job)
    if (hash) return `<button type="button" class="conai-media-card" data-preview="${key}" aria-label="${t({ ko: `${name} 결과 보기`, en: `Open the result of ${name}` })}"><span class="conai-media" style="--ratio:${madeSize(job).join(' / ')}"><img src="${appUrl(`/api/images/${hash}/thumbnail`)}" alt="" loading="lazy" draggable="false"></span></button>`
    const status = statusOf(job)
    if (look === 'thumbs') return `<button type="button" class="conai-media pending ${status.tone}" data-preview="${key}" data-tip="${name} · ${status.label}" aria-label="${name} ${status.label}">${status.busy ? '<span class="conai-spinner"></span>' : icon('alert')}</button>`
    return `<div class="conai-media pending" style="--ratio:${job.size[0]} / ${job.size[1]}">
      ${status.busy ? '<span class="conai-spinner"></span>' : ''}<span class="badge dot ${status.tone}">${status.label}</span>
      ${isFailed(job) ? `<button type="button" class="reason" data-preview="${key}" aria-label="${t({ ko: `${name} 실패 이유 보기`, en: `See why ${name} failed` })}">${esc(reasonOf(job))}</button>` : ''}
      <span class="toolbar">${canRetry(job) ? retryButton(job, '') : status.busy && !job.cancelRequested ? `<button type="button" data-cancel="${job.id}"${job.cancelling ? ' aria-busy="true"' : ''}>${CANCEL}</button>` : ''}<button type="button" class="conai-icon-button" data-forget="${key}" title="${FORGET}" aria-label="${t({ ko: `${name} 목록에서 지우기`, en: `Remove ${name} from the list` })}">${icon('trash')}</button></span></div>`
  }

  /** Redraws only the tiles that changed, so a poll keeps the images, the scroll position and the focus. */
  function fill(parent, htmls) {
    while (parent.children.length > htmls.length) parent.lastChild.remove()
    while (parent.children.length < htmls.length) { const tile = document.createElement('div'); tile.className = 'tile'; parent.append(tile) }
    htmls.forEach((html, index) => patch(parent.children[index], html))
  }

  function render() {
    const look = mode(), all = entries()
    if (host.className !== look) { host.className = look; host.replaceChildren() }
    if (look !== 'panel') fill(host, (look === 'thumbs' ? all.slice(0, innerWidth >= 1200 ? 8 : 4) : all).map((item) => tileHtml(item, look)))
    else if (!all.length) host.innerHTML = `<div class="conai-empty">${t({ ko: '아직 결과가 없어', en: 'No results yet' })}</div>`
    else {
      // Two columns, the next tile under the shorter one, so the newest stay on top.
      if (host.children.length !== 2) host.innerHTML = '<div></div><div></div>'
      const columns = [[], []], heights = [0, 0]
      for (const item of all) {
        const at = heights[1] < heights[0] ? 1 : 0
        columns[at].push(tileHtml(item, look))
        const [width, height] = item.hash ? madeSize(item.job) : item.job.size
        heights[at] += item.hash ? height / width : Math.max(1, height / width)
      }
      columns.forEach((htmls, index) => fill(host.children[index], htmls))
    }
    if (preview.open) renderPreview()
  }

  function renderPreview() {
    const all = entries(), at = all.findIndex((item) => item.key === shown)
    if (at < 0) { preview.close(); return }
    const { job, hash, key } = all[at], status = statusOf(job)
    patch(form, `<div class="conai-dialog-head"><h2 class="conai-title">${jobName(job)}</h2><span class="muted">${at + 1} / ${all.length}</span>
        <button type="button" class="conai-icon-button" data-go="-1" title="${t({ ko: '이전', en: 'Previous' })}" aria-label="${t({ ko: '이전 결과', en: 'Previous result' })}"${at ? '' : ' disabled'}>${icon('previous')}</button><button type="button" class="conai-icon-button" data-go="1" title="${t({ ko: '다음', en: 'Next' })}" aria-label="${t({ ko: '다음 결과', en: 'Next result' })}"${at < all.length - 1 ? '' : ' disabled'}>${icon('next')}</button>
        <button type="button" class="conai-icon-button" data-close title="${t({ ko: '닫기', en: 'Close' })}">${icon('close')}</button></div>
      <div class="conai-dialog-body">${hash
        ? `<img src="${appUrl(`/api/images/${hash}/file`)}" style="--ratio:${madeSize(job)[0] / madeSize(job)[1]};background-image:url('${appUrl(`/api/images/${hash}/thumbnail`)}')" alt="${t({ ko: `${jobName(job)} 결과`, en: `Result of ${jobName(job)}` })}">`
        : `<div class="preview-status"><span class="badge dot ${status.tone}">${status.label}</span>${isFailed(job) ? `<p>${esc(reasonOf(job))}</p>` : ''}</div>`}</div>
      <div class="conai-dialog-foot"><button type="button" class="conai-icon-button start" data-forget="${key}" title="${FORGET}">${icon('trash')}</button>${hash
        ? `${open ? `<button type="button" class="conai-icon-button" data-open="${hash}" title="${t({ ko: '상세 보기', en: 'Open details' })}">${icon('open')}</button>` : ''}<button type="button" class="primary" data-edit="${key}">${t({ ko: '편집기로 불러오기', en: 'Open in editor' })}</button>`
        : canRetry(job) ? retryButton(job, 'primary') : status.busy && !job.cancelRequested ? `<button type="button" data-cancel="${job.id}"${job.cancelling ? ' aria-busy="true"' : ''}>${CANCEL}</button>` : ''}</div>`, { neighbour: true })
  }

  function show(key) {
    if (!entry(key)) return
    shown = key
    renderPreview()
    if (!preview.open) preview.showModal()
    form.querySelector('.primary')?.focus()
  }
  const go = (delta) => {
    const all = entries(), next = all[all.findIndex((item) => item.key === shown) + delta]
    if (next) { shown = next.key; renderPreview() }
  }

  // ---- jobs -----------------------------------------------------------------------------------------------------

  const listChanged = () => { save(); render(); changed() }

  const noNumber = () => new Error(t({ ko: '서버가 작업 번호를 돌려주지 않았어.', en: 'The server did not return a job number.' }))

  /** The answer of the queue for a new job goes to the front of the list. */
  async function send(body, draft) {
    const { record } = await call('/api/generation-queue', jsonInit('POST', body))
    if (!record?.id) throw noNumber()
    state.jobs.unshift({ id: record.id, status: record.status ?? 'queued', workflowName: body.workflow_name, layout: stringifyLayout(draft), size: [...draft.size], regions: draft.items.length, hashes: [], error: '', createdAt: Date.now() })
    state.jobs.length = Math.min(state.jobs.length, MAX_JOBS)
    listChanged()
    follow()
    return record.id
  }

  async function retry(id) {
    const job = state.jobs.find((item) => item.id === id)
    if (!job || job.retrying) return
    job.retrying = true
    render()
    try {
      const { record } = await call(`/api/generation-queue/${id}/retry`, { method: 'POST' })
      if (!record?.id) throw noNumber()
      if (shown === String(id)) shown = String(record.id)
      Object.assign(job, { id: record.id, status: record.status ?? 'queued', error: '', cancelRequested: false, createdAt: Date.now(), doneAt: undefined })
    } finally {
      delete job.retrying
      listChanged()
      follow()
    }
  }

  async function cancel(id) {
    const job = state.jobs.find((item) => item.id === id)
    if (!job || job.cancelling) return
    job.cancelling = true
    render()
    try {
      await call(`/api/generation-queue/${id}/cancel`, { method: 'POST' })
      // The server only records the request for a job already sent; the tile shows it until the worker stops the job.
      job.cancelRequested = true
    } finally {
      delete job.cancelling
      render()
      void poll()
    }
  }

  /** Dropping a tile only clears it from this list: a running job stays in the queue and images stay in the library. */
  function forget(key) {
    const found = entry(key)
    if (!found) return
    const before = state.jobs, all = entries(), at = all.findIndex((item) => item.key === key)
    state.jobs = state.jobs.flatMap((job) => (job !== found.job ? [job] : job.hashes.length > 1 ? [{ ...job, hashes: job.hashes.filter((hash) => hash !== found.hash) }] : []))
    if (shown === key) shown = (all[at + 1] ?? all[at - 1])?.key ?? null
    listChanged()
    api.ui.notify(t({ ko: '목록에서 지웠어', en: 'Removed from the list' }), { key: 'forget', action: { label: t({ ko: '되돌리기', en: 'Undo' }), run: () => {
      // Jobs sent since then stay in front.
      const known = new Set(before.map((job) => job.id))
      state.jobs = [...state.jobs.filter((job) => !known.has(job.id)), ...before]
      listChanged()
      follow()
    } } })
  }

  // ---- following jobs --------------------------------------------------------------------------------------------

  /** Jobs asked about since the page opened: an old one is checked once, however long ago it was sent. */
  const checked = new Set()
  function jobNeedsWork(job) {
    if (isActive(job)) return Date.now() - job.createdAt < 6 * HOUR || !checked.has(job.id)
    // A finished job may still wait for its image to be registered in the library.
    return job.status === 'completed' && !job.hashes.length && !job.error && (!checked.has(job.id) || Date.now() - (job.doneAt ?? 0) < HOUR / 6)
  }

  async function loadImages(job) {
    const { records } = await call(`/api/generation-history?queue_job_id=${job.id}&limit=20`)
    // Only the hash of an image the library has registered: the history's own hash exists before that, when its thumbnail still answers 404.
    const made = (records ?? []).filter((record) => record.generation_status === 'completed' && record.actual_composite_hash)
    job.hashes = made.map((record) => record.actual_composite_hash)
    if (made[0]?.actual_width && made[0].actual_height) job.made = [made[0].actual_width, made[0].actual_height]
    const failed = (records ?? []).find((record) => record.generation_status === 'failed')
    if (!job.hashes.length && failed?.error_message) job.error = failed.error_message
  }

  let polling = false
  async function poll() {
    if (polling || document.hidden) return
    const waiting = state.jobs.filter(jobNeedsWork)
    if (!waiting.length) { clearInterval(timer); timer = null; return }
    polling = true
    const before = JSON.stringify(waiting)
    try {
      // Each job is read on its own: the queue list pages finished jobs oldest-first, so a finished job would drop out of it.
      await Promise.all(waiting.map(async (job) => {
        const wasActive = isActive(job), { id } = job
        try {
          const { data } = await call(`/api/generation-queue/${id}`)
          if (job.id !== id) return
          job.status = data.status
          job.position = data.queue_position ?? 0
          job.cancelRequested = data.cancel_requested > 0
          if (data.failure_message) job.error = data.failure_message
          if (job.status === 'completed') { job.doneAt ??= Date.now(); await loadImages(job) }
        } catch (error) {
          // A job the queue no longer has would otherwise stay "sending" here forever; anything else is asked again next time.
          if (error.status !== 404) return
          job.status = 'failed'
          job.error = GONE
        }
        checked.add(id)
        if (wasActive && isFailed(job)) api.ui.notify(t({ ko: `작업 #${id} 실패했어`, en: `Job #${id} failed` }), { tone: 'error', key: `job-${id}`, action: { label: t({ ko: '이유 보기', en: 'See why' }), run: () => show(String(id)) } })
      }))
    } finally { polling = false }
    if (JSON.stringify(waiting) !== before) listChanged()
    else render()
  }
  let timer = null
  function follow() { if (!timer && state.jobs.some(jobNeedsWork)) timer = setInterval(() => void poll(), 4000) }
  document.addEventListener('visibilitychange', () => void poll())

  // ---- events ---------------------------------------------------------------------------------------------------

  let openedAt = 0
  async function act(event) {
    const data = event.target.closest('button')?.dataset
    if (!data) return
    try {
      if (data.preview) { show(data.preview); openedAt = event.timeStamp }
      else if (data.go) go(Number(data.go))
      else if (data.close !== undefined) preview.close()
      else if (data.forget) forget(data.forget)
      else if (data.retry) await retry(Number(data.retry))
      else if (data.cancel) await cancel(Number(data.cancel))
      else if (data.open) await open(data.open)
      else if (data.edit) { const { job, hash } = entry(data.edit); preview.close(); await edit(job, hash) }
    } catch (error) { api.ui.notify(errorText(error), { tone: 'error', key: 'results' }) }
  }
  host.addEventListener('click', act)
  // The second click of a double click on a tile lands on whatever button the preview put there.
  preview.addEventListener('click', (event) => { if (event.timeStamp - openedAt < 400) event.preventDefault(); else if (event.target === preview) preview.close(); else void act(event) })
  preview.addEventListener('keydown', (event) => {
    const delta = { ArrowLeft: -1, ArrowRight: 1 }[event.key]
    if (delta) { event.preventDefault(); go(delta) }
  })
  // The browser leaves a focused tile that shows only in part where it is.
  host.addEventListener('focusin', (event) => { if (event.target.matches(':focus-visible')) event.target.closest('.tile')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) })
  // The strip scrolls sideways; a vertical wheel moves it too.
  host.addEventListener('wheel', (event) => {
    if (mode() !== 'strip' || event.deltaX || host.scrollWidth <= host.clientWidth) return
    event.preventDefault()
    host.scrollLeft += event.deltaY
  }, { passive: false })

  return {
    render, send, poll, follow,
    counts: () => ({ images: entries().filter((item) => item.hash).length, active: state.jobs.filter((job) => isActive(job) && jobNeedsWork(job)).length, all: entries().length }),
  }
}

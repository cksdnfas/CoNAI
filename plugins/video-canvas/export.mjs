import { patch, openMenu, uuid } from './conai-plugin.js'
import { t } from './lang.mjs'
import { $, esc, icon, iconButton, fileUrl, thumbUrl, fraction, isTerminal, lengthText, holdBack, statusNames } from './util.mjs'
import { s, ctx, nodeById, activeChain, cutState } from './state.mjs'
import { request, reload, ui, http, openDetail } from './session.mjs'
import { modal, libraryName } from './dialogs.mjs'
import { cancelExport } from './sequence.mjs'
import { review, problemRows } from './check.mjs'
import { notice, toast } from './toast.mjs'

const latest = () => s.project?.exports?.findLast(item => item.timeline)
/** The newest finished video of the timeline, also while a later export runs or has failed. */
const finished = () => s.project?.exports?.findLast(item => item.timeline && item.resultHash)
const finishedName = t({ ko: '완성본', en: 'Finished video' })
let starting = false

/** The header's export button is the export's state: 내보내기, its progress, or 다시 내보내기 after a failure. */
export function renderExport(plan) {
  const button = $('studio-export'), item = latest(), running = item && !isTerminal(item.status), failed = item?.status === 'failed', done = finished()
  const percent = Math.round((fraction(item?.progress) ?? 0) * 100), word = running ? `${percent}%` : failed ? t({ ko: '다시 내보내기', en: 'Retry export' }) : t({ ko: '내보내기', en: 'Export' })
  button.classList.toggle('running', Boolean(running))
  button.style.setProperty('--done', `${percent}%`)
  button.disabled = !running && Boolean(activeChain() || starting || !plan.clips.some(clip => clip.track === 'video'))
  button.title = activeChain() ? t({ ko: '이어 생성이 끝나면 내보낼 수 있어', en: 'You can export when the chain is done' }) : ''
  button.setAttribute('aria-label', running ? t({ ko: `내보내는 중 ${percent}%`, en: `Exporting ${percent}%` }) : word)
  button.toggleAttribute('data-failed', failed)
  patch(button, `${icon('export')}<span>${word}</span>`)
  $('studio-finished').hidden = !done
  if (done) {
    const changed = done.revision !== s.project.revision
    $('studio-finished').toggleAttribute('data-changed', changed)
    $('studio-finished').title = changed ? t({ ko: '완성본 · 내보낸 뒤에 바뀌었어', en: 'Finished video · Edited since export' }) : finishedName
  }
}
export function openFinished() {
  const item = finished()
  if (item) openViewer({ hash: item.resultHash, title: s.project.name, meta: item.revision === s.project.revision ? '' : t({ ko: '이전 편집본', en: 'Earlier edit' }), file: `${s.project.name}.mp4` })
}
export function pressExport(plan) {
  const item = latest()
  if (item && !isTerminal(item.status)) {
    return openMenu($('studio-export'), [{ heading: `${statusNames[item.status] ?? item.status} ${Math.round((fraction(item.progress) ?? 0) * 100)}%` }, { label: t({ ko: '취소', en: 'Cancel' }), run: () => cancelExport(item.id) }], { label: t({ ko: '내보내기', en: 'Export' }) })
  }
  exportDialog(plan, item?.status === 'failed' ? item.error ?? t({ ko: '영상을 만들지 못했어.', en: 'Could not make the video.' }) : '')
}
function exportDialog(plan, failure) {
  if (starting) return
  ctx.hooks.pause?.()
  const version = s.project.revision, source = s.project.id, onTimeline = new Set(plan.clips.map(clip => clip.nodeId))
  const missing = new Set(plan.clips.filter(clip => !clip.ref && clip.track !== 'text').map(clip => clip.nodeId))
  const problems = review().problems.filter(item => onTimeline.has(item.node.id)), blocked = missing.size > 0
  // A clip that is still being generated is no problem to fix, but it does hold the export back.
  const waiting = [...missing].filter(id => !problems.some(item => item.node.id === id)).map(id => ({ node: nodeById(id), reason: cutState(nodeById(id)).word || t({ ko: '결과가 아직 없어', en: 'No result yet' }) }))
  const shown = blocked ? [...problems.filter(item => missing.has(item.node.id)), ...waiting] : problems
  modal(t({ ko: '내보내기', en: 'Export' }), `${failure ? `<p class="conai-alert destructive" role="alert">${icon('alert')}<span>${esc(failure)}</span></p>` : ''}
    <dl class="conai-kv"><dt>${t({ ko: '화면', en: 'Frame' })}</dt><dd>${plan.width} × ${plan.height} · ${plan.fps} fps</dd><dt>${t({ ko: '길이', en: 'Length' })}</dt><dd>${lengthText(plan.duration)}</dd><dt>${t({ ko: '형식', en: 'Format' })}</dt><dd>MP4 · H.264 · AAC</dd><dt>${t({ ko: '저장', en: 'Saved to' })}</dt><dd>${t({ ko: '라이브러리', en: 'Library' })} › Video Canvas › ${t({ ko: '완성', en: 'Finished' })}</dd></dl>
    ${shown.length ? `<h3 class="conai-group-head">${blocked ? t({ ko: '결과가 없는 클립', en: 'Clips with no result' }) : t({ ko: '고칠 것', en: 'To fix' })} ${shown.length}</h3>${problemRows(shown)}` : ''}`,
  { primary: t({ ko: '내보내기', en: 'Export' }), extra: `<button id="export-format" class="ghost start">${t({ ko: '영상 설정', en: 'Video settings' })}</button>` })
  $('export-format').onclick = () => ctx.hooks.formatDialog()
  // A row's button starts its work behind the dialog, so the dialog goes with it.
  for (const button of $('modal').querySelectorAll('.check-row button')) button.addEventListener('click', () => $('modal').close())
  $('dialog-primary').disabled = blocked
  $('dialog-primary').onclick = async () => {
    if (starting) return
    starting = true
    try {
      await ui(async () => {
        if (s.project?.id !== source) throw new Error(t({ ko: '프로젝트가 바뀌었어. 다시 열어줘.', en: 'Another project is open now. Open this one again to export it.' }))
        const job = await request('export_sequence', { timeline: true, expected_revision: version, request_id: uuid() })
        $('modal').close()
        await reload()
        for (const warning of job.warnings ?? []) notice(warning)
      }, $('dialog-primary'))
    } finally { starting = false; if (s.project) ctx.hooks.render() }
  }
}

// ---- the viewer: a finished video, a source or a frame, over the editor ----
const size = bytes => bytes > 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`
/** The viewer for an item known only by its hash. */
export async function viewItem(hash) {
  try {
    const data = (await http(`/api/images/${hash}`)).data, kind = data?.mime_type?.startsWith('video/') ? 'video' : 'image'
    openViewer({ hash, title: await libraryName(hash, kind), kind })
  } catch (error) { toast(error.message, { error: true }) }
}
/** Opens a library item over the page; closing it leaves the page as it was. `file` names the download, which else keeps the library's file name. */
export function openViewer({ hash, title, kind = 'video', meta = '', file }) {
  const viewer = $('viewer')
  viewer.innerHTML = `<div class="conai-dialog"><div class="conai-dialog-head"><div class="viewer-name"><h2 id="viewer-title" class="conai-title" title="${esc(title)}">${esc(title)}</h2><span class="muted" id="viewer-meta">${esc(meta)}</span></div>
    ${ctx.api.supports('navigation.images') ? iconButton('open', t({ ko: '라이브러리에서 열기', en: 'Open in Library' }), 'id="viewer-open"') : ''}<button id="viewer-save" class="primary" aria-label="${t({ ko: '다운로드', en: 'Download' })}">${icon('download')}<span class="vc-word">${t({ ko: '다운로드', en: 'Download' })}</span></button>${iconButton('x', t({ ko: '닫기', en: 'Close' }), 'id="viewer-close"')}</div>
    <div class="viewer-stage">${kind === 'image' ? `<img src="${fileUrl(hash)}" alt="">` : `<video controls playsinline autoplay src="${fileUrl(hash)}" poster="${thumbUrl(hash)}"></video>`}</div></div>`
  $('viewer-close').onclick = () => viewer.close()
  if ($('viewer-open')) $('viewer-open').onclick = () => void openDetail(hash)
  $('viewer-save').onclick = () => void (async () => ctx.api.app.download(fileUrl(hash), file ?? await libraryName(hash, kind)))().catch(error => toast(error.message, { error: true }))
  viewer.onclick = event => { if (event.target === viewer) viewer.close() }
  viewer.onclose = () => { viewer.innerHTML = ''; holdBack('viewer', false) }
  viewer.showModal()
  holdBack('viewer', true, () => viewer.close())
  void http(`/api/images/${hash}`).then(({ data }) => {
    if (!viewer.open || !$('viewer-meta')) return
    $('viewer-meta').textContent = [meta, data?.duration && kind !== 'image' ? lengthText(data.duration) : '', data?.width ? `${data.width} × ${data.height}` : '', data?.file_size ? size(data.file_size) : ''].filter(Boolean).join(' · ')
  }).catch(() => {})
}

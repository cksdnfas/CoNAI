import { $, esc, iconButton, names, ports, statusNames, progressText, seconds, isTerminal, thumbUrl, fileUrl, audioUrl } from './util.mjs'
import { s, ctx, nodeById, cuts, profileOf, selected, takeTitle, prevCut, continues, promptChangeText } from './state.mjs'
import { toast, notice, tell } from './toast.mjs'
import { request, native, http, task, ui, edit, reload, reloadQueued, pinFrames } from './session.mjs'
import { freeSpots, spotsAt } from './viewport.mjs'
import { t, count } from './lang.mjs'

export const extractionWatches = new Map()
// Every dialog is a title row with ✕, its fields (the only part that scrolls), then one footer row: close/cancel and at most one primary action (#dialog-primary).
export function modal(title, body, { primary, close = t({ ko: '취소', en: 'Cancel' }), danger = false, extra = '' } = {}) {
  $('modal').innerHTML = `<div class="conai-dialog"><div class="conai-dialog-head"><h2 id="modal-title">${esc(title)}</h2>${iconButton('x', t({ ko: '닫기', en: 'Close' }), 'data-close')}</div><div class="conai-dialog-body">${body}<p id="dialog-message" class="conai-field-note destructive" role="alert" hidden></p></div>
    <div class="conai-dialog-foot">${extra}<button id="dialog-close" class="ghost" data-close>${close}</button>${primary ? `<button id="dialog-primary" class="${danger ? 'destructive' : 'primary'}">${primary}</button>` : ''}</div></div>`
  if (!$('modal').open) $('modal').showModal()
}
export const confirmDialog = (title, description, confirmLabel, danger = true) => ctx.api.ui.confirm({ title, description, confirmLabel, danger })
/** A text prompt dialog; resolves with the trimmed text or null when cancelled. `missing` is what it says when nothing was written. */
export function promptDialog(title, label, value, primary, missing = t({ ko: '이름을 써줘.', en: 'Enter a name.' })) {
  return new Promise(resolve => {
    modal(title, `<input id="prompt-text" aria-label="${esc(label)}" placeholder="${esc(label)}" value="${esc(value)}">`, { primary })
    let result = null
    const submit = () => { if (!$('prompt-text').value.trim()) return notice(missing, true); result = $('prompt-text').value.trim(); $('modal').close() }
    $('dialog-primary').onclick = submit
    $('prompt-text').onkeydown = event => { if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); submit() } }
    $('modal').addEventListener('close', () => resolve(result), { once: true })
    $('prompt-text').select()
  })
}
export async function libraryName(hash, kind = 'image') {
  const path = (await http(`/api/images/${encodeURIComponent(hash)}`)).data?.original_file_path
  return path?.replace(/\\/g, '/').split('/').at(-1) || names[kind]
}
export async function importRows(rows, at, track) {
  const spots = at ? spotsAt(at, rows.length) : freeSpots(rows.length)
  const result = await edit(rows.map((row, index) => ({ op: `import_${row.kind}`, ref: row.ref, name: row.name, at: spots[index] })))
  if (result.applied.length && track) await ctx.hooks.useImports(result.applied.map(item => item.id), track)
  else if (result.applied.length && !s.timelineView) await ctx.hooks.select(result.applied[0].id)
}
const memberCounts = members => ['image', 'video', 'audio'].map(kind => [kind, members.filter(member => member.kind === kind).length]).filter(([, count]) => count).map(([kind, count]) => `${names[kind]} ${count}`).join(' · ')
export async function picker(kind, at, track) {
  const title = t({ ko: `${names[kind]} 가져오기`, en: `Import ${names[kind].toLowerCase()}` })
  const library = kind === 'image' || kind === 'video'
  if (library && ctx.api.supports('pickMedia')) {
    const picked = await ctx.api.pickMedia({ kind, title })
    if (picked.length) await ui(() => importRows(picked.map(item => ({ kind: item.kind, name: item.name, ref: { source: 'library', compositeHash: item.compositeHash } })), at, track))
    return
  }
  const hint = { audio: t({ ko: '소리 그룹', en: 'Audio group' }), bundle: t({ ko: '번들 이름', en: 'Bundle name' }) }[kind] ?? t({ ko: '프롬프트', en: 'Prompt' })
  modal(title, `<div id="asset-form"><label class="conai-search"><input id="asset-query" type="search" aria-label="${t({ ko: '검색', en: 'Search' })}" placeholder="${hint}"></label></div><div id="asset-group" class="toolbar" hidden>${iconButton('left', t({ ko: '그룹 목록', en: 'Back to groups' }), 'id="asset-back"')}<b id="asset-group-name"></b></div><div id="asset-results" class="${library ? 'picker-grid' : 'conai-list picker-list'}"></div><div class="toolbar"><button id="asset-next" hidden>${t({ ko: '더 보기', en: 'Show more' })}</button></div>`)
  let page = 1, offset = 0, group = null, cursor = null, rows = []
  async function search(next = false) {
    if (!next) { page = 1; offset = 0; cursor = null; rows = [] }
    const query = $('asset-query').value
    let more = false
    if (library) {
      const result = await native('search_images', { search_text: query, media_type: kind, page, limit: 20 })
      // search_images omits file paths; the per-item library lookup supplies the original file name.
      const fileNames = await Promise.all(result.images.map(item => libraryName(item.composite_hash, kind)))
      rows.push(...result.images.map((item, index) => ({ kind, hash: item.composite_hash, name: fileNames[index], meta: [item.width && item.height ? `${item.width}×${item.height}` : '', item.duration ? seconds(item.duration) : ''].filter(Boolean).join(' · '), ref: { source: 'library', compositeHash: item.composite_hash } })))
      more = page * 20 < result.total
    } else if (kind === 'audio') {
      if (group) {
        const result = await native('list_audio_candidates', { group_id: group.id, limit: 20, offset })
        rows.push(...result.candidates.map(item => ({ kind, name: item.name, candidateId: item.candidate_id, meta: [item.duration_seconds == null ? '' : seconds(item.duration_seconds), { selected: t({ ko: '선택됨', en: 'Selected' }), rejected: t({ ko: '제외', en: 'Rejected' }) }[item.review] ?? ''].filter(Boolean).join(' · '), ref: { source: 'audio', candidateId: item.candidate_id } })))
        more = offset + 20 < result.total
      } else {
        const result = await native('list_audio_groups', { search: query, limit: 20, ...(cursor ? { cursor } : {}) })
        rows.push(...result.items.map(item => ({ group: item, name: item.name, meta: item.candidate_count == null ? '' : t({ ko: `후보 ${item.candidate_count}개`, en: count(item.candidate_count, 'candidate') }) })))
        cursor = result.next_cursor
        more = Boolean(cursor)
      }
    } else {
      const records = (await http('/api/refmods')).data
      const profile = profileOf(selected())
      const result = await native('list_comfy_refmods', { ...(profile ? { workflow_id: profile.workflowId } : {}), ...(profile?.serverId ? { server_id: profile.serverId } : {}) })
      rows = result.entries.filter(item => item.name.includes(query)).map(item => {
        const record = records.find(record => record.name === item.name && record.server_id === result.server_id)
        return { kind, name: item.name, meta: [memberCounts(item.members), item.description || item.concept].filter(Boolean).join(' · '), ref: { name: item.name, ...(record ? { recordId: record.id } : {}) } }
      })
    }
    $('asset-form').hidden = Boolean(group)
    $('asset-group').hidden = !group
    $('asset-group-name').textContent = group?.name ?? ''
    $('asset-results').innerHTML = rows.map((row, index) => library
      ? `<button class="conai-media-card" data-pick="${index}" aria-label="${esc([row.name, row.meta].filter(Boolean).join(' · '))}"><span class="conai-media"><img src="${thumbUrl(row.hash)}" alt="" loading="lazy"></span><span class="conai-media-body"><span class="conai-media-title">${esc(row.name)}</span>${row.meta ? `<span class="conai-media-meta">${esc(row.meta)}</span>` : ''}</span></button>`
      : row.candidateId
        ? `<div class="conai-list-row"><div class="conai-row-main"><span class="conai-row-title">${esc(row.name)}</span>${row.meta ? `<span class="conai-row-meta">${esc(row.meta)}</span>` : ''}<audio controls preload="none" src="${audioUrl(row.candidateId)}"></audio></div><button data-pick="${index}">${t({ ko: '가져오기', en: 'Import' })}</button></div>`
        : `<button class="conai-list-row" data-pick="${index}"><span class="conai-row-main"><span class="conai-row-title">${esc(row.name)}</span>${row.meta ? `<span class="conai-row-meta">${esc(row.meta)}</span>` : ''}</span></button>`).join('') || `<p class="conai-empty">${t({ ko: '찾은 소재가 없어.', en: 'No assets found.' })}</p>`
    $('asset-next').hidden = !more
  }
  $('asset-results').onclick = event => {
    const index = event.target.closest('[data-pick]')?.dataset.pick
    if (index === undefined) return
    const row = rows[Number(index)]
    if (row.group) { group = row.group; void task(() => search()); return }
    void ui(async () => {
      await importRows([row], at, track)
      $('modal').close()
    }, event.target.closest('[data-pick]'))
  }
  // The page runs without allow-forms, so the search is Enter on its field (not while an IME is composing).
  $('asset-query').onkeydown = event => { if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) { event.preventDefault(); void task(() => search()) } }
  $('asset-back').onclick = () => { group = null; void task(() => search()) }
  $('asset-next').onclick = () => { page++; offset += 20; void task(() => search(true)) }
  await task(() => search())
}
/**
 * The target an extraction of `takeId` (its `frame`: first, middle, last, or another place) connects to. A start/end slot is taken over by
 * the server (the frame it held goes with its link when it was extracted, is pending and unused elsewhere). A frame of the cut right before
 * on the start slot, or its last frame among the reference images, continues the cut, and the server replaces the cut's earlier
 * continuation link (on the start slot or among the reference images) with it, the new frame taking its place.
 * A frame of a replaced link the person pulled out as a card is disconnected here and stays on the canvas. Any other list slot
 * (ref_image) link is left alone: it is replaced by `afterFrames` once the new frame is connected.
 */
export async function extractionTarget(cutId, port, position, takeId, frame) {
  const take = s.project.takes.find(item => item.id === takeId)
  const continuing = (port === 'start' || (port === 'ref_image' && frame === 'last')) && take && prevCut(nodeById(cutId))?.id === take.cutId
  const kept = continuing ? s.project.edges.filter(edge => edge.to === cutId && continues(edge) && s.open.includes(edge.from)) : []
  const disconnect = edges => edges.length ? edit(edges.map(edge => ({ op: 'disconnect', id: edge.id }))) : null
  if (port === 'ref_image') {
    const place = position ?? kept.find(edge => edge.port === 'ref_image')?.position
    await disconnect(kept)
    return { cut: cutId, port, ...(place === undefined ? {} : { position: place }) }
  }
  const held = s.project.edges.find(edge => edge.to === cutId && edge.port === port), pinned = held && s.open.includes(held.from)
  await disconnect(pinned && !kept.includes(held) ? [...kept, held] : kept)
  return { cut: cutId, port, ...(pinned ? {} : { replace: true }) }
}
export async function extractionDialog({ nodeId, takeId, target: preset, after } = {}) {
  const node = nodeById(nodeId), take = s.project.takes.find(take => take.id === takeId)
  if (take && !take.resultHash) throw new Error(t({ ko: '결과가 아직 준비되지 않았어. 잠시 뒤 다시 해줘.', en: 'The result is not ready yet. Try again in a moment.' }))
  if (node && (node.kind !== 'video' || node.data.ref.source !== 'library')) throw new Error(t({ ko: '라이브러리 영상만 프레임을 뽑을 수 있어.', en: 'Frames can only be extracted from videos in the Library.' }))
  if (!node && !take) throw new Error(t({ ko: '영상 노드나 준비된 테이크를 골라줘.', en: 'Choose a video node or a finished take.' }))
  const targets = cuts().filter(cut => cut.id !== take?.cutId).flatMap(cut => ['start', 'end', 'ref_image'].map(port => `${cut.id}|${port}`))
  const positions = [['first', t({ ko: '첫 프레임', en: 'First frame' })], ['middle', t({ ko: '가운데', en: 'Middle' })], ['last', t({ ko: '마지막 프레임', en: 'Last frame' })], ['current', t({ ko: '현재 재생 위치', en: 'Playback position' })],
    ['seconds', t({ ko: '시간(초)', en: 'Time (s)' })], ['index', t({ ko: '프레임 번호', en: 'Frame number' })]].map(([value, label]) => `<option value="${value}"${value === 'last' ? ' selected' : ''}>${label}</option>`).join('')
  modal(`${t({ ko: '프레임 추출', en: 'Extract frame' })} · ${node?.data.name ?? takeTitle(take)}`, `<video id="frame-player" controls></video><label>${t({ ko: '위치', en: 'Position' })}<select id="frame-position">${positions}</select></label><p id="frame-current-note" class="warning" hidden>${t({ ko: '재생 위치는 한 프레임 어긋날 수 있어. 정확히 뽑으려면 프레임 번호를 골라줘.', en: 'The playback position can be off by one frame. For an exact frame, choose Frame number.' })}</p><label id="frame-seconds-field" hidden>${t({ ko: '시간(초)', en: 'Time (s)' })}<input id="frame-seconds" type="number" step="any" min="0" value="0"></label><label id="frame-index-field" hidden>${t({ ko: '프레임 번호 (0부터)', en: 'Frame number (from 0)' })}<input id="frame-index" type="number" min="0" value="0"></label><label>${t({ ko: '형식', en: 'Format' })}<select id="frame-format"><option>png</option><option>webp</option></select></label><label>${t({ ko: '연결할 곳', en: 'Connect to' })}<select id="frame-target"><option value="">${t({ ko: '연결 안 함', en: 'Nothing' })}</option>${targets.map(value => { const [cutId, port] = value.split('|'); return `<option value="${esc(value)}" ${preset && `${preset.cut}|${preset.port}` === value ? 'selected' : ''}>${esc(nodeById(cutId).data.name)} · ${ports[port]}</option>` }).join('')}</select></label><p id="extract-result" role="status"></p><div id="extract-job" class="toolbar" hidden><button id="extract-status">${t({ ko: '상태 갱신', en: 'Refresh status' })}</button><button id="extract-cancel">${t({ ko: '작업 취소', en: 'Cancel extraction' })}</button></div>`, { primary: t({ ko: '추출', en: 'Extract' }) })
  $('frame-position').onchange = () => {
    const position = $('frame-position').value
    $('frame-current-note').hidden = position !== 'current'
    $('frame-seconds-field').hidden = position !== 'seconds'
    $('frame-index-field').hidden = position !== 'index'
  }
  $('frame-player').src = fileUrl(node?.data.ref.compositeHash ?? take.resultHash)
  let extraction
  const line = $('extract-result')
  const status = result => {
    extraction = result
    settleExtraction(result)
    // The job goes on without this dialog; another one may show by then.
    if (!line.isConnected) return
    line.textContent = result.error ?? [statusNames[result.status] ?? result.status, progressText(result.progress), result.nodeIds?.length ? t({ ko: `프레임 ${result.nodeIds.length}개`, en: count(result.nodeIds.length, 'frame') }) : '', result.rejected?.length ? `${t({ ko: '연결 실패', en: 'Could not connect' })}: ${result.rejected.map(item => item.reason).join(', ')}` : ''].filter(Boolean).join(' · ')
    line.className = result.error ? 'error' : ''
    $('extract-job').hidden = isTerminal(result.status)
    $('dialog-primary').disabled = true
    $('dialog-close').textContent = t({ ko: '닫기', en: 'Close' })
  }
  $('dialog-primary').onclick = () => void ui(async () => {
    const position = $('frame-position').value, [cutId, port] = $('frame-target').value.split('|')
    // The link this dialog was opened to replace is only replaced when its slot is still the chosen target.
    const replacing = Boolean(preset) && `${preset.cut}|${preset.port}` === $('frame-target').value
    const target = cutId ? await extractionTarget(cutId, port, replacing ? preset.position : undefined, takeId, position) : null
    const result = await request('extract_frame', { expected_revision: s.project.revision, node_id: nodeId, take_id: takeId, format: $('frame-format').value,
      ...(['first', 'middle', 'last'].includes(position) ? { position } : position === 'index' ? { frame_index: Number($('frame-index').value) } : { at_seconds: [position === 'current' ? $('frame-player').currentTime : Number($('frame-seconds').value)] }),
      ...(target ? { target } : {}) })
    // A frame extracted without a target has no link to live on, so it stays on the canvas as a card.
    if (!target) afterFrames(result.id, pinFrames)
    else if (replacing && after) afterFrames(result.id, after)
    status(result)
    await reload()
    if (!isTerminal(result.status)) watchExtraction(result.id, status)
  }, $('dialog-primary'))
  for (const cancel of [false, true]) $(cancel ? 'extract-cancel' : 'extract-status').onclick = () => void task(async () => {
    if (cancel) extractionWatches.get(extraction.id)?.abort()
    status(await request('extract_frame', { expected_revision: s.project.revision, extraction_id: extraction.id, cancel }))
    await reload()
  })
}
const afterExtraction = new Map()
/** Runs `run(nodeIds)` once the extraction has ended with frames; a failed or cancelled one leaves everything as it was. */
export const afterFrames = (id, run) => afterExtraction.set(id, run)
const toldPrompt = new Set()
export function settleExtraction(result) {
  // A continuation frame replaced by one named differently took its @mentions along: said once per extraction, whichever poll sees it first.
  if (result.promptChange && !toldPrompt.has(result.id)) { toldPrompt.add(result.id); toast(promptChangeText(result.promptChange)) }
  const run = afterExtraction.get(result.id)
  if (!run || !isTerminal(result.status)) return
  afterExtraction.delete(result.id)
  if (result.nodeIds?.length) run(result.nodeIds)
}
export function watchExtraction(id, update) {
  if (extractionWatches.has(id)) return
  const controller = new AbortController(), projectId = s.project.id
  extractionWatches.set(id, controller)
  void (async () => {
    try {
      while (!controller.signal.aborted) {
        const result = await request('extract_frame', { project_id: projectId, extraction_id: id, wait_seconds: 30 }, { signal: controller.signal })
        update?.(result)
        settleExtraction(result)
        await reloadQueued()
        if (isTerminal(result.status)) {
          if (result.status === 'completed' && result.nodeIds?.length) toast(t({ ko: '프레임을 뽑았어.', en: 'Frame extracted.' }), { action: { label: t({ ko: '보기', en: 'View' }), run: () => ctx.hooks.focusFrame?.(result.nodeIds[0]) } })
          break
        }
      }
    } catch (error) { if (!controller.signal.aborted) tell(error) }
    finally { extractionWatches.delete(id) }
  })()
}

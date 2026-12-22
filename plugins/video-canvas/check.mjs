import { esc, icon, iconButton, thumbUrl } from './util.mjs'
import { s, nodeById, cutOrder, cutState, cutDefault, checkOf, current, repTake, profileOf, allLinks, staleWarnings } from './state.mjs'
import { timelinePlan } from './timeline.mjs'
import { repull } from './actions.mjs'
import { t } from './lang.mjs'

const makers = () => [...cutOrder().map(nodeById), ...(s.project?.nodes ?? []).filter(node => node.kind === 'gen')]
const redo = link => ({ label: t({ ko: '다시 뽑기', en: 'Update' }), attrs: `data-action="repull" data-edge="${esc(link.edge.id)}"` })
const make = { label: t({ ko: '생성', en: 'Generate' }), attrs: 'data-action="run"' }
const setUp = { label: t({ ko: '설정 열기', en: 'Settings' }), attrs: 'data-action="open-settings"' }

/** What is wrong with one cut or generation node, worst first, with the one step that fixes it; null when nothing is. */
function problemOf(node, links, used, unfit) {
  const state = cutState(node), check = checkOf(node), link = links.find(item => item.target.id === node.id)
  if (['waiting', 'queued', 'generating', 'current'].includes(state.key)) return null
  if (!profileOf(node) && !(node.kind === 'cut' && cutDefault())) return (used.has(node.id) || state.key !== 'empty') ? { reason: t({ ko: '생성 설정이 없어', en: 'No generation settings' }), fix: setUp } : null
  if (unfit.has(node.id)) return { reason: t({ ko: '트랙과 안 맞는 결과야', en: 'Does not fit its track' }), fix: setUp }
  if (link) return { reason: t({ ko: '앞 컷이 바뀌었어', en: 'The previous cut changed' }), fix: redo(link), edge: link.edge.id }
  if (state.key === 'failed') return { reason: state.take?.error ?? t({ ko: '생성하지 못했어', en: 'Generation failed' }), fix: make }
  if (check?.errors.length) return { reason: check.errors[0].message ?? check.errors[0], fix: setUp }
  if (state.key === 'empty' && used.has(node.id)) return { reason: t({ ko: '아직 생성하지 않았어', en: 'Not generated yet' }), fix: make }
  const stale = staleWarnings(node)[0]
  if (stale) return { reason: stale.message, fix: make }
  const warning = check?.warnings[0]
  return warning ? { reason: warning.message ?? warning, fix: setUp } : null
}
let found = null
/** Everything the project needs before an export: { problems: [{ node, reason, fix, edge? }], fine: [node] }. Counted once per loaded project and check. */
export function review() {
  const key = [s.project, s.checks, s.nodeDetail]
  if (found && found.key.every((part, i) => part === key[i])) return found
  const links = allLinks(true).filter(link => link.stale), { clips } = timelinePlan(s.project)
  const used = new Set(clips.map(clip => clip.nodeId)), unfit = new Set(clips.filter(clip => clip.unfit).map(clip => clip.nodeId))
  const problems = [], fine = []
  for (const node of makers()) {
    const problem = problemOf(node, links, used, unfit)
    if (problem) problems.push({ node, ...problem })
    else if (repTake(node)) fine.push(node)
  }
  for (const [id, asset] of Object.entries(current(s.checks) ? s.checks.assets : {})) {
    const node = nodeById(id)
    if (!node) continue
    if (asset.status === 'ready') fine.push(node)
    else problems.push({ node, reason: asset.message ?? (asset.status === 'changed' ? t({ ko: '가져온 뒤에 파일이 바뀌었어', en: 'The file changed after it was imported' }) : t({ ko: '파일을 읽지 못했어', en: 'Could not read the file' })),
      fix: asset.status === 'changed' ? { label: t({ ko: '갱신', en: 'Accept' }), attrs: `data-action="fingerprint" data-item="${esc(id)}"` } : { label: t({ ko: '소재 열기', en: 'Open' }), attrs: 'data-action="open-settings"' } })
  }
  return found = { key, problems, fine }
}
function picture(node) {
  const hash = node.kind === 'cut' || node.kind === 'gen' ? repTake(node)?.resultHash : node.data.ref?.compositeHash
  return `<span class="conai-media check-pic">${hash ? `<img src="${thumbUrl(hash)}" alt="" loading="lazy">` : icon('film')}</span>`
}
const rowHtml = (node, reason, fix) => `<li class="check-row" data-id="${esc(node.id)}"><button class="check-open" data-check-node="${esc(node.id)}" title="${esc([node.data.name, reason].filter(Boolean).join(' · '))}">${picture(node)}
  <span class="conai-row-main"><span class="conai-row-title">${esc(node.data.name)}</span>${reason ? `<span class="conai-row-meta">${esc(reason)}</span>` : ''}</span></button>${fix ? `<button class="sm" ${fix.attrs} data-node="${esc(node.id)}">${fix.label}</button>` : ''}</li>`
export const problemRows = list => `<ul class="conai-list check-list">${list.map(item => rowHtml(item.node, item.reason, item.fix)).join('')}</ul>`
export function checkHtml() {
  const { problems, fine } = review(), stale = problems.filter(item => item.edge)
  return `<div class="check-head"><b>${t({ ko: '고칠 것', en: 'To fix' })} ${problems.length}</b><span class="conai-spacer"></span>${stale.length > 1 ? `<button class="sm" data-action="repull-all">${t({ ko: '모두 다시 뽑기', en: 'Update all' })}</button>` : ''}${iconButton('refresh', t({ ko: '새로고침', en: 'Refresh' }), 'data-action="check-all"')}</div>
    ${problems.length ? problemRows(problems) : `<div class="conai-empty check-none">${icon('checks', 20)}${t({ ko: '고칠 게 없어.', en: 'Nothing to fix.' })}</div>`}
    ${fine.length ? `<details class="check-fine" data-keep="fine"><summary>${icon('right', 14)}${t({ ko: '문제없음', en: 'No problems' })} ${fine.length}</summary><ul class="conai-list check-list">${fine.map(node => rowHtml(node)).join('')}</ul></details>` : ''}`
}
/** Takes every outdated frame again, one after the other: each one is an edit on the revision of the one before. */
export async function repullAll() {
  for (const { edge } of review().problems.filter(item => item.edge)) await repull(edge)
}

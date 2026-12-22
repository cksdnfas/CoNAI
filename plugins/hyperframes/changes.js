// Pure helpers of the editor page: names from a file or a brief, where a source is used, the list of what an AI run changed,
// and the request text for a profile run. No DOM and no state, so the page and its tests share one definition.
import { t } from './lang.mjs'
import { composeHtml, applyControls, assetName, kindLabel } from './project.mjs'

export const clock = seconds => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`

const nameById = (assets, id) => { const asset = assets.find(other => other.id === id); return asset ? assetName(assets, asset) : t({ ko: '빈 장면', en: 'Empty scene' }) }

/** A short default label from a prompt or file name, distinct from every name already shown. */
export function defaultLabel(text, assets) {
  const base = Array.from(String(text ?? '').replace(/\.[a-z0-9]{2,5}$/i, '').split(/[,，、\n]/)[0].replace(/\s+/g, ' ').trim()).slice(0, 16).join('').trim()
  if (!base) return ''
  const taken = new Set(assets.flatMap(asset => [asset.label, assetName(assets, asset)]))
  let label = base, n = 2
  while (taken.has(label)) label = `${base} ${n++}`
  return label
}

/** A short project name from a brief: the title it asks for, else its first phrase without the request around it. */
export function titleFrom(brief) {
  const text = brief.replace(/[@＠]/g, '').replace(/[^\S\n]+/g, ' ').trim()
  const asked = text.match(/(?:제목(?:은| ?:)|\btitle(?: is| ?:)|\btitled|\bcalled|\bnamed) *(?:["'“‘「](.+?)["'”’」]|([^,.!?\n]+))/i)
  let name = asked?.[1] ?? asked?.[2]?.replace(/(?:이야|으?로(?: 해줘?)?) *$/, '').trim()
  if (!name || /[줘라]$/.test(name)) {
    const phrase = text.split(/[,.!?\n]/)[0].trim()
    name = phrase.replace(/ *(?:영상(?:을|으로)? *)?(?:하나 *)?만들어 *(?:줘|주세요|봐|라)?$/, '').replace(/^(?:make|create|generate|build) (?:me )?(?:an? |the )?/i, '').trim() || phrase
  }
  const letters = Array.from(name)
  if (letters.length <= 24) return name
  const cut = letters.slice(0, 24).join(''), space = cut.lastIndexOf(' ')
  return space > 8 ? cut.slice(0, space) : cut
}

/** asset id → where it is used: "장면 1, 3", "배경 음악" or "미사용". */
export function usageOf(assets, scenes) {
  const usage = new Map()
  for (const asset of assets) {
    if (asset.mimeType?.startsWith('audio/')) { usage.set(asset.id, t({ ko: '배경 음악', en: 'Background music' })); continue }
    const used = scenes.flatMap((scene, index) => scene.asset === asset.id ? [index + 1] : [])
    usage.set(asset.id, used.length ? t({ ko: `장면 ${used.join(', ')}`, en: `${used.length > 1 ? 'Scenes' : 'Scene'} ${used.join(', ')}` }) : t({ ko: '미사용', en: 'Unused' }))
  }
  return usage
}

/** The html a storyboard produces, with the control values written in, exactly as the editor builds it. */
export const builtHtml = ({ width, height, assets, style, controls }, scenes) => applyControls(composeHtml({ width, height, assets, style }, scenes), controls ?? [])
const isBuilt = project => !!project.scenes?.length && project.html === builtHtml(project, project.scenes)
const withoutControls = html => html.replace(/<style id="hf-controls">[^<]*<\/style>/, '')

const FIELDS = [['caption', { ko: '자막', en: 'Caption' }], ['seconds', { ko: '길이', en: 'Length' }], ['motion', { ko: '움직임', en: 'Motion' }], ['transition', { ko: '전환', en: 'Transition' }], ['captionPosition', { ko: '자막 위치', en: 'Caption position' }]]
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
/** Pairs of scene indexes that show the same source in the same order (longest common subsequence). */
function align(before, after) {
  const table = Array.from({ length: before.length + 1 }, () => new Array(after.length + 1).fill(0))
  for (let i = before.length - 1; i >= 0; i--) for (let j = after.length - 1; j >= 0; j--) table[i][j] = before[i].asset === after[j].asset ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
  const pairs = []
  for (let i = 0, j = 0; i < before.length && j < after.length;) {
    if (before[i].asset === after[j].asset) { pairs.push([i, j]); i++; j++ } else if (table[i + 1][j] >= table[i][j + 1]) i++; else j++
  }
  return pairs
}
// The same words the edit panel uses for these values.
const VALUES = {
  'zoom-in': { ko: '확대', en: 'Zoom in' }, 'zoom-out': { ko: '축소', en: 'Zoom out' }, 'pan-left': { ko: '왼쪽으로', en: 'Pan left' }, 'pan-right': { ko: '오른쪽으로', en: 'Pan right' }, none: { ko: '없음', en: 'None' },
  center: { ko: '가운데', en: 'Middle' }, top: { ko: '위', en: 'Top' }, bottom: { ko: '아래', en: 'Bottom' },
}
const DEFAULTS = { motion: 'zoom-in', captionPosition: 'center' }
const controlValue = control => control.type === 'toggle' ? (control.value ? t({ ko: '켬', en: 'On' }) : t({ ko: '끔', en: 'Off' })) : `${control.value}${control.unit ?? ''}`

/**
 * What a run changed, computed from the draft before and after it: [{ text, note? }]. A project saved without a storyboard
 * has no scenes to compare; the editor invents default ones for display, which the caller must not pass in.
 */
export function summarize(before, after) {
  const items = [], oldScenes = before.scenes, newScenes = after.scenes
  if (oldScenes && newScenes) {
    const pairs = align(oldScenes, newScenes), keptOld = new Set(pairs.map(pair => pair[0])), keptNew = new Set(pairs.map(pair => pair[1]))
    oldScenes.forEach((scene, i) => { if (!keptOld.has(i)) items.push({ text: t({ ko: `장면 ${i + 1} 삭제 · ${nameById(before.assets, scene.asset)}`, en: `Scene ${i + 1} removed · ${nameById(before.assets, scene.asset)}` }) }) })
    newScenes.forEach((scene, j) => { if (!keptNew.has(j)) items.push({ text: t({ ko: `장면 ${j + 1} 추가 · ${nameById(after.assets, scene.asset)} · ${scene.seconds}초`, en: `Scene ${j + 1} added · ${nameById(after.assets, scene.asset)} · ${scene.seconds}s` }), note: scene.caption ? t({ ko: `자막 “${scene.caption}”`, en: `Caption “${scene.caption}”` }) : undefined }) })
    for (const [i, j] of pairs) {
      const changed = FIELDS.filter(([key]) => !same(oldScenes[i][key], newScenes[j][key]))
      if (!changed.length) continue
      const [key, label] = changed[0], show = (value = DEFAULTS[key]) => value === undefined || value === '' ? t({ ko: '없음', en: 'None' }) : key === 'seconds' || key === 'transition' ? t({ ko: `${value}초`, en: `${value}s` }) : key in DEFAULTS ? t(VALUES[value]) : String(value)
      items.push({ text: t({ ko: `장면 ${j + 1} 변경 · ${changed.map(field => field[1].ko).join(', ')}`, en: `Scene ${j + 1} changed · ${changed.map(field => field[1].en.toLowerCase()).join(', ')}` }), note: changed.length === 1 ? `${t(label)} ${show(oldScenes[i][key])} → ${show(newScenes[j][key])}` : undefined })
    }
  }
  const oldAssets = new Map(before.assets.map(asset => [asset.id, asset])), newAssets = new Map(after.assets.map(asset => [asset.id, asset]))
  for (const asset of before.assets) if (!newAssets.has(asset.id)) items.push({ text: t({ ko: `소재 삭제 · ${assetName(before.assets, asset)}`, en: `Asset removed · ${assetName(before.assets, asset)}` }) })
  for (const asset of after.assets) {
    const old = oldAssets.get(asset.id)
    if (!old) items.push({ text: t({ ko: `소재 추가 · ${assetName(after.assets, asset)}`, en: `Asset added · ${assetName(after.assets, asset)}` }) })
    else if (old.label !== asset.label) items.push({ text: t({ ko: `소재 이름 변경 · ${assetName(before.assets, old)} → ${assetName(after.assets, asset)}`, en: `Asset renamed · ${assetName(before.assets, old)} → ${assetName(after.assets, asset)}` }) })
  }
  if (withoutControls(before.html) !== withoutControls(after.html) && !(isBuilt(before) && isBuilt(after))) items.push({ text: t({ ko: '영상 HTML 수정', en: 'Video HTML edited' }) })
  const oldControls = new Map((before.controls ?? []).map(control => [control.id, control]))
  for (const control of after.controls ?? []) {
    const old = oldControls.get(control.id)
    if (!old) items.push({ text: t({ ko: `조정 항목 추가 · ${control.label}`, en: `Control added · ${control.label}` }) })
    else if (!same(old, control)) items.push({ text: t({ ko: `조정 항목 변경 · ${control.label}`, en: `Control changed · ${control.label}` }), note: old.value !== control.value ? `${controlValue(old)} → ${controlValue(control)}` : undefined })
    oldControls.delete(control.id)
  }
  for (const control of oldControls.values()) items.push({ text: t({ ko: `조정 항목 삭제 · ${control.label}`, en: `Control removed · ${control.label}` }) })
  if (before.title !== after.title) items.push({ text: t({ ko: '제목 변경', en: 'Title changed' }), note: `${before.title} → ${after.title}` })
  if (before.width !== after.width || before.height !== after.height) items.push({ text: t({ ko: '화면 크기 변경', en: 'Video size changed' }), note: `${before.width}×${before.height} → ${after.width}×${after.height}` })
  if (before.fps !== after.fps) items.push({ text: t({ ko: '프레임 변경', en: 'Frame rate changed' }), note: `${before.fps}fps → ${after.fps}fps` })
  if (!same(before.style, after.style)) items.push({ text: t({ ko: '영상 스타일 변경', en: 'Video style changed' }) })
  return items
}

/** The scope line of an AI request: the whole video, one scene, or the marked moments of an output. */
function scopeText(scope, assets, scenes) {
  if (scope.kind === 'scene') {
    const scene = scenes[scope.index]
    return `장면 ${scope.index + 1}만 고쳐줘 (소재 ${nameById(assets, scene.asset)}, 자막 “${scene.caption}”, ${scene.seconds}초). 다른 장면의 순서·길이·자막은 바꾸지 마.`
  }
  if (scope.kind === 'markers') {
    return `사용자가 출력본에 표시한 구간만 고쳐줘. 표시한 구간 외에는 바꾸지 마.\n${scope.markers.map(marker => `  ${marker.n}) ${clock(marker.time)}${marker.scene ? `, 장면 ${marker.scene}` : ''}${marker.note ? `, 메모: ${marker.note}` : ''}`).join('\n')}`
  }
  return '영상 전체'
}

/** The message of a profile run: the request, its scope, and every source by name with its id and path. */
export function aiMessage({ brief, scope, assets, scenes, fileId, revision }) {
  const usage = usageOf(assets, scenes)
  const sources = assets.length ? assets.map(asset => `- ${assetName(assets, asset)}: id=${asset.id}, path=${asset.path ?? '(저장하면 정해져)'}, ${kindLabel(asset)}, ${usage.get(asset.id)}`).join('\n') : '(아직 없음)'
  return `HyperFrames 영상 제작 요청: ${brief}
범위: ${scopeText(scope, assets, scenes)}
이 영상의 소재 (요청의 ＠이름은 아래 소재를 가리켜. id는 project.assets의 id, path는 html에서 쓰는 경로야):
${sources}
현재 프로젝트 fileId=${fileId}, revision=${revision}. 먼저 p_hyperframes_guide와 p_hyperframes_read_project를 조회해. 요청에 필요한 새 소재는 내부 search_images로 이미지·영상을 검색하고 필요하면 search_images_by_tags 또는 search_images_by_meaning, search_files를 사용해. view_images/view_media_frames로 필요 장면을 확인해. 외부 URL·가짜 ID를 만들지 마. p_hyperframes_inspect_assets로 실제 원본을 연결해. 새 소재에는 짧은 label을 붙여. 소재·조정 항목의 label과 자막, 그리고 마지막 요약은 ${t({ ko: '한국어', en: 'English' })}로 써. 요청이 자막의 언어를 정했으면 그대로 따라. p_hyperframes_save_project에 현재 fileId와 최신 revision을 전달해 같은 프로젝트의 편집을 저장해. 마지막 요약에는 바꾼 내용만 짧게 쓰고 fileId와 revision은 쓰지 마. 요청이 명시적으로 출력까지 요구하지 않으면 렌더하지 마. 원본 소재는 수정·삭제하지 마. 저장 제안이 대기 중이면 승인 필요 상태로 보고해.`
}

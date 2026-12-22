import { t } from './lang.mjs'

export const FORMAT = 'conai.hyperframes.v1'
export const MAX_DOCUMENT = 64000
// The first entry of each list is what a scene without the field gets, and is not stored.
export const MOTIONS = ['zoom-in', 'zoom-out', 'pan-left', 'pan-right', 'none']
export const CAPTION_POSITIONS = ['center', 'top', 'bottom']
const UNTITLED = { ko: '새 영상', en: 'New video' }
/** The title of a project nobody named, in either language. */
export const DEFAULT_TITLES = Object.values(UNTITLED)
const COLOR = /^#[0-9a-f]{6}$/i
const HASH = /^(?:[a-f0-9]{32}|[a-f0-9]{48})$/
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv', 'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/mp4': 'm4a' }
export function assetPath(id, mime) {
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(id) || !MIME_EXT[mime]) throw new Error(t({ ko: '소재 ID 또는 미디어 형식을 확인해줘.', en: 'Check the asset ID and the media type.' }))
  return `assets/${id}.${MIME_EXT[mime]}`
}

const KINDS = { image: { ko: '이미지', en: 'Image' }, video: { ko: '영상', en: 'Video' }, audio: { ko: '오디오', en: 'Audio' } }
export const kindLabel = asset => t(KINDS[asset?.mimeType?.split('/')[0]] ?? { ko: '소재', en: 'Asset' })
/**
 * Every source's name, unique within the project (mentions and the AI's source list rely on it): its label, or "이미지 2"
 * counted among sources of the same kind. A label is kept as typed unless another source already took it, then it gets " 2",
 * " 3"…; a default name steps past any name in use, so a label like "이미지 3" never shares its name with another source.
 */
function namesOf(assets) {
  const labels = new Set(assets.flatMap(asset => asset.label ? [asset.label] : [])), taken = new Set(), names = new Map(), counts = {}
  for (const asset of assets) if (asset.label) {
    let name = asset.label, n = 2
    while (taken.has(name)) { do name = `${asset.label} ${n++}`; while (labels.has(name)) }
    taken.add(name); names.set(asset.id, name)
  }
  for (const asset of assets) if (!asset.label) {
    const kind = kindLabel(asset)
    let n = counts[kind] = (counts[kind] ?? 0) + 1, name = `${kind} ${n}`
    while (taken.has(name)) name = `${kind} ${++n}`
    taken.add(name); names.set(asset.id, name)
  }
  return names
}
export const assetName = (assets, asset) => namesOf(assets).get(asset.id) ?? asset.label ?? kindLabel(asset)

export function reference(value) {
  if (!value || typeof value !== 'object') throw new Error(t({ ko: '소재 참조가 필요해.', en: 'An asset needs a reference.' }))
  if (value.source === 'library' && HASH.test(value.compositeHash)) return { source: 'library', compositeHash: value.compositeHash }
  if (value.source === 'files' && /^[a-f0-9]{32}$/.test(value.fileId)) return { source: 'files', fileId: value.fileId }
  if (value.source === 'audio' && /^[a-f0-9-]{36}$/.test(value.candidateId)) return { source: 'audio', candidateId: value.candidateId }
  throw new Error(t({ ko: '내부 라이브러리·파일함·오디오의 실제 ID를 사용해줘.', en: 'Use a real ID from Library, Files or Audio.' }))
}
export function validateProject(raw) {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
  if (new TextEncoder().encode(text).length > MAX_DOCUMENT) throw new Error(t({ ko: '프로젝트가 64KB를 넘었어. HTML이나 장면을 줄여줘.', en: 'The project is over 64 KB. Shorten the HTML or remove scenes.' }))
  const p = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!p || p.format !== FORMAT) throw new Error(t({ ko: 'HyperFrames 프로젝트 파일이 아니야.', en: 'This is not a HyperFrames project file.' }))
  if (typeof p.title !== 'string' || !p.title.trim()) throw new Error(t({ ko: '제목을 적어줘.', en: 'Enter a title.' }))
  if (p.title.length > 100) throw new Error(t({ ko: '제목은 100자까지 쓸 수 있어.', en: 'A title can have up to 100 characters.' }))
  for (const key of ['width', 'height']) if (!Number.isInteger(p[key]) || p[key] < 64 || p[key] > 1920 || p[key] % 2) throw new Error(t({ ko: '해상도는 64~1920 사이 짝수여야 해.', en: 'Width and height must be even numbers from 64 to 1920.' }))
  if (p.width * p.height > 1920 * 1080) throw new Error(t({ ko: '화면은 1920×1080까지 만들 수 있어.', en: 'A video can be up to 1920×1080.' }))
  if (![24, 30].includes(p.fps)) throw new Error(t({ ko: '프레임은 24나 30으로 골라줘.', en: 'Choose 24 or 30 frames per second.' }))
  if (!Number.isFinite(p.duration) || p.duration < 1) throw new Error(t({ ko: '영상 길이를 1초 이상으로 정해줘.', en: 'Make the video at least 1 second long.' }))
  if (p.duration > 120) throw new Error(t({ ko: `영상은 120초까지 만들 수 있어. 지금은 ${p.duration}초야.`, en: `A video can be up to 120 seconds long. This one is ${p.duration} seconds.` }))
  if (typeof p.html !== 'string' || !p.html.trim()) throw new Error(t({ ko: 'HTML이 비어 있어.', en: 'The HTML is empty.' }))
  if (p.html.length > 50000) throw new Error(t({ ko: `HTML은 50,000자까지 쓸 수 있어. 지금은 ${p.html.length.toLocaleString('en-US')}자야.`, en: `The HTML can have up to 50,000 characters. This one has ${p.html.length.toLocaleString('en-US')}.` }))
  if (!p.html.includes('data-composition-id') || !p.html.includes('data-duration')) throw new Error(t({ ko: 'HyperFrames 영상 HTML이 아니야. data-composition-id와 data-duration이 있어야 해.', en: 'This is not HyperFrames video HTML. It needs data-composition-id and data-duration.' }))
  if (!Array.isArray(p.assets) || p.assets.length > 24) throw new Error(t({ ko: '소재는 24개까지 사용할 수 있어.', en: 'A video can use up to 24 assets.' }))
  const stage = p.stage ?? 'draft'
  if (!['draft', 'completed', 'archived'].includes(stage)) throw new Error(t({ ko: '프로젝트 상태를 확인해줘.', en: 'Check the project status.' }))
  const ids = new Set()
  const assets = p.assets.map(a => {
    if (!a || !/^[a-z][a-z0-9_-]{0,39}$/.test(a.id) || ids.has(a.id)) throw new Error(t({ ko: '소재 ID는 중복 없이 영문 소문자로 시작해줘.', en: 'Asset IDs must be unique and start with a lowercase letter.' }))
    ids.add(a.id)
    if (a.fingerprint !== undefined && !/^[a-f0-9]{64}$/.test(a.fingerprint)) throw new Error(t({ ko: '소재 리비전 형식이 달라.', en: 'The asset revision has the wrong format.' }))
    if (a.label !== undefined && (typeof a.label !== 'string' || a.label.length > 40)) throw new Error(t({ ko: '소재 이름은 40자까지 쓸 수 있어.', en: 'An asset name can have up to 40 characters.' }))
    return { id: a.id, reference: reference(a.reference), ...(a.label?.trim() ? { label: a.label.trim() } : {}), ...(a.fingerprint ? { fingerprint: a.fingerprint } : {}), ...(a.mimeType ? { mimeType: a.mimeType, path: assetPath(a.id, a.mimeType) } : {}) }
  })
  const scenes = scenesOf(p.scenes, ids), style = styleOf(p.style), controls = controlsOf(p.controls)
  // The html always carries the current control values, whoever saved it.
  const html = applyControls(p.html, controls)
  if (html.length > 50000) throw new Error(t({ ko: 'HTML은 조정 항목을 포함해 50,000자까지 쓸 수 있어.', en: 'The HTML can have up to 50,000 characters, controls included.' }))
  return { format: FORMAT, title: p.title.trim(), stage, width: p.width, height: p.height, fps: p.fps, duration: p.duration, html, assets, ...(scenes ? { scenes } : {}), ...(style ? { style } : {}), ...(controls ? { controls } : {}) }
}
// Look of a composition built from scenes: caption size (percent of the short side), caption colour, music volume.
function styleOf(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(t({ ko: '영상 스타일 형식을 확인해줘.', en: 'Check the video style.' }))
  const style = {}
  if (raw.captionSize !== undefined) {
    if (!Number.isFinite(raw.captionSize) || raw.captionSize < 3 || raw.captionSize > 25) throw new Error(t({ ko: '자막 크기는 3~25 사이로 정해줘.', en: 'Caption size must be from 3 to 25.' }))
    style.captionSize = Math.round(raw.captionSize * 10) / 10
  }
  if (raw.accent !== undefined) {
    if (!COLOR.test(raw.accent)) throw new Error(t({ ko: '자막 색은 #rrggbb 형식으로 써줘.', en: 'Write the caption color as #rrggbb.' }))
    style.accent = raw.accent.toLowerCase()
  }
  if (raw.musicVolume !== undefined) {
    if (!Number.isFinite(raw.musicVolume) || raw.musicVolume < 0 || raw.musicVolume > 1) throw new Error(t({ ko: '음악 볼륨은 0~1 사이로 정해줘.', en: 'Music volume must be from 0 to 1.' }))
    style.musicVolume = Math.round(raw.musicVolume * 100) / 100
  }
  return Object.keys(style).length ? style : undefined
}
// Values the author of the html exposes for adjusting without rewriting it. Each is the CSS custom property --<id>.
function controlsOf(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > 12) throw new Error(t({ ko: '조정 항목은 12개까지 등록할 수 있어.', en: 'A video can have up to 12 controls.' }))
  const ids = new Set()
  const controls = raw.map(c => {
    if (!c || !/^[a-z][a-z0-9-]{0,29}$/.test(c.id) || ids.has(c.id)) throw new Error(t({ ko: '조정 항목 ID는 중복 없이 영문 소문자로 시작해줘.', en: 'Control IDs must be unique and start with a lowercase letter.' }))
    ids.add(c.id)
    if (typeof c.label !== 'string' || !c.label.trim() || c.label.length > 40) throw new Error(t({ ko: '조정 항목 이름은 40자까지 써줘.', en: 'Give each control a name of up to 40 characters.' }))
    const base = { id: c.id, label: c.label.trim() }
    if (c.type === 'toggle' && typeof c.value === 'boolean') return { ...base, type: 'toggle', value: c.value }
    if (c.type === 'color' && COLOR.test(c.value)) return { ...base, type: 'color', value: c.value.toLowerCase() }
    if (c.type === 'range' && [c.min, c.max, c.step, c.value].every(Number.isFinite) && c.min < c.max && c.step > 0 && c.value >= c.min && c.value <= c.max
      && (c.unit === undefined || (typeof c.unit === 'string' && c.unit.length <= 8))) return { ...base, type: 'range', min: c.min, max: c.max, step: c.step, value: c.value, ...(c.unit ? { unit: c.unit } : {}) }
    throw new Error(t({ ko: `조정 항목 ‘${base.label}’의 종류와 값을 확인해줘.`, en: `Check the type and value of the control ‘${base.label}’.` }))
  })
  return controls.length ? controls : undefined
}
/** Writes the control values into the html as custom properties on :root (a toggle is 1 or 0), replacing the previous block. */
export function applyControls(html, controls = []) {
  const block = controls.length ? `<style id="hf-controls">:root{${controls.map(c => `--${c.id}:${c.type === 'toggle' ? (c.value ? 1 : 0) : c.value}`).join(';')}}</style>` : ''
  const existing = /<style id="hf-controls">[^<]*<\/style>/
  if (existing.test(html)) return html.replace(existing, () => block)
  if (!block) return html
  const head = html.indexOf('</head>'), at = head >= 0 ? head : Math.max(0, html.search(/<[a-z][^>]*data-composition-id/i))
  return html.slice(0, at) + block + html.slice(at)
}
// The editor's storyboard: which source each scene shows, for how long, with which caption, motion, cross-fade from
// the scene before and caption position. The html is built from it only on request, so hand edits survive; scenes
// whose source was removed are dropped.
function scenesOf(raw, ids) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.length > 24) throw new Error(t({ ko: '장면은 24개까지 만들 수 있어.', en: 'A video can have up to 24 scenes.' }))
  return raw.filter(scene => scene && (scene.asset === null || ids.has(scene.asset))).map(scene => {
    if (!Number.isFinite(scene.seconds) || scene.seconds < 0.5 || scene.seconds > 60) throw new Error(t({ ko: '장면 길이는 0.5~60초로 정해줘.', en: 'A scene must be 0.5 to 60 seconds long.' }))
    if (typeof (scene.caption ?? '') !== 'string' || (scene.caption ?? '').length > 200) throw new Error(t({ ko: '자막은 200자까지 쓸 수 있어.', en: 'A caption can have up to 200 characters.' }))
    if (scene.motion !== undefined && !MOTIONS.includes(scene.motion)) throw new Error(t({ ko: '장면 움직임을 확인해줘.', en: 'Check the scene motion.' }))
    if (scene.transition !== undefined && (!Number.isFinite(scene.transition) || scene.transition < 0 || scene.transition > 2)) throw new Error(t({ ko: '전환은 0~2초로 정해줘.', en: 'A transition must be 0 to 2 seconds long.' }))
    if (scene.captionPosition !== undefined && !CAPTION_POSITIONS.includes(scene.captionPosition)) throw new Error(t({ ko: '자막 위치를 확인해줘.', en: 'Check the caption position.' }))
    return {
      asset: scene.asset, seconds: Math.round(scene.seconds * 10) / 10, caption: scene.caption ?? '',
      ...(scene.motion && scene.motion !== MOTIONS[0] ? { motion: scene.motion } : {}),
      ...(scene.transition ? { transition: Math.round(scene.transition * 10) / 10 } : {}),
      ...(scene.captionPosition && scene.captionPosition !== CAPTION_POSITIONS[0] ? { captionPosition: scene.captionPosition } : {}),
    }
  })
}
const visual = asset => /^(image|video)\//.test(asset?.mimeType ?? '')
export function defaultScenes(title, assets) {
  const scenes = assets.filter(visual).map((asset, i) => ({ asset: asset.id, seconds: 4, caption: i === 0 ? title : '' }))
  return scenes.length ? scenes : [{ asset: null, seconds: 4, caption: title }]
}
export const scenesDuration = scenes => Math.round(scenes.reduce((sum, scene) => sum + scene.seconds, 0) * 10) / 10
const escape = text => String(text).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
// from → to of the tween on a still, per motion.
const STILL_MOTION = {
  'zoom-in': ['{scale:1}', '{scale:1.06'], 'zoom-out': ['{scale:1.06}', '{scale:1'],
  'pan-left': ['{scale:1.08,xPercent:3}', '{scale:1.08,xPercent:-3'], 'pan-right': ['{scale:1.08,xPercent:-3}', '{scale:1.08,xPercent:3'],
}
const CAPTION_ALIGN = { top: 'flex-start', bottom: 'flex-end' }
/**
 * A GSAP composition: scenes in order on their own tracks, a slow move on stills, captions rising in, audio sources under
 * everything. A scene with a transition fades in over the one before, which stays on screen that much longer. Scenes and a
 * style without the optional fields produce exactly the html earlier versions did: the editor recognises a composition it
 * built by comparing with this output.
 */
export function composeHtml({ width, height, assets, style = {} }, scenes) {
  const byId = new Map(assets.map(asset => [asset.id, asset]))
  const duration = scenesDuration(scenes), sections = [], motion = []
  const fadeOf = (scene, i) => i > 0 && scene ? Math.min(scene.transition ?? 0, scene.seconds) : 0
  let start = 0
  scenes.forEach((scene, i) => {
    const asset = byId.get(scene.asset), seconds = scene.seconds, fade = fadeOf(scene, i), hold = fadeOf(scenes[i + 1], i + 1)
    const shown = hold ? Math.round((seconds + hold) * 10) / 10 : seconds
    const media = asset?.mimeType?.startsWith('video/') ? `<video src="${asset.path}" data-start="${start}" data-duration="${shown}" data-track-index="${i}" muted playsinline></video>`
      : asset?.mimeType?.startsWith('image/') ? `<img src="${asset.path}" alt="">` : ''
    const move = STILL_MOTION[scene.motion ?? MOTIONS[0]]
    if (move && asset?.mimeType?.startsWith('image/')) motion.push(`tl.fromTo('#scene-${i} img',${move[0]},${move[1]},duration:${seconds},ease:'none'},${start});`)
    if (fade) motion.push(`tl.fromTo('#scene-${i}',{opacity:0},{opacity:1,duration:${fade},ease:'none'},${start});`)
    if (scene.caption) motion.push(`tl.fromTo('#scene-${i} h1',{opacity:0,y:40},{opacity:1,y:0,duration:0.7},${start});`)
    const align = CAPTION_ALIGN[scene.captionPosition]
    sections.push(`<section id="scene-${i}" class="clip scene" data-start="${start}" data-duration="${shown}" data-track-index="${i}">${media}${scene.caption ? `<h1${align ? ` style="align-self:${align}"` : ''}>${escape(scene.caption)}</h1>` : ''}</section>`)
    start = Math.round((start + seconds) * 10) / 10
  })
  const audio = assets.filter(asset => asset.mimeType?.startsWith('audio/')).map((asset, i) => `<audio id="audio-${i}" src="${asset.path}" data-start="0" data-duration="${duration}" data-track-index="${scenes.length + i}" data-volume="${style.musicVolume ?? 0.8}"></audio>`)
  const captionSize = Math.round(Math.min(width, height) * (style.captionSize ?? 10) / 100)
  return `<!doctype html><html lang="ko"><head><meta charset="UTF-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#131313;color:#fff;font-family:"Noto Sans CJK KR",sans-serif}.scene{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden}.scene img,.scene video{position:absolute;width:100%;height:100%;object-fit:cover}h1{position:relative;font-size:${captionSize}px;text-shadow:0 3px 20px #000;padding:40px;text-align:center${style.accent ? `;color:${style.accent}` : ''}}</style></head><body><div id="root" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${width}" data-height="${height}">${sections.join('\n')}${audio.join('')}</div><script src="vendor/gsap.min.js"></script><script>const tl=gsap.timeline({paused:true});${motion.join('')}window.__timelines={main:tl};</script></body></html>`
}
export function starter(title = t(UNTITLED), assets = []) {
  const scenes = defaultScenes(title, assets), size = { width: 1280, height: 720, assets }
  return { format: FORMAT, title, width: 1280, height: 720, fps: 30, duration: scenesDuration(scenes), assets, scenes, html: composeHtml(size, scenes) }
}

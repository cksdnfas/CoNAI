import { t } from './lang.mjs'
import { esc, iconButton, icon, thumbUrl, badge } from './util.mjs'
import { nodeById, s, repTake, takesOf, cutState, cutRunning, continuationOf, profileOf, settingsOf } from './state.mjs'
import { MODES } from './domain.mjs'
import { reviewRow, assistantChanges } from './inspector.mjs'
import { checkHtml, review } from './check.mjs'

const row = (title, content) => `<div class="conai-field-row"><span>${title}</span><div class="studio-fields">${content}</div></div>`
const shown = value => Number(Number(value).toFixed(2))
const sec = t({ ko: '초', en: 's' })
/** A number field with its unit inside the frame; two decimals are shown, and a value nobody changed is never sent back. */
function number(key, label, value, unit, min, max) {
  return `<label class="studio-num"><input type="number" aria-label="${label}" data-prop-edit="${key}" min="${min}" ${max == null ? '' : `max="${shown(max)}"`} step="any" value="${shown(value)}"${unit === '%' ? ' data-percent' : ''}><span>${unit}</span></label>`
}
const pct = (key, label, value, min = 0, max = 100) => number(key, label, value * 100, '%', min, max)
const place = clip => row(t({ ko: '위치', en: 'Position' }), pct('x', t({ ko: '가로 위치 (%)', en: 'Horizontal position (%)' }), clip.x) + pct('y', t({ ko: '세로 위치 (%)', en: 'Vertical position (%)' }), clip.y))
const opacity = clip => row(t({ ko: '불투명도', en: 'Opacity' }), pct('opacity', t({ ko: '불투명도 (%)', en: 'Opacity (%)' }), clip.opacity))
const time = clip => row(t({ ko: '시간', en: 'Time' }), number('at', t({ ko: '시작 시간(초)', en: 'Start time (s)' }), clip.at, sec, 0) + number('end', t({ ko: '종료 시간(초)', en: 'End time (s)' }), clip.end, sec, 0))
const choice = (name, value, options) => `<div class="conai-segmented full">${options.map(([key, label, hint]) => `<button data-${name}="${key}" aria-pressed="${value === key}"${hint ? ` title="${hint}"` : ''}>${label}</button>`).join('')}</div>`
const button = (key, label, cls = '') => `<button data-studio="${key}" class="${cls}">${label}</button>`
const group = (...rows) => { const body = rows.filter(Boolean).join(''); return body ? `<div class="studio-group">${body}</div>` : '' }

function captionFields(clip) {
  return group(`<textarea class="studio-caption" aria-label="${t({ ko: '자막 내용', en: 'Caption text' })}" data-prop-edit="text" rows="2">${esc(clip.text)}</textarea>`, time(clip))
    + group(row(t({ ko: '크기', en: 'Size' }), number('size', t({ ko: '자막 크기(1080p 기준)', en: 'Caption size (at 1080p)' }), clip.size, 'px', 1, 1080)),
      row(t({ ko: '정렬', en: 'Align' }), choice('align', clip.align, [['left', t({ ko: '왼쪽', en: 'Left' })], ['center', t({ ko: '가운데', en: 'Center' })], ['right', t({ ko: '오른쪽', en: 'Right' })]])),
      row(t({ ko: '글자색', en: 'Color' }), `<input type="color" data-prop-edit="color" value="${clip.color}" aria-label="${t({ ko: '자막 색상', en: 'Caption color' })}"><span class="studio-fig">${clip.color.toUpperCase()}</span>`),
      row(t({ ko: '외곽선', en: 'Outline' }), number('stroke', t({ ko: '검은 외곽선 두께', en: 'Black outline width' }), clip.stroke, 'px', 0, 1080)))
    + group(place(clip), opacity(clip))
}
function sourceFields(plan, clip) {
  const main = clip.track === 'video', image = clip.kind === 'image', videos = plan.clips.filter(c => c.track === 'video'), index = videos.indexOf(clip)
  const head = `<div class="studio-row"><input data-prop-edit="name" aria-label="${t({ ko: '클립 이름', en: 'Clip name' })}" value="${esc(clip.name)}">${main ? iconButton('left', t({ ko: '앞으로', en: 'Move earlier' }), `data-shift="-1" ${index < 1 ? 'disabled' : ''}`) + iconButton('right', t({ ko: '뒤로', en: 'Move later' }), `data-shift="1" ${index === videos.length - 1 ? 'disabled' : ''}`) : ''}${iconButton('trim', t({ ko: '구간 삭제', en: 'Delete range' }), 'data-studio="cut"')}</div>`
  return head
    + group(!main && time(clip),
      image ? main && row(t({ ko: '길이', en: 'Length' }), number('length', t({ ko: '이미지 길이(초)', en: 'Image length (s)' }), clip.duration, sec, shown(1 / plan.fps)))
        : row(t({ ko: '원본', en: 'Source' }), number('in', t({ ko: '원본 시작(초)', en: 'Source start (s)' }), clip.in, sec, 0, clip.sourceDuration) + number('out', t({ ko: '원본 종료(초)', en: 'Source end (s)' }), clip.out, sec, 0, clip.sourceDuration)),
      !image && row(t({ ko: '속도', en: 'Speed' }), number('speed', t({ ko: '재생 속도', en: 'Playback speed' }), clip.speed, t({ ko: '배', en: '×' }), .25, 4) + `<span class="studio-fig muted">${shown(clip.duration)}${sec}</span>`),
      main && index > 0 && row(t({ ko: '디졸브', en: 'Dissolve' }), number('transition', t({ ko: '앞 장면과 디졸브(초)', en: 'Dissolve from the previous clip (s)' }), clip.transition, sec, 0, Math.min(clip.duration, videos[index - 1].duration - videos[index - 1].transition))))
    + (main ? group(row(t({ ko: '화면', en: 'Frame' }), choice('fit', clip.fit, [['contain', t({ ko: '맞춤', en: 'Fit' }), t({ ko: '원본 전체 표시', en: 'Show the whole picture' })], ['cover', t({ ko: '채움', en: 'Fill' }), t({ ko: '여백 없이 화면 채우기', en: 'Fill the frame, no bars' })]])), clip.fit === 'cover' && place(clip)) : '')
    + (clip.track === 'overlay' ? group(row(t({ ko: '크기', en: 'Size' }), pct('scale', t({ ko: '겹친 화면 크기 (%)', en: 'Overlay size (%)' }), clip.scale, 5)), place(clip), opacity(clip)) : '')
    + (image ? '' : group(row(t({ ko: '음량', en: 'Volume' }), pct('volume', t({ ko: '음량 (%)', en: 'Volume (%)' }), clip.volume, 0, 200) + iconButton(clip.volume ? 'volume' : 'mute', clip.volume ? t({ ko: '클립 음소거', en: 'Mute clip' }) : t({ ko: '클립 소리 켜기', en: 'Unmute clip' }), 'data-studio="mute-clip"')),
      row(t({ ko: '페이드', en: 'Fade' }), number('fadeIn', t({ ko: '페이드 인(초)', en: 'Fade in (s)' }), clip.fadeIn, sec, 0, clip.duration) + number('fadeOut', t({ ko: '페이드 아웃(초)', en: 'Fade out (s)' }), clip.fadeOut, sec, 0, clip.duration)),
      clip.kind === 'video' && clip.track !== 'audio' && button('detach', t({ ko: '소리 분리', en: 'Detach audio' }), 'studio-detach')))
}

function takeStrip(node, clip, viewing) {
  const takes = takesOf(node.id)
  const ready = takes.filter(take => take.resultHash)
  if (!ready.length) return ''
  const cards = ready.map(take => `<button class="conai-media-card" data-preview-take="${esc(take.id)}" aria-pressed="${viewing?.id === take.id}"><span class="conai-media">
    ${take.output === 'audio' ? icon('music',22) : `<img alt="" loading="lazy" src="${thumbUrl(take.resultHash)}">`}
    <span class="conai-overlay-badge xs bl">${t({ ko: '테이크', en: 'Take' })} ${takes.indexOf(take)+1}${clip.takeId === take.id ? t({ ko: ' · 사용 중', en: ' · In use' }) : ''}</span></span></button>`).join('')
  return `<div class="studio-takes">${cards}</div>${viewing && viewing.id !== clip.takeId ? `<div class="studio-row">${button('revert-take', t({ ko: '돌아가기', en: 'Back' }), 'ghost')}${button('use-take', t({ ko: '이 클립에 적용', en: 'Use in this clip' }))}</div>` : ''}`
}
function generatorFields(node, clip, viewing) {
  const live = cutState(node), running = cutRunning(node), cut = node.kind === 'cut', raw = Boolean(node.data.raw?.trim())
  const profile = profileOf(node), options = settingsOf(node.kind)
  const link = cut && continuationOf(node)
  const modeSelect = cut ? `<select aria-label="${t({ ko: '컷 모드', en: 'Cut mode' })}" data-field="mode">${MODES.map(mode=>`<option ${mode===node.data.mode?'selected':''}>${mode}</option>`).join('')}</select>` : ''
  const promptName = raw ? t({ ko: '원문', en: 'Raw prompt' }) : t({ ko: '프롬프트', en: 'Prompt' }), pickSetting = t({ ko: '설정 선택', en: 'Choose settings' })
  const prompts = `<div class="studio-row"><b>${promptName}</b><span class="conai-spacer"></span>${button('node', t({ ko: '입력·상세', en: 'Inputs and details' }), 'ghost sm')}</div>
    <textarea class="studio-gen" data-field="${raw?'raw':'prompt'}" aria-label="${promptName}" rows="5">${esc(raw ? node.data.raw : node.data.prompt)}</textarea>`
  return `<div class="studio-row"><b class="conai-row-title" title="${esc(node.data.name)}">${esc(node.data.name)}</b><span class="conai-spacer"></span>${live.word ? badge(live.word,live.key==='failed'?'destructive':'') : ''}${modeSelect}</div>
    ${takeStrip(node,clip,viewing)}
    ${link?.stale ? `<div class="conai-alert warn">${icon('alert')}<span>${t({ ko: '앞 컷이 바뀌기 전 프레임을 쓰고 있어', en: 'Uses a frame from before the previous cut changed' })}</span>${button('repull', t({ ko: '다시 뽑기', en: 'Update' }), 'sm')}</div>` : ''}
    ${live.key==='failed' && live.take?.error ? `<div class="conai-alert destructive">${icon('alert')}<span>${esc(live.take.error)}</span></div>` : ''}
    ${prompts}
    <div class="studio-row">
      <select aria-label="${t({ ko: '생성 설정', en: 'Generation settings' })}" title="${esc(profile?.label ?? pickSetting)}" data-field="profileId"><option disabled value="" ${profile?'':'selected'}>${pickSetting}</option>${options.map(option=>`<option value="${esc(option.id)}" ${profile?.id === option.id?'selected':''}>${esc(option.label)}</option>`).join('')}</select>
      ${cut ? `<label class="studio-num"><input data-field="duration" type="number" min="1" max="60" step="1" value="${node.data.duration}" aria-label="${t({ ko: '생성 길이(초)', en: 'Length to generate (s)' })}"><span>${sec}</span></label>` : ''}
      ${iconButton('sliders', t({ ko: '생성 설정 관리', en: 'Manage generation settings' }), 'data-studio="settings"')}
    </div>
    <div class="studio-row studio-run">
      ${cut && takesOf(node.id).filter(take=>take.resultHash).length>=2 ? button('compare', t({ ko: '비교', en: 'Compare' })) : ''}
      ${running ? (live.take?.jobId ? `<button data-action="cancel" data-take="${esc(live.take.id)}">${t({ ko: '생성 취소', en: 'Cancel' })}</button>` : `<button disabled>${t({ ko: '생성 중', en: 'Generating' })}</button>`) : `<button data-studio="generate" ${s.runBusy?'disabled':''}>${profile ? clip.ref ? t({ ko: '다시 생성', en: 'Generate again' }) : t({ ko: '생성', en: 'Generate' }) : pickSetting}</button>`}
    </div>`
}
export function propertyPanel(plan, clip, tab, viewing) {
  const node = nodeById(clip?.nodeId), generator = ['gen','cut'].includes(node?.kind)
  const tabs = [['clip', !clip ? t({ ko: '영상', en: 'Video' }) : clip.track === 'text' ? t({ ko: '자막', en: 'Caption' }) : t({ ko: '클립', en: 'Clip' })],
    ...(generator ? [['generate', t({ ko: '생성', en: 'Generate' })], ['review', t({ ko: '검수', en: 'Review' })]] : []),
    ['check', t({ ko: '체크', en: 'Check' })], ['assistant', t({ ko: 'AI 변경', en: 'AI' })]]
  const key = tabs.some(([id])=>id===tab) ? tab : 'clip'
  const { problems } = review(), nav = tabs.map(([id,label])=>`<button data-studio-tab="${id}" aria-pressed="${key===id}" class="${key===id?'active':''}">${label}${id==='check'&&problems.length?` <span class="conai-tabs-count">${problems.length}</span>`:''}</button>`).join('')
  if (key==='assistant') return {nav,body:assistantChanges()}
  if (key==='check') return {nav,body:checkHtml()}
  if (!clip) return {nav,body:`<dl class="conai-kv"><dt>${t({ ko: '비율', en: 'Aspect ratio' })}</dt><dd>${plan.aspect}</dd><dt>${t({ ko: '해상도', en: 'Resolution' })}</dt><dd>${plan.width} × ${plan.height}</dd><dt>${t({ ko: '프레임', en: 'Frame rate' })}</dt><dd>${plan.fps} fps</dd><dt>${t({ ko: '길이', en: 'Length' })}</dt><dd>${shown(plan.duration)}${sec}</dd></dl>${button('format', t({ ko: '영상 설정', en: 'Video settings' }))}`}
  let body
  if (key==='generate') body = generatorFields(node,clip,viewing)
  else if (key==='review') {
    body = `<b>${esc(node.data.name)}</b>${reviewRow(node, t({ ko: '컷 검수', en: 'Cut review' }))}${takeStrip(node,clip,viewing)}`
    if (viewing) body += `<div class="studio-row"><b>${t({ ko: '선택한 테이크', en: 'Selected take' })}</b><span class="conai-spacer"></span>${viewing.id===repTake(node)?.id ? badge(t({ ko: '대표', en: 'Main' }), 'ok') : button('representative', t({ ko: '대표로', en: 'Make main' }))}</div>${reviewRow(viewing, t({ ko: '테이크 검수', en: 'Take review' }))}
      ${node.kind==='cut'?`<div class="studio-row"><button data-action="extract-take" data-take="${esc(viewing.id)}">${t({ ko: '프레임 추출', en: 'Extract frame' })}</button><button data-action="upscale" data-take="${esc(viewing.id)}">${t({ ko: '업스케일', en: 'Upscale' })}</button></div>`:''}`
    body += button('node', t({ ko: '전체 생성 이력', en: 'Full generation history' }))
  } else body = clip.track==='text' ? captionFields(clip) : sourceFields(plan,clip)
  return {nav,body}
}

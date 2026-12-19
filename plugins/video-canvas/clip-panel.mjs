import { esc, iconButton, icon, thumbUrl, badge } from './util.mjs'
import { nodeById, s, repTake, takesOf, cutState, cutRunning, continuationOf, profileOf, settingsOf } from './state.mjs'
import { MODES } from './domain.mjs'
import { reviewRow, assistantChanges } from './inspector.mjs'

const labels = { video: '영상', audio: '오디오', overlay: '겹치기', text: '자막' }
const row = (title, content) => `<div class="studio-setting"><span>${title}</span>${content}</div>`
const round = value => Number(value.toFixed(6))
function input(key, label, value, min, max, step = 'any') {
  return `<input type="number" aria-label="${label}" data-prop-edit="${key}" min="${min}" ${max == null ? '' : `max="${max}"`} step="${step}" value="${round(value)}">`
}
const range = (left, right) => `<div class="studio-range">${left}<span>–</span>${right}</div>`
const pct = (key, label, value, min = 0, max = 100) => `<label class="studio-pct">${input(key, label, Number((value * 100).toFixed(2)), min, max)}<span>%</span></label>`
const positionFields = clip => row('위치', '<span class="muted">X</span>' + pct('x', '가로 위치 (%)', clip.x) + '<span class="muted">Y</span>' + pct('y', '세로 위치 (%)', clip.y))
const stylePosition = clip => positionFields(clip) + row('불투명도', pct('opacity', '불투명도 (%)', clip.opacity))
const clipLength = clip => `<span class="muted studio-fig">${Number(clip.duration.toFixed(2))}초</span>`
const button = (key, label, cls = '') => `<button data-studio="${key}" class="${cls}">${label}</button>`
const ruler = clip => range(input('at', '시작 시간(초)', clip.at, 0), input('end', '종료 시간(초)', clip.end, 0))
function captionFields(clip) {
  return `<div class="studio-row"><b>자막</b><span class="conai-spacer"></span>${clipLength(clip)}</div>
    <textarea class="studio-caption" aria-label="자막 내용" data-prop-edit="text" rows="2">${esc(clip.text)}</textarea>
    ${row('시간(초)', ruler(clip))}<div class="studio-rule"></div>
    ${row('크기', input('size', '자막 크기', clip.size, 1, 1080) + '<span class="muted">px · 1080p 기준</span>')}
    ${row('정렬', `<div class="conai-segmented full">${['left','center','right'].map((a,i)=>`<button data-align="${a}" aria-pressed="${clip.align === a}">${['왼쪽','가운데','오른쪽'][i]}</button>`).join('')}</div>`)}
    ${row('글자색', `<input type="color" data-prop-edit="color" value="${clip.color}" aria-label="자막 색상"><span class="studio-fig">${clip.color.toUpperCase()}</span>`)}
    ${row('외곽선', input('stroke', '검은 외곽선 두께', clip.stroke, 0, 1080) + '<span class="muted">px</span>')}
    ${stylePosition(clip)}`
}

function sourceFields(plan, clip) {
  const main = clip.track === 'video', image = clip.kind === 'image'
  const videos = plan.clips.filter(c => c.track === 'video'), index = videos.indexOf(clip)
  const transition = main && index > 0 ? row('디졸브', input('transition', '앞 장면과 디졸브(초)', clip.transition, 0, Math.min(clip.duration, videos[index-1].duration - videos[index-1].transition)) + '<span class="muted">초</span>') : ''
  const fit = main ? row('화면', `<div class="conai-segmented full">
    <button data-fit="contain" aria-pressed="${clip.fit==='contain'}" title="원본 전체 표시">맞춤</button>
    <button data-fit="cover" aria-pressed="${clip.fit==='cover'}" title="여백 없이 화면 채우기">채움</button></div>`)
     + (clip.fit==='cover' ? positionFields(clip) : '') : ''
  const audio = image ? '' : `<div class="studio-rule"></div>
    ${row('음량', pct('volume','음량 (%)',clip.volume,0,200) + iconButton(clip.volume ? 'volume' : 'mute', clip.volume ? '클립 음소거' : '클립 소리 켜기','data-studio="mute-clip"'))}
    ${row('페이드', `<label>인(초)${input('fadeIn','페이드 인(초)',clip.fadeIn,0,clip.duration)}</label><label>아웃(초)${input('fadeOut','페이드 아웃(초)',clip.fadeOut,0,clip.duration)}</label>`)}
    ${clip.kind === 'video' && clip.track !== 'audio' ? button('detach','오디오 분리') : ''}`
  const order = main ? `<div class="studio-row">
    <button data-shift="-1" ${index < 1 ? 'disabled':''}>앞으로</button><button data-shift="1" ${index === videos.length-1 ? 'disabled':''}>뒤로</button>
    <button data-studio="cut">구간 삭제</button></div>` : ''
  return `<div class="studio-row"><b>${labels[clip.track]}</b>${main ? `<span class="muted">${index+1} / ${videos.length}</span>` : ''}<span class="conai-spacer"></span>${clipLength(clip)}</div>
    <input data-prop-edit="name" aria-label="클립 이름" value="${esc(clip.name)}">
    ${!main ? row('시간(초)',ruler(clip)) : ''}
    ${image ? main ? row('길이(초)', input('length','이미지 길이(초)',clip.duration,1/plan.fps)) : '' : row('원본(초)', range(input('in','원본 시작(초)',clip.in,0,clip.sourceDuration),input('out','원본 종료(초)',clip.out,0,clip.sourceDuration)))}
    ${!image ? row('속도', input('speed','재생 속도',clip.speed,.25,4) + '<span class="muted">배</span>') : ''}
    ${fit}${transition}${order}
    ${clip.track === 'overlay' ? row('크기',pct('scale','겹친 화면 크기 (%)',clip.scale,5)) + stylePosition(clip) : ''}
    ${audio}`
}

function takeStrip(node, clip, viewing) {
  const takes = takesOf(node.id)
  const ready = takes.filter(t => t.resultHash)
  if (!ready.length) return ''
  const cards = ready.map(t => `<button class="conai-media-card" data-preview-take="${esc(t.id)}" aria-pressed="${viewing?.id === t.id}"><span class="conai-media">
    ${t.output === 'audio' ? icon('music',22) : `<img alt="" loading="lazy" src="${thumbUrl(t.resultHash)}">`}
    <span class="conai-overlay-badge xs bl">테이크 ${takes.indexOf(t)+1}${clip.takeId === t.id ? ' · 사용 중' : ''}</span></span></button>`).join('')
  return `<div class="studio-takes">${cards}</div>${viewing && viewing.id !== clip.takeId ? `<div class="studio-row">${button('revert-take','돌아가기','ghost')}${button('use-take','이 클립에 적용','primary')}</div>` : ''}`
}
function generatorFields(node, clip, viewing) {
  const live = cutState(node), running = cutRunning(node), cut = node.kind === 'cut', raw = Boolean(node.data.raw?.trim())
  const profile = profileOf(node), options = settingsOf(node.kind)
  const link = cut && continuationOf(node)
  const modeSelect = cut ? `<select aria-label="컷 모드" data-field="mode">${MODES.map(mode=>`<option ${mode===node.data.mode?'selected':''}>${mode}</option>`).join('')}</select>` : ''
  const prompts = `<div class="studio-row"><b>${raw?'원문':'프롬프트'}</b><span class="conai-spacer"></span>${button('node','입력·상세','ghost sm')}</div>
    <textarea class="studio-gen" data-field="${raw?'raw':'prompt'}" aria-label="${raw?'원문':'프롬프트'}" rows="5">${esc(raw ? node.data.raw : node.data.prompt)}</textarea>`
  return `<div class="studio-row"><b class="conai-row-title" title="${esc(node.data.name)}">${esc(node.data.name)}</b><span class="conai-spacer"></span>${live.word ? badge(live.word,live.key==='failed'?'destructive':'') : ''}${modeSelect}</div>
    ${takeStrip(node,clip,viewing)}
    ${link?.stale ? `<div class="studio-row warning">앞 컷의 이전 프레임${button('repull','다시 뽑기','sm')}</div>` : ''}
    ${live.key==='failed' && live.take?.error ? `<p class="error">${esc(live.take.error)}</p>` : ''}
    ${prompts}
    <div class="studio-row">
      <select aria-label="생성 설정" title="${esc(profile?.label ?? '설정 선택')}" data-field="profileId"><option disabled value="" ${profile?'':'selected'}>설정 선택</option>${options.map(option=>`<option value="${esc(option.id)}" ${profile?.id === option.id?'selected':''}>${esc(option.label)}</option>`).join('')}</select>
      ${cut ? `<label class="studio-pct"><input data-field="duration" type="number" min="1" max="60" step="1" value="${node.data.duration}" aria-label="생성 길이(초)"><span>초</span></label>` : ''}
      ${iconButton('settings','생성 설정 관리','data-studio="settings"')}
    </div>
    <div class="studio-row studio-run">
      ${cut && takesOf(node.id).filter(t=>t.resultHash).length>=2 ? button('compare','비교') : ''}
      ${running ? (live.take?.jobId ? `<button data-action="cancel" data-take="${esc(live.take.id)}">생성 취소</button>` : '<button disabled>생성 중</button>') : `<button data-studio="generate" class="primary" ${s.runBusy?'disabled':''}>${profile ? clip.ref ? '다시 생성' : '생성' : '설정 선택'}</button>`}
    </div>`
}
export function propertyPanel(plan, clip, tab, viewing) {
  const node = nodeById(clip?.nodeId), generator = ['gen','cut'].includes(node?.kind)
  const tabs = [['clip',clip?.track==='text'?'자막':'클립'],...(generator?[['generate','생성'],['review','검수']]:[]),['assistant','AI 변경']]
  const key = tabs.some(([id])=>id===tab) ? tab : 'clip'
  const nav = tabs.map(([id,label])=>`<button data-studio-tab="${id}" aria-pressed="${key===id}" class="${key===id?'active':''}">${label}</button>`).join('')
  if (key==='assistant') return {nav,body:assistantChanges()}
  if (!clip) return {nav,body:`<h2>영상 설정</h2><span class="muted">${plan.width} × ${plan.height} · ${plan.fps} fps</span>${button('format','화면 비율과 해상도')}${button('add-cut','새 컷 만들기')}${button('import','소재 가져오기')}`}
  let body
  if (key==='generate') body = generatorFields(node,clip,viewing)
  else if (key==='review') {
    body = `<b>${esc(node.data.name)}</b>${reviewRow(node,'컷 검수')}${takeStrip(node,clip,viewing)}`
    if (viewing) body += `<div class="studio-row"><b>선택한 테이크</b><span class="conai-spacer"></span>${viewing.id===repTake(node)?.id?badge('대표','ok'):button('representative','대표로')}</div>${reviewRow(viewing,'테이크 검수')}
      ${node.kind==='cut'?`<div class="studio-row"><button data-action="extract-take" data-take="${esc(viewing.id)}">프레임 추출</button><button data-action="upscale" data-take="${esc(viewing.id)}">업스케일</button></div>`:''}`
    body += button('node','전체 생성 이력')
  } else body = clip.track==='text' ? captionFields(clip) : sourceFields(plan,clip)
  return {nav,body}
}

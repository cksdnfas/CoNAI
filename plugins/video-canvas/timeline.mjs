import { fail, normalizeRef, outputOf, representativeTake, resultRef, sequenceOf } from './domain.mjs'

const FORMAT = { aspect: ['16:9', '9:16', '1:1'], resolution: [720, 1080], fps: [24, 30, 60] }
const MEDIA = ['takeId', 'speed', 'volume', 'fadeIn', 'fadeOut']
const POSITION = ['at', 'x', 'y', 'opacity']
const TRACKS = {
  video: [...MEDIA, 'transition', 'fit', 'x', 'y'],
  overlay: [...MEDIA, ...POSITION, 'scale'],
  audio: [...MEDIA, 'at'],
  text: [...POSITION, 'text', 'size', 'stroke', 'align', 'color'],
}
const ACTIONS = {
  set: ['fields'], move: ['index', 'at'], remove: [], duplicate: [], split: ['time'], cut: ['from', 'to'],
}
const main = clip => clip.track === 'video'
const record = item => item && typeof item === 'object' && !Array.isArray(item)
const nonblank = value => typeof value === 'string' && value.trim() && !value.includes('\0')
const frames = (seconds, fps) => Math.round(seconds * fps + 1e-8)
const snap = (seconds, fps) => frames(seconds, fps) / fps

function checkKeys(item, allowed, track) {
  if (!record(item)) fail('타임라인 편집 값은 객체로 넣어줘.')
  for (const key of Object.keys(item)) {
    if (allowed.includes(key) && item[key] !== undefined) continue
    if (track && track !== 'text' && TRACKS.text.includes(key) && !POSITION.includes(key)) {
      fail(`${key}는 자막(text)에 쓰는 필드야. 자막 추가 시 같은 add에 넣거나 기존 자막의 클립 ID를 골라줘.`)
    }
    fail(`타임라인에서 쓸 수 없는 필드야: ${key}`)
  }
}

function fields(track) {
  if (typeof track !== 'string' || !Object.hasOwn(TRACKS, track)) fail('트랙은 video, overlay, audio, text 중 하나로 골라줘.')
  return ['name', 'in', 'out', ...TRACKS[track]]
}

function number(key, value, min = 0, max = Number.MAX_SAFE_INTEGER / 60) {
  if (!Number.isFinite(value) || value < min || value > max) fail(`${key} 값이 범위를 벗어났어.`)
  return value
}

// Only the edit decisions belong in the project. The resolved media and playback positions are derived.
function draft(project) {
  const data = project.timeline ?? { clips: sequenceOf(project).map(id => ({ id, track: 'video', nodeId: id })) }
  checkKeys(data, ['clips', ...Object.keys(FORMAT)])
  if (!Array.isArray(data.clips)) fail('타임라인에 clips 배열이 필요해.')
  const video = [], layers = []
  for (const clip of data.clips) {
    if (!record(clip)) fail('클립은 객체로 넣어줘.')
    const list = main(clip) ? video : layers
    list.push({ ...clip })
  }
  return { aspect: '16:9', resolution: 720, fps: 24, ...data, clips: video.concat(layers) }
}

function sources(project, durationOf) {
  const nodes = new Map(project.nodes.map(node => [node.id, node]))
  const profiles = new Map((project.profiles ?? []).map(profile => [profile.id, profile]))
  const takes = new Map(), byNode = new Map(), durations = new Map()
  const pending = new Set(project.timeline?.clips.filter(c => c.takeId === undefined).map(c => c.id))
  for (const take of project.takes ?? []) {
    takes.set(take.id, take)
    if (!byNode.has(take.cutId)) byNode.set(take.cutId, [])
    byNode.get(take.cutId).push(take)
  }
  return ({ id, track, nodeId, takeId, text }) => {
    if (track === 'text') {
      if (!nonblank(text)) fail('자막 내용을 입력해줘.')
      return { kind: 'text', ref: null, name: text }
    }
    const node = nodes.get(nodeId)
    if (!nonblank(nodeId) || !node) fail('이 프로젝트의 소재 노드를 골라줘.')
    const { data } = node
    let kind = node.kind === 'frame' ? 'image' : node.kind, take, ref
    if (kind === 'cut' || kind === 'gen') {
      const candidates = byNode.get(nodeId) ?? []
      // A cut added to an edited timeline before it renders keeps its first result on subsequent runs.
      const first = takeId === undefined && pending.has(id) && candidates.find(t => t.resultHash && t.status === 'completed')
      const chosen = first || (takeId == null ? representativeTake({ takes: candidates }, node) : takes.get(takeId))
      if (chosen?.cutId === nodeId && chosen.resultHash && (!chosen.status || chosen.status === 'completed')) take = chosen
      else if (takeId != null) fail('같은 노드에서 생성이 끝난 테이크를 골라줘.')
      const profile = profiles.get(data.profileId)
      kind = node.kind === 'cut' ? 'video' : take?.output ?? (profile && outputOf(profile))
      if (!kind && !take && pending.has(id)) kind = track === 'audio' ? 'audio' : 'video'
      ref = take ? normalizeRef(kind, resultRef(take)) : null
    } else {
      if (takeId !== undefined || !['image', 'video', 'audio'].includes(kind)) fail('타임라인에 쓸 수 없는 소재야.')
      ref = normalizeRef(kind, data.ref)
    }
    if (kind !== 'video' && kind !== (track === 'audio' ? 'audio' : 'image')) fail('소재와 트랙의 종류가 맞지 않아.')
    const key = take ?? node
    if (!durations.has(key)) {
      const measured = ref && kind !== 'image' ? durationOf?.(ref) : undefined
      durations.set(key, [measured, take?.resultDuration, data.duration].find(value => Number.isFinite(value) && value > 0))
    }
    return { nodeId, kind, ref, name: data.name ?? kind, sourceDuration: durations.get(key), ...(take && { takeId: take.id }),
      ...(data.fingerprint && { fingerprint: data.fingerprint }) }
  }
}

function planClip(clip, source, fps) {
  const { id, track, at = 0, in: start = 0, speed = 1, volume = track === 'overlay' ? 0 : 1, fadeIn = 0, fadeOut = 0,
    transition = 0, fit = 'contain', x = .5, y = track === 'text' ? .86 : .5, scale = track === 'overlay' ? .35 : 1, opacity = 1,
    text, size = 64, color = '#ffffff', stroke = 3, align = 'center' } = clip
  checkKeys(clip, ['id', 'track', ...fields(track), ...(track === 'text' ? [] : ['nodeId'])])
  if (!nonblank(id) || (clip.name !== undefined && !nonblank(clip.name))) fail('클립 ID와 이름은 빈 값일 수 없어.')
  if (clip.takeId != null && !nonblank(clip.takeId)) fail('테이크 ID를 확인해줘.')
  const media = source(clip)
  const still = media.kind === 'image' || media.kind === 'text'
  const sourceDuration = still ? clip.out ?? 5 : media.sourceDuration ?? 5
  const { out: end = sourceDuration } = clip
  number('in', start)
  number('out', end)
  if (clip.out !== undefined && end <= start) fail('시작보다 늦은 종료 지점을 골라줘.')
  number('speed', speed, .25, 4)
  if (fit !== 'contain' && fit !== 'cover') fail('주 영상 화면은 맞춤(contain) 또는 채움(cover)으로 골라줘.')
  // A shorter representative or newly discovered duration must still leave the project editable.
  const actualEnd = Math.min(end, sourceDuration)
  const actualStart = start < actualEnd && frames((actualEnd - start) / speed, fps) ? start : Math.max(0, actualEnd - speed / fps)
  const duration = snap((actualEnd - actualStart) / speed, fps)
  if (!duration) fail('클립 길이는 최소 한 프레임이어야 해.')
  if (track === 'text' && (!['left', 'center', 'right'].includes(align) || typeof color !== 'string' || !/^#[a-f0-9]{6}$/i.test(color))) fail('자막 정렬과 색상(#RRGGBB)을 확인해줘.')
  return { id, track, ...media, ...(main(clip) && { fit }), name: clip.name ?? media.name, in: actualStart, out: actualEnd, sourceDuration,
    at: snap(number('at', at), fps), duration, speed,
    volume: number('volume', volume, 0, 2), fadeIn: Math.min(duration, number('fadeIn', fadeIn)),
    fadeOut: Math.min(duration, number('fadeOut', fadeOut)), transition: snap(number('transition', transition), fps),
    x: number('x', x, 0, 1), y: number('y', y, 0, 1), scale: number('scale', scale, .05, 1), opacity: number('opacity', opacity, 0, 1),
    ...(track === 'text' && { text, align, color, size: number('size', size, 1, 1080), stroke: number('stroke', stroke, 0, 1080) }) }
}

function layout({ aspect, resolution, fps, clips }, source) {
  if (!FORMAT.aspect.includes(aspect) || !FORMAT.resolution.includes(resolution) || !FORMAT.fps.includes(fps)) fail('화면 비율, 해상도와 프레임 레이트를 확인해줘.')
  const width = aspect === '16:9' ? resolution * 16 / 9 : resolution
  const height = aspect === '9:16' ? resolution * 16 / 9 : resolution
  const ids = new Set()
  let cursor = 0, available = 0, duration = 0
  const planned = clips.map(raw => {
    const clip = planClip(raw, source, fps)
    if (ids.has(clip.id)) fail('클립 ID가 겹쳐.')
    ids.add(clip.id)
    if (main(clip)) {
      // The previous clip's incoming dissolve is unavailable for the next one.
      clip.transition = Math.min(clip.transition, available, clip.duration)
      clip.at = snap(cursor - clip.transition, fps)
      cursor = snap(clip.at + clip.duration, fps)
      available = snap(clip.duration - clip.transition, fps)
    }
    clip.end = snap(clip.at + clip.duration, fps)
    duration = Math.max(duration, clip.end)
    return clip
  })
  return { aspect, resolution, fps, width, height, duration, clips: planned }
}

export function timelinePlan(project, durationOf) {
  return layout(draft(project), sources(project, durationOf))
}

// Both operations keep the surviving source ranges. Only the outer edges retain fades.
function spliceRange(timeline, index, plan, action, uuid) {
  const clip = plan.clips[index], raw = timeline.clips[index], { fps } = timeline
  const split = action.op === 'split'
  const offset = value => frames(number('time', value), fps) - frames(clip.at, fps)
  const from = offset(split ? action.time : action.from), to = split ? from : offset(action.to)
  const length = frames(clip.duration, fps)
  if (from < 0 || to > length || (split ? from === 0 || to === length : from >= to)) fail('클립 범위 안에서 편집할 프레임을 골라줘.')
  if (split && main(clip)) {
    const outgoing = plan.clips[index + 1]?.transition ?? 0
    if (from < frames(clip.transition, fps) || to > length - frames(outgoing, fps)) fail('장면 전환과 겹치지 않는 지점에서 나눠줘.')
  }
  const parts = []
  if (from > 0) {
    const left = { ...raw, in: clip.in, out: clip.in + from * clip.speed / fps }
    if (to < length) delete left.fadeOut
    parts.push(left)
  }
  if (to < length) {
    const right = { ...raw, in: clip.in + to * clip.speed / fps }
    if (parts.length) {
      right.id = uuid()
      delete right.transition
      delete right.fadeIn
    }
    if (!main(clip)) right.at = snap(clip.at + to / fps, fps)
    parts.push(right)
  }
  timeline.clips.splice(index, 1, ...parts)
  return { selection: parts.at(-1)?.id ?? null, rippleAt: !split && main(clip) ? snap(clip.at + to / fps, fps) : null }
}

function insert(clips, clip, index) {
  if (!main(clip)) {
    if (index !== undefined) fail('주 영상 외 트랙은 at으로 위치를 정해줘.')
    clips.push(clip)
    return
  }
  const count = clips.filter(main).length
  if (index === undefined) index = count
  if (!Number.isInteger(index) || index < 0 || index > count) fail('주 영상 순서가 범위를 벗어났어.')
  clips.splice(index, 0, clip)
}

// Convert the absolute stop once. Persist source bounds so moving a layer keeps its length.
function sourceBounds(values, clip, fps) {
  if (!Object.hasOwn(values, 'end')) return values
  if (main(clip) || Object.hasOwn(values, 'out')) fail('end는 자막·겹치기·오디오에만 써. 원본 끝(out)과 함께 넣을 수 없어.')
  const { end, ...rest } = values
  const at = snap(number('at', values.at ?? clip.at ?? 0), fps)
  const stop = snap(number('end', end), fps)
  if (stop <= at) fail('타임라인 종료 시각(end)은 시작 시각(at)보다 한 프레임 이상 뒤여야 해.')
  const speed = number('speed', values.speed ?? clip.speed ?? 1, .25, 4)
  const start = number('in', values.in ?? clip.in ?? 0)
  return { ...rest, out: start + (stop - at) * speed }
}

function edit(timeline, plan, action, uuid) {
  if (!record(action) || typeof action.op !== 'string') fail('타임라인 편집 연산이 필요해.')
  const { clips } = timeline
  const { op, id, ...args } = action
  if (op === 'format') {
    checkKeys(action, ['op', ...Object.keys(FORMAT)])
    if (!Object.keys(args).length) fail('바꿀 출력 설정을 넣어줘.')
    Object.assign(timeline, args)
    return {}
  }
  if (op === 'add') {
    const { index, ...item } = args
    checkKeys(action, ['op', 'track', 'index', 'end', ...fields(item.track), ...(item.track === 'text' ? [] : ['nodeId'])], item.track)
    const changes = sourceBounds(item, item, plan.fps)
    const clip = { id: uuid(), ...changes }
    insert(clips, clip, index)
    return { selection: clip.id, changes }
  }
  if (!Object.hasOwn(ACTIONS, op)) fail('지원하지 않는 타임라인 편집 연산이야.')
  checkKeys(action, ['op', 'id', ...ACTIONS[op]])
  const index = clips.findIndex(clip => clip.id === id)
  if (index < 0) fail('편집할 클립을 찾을 수 없어.')
  const raw = clips[index], clip = plan.clips[index]
  if (op === 'set') {
    checkKeys(args.fields, ['end', ...fields(clip.track)], clip.track)
    if (!Object.keys(args.fields).length) fail('바꿀 클립 값을 넣어줘.')
    const changes = sourceBounds(args.fields, clip, plan.fps)
    Object.assign(raw, changes)
    return { selection: id, changes }
  }
  if (op === 'move') {
    if (main(clip)) {
      if (args.at !== undefined || args.index === undefined) fail('주 영상은 index로 순서를 정해줘.')
      clips.splice(index, 1)
      insert(clips, raw, args.index)
    } else {
      if (args.index !== undefined) fail('주 영상 외 트랙은 at으로 위치를 정해줘.')
      raw.at = number('at', args.at)
    }
    return { selection: id }
  }
  if (op === 'duplicate') {
    const copy = { ...raw, id: uuid() }
    if (!main(clip)) copy.at = snap(clip.at + clip.duration, plan.fps)
    clips.splice(index + 1, 0, copy)
    return { selection: copy.id }
  }
  if (op === 'remove') {
    clips.splice(index, 1)
    const next = clips.slice(index).find(c => c.track === clip.track) ?? clips.findLast(c => c.track === clip.track)
    return { selection: next?.id ?? null, rippleAt: main(clip) ? snap(clip.at + clip.duration, plan.fps) : null }
  }
  return spliceRange(timeline, index, plan, action, uuid)
}

function videoEnd(plan) {
  const last = plan.clips.findLast(main)
  return last ? snap(last.at + last.duration, plan.fps) : 0
}

export function applyTimeline(project, actions, uuid, durationOf) {
  if (!Array.isArray(actions) || !actions.length) fail('타임라인 편집 목록이 필요해.')
  const timeline = draft(project), source = sources(project, durationOf)
  const applied = []
  let plan = layout(timeline, source), selection = null
  for (const action of actions) {
    const result = edit(timeline, plan, action, uuid)
    if (result.selection !== undefined) selection = result.selection
    applied.push({ op: action.op, id: action.id ?? result.selection, ...(result.selection && result.selection !== action.id ? { selection: result.selection } : {}) })
    const before = plan
    plan = layout(timeline, source)
    const { changes, rippleAt } = result
    if (changes) {
      const index = plan.clips.findIndex(item => item.id === selection)
      const clip = plan.clips[index], raw = timeline.clips[index]
      if (['in', 'out', 'takeId', 'speed'].some(key => Object.hasOwn(changes, key))
        && (clip.in !== (raw.in ?? 0) || raw.out > clip.out + 1e-7)) fail('원본 길이 안에서 한 프레임 이상 남겨줘. 테이크를 바꾸면 자를 구간도 확인해줘.')
      if (changes.transition !== undefined && snap(changes.transition, plan.fps) !== clip.transition) fail('장면 전환은 앞뒤 클립의 남는 길이 안에서 정해줘.')
      if (changes.fadeIn > clip.duration || changes.fadeOut > clip.duration) fail('페이드 길이가 클립보다 길어.')
    }
    const shift = rippleAt == null ? 0 : snap(videoEnd(before) - videoEnd(plan), plan.fps)
    plan.clips.forEach((clip, index) => {
      const raw = timeline.clips[index]
      // An explicit null follows future representatives. Omitted picks lock once a result exists.
      if (raw.takeId === undefined && clip.takeId) raw.takeId = clip.takeId
      if (raw.transition !== undefined) raw.transition = clip.transition
      if (raw.fadeIn !== undefined) raw.fadeIn = clip.fadeIn
      if (raw.fadeOut !== undefined) raw.fadeOut = clip.fadeOut
      if (shift && !main(clip) && clip.at >= rippleAt) raw.at = clip.at = snap(Math.max(0, clip.at - shift), plan.fps)
    })
  }
  return { timeline, selection, applied }
}

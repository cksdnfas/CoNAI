import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { t } from './lang.mjs'
import { canonical } from './domain.mjs'
import { drawOrder } from './timeline.mjs'

// Exclude playlists and input formats that can reference other files.
const images = ['png_pipe', 'jpeg_pipe', 'webp_pipe', 'gif', 'gif_pipe', 'apng', 'bmp_pipe', 'tiff_pipe']
const formats = [...images, 'mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm', 'avi', 'mpeg', 'mpegts', 'flac', 'wav', 'mp3', 'ogg', 'aac']
const localInput = ['-protocol_whitelist', 'file', '-format_whitelist', formats.join(','), '-max_streams', '64']
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|home|userprofile|lang|temp|tmp)$/i.test(key)))
const sampleRate = 48000
const outputLimit = 512 * 1024 * 1024
const tooLarge = { ko: '결과가 라이브러리의 512MB 저장 한도를 넘었어. 길이를 줄이거나 해상도를 낮춰줘.', en: 'The video is over the 512 MB limit of the Library. Shorten it or lower the resolution.' }
class RenderError extends Error {}

function run(command, args, signal, cwd, progress) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const child = spawn(command, ['-v', 'error', ...args], { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    const kill = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', kill, { once: true })
    let output = '', errors = '', failure, lastTime = -1
    const timeout = setTimeout(() => { failure = t({ ko: `${command} 작업이 응답하지 않아 중단했어.`, en: `${command} stopped responding and was ended. Try again.` }); kill() }, progress ? 120000 : 30000)
    child.on('error', () => { failure = t({ ko: `${command} 실행에 실패했어. 서버의 FFmpeg 설치와 PATH를 확인해줘.`, en: `Could not start ${command}. Check that FFmpeg is installed on the server and in its PATH.` }) })
    child.stderr.on('data', bytes => { errors = (errors + bytes).slice(-4096) })
    child.stdout.on('data', bytes => {
      output = (output + bytes).slice(-65536)
      if (!progress) return
      const lines = output.split('\n')
      output = lines.pop()
      for (const line of lines) {
        const [name, value] = line.split('=')
        if (name === 'out_time_us' && Number(value) > lastTime) {
          lastTime = Number(value)
          timeout.refresh()
          progress(lastTime / 1e6)
        }
        if (name === 'total_size' && args.at(-1) === 'output.mp4' && Number(value) > outputLimit) {
          failure = t(tooLarge)
          kill()
        }
      }
    })
    child.on('close', code => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', kill)
      if (signal?.aborted) return reject(signal.reason)
      if (!failure && code === 0) return resolve(output)
      // Never return stderr, which may contain private file names and metadata.
      if (!failure && /No space left/i.test(errors)) failure = t({ ko: '서버의 영상 작업 공간이 부족해.', en: 'The server has no space left to make the video.' })
      if (!failure && /No such filter|Unknown encoder|Encoder .*not found/i.test(errors)) failure = t({ ko: '서버의 FFmpeg에 필요한 필터나 인코더가 없어. drawtext, libx264, AAC 지원을 확인해줘.', en: 'FFmpeg on the server lacks a filter or an encoder. Check that it supports drawtext, libx264 and AAC.' })
      reject(new RenderError(failure ?? t({ ko: `${command} 처리에 실패했어 (종료 코드 ${code}). 원본 형식과 재생 구간을 확인해줘.`, en: `${command} failed (exit code ${code}). Check the format of the sources and the parts in use.` })))
    })
  })
}

async function probe(file, signal) {
  const output = await run('ffprobe', [...localInput, '-show_entries', 'format=format_name,duration:stream=index,codec_type,codec_name,width,height,avg_frame_rate,duration:stream_disposition=attached_pic', '-of', 'json', '-i', file], signal)
  const { streams, format } = JSON.parse(output)
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic)
  const audio = streams.find(s => s.codec_type === 'audio')
  const kind = video ? images.includes(format.format_name) ? 'image' : 'video' : audio ? 'audio' : null
  const duration = Number((video ?? audio)?.duration) || Number(format.duration) || Number(audio?.duration)
  return { video, audio, kind, duration }
}

export async function probeDuration(file, signal) {
  const source = await probe(file, signal)
  if (!source.kind || !Number.isFinite(source.duration) || source.duration <= 0) throw new RenderError(t({ ko: '원본의 재생 길이를 확인할 수 없어.', en: 'The length of the source could not be read.' }))
  return source.duration
}

export async function probePeaks(file, signal) {
  const { audio, duration } = await probe(file, signal)
  if (!audio) return []
  if (!Number.isFinite(duration) || duration <= 0) throw new RenderError(t({ ko: '파형을 만들 원본의 재생 길이를 확인할 수 없어.', en: 'The length of the source could not be read for its waveform.' }))
  // Fit the source to 512 whole bins, each at most 1 MiB of mono float samples.
  const bins = 512
  const samples = Math.max(1, Math.min(262144, Math.floor(24000 * duration / bins)))
  const rate = Math.max(1, Math.min(sampleRate, Math.round(samples * bins / duration)))
  const filters = [
    `aformat=sample_rates=${rate}:sample_fmts=flt:channel_layouts=mono`,
    `apad=whole_len=${samples * bins}`, `asetnsamples=n=${samples}`,
    'astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level',
    "ametadata=print:key=lavfi.astats.Overall.Peak_level:file='pipe\\:1'",
  ]
  const output = await run('ffmpeg', ['-nostdin', '-nostats', '-filter_threads', '1', ...localInput, '-threads', '1', '-i', file,
    '-map', `0:${audio.index}`, '-af', filters.join(','), '-frames:a', String(bins), '-f', 'null', '-'], signal)
  const peaks = Array.from(output.matchAll(/lavfi\.astats\.Overall\.Peak_level=(\S+)/g),
    ([, db]) => Math.min(1, Math.round(1000 * 10 ** (Number(db) / 20)) / 1000 || 0))
  if (!peaks.length) throw new RenderError(t({ ko: 'FFmpeg에서 오디오 파형을 읽지 못했어.', en: 'FFmpeg could not read the waveform.' }))
  return peaks.slice(0, bins)
}

const wrongKind = ({ name }) => new RenderError(t({ ko: `'${name}'의 원본이 다른 종류의 파일이야. 소재를 다시 골라줘.`, en: `The source of “${name}” is another kind of file. Choose the asset again.` }))

async function resolveSource(conai, clip, previous) {
  if (!clip.ref) throw new RenderError(t({ ko: `'${clip.name}'의 생성 결과가 없어. 결과를 고른 뒤 다시 내보내줘.`, en: `“${clip.name}” has no result. Choose one and export again.` }))
  const media = await conai.media.resolve(clip.ref).catch(() => { throw new RenderError(t({ ko: `'${clip.name}'의 원본을 열 수 없어. 라이브러리에서 지워졌거나 읽을 권한이 없어.`, en: `The source of “${clip.name}” cannot be opened. It was deleted from the Library or you have no access to it.` })) })
  if (!media.fingerprint || (clip.fingerprint && clip.fingerprint !== media.fingerprint) || (previous && previous.fingerprint !== media.fingerprint)) {
    throw new RenderError(t({ ko: `'${clip.name}'의 원본이 바뀌었어. 소재를 확인한 뒤 다시 내보내줘.`, en: `The source of “${clip.name}” changed. Check the asset and export again.` }))
  }
  if (!media.mimeType.startsWith(`${clip.kind}/`)) throw wrongKind(clip)
  return media
}

// Split at clip starts, preserving layer order and carrying only overlapping clips forward.
function* sections({ clips, fps, duration }) {
  const total = Math.round(duration * fps)
  const starts = drawOrder(clips).map((clip, order) => ({
    clip, order, start: Math.round(clip.at * fps), end: Math.round((clip.at + clip.duration) * fps),
  })).sort((a, b) => a.start - b.start)
  let from = 0, active = [], cursor = 0
  while (from < total) {
    let inputs = 0
    while (cursor < starts.length) {
      const entry = starts[cursor]
      if (inputs >= 8 && entry.start > from) break
      active.push(entry)
      if (entry.clip.track !== 'text') inputs++
      cursor++
    }
    const to = starts[cursor]?.start ?? total
    active.sort((a, b) => a.order - b.order)
    yield { from, frames: to - from, single: from === 0 && to === total, clips: active.map(item => item.clip) }
    active = active.filter(item => item.end > to)
    from = to
  }
}

function videoFilters(clip, plan, count, offset, delay, lead) {
  const { fps, width, height } = plan
  const main = clip.track === 'video'
  const scale = main ? 1 : clip.scale
  const filters = [
    clip.kind === 'image' ? 'trim=end_frame=1' : `settb=AVTB,setpts=(PTS-${Math.round(lead * 1e6)})/${clip.speed}`,
    main && clip.fit === 'cover'
      ? `crop=w='min(iw,ih*${width}/${height})':h='min(ih,iw*${height}/${width})':x=(iw-ow)*${clip.x}:y=(ih-oh)*${clip.y}:exact=1,scale=${width}:${height}`
      : `scale=${Math.round(width * scale)}:${Math.round(height * scale)}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
    'setsar=1', main ? 'format=yuv420p,format=yuva420p' : 'format=yuva420p',
  ]
  // A still has no reliable frame duration. Clone the scaled frame on the output frame grid.
  if (clip.kind === 'image') filters.push(`loop=loop=${count - 1}:size=1`, `settb=1/${fps}`, 'setpts=N')
  else filters.push(`fps=${fps}:start_time=0:round=up:eof_action=pass`, 'tpad=stop=-1:stop_mode=clone', `trim=end_frame=${count}`)
  if (main) {
    filters.push(`pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`)
    if (clip.transition) filters.push(`setpts=N+${offset}`, `fade=t=in:d=${clip.transition}:alpha=1`)
  } else if (clip.opacity !== 1) filters.push(`lut=a=val*${clip.opacity}`)
  filters.push(`setpts=N+${delay}`)
  return filters.join(',')
}

function audioFilters(clip, fps, count, offset, transitionOut, lead) {
  const samples = count * sampleRate / fps
  const filters = [`aresample=${sampleRate}:async=1:first_pts=0`, 'aformat=sample_fmts=fltp:channel_layouts=stereo']
  if (lead) filters.push(`atrim=start_sample=${Math.round(lead * sampleRate)}`, 'asetpts=PTS-STARTPTS')
  if (clip.speed !== 1) {
    const rate = Math.sqrt(clip.speed)
    filters.push(`atempo=${rate}`, `atempo=${rate}`)
  }
  filters.push(`apad=whole_len=${samples}`, `atrim=end_sample=${samples}`, `asetpts=N+${offset * sampleRate / fps}`, `volume=${clip.volume}`)
  for (const seconds of [clip.fadeIn, clip.transition]) {
    if (seconds) filters.push(`afade=t=in:ns=${Math.round(seconds * sampleRate)}`)
  }
  for (const seconds of [clip.fadeOut, transitionOut]) {
    if (seconds) filters.push(`afade=t=out:ss=${Math.round((clip.duration - seconds) * sampleRate)}:ns=${Math.round(seconds * sampleRate)}`)
  }
  filters.push('asetpts=N/SR/TB')
  return filters.join(',')
}

function fontFile() {
  const file = [
    '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc',
    'C:/Windows/Fonts/malgunbd.ttf', 'C:/Windows/Fonts/malgun.ttf',
    '/System/Library/Fonts/AppleSDGothicNeo.ttc',
  ].find(file => existsSync(file))
  if (!file) throw new RenderError(t({ ko: '자막에 사용할 한국어 글꼴이 없어. 서버에 Noto Sans CJK 글꼴을 설치해줘.', en: 'The server has no font for captions. Install Noto Sans CJK on it.' }))
  return file.replace(':', '\\:')
}

async function drawText(clip, plan, work, index, enable) {
  const font = fontFile(), size = Math.max(1, Math.round(clip.size * plan.height / 1080))
  const stroke = Math.round(clip.stroke * plan.height / 1080)
  const x = Math.round(clip.x * plan.width) + ({ left: '', center: '-text_w/2', right: '-text_w' })[clip.align]
  const lines = clip.text.split(/\r\n?|\n/), filters = []
  if (!/^#[a-f\d]{6}$/i.test(clip.color)) throw new RenderError(t({ ko: `자막 색상을 확인해줘: ${clip.text}`, en: `Check the color of this caption: ${clip.text}` }))
  for (const [i, text] of lines.entries()) {
    if (!text.trim()) continue
    const y = Math.round(clip.y * plan.height + (i - (lines.length - 1) / 2) * 1.2 * size)
    if (y < -size - stroke || y > plan.height + size + stroke) continue
    const name = `caption-${index}-${i}.txt`
    await fs.writeFile(path.join(work, name), text)
    filters.push(`drawtext=fontfile='${font}':textfile=${name}:expansion=none:fontsize=${size}:fontcolor=${clip.color}`
      + `:bordercolor=black:borderw=${stroke}:alpha=${clip.opacity}:x=${x}:y=${y}-text_h/2:${enable}`)
  }
  return filters.join(',') || 'null'
}

async function renderSection(conai, plan, section, sources, fades, work, output, signal, progress) {
  const { from, frames, clips, base, intermediate } = section
  const { width, height, fps } = plan
  const args = ['-nostdin', '-nostats', '-progress', 'pipe:1', '-filter_complex_threads', '2']
  const graph = base ? ['[0:v:0]null[base]', '[0:a:0]anull[silence]'] : [
    `color=c=black:s=${width}x${height}:r=${fps},trim=end_frame=${frames}[base]`,
    `anullsrc=r=${sampleRate}:cl=stereo,atrim=end_sample=${frames * sampleRate / fps}[silence]`,
  ]
  const audio = ['[silence]']
  if (base) args.push('-i', base)
  let picture = '[base]', input = base ? 1 : 0
  for (const [i, clip] of clips.entries()) {
    signal.throwIfAborted()
    const start = Math.round(clip.at * fps) - from
    const delay = Math.max(0, start), offset = Math.max(0, -start)
    const count = Math.min(frames - delay, Math.round(clip.duration * fps) - offset)
    const enable = `enable='between(n,${delay},${delay + count - 1})'`
    if (clip.track === 'text') {
      graph.push(`${picture}${await drawText(clip, plan, work, i, enable)}[v${i}]`)
      picture = `[v${i}]`
      continue
    }
    const key = canonical(clip.ref), previous = sources.get(key)
    const media = await resolveSource(conai, clip, previous)
    const info = previous?.info ?? await probe(media.path, signal)
    if (info.kind !== clip.kind) throw wrongKind(clip)
    sources.set(key, { clip, fingerprint: media.fingerprint, info })
    if (clip.kind !== 'image' && info.duration && clip.out > Math.max(info.duration, Number(info.audio?.duration) || 0) + 1 / fps) {
      throw new RenderError(t({ ko: `'${clip.name}'의 끝이 원본 길이를 넘어. 자르기 구간을 확인해줘.`, en: `“${clip.name}” ends after its source does. Check its trim.` }))
    }
    const audible = info.audio && clip.volume > 0
    if (!audible && clip.track === 'audio') continue
    args.push(...localInput, '-threads', '1')
    let lead = 0
    if (clip.kind !== 'image') {
      const seek = clip.in + offset * clip.speed / fps
      const length = Math.min(clip.out - seek, count * clip.speed / fps)
      // Keep the source frame spanning the cut. A seek directly into its last frame can otherwise yield zero video packets.
      if (clip.track !== 'audio') lead = Math.min(seek, .5)
      args.push('-ss', (seek - lead).toFixed(6), '-t', (length + lead).toFixed(6))
    }
    args.push('-i', media.path)
    if (clip.track !== 'audio') {
      const x = clip.track === 'video' ? 0 : `${Math.round(clip.x * width)}-w/2`
      const y = clip.track === 'video' ? 0 : `${Math.round(clip.y * height)}-h/2`
      graph.push(`[${input}:${info.video.index}]${videoFilters(clip, plan, count, offset, delay, lead)}[layer${i}]`)
      // A layer starts at its shifted PTS and ends at EOF. FFmpeg's overlay frame counter can run ahead when inputs queue.
      graph.push(`${picture}[layer${i}]overlay=x=${x}:y=${y}:eof_action=pass[v${i}]`)
      picture = `[v${i}]`
    }
    if (audible) {
      graph.push(`[${input}:${info.audio.index}]${audioFilters(clip, fps, count, offset, fades.get(clip), lead)}[a${i}]`)
      if (delay) {
        // Stream silence instead of buffering a potentially long delay for each clip.
        graph.push(`anullsrc=r=${sampleRate}:cl=stereo,aformat=sample_fmts=fltp,atrim=end_sample=${delay * sampleRate / fps}[gap${i}]`)
        graph.push(`[gap${i}][a${i}]concat=n=2:v=0:a=1[delayed${i}]`)
      }
      audio.push(delay ? `[delayed${i}]` : `[a${i}]`)
    }
    input++
  }
  graph.push(`${audio.join('')}amix=inputs=${audio.length}:duration=first:normalize=0[mix]`)
  await fs.writeFile(path.join(work, 'graph.txt'), graph.join(';\n'))
  args.push('-filter_complex_script', 'graph.txt', '-map', picture, '-map', '[mix]',
    '-c:v', 'libx264', '-threads', '4', '-pix_fmt', 'yuv420p', '-preset', intermediate ? 'ultrafast' : 'veryfast', '-crf', intermediate ? '0' : '19',
    '-movie_timescale', String(sampleRate), '-map_metadata', '-1', '-map_chapters', '-1')
  if (output === 'output.mp4') args.push(...aac)
  else args.push('-c:a', intermediate ? 'pcm_f32le' : 'pcm_s16le')
  await run('ffmpeg', [...args, output], signal, work, progress)
}

const aac = ['-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart']

export async function renderTimeline(conai, plan, { signal, report }) {
  signal.throwIfAborted()
  const sources = new Map(), fades = new Map()
  const main = plan.clips.filter(c => c.track === 'video')
  for (let i = 1; i < main.length; i++) fades.set(main[i - 1], main[i].transition)
  let work, last = 0
  const progress = percent => {
    const next = Math.min(96, Math.floor(percent))
    if (next <= last) return
    last = next
    void Promise.resolve(report({ phase: 'rendering', percent: next })).catch(() => {})
  }
  try {
    await report({ phase: 'preparing', percent: 0, message: t({ ko: '타임라인 소재 확인 중…', en: 'Checking the assets of the timeline…' }) })
    work = await fs.mkdtemp(path.join(conai.dataDir, 'video-'))
    const list = []
    for (const section of sections(plan)) {
      const name = section.single ? 'output.mp4' : `part-${list.length}.mov`
      // Dense stacks use lossless intermediate layers, keeping the number of concurrent decoders bounded.
      let base
      const passes = Math.max(1, Math.ceil(section.clips.length / 12))
      for (let pass = 0; pass < passes; pass++) {
        const intermediate = pass + 1 < passes
        const output = intermediate ? `layer-${pass}.mov` : name
        const clips = section.clips.slice(pass * 12, (pass + 1) * 12)
        await renderSection(conai, plan, { ...section, clips, base, intermediate }, sources, fades, work, output, signal,
          seconds => progress(1 + (section.from / plan.fps + (seconds + pass * section.frames / plan.fps) / passes) * 90 / plan.duration))
        if (base) await fs.unlink(path.join(work, base))
        base = output
      }
      list.push(`file ${name}\nduration ${(section.frames / plan.fps).toFixed(6)}\n`)
    }
    if (list.length > 1) {
      // PCM segments avoid AAC encoder priming at every edit. Copy the already encoded H.264.
      await fs.writeFile(path.join(work, 'parts.txt'), list.join(''))
      await run('ffmpeg', ['-nostdin', '-nostats', '-progress', 'pipe:1', '-protocol_whitelist', 'file',
        '-f', 'concat', '-safe', '1', '-i', 'parts.txt', '-c:v', 'copy', ...aac, 'output.mp4'],
      signal, work, seconds => progress(91 + 5 * seconds / plan.duration))
    }
    const file = path.join(work, 'output.mp4')
    if ((await fs.stat(file)).size > outputLimit) throw new RenderError(t(tooLarge))
    const { video, audio, duration } = await probe(file, signal)
    const [frames, seconds] = (video?.avg_frame_rate ?? '').split('/').map(Number)
    const fps = frames / seconds
    if (video?.codec_name !== 'h264' || audio?.codec_name !== 'aac' || video.width !== plan.width || video.height !== plan.height || !Number.isFinite(fps)) {
      throw new RenderError(t({ ko: '완성본의 영상·오디오 형식이 올바르지 않아 저장하지 않았어.', en: 'The finished video has the wrong format, so it was not saved. Export again.' }))
    }
    if (!Number.isFinite(duration) || Math.abs(duration - plan.duration) > 1 / plan.fps) throw new RenderError(t({ ko: '완성된 영상 길이가 타임라인과 달라 저장하지 않았어.', en: 'The finished video is not as long as the timeline, so it was not saved. Export again.' }))
    await report({ phase: 'saving', percent: 97, message: t({ ko: '라이브러리에 영상 저장 중…', en: 'Saving the video to the Library…' }) })
    for (const source of sources.values()) {
      signal.throwIfAborted()
      await resolveSource(conai, source.clip, source)
    }
    signal.throwIfAborted()
    const saved = await conai.media.save({ path: `${path.basename(work)}/output.mp4`, groupPath: `Video Canvas/${t({ ko: '완성', en: 'Finished' })}` })
    return { resultHash: saved.compositeHash, duration, groupId: saved.groupId,
      format: { width: video.width, height: video.height, fps, videoCodec: video.codec_name, audioCodec: audio.codec_name } }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof RenderError) throw error
    if (error?.status === 403) throw new RenderError(t({ ko: '영상을 저장할 권한이 없어.', en: 'You are not allowed to save the video.' }))
    throw new RenderError(t({ ko: '영상을 만들거나 저장하지 못했어. 서버의 저장 공간과 권한을 확인해줘.', en: 'The video could not be made or saved. Check the storage space and permissions on the server.' }))
  } finally {
    if (work) await fs.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
  }
}

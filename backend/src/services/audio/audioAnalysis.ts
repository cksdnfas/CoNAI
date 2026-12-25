import fs from 'fs';
import path from 'path';
import { runtimePaths } from '../../config/runtimePaths';
import { previewImage } from '../imagePreview';
import { AudioServiceError } from './audioService';
import { probeAudioFile } from './audioStore';
import { runAudioFfmpeg, withAudioRenderSlot } from './audioFfmpeg';

/**
 * Objective pre-check of one sound (the game-audio audio_check.py metrics): loudness, peaks, edge silence, band balance
 * and defect flags. Only ffmpeg's text reports are read (never raw PCM through stdout), over at most the first
 * `max_seconds` of the file, inside the shared audio render slots.
 */

export type AudioAnalysisKind = 'oneshot' | 'loop' | 'bgm';
export const AUDIO_ANALYSIS_MAX_SECONDS = 600;

export interface AudioAnalysisSource {
  kind: 'file_store' | 'candidate';
  id: string;
  name: string;
  path: string;
}

export interface AudioAnalysisOptions {
  kind?: AudioAnalysisKind;
  /** Longest length the game timing allows; a longer file is flagged TOO_LONG. */
  windowSeconds?: number;
  maxSeconds?: number;
  visuals?: boolean;
  signal?: AbortSignal;
}

export interface AudioAnalysisReport {
  source_kind: AudioAnalysisSource['kind'];
  source_id: string;
  name: string;
  kind: AudioAnalysisKind;
  codec: string | null;
  sample_rate: number | null;
  channels: number | null;
  duration_s: number;
  analyzed_seconds: number;
  truncated: boolean;
  integrated_lufs: number | null;
  lra_lu: number | null;
  true_peak_dbtp: number | null;
  sample_peak_dbfs: number | null;
  rms_dbfs: number | null;
  dc_offset: number | null;
  leading_silence_ms: number;
  trailing_silence_ms: number;
  head_rms_dbfs: number | null;
  tail_rms_dbfs: number | null;
  band_mean_db: { 'low_<250Hz': number | null; 'mid_250-4k': number | null; 'high_>4kHz': number | null };
  flags: string[];
  advisory: string;
  images?: Array<'spectrogram' | 'waveform'>;
}

export interface AudioAnalysisImage {
  name: 'spectrogram' | 'waveform';
  /** Base64 JPEG. */
  data: string;
}

const ADVISORY = 'Metrics only screen out defects; an adoption stays unconfirmed until a person confirms it by listening.';
const VISUALS: Array<[AudioAnalysisImage['name'], string]> = [
  ['spectrogram', 'showspectrumpic=s=640x320:legend=1'],
  ['waveform', 'showwavespic=s=640x200:split_channels=1'],
];

const round = (value: number, digits: number) => Number(value.toFixed(digits));

/** A dB figure from an ffmpeg report; -inf/nan read as none. volumedetect's -91 dB floor is digital silence (none, as audio_check). */
function decibels(raw: string | undefined, floor = Number.NEGATIVE_INFINITY): number | null {
  const value = Number(raw);
  return raw === undefined || !Number.isFinite(value) || value <= floor ? null : round(value, 1);
}

/** Silence intervals from the frame metadata on stdout; an interval still open at the end runs to the end. */
function silenceEdges(stdout: string, analyzed: number): { leading: number; trailing: number } {
  const intervals: Array<[number, number]> = [];
  let open: number | null = null;
  for (const match of stdout.matchAll(/lavfi\.silence_(start|end)=([-+\d.eE]+)/g)) {
    const at = Number(match[2]);
    if (!Number.isFinite(at)) continue;
    if (match[1] === 'start') open = at;
    else if (open !== null) { intervals.push([open, at]); open = null; }
  }
  const first = intervals[0] ?? (open !== null ? [open, analyzed] : null);
  const leading = first && first[0] <= 0.001 ? Math.min(first[1], analyzed) : 0;
  const trailing = open !== null ? Math.max(0, analyzed - open) : 0;
  return { leading: round(leading * 1000, 1), trailing: round(trailing * 1000, 1) };
}

function flagsFor(report: Omit<AudioAnalysisReport, 'flags' | 'advisory'>, windowSeconds: number | undefined): string[] {
  const flags: string[] = [];
  const { true_peak_dbtp: truePeak, sample_peak_dbfs: samplePeak, dc_offset: dc, truncated } = report;
  if (truePeak !== null && truePeak > -1.0) flags.push('CLIP_RISK');
  if (samplePeak === null || samplePeak < -40) flags.push('NEAR_SILENT');
  if (dc !== null && Math.abs(dc) > 0.01) flags.push('DC_OFFSET');
  if (report.codec === 'mp3' && report.kind !== 'bgm') flags.push('MP3_PADDING');
  // A truncated analysis ends mid-sound: its end edge says nothing about the file's real tail.
  if (report.kind === 'oneshot') {
    if (report.leading_silence_ms > 10) flags.push('LATE_ATTACK');
    if (!truncated && report.trailing_silence_ms > 100) flags.push('DEAD_TAIL');
  } else {
    if (report.leading_silence_ms > 10 || (!truncated && report.trailing_silence_ms > 10)) flags.push('LOOP_GAP');
    const { head_rms_dbfs: head, tail_rms_dbfs: tail } = report;
    if (!truncated && head !== null && tail !== null && Math.abs(head - tail) > 3) flags.push('LOOP_LEVEL_STEP');
  }
  if (windowSeconds !== undefined && report.duration_s > windowSeconds) flags.push('TOO_LONG');
  return flags;
}

/** Analyse one sound file; `source.path` must already be authorized and resolved by the caller. */
export async function analyzeAudioFile(source: AudioAnalysisSource, options: AudioAnalysisOptions = {}): Promise<{ report: AudioAnalysisReport; images: AudioAnalysisImage[] }> {
  const kind = options.kind ?? 'oneshot';
  const cap = options.maxSeconds ?? (kind === 'oneshot' ? 60 : 120);
  if (!Number.isFinite(cap) || cap < 1 || cap > AUDIO_ANALYSIS_MAX_SECONDS) throw new AudioServiceError(`max_seconds는 1~${AUDIO_ANALYSIS_MAX_SECONDS}초여야 해.`, 422);
  if (!fs.existsSync(source.path)) throw new AudioServiceError('오디오 파일을 찾을 수 없어.', 404);
  const probe = await probeAudioFile(source.path).catch(() => { throw new AudioServiceError('오디오 파일을 읽을 수 없어.', 422); });
  const duration = probe.duration;
  if (duration === null || duration <= 0) throw new AudioServiceError('오디오 길이를 알 수 없는 파일이야.', 422);
  const truncated = duration > cap;
  const analyzed = truncated ? cap : duration;
  const edge = Math.min(0.05, analyzed / 2);

  const graph = [
    '[0:a:0]asetpts=PTS-STARTPTS,ebur128=peak=true:framelog=quiet,astats=metadata=0:reset=0,'
      + 'silencedetect=noise=-50dB:duration=0.005,ametadata=mode=print:file=-,asplit=5[low][mid][high][head][tail]',
    '[low]lowpass=f=250,volumedetect[o0]',
    '[mid]highpass=f=250,lowpass=f=4000,volumedetect[o1]',
    '[high]highpass=f=4000,volumedetect[o2]',
    `[head]atrim=end=${edge},volumedetect[o3]`,
    `[tail]atrim=start=${Math.max(0, analyzed - edge)},volumedetect[o4]`,
  ].join(';');
  // ffmpeg names each filter Parsed_<name>_<position in the graph>; an empty branch prints nothing, so match by position.
  const detectors = graph.replace(/\[[^\]]*\]/g, '').split(/[,;]/).flatMap((filter, index) => filter === 'volumedetect' ? [index] : []);

  return withAudioRenderSlot(async () => {
    const { stdout, stderr } = await runAudioFfmpeg([
      '-nostdin', '-hide_banner', '-nostats', '-v', 'info', '-t', String(analyzed), '-i', source.path, '-filter_complex', graph,
      ...detectors.flatMap((_, index) => ['-map', `[o${index}]`]), '-f', 'null', '-',
    ], { signal: options.signal });

    const summary = stderr.slice(Math.max(0, stderr.lastIndexOf('Summary:')));
    const overall = stderr.slice(Math.max(0, stderr.lastIndexOf('] Overall')));
    const means = new Map([...stderr.matchAll(/\[Parsed_volumedetect_(\d+) @ [^\]]+\] mean_volume: (\S+) dB/g)].map((match) => [Number(match[1]), match[2]]));
    const [low, mid, high, head, tail] = detectors.map((index) => decibels(means.get(index), -91));
    const dc = Number(/DC offset: (\S+)/.exec(overall)?.[1]);
    const edges = silenceEdges(stdout.toString('utf8'), analyzed);
    const measured = {
      source_kind: source.kind, source_id: source.id, name: source.name, kind,
      codec: probe.codec, sample_rate: probe.sampleRate, channels: probe.channels,
      duration_s: round(duration, 3), analyzed_seconds: round(analyzed, 3), truncated,
      integrated_lufs: decibels(/I:\s+(\S+) LUFS/.exec(summary)?.[1]),
      lra_lu: decibels(/LRA:\s+(\S+) LU/.exec(summary)?.[1]),
      true_peak_dbtp: decibels(/Peak:\s+(\S+) dBFS/.exec(summary)?.[1]),
      sample_peak_dbfs: decibels(/Peak level dB: (\S+)/.exec(overall)?.[1]),
      rms_dbfs: decibels(/RMS level dB: (\S+)/.exec(overall)?.[1]),
      dc_offset: Number.isFinite(dc) ? round(dc, 4) : null,
      leading_silence_ms: edges.leading, trailing_silence_ms: edges.trailing,
      head_rms_dbfs: head, tail_rms_dbfs: tail,
      band_mean_db: { 'low_<250Hz': low, 'mid_250-4k': mid, 'high_>4kHz': high },
    };
    const report: AudioAnalysisReport = { ...measured, flags: flagsFor(measured, options.windowSeconds), advisory: ADVISORY };
    if (!options.visuals) return { report, images: [] };

    await fs.promises.mkdir(runtimePaths.tempDir, { recursive: true });
    const dir = await fs.promises.mkdtemp(path.join(runtimePaths.tempDir, 'audio-analysis-'));
    try {
      const images: AudioAnalysisImage[] = [];
      for (const [name, filter] of VISUALS) {
        const target = path.join(dir, `${name}.png`);
        await runAudioFfmpeg(['-nostdin', '-v', 'error', '-y', '-t', String(analyzed), '-i', source.path, '-filter_complex', `[0:a:0]${filter}`,
          '-frames:v', '1', '-update', '1', target], { signal: options.signal });
        images.push({ name, data: await previewImage(target, 640) });
      }
      return { report: { ...report, images: images.map((image) => image.name) }, images };
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }, options.signal);
}

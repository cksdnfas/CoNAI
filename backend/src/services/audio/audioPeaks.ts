import { getAudioDb } from '../../database/audioDb';
import { runAudioFfmpeg, withAudioRenderSlot } from './audioFfmpeg';
import { AudioServiceError, audioCandidateFile } from './audioService';
import { audioBlobPath, type AudioFileRecord } from './audioStore';

/** Peak amplitude per bucket (0-255) for sounds too large or long to decode in the browser; stored once per file. */
const PEAK_COUNT = 800;
const running = new Map<string, Promise<Buffer>>();

async function computePeaks(file: AudioFileRecord): Promise<Buffer> {
  if (!file.duration) throw new AudioServiceError('오디오 길이를 알 수 없는 파일이야.', 422);
  const rate = file.sample_rate || 44_100;
  const samples = Math.max(1, Math.ceil((file.duration * rate) / PEAK_COUNT));
  const { stdout } = await withAudioRenderSlot(() => runAudioFfmpeg([
    '-nostdin', '-v', 'error', '-i', audioBlobPath(file.hash, file.ext), '-map', '0:a:0', '-af',
    `aresample=${rate},asetnsamples=n=${samples}:p=0,astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=Peak_level,`
      + 'ametadata=mode=print:key=lavfi.astats.Overall.Peak_level:file=-',
    '-f', 'null', '-',
  ]));
  const peaks = Buffer.alloc(PEAK_COUNT);
  let index = 0;
  for (const match of stdout.toString('utf8').matchAll(/Peak_level=(\S+)/g)) {
    if (index >= PEAK_COUNT) break;
    // Digital silence reads -inf, which becomes 0.
    peaks[index++] = Math.round(Math.min(1, 10 ** (Number(match[1].replace('inf', 'Infinity')) / 20)) * 255) || 0;
  }
  if (!index) throw new AudioServiceError('파형을 만들지 못했어.', 422);
  getAudioDb().prepare('INSERT OR REPLACE INTO audio_file_peaks (hash, peaks) SELECT hash, ? FROM audio_files WHERE hash = ?').run(peaks, file.hash);
  return peaks;
}

export async function getAudioCandidatePeaks(candidateId: string): Promise<{ peaks: number[]; duration: number }> {
  const { file } = audioCandidateFile(candidateId);
  const stored = getAudioDb().prepare('SELECT peaks FROM audio_file_peaks WHERE hash = ?').get(file.hash) as { peaks: Buffer } | undefined;
  let peaks = stored?.peaks;
  if (!peaks) {
    let work = running.get(file.hash);
    if (!work) {
      work = computePeaks(file).finally(() => running.delete(file.hash));
      running.set(file.hash, work);
    }
    peaks = await work;
  }
  return { peaks: [...peaks], duration: file.duration ?? 0 };
}

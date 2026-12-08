import { useSyncExternalStore } from 'react'
import type { StoredAudioTrack } from '@conai/shared'
import { audioPlayer } from '@/features/audio/audio-player'
import { listAudioTracks, storedFileViewUrl, type AudioTrackQuery } from '@/lib/api-files'

/**
 * The files page's audio queue over the app's one player (`audioPlayer`): a track of an audio listing plays, then the
 * next one of the same listing (folder, filters and order) is fetched by its position. Another screen starting its
 * own sound replaces the player's `onEnded`, which ends the auto-advance. Kept outside the browser: the shell's mini
 * player reads it on every page.
 */
export type AudioRepeat = 'off' | 'one' | 'all'
/** The listing the queue plays through and its length when it started. */
export type AudioQueueSource = Omit<AudioTrackQuery, 'offset' | 'limit'> & { total: number }
export type AudioQueueState = {
  track: StoredAudioTrack | null
  /** Position of `track` in `source`. */
  index: number
  source: AudioQueueSource | null
  repeat: AudioRepeat
  shuffle: boolean
  volume: number
}

const KEY_PREFIX = 'file:'
const STORAGE_KEY = 'conai.files.audio.player'
/** Shuffle's way back. */
const HISTORY_LIMIT = 100

export const audioTrackKey = (id: string) => `${KEY_PREFIX}${id}`
/** Whether the player holds a file-store track (not a chat card or the audio workspace). */
export const isFileTrackKey = (key: string | null) => key?.startsWith(KEY_PREFIX) === true

function readSettings(): Pick<AudioQueueState, 'repeat' | 'shuffle' | 'volume'> {
  try {
    const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<AudioQueueState> | null
    return {
      repeat: stored?.repeat === 'one' || stored?.repeat === 'all' ? stored.repeat : 'off',
      shuffle: stored?.shuffle === true,
      volume: typeof stored?.volume === 'number' && stored.volume >= 0 && stored.volume <= 1 ? stored.volume : 1,
    }
  } catch {
    return { repeat: 'off', shuffle: false, volume: 1 }
  }
}

let state: AudioQueueState = { track: null, index: 0, source: null, ...readSettings() }
audioPlayer.setVolume(state.volume)
const listeners = new Set<() => void>()
const history: number[] = []
/** The latest track fetch; an older one that resolves later is dropped. */
let loadSeq = 0

function set(next: Partial<AudioQueueState>) {
  state = { ...state, ...next }
  listeners.forEach((listener) => listener())
  if ('repeat' in next || 'shuffle' in next || 'volume' in next) {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ repeat: state.repeat, shuffle: state.shuffle, volume: state.volume }))
    } catch {
      // Storage blocked: the choice lasts for this page only.
    }
  }
}

function start(track: StoredAudioTrack, index: number, source: AudioQueueSource) {
  loadSeq++
  set({ track, index, source })
  audioPlayer.play(audioTrackKey(track.id), { src: storedFileViewUrl(track.id), onEnded })
}

function onEnded() {
  if (state.repeat === 'one' && state.track && state.source) start(state.track, state.index, state.source)
  else void advance(1, true)
}

/** The track `step` away (or a random one with shuffle), fetched by its position in the listing. */
async function advance(step: 1 | -1, auto = false) {
  const { source, index, shuffle, repeat } = state
  if (!source || source.total === 0) return
  let next: number
  if (shuffle && step === -1 && history.length > 0) next = history.pop()!
  else if (shuffle && step === 1 && source.total > 1) next = (index + 1 + Math.floor(Math.random() * (source.total - 1))) % source.total
  else next = index + step
  if (next >= source.total || next < 0) {
    if (repeat !== 'all') {
      if (auto) audioPlayer.pause()
      return
    }
    next = next < 0 ? source.total - 1 : 0
  }
  const seq = ++loadSeq
  const page = await listAudioTracks({ ...source, offset: next, limit: 1 }).catch(() => null)
  const track = page?.tracks[0]
  // Superseded, gone, or another screen took the player meanwhile.
  if (seq !== loadSeq || !track || (auto && !isFileTrackKey(audioPlayer.state.key))) return
  if (shuffle && step === 1) {
    history.push(index)
    if (history.length > HISTORY_LIMIT) history.shift()
  }
  start(track, next, page?.total !== null && page?.total !== undefined ? { ...source, total: page.total } : source)
}

export const audioQueue = {
  /** Play `track` at `index` of `source`; its listing becomes the queue. */
  play(track: StoredAudioTrack, index: number, source: AudioQueueSource) {
    if (state.source && JSON.stringify({ ...state.source, total: 0 }) !== JSON.stringify({ ...source, total: 0 })) history.length = 0
    start(track, index, source)
  },
  /** The row's play key: pause the playing track, otherwise play it (from where it stopped). */
  toggle(track: StoredAudioTrack, index: number, source: AudioQueueSource) {
    const player = audioPlayer.state
    if (player.key === audioTrackKey(track.id) && player.playing) audioPlayer.pause()
    else audioQueue.play(track, index, source)
  },
  /** The bar's play key: the current track. */
  togglePlaying() {
    const { track, index, source } = state
    if (track && source) audioQueue.toggle(track, index, source)
  },
  next: () => advance(1),
  /** Back to the start of the track once it has played a few seconds, else the track before it. */
  previous() {
    if (audioPlayer.state.currentTime > 3) audioPlayer.seek(0)
    else void advance(-1)
  },
  seekBy(seconds: number) {
    if (isFileTrackKey(audioPlayer.state.key)) audioPlayer.seek(audioPlayer.state.currentTime + seconds)
  },
  setRepeat: (repeat: AudioRepeat) => set({ repeat }),
  setShuffle(shuffle: boolean) {
    history.length = 0
    set({ shuffle })
  },
  setVolume(volume: number) {
    audioPlayer.setVolume(volume)
    set({ volume: Math.max(0, Math.min(1, volume)) })
  },
  /** Stop a file-store track (the mini player's close); another screen's sound keeps playing. */
  stop() {
    loadSeq++
    if (isFileTrackKey(audioPlayer.state.key)) audioPlayer.stop()
    set({ track: null, source: null, index: 0 })
  },
  get state() {
    return state
  },
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function useAudioQueue(): AudioQueueState {
  return useSyncExternalStore(subscribe, () => state, () => state)
}

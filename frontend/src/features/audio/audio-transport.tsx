import { useEffect, useRef, useState } from 'react'
import { Pause, Play, Repeat1, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { IconButton } from '@/components/ui/icon-button'
import { Slider } from '@/components/ui/slider'
import { audioQueue, useAudioQueue } from '@/features/files/audio-queue'
import { useI18n } from '@/i18n'
import type { AudioCandidate } from '@/lib/api-audio'
import { audioPlayer, useAudioPlayerFor } from './audio-player'
import { AudioMark } from './audio-work-list'
import { WaveformThumb } from './audio-waveform'
import { rememberAudioPosition } from './audio-workspace-memory'

function clock(seconds: number) {
  const tenths = Math.floor(seconds * 10)
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`
}

export function Playhead({ candidate, seconds, onToggle, onSeek, large = false }: {
  candidate: AudioCandidate
  seconds: number
  onToggle: () => void
  onSeek: (seconds: number) => void
  large?: boolean
}) {
  const { t } = useI18n()
  const player = useAudioPlayerFor(candidate.id)
  const duration = player.duration || candidate.file.duration || 0
  const position = Math.min(seconds, duration)
  const slider = candidate.file.size > 16 * 1024 * 1024 || duration > 180
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3 text-xs text-muted-foreground tabular-nums">
      <span>{clock(position)}</span>
      {slider ? (
        <Slider aria-label={t({ ko: '재생 위치', en: 'Playback position' })} className="flex-1" min={0} max={duration || 1} step={0.01} value={[position]} disabled={!duration} onValueChange={([value]) => onSeek(value)} />
      ) : (
        <WaveformThumb key={candidate.id} candidateId={candidate.id} fileHash={candidate.file_hash}
          progress={duration ? position / duration : 0} duration={duration} onSeek={onSeek} onToggle={onToggle}
          className={large ? 'h-16 min-w-0 flex-1 sm:h-24' : 'h-8 min-w-0 flex-1 sm:h-11'} />
      )}
      <span>{duration ? clock(duration) : '–'}</span>
    </div>
  )
}

export function AudioTransport({ candidate, name, memoryKey, start, loop, onLoop, onToggle, onMove, onLocate }: {
  candidate: AudioCandidate
  name: string
  memoryKey: string
  start: number
  loop: boolean
  onLoop: () => void
  onToggle: () => void
  onMove: (step: number) => void
  onLocate: () => void
}) {
  const { t } = useI18n()
  const player = useAudioPlayerFor(candidate.id)
  const { volume } = useAudioQueue()
  const [unmutedVolume, setUnmutedVolume] = useState(1)
  const { id, group_id: groupId } = candidate
  const seconds = player.key === id ? player.currentTime : start
  const position = useRef(start)
  useEffect(() => {
    position.current = player.duration && seconds >= player.duration ? 0 : seconds
    if (!player.playing) rememberAudioPosition(memoryKey, { groupId, candidateId: id, seconds: position.current })
  }, [memoryKey, groupId, id, seconds, player.playing, player.duration])
  useEffect(() => {
    const save = () => rememberAudioPosition(memoryKey, { groupId, candidateId: id, seconds: position.current })
    window.addEventListener('pagehide', save)
    return () => { window.removeEventListener('pagehide', save); save() }
  }, [memoryKey, groupId, id])
  useEffect(() => {
    audioPlayer.setLoop(loop ? id : null)
    return () => audioPlayer.setLoop(null)
  }, [loop, id])
  return (
    <div role="region" aria-label={t({ ko: '후보 플레이어', en: 'Take player' })} className="fixed right-[var(--chat-dock-width,0px)] bottom-(--shell-float-bottom) left-0 z-sticky border-t border-line bg-surface-low">
      <div className="mx-auto flex h-(--audio-transport) max-w-[1680px] flex-wrap items-center gap-x-2 gap-y-1 px-(--theme-shell-inline-padding) py-2 sm:flex-nowrap lg:gap-x-6">
        <Button variant="ghost" size="lg" className="min-w-0 flex-1 justify-start sm:max-w-52 lg:max-w-64" onClick={onLocate}>
          <AudioMark id={groupId} className="hidden size-10 md:block" />
          <span className="min-w-0 text-left">
            <span className="block truncate font-semibold">{name}</span>
            <span className="block truncate text-xs text-muted-foreground">{candidate.name}</span>
          </span>
        </Button>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton variant="ghost" size="icon-sm" label={t({ ko: '이전 후보', en: 'Previous take' })} onClick={() => onMove(-1)}><SkipBack /></IconButton>
          <IconButton size="icon-lg" variant="default" label={player.playing ? t({ ko: '일시정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onClick={onToggle}>{player.playing ? <Pause className="fill-current" /> : <Play className="fill-current" />}</IconButton>
          <IconButton variant="ghost" size="icon-sm" label={t({ ko: '다음 후보', en: 'Next take' })} onClick={() => onMove(1)}><SkipForward /></IconButton>
        </div>
        <div className="order-last w-full min-w-0 sm:order-none sm:w-auto sm:flex-[2]">
          <Playhead candidate={candidate} seconds={seconds} onToggle={onToggle} onSeek={(value) => audioPlayer.seekOrPlay(id, value)} />
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <IconButton variant="ghost" size="icon-sm" active={loop} label={t({ ko: '한 후보 반복', en: 'Repeat take' })} onClick={onLoop}><Repeat1 /></IconButton>
          <IconButton variant="ghost" size="icon-sm" className="hidden md:inline-flex" label={volume ? t({ ko: '음소거', en: 'Mute' }) : t({ ko: '소리 켜기', en: 'Unmute' })} onClick={() => {
            if (volume) { setUnmutedVolume(volume); audioQueue.setVolume(0) } else audioQueue.setVolume(unmutedVolume || 1)
          }}>{volume ? <Volume2 /> : <VolumeX />}</IconButton>
          <Slider aria-label={t({ ko: '볼륨', en: 'Volume' })} className="hidden w-20 md:flex" min={0} max={100} step={1} value={[Math.round(volume * 100)]} onValueChange={([value]) => audioQueue.setVolume(value / 100)} />
        </div>
      </div>
    </div>
  )
}

import { useEffect, useEffectEvent, useState } from 'react'
import { Pause, Play, Repeat1, Volume2, VolumeX } from 'lucide-react'
import { IconButton } from '@/components/ui/icon-button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Slider } from '@/components/ui/slider'
import { audioQueue, useAudioQueue } from '@/features/files/audio-queue'
import { useI18n } from '@/i18n'
import type { AudioCandidate } from '@/lib/api-audio'
import { audioPlayer, useAudioPlayerFor } from './audio-player'
import { WaveformThumb } from './audio-waveform'
import { rememberAudioPosition } from './audio-workspace-memory'

/** `0:03.4` */
export function formatClock(seconds: number) {
  const tenths = Math.floor(seconds * 10)
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`
}

/** The server draws a larger or longer file: decoding it here just for that costs too much. */
const DECODE_MAX_BYTES = 16 * 1024 * 1024
const DECODE_MAX_SECONDS = 180

/** Click or drag anywhere to hear a take from there: its waveform. */
export function AudioSeek({ id, fileHash, size, duration: known, start = 0, onSeek = (seconds) => audioPlayer.seekOrPlay(id, seconds), onToggle = () => audioPlayer.toggle(id), className }: {
  id: string
  fileHash: string
  size: number
  duration: number | null
  /** Where it stands while the player holds another sound. */
  start?: number
  onSeek?: (seconds: number) => void
  onToggle?: () => void
  className?: string
}) {
  const player = useAudioPlayerFor(id)
  const duration = player.duration || known || 0
  const position = Math.min(player.key === id ? player.currentTime : start, duration)
  return (
    <WaveformThumb key={id} candidateId={id} fileHash={fileHash} remote={size > DECODE_MAX_BYTES || (known ?? 0) > DECODE_MAX_SECONDS} progress={duration ? position / duration : 0} duration={duration}
      onSeek={onSeek} onToggle={onToggle} grabFocus={false} className={className} />
  )
}

/** Play / pause of one sound, filled while it plays. */
export function AudioPlayButton({ id, name, shortcut, onToggle = () => audioPlayer.toggle(id), size = 'icon-sm', disabled }: {
  id: string
  name?: string
  shortcut?: string
  onToggle?: () => void
  size?: 'icon' | 'icon-sm'
  disabled?: boolean
}) {
  const { t } = useI18n()
  const { playing } = useAudioPlayerFor(id)
  const action = playing ? t({ ko: '일시정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })
  return (
    <IconButton size={size} variant={playing ? 'default' : 'ghost'} disabled={disabled} label={`${name ? `${name} ` : ''}${action}${shortcut ? ` (${shortcut})` : ''}`}
      onClick={(event) => { event.stopPropagation(); onToggle() }}>
      {playing ? <Pause className="fill-current" /> : <Play className="fill-current" />}
    </IconButton>
  )
}

export function Playhead({ candidate, seconds, onToggle, onSeek }: {
  candidate: AudioCandidate
  seconds: number
  onToggle: () => void
  onSeek: (seconds: number) => void
}) {
  const player = useAudioPlayerFor(candidate.id)
  const duration = player.duration || candidate.file.duration || 0
  return (
    <div className="flex min-w-0 flex-1 items-center gap-3 text-xs text-muted-foreground tabular-nums">
      <span>{formatClock(Math.min(seconds, duration))}</span>
      <AudioSeek id={candidate.id} fileHash={candidate.file_hash} size={candidate.file.size} duration={duration} start={seconds}
        onSeek={onSeek} onToggle={onToggle} className="h-16 min-w-0 flex-1 sm:h-24" />
      <span>{duration ? formatClock(duration) : '–'}</span>
    </div>
  )
}

/** The app's one sound volume; with `onLoop` the popover also holds repeat. */
export function AudioVolume({ loop, onLoop }: { loop?: boolean; onLoop?: () => void }) {
  const { t } = useI18n()
  const { volume } = useAudioQueue()
  const [unmuted, setUnmuted] = useState(1)
  const Icon = volume ? Volume2 : VolumeX
  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton variant="ghost" size="icon-sm" label={t({ ko: '볼륨', en: 'Volume' })}><Icon /></IconButton>
      </PopoverTrigger>
      <PopoverContent align="end" padding="sm" className="flex w-56 items-center gap-2">
        <IconButton variant="ghost" size="icon-sm" label={volume ? t({ ko: '음소거', en: 'Mute' }) : t({ ko: '소리 켜기', en: 'Unmute' })} onClick={() => {
          if (volume) { setUnmuted(volume); audioQueue.setVolume(0) } else audioQueue.setVolume(unmuted)
        }}><Icon /></IconButton>
        <Slider aria-label={t({ ko: '볼륨', en: 'Volume' })} className="flex-1" min={0} max={100} step={1} value={[Math.round(volume * 100)]} onValueChange={([value]) => audioQueue.setVolume(value / 100)} />
        {onLoop ? <IconButton variant="ghost" size="icon-sm" active={loop} label={t({ ko: '한 후보 반복 (L)', en: 'Repeat take (L)' })} onClick={onLoop}><Repeat1 /></IconButton> : null}
      </PopoverContent>
    </Popover>
  )
}

/** Remember the task's last take and where it stopped: on pause, on leaving the take and on leaving the page. */
export function useAudioPositionMemory(memoryKey: string, take: Pick<AudioCandidate, 'id' | 'group_id'> | null, start: number) {
  const id = take?.id
  const groupId = take?.group_id
  const startAt = useEffectEvent(() => start)
  useEffect(() => {
    if (!id || !groupId) return
    let seconds = startAt()
    const save = () => rememberAudioPosition(memoryKey, { groupId, candidateId: id, seconds })
    const unsubscribe = audioPlayer.subscribe(() => {
      const player = audioPlayer.state
      if (player.key !== id) return
      seconds = player.duration && player.currentTime >= player.duration ? 0 : player.currentTime
      if (!player.playing) save()
    })
    save()
    window.addEventListener('pagehide', save)
    return () => { unsubscribe(); window.removeEventListener('pagehide', save); save() }
  }, [memoryKey, id, groupId])
}

export function useAudioLoop(id: string | null, loop: boolean) {
  useEffect(() => {
    audioPlayer.setLoop(loop ? id : null)
    return () => audioPlayer.setLoop(null)
  }, [loop, id])
}

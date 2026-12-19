import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { AudioLines, Music, Pause, Play, Repeat, Repeat1, Shuffle, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react'
import type { StoredAudioTrack } from '@conai/shared'
import { IconButton } from '@/components/ui/icon-button'
import { Panel } from '@/components/ui/panel'
import { Slider } from '@/components/ui/slider'
import { Tip } from '@/components/ui/tooltip'
import { audioLibraryPath } from '@/features/audio/audio-library-location'
import { audioPlayer, useAudioPlayer } from '@/features/audio/audio-player'
import { SendToAudioDialog, useCanSendToAudio } from '@/features/audio/send-to-audio-dialog'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { storedFileThumbnailUrl } from '@/lib/api-files'
import { cn } from '@/lib/utils'
import { audioQueue, useAudioQueue, type AudioRepeat } from './audio-queue'

/** `m:ss` (`h:mm:ss` from an hour, tenths under a second); `—` when unknown. */
export function formatTrackTime(seconds: number | null | undefined) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '—'
  if (seconds > 0 && seconds < 1) return `0:00.${Math.max(1, Math.round(seconds * 10))}`
  const whole = Math.floor(seconds)
  const [h, m, s] = [Math.floor(whole / 3600), Math.floor((whole % 3600) / 60), whole % 60]
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** `WAV · 48k`: the extension and, once probed, the sample rate. */
export function formatTrackFormat(track: StoredAudioTrack) {
  const ext = track.ext.replace('.', '').toUpperCase()
  const rate = track.audio?.sampleRate
  return rate ? `${ext} · ${Number((rate / 1000).toFixed(1))}k` : ext
}

/** The embedded cover (requested only when the probe found one, so a library without covers sends no requests), else a note. */
export function TrackCover({ track, size = 'sm' }: { track: StoredAudioTrack | null; size?: 'sm' | 'md' }) {
  const [failed, setFailed] = useState<string | null>(null)
  const showCover = track?.audio?.hasCover === true && failed !== track.id
  return (
    <span className={cn('flex shrink-0 items-center justify-center overflow-hidden rounded-sm bg-fill text-muted-foreground', size === 'md' ? 'size-10' : 'size-8')}>
      {showCover ? <img src={storedFileThumbnailUrl(track.id)} alt="" loading="lazy" draggable={false} onError={() => setFailed(track.id)} className="size-full object-cover" /> : <Music className="size-4" aria-hidden />}
    </span>
  )
}

const NEXT_REPEAT: Record<AudioRepeat, AudioRepeat> = { off: 'all', all: 'one', one: 'off' }

/**
 * The app's mini player, mounted by the shell while a file-store track is loaded so playback and its queue carry on
 * across pages: the track (a link to its audio folder), transport, seek, volume, its place in the listing, send and
 * close. Two lines on a phone. While up, `data-global-audio-bar` on <html> adds its room to `--shell-bottom-inset`
 * (index.css), so the page, full-height views and floating bars keep clear of it.
 */
export function AudioLibraryPlayerBar({ track }: { track: StoredAudioTrack }) {
  const { t, formatNumber } = useI18n()
  const queue = useAudioQueue()
  const player = useAudioPlayer()
  const canSend = useCanSendToAudio()
  const auth = useAuthStatusQuery().data
  const canOpenAudio = auth?.permissionKeys.includes('page.audio.view')
  const [unmutedVolume, setUnmutedVolume] = useState(1)
  const [sending, setSending] = useState<StoredAudioTrack[] | null>(null)
  useEffect(() => {
    document.documentElement.setAttribute('data-global-audio-bar', '')
    return () => document.documentElement.removeAttribute('data-global-audio-bar')
  }, [])
  const duration = player.duration || track.audio?.duration || 0
  const repeatLabel = { off: t({ ko: '반복 끔', en: 'Repeat off' }), all: t({ ko: '전체 반복', en: 'Repeat all' }), one: t({ ko: '한 곡 반복', en: 'Repeat one' }) }[queue.repeat]
  const subtitle = [track.audio?.artist, track.folderPath, formatTrackFormat(track)].filter(Boolean).join(' · ')
  const folderLink = queue.source && canOpenAudio ? audioLibraryPath(queue.source.folderId) : null
  const trackInfo = (
    <>
      <TrackCover track={track} size="md" />
      <span className="min-w-0">
        <span className="block truncate text-sm font-medium text-foreground">{track.audio?.title ?? track.name}</span>
        <span className="block truncate text-xs text-muted-foreground">{subtitle}</span>
      </span>
    </>
  )
  const closeButton = <IconButton size="icon-sm" variant="ghost" label={t({ ko: '닫기', en: 'Close' })} onClick={audioQueue.stop}><X /></IconButton>
  return (
    <div className="pointer-events-none fixed left-0 right-[var(--chat-dock-width,0px)] bottom-[calc(max(var(--shell-bottom-nav-inset),env(safe-area-inset-bottom))+0.75rem)] z-sticky px-(--theme-shell-inline-padding)">
      <Panel treatment="floating" padding="sm" role="region" aria-label={t({ ko: '재생', en: 'Player' })} className="pointer-events-auto mx-auto flex max-w-[1680px] flex-wrap items-center gap-x-4 gap-y-1 sm:flex-nowrap">
        {folderLink ? (
          <Tip content={t({ ko: '오디오 폴더 열기', en: 'Open audio folder' })} side="top">
            <Link to={folderLink} className="flex min-w-0 flex-1 items-center gap-3 rounded-sm outline-none hover:opacity-90 focus-visible:ring-3 focus-visible:ring-ring/40 sm:w-64 sm:flex-none">{trackInfo}</Link>
          </Tip>
        ) : <div className="flex min-w-0 flex-1 items-center gap-3 sm:w-64 sm:flex-none">{trackInfo}</div>}
        <div className="flex shrink-0 items-center gap-1 sm:hidden">
          <IconButton size="icon-sm" variant="ghost" label={t({ ko: '이전', en: 'Previous' })} onClick={audioQueue.previous}><SkipBack /></IconButton>
          <IconButton size="icon-sm" variant="default" label={player.playing ? t({ ko: '일시정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onClick={audioQueue.togglePlaying}>{player.playing ? <Pause /> : <Play />}</IconButton>
          <IconButton size="icon-sm" variant="ghost" label={t({ ko: '다음', en: 'Next' })} onClick={() => void audioQueue.next()}><SkipForward /></IconButton>
          {closeButton}
        </div>
        <div className="flex w-full min-w-0 flex-col gap-1 sm:w-auto sm:flex-1">
          <div className="hidden items-center justify-center gap-1 sm:flex">
            <IconButton size="icon-sm" variant="ghost" active={queue.shuffle} label={t({ ko: '셔플', en: 'Shuffle' })} onClick={() => audioQueue.setShuffle(!queue.shuffle)}><Shuffle /></IconButton>
            <IconButton size="icon-sm" variant="ghost" label={t({ ko: '이전', en: 'Previous' })} onClick={audioQueue.previous}><SkipBack /></IconButton>
            <IconButton size="icon-sm" variant="default" label={player.playing ? t({ ko: '일시정지', en: 'Pause' }) : t({ ko: '재생', en: 'Play' })} onClick={audioQueue.togglePlaying}>{player.playing ? <Pause /> : <Play />}</IconButton>
            <IconButton size="icon-sm" variant="ghost" label={t({ ko: '다음', en: 'Next' })} onClick={() => void audioQueue.next()}><SkipForward /></IconButton>
            <IconButton size="icon-sm" variant="ghost" active={queue.repeat !== 'off'} label={repeatLabel} onClick={() => audioQueue.setRepeat(NEXT_REPEAT[queue.repeat])}>{queue.repeat === 'one' ? <Repeat1 /> : <Repeat />}</IconButton>
          </div>
          <div className="flex items-center gap-2 text-2xs text-muted-foreground tabular-nums">
            <span className="w-10 text-right">{formatTrackTime(player.currentTime)}</span>
            <Slider
              aria-label={t({ ko: '재생 위치', en: 'Position' })}
              min={0}
              max={duration > 0 ? duration : 1}
              step={0.1}
              disabled={duration <= 0}
              value={[Math.min(player.currentTime, duration || 0)]}
              onValueChange={([value]) => audioPlayer.seek(value)}
              className="flex-1"
            />
            <span className="w-10">{formatTrackTime(duration || null)}</span>
          </div>
        </div>
        <div className="hidden shrink-0 items-center gap-2 sm:flex">
          <IconButton size="icon-sm" variant="ghost" label={queue.volume > 0 ? t({ ko: '음소거', en: 'Mute' }) : t({ ko: '소리 켜기', en: 'Unmute' })} onClick={() => { if (queue.volume > 0) { setUnmutedVolume(queue.volume); audioQueue.setVolume(0) } else audioQueue.setVolume(unmutedVolume || 1) }}>
            {queue.volume > 0 ? <Volume2 /> : <VolumeX />}
          </IconButton>
          <Slider aria-label={t({ ko: '볼륨', en: 'Volume' })} min={0} max={100} step={1} value={[Math.round(queue.volume * 100)]} onValueChange={([value]) => audioQueue.setVolume(value / 100)} className="w-24" />
          {canSend ? <IconButton size="icon-sm" variant="ghost" label={t({ ko: '오디오 작업실로 보내기', en: 'Send to Audio' })} onClick={() => setSending([track])}><AudioLines /></IconButton> : null}
          {queue.source ? <span className="text-xs text-muted-foreground tabular-nums">{formatNumber(queue.index + 1)} / {formatNumber(queue.source.total)}</span> : null}
          {closeButton}
        </div>
      </Panel>
      {canSend ? <SendToAudioDialog files={sending} onClose={() => setSending(null)} /> : null}
    </div>
  )
}

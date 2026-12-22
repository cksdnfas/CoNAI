import { useCallback, useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { createSessionStore } from '@/features/files/session-store'
import { refreshRatedImageListCaches, refreshRestoredImageListCaches } from '@/features/images/image-list-cache'
import { useI18n } from '@/i18n'
import { startMediaTagJob, type MediaTagJobResult, type MediaTagTarget } from '@/lib/api-media-tag'
import { ApiRequestError } from '@/lib/api-request'
import { getRuntimeJob } from '@/lib/api-runtime-jobs'
import { getErrorMessage } from '@/lib/error-message'
import { runtimeJobQueryKey, useRuntimeJob } from '@/lib/use-runtime-job'
import type { RuntimeJobRecord } from '@/types/runtime-job'
import { ProgressCard } from './progress-card'

/** The jobs this tab started and has not seen end. By id: an admin's job list also holds other people's. */
const STORAGE_KEY = 'conai.media-tag-jobs'

function readJobIds(): string[] {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch { return [] }
}

function writeJobIds(ids: string[]) {
  try { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(ids)) } catch { /* Storage can be unavailable. */ }
}

/** The jobs followed to their end, whether their card is still open or not. Outside React: any page starts them. */
const followedJobs = createSessionStore<string[]>([])

const forgetJob = (jobId: string) => {
  writeJobIds(readJobIds().filter((id) => id !== jobId))
  followedJobs.set(followedJobs.get().filter((id) => id !== jobId))
}

/** One more closes the oldest: extracting tile by tile must not fill the screen with cards. */
const MAX_PROGRESS_CARDS = 3

const cardKey = (jobId: string) => `media-tag:${jobId}`

/** Follow a job to its end, with a card for its progress. */
function useFollowJob() {
  const { showSnackbar, closeSnackbar } = useSnackbar()
  const queryClient = useQueryClient()

  return useCallback((job: RuntimeJobRecord<MediaTagJobResult>) => {
    const { jobId } = job
    queryClient.setQueryData(runtimeJobQueryKey(jobId), job)
    const others = followedJobs.get().filter((id) => id !== jobId)
    const oldestShown = others.at(-MAX_PROGRESS_CARDS)
    if (oldestShown) closeSnackbar(cardKey(oldestShown))
    followedJobs.set([...others, jobId])
    showSnackbar({ key: cardKey(jobId), message: '', content: <MediaTagJobCard jobId={jobId} />, durationMs: null })
  }, [closeSnackbar, queryClient, showSnackbar])
}

/** Start tag extraction over a selection; true once the job runs. Its card outlives the selection bar and the page. */
export function useStartMediaTagJob() {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const followJob = useFollowJob()

  return async (target: MediaTagTarget) => {
    try {
      const job = await startMediaTagJob(target)
      writeJobIds([...readJobIds(), job.jobId])
      followJob(job)
      return true
    } catch (error) {
      showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '태그 추출을 시작하지 못했어.', en: 'Could not start extracting tags.' })) })
      return false
    }
  }
}

/** Rendered in the snackbar stack, outside the router. */
function MediaTagJobCard({ jobId }: { jobId: string }) {
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const { job, cancel, isCancelling } = useRuntimeJob<MediaTagJobResult>(jobId)
  const { processed, total } = job?.progress ?? { processed: 0, total: 0 }

  return (
    <ProgressCard
      label={t({ ko: '태그 추출', en: 'Extract tags' })}
      processed={processed}
      total={total}
      isStopping={isCancelling || job?.cancelRequested === true}
      onCancel={() => void cancel().catch((error: unknown) => showSnackbar({ tone: 'error', message: getErrorMessage(error, t({ ko: '작업을 취소하지 못했어.', en: 'Could not cancel the job.' })) }))}
    />
  )
}

/** Puts a job's result in the lists and on its card, also when the card was closed meanwhile. */
function MediaTagJobFollower({ jobId }: { jobId: string }) {
  const { t, formatNumber } = useI18n()
  const { showSnackbar } = useSnackbar()
  const queryClient = useQueryClient()

  const finish = ({ status, progress, result, errors }: RuntimeJobRecord<MediaTagJobResult>) => {
    forgetJob(jobId)
    void queryClient.invalidateQueries({ queryKey: ['image-detail'] })
    if (result) void refreshRatedImageListCaches(queryClient, result.ratings)
    // Stopped early: the new ratings are not in the answer.
    else if (progress.succeeded) void refreshRestoredImageListCaches(queryClient)

    const part = (count: number, text: { ko: string; en: string }) => (count ? t(text, { count: formatNumber(count) }) : null)
    const saved = part(progress.succeeded, { ko: '{count}개는 저장됨', en: '{count} saved' })
    const isFailure = status === 'failed' || (status === 'completed' && !progress.succeeded && progress.failed > 0)
    let line: Array<string | null | undefined>
    if (isFailure) {
      // Our own reasons are Korean sentences; the rest is the raw English of the models and the library.
      const reason = errors[0]?.error
      line = [t({ ko: '태그 추출에 실패했어', en: 'Could not extract tags' }), saved, reason && /[가-힣]\.$/.test(reason) ? reason : null]
    } else if (status === 'cancelled') {
      line = [t({ ko: '태그 추출을 멈췄어', en: 'Stopped extracting tags' }), saved]
    } else {
      line = [
        part(progress.succeeded, { ko: '{count}개에서 태그를 추출했어', en: 'Extracted tags for {count}' }),
        part(progress.skipped, { ko: '{count}개는 이미 있어서 그대로', en: '{count} already had tags' }),
        part(progress.failed, { ko: '{count}개 실패', en: '{count} failed' }),
        part(result?.hidden ?? 0, { ko: '{count}개는 등급 때문에 갤러리에서 숨겨져', en: '{count} hidden from the gallery by rating' }),
      ]
    }
    showSnackbar({ key: cardKey(jobId), tone: isFailure ? 'error' : 'info', message: line.filter(Boolean).join(' · '), durationMs: 6000 })
  }

  useRuntimeJob<MediaTagJobResult>(jobId, { onCompleted: finish, onFailed: finish, onCancelled: finish })
  return null
}

/** Mounted once in the shell: follows this tab's jobs, those it had not seen end before a reload included. */
export function MediaTagJobResume() {
  const followJob = useFollowJob()

  useEffect(() => {
    for (const jobId of readJobIds()) {
      getRuntimeJob<MediaTagJobResult>(jobId).then(followJob).catch((error: unknown) => {
        if (error instanceof ApiRequestError && error.status < 500) forgetJob(jobId)
      })
    }
    // Another account's shell comes next: it asks again which of them it may follow.
    return () => followedJobs.set([])
  }, [followJob])

  return followedJobs.useValue().map((jobId) => <MediaTagJobFollower key={jobId} jobId={jobId} />)
}

import { useEffect, useRef } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, RefreshCw } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { IconButton } from '@/components/ui/icon-button'
import { FieldInfo } from '@/components/ui/field'
import { Progress } from '@/components/ui/progress'
import { useI18n } from '@/i18n'
import { checkDanbooruLatestRelease, getDanbooruInstallationStatus, installLatestDanbooruRelease } from '@/lib/api-danbooru-browser'
import type { DanbooruBrowserDatabaseInfo, DanbooruInstallationStatus } from '@/types/danbooru-browser'
import { useCanSeeServerDetails } from '../use-can-see-server-details'

const QUERY_KEY = ['danbooru-browser-installation'] as const
const isRunning = (phase?: DanbooruInstallationStatus['phase']) => phase === 'checking' || phase === 'downloading' || phase === 'validating'

/** The missing or outdated-DB notice. Administrators get the one-click installer/updater plus manual file paths. */
export function PromptDanbooruMissingNotice({ database }: { database: DanbooruBrowserDatabaseInfo }) {
  const { t } = useI18n()
  const canInstall = useCanSeeServerDetails()
  const outdated = database.outdatedSchema === true
  return (
    <Alert variant={outdated ? 'destructive' : 'default'}>
      <AlertTitle>
        {outdated
          ? t({ ko: 'Danbooru DB 업데이트 필요', en: 'Danbooru DB update required' })
          : t({ ko: 'Danbooru DB 파일 없음', en: 'Danbooru DB file missing' })}
      </AlertTitle>
      <AlertDescription>
        {canInstall ? (
          <div className="space-y-2">
            {outdated ? (
              <p className="text-xs">
                {t({
                  ko: '설치된 Danbooru DB가 구버전 구조여서 최신 버전으로 업데이트해야 해.',
                  en: 'The installed Danbooru DB uses an older schema and must be updated to the latest release.',
                })}
              </p>
            ) : null}
            <PromptDanbooruInstallation available={false} outdated={outdated} />
            <div className="grid gap-1 text-xs sm:grid-cols-[120px_minmax(0,1fr)]">
              <span className="font-medium text-muted-foreground">{outdated ? t({ ko: '현재 경로', en: 'Current path' }) : t({ ko: '기본 경로', en: 'Default path' })}</span>
              <span className="min-w-0 break-all font-mono text-foreground">{(outdated ? database.path : undefined) ?? database.expectedPath}</span>
              <span className="font-medium text-muted-foreground">{t({ ko: '허용 파일명', en: 'Accepted names' })}</span>
              <span className="min-w-0 break-all font-mono text-foreground">{database.filePatterns.join(', ')}</span>
              <span className="font-medium text-muted-foreground">{t({ ko: '다운로드', en: 'Download' })}</span>
              <a className="min-w-0 break-all text-primary-text underline-offset-4 hover:underline" href={database.downloadUrl} target="_blank" rel="noreferrer">{database.downloadUrl}</a>
            </div>
          </div>
        ) : outdated
          ? t({ ko: '관리자가 Danbooru DB를 최신 버전으로 업데이트해야 해.', en: 'An administrator needs to update the Danbooru DB to the latest version.' })
          : t({ ko: '관리자가 Danbooru DB를 설치해야 해.', en: 'An administrator needs to install the Danbooru DB.' })}
      </AlertDescription>
    </Alert>
  )
}

/** Mounted only for administrators, beside the missing/outdated-DB notice or above the installed browser. */
export function PromptDanbooruInstallation({ available, outdated = false }: { available: boolean; outdated?: boolean }) {
  const { t, formatNumber } = useI18n()
  const queryClient = useQueryClient()
  const revision = useRef<string | null>(null)
  const statusQuery = useQuery({
    queryKey: QUERY_KEY,
    queryFn: getDanbooruInstallationStatus,
    retry: false,
    refetchInterval: (query) => isRunning(query.state.data?.phase) ? 1000 : false,
  })
  const status = statusQuery.data
  const check = useMutation({
    mutationFn: checkDanbooruLatestRelease,
    onSuccess: (data) => queryClient.setQueryData(QUERY_KEY, data),
  })
  const install = useMutation({
    mutationFn: installLatestDanbooruRelease,
    onSuccess: () => {
      queryClient.setQueryData<DanbooruInstallationStatus>(QUERY_KEY, (previous) => previous
        ? { ...previous, phase: 'checking', downloadedBytes: 0, totalBytes: 0, error: null } : previous)
      void queryClient.invalidateQueries({ queryKey: QUERY_KEY })
    },
  })

  useEffect(() => {
    if (!status?.installedRevision || revision.current === status.installedRevision) return
    revision.current = status.installedRevision
    void queryClient.invalidateQueries({
      predicate: (query) => typeof query.queryKey[0] === 'string'
        && (query.queryKey[0] === 'danbooru-browser' || query.queryKey[0].startsWith('danbooru-browser-'))
        && query.queryKey[0] !== QUERY_KEY[0],
    })
    void queryClient.invalidateQueries({ queryKey: ['prompt-danbooru-grouping-preview'] })
    void queryClient.invalidateQueries({ queryKey: ['character-library', 'facets'] })
    void queryClient.invalidateQueries({ queryKey: ['character-library', 'catalog-fill'] })
    void queryClient.invalidateQueries({ queryKey: ['character-library', 'danbooru-picker'] })
    void queryClient.invalidateQueries({ queryKey: ['prompt-palette-peek', 'tag'] })
  }, [queryClient, status?.installedRevision])

  if (status?.canInstall === false) {
    return available ? null : <p className="text-xs text-muted-foreground">{t({ ko: 'DANBOORU_SQLITE_PATH 지정 중 · 자동 설치 불가', en: 'Custom DANBOORU_SQLITE_PATH set · automatic install unavailable' })}</p>
  }

  const busy = install.isPending || isRunning(status?.phase)
  const error = install.error?.message || check.error?.message || status?.error || status?.releaseError || statusQuery.error?.message
  const upToDate = Boolean(available && status?.installedVersion && !status.updateAvailable && !busy && !error)

  if (available && ((statusQuery.isLoading && !busy && !error) || upToDate)) {
    return null
  }

  const megabytes = (bytes: number) => formatNumber(Math.round(bytes / 1_000_000))
  const phaseLabel = status?.phase === 'downloading'
    ? t({ ko: '다운로드 중', en: 'Downloading' })
    : status?.phase === 'validating'
      ? t({ ko: 'DB 확인 중', en: 'Verifying database' })
      : t({ ko: '최신 버전 확인 중', en: 'Checking latest release' })

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {status?.installedVersion ? <span className="text-xs text-muted-foreground">{t({ ko: '설치 버전', en: 'Installed' })} {status.installedVersion}</span> : null}
        {status?.latestVersion ? <span className="text-xs text-muted-foreground">{t({ ko: '최신 버전', en: 'Latest' })} {status.latestVersion}</span> : null}
        {(!status?.installedVersion || status.updateAvailable || outdated || busy || status.phase === 'error') ? (
          <>
            <IconButton
              size="icon-sm"
              variant={available ? 'secondary' : 'default'}
              label={`${busy ? phaseLabel : (available || outdated) ? t({ ko: '최신 버전으로 업데이트', en: 'Update to latest' }) : t({ ko: '최신 DB 다운로드하고 설치', en: 'Download and install latest DB' })}${!busy && status?.latestSize ? ` · ${megabytes(status.latestSize)} MB` : ''}`}
              disabled={busy || check.isPending || statusQuery.isLoading}
              onClick={() => install.mutate()}
            >
              <Download />
            </IconButton>
            <FieldInfo>{t({ ko: '다른 위치를 쓰려면 DANBOORU_SQLITE_PATH 환경변수로 파일 경로를 지정해.', en: 'Set DANBOORU_SQLITE_PATH to use a file from another location.' })}</FieldInfo>
          </>
        ) : null}
        {(available || outdated) ? <IconButton size="icon-sm" variant="ghost" label={t({ ko: '업데이트 확인', en: 'Check for updates' })} disabled={busy || check.isPending || statusQuery.isLoading} onClick={() => { install.reset(); check.mutate() }}>
          <RefreshCw className={check.isPending ? 'animate-spin' : undefined} />
        </IconButton> : null}
      </div>
      {busy ? (
        <div className="max-w-md space-y-1" role="status" aria-live="polite">
          <Progress value={status?.phase === 'downloading' && status.totalBytes > 0 ? status.downloadedBytes / status.totalBytes * 100 : undefined} aria-label={phaseLabel} />
          <p className="text-xs text-muted-foreground">{phaseLabel}{status?.phase === 'downloading' ? ` · ${megabytes(status.downloadedBytes)} / ${megabytes(status.totalBytes)} MB` : ''}</p>
        </div>
      ) : null}
      {error ? <p className="text-xs text-destructive" role="alert">{error}</p> : null}
    </div>
  )
}

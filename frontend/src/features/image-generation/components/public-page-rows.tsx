import { useMemo, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FieldInfo } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NumberStepperInput } from '@/components/ui/number-stepper-input'
import { RowGroup } from '@/components/ui/row-group'
import { SettingRow } from '@/components/ui/setting-row'
import { Switch } from '@/components/ui/switch'
import { getPermissionGroupDisplayName } from '@/features/settings/components/security-ui-text'
import { useI18n } from '@/i18n'
import { listAuthPermissionGroups } from '@/lib/api-auth'
import { clampPublicQueueMaxCount, typedPublicSlug, type PublicPageDraft } from './comfy-workflow-public-settings'

/** The roles a limit can be set for: every group, the built-in ones where the list cannot be read, and any already limited. */
function useRoleLimitGroups(enabled: boolean, limits: Record<string, string>) {
  const permissionGroupsQuery = useQuery({
    queryKey: ['auth-permission-groups', 'all'],
    queryFn: listAuthPermissionGroups,
    enabled,
    staleTime: 60_000,
    retry: false,
  })
  return useMemo(() => {
    const names = new Map<string, string | null>((permissionGroupsQuery.data ?? [])
      .filter((group) => group.groupKey !== 'anonymous')
      .sort((a, b) => a.priority - b.priority || a.id - b.id)
      .map((group) => [group.groupKey, group.name]))
    for (const groupKey of ['guest', 'admin', ...Object.keys(limits)]) {
      if (!names.has(groupKey)) names.set(groupKey, null)
    }
    return [...names].map(([groupKey, name]) => ({ groupKey, name }))
  }, [permissionGroupsQuery.data, limits])
}

/**
 * A workflow's public page settings, the same for ComfyUI and node workflows. While it is on, `warnings` are rows right
 * under the switch and `children` rows at the end.
 */
export function PublicPageRows({ draft, onPatch, warnings, children }: {
  draft: PublicPageDraft
  onPatch: (patch: Partial<PublicPageDraft>) => void
  warnings?: ReactNode
  children?: ReactNode
}) {
  const { t, language } = useI18n()
  const roleLimitGroups = useRoleLimitGroups(draft.isPublicPage, draft.publicQueueRoleLimits)

  return (
    <RowGroup heading={t({ ko: '공용 페이지', en: 'Public page' })}>
      <SettingRow label={t({ ko: '사용', en: 'Enabled' })} htmlFor="workflow-public-page">
        <Switch id="workflow-public-page" checked={draft.isPublicPage} onCheckedChange={(checked) => onPatch({ isPublicPage: checked })} />
      </SettingRow>
      {draft.isPublicPage ? (
        <>
          {warnings}
          <SettingRow label={t({ ko: '주소', en: 'Address' })} htmlFor="workflow-public-slug">
            <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-80">
              <span className="shrink-0 font-mono text-xs text-muted-foreground">/public/workflows/</span>
              <Input
                id="workflow-public-slug"
                variant="settings"
                mono
                controlSize="compact"
                className="min-w-0"
                value={draft.publicSlug}
                onChange={(event) => onPatch({ publicSlug: typedPublicSlug(event.target.value) })}
                placeholder="character-poster"
              />
            </div>
          </SettingRow>
          <SettingRow label={t({ ko: '1회 요청 상한', en: 'Per-request limit' })}>
            <NumberStepperInput
              variant="settings"
              className="w-44"
              min={1}
              max={32}
              value={draft.publicQueueMaxCount}
              aria-label={t({ ko: '1회 요청 상한', en: 'Per-request limit' })}
              onValueCommit={(nextValue) => onPatch({ publicQueueMaxCount: String(clampPublicQueueMaxCount(nextValue)) })}
            />
          </SettingRow>
          <SettingRow
            align="start"
            label={(
              <span className="inline-flex items-center gap-1">
                {t({ ko: '등급별 동시 실행', en: 'Active runs per role' })}
                <FieldInfo>
                  {t({
                    ko: '회원 한 명이 동시에 둘 수 있는 실행 개수야 (대기 포함). 비우면 무제한, 0은 실행 금지.',
                    en: 'Runs one member of the role can keep active, waiting ones included. Empty: unlimited; 0 blocks the role.',
                  })}
                </FieldInfo>
              </span>
            )}
          >
            <div className="grid gap-1.5">
              {roleLimitGroups.map((group) => {
                const groupName = getPermissionGroupDisplayName(language, group.groupKey, group.name)
                return (
                  <div key={group.groupKey} className="flex items-center justify-end gap-3">
                    <span className="min-w-0 truncate text-sm text-foreground">{groupName}</span>
                    <NumberStepperInput
                      variant="settings"
                      min={0}
                      max={999}
                      allowEmpty
                      className="w-44 shrink-0"
                      value={draft.publicQueueRoleLimits[group.groupKey] ?? ''}
                      placeholder={t({ ko: '무제한', en: 'Unlimited' })}
                      aria-label={t({ ko: '{name} 동시 실행 제한', en: '{name} active run limit' }, { name: groupName })}
                      onValueCommit={(nextValue) => onPatch({ publicQueueRoleLimits: { ...draft.publicQueueRoleLimits, [group.groupKey]: nextValue } })}
                    />
                  </div>
                )
              })}
            </div>
          </SettingRow>
          {children}
        </>
      ) : null}
    </RowGroup>
  )
}

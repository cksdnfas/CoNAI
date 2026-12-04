import { SegmentedControl } from '@/components/common/segmented-control'
import { Input } from '@/components/ui/input'
import { RowGroup } from '@/components/ui/row-group'
import { SettingRow } from '@/components/ui/setting-row'
import { Textarea } from '@/components/ui/textarea'
import { useI18n } from '@/i18n'
import { PublicPageRows } from './public-page-rows'
import type { ComfyWorkflowDraft } from './use-comfy-workflow-authoring-controller'

type ComfyWorkflowAuthoringSettingsProps = {
  draft: ComfyWorkflowDraft
  onPatch: (patch: Partial<ComfyWorkflowDraft>) => void
}

/** The settings tab: description, kind, result view and the public page, as flat setting rows. */
export function ComfyWorkflowAuthoringSettings({ draft, onPatch }: ComfyWorkflowAuthoringSettingsProps) {
  const { t } = useI18n()

  return (
    <div className="h-full overflow-y-auto overscroll-contain px-4">
      <div className="mx-auto max-w-3xl space-y-8 py-6">
        <RowGroup heading={t({ ko: '기본', en: 'Basics' })}>
          <SettingRow label={t({ ko: '설명', en: 'Description' })} htmlFor="comfy-workflow-description" stacked>
            <Textarea
              id="comfy-workflow-description"
              variant="settings"
              rows={3}
              value={draft.description}
              onChange={(event) => onPatch({ description: event.target.value })}
              placeholder={t({ ko: '선택', en: 'Optional' })}
            />
          </SettingRow>
          <SettingRow label={t({ ko: '종류', en: 'Kind' })}>
            <SegmentedControl
              size="sm"
              ariaLabel={t({ ko: '종류', en: 'Kind' })}
              value={draft.kind}
              onChange={(value) => onPatch({ kind: value === 'audio' ? 'audio' : 'image' })}
              items={[
                { value: 'image', label: t({ ko: '이미지', en: 'Image' }) },
                { value: 'audio', label: t({ ko: '오디오', en: 'Audio' }) },
              ]}
            />
          </SettingRow>
        </RowGroup>

        <RowGroup heading={t({ ko: '결과', en: 'Results' })}>
          <SettingRow label={t({ ko: '표시 방식', en: 'Result view' })}>
            <SegmentedControl
              size="sm"
              ariaLabel={t({ ko: '표시 방식', en: 'Result view' })}
              value={draft.resultViewMode}
              onChange={(value) => onPatch({ resultViewMode: value === 'artifact_explorer' ? 'artifact_explorer' : 'history' })}
              items={[
                { value: 'history', label: t({ ko: '히스토리', en: 'History' }) },
                { value: 'artifact_explorer', label: t({ ko: '탐색형', en: 'Explorer' }) },
              ]}
            />
          </SettingRow>
          {draft.resultViewMode === 'artifact_explorer' ? (
            <>
              <SettingRow label={t({ ko: '저장 방식', en: 'Storage mode' })}>
                <SegmentedControl
                  size="sm"
                  ariaLabel={t({ ko: '저장 방식', en: 'Storage mode' })}
                  value={draft.artifactDirectoryMode}
                  onChange={(value) => onPatch({ artifactDirectoryMode: value === 'per_run' ? 'per_run' : 'shared' })}
                  items={[
                    { value: 'shared', label: t({ ko: '공유 폴더', en: 'Shared folder' }) },
                    { value: 'per_run', label: t({ ko: '실행별 폴더', en: 'Folder per run' }) },
                  ]}
                />
              </SettingRow>
              <SettingRow label={t({ ko: '저장 경로', en: 'Storage path' })} htmlFor="comfy-workflow-artifact-root" stacked>
                <Input
                  id="comfy-workflow-artifact-root"
                  variant="settings"
                  mono
                  controlSize="compact"
                  value={draft.artifactRootPath}
                  onChange={(event) => onPatch({ artifactRootPath: event.target.value })}
                  placeholder="runtime/artifacts/comfy-workflows/<workflow>"
                />
              </SettingRow>
            </>
          ) : null}
        </RowGroup>

        <PublicPageRows draft={draft} onPatch={onPatch} />
      </div>
    </div>
  )
}

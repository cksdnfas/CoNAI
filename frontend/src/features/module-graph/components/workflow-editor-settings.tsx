import { Badge } from '@/components/ui/badge'
import { RowGroup } from '@/components/ui/row-group'
import { SettingRow } from '@/components/ui/setting-row'
import { Textarea } from '@/components/ui/textarea'
import { slugifyPublicWorkflow, type PublicPageDraft } from '@/features/image-generation/components/comfy-workflow-public-settings'
import { PublicPageRows } from '@/features/image-generation/components/public-page-rows'
import { useI18n } from '@/i18n'
import type { GraphWorkflowFolderRecord, ModuleDefinitionRecord } from '@/lib/api-module-graph'
import { listWorkflowEffects } from '../workflow-effects'
import { WorkflowFolderPicker } from './workflow-folder-picker'

/** The settings tab of the node editor: description, save folder and the public page, as flat setting rows. */
export function WorkflowEditorSettings({
  workflowName,
  workflowDescription,
  folders,
  folderId,
  publicPage,
  modules,
  onWorkflowDescriptionChange,
  onFolderChange,
  onPublicPageChange,
}: {
  workflowName: string
  workflowDescription: string
  folders: GraphWorkflowFolderRecord[]
  folderId: number | null
  publicPage: PublicPageDraft
  /** The graph's nodes, by the module each one runs. */
  modules: ModuleDefinitionRecord[]
  onWorkflowDescriptionChange: (value: string) => void
  onFolderChange: (folderId: number | null) => void
  onPublicPageChange: (draft: PublicPageDraft) => void
}) {
  const { t } = useI18n()
  const effects = listWorkflowEffects(modules)
  const patchPublicPage = (patch: Partial<PublicPageDraft>) => {
    const next = { ...publicPage, ...patch }
    // The address starts from the name, as on a ComfyUI workflow.
    if (patch.isPublicPage && !next.publicSlug) next.publicSlug = slugifyPublicWorkflow(workflowName)
    onPublicPageChange(next)
  }

  return (
    <div className="h-full overflow-y-auto overscroll-contain px-4">
      <div className="mx-auto max-w-3xl space-y-8 pt-6 pb-24">
        <RowGroup heading={t({ ko: '기본', en: 'Basics' })}>
          <SettingRow label={t({ ko: '설명', en: 'Description' })} htmlFor="graph-workflow-description" stacked>
            <Textarea
              id="graph-workflow-description"
              variant="settings"
              rows={3}
              value={workflowDescription}
              onChange={(event) => onWorkflowDescriptionChange(event.target.value)}
              placeholder={t({ ko: '선택', en: 'Optional' })}
            />
          </SettingRow>
          <SettingRow label={t({ ko: '저장 폴더', en: 'Folder' })} stacked>
            <WorkflowFolderPicker folders={folders} selectedId={folderId} onChange={onFolderChange} />
          </SettingRow>
        </RowGroup>

        <PublicPageRows draft={publicPage} onPatch={patchPublicPage}>
          {effects.length > 0 ? (
            <SettingRow align="start" label={t({ ko: '이 워크플로가 하는 일', en: 'What this workflow does' })}>
              <div className="flex flex-wrap justify-end gap-1.5">
                {effects.map((effect) => <Badge key={effect.en} variant="secondary" casing="sentence">{t(effect)}</Badge>)}
              </div>
            </SettingRow>
          ) : null}
        </PublicPageRows>
      </div>
    </div>
  )
}

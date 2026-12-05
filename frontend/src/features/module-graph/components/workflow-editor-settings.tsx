import { useMemo } from 'react'
import { findGraphPublishBlockers } from '@conai/shared'
import { LocateFixed, TriangleAlert, Unplug } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { IconButton } from '@/components/ui/icon-button'
import { RowGroup } from '@/components/ui/row-group'
import { SettingRow } from '@/components/ui/setting-row'
import { Textarea } from '@/components/ui/textarea'
import { slugifyPublicWorkflow, type PublicPageDraft } from '@/features/image-generation/components/comfy-workflow-public-settings'
import { PublicPageRows } from '@/features/image-generation/components/public-page-rows'
import { useI18n } from '@/i18n'
import type { GraphWorkflowFolderRecord } from '@/lib/api-module-graph'
import { buildGraphPayload } from '../module-graph-flow'
import { getModuleNodeTitle } from '../module-graph-module-helpers'
import type { ModuleGraphEdge, ModuleGraphNode } from '../module-graph-types'
import { deriveWorkflowExposedInputsFromNodes, formatWorkflowInputLabel } from '../module-graph-workflow-inputs'
import { listWorkflowEffects } from '../workflow-effects'
import { WorkflowFolderPicker } from './workflow-folder-picker'

/**
 * The settings tab of the node editor: description, save folder and the public page, as flat setting rows. While the
 * page is on, each run input that keeps it from opening gets a row of its own.
 */
export function WorkflowEditorSettings({
  workflowName,
  workflowDescription,
  folders,
  folderId,
  publicPage,
  nodes,
  edges,
  onWorkflowDescriptionChange,
  onFolderChange,
  onPublicPageChange,
  onFocusNode,
  onRunInputOff,
}: {
  workflowName: string
  workflowDescription: string
  folders: GraphWorkflowFolderRecord[]
  folderId: number | null
  publicPage: PublicPageDraft
  nodes: ModuleGraphNode[]
  edges: ModuleGraphEdge[]
  onWorkflowDescriptionChange: (value: string) => void
  onFolderChange: (folderId: number | null) => void
  onPublicPageChange: (draft: PublicPageDraft) => void
  /** Show a node on the canvas, pointing at one of its ports. */
  onFocusNode: (nodeId: string, portKey: string) => void
  /** Turn off the run input of a value node. */
  onRunInputOff: (nodeId: string) => void
}) {
  const { t } = useI18n()
  const effects = listWorkflowEffects(nodes.filter((node) => !node.data.disabled).map((node) => node.data.module))
  // The rule the server refuses the save by, on the graph the save sends.
  const blockers = useMemo(() => (publicPage.isPublicPage
    ? findGraphPublishBlockers(buildGraphPayload(nodes, edges, { exposed_inputs: deriveWorkflowExposedInputsFromNodes(nodes, edges) }))
    : []), [edges, nodes, publicPage.isPublicPage])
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

        <PublicPageRows
          draft={publicPage}
          onPatch={patchPublicPage}
          warnings={blockers.map((blocker) => {
            const node = nodes.find((candidate) => candidate.id === blocker.nodeId)
            const title = node ? getModuleNodeTitle(node.data.module, node.data.label, t) : blocker.nodeId
            const port = node?.data.module.exposed_inputs.find((candidate) => candidate.key === blocker.portKey)?.label ?? blocker.portKey
            return (
              <SettingRow
                key={`${blocker.inputNodeId}:${blocker.nodeId}:${blocker.portKey}`}
                label={(
                  <span className="flex min-w-0 items-center gap-2">
                    <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden />
                    <span className="min-w-0 truncate">{formatWorkflowInputLabel(blocker.label)} <span className="text-muted-foreground">→ {title} · {port}</span></span>
                  </span>
                )}
              >
                <IconButton variant="ghost" size="icon-sm" label={t({ ko: '노드로 가기', en: 'Go to node' })} onClick={() => onFocusNode(blocker.nodeId, blocker.portKey)}>
                  <LocateFixed />
                </IconButton>
                <IconButton variant="ghost" size="icon-sm" label={t({ ko: '실행 입력 끄기', en: 'Turn run input off' })} onClick={() => onRunInputOff(blocker.inputNodeId)}>
                  <Unplug />
                </IconButton>
              </SettingRow>
            )
          })}
        >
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

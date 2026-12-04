import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useFeaturePermissions } from '@/features/auth/use-feature-permissions'
import type { GenerationWorkflow } from '@/lib/api-image-generation-types'
import { WorkflowPickerButton, WorkflowPickerHeader } from './workflow-picker-header'

/** The open workflow form's header: back to the list, the workflow's name as a picker that switches to another one, and the edit key. */
export function ComfyWorkflowPicker({
  workflows,
  selectedId,
  description,
  onBack,
  onSelect,
  onEdit,
}: {
  workflows: GenerationWorkflow[]
  selectedId: number
  description?: string | null
  onBack: () => void
  onSelect: (workflowId: number) => void
  onEdit: () => void
}) {
  const { canEdit } = useFeaturePermissions()
  const selected = workflows.find((workflow) => workflow.id === selectedId)

  return (
    <WorkflowPickerHeader
      onBack={onBack}
      onEdit={onEdit}
      editDisabled={!canEdit}
      picker={(
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <WorkflowPickerButton name={selected?.name} description={description} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 min-w-56">
            <DropdownMenuRadioGroup value={String(selectedId)} onValueChange={(value) => onSelect(Number(value))}>
              {workflows.map((workflow) => (
                <DropdownMenuRadioItem key={workflow.id} value={String(workflow.id)}>
                  <span className="min-w-0 truncate">{workflow.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    />
  )
}

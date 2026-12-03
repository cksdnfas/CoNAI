import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import type { GenerationWorkflow } from '@/lib/api-image-generation-types'
import { WorkflowPickerButton, WorkflowPickerHeader } from './workflow-picker-header'

/** The open workflow form's header: the workflow's name as a picker that switches to another workflow, and the edit key. */
export function ComfyWorkflowPicker({
  workflows,
  selectedId,
  description,
  onSelect,
  onEdit,
}: {
  workflows: GenerationWorkflow[]
  selectedId: number
  description?: string | null
  onSelect: (workflowId: number) => void
  onEdit: () => void
}) {
  const selected = workflows.find((workflow) => workflow.id === selectedId)

  return (
    <WorkflowPickerHeader
      onEdit={onEdit}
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

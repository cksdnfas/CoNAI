import type { ChatPageData, ChatPageSnapshot } from '@conai/shared'
import { PromptCollectionModel } from '../../models/PromptCollection'
import { PromptPresetModel } from '../../models/PromptPreset'
import { WildcardModel } from '../../models/Wildcard'
import { WorkflowModel } from '../../models/Workflow'
import { nativeEditRevision } from '../nativeEditRevision'
import { ChatPageContextError } from './chatPageContext'
import { ChatRoutineStore, chatRoutineRevision } from './chatRoutines'

type PromptType = 'positive' | 'negative' | 'auto'
const objectOf = (value: ChatPageData | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : null

/** `before`: a stored card's reviewed values, which keep the selected item once the live page is gone. */
export function chatPageNativeActionRevision(page: Pick<ChatPageSnapshot, 'kind' | 'resourceId'> & Partial<Pick<ChatPageSnapshot, 'data'>>, actionId: string, args: Record<string, ChatPageData>, before?: ChatPageData) {
  if (actionId === 'settings.routine') {
    const { id, operation } = args
    if (operation === 'save' && id === undefined) return undefined
    if (typeof operation !== 'string' || !['save', 'pause', 'resume', 'run', 'delete'].includes(operation)
      || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) throw new ChatPageContextError('루틴 작업과 번호를 확인해 줘.')
    // The target can be outside the current page. Bind the full settings even when only a preview is visible.
    const routine = ChatRoutineStore.find(id)
    if (!routine) throw new ChatPageContextError('루틴을 찾을 수 없어. 다시 읽고 새로 제안해 줘.', 409)
    return chatRoutineRevision(routine)
  }
  const selected = objectOf(page.data?.selected)
  const deleting = actionId.endsWith('.delete')
  let record: unknown
  if (actionId === 'prompt.update') record = PromptCollectionModel.findById(Number(args.id), args.type as PromptType)
  else if (actionId === 'prompt.delete') {
    // Its arguments carry only the id, which repeats across the prompt collections: the selected item names its own.
    const type = (selected ?? objectOf(objectOf(before)?.selected))?.type
    if (type !== 'positive' && type !== 'negative' && type !== 'auto') return undefined
    record = PromptCollectionModel.findById(Number(args.id), type)
  }
  else if (actionId === 'preset.update' || actionId === 'preset.delete') record = PromptPresetModel.findByIdWithItems(Number(args.id))
  else if (actionId === 'wildcard.update' || actionId === 'wildcard.delete') record = WildcardModel.findByIdWithItems(Number(args.id))
  else if (actionId === 'comfy.save') record = WorkflowModel.findById(Number(page.resourceId))
  else return undefined
  if (!record) throw new Error(deleting ? '삭제할 항목을 찾을 수 없어.' : '수정할 항목을 찾을 수 없어.')
  const revision = nativeEditRevision(record)
  // A delete is offered even for a list item loaded without its revision; then only the stored record is bound.
  if (selected && selected.revision !== revision && !(deleting && !selected.revision)) throw new Error('페이지에 표시된 항목보다 최신 내용이 저장됐어. 새로 읽고 다시 요청해줘.')
  return revision
}
